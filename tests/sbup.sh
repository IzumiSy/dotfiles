#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "$0")/../bash/sandbox.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/misbup.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin with spaces" "$tmp/Mixed Workspace/subdir" "$tmp/plain"
cd "$tmp/Mixed Workspace"
git init -q
git -c user.name='Test User' -c user.email='test@example.invalid' commit -qm initial --allow-empty
git worktree add -q --detach "$tmp/linked"
cd subdir
export HERDR_WORKSPACE_ID=w12
export PI_STUB="$tmp/bin with spaces/pi"
export PATH="$tmp/bin with spaces:$PATH"
cat > "$PI_STUB" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ $* == 'auth print-bearer-token --provider github-copilot --min-expiry 5m' ]] || exit 98
[[ ${PI_CODING_AGENT_DIR:-} == "${EXPECTED_PI_DIR:-$HOME/.pi/agent}" ]] || exit 98
[[ ${PI_STATUS:-0} == 0 ]] || exit "$PI_STATUS"
printf '%s\n' "${PI_TOKEN-tid=test;exp=9999999999;proxy-ep=proxy.business.githubcopilot.com;test-secret}"
SH
chmod +x "$PI_STUB"

uuid=9ed84422-15bb-491d-bdb8-8ebb3146d68d
publisher_token=$(printf '%064d' 1)
trace() { printf '%s\n' "$1" >> "$tmp/calls"; }

sbx() {
  trace "$1:${2:-}"
  case "$1" in
    ls)
      [[ $* == 'ls --json' ]] || exit 98
      if [[ ${EXISTING:-} ]]; then
        local name
        name=$(< "$tmp/name")
        jq -n --arg name "$name" --arg cwd "${EXISTING_CWD:-$(git rev-parse --show-toplevel)}" '[{name:$name,workspaces:[$cwd]}]'
      else
        echo '[]'
      fi ;;
    inspect)
      [[ $# == 3 && $2 == "$(< "$tmp/name")" && $3 == --json ]] || exit 98
      jq -n --arg id "$uuid" --arg name "$2" --arg kit "${INSPECT_KIT:-$_misb_kit}" '{id:$id,name:$name,kits:[$kit]}' ;;
    secret)
      case "$3" in
        pi-copilot)
          local expected_command
          printf -v expected_command 'env HOME=%q PATH=%q PI_CODING_AGENT_DIR=%q %q auth print-bearer-token --provider github-copilot --min-expiry 5m' \
            "$HOME" "$PATH" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "$PI_STUB"
          [[ $(printf '%s\n' "$@") == "$(printf '%s\n' secret set pi-copilot --sandbox "$5" --force --command "$expected_command" --refresh 1m)" ]] || exit 98
          [[ $expected_command != *test-secret* ]] || exit 98
          [[ ${SBX_COPILOT_STATUS:-0} == 0 ]] || return "$SBX_COPILOT_STATUS"
          eval "$expected_command" >/dev/null
          printf '%s\n' "$5" > "$tmp/copilot" ;;
        github)
          [[ $(printf '%s\n' "$@") == "$(printf '%s\n' secret set github --sandbox "$5" --force --command 'gh auth token' --refresh on-demand)" ]] || exit 98
          [[ ${SBX_SECRET_STATUS:-0} == 0 ]] || return "$SBX_SECRET_STATUS"
          printf '%s\n' "$5" > "$tmp/github" ;;
        *) exit 98 ;;
      esac ;;
    run)
      if [[ $2 == -d ]]; then
        [[ $# == 4 && $3 == --name && $4 == "$(< "$tmp/name")" ]] || exit 98
        return "${DETACH_STATUS:-0}"
      fi
      shift
      local workspace
      [[ $1 == --clone && $2 == --workdir && $3 == "$(pwd -P)" ]] || exit 98
      workspace=$(git rev-parse --show-toplevel)
      shift 3
      [[ $1 == --name ]] || exit 98
      local name=$2 endpoint=${EXPECTED_COPILOT_HOST:-api.business.githubcopilot.com}
      [[ $name == "$(< "$tmp/github")" && $name == "$(< "$tmp/copilot")" ]] || exit 98
      [[ $(printf '%s\n' "${@:3}") == "$(printf '%s\n' "$_misb_kit" "$workspace" --kit-arg "copilot_host=$endpoint" --env "PI_COPILOT_BASE_URL=https://$endpoint" -- -c :)" ]] || exit 98
      [[ $name =~ ^sbx-[a-z0-9-]+-[0-9a-f]{12}-[a-z0-9-]+$ && $* != *test-secret* ]] || exit 98
      printf '%s\n' "$name" > "$tmp/name"
      return "${INIT_STATUS:-0}" ;;
    exec)
      [[ $# == 8 && $2 == -i && $3 == "$(< "$tmp/name")" && $4 == sh && $5 == -c && $7 == sh && $8 == "$uuid" ]] || exit 98
      local replacement='dir=$MISB_GUEST_STATE'
      [[ $6 == *'dir=/home/agent/.local/state/misb'* ]] || exit 98
      MISB_GUEST_STATE="$tmp/guest-state" sh -c "${6/dir=\/home\/agent\/.local\/state\/misb/$replacement}" "$7" "$8" ;;
    *) exit 98 ;;
  esac
}

node() {
  [[ $1 == "$_misb_root/misb/port-publisher.mjs" && -f $1 ]] || exit 98
  trace "publisher:$2"
  case "$2" in
    check-workspace)
      local workspace
      workspace=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
      [[ ${3:-} == "$workspace" ]] ;;
    ensure) return "${ENSURE_STATUS:-0}" ;;
    enroll)
      [[ $# == 4 && $3 == "$(< "$tmp/name")" && $4 == "$uuid" ]] || exit 98
      [[ ${ENROLL_STATUS:-0} == 0 ]] || return "$ENROLL_STATUS"
      if [[ ${ENROLL_MALFORMED:-} ]]; then printf '%s' '{"token":"bad"}'; return; fi
      jq -nc --arg id "$uuid" --arg token "$publisher_token" '{id:$id,token:$token}' ;;
    *) exit 98 ;;
  esac
}

herdr() {
  trace "herdr:$2"
  local name
  name=$(< "$tmp/name")
  case "$2" in
    list)
      [[ $* == 'machine list --json' ]] || exit 98
      if [[ ${MACHINE_EXISTS:-} ]]; then
        jq -n --arg target "$name.sbx" '[{target:$target,session:"default"}]'
      else
        echo '[]'
      fi ;;
    add)
      [[ $(printf '%s\n' "$@") == "$(printf '%s\n' machine add "$name.sbx" --label "$name" --remote-session default)" ]] || exit 98
      return "${HERDR_STATUS:-0}" ;;
    *) exit 98 ;;
  esac
}

