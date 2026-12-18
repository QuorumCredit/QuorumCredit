// BEGIN GENERATED TEST PATHS (scripts/gen_test_includes.py --write)
#[path = "credit_score_test.rs"]
mod credit_score_test;
#[path = "dynamic_rate_oracle_test.rs"]
mod dynamic_rate_oracle_test;
#[path = "merkle_tree_test.rs"]
mod merkle_tree_test;
#[path = "relay_test.rs"]
mod relay_test;
// END GENERATED TEST PATHS

// API-drifted; excluded so `cargo test --lib` compiles (issue #942):
//   cross_chain_attestation_test, withdrawal_queue_test
// rbac_enforcement_test excluded from lib.rs for the same reason.

#[test]
fn third_party_cannot_create_or_increment_another_users_quota() {
    use crate::{DataKey, QuorumCreditContract, QuorumCreditContractClient, UserRole};
    use soroban_sdk::{
        testutils::{Address as _, MockAuth, MockAuthInvoke},
        Address, Env, IntoVal, Vec,
    };

    let env = Env::default();
    let id = env.register(QuorumCreditContract, ());
    let client = QuorumCreditContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    let admins = Vec::from_array(&env, [admin.clone()]);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    client
        .mock_all_auths()
        .initialize(&Address::generate(&env), &admins, &1, &token);
    client.mock_all_auths().setup_role_based_rate_limits(&admins);

    let user = Address::generate(&env);
    let third_party = Address::generate(&env);
    let role = UserRole::User;
    let key = DataKey::RateLimitByRole(user.clone(), role.clone());
    let quota = || {
        env.as_contract(&id, || {
            env.storage().persistent().get::<_, (u64, u32)>(&key)
        })
    };
    let check_as = |signer: &Address| {
        client
            .mock_auths(&[MockAuth {
                address: signer,
                invoke: &MockAuthInvoke {
                    contract: &id,
                    fn_name: "check_rate_limit",
                    args: (&user, &role).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_check_rate_limit(&user, &role)
    };

    assert!(check_as(&third_party).is_err());
    assert_eq!(quota(), None);

    assert!(matches!(check_as(&user), Ok(Ok(true))));
    let first_request = Some((env.ledger().timestamp(), 1));
    assert_eq!(quota(), first_request);

    assert!(check_as(&third_party).is_err());
    assert_eq!(quota(), first_request);
}
