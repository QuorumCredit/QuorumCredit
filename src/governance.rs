use crate::errors::ContractError;
use crate::helpers::{
    config, get_active_loan_record, get_latest_loan_record, has_active_loan,
    is_zero_address, require_admin_approval, require_governance_participant, require_not_paused,
};
use crate::types::{
    AdminRemovalProposal, AppealStatus, DataKey, LoanStatus, PendingSlashRecord,
    SlashAppealRecord, SlashEscrowAppealRecord, SlashEscrow,
    SlashingReportRecord, SlashRecord, SlashThresholdProposal, SlashVoteRecord,
    TimelockAction, TimelockProposal,
    VouchRecord, BPS_DENOMINATOR, APPEAL_OVERRIDE_QUORUM_BPS, MONTHLY_PERIOD_SECS,
    SLASH_APPEAL_PERIOD, VoteSlashResult, DEFAULT_SLASH_VOTE_QUORUM_BPS,
};
use soroban_sdk::{panic_with_error, symbol_short, Address, Env, String, Vec};

/// Issue #1069: Resolve the effective voter for a voucher, following delegation chain.
/// Returns the final delegate if one exists, otherwise the original voucher.
pub fn resolve_vote_delegation(env: &Env, voucher: &Address) -> Address {
    let mut current = voucher.clone();
    let mut visited: Vec<Address> = Vec::new(env);
    visited.push_back(current.clone());
    
    // Follow delegation chain (max 10 hops to prevent infinite loops)
    for _ in 0..10 {
        if let Some(delegate) = env
            .storage()
            .persistent()
            .get(&DataKey::VoteDelegation(current.clone()))
        {
            // Check for circular delegation
            if visited.iter().any(|a| a == delegate) {
                break;
            }
            current = delegate;
            visited.push_back(current.clone());
        } else {
            break;
        }
    }
    
    current
}

/// Issue #1069: Get the effective stake for a voucher, considering delegation.
/// If the voucher has delegated their vote, returns 0 (delegate votes with their own stake).
/// Otherwise returns the voucher's actual stake.
pub fn get_effective_vote_stake(
    env: &Env,
    voucher: &Address,
    borrower: &Address,
) -> Result<i128, ContractError> {
    let vouches: Vec<VouchRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::Vouches(borrower.clone()))
        .unwrap_or(Vec::new(env));
    
    let vouch_rec = vouches
        .iter()
        .find(|v| v.voucher == *voucher)
        .ok_or(ContractError::VoucherNotFound)?;
    
    // Check if this voucher has delegated their vote
    let effective_voter = resolve_vote_delegation(env, voucher);
    
    // If the effective voter is different from this voucher, this voucher's stake
    // is counted under the delegate's vote, not their own
    if effective_voter != *voucher {
        Ok(0)
    } else {
        Ok(vouch_rec.stake)
    }
}

/// Cast a governance vote on whether `borrower` should be slashed.
///
/// - Only active vouchers (those with a stake in `Vouches(borrower)`) may vote.
/// - Votes are weighted by the voucher's current stake.
/// - When `approve_stake * BPS_DENOMINATOR / total_stake >= quorum_bps`, slash is auto-executed.
/// Issue #1069: Delegate vote to another address for governance votes.
/// The delegate can vote on behalf of the voucher with the voucher's stake.
pub fn delegate_vote(
    env: Env,
    voucher: Address,
    delegate: Address,
) -> Result<(), ContractError> {
    voucher.require_auth();
    require_not_paused(&env)?;

    if voucher == delegate {
        return Err(ContractError::InvalidStateTransition);
    }

    // Check for circular delegation
    let mut visited: Vec<Address> = Vec::new(&env);
    visited.push_back(voucher.clone());
    
    let mut current = delegate.clone();
    for _ in 0..10 {
        if current == voucher {
            return Err(ContractError::CircularDelegation);
        }
        
        if let Some(next_delegate) = env
            .storage()
            .persistent()
            .get(&DataKey::VoteDelegation(current.clone()))
        {
            if visited.iter().any(|a| a == next_delegate) {
                break;
            }
            visited.push_back(next_delegate.clone());
            current = next_delegate;
        } else {
            break;
        }
    }

    // Store the delegation
    env.storage()
        .persistent()
        .set(&DataKey::VoteDelegation(voucher.clone()), &delegate);

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("delegated")),
        (voucher, delegate),
    );

    Ok(())
}

