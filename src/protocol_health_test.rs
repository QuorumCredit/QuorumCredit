use crate::{helpers, loan, types::DataKey, QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

#[test]
fn funded_persistent_reserve_adds_four_thousand_health_points() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let deployer = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let contract = env.register_contract(None, QuorumCreditContract);
    let admins = Vec::from_array(&env, [admin]);
    QuorumCreditContractClient::new(&env, &contract).initialize(&deployer, &admins, &1, &token);

    env.as_contract(&contract, || {
        // Missing and explicitly empty reserves must not contribute solvency.
        assert_eq!(loan::get_yield_reserve_balance(env.clone()), 0);
        assert_eq!(helpers::calculate_protocol_health_score(&env), 6_000);

        loan::set_yield_reserve(env.clone(), admins.clone(), 100).unwrap();
        assert_eq!(loan::get_yield_reserve_balance(env.clone()), 100);
        assert_eq!(helpers::calculate_protocol_health_score(&env), 10_000);

        loan::set_yield_reserve(env.clone(), admins, 0).unwrap();
        assert_eq!(helpers::calculate_protocol_health_score(&env), 6_000);

        // A same-named instance entry is unrelated to the canonical reserve.
        env.storage()
            .instance()
            .set(&DataKey::YieldReserve, &999_i128);
        assert_eq!(loan::get_yield_reserve_balance(env.clone()), 0);
        assert_eq!(helpers::calculate_protocol_health_score(&env), 6_000);
    });
}
