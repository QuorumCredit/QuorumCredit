//! Issue #2264: `sbt_staking` must be reachable through the contract ABI.
//! The stake read must match the stored stake, and stake/claim must work
//! end-to-end through the exposed entry points.

use crate::errors::ContractError;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, Vec,
};

const THIRTY_DAYS: u64 = 30 * 24 * 60 * 60;

/// Deploy and initialize the contract, funding the holder with stake tokens.
/// Returns the env, contract id, and the holder.
fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token_id = env.register_stellar_asset_contract_v2(admin.clone());
    let token = StellarAssetClient::new(&env, &token_id.address());
    let contract_id = env.register_contract(None, QuorumCreditContract);
    token.mint(&contract_id, &1_000_000_000);
    QuorumCreditContractClient::new(&env, &contract_id).initialize(
        &deployer,
        &admins,
        &1,
        &token_id.address(),
    );

    let holder = Address::generate(&env);
    token.mint(&holder, &10_000_000);
    env.ledger().with_mut(|l| l.timestamp = 1_000);
    (env, contract_id, holder)
}

#[test]
fn stake_read_matches_stored_stake() {
    let (env, contract_id, holder) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    let amount: i128 = 100_000;

    assert!(client.get_sbt_stake(&holder, &1).is_none());

    client.stake_sbt(&holder, &1, &amount, &THIRTY_DAYS);

    let stake = client.get_sbt_stake(&holder, &1).unwrap();
    assert_eq!(stake.sbt_id, 1);
    assert_eq!(stake.holder, holder);
    assert_eq!(stake.amount, amount);
    assert_eq!(stake.lock_duration_secs, THIRTY_DAYS);
    assert_eq!(stake.staked_at, 1_000);
    assert_eq!(stake.unlocks_at, 1_000 + THIRTY_DAYS);
    assert_eq!(
        stake.reward,
        crate::sbt_staking::calculate_sbt_reward(amount, THIRTY_DAYS)
    );
    assert!(!stake.claimed);
}

#[test]
fn claim_is_rejected_before_unlock_and_succeeds_after() {
    let (env, contract_id, holder) = setup();
    let client = QuorumCreditContractClient::new(&env, &contract_id);

    client.stake_sbt(&holder, &1, &100_000, &THIRTY_DAYS);

    assert!(matches!(
        client.try_claim_sbt_reward(&holder, &1),
        Err(Ok(ContractError::StakeNotUnlocked))
    ));

    let unlocks_at = client.get_sbt_stake(&holder, &1).unwrap().unlocks_at;
    env.ledger().with_mut(|l| l.timestamp = unlocks_at);
    client.claim_sbt_reward(&holder, &1);

    let stake = client.get_sbt_stake(&holder, &1).unwrap();
    assert!(stake.claimed);
}
