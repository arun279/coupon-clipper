#!/usr/bin/env bash
set -euo pipefail
base=${1:-HEAD~1}
head=${2:-HEAD}
trees=$(mktemp -d)
trap 'rm -rf "$trees"' EXIT

exists() {
  git rev-parse -q --verify "$1^{commit}" >/dev/null
}

extract() {
  local tree=$trees/$2
  mkdir "$tree"
  if exists "$1"; then
    git archive "$1" | tar -x -C "$tree"
  fi
  echo "$tree"
}

lines() {
  (cd "$1" && scc --no-cocomo --by-file --format json --not-match 'pnpm-lock\.yaml' .) | jq '
    [.[].Files[] | {area: (if (.Location | startswith("src/")) then "product" elif (.Location | startswith("test/fixtures/")) then "test fixtures" elif (.Location | startswith("test/")) then "tests" else "tooling" end), Code}]
    | group_by(.area)
    | map({"\(.[0].area) code lines": (map(.Code) | add)})
    | add // {}'
}

scores() {
  if [[ -d $1/src ]]; then
    fta "$1/src" --json | jq 'map({"src/\(.file_name)": (.fta_score * 10 | round / 10)}) | add // {}'
  else
    echo '{}'
  fi
}

base_tree=$(extract "$base" base)
head_tree=$(extract "$head" head)

echo "Footprint of $(git rev-parse --short "$head") against $(git rev-parse --short "$base" 2>/dev/null || echo "nothing")"
echo
echo "### Gated"
echo
echo "The gates check fails when a file's FTA maintainability score is above the limit; lower is better."
echo
jq -nr --argjson base "$(scores "$base_tree")" --argjson head "$(scores "$head_tree")" --argjson limit "$(jq .score_cap "$head_tree/fta.json")" '
  def cell: if . == null then "-" else tostring end;
  "| File | Limit | Base | Head | Result |",
  "| --- | ---: | ---: | ---: | --- |",
  ($base * $head | keys[] | "| \(.) | \($limit) | \($base[.] | cell) | \($head[.] | cell) | \(if $head[.] == null then "removed" elif $head[.] > $limit then "fail" else "pass" end) |")'
echo
echo "The gates and mutation checks also enforce, without a number here:"
echo "- no comments in any file"
echo "- cognitive complexity of at most $(jq '.linter.rules.complexity.noExcessiveCognitiveComplexity.options.maxAllowedComplexity' "$head_tree/biome.json") per function (Biome)"
echo "- cyclomatic complexity of at most $(jq '.rules["eslint/complexity"][1].max' "$head_tree/.oxlintrc.json") per function (oxlint)"
echo "- the coverage thresholds in vitest.config.ts and the mutation score minimums in scripts/check-mutation.ts"
echo
echo "### Size, not gated"
echo
jq -nr --argjson base "$(lines "$base_tree")" --argjson head "$(lines "$head_tree")" '
  def cell: if . == null then "-" else tostring end;
  def change: if .[0] == null or .[1] == null then "-" else .[1] - .[0] | if . > 0 then "+\(.)" else tostring end end;
  "| Area | Base | Head | Change |",
  "| --- | ---: | ---: | ---: |",
  ($base * $head | keys[] | "| \(.) | \($base[.] | cell) | \($head[.] | cell) | \([$base[.], $head[.]] | change) |")'
if exists "$base"; then
  echo
  echo "Diff:$(git diff --shortstat "$base" "$head")"
fi
