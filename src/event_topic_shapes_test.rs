//! Indexer decoding tests for events that used to share a topic (issue #2331).
//!
//! An indexer picks a contract event by its topics and then decodes the data
//! with one fixed shape. `("pool", "created")`, `("gov", "propose")` and
//! `("wq", "processed")` were each published with two payload arities, so one
//! of the two shapes was always decoded wrongly. Each emitter now has its own
//! topic; these tests decode every event the way an indexer would — find it by
//! topic, decode the data into the documented tuple — and check that the old
//! shared topic no longer carries the other shape.
//!
//! `scripts/check_event_topic_arity.py` guards the same rule statically for
//! every event in `src/`.

#![cfg(test)]

use crate::types::{DataKey, GovernanceAction, QueuedWithdrawal, VouchRecord};
use crate::{helpers, vouch, QuorumCreditContract, QuorumCreditContractClient};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token::StellarAssetClient,
    xdr, Address, Env, String, TryFromVal, TryIntoVal, Val, Vec,
};

const NOW: u64 = 1_700_000_000;

struct Setup {
    env: Env,
    contract_id: Address,
    admin: Address,
    token: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);

    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let contract_id = env.register_contract(None, QuorumCreditContract);
    QuorumCreditContractClient::new(&env, &contract_id).initialize(
        &deployer,
        &Vec::from_array(&env, [admin.clone()]),
        &1u32,
        &token,
    );
    Setup {
        env,
        contract_id,
        admin,
        token,
    }
}

impl Setup {
    fn client(&self) -> QuorumCreditContractClient<'_> {
        QuorumCreditContractClient::new(&self.env, &self.contract_id)
    }

    fn signers(&self) -> Vec<Address> {
        Vec::from_array(&self.env, [self.admin.clone()])
    }

    fn fund_contract(&self, amount: i128) {
        StellarAssetClient::new(&self.env, &self.token).mint(&self.contract_id, &amount);
    }

    fn seed_vouch(&self, borrower: &Address, voucher: &Address, stake: i128) {
        let record = VouchRecord {
            voucher: voucher.clone(),
            stake,
            vouch_timestamp: 0,
            token: self.token.clone(),
        };
        self.env.as_contract(&self.contract_id, || {
            self.env.storage().persistent().set(
                &DataKey::Vouches(borrower.clone()),
                &Vec::from_array(&self.env, [record]),
            );
        });
    }

    fn seed_withdrawal_queue(&self, borrower: &Address, voucher: &Address) {
        let queued = QueuedWithdrawal {
            voucher: voucher.clone(),
            token: self.token.clone(),
            requested_at: NOW,
            partial: false,
            priority_fee: 0,
        };
        self.env.as_contract(&self.contract_id, || {
            self.env.storage().persistent().set(
                &DataKey::WithdrawalQueue(borrower.clone()),
                &Vec::from_array(&self.env, [queued]),
            );
        });
    }
}

/// Data of every event the contract published under `topics` in the most
/// recent invocation, as an indexer receives it (raw XDR converted to `Val`).
fn published(env: &Env, contract_id: &Address, topics: [&str; 2]) -> std::vec::Vec<Val> {
    let mut found = std::vec::Vec::new();
    for event in env.events().all().filter_by_contract(contract_id).events() {
        let xdr::ContractEventBody::V0(body) = &event.body;
        let same = body.topics.len() == topics.len()
            && body.topics.iter().zip(topics.iter()).all(|(topic, name)| {
                matches!(topic, xdr::ScVal::Symbol(sym) if sym.0.as_slice() == name.as_bytes())
            });
        if same {
            found.push(Val::try_from_val(env, &body.data).unwrap());
        }
    }
    found
}

/// Exactly one event under `topics`; returns its data.
fn only(env: &Env, contract_id: &Address, topics: [&str; 2]) -> Val {
    let found = published(env, contract_id, topics);
    assert_eq!(
        found.len(),
        1,
        "expected one {topics:?} event, found {}",
        found.len()
    );
    found[0]
}

fn arity(env: &Env, data: Val) -> u32 {
    let fields: Vec<Val> = data.try_into_val(env).expect("event data is a tuple");
    fields.len()
}

#[test]
fn staking_pool_created_decodes_as_id_and_token() {
    let s = setup();
    let pool_id = s.client().create_staking_pool(&s.signers(), &s.token);

    let data = only(&s.env, &s.contract_id, ["pool", "created"]);
    assert_eq!(arity(&s.env, data), 2);
    let (id, token): (u64, Address) = data.try_into_val(&s.env).unwrap();
    assert_eq!((id, token), (pool_id, s.token.clone()));
    assert!(published(&s.env, &s.contract_id, ["loanpool", "created"]).is_empty());
}

