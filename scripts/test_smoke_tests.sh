#!/bin/bash
# test_smoke_tests.sh — Regression tests for scripts/smoke-tests.sh (Issue #2309).
#
# Runs the smoke-test functions against a local fake endpoint and asserts that:
#   1. a healthy endpoint passes (positive control for the fake server)
#   2. an HTTP 500 whose body contains the expected text FAILS
#   3. a hung endpoint FAILS within the configured timeout instead of stalling
#
# Usage: ./scripts/test_smoke_tests.sh
# Requires: bash, curl, jq, python3

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAKE_SERVER="$SCRIPT_DIR/lib/fake_http_server.py"

for cmd in curl jq python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found: $cmd" >&2
    exit 1
  fi
done

# Load the functions under test without running main().
# shellcheck disable=SC1091
source "$SCRIPT_DIR/smoke-tests.sh"

WORK_DIR="$(mktemp -d)"
SERVER_PID=""
PASSED=0
FAILED=0

cleanup() {
  stop_server
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Starts the fake endpoint in the given mode and sets BASE_URL.
start_server() {
  local mode=$1
  local port_file="$WORK_DIR/port"
  rm -f "$port_file"
  python3 "$FAKE_SERVER" "$mode" >"$port_file" 2>/dev/null &
  SERVER_PID=$!
  for _ in $(seq 1 50); do
    if [[ -s "$port_file" ]]; then break; fi
    sleep 0.1
  done
  local port
  port=$(cat "$port_file")
  BASE_URL="http://127.0.0.1:${port}"
}

stop_server() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
}

assert_passes() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS: $name"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL: $name (expected success)"
    FAILED=$((FAILED + 1))
  fi
}

assert_fails() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then
    echo "FAIL: $name (expected failure, got success)"
    FAILED=$((FAILED + 1))
  else
    echo "PASS: $name"
    PASSED=$((PASSED + 1))
  fi
}

# --- 1. Positive control: healthy endpoint passes every backend check ------
start_server healthy
assert_passes "healthy backend endpoint passes smoke tests" run_backend_tests "$BASE_URL"
assert_passes "healthy dashboard endpoint passes smoke tests" run_dashboard_tests "$BASE_URL"
stop_server

# --- 2. HTTP 500 that echoes the expected text must fail -------------------
start_server fail500
assert_fails "HTTP 500 containing expected text fails backend smoke tests" run_backend_tests "$BASE_URL"
assert_fails "HTTP 500 containing expected text fails indexer smoke tests" run_indexer_tests "$BASE_URL"
stop_server

# --- 3. Hung endpoint must time out, not stall ------------------------------
start_server hang
export SMOKE_CURL_TIMEOUT=1
start_time=$(date +%s)
assert_fails "hung endpoint fails within the timeout" run_backend_tests "$BASE_URL"
elapsed=$(( $(date +%s) - start_time ))
if (( elapsed > 10 )); then
  echo "FAIL: hung endpoint took ${elapsed}s; expected the 1s timeout to apply"
  FAILED=$((FAILED + 1))
else
  echo "PASS: hung endpoint returned in ${elapsed}s"
  PASSED=$((PASSED + 1))
fi
unset SMOKE_CURL_TIMEOUT
stop_server

echo
echo "Passed: $PASSED  Failed: $FAILED"
if (( FAILED > 0 )); then
  exit 1
fi