/// Issue #1069: Revoke a previously delegated vote.
pub fn revoke_vote_delegation(
    env: Env,
    voucher: Address,
) -> Result<(), ContractError> {
    voucher.require_auth();
    require_not_paused(&env)?;

    // Check if delegation exists
    if env
        .storage()
        .persistent()
        .get::<DataKey, Address>(&DataKey::VoteDelegation(voucher.clone()))
        .is_none()
    {
        return Err(ContractError::DelegationNotFound);
    }

    // Remove the delegation
    env.storage()
        .persistent()
        .remove(&DataKey::VoteDelegation(voucher.clone()));

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("revoked")),
        (voucher,),
    );

    Ok(())
}

/// Issue #1069: Get the delegate for a voucher, if any.
pub fn get_vote_delegate(env: Env, voucher: Address) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::VoteDelegation(voucher))
}

pub fn vote_slash(
    env: Env,
    voter: Address,
    borrower: Address,
    approve: bool,
) -> Result<VoteSlashResult, ContractError> {
    voter.require_auth();
    require_not_paused(&env)?;

    // Check for an already-executed vote first (before the active-loan guard).
    let existing_vote: Option<SlashVoteRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::SlashVote(borrower.clone()));
    if let Some(ref v) = existing_vote {
        if v.executed {
            return Err(ContractError::SlashAlreadyExecuted);
        }
    }

    let cfg = config(&env);
    let now = env.ledger().timestamp();

    // Enforce slash cooldown (time since last *executed* slash).
    if cfg.slash_cooldown_seconds > 0 {
        if let Some(last) = env
            .storage()
            .persistent()
            .get(&DataKey::LastSlashedAt(borrower.clone()))
        {
            if now.saturating_sub(last) < cfg.slash_cooldown_seconds {
                return Err(ContractError::SlashCooldownActive);
            }
        }
    }

    // If the borrower's latest loan is already repaid, panic with a clear message.
    if let Some(latest) = get_latest_loan_record(&env, &borrower) {
        assert!(
            latest.status != LoanStatus::Repaid,
            "loan already repaid"
        );
    }

    // Borrower must have an active loan to be slashable.
    let loan = get_active_loan_record(&env, &borrower)?;
    if loan.status != crate::types::LoanStatus::Active {
        return Err(ContractError::NoActiveLoan);
    }

    // Fetch vouches and find all stakes the voter is eligible to cast (own stake + delegated stake).
    let vouches: Vec<VouchRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::Vouches(borrower.clone()))
        .unwrap_or(Vec::new(&env));

    // Issue #1069: Resolve delegation - if this voucher has delegated, the delegate votes with this stake
    let effective_voter = resolve_vote_delegation(&env, &voter);
    let actual_voter = if effective_voter != voter {
        // This voucher's stake is counted under the delegate's vote
        // The delegate should call vote_slash separately
        return Ok(VoteSlashResult::DelegateWillVote); // Silently succeed - delegate will vote
    } else {
        voter.clone()
    };

    let voucher_stake = vouches
        .iter()
        .find(|v| v.voucher == actual_voter)
        .map(|v| v.stake)
        .ok_or(ContractError::VoucherNotFound)?;

    // Issue #1069: Calculate total stake including delegated votes
    // For each delegate, sum up their own stake plus all delegated stakes
    let mut total_stake: i128 = 0;
    let mut effective_stake: i128 = voucher_stake;
    
    for v in vouches.iter() {
        let voter = resolve_vote_delegation(&env, &v.voucher);
        if voter == v.voucher {
            // This voucher votes for themselves
            total_stake += v.stake;
        } else if voter == actual_voter {
            // This voucher's stake is delegated to the actual voter
            effective_stake += v.stake;
            total_stake += v.stake;
        } else {
            // Delegated to someone else, still counts in total
            total_stake += v.stake;
        }
    }

    // Load or initialise the vote record.
    let mut vote: SlashVoteRecord = env
        .storage()
        .persistent()
        .get(&DataKey::SlashVote(borrower.clone()))
        .unwrap_or(SlashVoteRecord {
            approve_stake: 0,
            reject_stake: 0,
            voters: Vec::new(&env),
            executed: false,
        });

    if vote.executed {
        if has_active_loan(&env, &borrower) {
            // This is a fresh loan — reset the vote record for the new proposal.
            vote = SlashVoteRecord {
                approve_stake: 0,
                reject_stake: 0,
                voters: Vec::new(&env),
                executed: false,
            };
        } else {
            panic_with_error!(&env, ContractError::SlashAlreadyExecuted);
        }
    }

    // Prevent double-voting by the effective voter.
    if vote.voters.iter().any(|v| resolve_vote_delegation(&env, &v) == actual_voter) {
        return Err(ContractError::AlreadyVoted);
    }

    if approve {
        vote.approve_stake = vote.approve_stake.checked_add(effective_stake).ok_or(ContractError::ArithmeticError)?;
    } else {
        vote.reject_stake = vote.reject_stake.checked_add(effective_stake).ok_or(ContractError::ArithmeticError)?;
    }
    vote.voters.push_back(actual_voter.clone());

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("voted")),
        (actual_voter.clone(), borrower.clone(), approve, effective_stake),
    );

    // Check quorum using the effective total stake.
    let quorum_bps: u32 = env
        .storage()
        .instance()
        .get(&DataKey::SlashVoteQuorum)
        .unwrap_or(DEFAULT_SLASH_VOTE_QUORUM_BPS);

    // Use ceiling division to prevent rounding down
    let quorum_reached = total_stake > 0
        && (vote.approve_stake.checked_mul(BPS_DENOMINATOR).ok_or(ContractError::ArithmeticError)?
            .checked_add(total_stake).ok_or(ContractError::ArithmeticError)?
            .checked_sub(1).ok_or(ContractError::ArithmeticError)?) / total_stake
            >= quorum_bps as i128;

    if quorum_reached {
        vote.executed = true;
        env.storage()
            .persistent()
            .set(&DataKey::SlashVote(borrower.clone()), &vote);

        // Instead of immediately executing, create a pending slash record
        let cfg = config(&env);
        let now = env.ledger().timestamp();
        let executable_at = now
            .checked_add(cfg.slash_delay_seconds)
            .ok_or(ContractError::ArithmeticOverflow)?;

        let pending_slash = PendingSlashRecord {
            borrower: borrower.clone(),
            approved_at: now,
            executable_at,
            executed: false,
        };

        env.storage()
            .persistent()
            .set(&DataKey::PendingSlashExecution(borrower.clone()), &pending_slash);

        env.events().publish(
            (symbol_short!("gov"), symbol_short!("slsh_pend")),
            (borrower.clone(), now, executable_at),
        );
    } else {
        env.storage()
            .persistent()
            .set(&DataKey::SlashVote(borrower.clone()), &vote);
    }

    Ok(VoteSlashResult::VoteCounted)
}

