#!/usr/bin/env bash
set -euo pipefail
head=$(git rev-parse --verify "${2:-HEAD}^{commit}")
base=$(git rev-parse -q --verify "${1:-HEAD~1}^{commit}" || true)
if [[ -n $base ]]; then
  base=$(git merge-base "$base" "$head" || true)
fi
trees=$(mktemp -d)
trap 'rm -rf "$trees"' EXIT

extract() {
  mkdir "$trees/$2"
  if [[ -n $1 ]]; then
    git archive "$1" | tar -x -C "$trees/$2"
  fi
}

lines() {
  (cd "$1" && scc --no-cocomo --by-file --format json --not-match 'pnpm-lock\.yaml' .) | jq '
    [.[].Files[] | {area: (if (.Location | startswith("src/")) then "product" elif (.Location | startswith("model/")) then "model" elif (.Location | startswith("test/fixtures/")) then "test fixtures" elif (.Location | startswith("test/")) then "tests" else "tooling" end), Code}]
    | group_by(.area)
    | map({"\(.[0].area) code lines": (map(.Code) | add)})
    | add // {}'
}

scores() {
  if [[ -d $1/src ]]; then
    fta "$1/src" --exclude-under 0 --json | jq 'map({"src/\(.file_name)": .fta_score}) | add // {}'
  else
    echo '{}'
  fi
}

extract "$base" base
extract "$head" head
base_scores=$(scores "$trees/base")
head_scores=$(scores "$trees/head")
base_lines=$(lines "$trees/base")
head_lines=$(lines "$trees/head")
head_label=$(git rev-parse --short "$head")
base_label=nothing
diff_stat=""
if [[ -n $base ]]; then
  base_label=$(git rev-parse --short "$base")
  diff_stat=$(git diff --shortstat "$base" "$head")
fi

echo "Footprint of $head_label against $base_label"
echo
echo "### Maintainability (FTA score, lower is better)"
echo
jq -nr --argjson base "$base_scores" --argjson head "$head_scores" '
  def cell: if . == null then "-" else . * 100 | round / 100 | tostring end;
  "| File | Base | Head |",
  "| --- | ---: | ---: |",
  ($base * $head | keys[] | "| \(.) | \($base[.] | cell) | \($head[.] | cell) |")'
echo
echo "### Size"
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
