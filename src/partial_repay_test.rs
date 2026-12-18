#![cfg(test)]

use crate::{LoanContract, LoanContractClient, LoanError};
use soroban_sdk::{testutils::Address as _, Address, Env};

fn setup() -> (Env, LoanContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, LoanContract);
    let client = LoanContractClient::new(&env, &contract_id);
    let borrower = Address::generate(&env);
    (env, client, borrower)
}

#[test]
fn test_enable_auto_repay_borrower_opt_in() {
    let (env, client, borrower) = setup();
    let token = Address::generate(&env);
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);

    // Borrower opts into automatic repayment.
    client.enable_auto_repay(&borrower, &loan_id);

    assert!(client.is_auto_repay_enabled(&loan_id));
}

#[test]
fn test_disable_auto_repay_borrower_opt_out() {
    let (env, client, borrower) = setup();
    let token = Address::generate(&env);
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);

    client.enable_auto_repay(&borrower, &loan_id);
    assert!(client.is_auto_repay_enabled(&loan_id));

    // Borrower opts out of automatic repayment.
    client.disable_auto_repay(&borrower, &loan_id);

    assert!(!client.is_auto_repay_enabled(&loan_id));
}

#[test]
#[should_panic]
fn test_enable_auto_repay_requires_borrower_auth() {
    let env = Env::default();
    // Do NOT mock auths: the borrower's authorization must be required.
    let contract_id = env.register_contract(None, LoanContract);
    let client = LoanContractClient::new(&env, &contract_id);
    let borrower = Address::generate(&env);
    let token = Address::generate(&env);

    env.mock_all_auths();
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);

    // Clear mocked auths by using a fresh env without auth mocking.
    let env2 = Env::default();
    let contract_id2 = env2.register_contract(None, LoanContract);
    let client2 = LoanContractClient::new(&env2, &contract_id2);
    let borrower2 = Address::generate(&env2);
    let token2 = Address::generate(&env2);

    env2.mock_all_auths();
    let loan_id2 = client2.create_loan(&borrower2, &1_000, &token2, &10);
    env2.set_auths(&[]);

    // Non-borrower / unauthenticated call must be rejected.
    client2.enable_auto_repay(&borrower2, &loan_id2);
    let _ = (loan_id, borrower);
}

#[test]
#[should_panic]
fn test_disable_auto_repay_requires_borrower_auth() {
    let env = Env::default();
    let contract_id = env.register_contract(None, LoanContract);
    let client = LoanContractClient::new(&env, &contract_id);
    let borrower = Address::generate(&env);
    let token = Address::generate(&env);

    env.mock_all_auths();
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);
    client.enable_auto_repay(&borrower, &loan_id);
    env.set_auths(&[]);

    // Unauthenticated opt-out must be rejected.
    client.disable_auto_repay(&borrower, &loan_id);
}

#[test]
fn test_enable_auto_repay_with_insufficient_balance() {
    let (env, client, borrower) = setup();
    let token = Address::generate(&env);
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);

    // Borrower has no balance to cover the installment. Enabling auto-repay
    // is still permitted; the flag is recorded and the automatic repayment
    // attempt is skipped (no funds are moved) until the balance is sufficient.
    client.enable_auto_repay(&borrower, &loan_id);

    assert!(client.is_auto_repay_enabled(&loan_id));

    // Attempting to process auto-repay with insufficient balance must not
    // transfer funds and must leave the loan outstanding.
    let result = client.try_process_auto_repay(&loan_id);
    assert!(result.is_err() || result.unwrap().is_none());

    // Loan remains active and auto-repay stays enabled for future attempts.
    assert!(client.is_auto_repay_enabled(&loan_id));
    let loan = client.get_loan(&loan_id);
    assert_eq!(loan.remaining_amount, 1_000);
}

#[test]
fn test_disable_auto_repay_with_insufficient_balance() {
    let (env, client, borrower) = setup();
    let token = Address::generate(&env);
    let loan_id = client.create_loan(&borrower, &1_000, &token, &10);

    client.enable_auto_repay(&borrower, &loan_id);

    // Opting out must always succeed regardless of balance.
    client.disable_auto_repay(&borrower, &loan_id);

    assert!(!client.is_auto_repay_enabled(&loan_id));
}