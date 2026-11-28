#!/usr/bin/env bash
# Run the program tests on a fresh local validator.
# Anchor 1.x defaults to `surfpool` for local testing; this uses solana-test-validator instead.
set -uo pipefail
cd "$(dirname "$0")/.."

solana-test-validator --reset --quiet --ledger /tmp/callet-ledger >/tmp/callet-validator.log 2>&1 &
VPID=$!
trap 'kill $VPID 2>/dev/null' EXIT

for _ in $(seq 1 60); do
  solana -u localhost cluster-version >/dev/null 2>&1 && break
  sleep 1
done

anchor test --skip-local-validator --provider.cluster localnet
