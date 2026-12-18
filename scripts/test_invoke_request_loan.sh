#!/bin/bash

# Tests for scripts/invoke_request_loan.sh.
#
# A stub `stellar` binary is placed first on PATH. It records its argv (NUL-separated)
# instead of contacting a network, so these tests run offline and need no credentials.
# Run from anywhere: bash scripts/test_invoke_request_loan.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/invoke_request_loan.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STUB_BIN="$WORK/bin"
ARGV_FILE="$WORK/argv"
SENTINEL="$WORK/injected"
mkdir -p "$STUB_BIN"

cat > "$STUB_BIN/stellar" <<'EOF'
#!/bin/bash
printf '%s\0' "$@" > "$ARGV_FILE"
EOF
chmod +x "$STUB_BIN/stellar"

export PATH="$STUB_BIN:$PATH"
export ARGV_FILE
export CONTRACT_ID="CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"
export SOURCE_KEY="SBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
export NETWORK="testnet"

VALID_BORROWER="GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ"

pass=0
fail=0

ok() {
    pass=$((pass + 1))
    echo "PASS: $1"
}

not_ok() {
    fail=$((fail + 1))
    echo "FAIL: $1"
}

reset_state() {
    rm -f "$ARGV_FILE" "$SENTINEL"
}

# Expect the script to refuse the input: non-zero exit, no CLI call, no injected side effect.
expect_rejected() {
    local name="$1"; shift
    reset_state
    bash "$SCRIPT" "$@" >/dev/null 2>&1
    local status=$?
    if [ "$status" -eq 0 ]; then
        not_ok "$name (script accepted the input)"
    elif [ -e "$SENTINEL" ]; then
        not_ok "$name (injected command ran)"
    elif [ -e "$ARGV_FILE" ]; then
        not_ok "$name (stellar CLI was invoked)"
    else
        ok "$name"
    fi
}

# Expect the script to succeed and pass exactly the expected argv to the CLI.
expect_argv() {
    local name="$1"; shift
    local -a expected=("$@")
    reset_state
    bash "$SCRIPT" "$VALID_BORROWER" 1000000 500000 >/dev/null 2>&1 || true
    if [ ! -e "$ARGV_FILE" ]; then
        not_ok "$name (stellar CLI was not invoked)"
        return
    fi
    local -a actual=()
    mapfile -d '' -t actual < "$ARGV_FILE"
    if [ "${#actual[@]}" -ne "${#expected[@]}" ]; then
        not_ok "$name (argc ${#actual[@]} != ${#expected[@]})"
        return
    fi
    local i
    for i in "${!expected[@]}"; do
        if [ "${actual[$i]}" != "${expected[$i]}" ]; then
            not_ok "$name (arg $i: '${actual[$i]}' != '${expected[$i]}')"
            return
        fi
    done
    ok "$name"
}

# The stub records its arguments only; the command name 'stellar' is not included.
# 1. Valid input reaches the CLI as literal argv entries.
expect_argv "valid input is passed as argv" \
    contract invoke --id "$CONTRACT_ID" --source "$SOURCE_KEY" --network "$NETWORK" \
    -- request_loan --borrower "$VALID_BORROWER" --amount 1000000 --threshold 500000

# 2. Shell metacharacters in the borrower address are rejected.
expect_rejected "borrower with embedded command is rejected" \
    "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ\"; touch $SENTINEL; \"" 1000 1
expect_rejected "borrower with command substitution is rejected" \
    "\$(touch $SENTINEL)" 1000 1
expect_rejected "borrower that is not a G-address is rejected" \
    "SA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ" 1000 1

# 3. Non-integer amount or threshold with metacharacters is rejected.
expect_rejected "amount with embedded command is rejected" \
    "$VALID_BORROWER" "1; touch $SENTINEL" 1
expect_rejected "threshold with command substitution is rejected" \
    "$VALID_BORROWER" 1000 "\$(touch $SENTINEL)"
expect_rejected "negative amount is rejected" \
    "$VALID_BORROWER" "-1" 1

# 4. A metacharacter value that passes validation reaches the CLI as one literal argument.
reset_state
CONTRACT_ID="C\"; touch $SENTINEL; \"" bash "$SCRIPT" "$VALID_BORROWER" 1 1 >/dev/null 2>&1 || true
if [ -e "$SENTINEL" ]; then
    not_ok "metacharacters in CONTRACT_ID are not executed"
elif [ ! -e "$ARGV_FILE" ]; then
    not_ok "metacharacters in CONTRACT_ID reach the CLI literally (CLI not invoked)"
else
    mapfile -d '' -t actual < "$ARGV_FILE"
    # argv: contract(0) invoke(1) --id(2) <CONTRACT_ID>(3)
    if [ "${actual[3]}" = "C\"; touch $SENTINEL; \"" ]; then
        ok "metacharacters in CONTRACT_ID are passed as one literal argument"
    else
        not_ok "metacharacters in CONTRACT_ID reach the CLI literally (got '${actual[3]}')"
    fi
fi

# 5. The displayed command never contains the signing key.
reset_state
output="$(bash "$SCRIPT" "$VALID_BORROWER" 1 1 2>&1)"
if printf '%s' "$output" | grep -qF "$SOURCE_KEY"; then
    not_ok "signing key is not printed"
else
    ok "signing key is not printed"
fi

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