/// Returns the current slash vote record for a borrower, if any.
pub fn get_slash_vote(env: Env, borrower: Address) -> Option<SlashVoteRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::SlashVote(borrower))
}

/// Set the quorum threshold (in basis points) required to auto-execute a slash.
/// Requires admin approval â€” called from admin module.
pub fn set_slash_vote_quorum(env: &Env, quorum_bps: u32) {
    if quorum_bps > 10_000 {
        panic_with_error!(env, ContractError::InvalidBps);
    }
    env.storage()
        .instance()
        .set(&DataKey::SlashVoteQuorum, &quorum_bps);
}

pub fn get_slash_vote_quorum(env: Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::SlashVoteQuorum)
        .unwrap_or(DEFAULT_SLASH_VOTE_QUORUM_BPS)
}

/// Ceiling of `total_stake * quorum_bps / BPS_DENOMINATOR`.
///
/// Returns `ArithmeticError` if either intermediate step overflows, so an
/// oversized stake total surfaces as a visible error instead of silently
/// producing an unreachable `i128::MAX` threshold (issue #2106).
pub fn quorum_stake_required(total_stake: i128, quorum_bps: u32) -> Result<i128, ContractError> {
    let numerator = total_stake
        .checked_mul(quorum_bps as i128)
        .ok_or(ContractError::ArithmeticError)?;
    let rounded_up = numerator
        .checked_add(BPS_DENOMINATOR - 1)
        .ok_or(ContractError::ArithmeticError)?;
    Ok(rounded_up / BPS_DENOMINATOR)
}

