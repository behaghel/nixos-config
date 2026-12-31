#!/bin/bash
set -euo pipefail
if [[ $# != 3 || ( $1 != start && $1 != resume ) || -z $2 || $3 != /* ]]; then
  echo 'Persistent Restricted accepts only managed start or resume.' >&2
  exit 64
fi
exec /bin/bash "$(dirname "$0")/boot.sh" persistent "$HOME/.pi-restricted" "$@"
