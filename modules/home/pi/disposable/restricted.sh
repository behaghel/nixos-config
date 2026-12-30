#!/bin/bash
set -euo pipefail
if [[ $# != 3 || $1 != start || -z $2 || $3 != /* ]]; then
  echo 'Restricted pilot supports managed start only; no launch or resume.' >&2
  exit 64
fi
exec /bin/bash "$(dirname "$0")/boot.sh" restricted "$2" "$3"
