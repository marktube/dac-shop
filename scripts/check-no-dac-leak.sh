#!/usr/bin/env bash
# CI check: core/ and adapters/ must not contain any single-shop identity.
# DESIGN.md §2.2 — shop names, slogans, addresses, file-host accounts /
# prefixes and the old internal price unit live only in examples/ and docs.
# Usage: bash scripts/check-no-dac-leak.sh
# Exit 0 = clean, 1 = leak found, 2 = the check itself could not run.
#
# Fail closed (2026-12-24 audit, finding 43): grep exit 1 (no match)
# is the only clean result — any other non-zero status (unreadable or
# renamed path, symlink loop, ...) fails the check instead of passing
# it. -R follows symlinks found during recursion, and
# --binary-files=text scans files grep would otherwise classify as
# binary and skip (the old -I).
set -u
cd "$(dirname "$0")/.." || exit 2
PATTERN='DAC|第一深情|flaredrive\.liuyc\.uk|Paper Readings|\bPR\b'
matches=$(grep -RInE --binary-files=text "$PATTERN" core/ adapters/)
status=$?
if [ "$status" -eq 0 ]; then
  printf '%s\n' "$matches"
  echo "FAIL: shop identity leaked into core/ or adapters/ (see matches above)"
  exit 1
fi
if [ "$status" -ne 1 ]; then
  echo "FAIL: leak check could not run (grep exit $status) — refusing to report clean" >&2
  exit 2
fi
echo "OK: no shop identity in core/ or adapters/"
