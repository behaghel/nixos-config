# Sourced into a writeShellApplication with fixed paths from Home Manager.
set -euo pipefail
umask 077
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

record() {
  jq -n --arg status "$1" --arg snapshot_id "$snapshot" \
    --argjson last_attempt "$now" --argjson last_success "$last" \
    '{$status,$last_attempt,$last_success,$snapshot_id}' > "$report.tmp"
  mv "$report.tmp" "$report"
  printf 'work-mail-backup: %s\n' "$1"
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
unset RESTIC_PASSWORD RESTIC_PASSWORD_FILE RESTIC_REPOSITORY_FILE
export RESTIC_PASSWORD_COMMAND="$reader veriff/mail-backup/restic"
result=0
summary=$(flock -o -n -E 75 "$sync_lock" \
  flock -o -n -E 75 "$sync_lock.history" \
  timeout --kill-after=30s 30m restic --no-cache \
  --repo rclone:mail-work-drive:nixos-config-work-mail \
  backup --json "$source_dir" 2>/dev/null |
  jq -r 'select(.message_type == "summary") | .snapshot_id' 2>/dev/null) || result=$?
case "$result" in
  75) record sync-busy; exit 0 ;;
  3) failed partial ;;
  124|137) failed timeout ;;
  0) [[ "$summary" =~ ^[0-9a-f]{8,64}$ ]] || failed missing-summary ;;
  *) failed "restic-error-$result" ;;
esac
snapshot=$summary
last=$(date +%s)
record ok
