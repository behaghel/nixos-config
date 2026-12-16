{ pkgs, lib, config, maildir, stampFile, statusFile, accountGroups ? [ ] }:
let
  gpgBin = "${config.programs.gpg.package}/bin";
  expectSmartcard = config.programs.gpg.expectSmartcard;
  isDarwin = pkgs.stdenv.isDarwin;
  runtimeInputs =
    [ pkgs.isync pkgs.mu pkgs.coreutils pkgs.gawk pkgs.jq ]
    ++ (if isDarwin then [ pkgs.flock ] else [ pkgs.util-linux pkgs.pass config.programs.gpg.package ]);
  # macOS credentials come from Keychain, not the smartcard-backed pass store.
  smartcardGuard = lib.optionalString (!isDarwin && expectSmartcard) ''
    if [ "''${MAIL_SYNC_SKIP_SMARTCARD:-0}" != 1 ]; then
      if ! ${gpgBin}/gpg-connect-agent 'scd serialno' /bye 2>/dev/null | grep -q '^S SERIALNO'; then
        if [ "$VERBOSE" = 1 ] || [ "''${MAIL_SYNC_DEBUG-}" = 1 ]; then
          echo "mail-sync: smartcard not detected, skipping sync" >&2
        fi
        write_status "missing-smartcard" "smartcard missing" "$last_success" "$last_attempt"
        exit 0
      fi
    fi
  '';

  mailSyncAutocorrectScript = import ./autocorrect-script.nix { inherit pkgs; };

  mailSyncScript = pkgs.writeShellScriptBin "mail-sync-run" ''
    set -euo pipefail
    VERBOSE="''${VERBOSE:-0}"
    export PATH=${lib.makeBinPath runtimeInputs}:"$PATH"
    MBSYNC_BIN="''${MAIL_SYNC_MBSYNC_BIN-${pkgs.isync}/bin/mbsync}"
    MAILDIR_DEFAULT="${maildir}"
    STAMP_DEFAULT="${stampFile}"
    STATUS_DEFAULT="${statusFile}"
    MAILDIR="''${MAIL_SYNC_MAILDIR-$MAILDIR_DEFAULT}"
    STAMP_FILE="''${MAIL_SYNC_STAMP_FILE-$STAMP_DEFAULT}"
    STATUS_FILE="''${MAIL_SYNC_STATUS_FILE-$STATUS_DEFAULT}"
    SYNC_TIMEOUT="''${MAIL_SYNC_TIMEOUT:-5m}"
    ACCOUNT_GROUPS=(${lib.escapeShellArgs accountGroups})
    AUTOCORRECT_BIN="''${MAIL_SYNC_AUTOCORRECT_BIN-${mailSyncAutocorrectScript}/bin/mail-sync-autocorrect}"
    AUTOCORRECT_FLAG="''${MAIL_SYNC_AUTOCORRECT:-0}"
    AUTOCORRECT_DRY_RUN="''${MAIL_SYNC_AUTOCORRECT_DRY_RUN:-0}"
    NOTIFY_SUCCESS="''${MAIL_SYNC_NOTIFY_SUCCESS:-1}"
    export SASL_LOG_LEVEL=0

    FORCE_UID_RESYNC=0
    FORCE_UID_SCOPE=""

    usage() {
      cat <<'USAGE'
mail-sync-run [--autocorrect-mbsync] [--force-uid-resync[=PATH]]
mail-sync-run --work-history

Options:
  --work-history         Pull only initialized work history; never repair UIDs.
  --autocorrect-mbsync   Attempt to fix duplicate UID errors by running mail-sync-autocorrect, then rerun mbsync.
  --force-uid-resync[=PATH]
                         Scrub all ,U=<n> markers before syncing. Optional PATH limits the scrub to a subdirectory.
  --verbose              Enable verbose shell tracing for this run.
  -h, --help             Show this help.
USAGE
    }

    autocorrect_log() {
      local log="$1"
      local args=""
      if [ "$AUTOCORRECT_DRY_RUN" = 1 ]; then
        args="--dry-run"
      fi
      printf '%s\n' "$log" | env MAIL_SYNC_ROOT="$MAILDIR" \
        "$AUTOCORRECT_BIN" $args
    }

    write_status() {
      local status="$1"
      local message="$2"
      local success_ts="$3"
      local attempt_ts="$4"
      local target="''${5:-$STATUS_FILE}"
      local tmp
      mkdir -p "$(dirname "$target")"
      tmp=$(mktemp "$target.XXXXXX")
      cat >"$tmp" <<EOF
{"status":"$status","message":"$message","last_attempt":$attempt_ts,"last_success":$success_ts}
EOF
      mv "$tmp" "$target"
    }

    LOCKFILE_DEFAULT="${config.xdg.runtimeDir or (config.home.homeDirectory + "/.cache")}/mail-sync.lock"
    LOCKFILE="''${MAIL_SYNC_LOCKFILE-$LOCKFILE_DEFAULT}"
    history_only=0
    if [ "$#" -eq 1 ] && [ "$1" = --work-history ]; then
      history_only=1
      LOCKFILE="$LOCKFILE.history"
      ACCOUNT_GROUPS=(work-history)
      AUTOCORRECT_FLAG=0
    fi
    mkdir -p "$(dirname "$LOCKFILE")"
    if [ "''${MAIL_SYNC_LOCKED:-0}" != 1 ]; then
      if [ "''${MAIL_SYNC_WAIT:-0}" = 1 ]; then
        exec env MAIL_SYNC_LOCKED=1 flock -o "$LOCKFILE" "$0" "$@"
      fi
      lock_result=0
      env MAIL_SYNC_LOCKED=1 flock -o -n -E 75 "$LOCKFILE" "$0" "$@" || lock_result=$?
      if [ "$lock_result" -eq 75 ]; then
        [ "$VERBOSE" = 1 ] && echo "mail-sync: another sync is already running, skipping" >&2 || true
        exit 0
      fi
      exit "$lock_result"
    fi

    # Keep the argument through the flock re-exec. History cannot be mixed
    # with repair options, which are parsed only for ordinary syncs.
    if [ "$history_only" = 1 ]; then shift; fi
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --autocorrect-mbsync)
          AUTOCORRECT_FLAG=1
          shift
          ;;
        --force-uid-resync)
          FORCE_UID_RESYNC=1
          FORCE_UID_SCOPE=""
          if [ "$#" -gt 1 ]; then
            case "$2" in
              --*) ;;
              *) FORCE_UID_SCOPE="$2"; shift ;;
            esac
          fi
          shift
          ;;
        --force-uid-resync=*)
          FORCE_UID_RESYNC=1
          FORCE_UID_SCOPE="''${1#*=}"
          shift
          ;;
        --verbose)
          VERBOSE=1
          shift
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        --)
          shift
          break
          ;;
        *)
          echo "mail-sync: unknown argument: $1" >&2
          usage >&2
          exit 64
          ;;
      esac
    done
    if [ "$#" -gt 0 ]; then
      echo "mail-sync: unexpected positional arguments: $*" >&2
      exit 64
    fi

    if [ "$VERBOSE" = 1 ] || [ "''${MAIL_SYNC_DEBUG-}" = 1 ]; then
      set -x
      echo "mail-sync: using mbsync: $MBSYNC_BIN" >&2
      if command -v ldd >/dev/null 2>&1; then ldd "$MBSYNC_BIN" >&2 || true; fi
    fi
    ${lib.optionalString (!isDarwin) ''
      # Prepare GPG only where mail credentials use pass rather than Keychain.
      if command -v gpgconf >/dev/null 2>&1; then
        gpgconf --launch gpg-agent || true
      fi
      if command -v gpg-connect-agent >/dev/null 2>&1; then
        gpg-connect-agent updatestartuptty /bye >/dev/null 2>&1 || true
      fi
    ''}
    last_attempt=$(date +%s)
    last_success=0
    [ -f "$STAMP_FILE" ] && last_success=$(cat "$STAMP_FILE" 2>/dev/null || echo 0)
    if [ "$history_only" = 0 ]; then
      write_status "running" "starting" "$last_success" "$last_attempt"
      ${smartcardGuard}
      mkdir -p "$MAILDIR"
    fi

    if [ "$FORCE_UID_RESYNC" = 1 ]; then
      scope_arg=()
      scope_path=""
      if [ -n "$FORCE_UID_SCOPE" ]; then
        case "$FORCE_UID_SCOPE" in
          /*) scope_path="$FORCE_UID_SCOPE" ;;
          "") scope_path="" ;;
          *) scope_path="$MAILDIR/$FORCE_UID_SCOPE" ;;
        esac
        if [ -n "$scope_path" ]; then
          scope_arg=(--scope "$scope_path")
        fi
      fi
      if [ "$VERBOSE" = 1 ]; then
        target_label="''${scope_path:-$MAILDIR}"
        echo "mail-sync: forcing UID resync for $target_label" >&2
      fi
      env MAIL_SYNC_ROOT="$MAILDIR" "$AUTOCORRECT_BIN" --force "''${scope_arg[@]}"
    fi

    sync_target() {
      local group="$1" code attempts=0 previous_log=""
      local max_attempts="''${MAIL_SYNC_AUTOCORRECT_MAX:-2}"
      case "$max_attempts" in
        ""|*[!0-9]*) max_attempts=2 ;;
      esac
      if [ "$history_only" = 1 ]; then
        local baseline="$MAILDIR/work/history"
        if [ ! -s "$baseline/.mbsyncstate" ] || [ ! -s "$baseline/.uidvalidity" ] \
          || [ ! -d "$baseline/cur" ] || [ ! -d "$baseline/new" ]; then
          target_error="history baseline missing"
          echo "mail-sync [$group]: $target_error; check the Maildir and restore sync state before retrying" >&2
          return 1
        fi
      fi
      while true; do
        if target_log="$(timeout --kill-after=10s "$SYNC_TIMEOUT" "$MBSYNC_BIN" "$group" 2>&1)"; then
          return 0
        else
          code=$?
        fi
        case "$code:$target_log" in
          124:*|137:*) target_error="sync timed out" ;;
          *"[OVERQUOTA]"*) target_error="provider quota exceeded" ;;
          *"Application-specific password required"*) target_error="application-specific password required" ;;
          *"No space left on device"*) target_error="no space left on device" ;;
          *"unexpected EOF"*|*"unexpected eof"*|*"timed out"*) target_error="IMAP connection interrupted" ;;
          *) target_error="sync failed" ;;
        esac
        # Retry only failures for which the existing UID repair can help.
        if [ "$target_error" = "sync failed" ] && [ "$AUTOCORRECT_FLAG" = 1 ] \
          && [ "$attempts" -lt "$max_attempts" ] && [ "$target_log" != "$previous_log" ] \
          && autocorrect_log "$target_log"; then
          attempts=$((attempts + 1))
          previous_log="$target_log"
          echo "mail-sync [$group]: UID conflicts corrected; retrying ($attempts/$max_attempts)" >&2
          continue
        fi
        printf 'mail-sync [%s]: %s\n%s\n' "$group" "$target_error" "$target_log" >&2
        return 1
      done
    }

    sync_log=""
    failures=""
    if [ "''${#ACCOUNT_GROUPS[@]}" -eq 0 ]; then
      ACCOUNT_GROUPS=(-a)
    fi
    for group in "''${ACCOUNT_GROUPS[@]}"; do
      if [ "$group" = -a ]; then
        if sync_target "$group"; then
          sync_log="$target_log"
        else
          failures="$target_error"
        fi
        continue
      fi
      account_status="$(dirname "$STATUS_FILE")/accounts/$group.json"
      account_attempt=$(date +%s)
      account_success=0
      if [ -f "$account_status" ]; then
        account_success=$(jq -er '.last_success | numbers' "$account_status" 2>/dev/null) || account_success=0
      fi
      write_status running starting "$account_success" "$account_attempt" "$account_status"
      if sync_target "$group"; then
        write_status ok synced "$(date +%s)" "$account_attempt" "$account_status"
        sync_log="$sync_log"$'\n'"$target_log"
      else
        write_status failed "$target_error" "$account_success" "$account_attempt" "$account_status"
        failures="''${failures:+$failures$'\n'}$group: $target_error"
      fi
    done
    if [ -n "$failures" ]; then
      if [ "$history_only" = 0 ]; then
        write_status failed "sync failed" "$last_success" "$last_attempt"
      fi
      if command -v hub-notify >/dev/null 2>&1; then
        hub-notify "Mail sync failed" "$failures" || true
      elif command -v notify-send >/dev/null 2>&1; then
        notify-send "📭 Mail sync failed" "$failures" -i dialog-error || true
      fi
      exit 1
    fi
    # The independent history report was committed in the group loop.
    if [ "$history_only" = 1 ]; then exit 0; fi
    if [ "$VERBOSE" = 1 ] || [ "''${MAIL_SYNC_DEBUG-}" = 1 ]; then
      printf '%s\n' "$sync_log"
    fi

    if [ "$NOTIFY_SUCCESS" = 1 ] && command -v notify-send >/dev/null 2>&1; then
      new_total=$(printf '%s\n' "$sync_log" | awk 'match($0,/Near: \+([0-9]+)/,m){sum+=m[1]} END{print sum+0}')
      if [ "$new_total" -gt 0 ] 2>/dev/null; then
        latest_path="$(find "$MAILDIR" -type f -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n1 | cut -d' ' -f2-)"
        latest_info=""
        if [ -n "$latest_path" ] && [ -r "$latest_path" ]; then
          latest_info="$(python3 - "$latest_path" -c 'import email, sys, pathlib
p = pathlib.Path(sys.argv[1])
try:
    with p.open("rb") as f:
        msg = email.message_from_binary_file(f)
    sender = (msg.get("From","") or "").strip()
    subject = (msg.get("Subject","") or "").strip()
    parts = [x for x in (sender, subject) if x]
    if parts:
        print(" -- ".join(parts))
except Exception:
    pass
')"
        fi
        body="Fetched $new_total new messages"
        if [ -n "$latest_info" ]; then
          body="$body"$'\n'"$latest_info"
        fi
        notify-send "📬 Mail synced" "$body" -i mail-read || true
      fi
    fi

    STAMP_DIR="$(dirname "$STAMP_FILE")"
    mkdir -p "$STAMP_DIR"
    tmp="$STAMP_DIR/.last.$$"
    date +%s >"$tmp"
    mv "$tmp" "$STAMP_FILE"
    last_success=$(cat "$STAMP_FILE" 2>/dev/null || echo "$last_attempt")
    write_status "ok" "synced" "$last_success" "$last_attempt"

    if [ "$VERBOSE" = 1 ]; then
      echo "mail-sync: completed successfully" >&2
    fi
  '';
in
({
  inherit mailSyncScript mailSyncAutocorrectScript;
}
// lib.optionalAttrs pkgs.stdenv.isLinux {
  mailTrayScript = import ./tray-script.nix { inherit pkgs lib; };
})
