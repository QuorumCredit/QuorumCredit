//! Issue #2166: SBT Marketplace Index Eviction Tests
//!
//! Verifies that listings evicted from the bounded global index ring-buffer
//! remain discoverable in `search_sbt_marketplace` via the per-tag and secondary indexes.

#![cfg(test)]

use crate::errors::ContractError;
use crate::types::DataKey;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{testutils::Address as _, Address, Bytes, Env, Vec};

fn setup() -> (Env, Vec<Address>, Address, QuorumCreditContractClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let contract_id = env.register(QuorumCreditContract, ());

    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let admins = Vec::from_array(&env, [admin.clone()]);
    client.initialize(&admin, &admins, &1, &token);

    (env, admins, contract_id, client)
}

/// Generate a holder and record them as the owner of `sbt_id`.
fn owner_of(
    env: &Env,
    admins: &Vec<Address>,
    client: &QuorumCreditContractClient,
    sbt_id: u64,
) -> Address {
    let holder = Address::generate(env);
    client.set_sbt_owner(admins, &sbt_id, &holder);
    holder
}

#[test]
fn test_listing_lifecycle() {
    let (env, admins, _contract_id, client) = setup();
    let holder = owner_of(&env, &admins, &client, 42);
    let metadata = Bytes::from_slice(&env, b"metadata");
    let updated = Bytes::from_slice(&env, b"metadata-v2");
    let tag_v1 = Bytes::from_slice(&env, b"tag_alpha");
    let tag_v2 = Bytes::from_slice(&env, b"tag_beta");

    client.list_sbt_in_marketplace(&holder, &42, &metadata, &tag_v1);
    assert!(client.get_sbt_marketplace_listing(&42).active);
    assert_eq!(client.search_sbt_marketplace(&tag_v1), Vec::from_array(&env, [42u64]));
    assert_eq!(client.get_sbt_marketplace_stats().active_count, 1);

    client.update_sbt_marketplace_listing(&holder, &42, &updated, &tag_v2);
    assert_eq!(client.get_sbt_marketplace_listing(&42).metadata, updated);
    assert!(client.search_sbt_marketplace(&tag_v1).is_empty());
    assert_eq!(client.search_sbt_marketplace(&tag_v2), Vec::from_array(&env, [42u64]));

    client.remove_sbt_marketplace_listing(&holder, &42);
    assert!(!client.get_sbt_marketplace_listing(&42).active);
    assert!(client.search_sbt_marketplace(&tag_v2).is_empty());
    let stats = client.get_sbt_marketplace_stats();
    assert_eq!((stats.total_listed, stats.active_count, stats.total_removed), (1, 0, 1));
}

#[test]
fn test_unregistered_sbt_cannot_be_listed() {
    let (env, _admins, _contract_id, client) = setup();
    let stranger = Address::generate(&env);
    let bytes = Bytes::from_slice(&env, b"x");

    assert_eq!(
        client.try_list_sbt_in_marketplace(&stranger, &5, &bytes, &bytes),
        Err(Ok(ContractError::UnauthorizedCaller))
    );
}

#[test]
fn test_evicted_active_listing_is_still_found_in_search() {
    let (env, admins, contract_id, client) = setup();
    let holder1 = owner_of(&env, &admins, &client, 1);
    let holder2 = owner_of(&env, &admins, &client, 10_001);
    let tag_identity = Bytes::from_slice(&env, b"identity");
    let tag_credit = Bytes::from_slice(&env, b"credit");
    let metadata = Bytes::from_slice(&env, b"{\"credential\":\"verified\"}");

    client.list_sbt_in_marketplace(&holder1, &1, &metadata, &tag_identity);

    // Fill the global index to its limit, with SBT 1 as the oldest entry.
    env.cost_estimate().budget().reset_unlimited();
    env.cost_estimate().disable_resource_limits();
    env.as_contract(&contract_id, || {
        let mut full_index: Vec<u64> = Vec::new(&env);
        for id in 1..=10_000u64 {
            full_index.push_back(id);
        }
        env.storage()
            .persistent()
            .set(&DataKey::SbtMarketplaceIndex, &full_index);
    });

    client.list_sbt_in_marketplace(&holder2, &10_001, &metadata, &tag_credit);

    env.as_contract(&contract_id, || {
        let global_index: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::SbtMarketplaceIndex)
            .unwrap();
        assert!(!global_index.iter().any(|id| id == 1), "sbt 1 should be evicted");
    });
    env.cost_estimate().budget().reset_unlimited();
    assert!(client.search_sbt_marketplace(&tag_identity).iter().any(|id| id == 1));
}
