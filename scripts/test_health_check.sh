#!/bin/bash
# test_health_check.sh — Regression tests for scripts/health-check.sh (Issue #2310).
#
# Asserts that dependency checks:
#   1. pass for a healthy service (positive control)
#   2. fail for a degraded service whose body contains the substring "status":"ok"
#   3. fail for an HTTP 500 whose body contains "status":"ok"
#   4. fail within the timeout when the endpoint hangs
#
# Usage: ./scripts/test_health_check.sh
# Requires: bash, curl, jq, bc, python3

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAKE_SERVER="$SCRIPT_DIR/lib/fake_http_server.py"

for cmd in curl jq bc python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found: $cmd" >&2
    exit 1
  fi
done

# shellcheck disable=SC1091
source "$SCRIPT_DIR/health-check.sh"

WORK_DIR="$(mktemp -d)"
SERVER_PID=""
PASSED=0
FAILED=0

cleanup() {
  stop_server
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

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
  BASE_URL="http://127.0.0.1:$(cat "$port_file")"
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

# --- 1. Healthy service passes ------------------------------------------------
start_server healthy
assert_passes "healthy backend dependencies pass" check_dependencies backend "$BASE_URL"
assert_passes "healthy performance baseline passes" check_performance_baseline "$BASE_URL" backend
stop_server

# --- 2. Degraded body containing "status":"ok" as a substring must fail -------
start_server degraded
assert_fails "degraded service with nested status ok fails dependency check" \
  check_dependencies backend "$BASE_URL"
stop_server

# --- 3. HTTP 500 whose body contains "status":"ok" must fail ------------------
start_server fail500
assert_fails "HTTP 500 containing status ok fails dependency check" \
  check_dependencies backend "$BASE_URL"
stop_server

# --- 4. Hung endpoint must time out ------------------------------------------
start_server hang
export HEALTH_CURL_TIMEOUT=1
start_time=$(date +%s)
assert_fails "hung endpoint fails within the timeout" check_status_ok "$BASE_URL/health/db"
elapsed=$(( $(date +%s) - start_time ))
if (( elapsed > 10 )); then
  echo "FAIL: hung endpoint took ${elapsed}s; expected the 1s timeout to apply"
  FAILED=$((FAILED + 1))
else
  echo "PASS: hung endpoint returned in ${elapsed}s"
  PASSED=$((PASSED + 1))
fi
unset HEALTH_CURL_TIMEOUT
stop_server

echo
echo "Passed: $PASSED  Failed: $FAILED"
if (( FAILED > 0 )); then
  exit 1
fi
