#!/bin/bash

# Issue #1577: Smoke Tests Script
# Runs basic functionality tests on newly deployed services
# Validates core features before traffic switch

set -euo pipefail

# shellcheck source=lib/curl-opts.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/curl-opts.sh"

COMPONENT="${1:-}"
ENVIRONMENT="${2:-staging}"
SLOT="${3:-green}"

log_info() {
  echo "ℹ️  $*" >&2
}

log_success() {
  echo "✅ $*" >&2
}

log_error() {
  echo "❌ $*" >&2
}

# Issue #2309: every probe is bounded by a timeout, and -f turns HTTP 4xx/5xx
# into a failure so an error body that happens to contain the expected text
# cannot pass the check.
SMOKE_CURL_TIMEOUT="${SMOKE_CURL_TIMEOUT:-10}"

# Prints the response body. Fails on connection error, timeout, or HTTP >= 400.
fetch_body() {
  curl -fsS --max-time "$SMOKE_CURL_TIMEOUT" "$@"
}

# Passes when the URL returns a 2xx JSON body for which the jq filter is true.
# Usage: check_json <url> <jq-filter> [extra curl args...]
check_json() {
  local url=$1
  local filter=$2
  shift 2
  local body
  body=$(fetch_body "$@" "$url") || return 1
  jq -e "$filter" >/dev/null 2>&1 <<<"$body"
}

get_service_endpoint() {
  local component=$1
  local environment=$2
  local slot=$3

  case "$environment" in
    staging)
      case "$component" in
        backend) echo "http://quorum-backend-${slot}-staging.azurewebsites.net" ;;
        indexer) echo "http://quorum-indexer-${slot}-staging.azurewebsites.net" ;;
        dashboard) echo "http://quorum-dashboard-${slot}-staging.azurewebsites.net" ;;
      esac
      ;;
    production)
      case "$component" in
        backend) echo "https://api.quorumcredit.io" ;;
        indexer) echo "https://indexer.quorumcredit.io" ;;
        dashboard) echo "https://app.quorumcredit.io" ;;
      esac
      ;;
  esac
}

run_backend_tests() {
  local endpoint=$1

  log_info "Running backend smoke tests..."

  # Test 1: API version endpoint
  if check_json "$endpoint/api/v1/version" 'has("version")'; then
    log_success "✓ Version endpoint responding"
  else
    log_error "✗ Version endpoint failed"
    return 1
  fi

  # Test 2: Health metrics
  if check_json "$endpoint/health/metrics" 'has("uptime")'; then
    log_success "✓ Metrics endpoint responding"
  else
    log_error "✗ Metrics endpoint failed"
    return 1
  fi

  # Test 3: Authentication flow
  if check_json "$endpoint/api/v1/auth/check" 'has("authenticated")' \
    -X POST -H "Content-Type: application/json" -d '{}'; then
    log_success "✓ Authentication endpoint responding"
  else
    log_error "✗ Authentication endpoint failed"
    return 1
  fi

  # Test 4: Database connection
  if check_json "$endpoint/health/db" '.status == "ok"'; then
    log_success "✓ Database connectivity verified"
  else
    log_error "✗ Database connectivity check failed"
    return 1
  fi

  log_success "Backend smoke tests passed"
  return 0
}

run_indexer_tests() {
  local endpoint=$1

  log_info "Running indexer smoke tests..."

  # Test 1: Indexer status
  if check_json "$endpoint/status" 'has("status")'; then
    log_success "✓ Indexer status endpoint responding"
  else
    log_error "✗ Indexer status endpoint failed"
    return 1
  fi

  # Test 2: Blockchain sync status
  if check_json "$endpoint/sync-status" 'has("synced")'; then
    log_success "✓ Sync status endpoint responding"
  else
    log_error "✗ Sync status endpoint failed"
    return 1
  fi

  # Test 3: Last indexed ledger
  if check_json "$endpoint/ledger/latest" 'has("ledger_number")'; then
    log_success "✓ Latest ledger endpoint responding"
  else
    log_error "✗ Latest ledger endpoint failed"
    return 1
  fi

  log_success "Indexer smoke tests passed"
  return 0
}

run_dashboard_tests() {
  local endpoint=$1

  log_info "Running dashboard smoke tests..."

  # Test 1: Dashboard loads
  if html=$(fetch_body "$endpoint") && grep -q '<!DOCTYPE html' <<<"$html"; then
    log_success "✓ Dashboard HTML loads successfully"
  else
    log_error "✗ Dashboard failed to load"
    return 1
  fi

  # Test 2: API configuration
  if check_json "$endpoint/config" 'has("apiEndpoint")'; then
    log_success "✓ API configuration endpoint responding"
  else
    log_error "✗ API configuration endpoint failed"
    return 1
  fi

  # Test 3: Static assets
  if [[ "$(curl -sS -I -o /dev/null -w '%{http_code}' --max-time "$SMOKE_CURL_TIMEOUT" "$endpoint/static/app.js" || true)" == "200" ]]; then
    log_success "✓ Static assets serving correctly"
  else
    log_error "✗ Static assets not found"
    return 1
  fi

  log_success "Dashboard smoke tests passed"
  return 0
}

main() {
  if [[ -z "$COMPONENT" ]]; then
    log_error "Usage: $0 <component> <environment> <slot>"
    exit 1
  fi

  log_info "Running smoke tests for $COMPONENT in $ENVIRONMENT ($SLOT)"

  endpoint=$(get_service_endpoint "$COMPONENT" "$ENVIRONMENT" "$SLOT")
  log_info "Target endpoint: $endpoint"

  # Wait for service to be fully ready
  sleep 5

  case "$COMPONENT" in
    backend)
      run_backend_tests "$endpoint" || exit 1
      ;;
    indexer)
      run_indexer_tests "$endpoint" || exit 1
      ;;
    dashboard)
      run_dashboard_tests "$endpoint" || exit 1
      ;;
    *)
      log_error "Unknown component: $COMPONENT"
      exit 1
      ;;
  esac

  log_success "All smoke tests passed for $COMPONENT"
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main
fi
