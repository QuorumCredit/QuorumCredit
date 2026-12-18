//! Issue #2267: multi-token entrypoints, exercised through the contract ABI.
#![cfg(test)]

use crate::errors::ContractError;
use crate::types::DataKey;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    Address, Env, String, Vec,
};

struct Setup {
    env: Env,
    client: QuorumCreditContractClient<'static>,
    contract_id: Address,
    token: Address,
    admins: Vec<Address>,
}

fn new_token(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token = new_token(&env);
    let contract_id = env.register(QuorumCreditContract, ());
    StellarAssetClient::new(&env, &token).mint(&contract_id, &1_000_000_000);

    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&admin, &admins, &1, &token);
    env.ledger().with_mut(|l| l.timestamp = 120);

    Setup { env, client, contract_id, token, admins }
}

/// Opens a loan in the primary token and returns (borrower, loan id).
fn open_loan(s: &Setup) -> (Address, u64) {
    let borrower = Address::generate(&s.env);
    let voucher = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.token).mint(&voucher, &10_000_000);
    s.client.vouch(&voucher, &borrower, &10_000_000, &s.token);
    s.client.request_loan(
        &borrower,
        &5_000_000,
        &10_000_000,
        &String::from_str(&s.env, "swap test"),
        &s.token,
    );
    let loan_id = s.client.get_loan(&borrower).unwrap().id;
    (borrower, loan_id)
}

/// An allow-listed token with a 1:1 swap price, funded to `holder`.
fn swap_token(s: &Setup, holder: &Address) -> Address {
    let token = new_token(&s.env);
    s.client.add_allowed_token(&s.admins, &token);
    s.client.set_bridge_token_price(&s.admins, &token, &10_000);
    s.client.set_bridge_token_price(&s.admins, &s.token, &10_000);
    StellarAssetClient::new(&s.env, &token).mint(holder, &1_000_000);
    token
}

#[test]
fn test_register_bridged_token() {
    let s = setup();
    let token = new_token(&s.env);
    let bridge = Address::generate(&s.env);
    let source = Address::generate(&s.env);

    assert_eq!(
        s.client
            .try_register_bridge_token(&s.admins, &token, &bridge, &source, &1, &5_000),
        Err(Ok(ContractError::UnauthorizedCaller))
    );

    s.client.set_approved_bridge(&s.admins, &bridge, &true);
    s.client
        .register_bridge_token(&s.admins, &token, &bridge, &source, &1, &5_000);

    let metadata = s.client.get_bridge_metadata(&token).unwrap();
    assert_eq!((metadata.source_chain_id, metadata.price_bps), (1, 5_000));
    let swap_price = |s: &Setup| {
        s.env.as_contract(&s.contract_id, || {
            s.env
                .storage()
                .persistent()
                .get::<_, i128>(&DataKey::BridgeTokenPrice(token.clone()))
        })
    };
    assert_eq!(swap_price(&s), Some(5_000));

    s.client.update_bridge_token_price(&s.admins, &token, &7_000);
    assert_eq!(swap_price(&s), Some(7_000));
}

#[test]
fn test_register_bridged_token_requires_admin() {
    let s = setup();
    let outsider = Vec::from_array(&s.env, [Address::generate(&s.env)]);
    let any = Address::generate(&s.env);

    assert!(s
        .client
        .try_register_bridge_token(&outsider, &any, &any, &any, &1, &5_000)
        .is_err());
}

#[test]
fn test_swap_authorization_is_enforced_on_repayment() {
    let s = setup();
    let (borrower, loan_id) = open_loan(&s);
    let authorized = swap_token(&s, &borrower);
    let unauthorized = swap_token(&s, &borrower);

    s.client.configure_loan_token_swap(
        &s.admins,
        &loan_id,
        &s.token,
        &Vec::from_array(&s.env, [authorized.clone()]),
        &Address::generate(&s.env),
        &100,
    );

    assert!(s.client.is_token_swap_allowed(&loan_id, &authorized));
    assert!(!s.client.is_token_swap_allowed(&loan_id, &unauthorized));
    assert_eq!(
        s.client.try_repay_with_swap(&borrower, &unauthorized, &1_000),
        Err(Ok(ContractError::InvalidToken))
    );

    s.client.repay_with_swap(&borrower, &authorized, &1_000);
    assert_eq!(s.client.get_loan(&borrower).unwrap().amount_repaid, 1_000);
}

#[test]
fn test_swap_config_primary_token_must_match_loan() {
    let s = setup();
    let (_borrower, loan_id) = open_loan(&s);
    let other = new_token(&s.env);

    assert_eq!(
        s.client.try_configure_loan_token_swap(
            &s.admins,
            &loan_id,
            &other,
            &Vec::new(&s.env),
            &other,
            &100,
        ),
        Err(Ok(ContractError::InvalidToken))
    );
}

#[test]
fn test_held_reentrancy_guard_blocks_swap_repayment() {
    let s = setup();
    let (borrower, _loan_id) = open_loan(&s);
    let token = swap_token(&s, &borrower);
    s.env.as_contract(&s.contract_id, || {
        crate::multitoken_support::acquire_reentrancy_guard(&s.env).unwrap();
    });

    assert_eq!(
        s.client.try_repay_with_swap(&borrower, &token, &1_000),
        Err(Ok(ContractError::Reentrancy))
    );
}

#[test]
fn test_tier_bonuses_drive_the_dynamic_yield() {
    let s = setup();
    s.client.set_token_liquidity_tier(&s.admins, &s.token, &3);
    assert_eq!(s.client.calculate_dynamic_yield_bps(&200, &s.token), 500);

    s.client.set_liquidity_tier_yield_bonuses(
        &s.admins,
        &Vec::from_array(&s.env, [0i128, 10, 20, 30]),
    );
    assert_eq!(s.client.calculate_dynamic_yield_bps(&200, &s.token), 230);
}
