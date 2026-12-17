//! Multisig approval regressions for the shared helper and RBAC.

#![cfg(test)]

use crate::rbac::require_admin_approval_with_permission;
use crate::types::AdminPermission;
use crate::{ContractError, QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

/// Deploys the contract with two admins and an admin threshold of 2.
fn setup_two_of_two(env: &Env) -> (Address, Address, Address) {
    env.mock_all_auths();

    let deployer = Address::generate(env);
    let admin_a = Address::generate(env);
    let admin_b = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(admin_a.clone())
        .address();
    let contract_id = env.register_contract(None, QuorumCreditContract);

    let client = QuorumCreditContractClient::new(env, &contract_id);
    client.initialize(
        &deployer,
        &Vec::from_array(env, [admin_a.clone(), admin_b.clone()]),
        &2u32,
        &token,
    );

    (contract_id, admin_a, admin_b)
}

// #2216: slash calls require_admin_approval before looking up the loan.
// A host panic or a fallthrough to NoActiveLoan must fail these assertions.
#[test]
fn duplicate_admin_returns_duplicate_approval_signer() {
    let env = Env::default();
    let (id, admin, _) = setup_two_of_two(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    let signers = Vec::from_array(&env, [admin.clone(), admin]);
    assert_eq!(
        client.try_slash(&signers, &Address::generate(&env)),
        Err(Ok(ContractError::DuplicateApprovalSigner))
    );
}

#[test]
fn one_of_two_admins_returns_insufficient_signatures() {
    let env = Env::default();
    let (id, admin, _) = setup_two_of_two(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    let signers = Vec::from_array(&env, [admin]);
    assert_eq!(
        client.try_slash(&signers, &Address::generate(&env)),
        Err(Ok(ContractError::InsufficientSignatures))
    );
}

#[test]
fn unregistered_signer_returns_admin_not_found() {
    let env = Env::default();
    let (id, admin, _) = setup_two_of_two(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    let signers = Vec::from_array(&env, [admin, Address::generate(&env)]);
    assert_eq!(
        client.try_slash(&signers, &Address::generate(&env)),
        Err(Ok(ContractError::AdminNotFound))
    );
}

#[test]
fn revoked_signer_returns_admin_already_revoked() {
    let env = Env::default();
    let (id, admin, revoked) = setup_two_of_two(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    // Keep membership intact so only the revocation check can reject this signer.
    env.as_contract(&id, || {
        env.storage()
            .persistent()
            .set(&crate::types::DataKey::RevokedAdmin(revoked.clone()), &true);
    });
    let signers = Vec::from_array(&env, [admin, revoked]);
    assert_eq!(
        client.try_slash(&signers, &Address::generate(&env)),
        Err(Ok(ContractError::AdminAlreadyRevoked))
    );
}

#[test]
fn distinct_signers_pass_two_of_n_threshold_via_entrypoint() {
    let env = Env::default();
    let (contract_id, admin_a, admin_b) = setup_two_of_two(&env);
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    let signers = Vec::from_array(&env, [admin_a, admin_b]);
    client.set_min_stake(&signers, &1_000);
    assert_eq!(client.get_min_stake(), 1_000);
}

#[test]
fn rbac_rejects_duplicate_signers_with_typed_error() {
    let env = Env::default();
    let (contract_id, admin_a, admin_b) = setup_two_of_two(&env);

    let duplicated = Vec::from_array(&env, [admin_a.clone(), admin_a.clone()]);
    let duplicate_result = env.as_contract(&contract_id, || {
        require_admin_approval_with_permission(
            &env,
            &duplicated,
            AdminPermission::UpdateConfig,
        )
    });
    assert_eq!(duplicate_result, Err(ContractError::DuplicateApprovalSigner));

    let distinct = Vec::from_array(&env, [admin_a, admin_b]);
    let distinct_result = env.as_contract(&contract_id, || {
        require_admin_approval_with_permission(&env, &distinct, AdminPermission::UpdateConfig)
    });
    assert_eq!(distinct_result, Ok(()));
}

// #2215: Keep the setter behind multisig approval even if exposed as an entrypoint.
#[test]
fn default_rate_threshold_requires_both_admins_before_writing() {
    use crate::circuit_breaker::{get_default_rate_threshold, set_default_rate_threshold};

    let env = Env::default();
    let (id, admin_a, admin_b) = setup_two_of_two(&env);
    env.as_contract(&id, || {
        let original = get_default_rate_threshold(&env).unwrap();
        let proposed = if original == 500 { 600 } else { 500 };
        let partial = Vec::from_array(&env, [admin_a.clone()]);
        let result = set_default_rate_threshold(&env, partial, proposed);
        assert_eq!(get_default_rate_threshold(&env), Ok(original));
        assert_eq!(result, Err(ContractError::InsufficientSignatures));

        let approved = Vec::from_array(&env, [admin_a, admin_b]);
        assert_eq!(set_default_rate_threshold(&env, approved, proposed), Ok(()));
        assert_eq!(get_default_rate_threshold(&env), Ok(proposed));
    });
}
