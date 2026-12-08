#!/usr/bin/env bash
set -euo pipefail
repo=$1
pr=$2
report=$3
posted=$(gh api "repos/$repo/issues/$pr/comments" -F "body=@$report" --jq .id)
old_ids=$(gh api "repos/$repo/issues/$pr/comments" --paginate --jq ".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"Gated scorecard for \")) and .id < $posted) | .id")
if [[ -n $old_ids ]]; then
  while read -r id; do
    gh api --silent --method DELETE "repos/$repo/issues/comments/$id"
  done <<<"$old_ids"
fi