/// Execute a slash vote if quorum has been met.
/// Anyone can call this function to execute a slash once quorum is reached.
/// Requires approximately 2/3 (6667 bps) of total vouched stake to have approved.
pub fn execute_slash_vote(env: Env, borrower: Address) -> Result<(), ContractError> {
    require_not_paused(&env)?;

    let vote: crate::types::SlashVoteRecord = env
        .storage()
        .persistent()
        .get(&DataKey::SlashVote(borrower.clone()))
        .ok_or(ContractError::SlashVoteNotFound)?;

    if vote.executed {
        return Err(ContractError::SlashAlreadyExecuted);
    }

    // Get total stake for the borrower
    let vouches: Vec<VouchRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::Vouches(borrower.clone()))
        .unwrap_or(Vec::new(&env));
    let total_stake: i128 = vouches
        .iter()
        .try_fold(0i128, |acc, v| acc.checked_add(v.stake))
        .ok_or(ContractError::ArithmeticError)?;

    // Retrieve quorum threshold (default ≈ 66.67%)
    let quorum_bps: u32 = env
        .storage()
        .instance()
        .get(&DataKey::SlashVoteQuorum)
        .unwrap_or(DEFAULT_SLASH_VOTE_QUORUM_BPS);

    // Calculate required quorum stake using ceiling division. Overflow is reported
    // as ArithmeticError rather than saturating to i128::MAX (issue #2106).
    let quorum_stake = quorum_stake_required(total_stake, quorum_bps)?;

    // Check if approval stake meets quorum
    if vote.approve_stake < quorum_stake {
        return Err(ContractError::QuorumNotMet);
    }

    // Mark as executed and execute the slash
    let mut updated_vote = vote;
    updated_vote.executed = true;
    env.storage()
        .persistent()
        .set(&DataKey::SlashVote(borrower.clone()), &updated_vote);

    execute_slash(&env, &borrower)?;

    Ok(())
}

/// Execute a pending slash after the delay period has passed.
/// Anyone can call this function to execute a pending slash once the delay has elapsed.
pub fn execute_pending_slash(env: Env, borrower: Address) -> Result<(), ContractError> {
    require_not_paused(&env)?;

    let pending_slash: PendingSlashRecord = env
        .storage()
        .persistent()
        .get(&DataKey::PendingSlashExecution(borrower.clone()))
        .ok_or(ContractError::SlashVoteNotFound)?;

    if pending_slash.executed {
        return Err(ContractError::SlashAlreadyExecuted);
    }

    // Check if delay period has passed
    let now = env.ledger().timestamp();
    if now < pending_slash.executable_at {
        return Err(ContractError::DelayNotElapsed);
    }

    // Mark as executed and execute the slash
    let mut updated_pending = pending_slash;
    updated_pending.executed = true;
    env.storage()
        .persistent()
        .set(&DataKey::PendingSlashExecution(borrower.clone()), &updated_pending);

    execute_slash(&env, &borrower)?;

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("slsh_exec")),
        (borrower.clone(), now),
    );

    Ok(())
}

// â”€â”€ Internal â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

fn next_slash_id(env: &Env) -> Result<u64, ContractError> {
    let id = env
        .storage()
        .instance()
        .get(&DataKey::SlashRecordCounter)
        .unwrap_or(0u64)
        .checked_add(1)
        .ok_or(ContractError::ArithmeticOverflow)?;
    env.storage()
        .instance()
        .set(&DataKey::SlashRecordCounter, &id);
    Ok(id)
}

pub fn get_slash_record(env: Env, slash_id: u64) -> Option<SlashRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::SlashRecord(slash_id))
}

pub fn get_slash_record_for_borrower(env: Env, borrower: Address) -> Option<SlashRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::SlashAudit(borrower))
}

