#!/usr/bin/env bash
# CI check: core/ and adapters/ must not contain any single-shop identity.
# DESIGN.md §2.2 — shop names, slogans, addresses, file-host accounts /
# prefixes and the old internal price unit live only in examples/ and docs.
# Usage: bash scripts/check-no-dac-leak.sh ; exit 0 = clean, 1 = leak found.
set -u
cd "$(dirname "$0")/.." || exit 1
PATTERN='DAC|第一深情|flaredrive\.liuyc\.uk|Paper Readings|\bPR\b'
if grep -rInE "$PATTERN" core/ adapters/ ; then
  echo "FAIL: shop identity leaked into core/ or adapters/ (see matches above)"
  exit 1
fi
echo "OK: no shop identity in core/ or adapters/"
