//! Issue #2263: `sbt_lineage` read functions must be reachable through the
//! contract ABI. Lineage registration goes through the module (admin-threshold
//! gated); the resulting graph is checked through the exposed entry points.

use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, String, Vec,
};

/// Deploy and initialize the contract. Returns the env, contract id and admin signers.
fn setup() -> (Env, Address, Vec<Address>) {
    let env = Env::default();
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token_id = env.register_stellar_asset_contract_v2(admin.clone());
    let contract_id = env.register_contract(None, QuorumCreditContract);
    StellarAssetClient::new(&env, &token_id.address()).mint(&contract_id, &1_000_000_000);
    QuorumCreditContractClient::new(&env, &contract_id).initialize(
        &deployer,
        &admins,
        &1,
        &token_id.address(),
    );
    (env, contract_id, admins)
}

fn register(
    env: &Env,
    contract_id: &Address,
    admins: &Vec<Address>,
    sbt_id: u64,
    parent_sbt_id: u64,
    holder: &Address,
    label: &str,
) {
    let label = String::from_str(env, label);
    env.as_contract(contract_id, || {
        crate::sbt_lineage::record_sbt_lineage(
            env,
            admins.clone(),
            sbt_id,
            parent_sbt_id,
            holder.clone(),
            label,
        )
        .unwrap();
    });
}

#[test]
fn three_generation_lineage_traces_to_root() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);

    // root (1) <- child (2) <- grandchild (3)
    register(&env, &contract_id, &admins, 1, 0, &holder, "original");
    register(&env, &contract_id, &admins, 2, 1, &holder, "renewal");
    register(&env, &contract_id, &admins, 3, 2, &holder, "delegation");

    let chain = client.trace_sbt_lineage(&3);
    assert_eq!(chain.len(), 3);
    assert_eq!(chain.get(0), Some(3));
    assert_eq!(chain.get(1), Some(2));
    assert_eq!(chain.get(2), Some(1));

    // Tracing from the middle generation stops at the root as well.
    let middle = client.trace_sbt_lineage(&2);
    assert_eq!(middle.len(), 2);
    assert_eq!(middle.get(1), Some(1));
}

#[test]
fn node_read_matches_registered_relationship() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);

    env.ledger().with_mut(|l| l.timestamp = 5_000);
    register(&env, &contract_id, &admins, 7, 0, &holder, "original");

    let node = client.get_sbt_lineage_node(&7).unwrap();
    assert_eq!(node.sbt_id, 7);
    assert_eq!(node.parent_sbt_id, 0);
    assert_eq!(node.holder, holder);
    assert_eq!(node.registered_at, 5_000);
    assert_eq!(node.label, String::from_str(&env, "original"));
}

#[test]
fn unregistered_sbt_has_no_node_and_traces_to_itself() {
    let (env, contract_id, _admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    assert!(client.get_sbt_lineage_node(&99).is_none());
    let chain = client.trace_sbt_lineage(&99);
    assert_eq!(chain.len(), 1);
    assert_eq!(chain.get(0), Some(99));
}
