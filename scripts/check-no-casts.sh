#!/usr/bin/env bash
set -euo pipefail
casts=$(git ls-files '*.ts' | xargs grep -nE '\bas (unknown|any|[A-Z][A-Za-z0-9<>|]*|\{)' | grep -vE 'import .* as |\* as |as const' || true)
if [[ -n "$casts" ]]; then
  echo "Type assertions bypass the type checker. Narrow with a type guard instead:" >&2
  echo "$casts" >&2
  exit 1
fi
