//! Issue #2261: `sbt_attribute_evolution` must be reachable through the
//! contract ABI.  Attribute writes go through the module (admin-threshold
//! gated); reads and history are checked through the exposed entry points.

use crate::errors::ContractError;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Bytes, Env, Vec,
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

fn evolve(env: &Env, contract_id: &Address, admins: &Vec<Address>, attr: &Bytes, value: &[u8]) {
    let value = Bytes::from_slice(env, value);
    env.as_contract(contract_id, || {
        crate::sbt_attribute_evolution::evolve_sbt_attribute(
            env,
            admins.clone(),
            1,
            attr.clone(),
            value,
        )
        .unwrap();
    });
}

#[test]
fn changed_attribute_appears_in_history() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let attr = Bytes::from_slice(&env, b"tier");

    env.ledger().with_mut(|l| l.timestamp = 1_000);
    evolve(&env, &contract_id, &admins, &attr, b"bronze");
    env.ledger().with_mut(|l| l.timestamp = 2_000);
    evolve(&env, &contract_id, &admins, &attr, b"gold");

    let record = client.get_sbt_attribute(&1, &attr);
    assert_eq!(record.version, 2);
    assert_eq!(record.current_value, Bytes::from_slice(&env, b"gold"));
    assert_eq!(record.updated_at, 2_000);

    let history = client.get_sbt_attribute_history(&1, &attr);
    assert_eq!(history.len(), 1);
    let entry = history.get(0).unwrap();
    assert_eq!(entry.version, 1);
    assert_eq!(entry.value, Bytes::from_slice(&env, b"bronze"));
    // The archived entry keeps the time its value was written, not the time it was replaced.
    assert_eq!(entry.timestamp, 1_000);
}

#[test]
fn history_is_oldest_first_across_several_versions() {
    let (env, contract_id, admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let attr = Bytes::from_slice(&env, b"level");

    let values: [&[u8]; 3] = [b"a", b"b", b"c"];
    for (i, value) in values.iter().enumerate() {
        env.ledger()
            .with_mut(|l| l.timestamp = 100 * (i as u64 + 1));
        evolve(&env, &contract_id, &admins, &attr, value);
    }

    let history = client.get_sbt_attribute_history(&1, &attr);
    assert_eq!(history.len(), 2);
    assert_eq!(history.get(0).unwrap().version, 1);
    assert_eq!(history.get(1).unwrap().version, 2);
    assert_eq!(history.get(1).unwrap().timestamp, 200);
    assert_eq!(client.get_sbt_attribute(&1, &attr).version, 3);
}

#[test]
fn unknown_attribute_is_not_found_through_abi() {
    let (env, contract_id, _admins) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let attr = Bytes::from_slice(&env, b"missing");

    assert!(matches!(
        client.try_get_sbt_attribute(&1, &attr),
        Err(Ok(ContractError::SbtAttributeNotFound))
    ));
    assert!(matches!(
        client.try_get_sbt_attribute_history(&1, &attr),
        Err(Ok(ContractError::SbtAttributeNotFound))
    ));
}
