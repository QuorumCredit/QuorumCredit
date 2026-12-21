//! Storage accessors for keys shared by `bridge` and `multitoken_support`.
//!
//! `DataKey::BridgedTokenBalance` and `DataKey::TokenLiquidityTier` are both
//! stored in **persistent** storage. Earlier versions of `multitoken_support`
//! wrote these keys to instance storage, so reads also migrate any legacy
//! instance entry into persistent storage and remove the stale copy. All
//! writes remove any legacy instance entry as well.
//!
//! Every read and write of these two keys must go through the helpers in this
//! module. `scripts/check_datakey_storage_consistency.py` enforces that rule in
//! CI.

use crate::types::DataKey;
use soroban_sdk::{Address, Env};

/// Read `DataKey::BridgedTokenBalance(token)` from persistent storage.
///
/// If only a legacy instance-storage entry exists, it is migrated to persistent
/// storage and the instance entry is removed before returning the value.
pub fn read_bridged_token_balance(env: &Env, token: &Address) -> Option<i128> {
    if let Some(balance) = env
        .storage()
        .persistent()
        .get(&DataKey::BridgedTokenBalance(token.clone()))
    {
        if env
            .storage()
            .instance()
            .has(&DataKey::BridgedTokenBalance(token.clone()))
        // storage-consistency: legacy-migration
        {
            env.storage()
                .instance()
                .remove(&DataKey::BridgedTokenBalance(token.clone())); // storage-consistency: legacy-migration
        }
        return Some(balance);
    }

    let legacy: Option<i128> = env
        .storage()
        .instance()
        .get(&DataKey::BridgedTokenBalance(token.clone())); // storage-consistency: legacy-migration
    if let Some(balance) = legacy {
        env.storage()
            .persistent()
            .set(&DataKey::BridgedTokenBalance(token.clone()), &balance);
        env.storage()
            .instance()
            .remove(&DataKey::BridgedTokenBalance(token.clone())); // storage-consistency: legacy-migration
        return Some(balance);
    }

    None
}

/// Write `DataKey::BridgedTokenBalance(token)` to persistent storage and clear
/// any legacy instance-storage entry for the same key.
pub fn write_bridged_token_balance(env: &Env, token: &Address, balance: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::BridgedTokenBalance(token.clone()), &balance);
    env.storage()
        .instance()
        .remove(&DataKey::BridgedTokenBalance(token.clone())); // storage-consistency: legacy-migration
}

/// Read `DataKey::TokenLiquidityTier(token)` from persistent storage.
///
/// If only a legacy instance-storage entry exists, it is migrated to persistent
/// storage and the instance entry is removed before returning the value.
pub fn read_token_liquidity_tier(env: &Env, token: &Address) -> Option<u32> {
    if let Some(tier) = env
        .storage()
        .persistent()
        .get(&DataKey::TokenLiquidityTier(token.clone()))
    {
        if env
            .storage()
            .instance()
            .has(&DataKey::TokenLiquidityTier(token.clone()))
        // storage-consistency: legacy-migration
        {
            env.storage()
                .instance()
                .remove(&DataKey::TokenLiquidityTier(token.clone())); // storage-consistency: legacy-migration
        }
        return Some(tier);
    }

    let legacy: Option<u32> = env
        .storage()
        .instance()
        .get(&DataKey::TokenLiquidityTier(token.clone())); // storage-consistency: legacy-migration
    if let Some(tier) = legacy {
        env.storage()
            .persistent()
            .set(&DataKey::TokenLiquidityTier(token.clone()), &tier);
        env.storage()
            .instance()
            .remove(&DataKey::TokenLiquidityTier(token.clone())); // storage-consistency: legacy-migration
        return Some(tier);
    }

    None
}

/// Write `DataKey::TokenLiquidityTier(token)` to persistent storage and clear
/// any legacy instance-storage entry for the same key.
pub fn write_token_liquidity_tier(env: &Env, token: &Address, tier: u32) {
    env.storage()
        .persistent()
        .set(&DataKey::TokenLiquidityTier(token.clone()), &tier);
    env.storage()
        .instance()
        .remove(&DataKey::TokenLiquidityTier(token.clone())); // storage-consistency: legacy-migration
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    fn make_env() -> (Env, Address) {
        let env = Env::default();
        let contract_id = env.register_contract(None, crate::QuorumCreditContract);
        (env, contract_id)
    }

    #[test]
    fn legacy_instance_bridged_balance_is_migrated_on_read() {
        let (env, contract_id) = make_env();
        let token = Address::generate(&env);
        let key = DataKey::BridgedTokenBalance(token.clone());
        env.as_contract(&contract_id, || {
            env.storage().instance().set(&key, &750i128);

            assert_eq!(read_bridged_token_balance(&env, &token), Some(750));
            assert_eq!(env.storage().persistent().get::<_, i128>(&key), Some(750));
            assert!(!env.storage().instance().has(&key));
        });
    }

    #[test]
    fn legacy_instance_liquidity_tier_is_migrated_on_read() {
        let (env, contract_id) = make_env();
        let token = Address::generate(&env);
        let key = DataKey::TokenLiquidityTier(token.clone());
        env.as_contract(&contract_id, || {
            env.storage().instance().set(&key, &3u32);

            assert_eq!(read_token_liquidity_tier(&env, &token), Some(3));
            assert_eq!(env.storage().persistent().get::<_, u32>(&key), Some(3));
            assert!(!env.storage().instance().has(&key));
        });
    }

    #[test]
    fn write_clears_legacy_instance_entries() {
        let (env, contract_id) = make_env();
        let token = Address::generate(&env);
        let balance_key = DataKey::BridgedTokenBalance(token.clone());
        let tier_key = DataKey::TokenLiquidityTier(token.clone());

        env.as_contract(&contract_id, || {
            env.storage().instance().set(&balance_key, &1i128);
            env.storage().instance().set(&tier_key, &1u32);

            write_bridged_token_balance(&env, &token, 400);
            write_token_liquidity_tier(&env, &token, 2);

            assert_eq!(
                env.storage().persistent().get::<_, i128>(&balance_key),
                Some(400)
            );
            assert!(!env.storage().instance().has(&balance_key));
            assert_eq!(env.storage().persistent().get::<_, u32>(&tier_key), Some(2));
            assert!(!env.storage().instance().has(&tier_key));
        });
    }
}