: > "$tmp/calls"
misb up manual
name=$(< "$tmp/name")
[[ $name =~ ^sbx-subdir-[0-9a-f]{12}-manual$ ]]
[[ $(grep -v '^publisher:enroll$' "$tmp/calls") == $'ls:--json\npublisher:check-workspace\nsecret:set\nsecret:set\nrun:--clone\nrun:-d\ninspect:'"$name"$'\npublisher:ensure\nexec:-i\nherdr:list\nherdr:add' ]]
grep -qx 'publisher:enroll' "$tmp/calls"
record=$(< "$tmp/guest-state/publisher.json")
[[ $(jq -r '.id' <<< "$record") == "$uuid" ]]
[[ $(find "$tmp/guest-state" -type f -name publisher.json -perm 0600 -print) ]]

# Repeat in the same workspace, but never register a duplicate profile.
: > "$tmp/calls"
EXISTING=1 MACHINE_EXISTS=1 misb up manual
[[ $(< "$tmp/name") == "$name" ]]
! grep -q '^herdr:add$' "$tmp/calls"
for field in cwd kit; do
  : > "$tmp/calls"
  if [[ $field == cwd ]]; then
    ! EXISTING=1 EXISTING_CWD=/other/workspace misb up manual 2>/dev/null
  else
    ! EXISTING=1 INSPECT_KIT=/other/kit misb up manual 2>/dev/null
  fi
  ! grep -Eq '^(secret|run|herdr):' "$tmp/calls"
done

# Default ID and project paths do not collide, even for the same basename.
misb up
[[ $(< "$tmp/name") =~ -w12$ ]]
HERDR_WORKSPACE_ID= misb up
[[ $(< "$tmp/name") =~ -default$ ]]
mkdir -p "$tmp/second/subdir"
git -C "$tmp/second" init -q
(cd "$tmp/second/subdir"; misb up manual)
[[ $(< "$tmp/name") != "$name" ]]

# Unsupported workspaces fail without invoking sbx, Herdr, or the publisher.
for dir in plain linked; do
  : > "$tmp/calls"
  status=0
  output=$(cd "$tmp/$dir"; misb up 2>&1) || status=$?
  [[ $status == 1 && ! -s $tmp/calls ]]
  case $dir in
    plain) [[ $output == *'requires a Git checkout'* ]] ;;
    linked) [[ $output == *'linked worktrees are not supported'* ]] ;;
  esac
done

# Endpoint and host path validation happens before credential registration.
export PI_CODING_AGENT_DIR='/host/pi config with spaces' EXPECTED_PI_DIR='/host/pi config with spaces'
PI_TOKEN='proxy-ep=proxy.githubcopilot.com;test-secret' EXPECTED_COPILOT_HOST=api.githubcopilot.com misb up
[[ $PI_CODING_AGENT_DIR == '/host/pi config with spaces' ]]
unset PI_CODING_AGENT_DIR EXPECTED_PI_DIR
for token in '' 'test-secret' 'proxy-ep=proxy.business.githubcopilot.com.evil;test-secret' \
    'proxy-ep=proxy.attacker.invalid;test-secret' 'proxy-ep=proxy.business.githubcopilot.com/path;test-secret'; do
  : > "$tmp/calls"
  status=0
  output=$(PI_TOKEN="$token" misb up 2>&1) || status=$?
  [[ $status != 0 && $output != *test-secret* && $(< "$tmp/calls") == 'ls:--json' ]]
done
for args in '--rm' '-bad' 'two args'; do
  : > "$tmp/calls"
  # The last case intentionally uses two arguments.
  ! misb up $args >/dev/null 2>&1
  [[ ! -s $tmp/calls ]]
done

# Failure at any stage prevents registration. Invalid enrollment keeps the previous file.
for stage in PI_STATUS SBX_SECRET_STATUS SBX_COPILOT_STATUS INIT_STATUS DETACH_STATUS ENSURE_STATUS ENROLL_STATUS ENROLL_MALFORMED; do
  : > "$tmp/calls"
  status=0
  output=$(export "$stage=29"; misb up 2>&1) || status=$?
  [[ $status != 0 && $output != *test-secret* ]]
  ! grep -q '^herdr:' "$tmp/calls"
  [[ $(< "$tmp/guest-state/publisher.json") == "$record" ]]
done

# Tracing initialization does not disclose the Pi bearer token in the wrapper.
status=0
export PI_TOKEN='proxy-ep=proxy.business.githubcopilot.com;trace-secret'
output=$( { set -x; SBX_SECRET_STATUS=19 misb up; } 2>&1) || status=$?
[[ $status == 19 && $output != *trace-secret* ]]
unset PI_TOKEN

printf 'misb up launch, registration, and credential checks passed\n'
