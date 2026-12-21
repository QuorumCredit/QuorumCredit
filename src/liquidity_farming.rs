//! Liquidity Farming Module
//!
//! Issue #978: Reward LP providers.
//!
//! ## Accounting model
//!
//! This follows `staking_pool.rs`: each pool keeps a cumulative
//! reward-per-token accumulator (scaled by `YIELD_PER_TOKEN_PRECISION`), and a
//! position banks `(accumulator - snapshot) * amount` whenever it changes.
//!
//! The one difference is the source of rewards. Staking pools are credited by
//! `distribute_yield` from the protocol yield reserve; farm pools emit at
//! `reward_rate` per second (times the season multiplier) out of a budget
//! deposited with `fund_farm_rewards`. Emission stops when the budget runs out,
//! so farming never pays out tokens that belong to vouchers or other pools.

use crate::errors::ContractError;
use crate::helpers::{require_admin_approval, require_allowed_token, require_not_paused};
use crate::types::{
    DataKey, PERSISTENT_TTL_TARGET_LEDGERS, PERSISTENT_TTL_THRESHOLD_LEDGERS,
    YIELD_PER_TOKEN_PRECISION,
};
use soroban_sdk::{contracttype, token, Address, Env, Vec};

/// Liquidity farming pool for a token
#[contracttype]
#[derive(Clone)]
pub struct LiquidityFarmPool {
    /// Unique pool ID
    pub pool_id: u64,
    /// Token being farmed (the LP token deposited via `add_liquidity`)
    pub token: Address,
    /// Token paid out as farming rewards, from the funded budget.
    pub reward_token: Address,
    /// Total liquidity in pool
    pub total_liquidity: i128,
    /// Total reward tokens ever funded
    pub total_rewards: i128,
    /// Funded rewards not yet emitted
    pub unallocated_rewards: i128,
    /// Cumulative reward per staked stroop, scaled
    pub reward_per_token_scaled: i128,
    /// Last time the accumulator was advanced
    pub last_update_time: u64,
    /// Rewards per unit time (per second)
    pub reward_rate: i128,
    /// Pool creation timestamp
    pub created_at: u64,
    /// Current farming season
    pub current_season: u32,
    /// Season multiplier (1000 = 1x, 2000 = 2x, etc.)
    pub season_multiplier: u32,
    /// Whether pool is active
    pub active: bool,
}

/// LP provider's stake in a liquidity farming pool
#[contracttype]
#[derive(Clone)]
pub struct FarmingPosition {
    /// LP provider address
    pub lp_provider: Address,
    /// Pool ID
    pub pool_id: u64,
    /// Amount of liquidity provided
    pub liquidity_amount: i128,
    /// When the position was opened
    pub stake_timestamp: u64,
    /// Pool accumulator value when this position was last banked
    pub reward_snapshot_scaled: i128,
    /// Accumulated unclaimed rewards
    pub pending_rewards: i128,
    /// Total rewards claimed all-time
    pub total_rewards_claimed: i128,
}

/// Seasonal reward configuration
#[contracttype]
#[derive(Clone)]
pub struct SeasonConfig {
    pub season: u32,
    pub start_time: u64,
    pub end_time: u64,
    pub reward_multiplier: u32,
    pub total_allocation: i128,
}

fn load_pool(env: &Env, pool_id: u64) -> Result<LiquidityFarmPool, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::FarmPool(pool_id))
        .ok_or(ContractError::StakingPoolNotFound)
}

fn load_position(
    env: &Env,
    pool_id: u64,
    lp_provider: &Address,
) -> Result<FarmingPosition, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::FarmingPosition(pool_id, lp_provider.clone()))
        .ok_or(ContractError::InvalidAmount)
}

fn save_pool(env: &Env, pool: &LiquidityFarmPool) {
    let key = DataKey::FarmPool(pool.pool_id);
    env.storage().persistent().set(&key, pool);
    env.storage().persistent().extend_ttl(
        &key,
        PERSISTENT_TTL_THRESHOLD_LEDGERS,
        PERSISTENT_TTL_TARGET_LEDGERS,
    );
}

