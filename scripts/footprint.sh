#!/usr/bin/env bash
set -euo pipefail
scc --no-cocomo --by-file --format json --not-match 'pnpm-lock\.yaml' . | jq -r '
  [.[].Files[] | {area: (if (.Location | startswith("src/")) then "product" elif (.Location | startswith("test/")) then "tests" else "tooling" end), Code, Comment, Complexity}]
  | group_by(.area)[]
  | "footprint: \(.[0].area) \(map(.Code) | add) code lines, \(map(.Comment) | add) comment lines, complexity \(map(.Complexity) | add)"'
fta src --json | jq -r '.[] | "footprint: maintainability src/\(.file_name) \(.fta_score | round) (\(.assessment))"'
if git rev-parse -q --verify HEAD~1 >/dev/null; then
  git diff --shortstat HEAD~1 HEAD | sed 's/^/footprint: change since previous commit:/'
fi
if [[ -d dist ]]; then du -sk dist | awk '{print "footprint: dist " $1 " KB"}'; fi
