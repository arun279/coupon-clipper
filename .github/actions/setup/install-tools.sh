#!/usr/bin/env bash
set -euo pipefail
manifest=$1
shift
downloads=$HOME/.cache/ci-tools
bin=$HOME/.local/ci-tools/bin
mkdir -p "$downloads" "$bin"
for tool in "$@"; do
  url=$(jq -er --arg tool "$tool" '.[$tool].url // error("\($tool) is not in tools.json")' "$manifest")
  sha=$(jq -er --arg tool "$tool" '.[$tool].sha256' "$manifest")
  path=$(jq -er --arg tool "$tool" '.[$tool].path // $tool' "$manifest")
  file=$downloads/$sha
  [[ -f $file ]] || curl -fsSL --retry 3 -o "$file" "$url"
  echo "$sha  $file" | sha256sum --check --strict -
  case $url in
  *.tar.gz) tar -xzOf "$file" "$path" >"$bin/$tool" ;;
  *) cp "$file" "$bin/$tool" ;;
  esac
  chmod 755 "$bin/$tool"
done
echo "$bin" >>"${GITHUB_PATH:?}"
