# Local Docker Sandbox and Herdr machine commands.
_misb_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
_misb_kit="$_misb_root/sbx"

function misb() {
  local subcommand="${1:-help}"
  if (( $# > 0 )); then shift; fi
  case "$subcommand" in
    up) _misb_up "$@" ;;
    down) _misb_down "$@" ;;
    ls|prune) sbx "$subcommand" "$@" ;;
    help|-h|--help)
      printf '%s\n' \
        'Usage: misb <command> [arguments...]' '' \
        '  up [id]         Create a new sandbox here and register it with Herdr' \
        '  down            Select a running sandbox to stop' \
        '  ls [args...]    Run sbx ls' \
        '  prune [args...] Run sbx prune' '' \
        'Without an id, up generates a six-character hex ID. Existing names are not reused.' \
        'Run misb map, unmap, or open inside the sandbox.' ;;
    *) printf 'Unknown misb command: %s\n' "$subcommand" >&2; return 1 ;;
  esac
}

function _misb_up() {
  local id="${1-}" tool cwd slug hash name kit="$_misb_kit"
  if (( $# > 1 )) || { (( $# == 1 )) && [[ ${#id} -gt 20 || ! $id =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; }; then
    echo 'Usage: misb up [id] (1–20 lowercase letters, digits, or internal hyphens)' >&2
    return 1
  fi
  for tool in sbx herdr jq node git shasum; do
    command -v "$tool" >/dev/null 2>&1 || { printf 'misb up requires %s on the host.\n' "$tool" >&2; return 1; }
  done
  cwd=$(pwd -P) || return
  local workspace git_dir common_dir
  if [[ $(git rev-parse --is-inside-work-tree 2>/dev/null) != true ]] ||
      ! workspace=$(git rev-parse --show-toplevel 2>/dev/null); then
    echo 'misb up requires a Git checkout; this directory is not in one.' >&2
    return 1
  fi
  if ! git_dir=$(git rev-parse --path-format=absolute --git-dir 2>/dev/null) ||
      ! common_dir=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
      [[ $git_dir != "$common_dir" ]]; then
    echo 'misb up requires the main Git checkout; linked worktrees are not supported in clone mode.' >&2
    return 1
  fi
  slug=$(printf '%s' "${workspace##*/}" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -cs 'a-z0-9' '-') || return
  slug=${slug#-}
  slug=${slug:0:20}
  slug=${slug%-}
  slug=${slug:-workspace}
  hash=$(printf '%s' "$workspace" | shasum -a 256) || return
  local inventory names attempt=0 random=0 label
  inventory=$(sbx ls --json) || return
  names=$(jq -er 'if type == "array" and all(.[]; (.name | type) == "string")
    then map(.name) | join("\n") else error("Invalid sbx inventory") end' <<< "$inventory") || return
  [[ -n $id ]] || random=1
  while :; do
    if (( random )); then
      id=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(3).toString("hex"))') || return
      if [[ ! $id =~ ^[0-9a-f]{6}$ ]]; then echo 'Invalid generated sandbox ID.' >&2; return 1; fi
    fi
    name="sbx-$slug-${hash:0:12}-$id"
    if ! grep -Fxq -- "$name" <<< "$names"; then break; fi
    if (( ! random )); then
      printf 'Sandbox %s already exists; choose a different ID.\n' "$name" >&2
      return 1
    fi
    if (( ++attempt == 10 )); then echo 'Could not find an unused sandbox ID.' >&2; return 1; fi
  done
  label="$slug-$id"
  printf 'Creating sandbox %s (%s).\n' "$label" "$name"

  local pi_path pi_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  pi_path=$(type -P pi) || { echo 'misb up requires Pi installed on the host.' >&2; return 1; }
  if [[ $pi_path != /* || $pi_dir != /* ]]; then
    echo 'misb up requires absolute host Pi executable and authentication paths.' >&2
    return 1
  fi
  local copilot_host copilot_command
  # Filter in a subprocess so shell tracing never prints the bearer token.
  # shortcut: only githubcopilot.com endpoints; add trusted domains when custom Enterprise is needed.
  copilot_host=$(
    set -o pipefail
    PI_CODING_AGENT_DIR="$pi_dir" "$pi_path" auth print-bearer-token --provider github-copilot --min-expiry 5m 2>/dev/null |
      awk -F ';' '{ for (i = 1; i <= NF; i++) {
        if ($i ~ /^proxy-ep=proxy\.([a-z0-9-]+\.)?githubcopilot\.com$/) {
          sub(/^proxy-ep=proxy\./, "api.", $i); print $i; exit
        }
      } }'
  ) || { local status=$?; echo 'Could not resolve host Pi Copilot token; check the host Pi login.' >&2; return "$status"; }
  if [[ -z $copilot_host ]]; then
    echo 'Host Pi token has no supported Copilot API endpoint.' >&2
    return 1
  fi
  local publisher="$_misb_root/misb/port-publisher.mjs"
  node "$publisher" check-workspace "$workspace" || return
  printf -v copilot_command 'env HOME=%q PATH=%q PI_CODING_AGENT_DIR=%q %q auth print-bearer-token --provider github-copilot --min-expiry 5m' "$HOME" "$PATH" "$pi_dir" "$pi_path"
  sbx secret set github --sandbox "$name" --force \
    --command 'gh auth token' --refresh on-demand >/dev/null || return
  sbx secret set pi-copilot --sandbox "$name" --force \
    --command "$copilot_command" --refresh 1m >/dev/null || return

  # Create explicitly so the first operation cannot attach to an existing sandbox.
  sbx create --clone --name "$name" "$kit" "$workspace" \
    --kit-arg "copilot_host=$copilot_host" --env "PI_COPILOT_BASE_URL=https://$copilot_host" || return
  sbx run --workdir "$cwd" --name "$name" -- -c : || return
  sbx run -d --name "$name" >/dev/null || return

  local sandbox_id machines registration
  sandbox_id=$(_misb_inspect "$name" "$kit") || return
  node "$publisher" ensure || return
  _misb_enroll "$publisher" "$name" "$sandbox_id" || return

  machines=$(herdr machine list --json) || return
  registration=$(jq -r --arg target "$name.sbx" --arg label "$label" '
    if any(.[]; .target == $target and .session == "default") then "existing"
    elif any(.[]; .label == $label) then "qualified" else "short" end' <<< "$machines") || return
  if [[ $registration == existing ]]; then
    printf 'Sandbox %s is already registered with Herdr.\n' "$name"
  else
    if [[ $registration == qualified ]]; then label=$name; fi
    herdr machine add "$name.sbx" --label "$label" --remote-session default
  fi
}

function _misb_inspect() {
  local info
  info=$(sbx inspect "$1" --json) || return
  jq -er --arg name "$1" --arg kit "$2" 'select(.name == $name and .kits == [$kit]) |
    .id | select(type == "string" and test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"))' <<< "$info"
}

function _misb_enroll() (
  set -o pipefail
  node "$1" enroll "$2" "$3" | sbx exec -i "$2" sh -c '
    set -eu
    umask 077
    dir=/home/agent/.local/state/misb
    mkdir -p "$dir"
    chmod 700 "$dir"
    tmp=$(mktemp "$dir/.publisher.XXXXXXXX")
    trap '\''rm -f -- "$tmp"'\'' EXIT
    cat > "$tmp"
    jq -es --arg id "$1" '\''length == 1 and (.[0] | .id == $id and
      (.token | type == "string" and test("^[a-f0-9]{64}$")))'\'' "$tmp" >/dev/null 2>&1 || {
      echo "Could not install port-publisher credentials." >&2
      exit 1
    }
    mv -f -- "$tmp" "$dir/publisher.json"
  ' sh "$3"
)

function _misb_down() {
  if (( $# != 0 )); then echo 'Usage: misb down' >&2; return 1; fi
  local tool inventory names name
  for tool in sbx jq peco; do
    command -v "$tool" >/dev/null 2>&1 || { printf 'misb down requires %s on the host.\n' "$tool" >&2; return 1; }
  done
  inventory=$(sbx ls --json) || return
  names=$(jq -r '.[] | select(.status == "running" and .name != "sbx-kit-builder") | .name |
    select(type == "string" and test("^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$"))' <<< "$inventory") || return
  if [[ -z $names ]]; then echo 'No running sandboxes.' >&2; return 1; fi
  name=$(peco --prompt 'Sandbox> ' --on-cancel error <<< "$names") || return 130
  [[ -n $name ]] || return 130
  if [[ $name == *$'\n'* ]] || ! grep -Fxq -- "$name" <<< "$names"; then
    echo 'Select exactly one running sandbox.' >&2
    return 1
  fi
  sbx stop "$name"
}
