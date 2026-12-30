# Loaded by writeShellApplication. Keep Pi itself in the foreground.
set -euo pipefail

common=$(git rev-parse --path-format=absolute --git-common-dir)
scope="clone:$(realpath "$common")"
# Never inherit the upstream public default or a saved relay preference.
export REMOTE_PI_RELAY=https://local-only.invalid
mobile=0
if [[ ${1-} == --mobile ]]; then
  mobile=1
  shift
fi
if [[ $mobile == 0 && $# == 2 && $1 == --peer-group && $2 =~ ^[a-zA-Z0-9_-]{1,48}$ ]]; then
  scope="group:$2"
  shift 2
elif [[ $# == 2 && $1 == --session && $2 == /* && -f $2 ]]; then
  : # Exact creator conversation verified by agent-session.
elif [[ $# != 0 && ! ( $# == 1 && $1 == --continue ) ]]; then
  echo 'Usage: pi-peers [--mobile] [--continue | --session ABSOLUTE_FILE] or pi-peers --peer-group NAME' >&2
  exit 64
fi

cwd=$(pwd -P)
slug=${cwd##*/}
record="$common/agent-session/sessions/$slug.json"
if [[ $(git rev-parse --show-toplevel) != "$cwd" || ! -f $record ]] ||
  ! jq -e --arg cwd "$cwd" --arg slug "$slug" \
    '.slug == $slug and .worktreePath == $cwd and (.sessionId | strings | length > 0)' "$record" >/dev/null; then
  echo 'Start pi-peers at the root of a managed worktree.' >&2
  exit 1
fi

pkg="$HOME/.pi/remote-pi-local/agent/npm/node_modules/remote-pi"
if [[ ! -f $pkg/dist/index.js ]] || ! jq -e '.name == "remote-pi" and .version == "0.7.0"' "$pkg/package.json" >/dev/null; then
  echo 'Install remote-pi@0.7.0 in the remote-pi-local profile first.' >&2
  exit 1
fi

if [[ $mobile == 1 ]]; then
  # Keep the phone's agent out of the ordinary clone-wide peer broker.
  scope="mobile:$cwd"
  if ! relay=$(tailscale status --json | jq -er '
    select(.BackendState == "Running") |
    (.MagicDNSSuffix | select(test("^[a-z0-9-]+[.]ts[.]net$"))) as $suffix |
    ("mele-hub." + $suffix) as $host |
    select(any(.Peer[]; .DNSName == ($host + "."))) |
    "https://" + $host + ":9443"'); then
    echo 'Cannot identify mele-hub on Tailscale; mobile session not started.' >&2
    exit 1
  fi
  export REMOTE_PI_RELAY="$relay"
fi

# Leave room for remote-pi's own POSIX broker socket suffix.
key=$(printf %s "$scope" | sha256sum)
export REMOTE_PI_HOME="$HOME/.pi/r/${key:0:24}"
if (( $(printf %s "$REMOTE_PI_HOME/.pi/remote/sessions/local/broker.sock" | wc -c) >= 104 )); then
  echo 'Home path too long for the remote-pi socket.' >&2
  exit 1
fi
(umask 077; mkdir -p "$REMOTE_PI_HOME")
REMOTE_PI_DIRECT_CONFIG=$(jq -cn --arg name "$slug" '{agent_name:$name, auto_start_relay:false}')
export REMOTE_PI_DIRECT_CONFIG
unset PI_CONTRIBUTION_FD
profile="$HOME/.pi/contribution"
# A resumed transcript can disable model tools even when /remote-pi connects.
set -- -e "$pkg/dist/index.js" --tools +list_peers,+agent_send,+agent_request "$@" /remote-pi
if [[ ${PI_CONTRIBUTION:-1} == 1 && -x $profile/connect && -f $profile/extension.ts ]]; then
  exec "${contribution_launcher[@]}" "$@"
fi
exec pi "$@"