pub fn reverse_slash(
    env: Env,
    admin_signers: Vec<Address>,
    slash_id: u64,
    reason: soroban_sdk::String,
) -> Result<(), ContractError> {
    require_not_paused(&env)?;
    require_admin_approval(&env, &admin_signers);

    let mut record: SlashRecord = env
        .storage()
        .persistent()
        .get(&DataKey::SlashRecord(slash_id))
        .ok_or(ContractError::SlashRecordNotFound)?;

    if record.reversed {
        return Err(ContractError::SlashAlreadyReversed);
    }

    let loan = get_latest_loan_record(&env, &record.borrower).ok_or(ContractError::NoActiveLoan)?;
    let token = soroban_sdk::token::Client::new(&env, &loan.token_address);
    let contract = env.current_contract_address();

    token.transfer(&contract, &record.borrower, &record.total_slashed);

    record.reversed = true;
    record.reversal_reason = Some(reason.clone());

    env.storage()
        .persistent()
        .set(&DataKey::SlashRecord(slash_id), &record);
    env.storage()
        .persistent()
        .set(&DataKey::SlashAudit(record.borrower.clone()), &record);

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("rev_slsh")),
        (slash_id, record.borrower.clone(), reason),
    );

    Ok(())
}

fn execute_slash(env: &Env, borrower: &Address) -> Result<(), ContractError> {
    let cfg = config(env);
    let now = env.ledger().timestamp();

    if cfg.slash_cooldown_seconds > 0 {
        if let Some(last) = env
            .storage()
            .persistent()
            .get(&DataKey::LastSlashedAt(borrower.clone()))
        {
            if now.saturating_sub(last) < cfg.slash_cooldown_seconds {
                return Err(ContractError::SlashCooldownActive);
            }
        }
    }

    let vouches: Vec<VouchRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::Vouches(borrower.clone()))
        .unwrap_or(Vec::new(env));

    let mut loan = get_active_loan_record(env, borrower)?;
    if loan.status == LoanStatus::Defaulted {
        panic_with_error!(env, ContractError::SlashAlreadyExecuted);
    }
    let loan_token = soroban_sdk::token::Client::new(env, &loan.token_address);

    // Calculate total stake backing this borrower (used for loan-size scaling)
    let _total_stake: i128 = vouches.iter().map(|v| v.stake).sum();

    // Calculate effective slash basis points based on default count (graduated penalties).
    // Note: the dynamic-health calculation is intentionally not used here —
    // the graduated default_count logic is the authoritative rate for execute_slash.
    let default_count: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::DefaultCount(borrower.clone()))
        .unwrap_or(0);
    let base_slash_bps = cfg.slash_bps;
    let mut effective_slash_bps = base_slash_bps + (default_count as i128) * 500;
    if effective_slash_bps > 10_000 {
        effective_slash_bps = 10_000;
    }

    let mut total_slashed: i128 = 0;
    let mut remaining_vouches: Vec<VouchRecord> = Vec::new(env);

    for v in vouches.iter() {
        if v.token != loan.token_address {
            // Return non-matching-token vouches in full to their owner.
            if !is_zero_address(env, &v.token) {
                let other_token = soroban_sdk::token::Client::new(env, &v.token);
                other_token.transfer(&env.current_contract_address(), &v.voucher, &v.stake);
            }
            remaining_vouches.push_back(v);
            continue;
        }
        let slash_amount = v.stake.checked_mul(effective_slash_bps).ok_or(ContractError::ArithmeticError)? / BPS_DENOMINATOR;
        let remaining = v.stake.checked_sub(slash_amount).ok_or(ContractError::ArithmeticError)?;
        total_slashed = total_slashed.checked_add(slash_amount).ok_or(ContractError::ArithmeticError)?;

        if remaining > 0 {
            loan_token.transfer(&env.current_contract_address(), &v.voucher, &remaining);
        }

        let mut stats: crate::types::VoucherStats = env
            .storage()
            .persistent()
            .get(&DataKey::VoucherStats(v.voucher.clone()))
            .unwrap_or(crate::types::VoucherStats {
                successful_vouches: 0,
                total_vouches_slashed: 0,
                total_yield_earned: 0,
                total_slashed: 0,
            });
        stats.total_vouches_slashed += 1;
        stats.total_slashed += slash_amount;
        env.storage()
            .persistent()
            .set(&DataKey::VoucherStats(v.voucher.clone()), &stats);

        // Issue #1422: refresh this voucher's fraud score off the updated
        // slash history so suspicious vouching patterns get flagged.
        crate::detection::update_fraud_score(env.clone(), v.voucher.clone())?;
    }

    env.storage()
        .persistent()
        .set(&DataKey::LastSlashedAt(borrower.clone()), &now);

    // Store slashed funds in escrow instead of immediately burning
    let release_timestamp = now + crate::types::SLASH_ESCROW_PERIOD;
    env.storage()
        .persistent()
        .set(&DataKey::SlashEscrow(borrower.clone()), &(total_slashed, release_timestamp));

    loan.status = LoanStatus::Defaulted;
    env.storage()
        .persistent()
        .set(&DataKey::Loan(loan.id), &loan);
    env.storage()
        .persistent()
        .set(&DataKey::LatestLoan(borrower.clone()), &loan.id);
    env.storage()
        .persistent()
        .remove(&DataKey::ActiveLoan(borrower.clone()));

    let count: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::DefaultCount(borrower.clone()))
        .unwrap_or(0);
    env.storage()
        .persistent()
        .set(&DataKey::DefaultCount(borrower.clone()), &(count + 1));
    crate::helpers::increment_total_default_count(&env);

    // Issue #1413: Demote loyalty tier on default
    crate::loyalty::record_default_for_loyalty(&env, borrower);

    if remaining_vouches.is_empty() {
        env.storage()
            .persistent()
            .remove(&DataKey::Vouches(borrower.clone()));
    } else {
        env.storage()
            .persistent()
        .set(&DataKey::Vouches(borrower.clone()), &remaining_vouches);
    }

    let slash_id = next_slash_id(env)?;
    let record = SlashRecord {
        slash_id,
        borrower: borrower.clone(),
        loan_id: loan.id,
        loan_amount: loan.amount,
        total_slashed,
        slash_timestamp: now,
        recovery_amount: 0,
        reversal_reason: None,
        reversed: false,
        effective_slash_bps,
    };
    env.storage()
        .persistent()
        .set(&DataKey::SlashRecord(slash_id), &record);
    env.storage()
        .persistent()
        .set(&DataKey::SlashAudit(borrower.clone()), &record);

    // Issue #1444: Maintain per-month index of slash IDs for O(slashes-in-month) reporting
    let month_id = now / MONTHLY_PERIOD_SECS;
    let mut month_slashes: Vec<u64> = env
        .storage()
        .persistent()
        .get(&DataKey::SlashesByMonth(month_id))
        .unwrap_or_else(|| Vec::new(env));
    month_slashes.push_back(slash_id);
    env.storage()
        .persistent()
        .set(&DataKey::SlashesByMonth(month_id), &month_slashes);

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("slashed")),
        (borrower.clone(), total_slashed, slash_id, effective_slash_bps),
    );

    // Process withdrawal queue after slash is executed (Issue #10)
    crate::vouch::process_withdrawal_queue(env, borrower);

    Ok(())
}

