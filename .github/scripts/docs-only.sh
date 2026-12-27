#!/usr/bin/env bash
# Prints true when everything between two commits is a release note, a page
# under docs/ or a delivery record, else false. CI then leaves out the macOS
# job, whose tests the Linux jobs also run. Anything not listed below, an
# empty list, or a comparison Git cannot make must run everything: the last
# one ends with an error and prints nothing.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: docs-only.sh <base> <head>" >&2
  exit 2
fi

files="$(mktemp)"
trap 'rm -f "$files"' EXIT
# --no-renames lists both names of a moved file.
git diff --no-renames --no-ext-diff --name-only -z "$1" "$2" -- > "$files"

result=false
while IFS= read -r -d '' file; do
  # In these patterns * also matches a slash.
  case "$file" in
    CHANGELOG*/*) result=false; break ;;
    CHANGELOG*.md | docs/*.md) result=true ;;
    delivery/work/*.md | delivery/work/*.json | delivery/work/*.jsonl) result=true ;;
    *) result=false; break ;;
  esac
done < "$files"
echo "$result"