#[test]
fn loan_pool_created_decodes_as_id_count_and_total() {
    let s = setup();
    let borrower = Address::generate(&s.env);
    let voucher = Address::generate(&s.env);
    let (amount, ratio) = s.env.as_contract(&s.contract_id, || {
        let cfg = helpers::config(&s.env);
        (cfg.min_loan_amount, cfg.max_loan_to_stake_ratio)
    });
    assert!(ratio > 0, "config must allow some loan against stake");
    s.seed_vouch(&borrower, &voucher, amount * 100 / ratio as i128 + 1);
    s.fund_contract(amount);

    let pool_id = s.client().create_loan_pool(
        &s.signers(),
        &Vec::from_array(&s.env, [borrower.clone()]),
        &Vec::from_array(&s.env, [amount]),
    );

    let data = only(&s.env, &s.contract_id, ["loanpool", "created"]);
    assert_eq!(arity(&s.env, data), 3);
    let (id, borrowers, total): (u64, u32, i128) = data.try_into_val(&s.env).unwrap();
    assert_eq!((id, borrowers, total), (pool_id, 1, amount));
    // The staking pool's two-field shape is the only one left on ("pool", "created").
    assert!(published(&s.env, &s.contract_id, ["pool", "created"]).is_empty());
}

#[test]
fn admin_governance_proposal_decodes_as_four_fields() {
    let s = setup();
    let action = GovernanceAction::SetMinVouchers(3);
    let proposal_id = s.client().propose_governance_action(
        &s.admin,
        &action,
        &String::from_str(&s.env, "raise min vouchers"),
    );

    let data = only(&s.env, &s.contract_id, ["gov", "propose"]);
    assert_eq!(arity(&s.env, data), 4);
    let (id, proposer, decoded_action, executable_at): (u64, Address, GovernanceAction, u64) =
        data.try_into_val(&s.env).unwrap();
    assert_eq!(
        (id, proposer, decoded_action),
        (proposal_id, s.admin.clone(), action)
    );
    assert!(executable_at >= NOW);
    assert!(published(&s.env, &s.contract_id, ["dao", "propose"]).is_empty());
}

#[test]
fn dao_proposal_decodes_as_proposer_id_and_description() {
    let s = setup();
    let proposer = Address::generate(&s.env);
    s.client().mint_gov_tokens(&s.signers(), &proposer, &1_000);
    let description = String::from_str(&s.env, "fund the community pool");

    let proposal_id = s.client().create_dao_proposal(&proposer, &description);

    let data = only(&s.env, &s.contract_id, ["dao", "propose"]);
    assert_eq!(arity(&s.env, data), 3);
    let (who, id, text): (Address, u64, String) = data.try_into_val(&s.env).unwrap();
    assert_eq!((who, id, text), (proposer, proposal_id, description));
    // The admin queue's four-field shape is the only one left on ("gov", "propose").
    assert!(published(&s.env, &s.contract_id, ["gov", "propose"]).is_empty());
}

#[test]
fn withdrawal_queue_processed_decodes_with_refunded_stake() {
    let s = setup();
    let borrower = Address::generate(&s.env);
    let voucher = Address::generate(&s.env);
    let stake = 5_000_000;
    s.seed_vouch(&borrower, &voucher, stake);
    s.seed_withdrawal_queue(&borrower, &voucher);
    s.fund_contract(stake);

    s.env.as_contract(&s.contract_id, || {
        vouch::process_withdrawal_queue(&s.env, &borrower);

        let data = only(&s.env, &s.contract_id, ["wq", "processed"]);
        assert_eq!(arity(&s.env, data), 3);
        let (who, for_borrower, refunded): (Address, Address, i128) =
            data.try_into_val(&s.env).unwrap();
        assert_eq!(
            (who, for_borrower, refunded),
            (voucher.clone(), borrower.clone(), stake)
        );
        assert!(published(&s.env, &s.contract_id, ["wq", "batchProc"]).is_empty());
    });
}

#[test]
fn withdrawal_batch_processed_decodes_as_voucher_and_borrower() {
    let s = setup();
    let borrower = Address::generate(&s.env);
    let voucher = Address::generate(&s.env);
    s.seed_withdrawal_queue(&borrower, &voucher);

    s.env.as_contract(&s.contract_id, || {
        assert_eq!(vouch::process_withdrawal_batch(&s.env, &borrower, 1), 1);

        let data = only(&s.env, &s.contract_id, ["wq", "batchProc"]);
        assert_eq!(arity(&s.env, data), 2);
        let (who, for_borrower): (Address, Address) = data.try_into_val(&s.env).unwrap();
        assert_eq!((who, for_borrower), (voucher.clone(), borrower.clone()));
        // The three-field refund shape is the only one left on ("wq", "processed").
        assert!(published(&s.env, &s.contract_id, ["wq", "processed"]).is_empty());
    });
}
