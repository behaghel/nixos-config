#!/usr/bin/env bats

setup() {
  export MAIL_SYNC_MAILDIR="$BATS_TEST_TMPDIR/mail"
  export MAIL_SYNC_STAMP_FILE="$BATS_TEST_TMPDIR/stamp"
  export MAIL_SYNC_STATUS_FILE="$BATS_TEST_TMPDIR/status.json"
  export MAIL_SYNC_LOCKFILE="$BATS_TEST_TMPDIR/lock"
  export MAIL_SYNC_LOCKED=1
  export MAIL_SYNC_NOTIFY_SUCCESS=0
  export MAIL_SYNC_AUTOCORRECT=0
  export MAIL_SYNC_GPG_LOG="$BATS_TEST_TMPDIR/gpg.log"
  export MAIL_SYNC_TEST_LOG="$BATS_TEST_TMPDIR/mbsync.log"
  export MAIL_SYNC_TEST_CARD=0
  export PATH="$MAIL_SYNC_TEST_GPG_DIR:$PATH"
  unset MAIL_SYNC_SKIP_SMARTCARD
  export MAIL_SYNC_MBSYNC_BIN="$BATS_TEST_TMPDIR/mbsync"
  cat >"$MAIL_SYNC_MBSYNC_BIN" <<'SCRIPT'
#!/usr/bin/env bash
printf 'mbsync %s\n' "$*" >>"$MAIL_SYNC_TEST_LOG"
if [ "$*" = gmail ]; then
  case "${MAIL_SYNC_TEST_FAILURE-}" in
    auth) echo '[ALERT] Application-specific password required' >&2; exit 1 ;;
    timeout) sleep 10 ;;
  esac
fi
SCRIPT
  chmod +x "$MAIL_SYNC_MBSYNC_BIN"
}

@test "macOS sync runs without a card and never contacts GPG" {
  run "$MAIL_SYNC_DARWIN_BIN"
  [ "$status" -eq 0 ]
  [ ! -e "$MAIL_SYNC_GPG_LOG" ]
  grep -q '^mbsync gmail$' "$MAIL_SYNC_TEST_LOG"
  grep -q '^mbsync work$' "$MAIL_SYNC_TEST_LOG"
  grep -q '"status":"ok"' "$MAIL_SYNC_STATUS_FILE"
  [ -s "$MAIL_SYNC_STAMP_FILE" ]
}

@test "Linux retains GPG preparation and skips sync when its required card is absent" {
  run "$MAIL_SYNC_LINUX_BIN"
  [ "$status" -eq 0 ]
  grep -q '^gpgconf --launch gpg-agent$' "$MAIL_SYNC_GPG_LOG"
  grep -q '^gpg-connect-agent updatestartuptty /bye$' "$MAIL_SYNC_GPG_LOG"
  grep -q '^gpg-connect-agent scd serialno /bye$' "$MAIL_SYNC_GPG_LOG"
  [ ! -e "$MAIL_SYNC_TEST_LOG" ]
  [ ! -e "$MAIL_SYNC_STAMP_FILE" ]
  grep -q '"status":"missing-smartcard"' "$MAIL_SYNC_STATUS_FILE"
}

@test "Linux sync proceeds when its required card is available" {
  export MAIL_SYNC_TEST_CARD=1
  run "$MAIL_SYNC_LINUX_BIN"
  [ "$status" -eq 0 ]
  grep -q '^gpg-connect-agent scd serialno /bye$' "$MAIL_SYNC_GPG_LOG"
  grep -q '^mbsync gmail$' "$MAIL_SYNC_TEST_LOG"
  grep -q '^mbsync work$' "$MAIL_SYNC_TEST_LOG"
  grep -q '"status":"ok"' "$MAIL_SYNC_STATUS_FILE"
}

@test "an authentication failure leaves the healthy account fresh" {
  mkdir -p "$BATS_TEST_TMPDIR/accounts"
  printf '{"last_success":123}\n' >"$BATS_TEST_TMPDIR/accounts/gmail.json"
  printf '456\n' >"$MAIL_SYNC_STAMP_FILE"
  export MAIL_SYNC_TEST_FAILURE=auth
  unset MAIL_SYNC_LOCKED
  run "$MAIL_SYNC_DARWIN_BIN"
  [ "$status" -eq 1 ]
  [ -f "$MAIL_SYNC_LOCKFILE" ]
  grep -q '^mbsync work$' "$MAIL_SYNC_TEST_LOG"
  grep -q '"status":"failed"' "$MAIL_SYNC_STATUS_FILE"
  [ "$(<"$MAIL_SYNC_STAMP_FILE")" = 456 ]
  jq -e '.status == "failed" and .message == "application-specific password required" and .last_success == 123 and .last_attempt > 123' "$BATS_TEST_TMPDIR/accounts/gmail.json"
  jq -e '.status == "ok" and .last_success >= .last_attempt and .last_attempt > 0' "$BATS_TEST_TMPDIR/accounts/work.json"
}

@test "a timed-out account does not block the rest of the run" {
  export MAIL_SYNC_TEST_FAILURE=timeout MAIL_SYNC_TIMEOUT=1s
  run "$MAIL_SYNC_DARWIN_BIN"
  [ "$status" -eq 1 ]
  jq -e '.status == "failed" and .message == "sync timed out" and .last_success == 0' "$BATS_TEST_TMPDIR/accounts/gmail.json"
  jq -e '.status == "ok"' "$BATS_TEST_TMPDIR/accounts/work.json"
}
