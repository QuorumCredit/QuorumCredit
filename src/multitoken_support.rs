//! # Multi-Token Support Implementation
//! This module implements the following GitHub issues:
//! - #1074: Reentrancy Guard for Cross-Token Transfers
//! - #1075: Non-Stellar Tokens via Bridge
//! - #1076: Token Swap on Repayment Mismatch
//! - #1077: Dynamic Yield Based on Token Liquidity

//!
//! Token balances, liquidity tiers, swap prices and tier bonuses are shared with
//! `bridge.rs`, which owns the live repayment and yield paths.

use crate::errors::ContractError;
use crate::types::{
    DataKey, LoanRecord, TokenBridgeMetadata, TokenSwapConfig, PERSISTENT_TTL_TARGET_LEDGERS,
    PERSISTENT_TTL_THRESHOLD_LEDGERS,
};
use soroban_sdk::{Address, Env, Vec};

/// Highest accepted bridge price (100x parity).
const MAX_PRICE_BPS: i128 = 1_000_000;

fn store<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage().persistent().extend_ttl(
        key,
        PERSISTENT_TTL_THRESHOLD_LEDGERS,
        PERSISTENT_TTL_TARGET_LEDGERS,
    );
}

/// Record the price `repay_with_swap` converts with.
fn store_swap_price(env: &Env, token: &Address, price_bps: i128) {
    store(env, &DataKey::BridgeTokenPrice(token.clone()), &price_bps);
}

// ── Issue #1074: Reentrancy Guard ─────────────────────────────────────────────

/// Check that the reentrancy guard is not already locked.
/// Returns `Err(Reentrancy)` if re-entrance is detected.
pub fn assert_not_reentered(env: &Env) -> Result<(), ContractError> {
    let guard: u32 = env
        .storage()
        .instance()
        .get(&DataKey::ReentrancyGuard)
        .unwrap_or(0);
    
    if guard != 0 {
        return Err(ContractError::Reentrancy);
    }
    
    Ok(())
}

/// Acquire the reentrancy guard before performing token transfers.
pub fn acquire_reentrancy_guard(env: &Env) -> Result<(), ContractError> {
    assert_not_reentered(env)?;
    env.storage().instance().set(&DataKey::ReentrancyGuard, &1u32);
    Ok(())
}

/// Release the reentrancy guard after token transfers complete.
pub fn release_reentrancy_guard(env: &Env) {
    env.storage().instance().set(&DataKey::ReentrancyGuard, &0u32);
}

// ── Issue #1075: Non-Stellar Tokens via Bridge ────────────────────────────────

/// Register a bridge for non-Stellar tokens.
/// Stores metadata about the bridged token and its bridge contract.
pub fn register_bridge_token(
    env: &Env,
    token_address: Address,
    bridge_contract: Address,
    source_token_address: Address,
    source_chain_id: u32,
    price_bps: i128,
) -> Result<(), ContractError> {
    // Validate that price_bps is reasonable (between 1 and 10_000 * 100 to allow for wide range)
    if price_bps <= 0 || price_bps > MAX_PRICE_BPS {
        return Err(ContractError::InvalidAmount);
    }

    let metadata = TokenBridgeMetadata {
        token_address: token_address.clone(),
        bridge_contract,
        source_token_address,
        source_chain_id,
        price_bps,
        price_updated_at: env.ledger().timestamp(),
        enabled: true,
        max_balance_cap: 0, // 0 = unlimited
    };

    store_swap_price(env, &token_address, price_bps);
    store(env, &DataKey::TokenBridgeMetadata(token_address), &metadata);

    Ok(())
}

/// Get bridge metadata for a token.
pub fn get_bridge_metadata(env: &Env, token: &Address) -> Option<TokenBridgeMetadata> {
    env.storage()
        .persistent()
        .get(&DataKey::TokenBridgeMetadata(token.clone()))
}

/// Update the tracked balance of a bridged token.
pub fn update_bridged_token_balance(
    env: &Env,
    token: &Address,
    amount: i128,
) -> Result<(), ContractError> {
    let current: i128 = crate::key_storage::read_bridged_token_balance(env, token).unwrap_or(0);

    let new_balance = current
        .checked_add(amount)
        .ok_or(ContractError::StakeOverflow)?;

    if new_balance < 0 {
        return Err(ContractError::InsufficientFunds);
    }

    crate::key_storage::write_bridged_token_balance(env, token, new_balance);

    Ok(())
}

/// Get the current balance of a bridged token.
pub fn get_bridged_token_balance(env: &Env, token: &Address) -> i128 {
    crate::key_storage::read_bridged_token_balance(env, token).unwrap_or(0)
}

/// Update the price of a bridged token (called by oracle or admin).
pub fn update_bridge_token_price(
    env: &Env,
    token: &Address,
    new_price_bps: i128,
) -> Result<(), ContractError> {
    if new_price_bps <= 0 || new_price_bps > MAX_PRICE_BPS {
        return Err(ContractError::InvalidAmount);
    }

    if let Some(mut metadata) = get_bridge_metadata(env, token) {
        metadata.price_bps = new_price_bps;
        metadata.price_updated_at = env.ledger().timestamp();
        store_swap_price(env, token, new_price_bps);
        store(env, &DataKey::TokenBridgeMetadata(token.clone()), &metadata);
        Ok(())
    } else {
        Err(ContractError::InvalidToken)
    }
}

// ── Issue #1076: Token Swap on Repayment Mismatch ──────────────────────────────

