use crate::types::{DataKey, LoanStatus, UserRole};
use crate::{helpers, ContractError, QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env, Vec,
};

fn setup(env: &Env) -> Address {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let token = env.register_stellar_asset_contract_v2(admin.clone());
    let id = env.register_contract(None, QuorumCreditContract);
    QuorumCreditContractClient::new(env, &id).initialize(
        &Address::generate(env),
        &Vec::from_array(env, [admin]),
        &1,
        &token.address(),
    );
    id
}

// #2213: A public check and a loan or vouch must consume the same allowance.
#[test]
fn public_and_enforced_checks_share_the_configured_window() {
    let env = Env::default();
    let id = setup(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    let user = Address::generate(&env);
    env.as_contract(&id, || {
        let mut cfg = helpers::config(&env);
        cfg.rate_limit_config.enabled = true;
        cfg.rate_limit_config.window_secs = 30;
        cfg.rate_limit_config.max_calls = 1;
        env.storage().instance().set(&DataKey::Config, &cfg);
    });

    let enforce = || env.as_contract(&id, || helpers::check_rate_limit(&env, &user));
    env.ledger().set_timestamp(100);
    assert_eq!(enforce(), Ok(()));
    env.ledger().set_timestamp(129);
    assert_eq!(enforce(), Err(ContractError::RateLimitExceeded));
    assert!(!client.check_rate_limit(&user, &UserRole::User));

    // At the exact boundary the public call takes the first slot of the new window.
    env.ledger().set_timestamp(130);
    assert!(client.check_rate_limit(&user, &UserRole::User));
    assert_eq!(enforce(), Err(ContractError::RateLimitExceeded));
    assert!(!client.check_rate_limit(&user, &UserRole::User));
}

// #2214: Batch size errors must be distinguishable from a lack of funds.
#[test]
fn batch_loan_status_rejects_empty_input() {
    let env = Env::default();
    let id = setup(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    assert_eq!(
        client.try_batch_loan_status(&Vec::new(&env)),
        Err(Ok(ContractError::EmptyBatch))
    );
}

fn borrowers(env: &Env, count: u32) -> Vec<Address> {
    let mut addresses = Vec::new(env);
    for _ in 0..count {
        addresses.push_back(Address::generate(env));
    }
    addresses
}

#[test]
fn batch_loan_status_returns_all_100_results_in_order() {
    let env = Env::default();
    let id = setup(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    let input = borrowers(&env, 100);
    let results = client.batch_loan_status(&input);
    assert_eq!(results.len(), 100);
    for (result, borrower) in results.iter().zip(input.iter()) {
        assert_eq!(result.borrower, borrower);
        assert_eq!(result.status, LoanStatus::None);
    }
}

#[test]
fn batch_loan_status_rejects_101_borrowers() {
    let env = Env::default();
    let id = setup(&env);
    let client = QuorumCreditContractClient::new(&env, &id);
    assert_eq!(
        client.try_batch_loan_status(&borrowers(&env, 101)),
        Err(Ok(ContractError::BatchTooLarge))
    );
}
