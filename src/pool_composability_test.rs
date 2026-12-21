//! Issue #1469: staleness tests for `pool_composability` — a pool that stops
//! reporting must be excluded from aggregate TVL/APY and flagged as stale.

#[cfg(test)]
mod pool_composability_tests {
    use crate::errors::ContractError;
    use crate::pool_composability;
    use crate::QuorumCreditContract;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        Address, Env, String,
    };

    fn setup() -> (Env, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(QuorumCreditContract, ());
        (env, contract_id)
    }

    /// Issue #1469: a pool with no recent activity is excluded from
    /// aggregate TVL/APY once the freshness window elapses, and is
    /// surfaced as `stale` via `get_active_pools`.
    #[test]
    fn test_stale_pool_excluded_from_tvl_and_apy() {
        let (env, contract_id) = setup();
        let pool_contract = Address::generate(&env);

        env.as_contract(&contract_id, || {
            env.ledger().with_mut(|l| l.timestamp = 1_000);

            let pool = pool_composability::register_external_pool(
                &env,
                String::from_str(&env, "some-protocol"),
                pool_contract.clone(),
                String::from_str(&env, "farming"),
            )
            .unwrap();

            let deposit =
                pool_composability::deposit_to_external_pool(&env, 1, pool.pool_id, 1_000).unwrap();
            pool_composability::record_yield_earning(&env, deposit.deposit_id, 100, 500).unwrap();

            // Freshly reported: counted in both aggregates.
            assert_eq!(pool_composability::get_total_external_tvl(&env), 1_000);
            assert_eq!(pool_composability::calculate_weighted_avg_apy(&env, 1).unwrap(), 500);
            let active = pool_composability::get_active_pools(&env);
            assert_eq!(active.get(0).unwrap().stale, false);

            // Advance well past the default freshness window (7 days) with
            // no further report from this pool.
            env.ledger().with_mut(|l| l.timestamp = 1_000 + 8 * 24 * 60 * 60);

            assert_eq!(pool_composability::get_total_external_tvl(&env), 0);
            assert_eq!(
                pool_composability::calculate_weighted_avg_apy(&env, 1).unwrap_err(),
                ContractError::NotFound
            );
            let active = pool_composability::get_active_pools(&env);
            assert_eq!(active.get(0).unwrap().stale, true);
        });
    }

    /// Issue #1469: a fresh report (yield earning) on a previously stale
    /// pool resets its staleness clock, bringing it back into the aggregates.
    #[test]
    fn test_pool_becomes_fresh_again_after_reporting() {
        let (env, contract_id) = setup();
        let pool_contract = Address::generate(&env);

        env.as_contract(&contract_id, || {
            env.ledger().with_mut(|l| l.timestamp = 1_000);

            let pool = pool_composability::register_external_pool(
                &env,
                String::from_str(&env, "some-protocol"),
                pool_contract.clone(),
                String::from_str(&env, "farming"),
            )
            .unwrap();
            let deposit =
                pool_composability::deposit_to_external_pool(&env, 1, pool.pool_id, 1_000).unwrap();

            env.ledger().with_mut(|l| l.timestamp = 1_000 + 8 * 24 * 60 * 60);
            assert_eq!(pool_composability::get_total_external_tvl(&env), 0);

            // A fresh earning report resets the clock.
            pool_composability::record_yield_earning(&env, deposit.deposit_id, 50, 300).unwrap();
            assert_eq!(pool_composability::get_total_external_tvl(&env), 1_000);
        });
    }
}

/// Issue #2278: external pool composition through the contract ABI.
#[cfg(test)]
mod pool_composability_abi_tests {
    use crate::{QuorumCreditContract, QuorumCreditContractClient};
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        Address, Env, String, Vec,
    };

    /// Issue #2278: the aggregated yield exposed through the ABI must equal
    /// the sum of the yields recorded against each external pool.
    #[test]
    fn test_aggregated_yield_matches_per_pool_sum() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|l| l.timestamp = 1_000);

        let deployer = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin.clone());
        let contract_id = env.register(QuorumCreditContract, ());
        let client = QuorumCreditContractClient::new(&env, &contract_id);
        let admins = Vec::from_array(&env, [admin.clone()]);
        client.initialize(&deployer, &admins, &1, &token.address());

        let internal_pool_id: u64 = 1;

        let pool_a = client
            .pool_register_external(
                &admins,
                &String::from_str(&env, "protocol-a"),
                &Address::generate(&env),
                &String::from_str(&env, "farming"),
            )
            .unwrap();
        let pool_b = client
            .pool_register_external(
                &admins,
                &String::from_str(&env, "protocol-b"),
                &Address::generate(&env),
                &String::from_str(&env, "staking"),
            )
            .unwrap();

        let deposit_a = client
            .pool_deposit_external(&admins, &internal_pool_id, &pool_a.pool_id, &1_000)
            .unwrap();
        let deposit_b = client
            .pool_deposit_external(&admins, &internal_pool_id, &pool_b.pool_id, &2_000)
            .unwrap();

        // Pool A: 100 + 40 = 140. Pool B: 250.
        client.pool_record_yield(&admins, &deposit_a.deposit_id, &100, &500).unwrap();
        client.pool_record_yield(&admins, &deposit_a.deposit_id, &40, &500).unwrap();
        client.pool_record_yield(&admins, &deposit_b.deposit_id, &250, &800).unwrap();

        let per_pool_sum: i128 = 140 + 250;
        assert_eq!(client.pool_get_aggregated_yield(&internal_pool_id), per_pool_sum);
        assert_eq!(client.pool_claim_all_yields(&internal_pool_id).unwrap(), per_pool_sum);

        // Deposits into an unknown external pool are rejected.
        assert!(client
            .try_pool_deposit_external(&admins, &internal_pool_id, &999, &100)
            .is_err());
    }
}
