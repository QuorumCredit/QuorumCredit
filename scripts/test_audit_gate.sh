#!/bin/bash

# Tests for scripts/lib/audit-gate.sh (issue #2313).
# Verifies the gate blocks the right advisories, fails closed on a malformed
# allowlist, and does not change the shell options of the script that sources it.

set -euo pipefail

REPO_ROOT="$(dirname "$(dirname "$(realpath "${BASH_SOURCE[0]}")")")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

failures=0
check() { # check <description> <expected-exit> <command...>
  local desc="$1" want="$2"; shift 2
  local got=0
  "$@" >/dev/null 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "PASS: $desc"
  else
    echo "FAIL: $desc (exit $got, want $want)"
    failures=$((failures + 1))
  fi
}

# Snapshot the caller's shell options before sourcing the gate.
before_opts="$(set +o)"
# shellcheck source=lib/audit-gate.sh
source "$REPO_ROOT/scripts/lib/audit-gate.sh"
if [ "$(set +o)" != "$before_opts" ]; then
  echo "FAIL: sourcing audit-gate.sh changed the caller's shell options"
  failures=$((failures + 1))
else
  echo "PASS: sourcing does not change shell options"
fi

good="$TMP/good.json"; malformed="$TMP/malformed.json"; missing="$TMP/missing.json"
printf '{"advisories":[{"id":"GHSA-allowed","expires":"2999-01-01"}]}' > "$good"
printf '{"advisories":[' > "$malformed"

run_gate() { # run_gate <allowlist> <input>
  AUDIT_ALLOWLIST="$1" audit_gate_blocking <<<"$2"
}

check "high advisory with no allowlist blocks" 0 run_gate "$missing" $'GHSA-x\thigh'
out="$(run_gate "$missing" $'GHSA-x\thigh')"
[ "$out" = $'GHSA-x\thigh' ] && echo "PASS: blocking output is the advisory" || { echo "FAIL: unexpected output: $out"; failures=$((failures + 1)); }
check "allowlisted high advisory does not block" 0 run_gate "$good" $'GHSA-allowed\thigh'
check "medium advisory does not block" 0 run_gate "$missing" $'GHSA-m\tmedium'

# Malformed allowlist: the gate must fail (non-zero), not return success.
check "malformed allowlist fails closed" 1 run_gate "$malformed" $'GHSA-m\tmedium'
check "malformed allowlist fails even with no advisories" 1 run_gate "$malformed" ""

# The caller's pipeline (as in security-scan-*.sh) must observe the failure.
# Run it as a separate script: bash ignores set -e inside a function called in an || context.
cat > "$TMP/caller.sh" <<CALLER
#!/bin/bash
set -euo pipefail
source "$REPO_ROOT/scripts/lib/audit-gate.sh"
AUDIT_ALLOWLIST="$malformed"
blocking=\$(printf '%s\\n' \$'GHSA-m\\tmedium' | audit_gate_blocking)
echo "reached-after-failure"
CALLER
check "caller under set -e stops on malformed allowlist" 1 bash "$TMP/caller.sh"

if [ "$failures" -gt 0 ]; then
  echo "$failures audit gate test(s) failed"
  exit 1
fi
echo "All audit gate tests passed."
