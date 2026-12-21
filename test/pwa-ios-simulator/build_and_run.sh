#!/bin/bash
# Rebuild the two committed shelters-only profiles; do not touch either checkout.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd -P)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
before=15a0cb8fb1c8bda423bceb923f02fbfe5e7d331b # Public v81 predecessor
after="$(git -C "$repo" rev-parse HEAD)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/sk-ios-ci.XXXXXXXX")"
cleanup() { rm -rf -- "$tmp"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

build() {
  local revision="$1" src="$2" output="$3"
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]]
  mkdir -p "$src" "$output"
  git -C "$repo" archive "$revision" | tar -xf - -C "$src"
  (
    cd "$src"
    node packages/pwa/scripts/build.mjs --shelters-only
  )
  mv "$src/packages/pwa/dist-shelters-only" "$output/app"
  printf '%s\n' "$revision" > "$output/deployment-revision.txt"
}

python3 -B "$here/test_harness.py"
build "$before" "$tmp/src-old" "$tmp/old"
build "$after" "$tmp/src-new" "$tmp/new"
python3 -B "$here/accept.py" --before "$tmp/old" --after "$tmp/new" "$@"
