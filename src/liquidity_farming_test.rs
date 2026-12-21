//! Issues #978 and #2268: liquidity farming through the contract ABI.
#![cfg(test)]

use crate::errors::ContractError;
use crate::{QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Vec,
};

struct Fixture {
    env: Env,
    client: QuorumCreditContractClient<'static>,
    contract_id: Address,
    admins: Vec<Address>,
    lp_token: Address,
    reward_token: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let lp_token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let reward_token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let contract_id = env.register(QuorumCreditContract, ());
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&admin, &admins, &1, &lp_token);
    client.add_allowed_token(&admins, &reward_token);
    env.ledger().with_mut(|l| l.timestamp = 1_000);

    Fixture { env, client, contract_id, admins, lp_token, reward_token }
}

impl Fixture {
    /// A pool emitting 1 reward unit per second, funded with `budget`.
    fn pool(&self, reward_token: &Address, budget: i128) -> u64 {
        let id = self
            .client
            .create_farm_pool(&self.admins, &self.lp_token, reward_token, &1);
        let funder = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, reward_token).mint(&funder, &budget);
        self.client.fund_farm_rewards(&funder, &id, &budget);
        id
    }

    fn lp(&self, pool_id: u64, amount: i128) -> Address {
        let lp = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.lp_token).mint(&lp, &amount);
        self.client.add_liquidity(&lp, &pool_id, &amount);
        lp
    }

    fn at(&self, timestamp: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = timestamp);
    }

    fn balance(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }
}

#[test]
fn test_pool_ids_are_unique_within_one_ledger() {
    let f = setup();
    let first = f.pool(&f.reward_token, 10);
    let second = f.pool(&f.reward_token, 10);
    assert_ne!(first, second);
}

#[test]
fn test_deposit_and_withdrawal_move_lp_tokens() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 1_000);
    let lp = f.lp(pool, 400);
    assert_eq!(f.balance(&f.lp_token, &f.contract_id), 400);

    f.client.remove_liquidity(&lp, &pool, &150);

    assert_eq!(f.balance(&f.lp_token, &lp), 150);
    assert_eq!(f.balance(&f.lp_token, &f.contract_id), 250);
    assert_eq!(
        f.client.try_remove_liquidity(&lp, &pool, &251),
        Err(Ok(ContractError::InsufficientFunds))
    );
}

#[test]
fn test_rewards_follow_time_weighted_share_and_survive_full_withdrawal() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 1_000);
    let early = f.lp(pool, 1_000);
    f.at(1_100);
    let late = f.lp(pool, 1_000);
    f.at(1_200);
    f.client.remove_liquidity(&early, &pool, &1_000);
    f.at(1_300);

    assert_eq!(f.client.calculate_pending_rewards(&pool, &early), 150);
    assert_eq!(f.client.claim_farming_rewards(&early, &pool), 150);
    assert_eq!(f.client.claim_farming_rewards(&late, &pool), 150);
    assert_eq!(f.balance(&f.reward_token, &early), 150);
}

#[test]
fn test_emission_stops_when_the_budget_is_spent() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 40);
    let lp = f.lp(pool, 1_000);
    // Tokens held for other purposes must not be paid out as rewards.
    StellarAssetClient::new(&f.env, &f.reward_token).mint(&f.contract_id, &1_000_000);
    f.at(5_000);

    assert_eq!(f.client.claim_farming_rewards(&lp, &pool), 40);
    assert_eq!(f.client.get_farm_pool(&pool).unallocated_rewards, 0);
}

#[test]
fn test_rate_and_multiplier_changes_are_not_retroactive() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 10_000);
    let lp = f.lp(pool, 1_000);
    f.at(1_100);
    f.client.set_pool_reward_rate(&f.admins, &pool, &3);
    f.at(1_200);
    f.client.set_seasonal_multiplier(&f.admins, &pool, &2_000);
    f.at(1_300);

    assert_eq!(f.client.calculate_pending_rewards(&pool, &lp), 100 + 300 + 600);
}

#[test]
fn test_compounding_over_two_periods() {
    let f = setup();
    let pool = f.pool(&f.lp_token, 10_000);
    let compounder = f.lp(pool, 1_000);
    let holder = f.lp(pool, 1_000);

    // Period 1: 100 units split evenly.
    f.at(1_100);
    f.client.compound_rewards(&compounder, &pool);
    assert_eq!(f.client.get_farming_position(&pool, &compounder).liquidity_amount, 1_050);

    // Period 2: 205 units split 1_050 : 1_000.
    f.at(1_305);
    f.client.compound_rewards(&compounder, &pool);

    let position = f.client.get_farming_position(&pool, &compounder);
    assert_eq!(position.liquidity_amount, 1_155);
    assert_eq!(position.total_rewards_claimed, 155);
    assert_eq!(f.client.calculate_pending_rewards(&pool, &holder), 150);
    assert_eq!(f.client.get_farm_pool(&pool).total_liquidity, 2_155);

    // The compounded principal is backed by the funded budget.
    f.client.remove_liquidity(&compounder, &pool, &1_155);
    assert_eq!(f.balance(&f.lp_token, &compounder), 1_155);
}

#[test]
fn test_compounding_requires_matching_reward_token() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 1_000);
    let lp = f.lp(pool, 100);

    assert_eq!(
        f.client.try_compound_rewards(&lp, &pool),
        Err(Ok(ContractError::InvalidToken))
    );
}

#[test]
fn test_deactivated_pool_rejects_deposits_but_allows_exit() {
    let f = setup();
    let pool = f.pool(&f.reward_token, 1_000);
    let lp = f.lp(pool, 100);
    f.client.deactivate_farm_pool(&f.admins, &pool);
    StellarAssetClient::new(&f.env, &f.lp_token).mint(&lp, &100);

    assert_eq!(
        f.client.try_add_liquidity(&lp, &pool, &100),
        Err(Ok(ContractError::StakingPoolNotActive))
    );
    f.client.remove_liquidity(&lp, &pool, &100);
    assert_eq!(f.balance(&f.lp_token, &lp), 200);
}
