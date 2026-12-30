#!/bin/bash
set -euo pipefail
umask 077
if (( $# )); then echo 'Disposable accepts no arguments' >&2; exit 1; fi
root=$(cd "$(dirname "$0")" && pwd -P)
image=$HOME/.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1
if [[ ! -f $image/manifest.json ]]; then echo "Missing guest image: $image" >&2; exit 1; fi
auth=$HOME/.pi-isle/agent/auth.json
node=$(type -P node)
qemu=$(type -P qemu-img)
private=$(mktemp -d /tmp/pi-disposable.XXXXXXXX)
trap 'rm -rf -- "$private"' EXIT
mkdir "$private/work" "$private/agent"
cd "$private/work"
env -i HOME="$private" TMPDIR="$private" PI_CODING_AGENT_DIR="$private/agent" \
  TERM="${TERM:-xterm-256color}" LANG=en_US.UTF-8 PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 \
  PATH="${node%/*}:${qemu%/*}:/usr/bin:/bin:/usr/sbin:/sbin" \
  "$node" "$root/main.mjs" "$image" "$auth"
