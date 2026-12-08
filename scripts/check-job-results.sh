#!/usr/bin/env bash
set -euo pipefail
if [[ $# -eq 0 ]]; then
  exit 1
fi
for result in "$@"; do
  if [[ $result != success ]]; then
    exit 1
  fi
done
