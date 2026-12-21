#!/bin/bash

# Script to invoke the request_loan function on a Stellar smart contract using the Stellar CLI.
#
# Usage: ./scripts/invoke_request_loan.sh <borrower> <amount> <threshold>
#
# Arguments:
#   borrower - The Stellar account address of the borrower (G... strkey, 56 chars)
#   amount   - The loan amount in stroops (non-negative integer)
#   threshold - The minimum total stake required for approval (non-negative integer)
#
# Environment Variables Required:
#   CONTRACT_ID - The ID of the deployed smart contract
#   SOURCE_KEY  - The secret key of the source account
#   NETWORK     - The Stellar network (e.g., testnet, mainnet)
#
# Example:
#   ./scripts/invoke_request_loan.sh GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ 1000000 500000
#
# Security note: the command is built as a bash array and executed directly, never
# through eval or a re-parsed string, so argument values are passed to the Stellar
# CLI as literal strings. Inputs are validated before any use.

set -euo pipefail

usage() {
    echo "Usage: ./scripts/invoke_request_loan.sh <borrower> <amount> <threshold>"
    echo "  borrower  - Stellar account address of the borrower (G..., 56 characters)"
    echo "  amount    - Loan amount in stroops (non-negative integer)"
    echo "  threshold - Approval threshold (non-negative integer)"
}

# Validate arguments
if [ $# -ne 3 ]; then
    echo "Error: Missing required arguments."
    usage
    exit 1
fi

# Assign arguments to readable variables
borrower_address="$1"
loan_amount="$2"
approval_threshold="$3"

# A Stellar account address is a 56-character strkey: 'G' followed by 55
# characters of RFC 4648 base32 (A-Z, 2-7).
if ! [[ "$borrower_address" =~ ^G[A-Z2-7]{55}$ ]]; then
    echo "Error: Borrower must be a valid Stellar account address (G..., 56 characters)."
    exit 1
fi

# Amount and threshold must be non-negative integers
if ! [[ "$loan_amount" =~ ^[0-9]+$ ]]; then
    echo "Error: Amount must be a non-negative integer."
    exit 1
fi

if ! [[ "$approval_threshold" =~ ^[0-9]+$ ]]; then
    echo "Error: Threshold must be a non-negative integer."
    exit 1
fi

# Check for required environment variables
if [ -z "${CONTRACT_ID:-}" ] || [ -z "${SOURCE_KEY:-}" ] || [ -z "${NETWORK:-}" ]; then
    echo "Error: Missing required environment variables."
    echo "Please set CONTRACT_ID, SOURCE_KEY, and NETWORK."
    exit 1
fi

# The command that is executed. Each element is one argv entry, so no value is
# ever subject to shell parsing.
cmd=(
    stellar contract invoke
    --id "$CONTRACT_ID"
    --source "$SOURCE_KEY"
    --network "$NETWORK"
    --
    request_loan
    --borrower "$borrower_address"
    --amount "$loan_amount"
    --threshold "$approval_threshold"
)

# Display-only rendering. It is printed for the operator and never executed. The
# signing key is masked so the secret does not end up in logs or terminal history.
display=(
    stellar contract invoke
    --id "$CONTRACT_ID"
    --source "<redacted>"
    --network "$NETWORK"
    --
    request_loan
    --borrower "$borrower_address"
    --amount "$loan_amount"
    --threshold "$approval_threshold"
)
printf -v display_command '%q ' "${display[@]}"

echo "Executing command:"
echo "${display_command% }"
echo

# Execute the command
"${cmd[@]}"
