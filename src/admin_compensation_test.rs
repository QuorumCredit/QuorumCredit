use crate::types::DataKey;
use crate::{admin, helpers, ContractError, QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

#[test]
fn claim_rejects_overflow_near_max_pool_without_recording_a_payout() {
    let env = Env::default();
    env.mock_all_auths();
    let deployer = Address::generate(&env);
    let claimant = Address::generate(&env);
    let admins = Vec::from_array(&env, [claimant.clone()]);
    let token = env
        .register_stellar_asset_contract_v2(claimant.clone())
        .address();
    let contract_id = env.register_contract(None, QuorumCreditContract);
    let client = QuorumCreditContractClient::new(&env, &contract_id);
    client.initialize(&deployer, &admins, &1, &token);

    // Call the internal function directly because it has no public entry point.
    env.as_contract(&contract_id, || {
        let storage = env.storage().instance();
        let mut cfg = helpers::config(&env);
        cfg.admin_compensation_bps = 100;
        storage.set(&DataKey::Config, &cfg);
        let pool = i128::MAX - 1;
        storage.set(&DataKey::AdminCompensation, &pool);

        assert_eq!(
            admin::claim_admin_compensation(env.clone(), claimant.clone()),
            Err(ContractError::ArithmeticOverflow),
        );
        assert_eq!(storage.get(&DataKey::AdminCompensation), Some(pool));
        assert!(!storage.has(&DataKey::AdminLastClaim(claimant)));
    });
}
