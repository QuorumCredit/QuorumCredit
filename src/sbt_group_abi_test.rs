//! Issue #2260 — group SBTs reachable through the contract ABI.
//!
//! All calls go through `QuorumCreditContractClient`, so these tests exercise the
//! exposed entrypoints end to end.

use crate::sbt_group::MembershipAction;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Bytes, Env, Vec};

fn setup() -> (Env, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token = env.register_stellar_asset_contract_v2(admin).address();

    let contract_id = env.register(QuorumCreditContract, ());
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &admins, &1, &token);

    (env, contract_id)
}

#[test]
fn test_group_vote_adds_member_once_majority_approves() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);

    // Two owners: a strict majority is 2 of 2.
    let owners = Vec::from_array(&env, [a.clone(), b.clone()]);
    let group_id = client.create_group_sbt(&a, &owners, &Bytes::from_slice(&env, b"group"));
    assert_eq!(client.get_group_sbt(&group_id).owners.len(), 2);

    // A proposes adding C. Only A's approval exists, so nothing executes yet.
    let proposal_id =
        client.propose_group_membership_change(&a, &group_id, &c, &MembershipAction::Add);
    assert_eq!(client.get_group_sbt(&group_id).owners.len(), 2);

    // B's approval reaches the majority and the change executes.
    client.vote_group_membership(&b, &group_id, &proposal_id, &true);
    let group = client.get_group_sbt(&group_id);
    assert_eq!(group.owners.len(), 3);
    assert!(group.owners.iter().any(|o| o == c));

    // An executed proposal cannot be voted on again.
    assert!(client
        .try_vote_group_membership(&c, &group_id, &proposal_id, &true)
        .is_err());
}

#[test]
fn test_group_vote_rejects_non_owner_voter() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let stranger = Address::generate(&env);

    let owners = Vec::from_array(&env, [a.clone(), b.clone()]);
    let group_id = client.create_group_sbt(&a, &owners, &Bytes::from_slice(&env, b"group"));
    let proposal_id = client.propose_group_membership_change(
        &a,
        &group_id,
        &stranger,
        &MembershipAction::Add,
    );

    assert!(client
        .try_vote_group_membership(&stranger, &group_id, &proposal_id, &true)
        .is_err());
    assert_eq!(client.get_group_sbt(&group_id).owners.len(), 2);
}

#[test]
fn test_group_vote_rejects_double_vote_and_keeps_proposal_pending() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);
    let d = Address::generate(&env);

    // Three owners: a majority is 2 of 3, so one approval is not enough.
    let owners = Vec::from_array(&env, [a.clone(), b.clone(), c.clone()]);
    let group_id = client.create_group_sbt(&a, &owners, &Bytes::from_slice(&env, b"group"));
    let proposal_id =
        client.propose_group_membership_change(&a, &group_id, &d, &MembershipAction::Add);

    // The proposer already approved, so voting again is refused.
    assert!(client
        .try_vote_group_membership(&a, &group_id, &proposal_id, &true)
        .is_err());
    assert_eq!(client.get_group_sbt(&group_id).owners.len(), 3);
}

#[test]
fn test_create_group_requires_caller_to_be_an_owner() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let outsider = Address::generate(&env);

    let owners = Vec::from_array(&env, [a, b]);
    assert!(client
        .try_create_group_sbt(&outsider, &owners, &Bytes::from_slice(&env, b"group"))
        .is_err());
}

#[test]
fn test_get_group_sbt_missing_group_is_an_error() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    assert!(client.try_get_group_sbt(&999).is_err());
}
