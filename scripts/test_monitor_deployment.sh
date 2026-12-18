#!/bin/bash
# test_monitor_deployment.sh — Regression tests for scripts/monitor-deployment.sh (Issue #2311).
#
# Asserts that the deployment gate:
#   1. passes when metric queries succeed and values are within thresholds
#   2. fails when the metrics backend returns HTTP 500 (not treated as zero)
#   3. fails when the response has no numeric value (not treated as zero)
#   4. fails when the metrics endpoint is unreachable
#
# Usage: ./scripts/test_monitor_deployment.sh
# Requires: bash, curl, awk, python3, grep with -P support

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAKE_SERVER="$SCRIPT_DIR/lib/fake_http_server.py"

for cmd in curl awk python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found: $cmd" >&2
    exit 1
  fi
done

# shellcheck disable=SC1091
source "$SCRIPT_DIR/monitor-deployment.sh"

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

gate() {
  # The gate as main() runs it: every check must pass.
  local endpoint=$1
  analyze_error_rate backend "$endpoint" 5 && \
    analyze_latency backend "$endpoint" 500 && \
    analyze_resource_usage backend "$endpoint"
}

# --- 1. Healthy metrics backend passes ---------------------------------------
start_server metrics-ok
assert_passes "successful metric queries within thresholds pass the gate" gate "$BASE_URL"
stop_server

# --- 2. HTTP 500 from metrics backend fails the gate -------------------------
start_server metrics-down
assert_fails "failed error-rate query fails the gate" analyze_error_rate backend "$BASE_URL" 5
assert_fails "failed latency query fails the gate" analyze_latency backend "$BASE_URL" 500
assert_fails "failed resource query fails the gate" analyze_resource_usage backend "$BASE_URL"
stop_server

# --- 3. Response without a numeric value fails the gate ----------------------
start_server metrics-empty
assert_fails "empty metric result fails the gate" analyze_error_rate backend "$BASE_URL" 5
stop_server

# --- 4. Unreachable metrics endpoint fails the gate --------------------------
assert_fails "unreachable metrics endpoint fails the gate" \
  env MONITOR_CURL_TIMEOUT=2 bash -c "source '$SCRIPT_DIR/monitor-deployment.sh'; analyze_error_rate backend http://127.0.0.1:1 5"

echo
echo "Passed: $PASSED  Failed: $FAILED"
if (( FAILED > 0 )); then
  exit 1
fi
