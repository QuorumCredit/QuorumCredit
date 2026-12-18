//! Issue #2281: collateral pool functions must be reachable through the contract ABI.
//!
//! These tests drive the pool through the generated `QuorumCreditContractClient`
//! (the ABI surface), not through the internal `collateral_pool` module.

#![cfg(test)]

use crate::types::DataKey;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::Address as _, token::Client as TokenClient, token::StellarAssetClient, Address, Env,
    Vec,
};

const MINT: i128 = 1_000;

/// Deploys the contract, initializes it with `token` as the default token, and
/// returns `(env, contract_id, token)`.
fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let contract_id = env.register(QuorumCreditContract, ());

    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &Vec::from_array(&env, [admin]), &1u32, &token);

    (env, contract_id, token)
}

fn fund(env: &Env, token: &Address, who: &Address) {
    StellarAssetClient::new(env, token).mint(who, &MINT);
}

/// Sum of every member's stake, read straight from the pool record.
fn member_stake_sum(client: &QuorumCreditContractClient, pool_id: u64) -> i128 {
    let pool = client.get_pool(&pool_id);
    let mut sum: i128 = 0;
    for stake in pool.stakes.iter() {
        sum += stake;
    }
    sum
}

#[test]
fn pool_totals_sum_the_member_stakes() {
    let (env, contract_id, token) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    let creator = Address::generate(&env);
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    for who in [&creator, &alice, &bob] {
        fund(&env, &token, who);
    }

    let pool_id = client.create_pool(&creator, &token, &300);
    client.join_pool(&alice, &pool_id, &200);
    client.join_pool(&bob, &pool_id, &500);

    let pool = client.get_pool(&pool_id);
    assert_eq!(pool.members.len(), 3);
    assert_eq!(pool.stakes.len(), 3);

    // All three members are native-chain (chain 0), so the total is the member sum.
    assert_eq!(client.get_pool_total_stake(&pool_id), 1_000);
    assert_eq!(
        client.get_pool_total_stake(&pool_id),
        member_stake_sum(&client, pool_id)
    );
    assert_eq!(client.get_pool_chain_stake(&pool_id, &0u32), 1_000);
    assert_eq!(client.get_pool_chain_stake(&pool_id, &7u32), 0);
}

#[test]
fn cross_chain_stake_is_counted_per_chain_and_excluded_from_native_total() {
    let (env, contract_id, token) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    let creator = Address::generate(&env);
    let carol = Address::generate(&env);
    fund(&env, &token, &creator);

    let pool_id = client.create_pool(&creator, &token, &300);

    // Cross-chain joins require a bridge validation record for (voucher, chain).
    env.as_contract(&contract_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::BridgeValidated(carol.clone(), 7u32), &true);
    });
    client.join_pool_cross_chain(&carol, &pool_id, &400, &7u32);

    assert_eq!(client.get_pool_total_stake(&pool_id), 300);
    assert_eq!(client.get_pool_chain_stake(&pool_id, &7u32), 400);
    // Per-chain totals must add up to the sum of all member stakes.
    assert_eq!(
        client.get_pool_chain_stake(&pool_id, &0u32) + client.get_pool_chain_stake(&pool_id, &7u32),
        member_stake_sum(&client, pool_id)
    );
}

#[test]
fn leave_pool_refunds_stake_and_updates_totals() {
    let (env, contract_id, token) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    let creator = Address::generate(&env);
    let alice = Address::generate(&env);
    fund(&env, &token, &creator);
    fund(&env, &token, &alice);

    let pool_id = client.create_pool(&creator, &token, &300);
    client.join_pool(&alice, &pool_id, &200);
    assert_eq!(client.get_pool_total_stake(&pool_id), 500);

    client.leave_pool(&alice, &pool_id);

    assert_eq!(client.get_pool(&pool_id).members.len(), 1);
    assert_eq!(client.get_pool_total_stake(&pool_id), 300);
    assert_eq!(
        client.get_pool_total_stake(&pool_id),
        member_stake_sum(&client, pool_id)
    );
    assert_eq!(TokenClient::new(&env, &token).balance(&alice), MINT);
}

#[test]
fn unvalidated_cross_chain_join_is_rejected_through_the_abi() {
    let (env, contract_id, token) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    let creator = Address::generate(&env);
    let dan = Address::generate(&env);
    fund(&env, &token, &creator);

    let pool_id = client.create_pool(&creator, &token, &300);
    assert!(client
        .try_join_pool_cross_chain(&dan, &pool_id, &100, &9u32)
        .is_err());
    assert_eq!(client.get_pool(&pool_id).members.len(), 1);
}

#[test]
fn reading_an_unknown_pool_through_the_abi_fails() {
    let (env, contract_id, _token) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    assert!(client.try_get_pool(&99u64).is_err());
    assert!(client.try_get_pool_total_stake(&99u64).is_err());
}
