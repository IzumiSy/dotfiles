printf '%s\n' "$_dotfiles_startup_message"
# Starship already provides the blank line before the first prompt.
if ! declare -F starship_precmd >/dev/null; then printf '\n'; fi
unset _dotfiles_startup_message
