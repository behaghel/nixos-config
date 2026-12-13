dir=$1
name=$2
window=$3
assistant=$4
notify=$5

if ! workspaces=$(herdr workspace list 2>/dev/null); then
  if [ -n "${HERDR_PANE_ID:-}" ]; then
    # Never start a second server when the calling pane has lost its own.
    herdr workspace list >&2
    exit 1
  fi
  herdr server </dev/null >/dev/null 2>&1 &
  attempts=0
  until workspaces=$(herdr workspace list 2>/dev/null); do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 50 ]; then
      herdr workspace list >&2
      exit 1
    fi
    sleep 0.1
  done
fi

workspace=$(printf '%s\n' "$workspaces" | jq -r --arg name "$name" '
  [.result.workspaces[] | select(.label == $name) | .workspace_id]
  | if length > 1 then error("multiple Herdr workspaces named " + $name)
    else .[0] // empty end
')

# Pass the assistant command as environment data, not as injected shell input.
# Only the fixed command below is typed into the fresh shell.
if [ -z "$workspace" ]; then
  layout=$(herdr workspace create --label "$name" --cwd "$dir" \
    --env "WORKON_ASSISTANT=$assistant")
  tab=$(printf '%s\n' "$layout" | jq -er '.result.tab.tab_id')
  herdr tab rename "$tab" "$window" >/dev/null
else
  layout=$(herdr tab create --workspace "$workspace" --label "$window" \
    --cwd "$dir" --env "WORKON_ASSISTANT=$assistant")
  tab=$(printf '%s\n' "$layout" | jq -er '.result.tab.tab_id')
fi
pane=$(printf '%s\n' "$layout" | jq -er '.result.root_pane.pane_id')
herdr pane split "$pane" --direction right --cwd "$dir" >/dev/null
if [ "$notify" = 1 ]; then
  # shellcheck disable=SC2016 # Expanded by the shell in the new pane.
  herdr pane run "$pane" '"$HOME/.local/bin/workon-assistant" "$WORKON_ASSISTANT"' >/dev/null
else
  # shellcheck disable=SC2016 # Expanded by the shell in the new pane.
  herdr pane run "$pane" 'eval "$WORKON_ASSISTANT"' >/dev/null
fi
herdr tab focus "$tab" >/dev/null

# Inside Herdr, focus above switches tabs without nesting another client.
if [ -z "${HERDR_PANE_ID:-}" ] && [ -t 0 ] && [ -t 1 ]; then
  exec herdr
fi
