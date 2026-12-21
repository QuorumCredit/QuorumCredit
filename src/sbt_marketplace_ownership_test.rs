//! Tests for issue #2165: SBT Marketplace Listing Does Not Verify That the Caller Owns the SBT
#[cfg(test)]
mod sbt_marketplace_ownership_tests {
    use crate::errors::ContractError;
    use crate::{QuorumCreditContract, QuorumCreditContractClient};
    use soroban_sdk::{
        testutils::Address as _,
        Address, Bytes, Env, Vec,
    };

    #[test]
    fn non_owner_cannot_list_sbt_in_marketplace() {
        let env = Env::default();
        env.mock_all_auths();

        let deployer = Address::generate(&env);
        let admin = Address::generate(&env);
        let admins = Vec::from_array(&env, [admin.clone()]);
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let contract_id = env.register(QuorumCreditContract, ());
        let client = QuorumCreditContractClient::new(&env, &contract_id);
        client.initialize(&deployer, &admins, &1, &token_id.address());

        let owner = Address::generate(&env);
        let non_owner = Address::generate(&env);
        let sbt_id: u64 = 42;

        client.set_sbt_owner(&admins, &sbt_id, &owner);
        let metadata = Bytes::from_slice(&env, b"credential metadata");
        let tag = Bytes::from_slice(&env, b"identity");

        assert_eq!(
            client.try_list_sbt_in_marketplace(&non_owner, &sbt_id, &metadata, &tag),
            Err(Ok(ContractError::UnauthorizedCaller))
        );
        client.list_sbt_in_marketplace(&owner, &sbt_id, &metadata, &tag);
    }
}
