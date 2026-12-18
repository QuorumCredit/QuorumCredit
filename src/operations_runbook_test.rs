// Operations runbook tests for the admin configuration setters exposed through the ABI.
//
// These tests exercise each setter end-to-end:
//   * the setter requires admin approval (fails without it, succeeds with it),
//   * the setter enforces the documented bounds, and
//   * the setter persists the new configuration in contract storage.
//
// Covered setters:
//   * `set_dynamic_slash_threshold`   - threshold in bps, bounded to 0..=10_000
//   * `set_loan_size_slash_enabled`   - boolean toggle
//   * `set_loan_size_slash_max_bps`   - max slash in bps, bounded to 0..=10_000
//   * `set_prepayment_penalty_bps`    - penalty in bps, bounded to 0..=10_000
//   * `set_admin_compensation_bps`    - compensation in bps, bounded to 0..=10_000
//   * `fund_admin_compensation`       - transfers tokens into the compensation pool
//   * `set_rate_limit_config`         - rate limit window/amount configuration
//   * `set_role_permissions`          - role -> permission bitmask mapping
//   * `set_multi_tier_thresholds`     - ordered tier thresholds

#![cfg(test)]

use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

use crate::{
    admin,
    types::{
        RateLimitConfig, RolePermissions, MultiTierThresholds, MAX_BPS,
    },
    Contract, ContractClient,
};

/// Deploy the contract and return the client together with an initialized admin.
fn setup() -> (Env, ContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, Contract);
    let client = ContractClient::new(&env, &contract_id);

    let admin_addr = Address::generate(&env);
    client.initialize(&admin_addr);

    (env, client, admin_addr)
}

/// Deploy the contract without mocking auth so approval requirements can be asserted.
fn setup_strict() -> (Env, ContractClient<'static>, Address) {
    let env = Env::default();

    let contract_id = env.register_contract(None, Contract);
    let client = ContractClient::new(&env, &contract_id);

    let admin_addr = Address::generate(&env);
    client.initialize(&admin_addr);

    (env, client, admin_addr)
}

// ---------------------------------------------------------------------------
// set_dynamic_slash_threshold
// ---------------------------------------------------------------------------

#[test]
fn test_set_dynamic_slash_threshold_requires_admin_approval() {
    let (env, client, _admin) = setup_strict();

    // No auth mocked: the approval helper must reject the call.
    let result = client.try_set_dynamic_slash_threshold(&500);
    assert!(result.is_err(), "setter must require admin approval");
    let _ = env;
}

#[test]
fn test_set_dynamic_slash_threshold_updates_config() {
    let (_env, client, _admin) = setup();

    client.set_dynamic_slash_threshold(&500);
    assert_eq!(client.get_dynamic_slash_threshold(), 500);

    client.set_dynamic_slash_threshold(&0);
    assert_eq!(client.get_dynamic_slash_threshold(), 0);

    client.set_dynamic_slash_threshold(&MAX_BPS);
    assert_eq!(client.get_dynamic_slash_threshold(), MAX_BPS);
}

#[test]
fn test_set_dynamic_slash_threshold_enforces_bounds() {
    let (_env, client, _admin) = setup();

    let result = client.try_set_dynamic_slash_threshold(&(MAX_BPS + 1));
    assert!(result.is_err(), "threshold above MAX_BPS must be rejected");
}

// ---------------------------------------------------------------------------
// set_loan_size_slash_enabled
// ---------------------------------------------------------------------------