fn save_position(env: &Env, position: &FarmingPosition) {
    let key = DataKey::FarmingPosition(position.pool_id, position.lp_provider.clone());
    env.storage().persistent().set(&key, position);
    env.storage().persistent().extend_ttl(
        &key,
        PERSISTENT_TTL_THRESHOLD_LEDGERS,
        PERSISTENT_TTL_TARGET_LEDGERS,
    );
}

/// Emit rewards for the time since the last update into the accumulator.
///
/// Must run before anything changes `total_liquidity`, `reward_rate`,
/// `season_multiplier` or the budget, so changes never apply retroactively.
fn update_pool(env: &Env, pool: &mut LiquidityFarmPool) -> Result<(), ContractError> {
    let now = env.ledger().timestamp();
    let elapsed = now.saturating_sub(pool.last_update_time) as i128;
    pool.last_update_time = now;

    if elapsed == 0 || pool.total_liquidity <= 0 || pool.unallocated_rewards <= 0 {
        return Ok(());
    }

    let emission = pool
        .reward_rate
        .saturating_mul(elapsed)
        .saturating_mul(pool.season_multiplier as i128)
        / 1000;
    let emission = emission.min(pool.unallocated_rewards);

    // Rounded down as in the staking pool; the remainder stays in the budget.
    let delta = emission
        .checked_mul(YIELD_PER_TOKEN_PRECISION)
        .ok_or(ContractError::ArithmeticOverflow)?
        / pool.total_liquidity;
    let distributed = delta
        .checked_mul(pool.total_liquidity)
        .ok_or(ContractError::ArithmeticOverflow)?
        / YIELD_PER_TOKEN_PRECISION;

    pool.reward_per_token_scaled = pool
        .reward_per_token_scaled
        .checked_add(delta)
        .ok_or(ContractError::ArithmeticOverflow)?;
    pool.unallocated_rewards -= distributed;

    Ok(())
}

/// Bank a position's accrued rewards into `pending_rewards`.
fn harvest(
    pool: &LiquidityFarmPool,
    position: &mut FarmingPosition,
) -> Result<(), ContractError> {
    let accrued = (pool.reward_per_token_scaled - position.reward_snapshot_scaled)
        .checked_mul(position.liquidity_amount)
        .ok_or(ContractError::ArithmeticOverflow)?
        / YIELD_PER_TOKEN_PRECISION;
    position.pending_rewards = position.pending_rewards.saturating_add(accrued);
    position.reward_snapshot_scaled = pool.reward_per_token_scaled;
    Ok(())
}

fn next_pool_id(env: &Env) -> u64 {
    let id: u64 = env
        .storage()
        .persistent()
        .get(&DataKey::FarmPoolCounter)
        .unwrap_or(0u64)
        + 1;
    env.storage()
        .persistent()
        .set(&DataKey::FarmPoolCounter, &id);
    id
}

/// Create a new liquidity farming pool
pub fn create_farm_pool(
    env: Env,
    admin_signers: Vec<Address>,
    token: Address,
    reward_token: Address,
    initial_reward_rate: i128,
) -> Result<u64, ContractError> {
    require_not_paused(&env)?;
    require_admin_approval(&env, &admin_signers);
    require_allowed_token(&env, &token)?;
    require_allowed_token(&env, &reward_token)?;

    if initial_reward_rate <= 0 {
        return Err(ContractError::InvalidAmount);
    }

    let pool_id = next_pool_id(&env);
    let now = env.ledger().timestamp();

    save_pool(
        &env,
        &LiquidityFarmPool {
            pool_id,
            token,
            reward_token,
            total_liquidity: 0,
            total_rewards: 0,
            unallocated_rewards: 0,
            reward_per_token_scaled: 0,
            last_update_time: now,
            reward_rate: initial_reward_rate,
            created_at: now,
            current_season: 1,
            season_multiplier: 1000, // 1x multiplier
            active: true,
        },
    );

    Ok(pool_id)
}

