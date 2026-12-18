//! Issue #2262: `sbt_reputation` read functions must be reachable through the
//! contract ABI. Score updates go through the module (admin-threshold gated);
//! the score and its history are checked through the exposed entry points.

use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, Vec,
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

fn update(env: &Env, contract_id: &Address, admins: &Vec<Address>, holder: &Address, delta: i32) {
    env.as_contract(contract_id, || {
        crate::sbt_reputation::update_holder_reputation(env, admins.clone(), holder.clone(), delta)
            .unwrap();
    });
}

#[test]
fn reputation_change_appears_in_history() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);

    env.ledger().with_mut(|l| l.timestamp = 1_000);
    update(&env, &contract_id, &admins, &holder, 50);

    assert_eq!(client.get_holder_reputation(&holder), 50);

    let history = client.get_reputation_history(&holder);
    assert_eq!(history.len(), 1);
    let entry = history.get(0).unwrap();
    assert_eq!(entry.timestamp, 1_000);
    assert_eq!(entry.score, 50);
    assert_eq!(entry.delta, 50);
}

#[test]
fn history_is_oldest_first_and_records_each_delta() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);

    env.ledger().with_mut(|l| l.timestamp = 1_000);
    update(&env, &contract_id, &admins, &holder, 50);
    env.ledger().with_mut(|l| l.timestamp = 2_000);
    update(&env, &contract_id, &admins, &holder, -20);

    assert_eq!(client.get_holder_reputation(&holder), 30);

    let history = client.get_reputation_history(&holder);
    assert_eq!(history.len(), 2);
    let first = history.get(0).unwrap();
    let second = history.get(1).unwrap();
    assert_eq!((first.score, first.delta, first.timestamp), (50, 50, 1_000));
    assert_eq!(
        (second.score, second.delta, second.timestamp),
        (30, -20, 2_000)
    );
}

#[test]
fn unknown_holder_has_zero_score_and_empty_history() {
    let (env, contract_id, _admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);

    assert_eq!(client.get_holder_reputation(&holder), 0);
    assert_eq!(client.get_reputation_history(&holder).len(), 0);
}