/// Set up token swap configuration for a loan.
/// Allows borrower to repay in alternative tokens via DEX.
pub fn configure_loan_token_swap(
    env: &Env,
    loan_id: u64,
    primary_token: Address,
    allowed_swap_tokens: Vec<Address>,
    dex_contract: Address,
    max_slippage_bps: i128,
) -> Result<(), ContractError> {
    // Validate slippage is reasonable (0-10000 bps = 0-100%)
    if max_slippage_bps < 0 || max_slippage_bps > 10_000 {
        return Err(ContractError::InvalidBps);
    }

    let config = TokenSwapConfig {
        loan_id,
        primary_token,
        allowed_swap_tokens,
        dex_contract,
        max_slippage_bps,
        swaps_enabled: true,
        created_at: env.ledger().timestamp(),
    };

    store(env, &DataKey::LoanTokenSwapConfig(loan_id), &config);

    Ok(())
}

/// Get token swap configuration for a loan.
pub fn get_loan_token_swap_config(env: &Env, loan_id: u64) -> Option<TokenSwapConfig> {
    env.storage()
        .persistent()
        .get(&DataKey::LoanTokenSwapConfig(loan_id))
}

/// Check if a token swap is allowed for a loan repayment.
pub fn is_token_swap_allowed(
    env: &Env,
    loan_id: u64,
    payment_token: &Address,
) -> Result<bool, ContractError> {
    if let Some(config) = get_loan_token_swap_config(env, loan_id) {
        if !config.swaps_enabled {
            return Ok(false);
        }

        // Check if payment token is in allowed list or is the primary token
        if &config.primary_token == payment_token {
            return Ok(true);
        }

        for allowed in config.allowed_swap_tokens.iter() {
            if &allowed == payment_token {
                return Ok(true);
            }
        }

        Ok(false)
    } else {
        // No swap config = only primary token allowed
        Ok(false)
    }
}

/// Set the DEX contract address for swaps.
pub fn set_dex_contract(env: &Env, dex_address: Address) {
    env.storage()
        .instance()
        .set(&DataKey::DexContractAddress, &dex_address);
}

/// Get the DEX contract address for swaps.
pub fn get_dex_contract(env: &Env) -> Option<Address> {
    env.storage()
        .instance()
        .get(&DataKey::DexContractAddress)
}

// ── Issue #1077: Dynamic Yield Based on Token Liquidity ───────────────────────

/// Set the liquidity tier for a token.
pub fn set_token_liquidity_tier(
    env: &Env,
    token: &Address,
    tier: u32,
) -> Result<(), ContractError> {
    // Validate tier is 0-3
    if tier > 3 {
        return Err(ContractError::InvalidAmount);
    }

    crate::key_storage::write_token_liquidity_tier(env, token, tier);

    Ok(())
}

/// Get the liquidity tier for a token.
pub fn get_token_liquidity_tier(env: &Env, token: &Address) -> u32 {
    crate::key_storage::read_token_liquidity_tier(env, token).unwrap_or(0) // Default to tier 0 (high liquidity)
}

/// Set the yield bonus for each liquidity tier.
pub fn set_liquidity_tier_yield_bonuses(
    env: &Env,
    bonuses: Vec<i128>,
) -> Result<(), ContractError> {
    // Must have exactly 4 bonuses (one per tier)
    if bonuses.len() != 4 {
        return Err(ContractError::InvalidAmount);
    }

    // Validate each bonus is 0-10000 bps (0-100%)
    for bonus in bonuses.iter() {
        if !(0..=10_000).contains(&bonus) {
            return Err(ContractError::InvalidBps);
        }
    }

    let mut cfg = crate::helpers::config(env);
    cfg.liquidity_tier_yield_bonus = bonuses;
    env.storage().instance().set(&DataKey::Config, &cfg);

    Ok(())
}

/// Get the yield bonus for each liquidity tier, as applied to repayments.
pub fn get_liquidity_tier_yield_bonuses(env: &Env) -> Vec<i128> {
    let configured = crate::helpers::config(env).liquidity_tier_yield_bonus;
    let mut bonuses = Vec::new(env);
    for (tier, default) in crate::bridge::DEFAULT_TIER_BONUS_BPS.iter().enumerate() {
        bonuses.push_back(configured.get(tier as u32).unwrap_or(*default));
    }
    bonuses
}

/// Calculate the total yield (static + dynamic based on liquidity tier) for a loan repayment.
///
/// Yield = base_yield_bps + liquidity_tier_bonus_bps
///
/// # Arguments
/// * `base_yield_bps` - The static yield rate in basis points (e.g., 200 = 2%)
/// * `token` - The token address to determine its liquidity tier
///
/// # Returns
/// Total yield in basis points
pub fn calculate_dynamic_yield_bps(
    env: &Env,
    base_yield_bps: i128,
    token: &Address,
) -> i128 {
    base_yield_bps.saturating_add(crate::bridge::liquidity_tier_bonus_bps(env, token))
}

/// Apply dynamic yield to a loan repayment amount.
///
/// # Arguments
/// * `stake` - The voucher's staked amount
/// * `yield_bps` - The total yield rate in basis points
///
/// # Returns
/// The yield amount in stroops
pub fn calculate_yield_amount(stake: i128, yield_bps: i128) -> Result<i128, ContractError> {
    // yield_amount = stake * yield_bps / 10_000
    let yield_amount = stake
        .checked_mul(yield_bps)
        .ok_or(ContractError::ArithmeticError)?
        .checked_div(10_000)
        .ok_or(ContractError::ArithmeticError)?;

    Ok(yield_amount)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_yield_amount_calculation() {
        assert_eq!(calculate_yield_amount(10_000_000, 200), Ok(200_000));
        assert_eq!(calculate_yield_amount(5_000_000, 500), Ok(250_000));
    }
}