/// Deposit reward tokens into a pool's budget.
pub fn fund_farm_rewards(
    env: Env,
    funder: Address,
    pool_id: u64,
    amount: i128,
) -> Result<(), ContractError> {
    funder.require_auth();
    require_not_paused(&env)?;

    if amount <= 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut pool = load_pool(&env, pool_id)?;
    if !pool.active {
        return Err(ContractError::StakingPoolNotActive);
    }
    // Time before this deposit is not paid from it.
    update_pool(&env, &mut pool)?;

    token::Client::new(&env, &pool.reward_token).transfer(
        &funder,
        &env.current_contract_address(),
        &amount,
    );

    pool.total_rewards = pool.total_rewards.saturating_add(amount);
    pool.unallocated_rewards = pool.unallocated_rewards.saturating_add(amount);
    save_pool(&env, &pool);

    Ok(())
}

/// Add liquidity to a farming pool and start earning rewards
pub fn add_liquidity(
    env: Env,
    lp_provider: Address,
    pool_id: u64,
    liquidity_amount: i128,
) -> Result<(), ContractError> {
    lp_provider.require_auth();
    require_not_paused(&env)?;

    if liquidity_amount <= 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut pool = load_pool(&env, pool_id)?;
    if !pool.active {
        return Err(ContractError::StakingPoolNotActive);
    }
    update_pool(&env, &mut pool)?;

    let mut position =
        load_position(&env, pool_id, &lp_provider).unwrap_or_else(|_| FarmingPosition {
            lp_provider: lp_provider.clone(),
            pool_id,
            liquidity_amount: 0,
            stake_timestamp: env.ledger().timestamp(),
            reward_snapshot_scaled: pool.reward_per_token_scaled,
            pending_rewards: 0,
            total_rewards_claimed: 0,
        });
    harvest(&pool, &mut position)?;

    // Pull the LP tokens into the contract before recording the deposit.
    token::Client::new(&env, &pool.token).transfer(
        &lp_provider,
        &env.current_contract_address(),
        &liquidity_amount,
    );

    position.liquidity_amount = position.liquidity_amount.saturating_add(liquidity_amount);
    pool.total_liquidity = pool.total_liquidity.saturating_add(liquidity_amount);
    save_pool(&env, &pool);
    save_position(&env, &position);

    Ok(())
}

/// Remove liquidity from a farming pool. Unclaimed rewards stay claimable.
pub fn remove_liquidity(
    env: Env,
    lp_provider: Address,
    pool_id: u64,
    amount_to_withdraw: i128,
) -> Result<(), ContractError> {
    lp_provider.require_auth();
    require_not_paused(&env)?;

    if amount_to_withdraw <= 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut pool = load_pool(&env, pool_id)?;
    let mut position = load_position(&env, pool_id, &lp_provider)?;

    if amount_to_withdraw > position.liquidity_amount {
        return Err(ContractError::InsufficientFunds);
    }

    update_pool(&env, &mut pool)?;
    harvest(&pool, &mut position)?;

    position.liquidity_amount -= amount_to_withdraw;
    pool.total_liquidity = pool.total_liquidity.saturating_sub(amount_to_withdraw);

    // Return the LP tokens before recording the withdrawal.
    token::Client::new(&env, &pool.token).transfer(
        &env.current_contract_address(),
        &lp_provider,
        &amount_to_withdraw,
    );

    save_pool(&env, &pool);
    if position.liquidity_amount > 0 || position.pending_rewards > 0 {
        save_position(&env, &position);
    } else {
        env.storage()
            .persistent()
            .remove(&DataKey::FarmingPosition(pool_id, lp_provider));
    }

    Ok(())
}

