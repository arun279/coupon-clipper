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
    fta "$1/src" "${fta_options[@]}" --json | jq 'map({"src/\(.file_name)": .fta_score}) | add // {}'
  else
    echo '{}'
  fi
}

base_tree=$(extract "$base" base)
head_tree=$(extract "$head" head)
gate=$(jq -er '.scripts.maintainability | capture("^fta src (?<options>.*) --score-cap (?<cap>[0-9]+)$")' "$head_tree/package.json")
cap=$(jq -er .cap <<<"$gate")
read -ra fta_options <<<"$(jq -er .options <<<"$gate")"
base_scores=$(scores "$base_tree")
head_scores=$(scores "$head_tree")
base_lines=$(lines "$base_tree")
head_lines=$(lines "$head_tree")
diff_stat=""
if exists "$base"; then
  diff_stat=$(git diff --shortstat "$base" "$head")
fi

echo "Footprint of $(git rev-parse --short "$head") against $(git rev-parse --short "$base" 2>/dev/null || echo "nothing")"
echo
echo "### Gated"
echo
echo "The gates check fails when a source file's FTA maintainability score is above $cap; lower is better."
echo
jq -nr --argjson base "$base_scores" --argjson head "$head_scores" --argjson cap "$cap" '
  def cell: if . == null then "-" else . * 10 | round / 10 | tostring end;
  "| File | Base | Head | Result |",
  "| --- | ---: | ---: | --- |",
  ($base * $head | keys[] | "| \(.) | \($base[.] | cell) | \($head[.] | cell) | \(if $head[.] == null then "removed" elif $head[.] > $cap then "fail" else "pass" end) |")'
echo
echo "The gates and mutation checks also fail on lint and complexity rules, type errors, dead code, duplication, spelling, comments, coverage and mutation score minimums; those limits are in the repo's config files."
echo
echo "### Size, not gated"
echo
jq -nr --argjson base "$base_lines" --argjson head "$head_lines" '
  def cell: if . == null then "-" else tostring end;
  def change: if .[0] == null or .[1] == null then "-" else .[1] - .[0] | if . > 0 then "+\(.)" else tostring end end;
  "| Area | Base | Head | Change |",
  "| --- | ---: | ---: | ---: |",
  ($base * $head | keys[] | "| \(.) | \($base[.] | cell) | \($head[.] | cell) | \([$base[.], $head[.]] | change) |")'
if [[ -n $diff_stat ]]; then
  echo
  echo "Diff:$diff_stat"
fi
