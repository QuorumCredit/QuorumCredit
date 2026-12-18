//! Issue #2258 — metadata encryption key rotation reachable through the ABI.
//!
//! Encryption itself is not exposed through the ABI, so ciphertext is produced
//! inside `as_contract`. Rotation, version reads and the admin gate are all
//! driven through `QuorumCreditContractClient`.
//!
//! Note: the cipher in `metadata_encryption` is a placeholder (XOR, constant
//! auth tag, key ignored on decrypt). These tests check rotation bookkeeping and
//! access control. They do not check cryptographic key binding.

use crate::metadata_encryption;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Bytes, Env, String as SorobanString, Vec};

fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token = env.register_stellar_asset_contract_v2(admin.clone()).address();

    let contract_id = env.register(QuorumCreditContract, ());
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &admins, &1, &token);

    (env, contract_id, admin)
}

fn key(env: &Env, byte: u8) -> Bytes {
    Bytes::from_slice(env, &[byte; 32])
}

#[test]
fn test_rotation_keeps_old_ciphertext_readable_and_new_writes_use_new_version() {
    let (env, contract_id, admin) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let credential = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin]);

    let old_key = key(&env, 1);
    let new_key = key(&env, 2);
    let plaintext = SorobanString::from_str(&env, "credential metadata");

    // Version 1 is the default before any rotation.
    assert_eq!(client.get_current_key_version(&credential), 1);

    // Write ciphertext under the original key.
    let old_ciphertext = env.as_contract(&contract_id, || {
        metadata_encryption::encrypt_credential_metadata(
            env.clone(),
            credential.clone(),
            plaintext.clone(),
            old_key.clone(),
        )
        .unwrap()
    });
    assert_eq!(old_ciphertext.key_version, 1);

    // Rotate through the ABI, with admin approval.
    let new_version = client.rotate_encryption_key(&admins, &credential, &old_key, &new_key);
    assert_eq!(new_version, 2);
    assert_eq!(client.get_current_key_version(&credential), 2);

    // The rotation is recorded with its version info.
    assert_eq!(client.get_key_version_info(&2).version, 2);

    // Ciphertext written before rotation still decrypts with the old key.
    let recovered = env.as_contract(&contract_id, || {
        metadata_encryption::decrypt_credential_metadata(
            env.clone(),
            credential.clone(),
            &old_ciphertext,
            old_key.clone(),
        )
        .unwrap()
    });
    assert_eq!(recovered, plaintext);

    // A write after rotation is stamped with the new version and decrypts with the new key.
    let new_ciphertext = env.as_contract(&contract_id, || {
        metadata_encryption::encrypt_credential_metadata(
            env.clone(),
            credential.clone(),
            plaintext.clone(),
            new_key.clone(),
        )
        .unwrap()
    });
    assert_eq!(new_ciphertext.key_version, 2);
    let recovered_new = env.as_contract(&contract_id, || {
        metadata_encryption::decrypt_credential_metadata(
            env.clone(),
            credential.clone(),
            &new_ciphertext,
            new_key.clone(),
        )
        .unwrap()
    });
    assert_eq!(recovered_new, plaintext);
}

#[test]
fn test_rotation_requires_admin_approval() {
    let (env, contract_id, _admin) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let credential = Address::generate(&env);
    let outsider = Address::generate(&env);
    let outsiders = Vec::from_array(&env, [outsider]);

    assert!(client
        .try_rotate_encryption_key(&outsiders, &credential, &key(&env, 1), &key(&env, 2))
        .is_err());
    // A refused rotation leaves the version unchanged.
    assert_eq!(client.get_current_key_version(&credential), 1);
}

#[test]
fn test_rotation_rejects_wrong_length_new_key() {
    let (env, contract_id, admin) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let credential = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin]);
    let short_key = Bytes::from_slice(&env, &[9u8; 16]);

    assert!(client
        .try_rotate_encryption_key(&admins, &credential, &key(&env, 1), &short_key)
        .is_err());
    assert_eq!(client.get_current_key_version(&credential), 1);
}

#[test]
fn test_key_version_info_missing_for_unknown_version() {
    let (env, contract_id, _admin) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    assert!(client.try_get_key_version_info(&5).is_err());
}