/// Claim accumulated farming rewards
pub fn claim_farming_rewards(
    env: Env,
    lp_provider: Address,
    pool_id: u64,
) -> Result<i128, ContractError> {
    lp_provider.require_auth();
    require_not_paused(&env)?;

    let mut pool = load_pool(&env, pool_id)?;
    let mut position = load_position(&env, pool_id, &lp_provider)?;
    update_pool(&env, &mut pool)?;
    harvest(&pool, &mut position)?;

    let claimed = position.pending_rewards;
    position.pending_rewards = 0;
    position.total_rewards_claimed = position.total_rewards_claimed.saturating_add(claimed);

    if claimed > 0 {
        token::Client::new(&env, &pool.reward_token).transfer(
            &env.current_contract_address(),
            &lp_provider,
            &claimed,
        );
    }

    save_pool(&env, &pool);
    save_position(&env, &position);

    Ok(claimed)
}

/// Reinvest pending rewards as liquidity. Only possible when the pool pays
/// rewards in the same token it accepts.
pub fn compound_rewards(
    env: Env,
    lp_provider: Address,
    pool_id: u64,
) -> Result<(), ContractError> {
    lp_provider.require_auth();
    require_not_paused(&env)?;

    let mut pool = load_pool(&env, pool_id)?;
    if pool.reward_token != pool.token {
        return Err(ContractError::InvalidToken);
    }
    if !pool.active {
        return Err(ContractError::StakingPoolNotActive);
    }
    let mut position = load_position(&env, pool_id, &lp_provider)?;
    update_pool(&env, &mut pool)?;
    harvest(&pool, &mut position)?;

    // The rewards are already held by the contract, so no transfer is needed.
    let amount = position.pending_rewards;
    position.liquidity_amount = position.liquidity_amount.saturating_add(amount);
    position.pending_rewards = 0;
    position.total_rewards_claimed = position.total_rewards_claimed.saturating_add(amount);
    pool.total_liquidity = pool.total_liquidity.saturating_add(amount);

    save_pool(&env, &pool);
    save_position(&env, &position);

    Ok(())
}

/// Admin: Update reward rate for a pool
pub fn set_pool_reward_rate(
    env: Env,
    admin_signers: Vec<Address>,
    pool_id: u64,
    new_reward_rate: i128,
) -> Result<(), ContractError> {
    require_not_paused(&env)?;
    require_admin_approval(&env, &admin_signers);

    if new_reward_rate < 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut pool = load_pool(&env, pool_id)?;
    update_pool(&env, &mut pool)?;
    pool.reward_rate = new_reward_rate;
    save_pool(&env, &pool);

    Ok(())
}

/// Admin: Start a new seasonal reward multiplier
pub fn set_seasonal_multiplier(
    env: Env,
    admin_signers: Vec<Address>,
    pool_id: u64,
    multiplier: u32,
) -> Result<(), ContractError> {
    require_not_paused(&env)?;
    require_admin_approval(&env, &admin_signers);

    if multiplier == 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut pool = load_pool(&env, pool_id)?;
    update_pool(&env, &mut pool)?;
    pool.season_multiplier = multiplier;
    save_pool(&env, &pool);

    Ok(())
}

/// Query a farming position
pub fn get_farming_position(
    env: Env,
    pool_id: u64,
    lp_provider: Address,
) -> Result<FarmingPosition, ContractError> {
    load_position(&env, pool_id, &lp_provider)
}

/// Query a farm pool
pub fn get_farm_pool(env: Env, pool_id: u64) -> Result<LiquidityFarmPool, ContractError> {
    load_pool(&env, pool_id)
}

/// Calculate current pending rewards for a position (without claiming)
pub fn calculate_pending_rewards(
    env: Env,
    pool_id: u64,
    lp_provider: Address,
) -> Result<i128, ContractError> {
    let mut pool = load_pool(&env, pool_id)?;
    let mut position = load_position(&env, pool_id, &lp_provider)?;
    update_pool(&env, &mut pool)?;
    harvest(&pool, &mut position)?;
    Ok(position.pending_rewards)
}

/// Admin: Disable a farm pool (prevents new deposits)
pub fn deactivate_farm_pool(
    env: Env,
    admin_signers: Vec<Address>,
    pool_id: u64,
) -> Result<(), ContractError> {
    require_admin_approval(&env, &admin_signers);

    let mut pool = load_pool(&env, pool_id)?;
    pool.active = false;
    save_pool(&env, &pool);

    Ok(())
}
