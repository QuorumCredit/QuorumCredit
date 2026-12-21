// API reference tests for bond protection read getters.
//
// Documented API (exposed through lib.rs):
//   - `get_bond(bond_id)` -> `Option<Bond>`: returns the stored bond record for `bond_id`.
//   - `get_bond_insurance(bond_id)` -> `Option<BondInsurance>`: returns the stored insurance
//     coverage record associated with `bond_id`.
//   - `get_bond_utilization_rate(bond_id)` -> `Option<u32>`: returns the stored utilization
//     rate (basis points) for `bond_id`.
//
// These tests call the getters through the contract client and assert that the returned
// values match the state that was stored via the contract's write entry points.

#![cfg(test)]

use soroban_sdk::{testutils::Address as _, Address, Env, String};

use crate::{BondProtectionContract, BondProtectionContractClient};

fn setup() -> (Env, BondProtectionContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, BondProtectionContract);
    let client = BondProtectionContractClient::new(&env, &contract_id);
    let owner = Address::generate(&env);
    (env, client, owner)
}

#[test]
fn test_get_bond_returns_stored_state() {
    let (env, client, owner) = setup();

    let bond_id = String::from_str(&env, "bond-001");
    let amount: i128 = 10_000;
    let duration: u64 = 30;

    client.create_bond(&owner, &bond_id, &amount, &duration);

    // API reference: get_bond(bond_id) returns the stored bond record.
    let bond = client
        .get_bond(&bond_id)
        .expect("get_bond should return the stored bond");

    assert_eq!(bond.bond_id, bond_id);
    assert_eq!(bond.owner, owner);
    assert_eq!(bond.amount, amount);
    assert_eq!(bond.duration, duration);
}

#[test]
fn test_get_bond_returns_none_for_unknown_bond() {
    let (env, client, _owner) = setup();

    let unknown_id = String::from_str(&env, "bond-missing");

    // API reference: get_bond(bond_id) returns None when no bond is stored.
    assert!(client.get_bond(&unknown_id).is_none());
}

#[test]
fn test_get_bond_insurance_returns_stored_state() {
    let (env, client, owner) = setup();

    let bond_id = String::from_str(&env, "bond-002");
    let amount: i128 = 25_000;
    let duration: u64 = 60;
    let coverage: i128 = 20_000;

    client.create_bond(&owner, &bond_id, &amount, &duration);
    client.set_bond_insurance(&owner, &bond_id, &coverage);

    // API reference: get_bond_insurance(bond_id) returns the stored insurance record.
    let insurance = client
        .get_bond_insurance(&bond_id)
        .expect("get_bond_insurance should return the stored insurance");

    assert_eq!(insurance.bond_id, bond_id);
    assert_eq!(insurance.coverage, coverage);
}

#[test]
fn test_get_bond_insurance_returns_none_when_unset() {
    let (env, client, owner) = setup();

    let bond_id = String::from_str(&env, "bond-003");
    client.create_bond(&owner, &bond_id, &5_000, &15);

    // API reference: get_bond_insurance(bond_id) returns None when no insurance is stored.
    assert!(client.get_bond_insurance(&bond_id).is_none());
}

#[test]
fn test_get_bond_utilization_rate_returns_stored_state() {
    let (env, client, owner) = setup();

    let bond_id = String::from_str(&env, "bond-004");
    let amount: i128 = 50_000;
    let duration: u64 = 90;
    let utilization_rate: u32 = 7_500;

    client.create_bond(&owner, &bond_id, &amount, &duration);
    client.set_bond_utilization_rate(&owner, &bond_id, &utilization_rate);

    // API reference: get_bond_utilization_rate(bond_id) returns the stored utilization rate.
    let rate = client
        .get_bond_utilization_rate(&bond_id)
        .expect("get_bond_utilization_rate should return the stored rate");

    assert_eq!(rate, utilization_rate);
}

#[test]
fn test_get_bond_utilization_rate_returns_none_when_unset() {
    let (env, client, owner) = setup();

    let bond_id = String::from_str(&env, "bond-005");
    client.create_bond(&owner, &bond_id, &1_000, &10);

    // API reference: get_bond_utilization_rate(bond_id) returns None when no rate is stored.
    assert!(client.get_bond_utilization_rate(&bond_id).is_none());
}