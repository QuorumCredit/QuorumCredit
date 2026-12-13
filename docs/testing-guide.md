# Testing Guide

QuorumCredit uses Rust tests for the Soroban contracts and Node-based tests for the server and dashboard. Run the relevant suite before submitting changes.

## Rust contracts

From the repository root:

```bash
cargo test
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
```

For focused contract work, run the relevant test module or test name with Cargo's `--test` / name-filter options.

## Server

```bash
cd server
npm ci
npm test
npm run coverage
```

## Dashboard

```bash
cd dashboard
npm ci
npm test
npm run coverage
```

## Integration and operational tests

Some integration suites require local services, a configured Stellar network, or environment variables. Review each script's prerequisites before running it. Useful entry points include:

- `scripts/testnet_integration_test.sh`
- `scripts/test_backup_restore.sh`
- `scripts/smoke-tests.sh`

Do not treat a skipped integration test as a passing test. Record any unavailable prerequisites and the exact commands executed in the pull request.

## Pull request checklist

- Add or update regression tests for behavior changes.
- Run formatting and the focused test suite.
- Run the relevant package-wide suite when practical.
- Document any test that could not be run and why.
