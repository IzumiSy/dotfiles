#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "$0")/../bash/sandbox.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/misb.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fixture='[{"name":"stopped","status":"stopped"},{"name":"sbx-kit-builder","status":"running"},
  {"name":"one","status":"running"},{"name":"two","status":"running"},{"name":"--all","status":"running"}]'
sbx() {
  printf '%s\n' "$@" >> "$tmp/sbx"
  if [[ $* == 'ls --json' ]]; then printf '%s\n' "$fixture"; fi
}
peco() {
  [[ $1 == --prompt && $2 == 'Sandbox> ' && $3 == --on-cancel && $4 == error && $# == 4 ]] || exit 98
  cat > "$tmp/candidates"
  case "${mode:-select}" in
    select) printf '%s\n' two ;;
    reject) exit 130 ;;
    empty) ;;
    multiple) printf 'one\ntwo\n' ;;
    *) printf '%s\n' "$mode" ;;
  esac
}

misb down
[[ $(< "$tmp/sbx") == $'ls\n--json\nstop\ntwo' && $(< "$tmp/candidates") == $'one\ntwo' ]]
for mode in reject empty multiple sbx-kit-builder stopped --all fabricated; do
  : > "$tmp/sbx"
  status=0
  misb down 2>/dev/null || status=$?
  if [[ $mode == reject || $mode == empty ]]; then [[ $status == 130 ]]; else [[ $status == 1 ]]; fi
  [[ $(< "$tmp/sbx") == $'ls\n--json' ]]
done
unset mode
: > "$tmp/sbx"
! fixture='[{"name":"stopped","status":"stopped"}]' misb down 2>/dev/null
[[ $(< "$tmp/sbx") == $'ls\n--json' ]]

: > "$tmp/sbx"
! misb down unexpected 2>/dev/null
for removed in shell status map unmap open; do ! misb "$removed" 2>/dev/null; done
[[ ! -s $tmp/sbx ]]
misb ls --format yaml
misb prune --dry-run --filter until=48h
[[ $(< "$tmp/sbx") == $'ls\n--format\nyaml\nprune\n--dry-run\n--filter\nuntil=48h' ]]
printf 'misb host selection and passthrough checks passed\n'