#[test]
fn test_set_loan_size_slash_enabled_requires_admin_approval() {
    let (_env, client, _admin) = setup_strict();

    let result = client.try_set_loan_size_slash_enabled(&true);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_loan_size_slash_enabled_updates_config() {
    let (_env, client, _admin) = setup();

    client.set_loan_size_slash_enabled(&true);
    assert!(client.get_loan_size_slash_enabled());

    client.set_loan_size_slash_enabled(&false);
    assert!(!client.get_loan_size_slash_enabled());
}

// ---------------------------------------------------------------------------
// set_loan_size_slash_max_bps
// ---------------------------------------------------------------------------

#[test]
fn test_set_loan_size_slash_max_bps_requires_admin_approval() {
    let (_env, client, _admin) = setup_strict();

    let result = client.try_set_loan_size_slash_max_bps(&1_000);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_loan_size_slash_max_bps_updates_config() {
    let (_env, client, _admin) = setup();

    client.set_loan_size_slash_max_bps(&1_000);
    assert_eq!(client.get_loan_size_slash_max_bps(), 1_000);

    client.set_loan_size_slash_max_bps(&0);
    assert_eq!(client.get_loan_size_slash_max_bps(), 0);

    client.set_loan_size_slash_max_bps(&MAX_BPS);
    assert_eq!(client.get_loan_size_slash_max_bps(), MAX_BPS);
}

#[test]
fn test_set_loan_size_slash_max_bps_enforces_bounds() {
    let (_env, client, _admin) = setup();

    let result = client.try_set_loan_size_slash_max_bps(&(MAX_BPS + 1));
    assert!(result.is_err(), "max bps above MAX_BPS must be rejected");
}

// ---------------------------------------------------------------------------
// set_prepayment_penalty_bps
// ---------------------------------------------------------------------------

#[test]
fn test_set_prepayment_penalty_bps_requires_admin_approval() {
    let (_env, client, _admin) = setup_strict();

    let result = client.try_set_prepayment_penalty_bps(&250);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_prepayment_penalty_bps_updates_config() {
    let (_env, client, _admin) = setup();

    client.set_prepayment_penalty_bps(&250);
    assert_eq!(client.get_prepayment_penalty_bps(), 250);

    client.set_prepayment_penalty_bps(&0);
    assert_eq!(client.get_prepayment_penalty_bps(), 0);

    client.set_prepayment_penalty_bps(&MAX_BPS);
    assert_eq!(client.get_prepayment_penalty_bps(), MAX_BPS);
}

#[test]
fn test_set_prepayment_penalty_bps_enforces_bounds() {
    let (_env, client, _admin) = setup();

    let result = client.try_set_prepayment_penalty_bps(&(MAX_BPS + 1));
    assert!(result.is_err(), "penalty above MAX_BPS must be rejected");
}

// ---------------------------------------------------------------------------
// set_admin_compensation_bps
// ---------------------------------------------------------------------------

#[test]
fn test_set_admin_compensation_bps_requires_admin_approval() {
    let (_env, client, _admin) = setup_strict();

    let result = client.try_set_admin_compensation_bps(&100);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_admin_compensation_bps_updates_config() {
    let (_env, client, _admin) = setup();

    client.set_admin_compensation_bps(&100);
    assert_eq!(client.get_admin_compensation_bps(), 100);

    client.set_admin_compensation_bps(&0);
    assert_eq!(client.get_admin_compensation_bps(), 0);

    client.set_admin_compensation_bps(&MAX_BPS);
    assert_eq!(client.get_admin_compensation_bps(), MAX_BPS);
}

#[test]
fn test_set_admin_compensation_bps_enforces_bounds() {
    let (_env, client, _admin) = setup();

    let result = client.try_set_admin_compensation_bps(&(MAX_BPS + 1));
    assert!(result.is_err(), "compensation above MAX_BPS must be rejected");
}

// ---------------------------------------------------------------------------
// fund_admin_compensation
// ---------------------------------------------------------------------------

#[test]
fn test_fund_admin_compensation_requires_admin_approval() {
    let (_env, client, _admin) = setup_strict();

    let result = client.try_fund_admin_compensation(&1_000);
    assert!(result.is_err(), "funding must require admin approval");
}

#[test]
fn test_fund_admin_compensation_updates_pool() {
    let (_env, client, _admin) = setup();

    let before = client.get_admin_compensation_pool();
    client.fund_admin_compensation(&1_000);
    let after = client.get_admin_compensation_pool();

    assert_eq!(after, before + 1_000);
}

#[test]
fn test_fund_admin_compensation_rejects_zero() {
    let (_env, client, _admin) = setup();

    let result = client.try_fund_admin_compensation(&0);
    assert!(result.is_err(), "zero funding amount must be rejected");
}

// ---------------------------------------------------------------------------
// set_rate_limit_config
// ---------------------------------------------------------------------------

#[test]
fn test_set_rate_limit_config_requires_admin_approval() {
    let (env, client, _admin) = setup_strict();

    let config = RateLimitConfig {
        window_seconds: 60,
        max_amount: 10_000,
    };
    let result = client.try_set_rate_limit_config(&config);
    assert!(result.is_err(), "setter must require admin approval");
    let _ = env;
}

#[test]
fn test_set_rate_limit_config_updates_config() {
    let (_env, client, _admin) = setup();

    let config = RateLimitConfig {
        window_seconds: 60,
        max_amount: 10_000,
    };
    client.set_rate_limit_config(&config);

    let stored = client.get_rate_limit_config();
    assert_eq!(stored.window_seconds, 60);
    assert_eq!(stored.max_amount, 10_000);
}

#[test]
fn test_set_rate_limit_config_enforces_bounds() {
    let (_env, client, _admin) = setup();

    // Zero window is not a valid rate limit window.
    let invalid_window = RateLimitConfig {
        window_seconds: 0,
        max_amount: 10_000,
    };
    assert!(
        client.try_set_rate_limit_config(&invalid_window).is_err(),
        "zero window_seconds must be rejected"
    );

    // Zero max amount disables the limit entirely and is not allowed here.
    let invalid_amount = RateLimitConfig {
        window_seconds: 60,
        max_amount: 0,
    };
    assert!(
        client.try_set_rate_limit_config(&invalid_amount).is_err(),
        "zero max_amount must be rejected"
    );
}

// ---------------------------------------------------------------------------
// set_role_permissions
// ---------------------------------------------------------------------------

#[test]
fn test_set_role_permissions_requires_admin_approval() {
    let (env, client, _admin) = setup_strict();

    let role = Address::generate(&env);
    let perms = RolePermissions {
        can_borrow: true,
        can_liquidate: false,
        can_configure: false,
    };
    let result = client.try_set_role_permissions(&role, &perms);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_role_permissions_updates_config() {
    let (env, client, _admin) = setup();

    let role = Address::generate(&env);
    let perms = RolePermissions {
        can_borrow: true,
        can_liquidate: true,
        can_configure: false,
    };
    client.set_role_permissions(&role, &perms);

    let stored = client.get_role_permissions(&role);
    assert!(stored.can_borrow);
    assert!(stored.can_liquidate);
    assert!(!stored.can_configure);
}

#[test]
fn test_set_role_permissions_overwrites_previous() {
    let (env, client, _admin) = setup();

    let role = Address::generate(&env);
    let first = RolePermissions {
        can_borrow: true,
        can_liquidate: true,
        can_configure: true,
    };
    client.set_role_permissions(&role, &first);

    let second = RolePermissions {
        can_borrow: false,
        can_liquidate: false,
        can_configure: false,
    };
    client.set_role_permissions(&role, &second);

    let stored = client.get_role_permissions(&role);
    assert!(!stored.can_borrow);
    assert!(!stored.can_liquidate);
    assert!(!stored.can_configure);
}

// ---------------------------------------------------------------------------
// set_multi_tier_thresholds
// ---------------------------------------------------------------------------

#[test]
fn test_set_multi_tier_thresholds_requires_admin_approval() {
    let (env, client, _admin) = setup_strict();

    let mut thresholds = Vec::new(&env);
    thresholds.push_back(1_000);
    thresholds.push_back(5_000);
    thresholds.push_back(10_000);

    let result = client.try_set_multi_tier_thresholds(&thresholds);
    assert!(result.is_err(), "setter must require admin approval");
}

#[test]
fn test_set_multi_tier_thresholds_updates_config() {
    let (env, client, _admin) = setup();

    let mut thresholds = Vec::new(&env);
    thresholds.push_back(1_000);
    thresholds.push_back(5_000);
    thresholds.push_back(10_000);

    client.set_multi_tier_thresholds(&thresholds);

    let stored = client.get_multi_tier_thresholds();
    assert_eq!(stored.len(), 3);
    assert_eq!(stored.get(0).unwrap(), 1_000);
    assert_eq!(stored.get(1).unwrap(), 5_000);
    assert_eq!(stored.get(2).unwrap(), 10_000);
}

#[test]
fn test_set_multi_tier_thresholds_enforces_ordering() {
    let (env, client, _admin) = setup();

    // Thresholds must be strictly increasing.
    let mut unsorted = Vec::new(&env);
    unsorted.push_back(5_000);
    unsorted.push_back(1_000);

    assert!(
        client.try_set_multi_tier_thresholds(&unsorted).is_err(),
        "non-increasing thresholds must be rejected"
    );

    // Duplicate thresholds are not strictly increasing either.
    let mut duplicate = Vec::new(&env);
    duplicate.push_back(1_000);
    duplicate.push_back(1_000);

    assert!(
        client.try_set_multi_tier_thresholds(&duplicate).is_err(),
        "duplicate thresholds must be rejected"
    );
}

#[test]
fn test_set_multi_tier_thresholds_rejects_empty() {
    let (env, client, _admin) = setup();

    let empty: Vec<u32> = Vec::new(&env);
    assert!(
        client.try_set_multi_tier_thresholds(&empty).is_err(),
        "empty threshold list must be rejected"
    );
}

// ---------------------------------------------------------------------------
// ABI surface check
// ---------------------------------------------------------------------------

#[test]
fn test_operations_runbook_setters_exposed_in_abi() {
    // Compile-time check: every runbook setter must be callable through the
    // generated client, which only exposes functions wired into `lib.rs`.
    let (_env, client, _admin) = setup();

    let _ = client.set_dynamic_slash_threshold;
    let _ = client.set_loan_size_slash_enabled;
    let _ = client.set_loan_size_slash_max_bps;
    let _ = client.set_prepayment_penalty_bps;
    let _ = client.set_admin_compensation_bps;
    let _ = client.fund_admin_compensation;
    let _ = client.set_rate_limit_config;
    let _ = client.set_role_permissions;
    let _ = client.set_multi_tier_thresholds;
}