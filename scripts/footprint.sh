#!/usr/bin/env bash
set -euo pipefail
base=${1:-HEAD~1}
head=${2:-HEAD}
trees=$(mktemp -d)
trap 'rm -rf "$trees"' EXIT

measure() {
  if ! git rev-parse -q --verify "$1^{commit}" >/dev/null; then
    echo '{}'
    return
  fi
  local tree=$trees/$2
  mkdir "$tree"
  git archive "$1" | tar -x -C "$tree"
  {
    (cd "$tree" && scc --no-cocomo --by-file --format json --not-match 'pnpm-lock\.yaml' .) | jq '
      [.[].Files[] | {area: (if (.Location | startswith("src/")) then "product" elif (.Location | startswith("test/fixtures/")) then "test fixtures" elif (.Location | startswith("test/")) then "tests" else "tooling" end), Code, Comment, Complexity}]
      | group_by(.area)
      | map({
          "\(.[0].area) code lines": (map(.Code) | add),
          "\(.[0].area) comment lines": (map(.Comment) | add),
          "\(.[0].area) complexity": (map(.Complexity) | add)
        })
      | add'
    fta "$tree/src" --json | jq 'map({"FTA score src/\(.file_name)": (.fta_score * 10 | round / 10)}) | add'
    if [[ -f $tree/.size-limit.json ]]; then
      ln -s "$PWD/node_modules" "$tree/node_modules"
      (cd "$tree" && pnpm build >/dev/null && cd dist && zip -qrX ../bundle.zip .)
      jq -n --argjson files "$(find "$tree/dist" -type f -exec cat {} + | wc -c)" --argjson zip "$(wc -c <"$tree/bundle.zip")" \
        '{"extension file bytes": $files, "extension zip bytes": $zip}'
    fi
  } | jq -s add
}

echo "Footprint of $(git rev-parse --short "$head") against $(git rev-parse --short "$base" 2>/dev/null || echo "nothing")"
echo
jq -nr --argjson base "$(measure "$base" base)" --argjson head "$(measure "$head" head)" '
  def cell: if . == null then "-" else tostring end;
  def change: if .[0] == null or .[1] == null then "-" else (.[1] - .[0]) * 10 | round / 10 | if . > 0 then "+\(.)" else tostring end end;
  ($base * $head | keys | sort_by(startswith("FTA"))) as $metrics
  | "| Metric | Base | Head | Change |",
    "| --- | ---: | ---: | ---: |",
    ($metrics[] | "| \(.) | \($base[.] | cell) | \($head[.] | cell) | \([$base[.], $head[.]] | change) |")'
echo
echo "FTA scores grade how hard a file is to maintain; lower is better."
if git rev-parse -q --verify "$base^{commit}" >/dev/null; then
  echo "Diff:$(git diff --shortstat "$base" "$head")"
fi
