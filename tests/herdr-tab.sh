#!/usr/bin/env bash
set -euo pipefail

DOTFILES_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/herdr-tab.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
export DOTFILES_ROOT HERDR_ENV=1 HERDR_WORKSPACE_ID=w12
export FIXTURE="$tmp/sandboxes" CALLS="$tmp/calls"
export PATH="$tmp/bin:$PATH"
mkdir -p "$tmp/bin" "$tmp/project with spaces/subdir"
cd "$tmp/project with spaces/subdir"
export SANDBOX_CWD="$PWD"
project=${PWD%/*}

cat > "$tmp/bin/sbx" <<'SH'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$1" >> "$CALLS"
case "$1" in
  ls)
    [[ $* == 'ls --format json' ]] || exit 98
    [[ ${LS_STATUS:-0} == 0 ]] || exit "$LS_STATUS"
    cat "$FIXTURE" ;;
  exec)
    [[ $2 == -it && $3 == -w && $4 == "$SANDBOX_CWD" && $5 == sbx-project-w12 && $6 == bash ]] || exit 98
    [[ $7 == -c && ${10} == *'_dotfiles_startup_message="[SBX:'* && ${11} == "$5" && ! ${DOTFILES_HERDR_SBX_TAB+x} ]] || exit 98
    [[ ${EXEC_STATUS:-0} != 125 ]] || exit 125
    echo 'SANDBOX SHELL'
    exit "${EXEC_STATUS:-0}" ;;
  *) exit 99 ;;
esac
SH
chmod +x "$tmp/bin/sbx"

run_tab() {
  : > "$CALLS"
  status=0
  output=$(/bin/bash --noprofile --norc -ic '
    source "$DOTFILES_ROOT/bash/sandbox.sh"
    _sb_herdr_tab_startup
    _dotfiles_startup_message=${_dotfiles_startup_message:-"[HOST]"}
    source "$DOTFILES_ROOT/bash/location-banner.sh"
    echo "HOST SHELL."
  ' <<< '' 2>&1) || status=$?
}

export DOTFILES_HERDR_SBX_TAB=1
jq -n --arg root "$project" '[
  {name:"sbx-project-w120", status:"running", workspaces:[$root]},
  {name:"sbx-other-w12", status:"running", workspaces:[$root + "-other"]}
]' > "$FIXTURE"
run_tab
notice='[HOST] No sandbox matches this workspace and directory.'
[[ $status == 0 && $output == *"$notice"$'\n\nHOST SHELL.' && $(< "$CALLS") == ls ]]

jq -n --arg root "$project" '[{name:"sbx-project-w12", status:"running", workspaces:[$root]}]' > "$FIXTURE"
DOTFILES_HERDR_SBX_TAB=0 run_tab
[[ $status == 0 && $output == *$'[HOST]\n\nHOST SHELL.' && ! -s $CALLS ]]
/bin/bash --noprofile --norc -c 'source "$DOTFILES_ROOT/bash/sandbox.sh"; _sb_herdr_tab_startup'
[[ ! -s $CALLS ]]
for exit_status in 0 1; do
  EXEC_STATUS=$exit_status run_tab
  [[ $status == 0 && $output == *$'SANDBOX SHELL\n[HOST] Returned from the sandbox.\n\nHOST SHELL.' && $(< "$CALLS") == $'ls\nexec' ]]
done

EXEC_STATUS=125 run_tab
[[ $status == 1 && $output == *'Could not open sandbox shell'* && $output != *'HOST SHELL'* && $(< "$CALLS") == $'ls\nexec' ]]
LS_STATUS=1 run_tab
[[ $status == 1 && $output == *'Cannot list sandboxes'* && $output != *'HOST SHELL'* && $(< "$CALLS") == ls ]]

jq -n --arg root "$project" '[{name:"sbx-project-w12", status:"stopped", workspaces:[$root]}]' > "$FIXTURE"
run_tab
[[ $status == 1 && $output == *'is stopped'* && $output != *'HOST SHELL'* && $(< "$CALLS") == ls ]]

jq -n --arg root "$project" '[
  {name:"sbx-project-w12", status:"running", workspaces:[$root]},
  {name:"sbx-subdir-w12", status:"running", workspaces:[$root + "/subdir"]}
]' > "$FIXTURE"
run_tab
[[ $status == 1 && $output == *'Multiple sandboxes'* && $output != *'HOST SHELL'* && $(< "$CALLS") == ls ]]

# With Starship the banner uses its existing blank line and leaves the prompt alone.
output=$(
  PROMPT_COMMAND=starship_precmd
  starship_precmd() { PS1=$'\ntest prompt'; }
  _dotfiles_startup_message='[SBX: project-w12]'
  source "$DOTFILES_ROOT/bash/location-banner.sh"
  [[ $PROMPT_COMMAND == starship_precmd && ! ${_dotfiles_startup_message+x} ]] || exit 1
  eval "$PROMPT_COMMAND"
  printf '%s\n' "$PS1"
)
[[ $output == $'[SBX: project-w12]\n\ntest prompt' ]]

printf 'Herdr tab routing and startup banner checks passed\n'
