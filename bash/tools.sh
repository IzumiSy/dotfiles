# ls override with "eza"
if command -v eza >/dev/null 2>&1; then
  alias ls="eza"
  alias ll="eza -lh --time-style=long-iso --group-directories-first"
  alias lla="eza -lha --bytes --time-style=long-iso --group-directories-first"
fi

# cat override with "bat"
if command -v bat >/dev/null 2>&1; then
  alias cat="bat -p --theme=Dracula"
fi

alias tma="tmux attach -t \"$(pwd)\" || tmux new -s \"$(pwd)\""
alias pco='git branch | peco | xargs git checkout'

# Stop processes listening on a TCP port, except the sandbox's shared relay.
function killport() {
  local pids pid files count=0 status=0
  if [[ $# != 1 || ! $1 =~ ^[0-9]{1,5}$ ]] ||
     (( 10#$1 < 1 || 10#$1 > 65535 )); then
    echo 'Usage: killport <port: 1-65535>' >&2
    return 1
  fi

  pids=$(lsof -tiTCP:"$1" -sTCP:LISTEN) || return
  for pid in $pids; do
    if ! files=$(lsof -nP -p "$pid" -Fn); then
      printf 'Cannot inspect PID %s; skipping.\n' "$pid" >&2
      status=1
      continue
    fi
    # The abstract socket lock identifies the relay regardless of how it started.
    if grep -Exq 'n@dotfiles-loopback-proxy( type=STREAM)?' <<< "$files"; then
      printf 'Skipping loopback-proxy (PID %s).\n' "$pid" >&2
      continue
    fi
    if kill "$pid"; then
      ((count += 1))
    else
      status=$?
    fi
  done
  printf 'Sent SIGTERM to %d process(es) on port %s.\n' "$count" "$1"
  (( status == 0 )) || return "$status"
  (( count > 0 ))
}

# Run the last command set it as the last one in the command history
function hist() {
  CMD=$(history | cut -c 8- | peco)
  history -s $CMD
  echo $CMD
  eval "$CMD"
}

# Enables starship if installed
if command -v starship >/dev/null 2>&1; then
  export STARSHIP_CONFIG=~/.starship.toml
  eval "$(starship init bash)"
fi

# Git completion
if command -v brew >/dev/null 2>&1; then
  source "$(brew --prefix)/etc/bash_completion.d/git-prompt.sh"
  source "$(brew --prefix)/etc/bash_completion.d/git-completion.bash"
else
  if [ -f /etc/bash_completion.d/git-prompt ]; then
    source /etc/bash_completion.d/git-prompt
  fi
  if [ -f /etc/profile.d/bash_completion.sh ]; then
    source /etc/profile.d/bash_completion.sh
  fi
fi
