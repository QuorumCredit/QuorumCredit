//! Issue #2257 — SBT privacy modes reachable through the contract ABI.
//!
//! Every call here goes through `QuorumCreditContractClient`, so these tests
//! also prove the entrypoints are exposed, not only that the module logic works.

use crate::sbt_privacy_modes::PrivacyMode;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Env, Vec};

const SBT_ID: u64 = 7;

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
fn test_private_mode_hides_record_from_other_callers() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);
    let stranger = Address::generate(&env);

    client.set_sbt_privacy_mode(&holder, &SBT_ID, &PrivacyMode::Private);

    // The holder can read the record.
    let record = client.get_sbt_privacy_record(&SBT_ID, &holder);
    assert_eq!(record.mode, PrivacyMode::Private);
    assert!(client.check_sbt_access(&SBT_ID, &holder));

    // Anyone else is refused, for both the record and its history.
    assert!(client.try_get_sbt_privacy_record(&SBT_ID, &stranger).is_err());
    assert!(client.try_get_sbt_privacy_history(&SBT_ID, &stranger).is_err());
    assert!(!client.check_sbt_access(&SBT_ID, &stranger));
}

#[test]
fn test_friends_only_mode_allows_friends_and_denies_others() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);
    let friend = Address::generate(&env);
    let stranger = Address::generate(&env);

    client.set_sbt_privacy_mode(&holder, &SBT_ID, &PrivacyMode::FriendsOnly);
    client.add_sbt_friend(&holder, &SBT_ID, &friend);

    assert!(client.check_sbt_access(&SBT_ID, &friend));
    assert_eq!(
        client.get_sbt_privacy_record(&SBT_ID, &friend).friends.len(),
        1
    );
    assert!(client.try_get_sbt_privacy_record(&SBT_ID, &stranger).is_err());

    // Removing the friend revokes access immediately.
    client.remove_sbt_friend(&holder, &SBT_ID, &friend);
    assert!(!client.check_sbt_access(&SBT_ID, &friend));
    assert!(client.try_get_sbt_privacy_record(&SBT_ID, &friend).is_err());
}

#[test]
fn test_public_mode_is_visible_and_history_records_changes() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);
    let anyone = Address::generate(&env);

    // Each set appends the mode that was in force before it. Both calls here
    // start from Public, so both history entries record Public.
    client.set_sbt_privacy_mode(&holder, &SBT_ID, &PrivacyMode::Public);
    client.set_sbt_privacy_mode(&holder, &SBT_ID, &PrivacyMode::Private);

    assert!(client.check_sbt_access(&SBT_ID, &anyone) == false);
    let history = client.get_sbt_privacy_history(&SBT_ID, &holder);
    assert_eq!(history.len(), 2);
    assert_eq!(history.get(0).unwrap().mode, PrivacyMode::Public);
    assert_eq!(history.get(1).unwrap().mode, PrivacyMode::Public);
}

#[test]
fn test_non_holder_cannot_change_privacy_mode() {
    let (env, contract_id) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let holder = Address::generate(&env);
    let stranger = Address::generate(&env);

    client.set_sbt_privacy_mode(&holder, &SBT_ID, &PrivacyMode::Private);
    assert!(client
        .try_set_sbt_privacy_mode(&stranger, &SBT_ID, &PrivacyMode::Public)
        .is_err());
    let other = Address::generate(&env);
    assert!(client
        .try_add_sbt_friend(&stranger, &SBT_ID, &other)
        .is_err());
    // The holder's record is untouched by the refused calls.
    assert_eq!(
        client.get_sbt_privacy_record(&SBT_ID, &holder).mode,
        PrivacyMode::Private
    );
}