/// Public wrapper for execute_slash used by the lazy_slash queue mechanism.
/// This allows the lazy_slash module to execute slashes without duplicating logic.
pub fn execute_slash_for_lazy_queue(env: &Env, borrower: &Address) -> Result<(), ContractError> {
    execute_slash(env, borrower)
}

/// â”€â”€ Issue 109: Slash Proposal Confirmation Window â”€â”€
///
/// Implements a two-step slash with timelock pattern:
/// 1. propose_slash: Admin creates a proposal, sets execution time (eta)
/// 2. execute_slash_proposal: After delay, anyone can execute

/// Propose a slash action with a delay before execution.
/// This implements the "confirmation window" for the slash action.

pub fn propose_slash(
    env: Env,
    proposer: Address,
    borrower: Address,
    delay_secs: u64,
) -> Result<u64, ContractError> {
    proposer.require_auth();
    require_not_paused(&env)?;

    // Verify borrower has an active loan
    let _loan = get_active_loan_record(&env, &borrower)?;

    // Get or initialize timelock counter
    let proposal_id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TimelockCounter)
        .unwrap_or(0u64)
        .checked_add(1)
        .ok_or(ContractError::ArithmeticOverflow)?;

    let eta = env.ledger().timestamp() + delay_secs;

    let proposal = TimelockProposal {
        id: proposal_id,
        action: TimelockAction::Slash(borrower.clone()),
        proposer: proposer.clone(),
        eta,
        executed: false,
        cancelled: false,
    };

    env.storage()
        .instance()
        .set(&DataKey::Timelock(proposal_id), &proposal);
    env.storage()
        .instance()
        .set(&DataKey::TimelockCounter, &proposal_id);

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("proposed")),
        (proposal_id, proposer, borrower, eta),
    );

    Ok(proposal_id)
}

