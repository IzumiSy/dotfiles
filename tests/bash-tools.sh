#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
source "$root/bash/tools.sh"

# Record signals without touching real processes.
lsof() {
  case "$*" in
    '-tiTCP:5177 -sTCP:LISTEN') printf '%s\n' "${listeners[@]}" ;;
    '-nP -p 11 -Fn') printf '%s\n' p11 'n[::1]:5177' ;;
    '-nP -p 22 -Fn') printf '%s\n' p22 'n172.17.0.15:5177' 'n@dotfiles-loopback-proxy type=STREAM' ;;
    '-nP -p 33 -Fn') printf '%s\n' p33 'n@dotfiles-loopback-proxy' ;;
    '-nP -p 44 -Fn') printf '%s\n' p44 'n@dotfiles-loopback-proxy-other type=STREAM' ;;
    '-nP -p 55 -Fn') return 1 ;;
    *) return 98 ;;
  esac
}
kill() { signaled+=("$@"); }

listeners=(22 11 44)
signaled=()
killport 5177
[[ ${signaled[*]} == '11 44' ]]

for pid in 22 33 55; do
  listeners=("$pid")
  signaled=()
  status=0
  killport 5177 || status=$?
  [[ $status == 1 && ${signaled[*]-} == '' ]]
done

printf 'killport relay protection checks passed\n'
