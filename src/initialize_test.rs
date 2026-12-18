use crate::{ContractError, QuorumCreditContract};
use soroban_sdk::{Env, Symbol, Val, Vec};

#[test]
fn config_queries_before_initialization_return_not_initialized() {
    let env = Env::default();
    let contract = env.register(QuorumCreditContract, ());

    for query in ["get_token", "get_max_vouchers_per_loan"] {
        let result = env.try_invoke_contract::<Val, ContractError>(
            &contract,
            &Symbol::new(&env, query),
            Vec::new(&env),
        );
        assert!(
            matches!(result, Err(Ok(ContractError::NotInitialized))),
            "{query} returned {result:?}"
        );
    }
}
