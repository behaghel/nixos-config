# Sourced into a writeShellApplication with fixed paths from Home Manager.
set -euo pipefail
umask 077
unset RESTIC_PASSWORD RESTIC_PASSWORD_FILE RESTIC_REPOSITORY_FILE
export RESTIC_PASSWORD_COMMAND="$reader veriff/mail-backup/restic"
# Keep early exits and the summary cleanup trap local to the backup.
# Only successful or deferred runs reach the independent verification step.
(
mkdir -p "$state_dir" "$(dirname "$sync_lock")"
report="$state_dir/status.json"
now=$(date +%s)
last=0
previous=none
snapshot=''
if [[ -s "$report" ]]; then
  last=$(jq -r '.last_success // 0' "$report")
  previous=$(jq -r '.status' "$report")
  snapshot=$(jq -r '.snapshot_id // ""' "$report")
fi
if (( now >= last && now - last < 86400 )); then
  exit 0
fi

diagnostic=none
record() {
  jq -n --arg status "$1" --arg snapshot_id "$snapshot" --arg diagnostic "$diagnostic" \
    --argjson last_attempt "$now" --argjson last_success "$last" \
    '{$status,$last_attempt,$last_success,$snapshot_id,$diagnostic}' > "$report.tmp"
  mv "$report.tmp" "$report"
  printf 'work-mail-backup: %s (%s)\n' "$1" "$diagnostic"
}

failed() {
  record "$1"
  if [[ "$previous" != "$1" ]]; then
    "$notifier" -e 'display notification "Backup incomplete. Check the work mail backup status; retry scheduled." with title "Work mail backup"' || true
  fi
  exit 1
}

for folder in inbox archive history recovered; do
  [[ -d "$source_dir/$folder/cur" && ! -L "$source_dir/$folder" ]] || failed source-incomplete
done
[[ ! -L "$source_dir" && -s "$source_dir/history/.mbsyncstate" ]] || failed source-incomplete

# The scheduled syncs use separate locks. Never wait for one while holding
# the other, and bound the time a stalled remote can hold up mail delivery.
result=0
# Keep only fixed diagnostic categories, never mail paths or backend output.
# Parse stdout separately so stderr can never supply a snapshot ID.
summary_file=$(mktemp "$state_dir/summary.XXXXXXXX")
trap 'rm -f "$summary_file"' EXIT
reason=$({ flock -o -n -E 75 "$sync_lock" \
  flock -o -n -E 75 "$sync_lock.history" \
  timeout --kill-after=30s 30m restic --no-cache \
  --repo rclone:mail-work-drive:nixos-config-work-mail \
  backup --json "$source_dir" 2>&3 |
  jq -r 'select(.message_type == "summary") | .snapshot_id' >"$summary_file" 2>/dev/null; } 3>&1 |
  jq -Rn -r 'reduce inputs as $line ("unknown";
    if . != "unknown" then .
    elif ($line | test("wrong password|no key found|password command|keychain|invalid_grant"; "i")) then "credentials"
    elif ($line | test("already locked|unable to create lock"; "i")) then "locked"
    elif ($line | test("no space left|quota exceeded|storageQuotaExceeded"; "i")) then "storage"
    elif ($line | test("no such host|dial tcp|connection refused|network is unreachable|i/o timeout"; "i")) then "network"
    else . end)') || result=$?
if (( result != 0 && result != 75 )); then diagnostic=$reason; fi
case "$result" in
  75) record sync-busy; exit 0 ;;
  3) failed partial ;;
  124|137) failed timeout ;;
  0) summary=$(<"$summary_file")
     [[ "$summary" =~ ^[0-9a-f]{8,64}$ ]] || failed missing-summary ;;
  *) failed "restic-error-$result" ;;
esac
snapshot=$summary
last=$(date +%s)
record ok
)
