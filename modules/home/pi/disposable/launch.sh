#!/bin/bash
set -euo pipefail
if (( $# )); then echo 'Disposable accepts no arguments' >&2; exit 1; fi
exec /bin/bash "$(dirname "$0")/boot.sh" disposable
