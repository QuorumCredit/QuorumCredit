use quorum_credit::{QuorumCreditContract, QuorumCreditContractClient};
use quorum_credit::types::DataKey;
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Env, String,
};

#[test]
fn rejected_appeal_treasury_can_be_withdrawn() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| ledger.timestamp = 120);

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let voucher1 = Address::generate(&env);
    let voucher2 = Address::generate(&env);
    let recipient = Address::generate(&env);
    let admins = vec![&env, admin.clone()];

    let token_id = env.register_stellar_asset_contract_v2(admin.clone());
    let token = token_id.address();
    let contract_id = env.register_contract(None, QuorumCreditContract);
    let token_admin = StellarAssetClient::new(&env, &token);
    token_admin.mint(&contract_id, &1_000_000_000);
    token_admin.mint(&voucher1, &1_000_000);
    token_admin.mint(&voucher2, &1_000_000);

    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &admins, &1u32, &token);
    client.vouch(&voucher1, &borrower, &1_000, &token);
    client.vouch(&voucher2, &borrower, &100, &token);
    client.request_loan(&borrower, &1_000, &86_400, &String::from_str(&env, ""), &token);
    client.vote_slash(&voucher1, &borrower, &true);
    client.vote_slash(&voucher2, &borrower, &true);
    client.execute_slash_vote(&borrower);
    client.appeal_slash(&borrower);
    client.vote_appeal(&voucher2, &borrower, &false);

    let escrow = env.as_contract(&contract_id, || {
        env.storage()
            .persistent()
            .get::<DataKey, quorum_credit::types::SlashEscrow>(
                &DataKey::SlashEscrow(borrower.clone()),
            )
            .expect("slash escrow should exist")
    });
    env.ledger().with_mut(|ledger| ledger.timestamp = escrow.release_timestamp + 1);
    client.finalize_appeal(&borrower);

    let credited = client.get_slash_treasury_balance();
    assert!(credited > 0, "rejected appeal should credit the treasury");

    client.slash_treasury(&vec![&env, admin], &recipient);
    assert_eq!(client.get_slash_treasury_balance(), 0);
    assert_eq!(TokenClient::new(&env, &token).balance(&recipient), credited);
}

#[test]
fn legacy_persistent_treasury_balance_migrates_once() {
    let env = Env::default();
    env.mock_all_auths();
    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let token_admin_address = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(token_admin_address.clone()).address();
    let contract_id = env.register_contract(None, QuorumCreditContract);
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &vec![&env, admin.clone()], &1u32, &token);

    env.as_contract(&contract_id, || {
        env.storage().persistent().set(&DataKey::SlashTreasury, &700i128);
        env.storage().instance().set(&DataKey::SlashTreasury, &300i128);
        assert_eq!(quorum_credit::helpers::slash_treasury_balance(&env).unwrap(), 1_000);
        assert!(!env.storage().persistent().has(&DataKey::SlashTreasury));
        assert_eq!(quorum_credit::helpers::slash_treasury_balance(&env).unwrap(), 1_000);
        quorum_credit::helpers::deduct_slash_balance(&env, 1_000).unwrap();
        assert_eq!(quorum_credit::helpers::slash_treasury_balance(&env).unwrap(), 0);
    });
}
