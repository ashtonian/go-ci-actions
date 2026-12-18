#!/usr/bin/env bash
# Copies the recorded workspace, whose files carry a .txt suffix, into the
# repository at $1 under their own names, and stages them.
set -euo pipefail
src=$(cd "$(dirname "$0")/workspace-ccead9df" && pwd)
dest=$1
find "$src" -type f -name '*.txt' -print0 | while IFS= read -r -d '' file; do
  name=${file#"$src"/}
  target="$dest/${name%.txt}"
  mkdir -p "$(dirname "$target")"
  cp "$file" "$target"
done
git -C "$dest" add -A
