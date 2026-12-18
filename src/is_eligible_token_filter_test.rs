// Tests for multi-token eligibility and bridge validation.

use crate::vouch::{
    is_eligible_multi_token, is_eligible_token, is_bridge_validated, set_bridge_validated,
    total_vouched_all_tokens, VouchRecord, VouchStorage,
};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Env, Vec};

fn setup() -> (Env, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, VouchStorage);
    let borrower = Address::generate(&env);
    let voucher = Address::generate(&env);

    (env, contract_id, borrower, voucher)
}

#[test]
fn test_multi_token_eligibility_matches_single_token_for_one_token() {
    let (env, contract_id, borrower, voucher) = setup();

    let token = Address::generate(&env);
    let amount: i128 = 1_000;

    env.as_contract(&contract_id, || {
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token, amount);
    });

    let single = env.as_contract(&contract_id, || {
        is_eligible_token(&env, &borrower, &token, amount)
    });

    let mut tokens = Vec::new(&env);
    tokens.push_back(token.clone());

    let multi = env.as_contract(&contract_id, || {
        is_eligible_multi_token(&env, &borrower, &tokens, amount)
    });

    assert_eq!(
        multi, single,
        "multi-token eligibility must match single-token eligibility for a single token"
    );
}

#[test]
fn test_multi_token_eligibility_requires_all_tokens() {
    let (env, contract_id, borrower, voucher) = setup();

    let token_a = Address::generate(&env);
    let token_b = Address::generate(&env);
    let amount: i128 = 500;

    env.as_contract(&contract_id, || {
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token_a, amount);
    });

    let mut tokens = Vec::new(&env);
    tokens.push_back(token_a.clone());
    tokens.push_back(token_b.clone());

    let eligible = env.as_contract(&contract_id, || {
        is_eligible_multi_token(&env, &borrower, &tokens, amount)
    });

    assert!(
        !eligible,
        "borrower must not be eligible when one of the requested tokens is unvouched"
    );
}

#[test]
fn test_total_vouched_all_tokens_aggregates() {
    let (env, contract_id, borrower, voucher) = setup();

    let token_a = Address::generate(&env);
    let token_b = Address::generate(&env);
    let voucher_two = Address::generate(&env);

    env.as_contract(&contract_id, || {
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token_a, 400);
        VouchStorage::add_vouch(&env, &voucher_two, &borrower, &token_a, 100);
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token_b, 250);
    });

    let total = env.as_contract(&contract_id, || {
        total_vouched_all_tokens(&env, &borrower)
    });

    assert_eq!(
        total, 750,
        "total_vouched_all_tokens must sum vouches across all tokens"
    );
}

#[test]
fn test_total_vouched_all_tokens_zero_when_no_vouches() {
    let (env, contract_id, borrower, _voucher) = setup();

    let total = env.as_contract(&contract_id, || {
        total_vouched_all_tokens(&env, &borrower)
    });

    assert_eq!(total, 0, "total must be zero for a borrower with no vouches");
}

#[test]
fn test_bridge_validation_flag_round_trip() {
    let (env, contract_id, borrower, voucher) = setup();

    let token = Address::generate(&env);

    env.as_contract(&contract_id, || {
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token, 300);
    });

    let initial = env.as_contract(&contract_id, || {
        is_bridge_validated(&env, &voucher, &borrower, &token)
    });
    assert!(!initial, "bridge validation must default to false");

    env.as_contract(&contract_id, || {
        set_bridge_validated(&env, &voucher, &borrower, &token, true);
    });

    let after_set = env.as_contract(&contract_id, || {
        is_bridge_validated(&env, &voucher, &borrower, &token)
    });
    assert!(after_set, "bridge validation must be true after being set");

    env.as_contract(&contract_id, || {
        set_bridge_validated(&env, &voucher, &borrower, &token, false);
    });

    let after_unset = env.as_contract(&contract_id, || {
        is_bridge_validated(&env, &voucher, &borrower, &token)
    });
    assert!(!after_unset, "bridge validation must be false after being unset");
}

#[test]
fn test_bridge_validation_is_scoped_per_vouch() {
    let (env, contract_id, borrower, voucher) = setup();

    let token_a = Address::generate(&env);
    let token_b = Address::generate(&env);

    env.as_contract(&contract_id, || {
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token_a, 300);
        VouchStorage::add_vouch(&env, &voucher, &borrower, &token_b, 300);
        set_bridge_validated(&env, &voucher, &borrower, &token_a, true);
    });

    let validated_a = env.as_contract(&contract_id, || {
        is_bridge_validated(&env, &voucher, &borrower, &token_a)
    });
    let validated_b = env.as_contract(&contract_id, || {
        is_bridge_validated(&env, &voucher, &borrower, &token_b)
    });

    assert!(validated_a, "token A vouch should be bridge validated");
    assert!(
        !validated_b,
        "bridge validation must not leak to other token vouches"
    );
}