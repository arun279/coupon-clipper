#!/usr/bin/env bash
set -euo pipefail
count() { git ls-files "$@" | xargs cat 2>/dev/null | wc -l | tr -d ' '; }
comments() { git ls-files 'src/*.ts' 'extension/*.ts' | xargs grep -hcE '^\s*(//|/\*|\*)' 2>/dev/null | awk '{s+=$1} END {print s+0}'; }
echo "footprint: product $(count 'src/*.ts' 'extension/*.ts') lines, tests $(count 'test/*.ts') lines, comment lines $(comments)"
if git rev-parse -q --verify HEAD~1 >/dev/null; then
  git diff --shortstat HEAD~1 HEAD -- src extension test | sed 's/^/footprint: change since previous commit:/'
fi
if [[ -d dist ]]; then du -sk dist | awk '{print "footprint: dist " $1 " KB"}'; fi