/// Execute a previously proposed slash action after the delay has passed.
pub fn execute_slash_proposal(env: Env, proposal_id: u64) -> Result<(), ContractError> {
    require_not_paused(&env)?;

    // Get the proposal
    let mut proposal: TimelockProposal = env
        .storage()
        .instance()
        .get(&DataKey::Timelock(proposal_id))
        .ok_or(ContractError::ProposalNotFound)?;

    // Check proposal state
    if proposal.executed {
        return Err(ContractError::SlashAlreadyExecuted);
    }
    if proposal.cancelled {
        return Err(ContractError::InvalidStateTransition);
    }

    // Check delay has passed
    if env.ledger().timestamp() < proposal.eta {
        return Err(ContractError::TimelockNotReady);
    }

    // Check expiry (72 hours from eta)
    const TIMELOCK_EXPIRY: u64 = 72 * 60 * 60;
    if env.ledger().timestamp() > proposal.eta + TIMELOCK_EXPIRY {
        return Err(ContractError::TimelockExpired);
    }

    // Extract borrower from the Slash action
    if let TimelockAction::Slash(borrower) = &proposal.action {
        // Mark as executed before calling execute_slash to prevent reentrancy
        proposal.executed = true;
        env.storage()
            .instance()
            .set(&DataKey::Timelock(proposal_id), &proposal);

        // Execute the slash
        execute_slash(&env, borrower)?;

        env.events().publish(
            (symbol_short!("gov"), symbol_short!("executed")),
            (proposal_id, borrower.clone()),
        );

        Ok(())
    } else {
        // Only Slash actions are supported by this entry point.
        Err(ContractError::InvalidGovernanceAction)
    }
}

/// Cancel a pending slash proposal (only by proposer or admin).
pub fn cancel_slash_proposal(
    env: Env,
    caller: Address,
    proposal_id: u64,
) -> Result<(), ContractError> {
    caller.require_auth();

    let mut proposal: TimelockProposal = env
        .storage()
        .instance()
        .get(&DataKey::Timelock(proposal_id))
        .ok_or(ContractError::ProposalNotFound)?;

    // Only proposer can cancel
    if caller != proposal.proposer {
        panic_with_error!(&env, ContractError::UnauthorizedCaller);
    }

    if proposal.executed || proposal.cancelled {
        return Err(ContractError::SlashAlreadyExecuted);
    }

    proposal.cancelled = true;
    env.storage()
        .instance()
        .set(&DataKey::Timelock(proposal_id), &proposal);

    env.events().publish(
        (symbol_short!("gov"), symbol_short!("cancelled")),
        (proposal_id, caller),
    );

    Ok(())
}

/// Get a timelock proposal by ID.
pub fn get_timelock_proposal(env: Env, proposal_id: u64) -> Option<TimelockProposal> {
    env.storage()
        .instance()
        .get(&DataKey::Timelock(proposal_id))
}

/// Issue #552: Appeal a slash decision with evidence. Only the slashed voucher can appeal.
pub fn appeal_slash_with_evidence(
    env: Env,
    voucher: Address,
    borrower: Address,
    evidence_hash: soroban_sdk::BytesN<32>,
) -> Result<(), ContractError> {
    voucher.require_auth();
    require_not_paused(&env)?;

    // Issue #1450: Mutual exclusion — reject if a #841 escrow appeal is already pending.
    if let Some(escrow) = env
        .storage()
        .persistent()
        .get::<DataKey, SlashEscrow>(&DataKey::SlashEscrow(borrower.clone()))
    {
        if escrow.status == AppealStatus::Pending {
            return Err(ContractError::AppealAlreadyPending);
        }
    }

    // Verify the loan was defaulted
    let loan = get_latest_loan_record(&env, &borrower)
        .ok_or(ContractError::NoActiveLoan)?;
    if loan.status != LoanStatus::Defaulted {
        return Err(ContractError::NoActiveLoan);
    }

    // Create appeal record
    let appeal = SlashAppealRecord {
        borrower: borrower.clone(),
        voucher: voucher.clone(),
        evidence_hash,
        appeal_timestamp: