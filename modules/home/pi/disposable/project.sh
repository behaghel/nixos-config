#!/bin/bash
set -eu
if [[ $# != 3 || $1 != start || $3 != /* ]]; then
  echo 'Project pilot supports managed start only; no launch or resume.' >&2
  exit 64
fi
exec /bin/bash "$(dirname "$0")/boot.sh" project "$2" "$3"
