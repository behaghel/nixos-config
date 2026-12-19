# Mail synchronization

## Credential authority

Password Store (`pass`) is the cross-platform source of truth for mail credentials.

On macOS, `hub.mail.keychainPassEntries` declares exact `pass` keys that Home Manager exports during activation. Each value is upserted into the Login Keychain with:

- account: the Home Manager username;
- service: the exact `pass` key;
- secret: the decrypted `pass` value.

The synchronization is one-way from Password Store to Keychain. Activation fails if a declared value cannot be decrypted or stored, and does not print secret values. Scheduled macOS mail processes read Keychain without invoking GPG or requiring a YubiKey. Linux continues to read `pass` through the bounded mail credential cache.

The macOS sync job neither starts nor contacts GPG and does not require a card-presence check. Linux retains GPG preparation and the smartcard check when `programs.gpg.expectSmartcard` is enabled.

Adding or rotating a mail secret requires updating `pass` and running Home Manager activation on each macOS machine.

## Mailbox scope

Gmail Inbox and Starred channels synchronize independently. Inbox flag propagation carries the IMAP `Flagged` marker used by Gmail Starred.

### Work history (macOS)

`hub.mail.workHistory` adds a separate `work-history` group and LaunchAgent
`org.nixos.mail-sync-history`. Ordinary `work` sync does not run this group.
**Avoid `mbsync -a`**: it runs all channels, including this import and the
ordinary bidirectional channels.

On a new machine, confirm `~/Mail/work/history` is unused before the first
import. With a verified backup and enough disk space for messages and both
indexes, pause the history agent and run `mbsync work-history` in a terminal. The first run downloads all
messages exposed by Gmail All Mail, including copies of some working-folder
messages. If interrupted or throttled, let the provider recover and rerun the
same command. Keep the Maildir and its state together; do not reset UIDs,
expunge or use the UID repair tools to restart the import.

`Sync PullNew` copies new messages with their initial flags, not later flag
changes or disappearances. It never pushes local changes. Maildir stores MIME
messages, not exact IMAP wire bytes: isync can normalize line endings and add
`X-TUID`. Treat `/work/history` as read-only in clients. It is not immutable;
local deletions are not automatically repaired. Keep using `/work/archive`
for ordinary refile actions. A retained copy can still appear after trashing
another copy. History flags do not describe current Inbox or Trash membership.

Check a known old message offline after refreshing each index. For example,
`mu find --fields g --maxnum 1 'maildir:/work/history'` should return flags
if indexed mail has flags. Compare the number of files under `history/cur`
and `history/new` with the provider inventory, allowing for intervening mail.
Take a new work backup after verification: older snapshots predate history.

Once the initial import succeeds, resume the history agent. It runs on load
and at the configured mail interval (default ten minutes). It checks for
nonempty `.mbsyncstate` and `.uidvalidity` files and the `cur` and `new`
directories before calling mbsync. A missing baseline requires investigation,
not an automatic full download. Do not run a manual import concurrently.

Check `~/.cache/mail-sync/accounts/work-history.json` for the latest pull
and `~/Library/Logs/mail-sync-history.log` for details. History has its own
lock, five-minute timeout, and success timestamp. It never uses automatic UID
repair. Its errors do not change ordinary `work.json` or aggregate sync status.
Provider quotas can still affect both jobs.

## Sync freshness

The scheduled wrapper runs each account group separately. Check
`~/.cache/mail-sync/accounts/<account>.json` (or the equivalent under the XDG
cache home) for the account's last attempt, last success, and latest result.
Timestamps are Unix seconds. A failed or timed-out account does not stop the
remaining groups. A password error calls for checking that account's stored
app password; an interrupted IMAP connection can be retried on the next run.
The wrapper gives each mbsync attempt five minutes before timing it out.

The existing `status.json` and `last` still report aggregate health: `last`
advances only when every group succeeds. A successful account sync does not
mean mu has indexed the new mail. Check `mu info store` for the default index
and `mu info --muhome <other-index> store` for an independent index.

## Work mail integrity on macOS

`work-mail-audit` prints a fresh aggregate JSON preview without writing a
baseline or notifying. With `workBackup` enabled, `org.nixos.work-mail-audit`
checks at load and about hourly, scanning when due daily. Scheduled results
are saved privately in `~/.local/state/work-mail-audit/status.json`.
The first scan reports existing issues, including any known unmarked files
and corresponding missing UIDs. Subsequent scans notify on new or worsening
issues or a changed set of missing UIDs. These two counts can describe the
same messages; do not infer content loss or reset synchronization state.

The audit compares local history UID associations against `.mbsyncstate`,
checks for empty files and stranded Inbox originals using the recovery
preview, and tracks recovered count, UID validity and the highest pulled UID.
The first valid state establishes a digest of the mapping. New pairs may
append; a rewrite or regression is reported without replacing that baseline.
A journal or changing state makes the scan incomplete; it retries on the
next check. No mail, index or sync state is repaired or refreshed.

The read-only `flag_drift` section uses the same identity and content checks
as the one-time reconciliation. Counts refer to retained files, not unique
messages. `mirror` counts Seen or Flagged differences from a live Inbox
copy. `complete` counts unread or flagged copies without an active Inbox
match, including `recent_unmatched` (metadata changed within 24 hours).
Recent unmatched copies are visible but excluded from `issues.flag-drift`:
history may have arrived first. `skipped` counts unresolved candidates, not
confirmed discrepancies. No flags are corrected, even after the grace period.

If either sync has no success in 24 hours, or mail changes during the scan,
a missing `flag_drift` section means unknown, not zero. The scheduled report
keeps the last seven completed observations, without message identifiers:
`jq .flag_history ~/.local/state/work-mail-audit/status.json`.

Both mu indexes are queried for history, archive and recovered file paths.
Recent unindexed mail is informational. Persistent lag with files older than
48 hours warrants refreshing the affected index. History sync older than
24 hours or a successful backup older than 48 hours warrants checking the
corresponding job. Quiet periods need not advance the pulled UID. This local
audit cannot prove Gmail completeness or verify remote snapshot contents.

## Work Maildir recovery

Maildir holds the original messages; mu indexes are rebuildable. Back up the
whole `~/Mail/work` subtree, including local archives, `T`-flagged files, and
hidden mbsync state. Do not send personal accounts or mu caches to the work
Drive. Use the manual procedure below for initialization and migration baselines.

### Daily backups on Hubert's Mac

`hub.mail.workBackup` uses the existing repository, not a new one. Before
activation, configure rclone as below and keep the repository password on the
first line of `pass` entry `veriff/mail-backup/restic`. Home Manager promotes
it to Login Keychain on activation. Keep an independently recoverable copy.
Changing the pass entry alone does not rotate a restic repository password.

`org.nixos.work-mail-backup` checks at login/load and about hourly (3,700 s).
The first eligible check takes a snapshot; subsequent snapshots are due 24 h
after success. It requires the inbox, archive, history, recovered and history
state baseline. It defers if either sync lock is busy. During a backup the two
scheduled syncs can be delayed for up to 30 minutes. This does not freeze
mu4e, other clients or manual mbsync commands. These are rolling file backups,
not atomic migration baselines. No automatic expiry, pruning or restore.

Check the agent and last result without retrieving the password:

```sh
launchctl print "gui/$(id -u)/org.nixos.work-mail-backup" | grep -E 'state =|last exit code'
jq . "${XDG_STATE_HOME:-$HOME/.local/state}/work-mail-backup/status.json"
```

`ok` records the snapshot ID and Unix completion time. `sync-busy` defers;
`partial`, `timeout`, `source-incomplete`, `missing-summary` and
`restic-error-<code>` preserve the previous success and trigger a notification
on transition. The `diagnostic` field classifies recognized failures as
`network`, `credentials`, `storage` or `locked`, otherwise `unknown` for
unclassified command errors. Raw backend errors and mail paths are not logged.
Check `~/Library/Logs/work-mail-backup.log` for status changes.
If no recent success, check the source, Keychain and rclone access. A partial
snapshot is not a successful backup. For first acceptance, use the restore
procedure below with the reported snapshot and include `work/recovered`.

### Weekly verification of Work backups

After the first successful backup (or an hourly wake with a current success),
the same agent verifies the repository outside both sync locks. Verification
is due again seven days after success. It does not expire snapshots or write
restored files into Maildir. Restic takes its normal repository locks, so
avoid overlapping manual repository maintenance.

1. `restic check --read-data-subset=64M` checks repository structure and a
   random sample of data packs. The size is approximate, not a transfer cap:
   metadata, whole packs and recovery reads also use Drive bandwidth.
2. From the exact automated snapshot in `status.json`, select one random
   recovered message of at most 1 MiB. Require the Work-only snapshot root.
   Stream the message with `restic dump` into memory and compare its SHA-256
   with the digest in its original recovery filename. The live message is
   not needed. This is a sample, not proof of complete coverage or a full
   restore drill. Keep the independent recovery procedure below.

```sh
jq . "${XDG_STATE_HOME:-$HOME/.local/state}/work-mail-backup/verification.json"
```

`last_success` and `snapshot_id` describe the last verified snapshot, not
necessarily today's backup. Check `status` and `last_attempt` separately.
`locked` defers until the next wake. Other failures notify on transition and
retry after a day. Each restic command has a 15-minute timeout. A verification
failure can make the agent exit nonzero without invalidating backup success.
`verification-stale` in the daily audit means no success after a two-day
startup grace period, or a verification at least nine days old.

For `check-failed`, check connectivity and repository health before assuming
corruption. For `snapshot-failed`, check snapshot scope and eligible samples.
For `sample-failed` or `content-mismatch`, preserve all snapshots and compare
independent restores from earlier backups. Never auto-repair or overwrite the
live files. The report and job logs exclude message names and contents.

### Manual baseline and recovery

1. From the repository, open a shell with the pinned backup tools:

   ```sh
   nix shell --inputs-from . --no-write-lock-file nixpkgs#restic nixpkgs#rclone
   ```

2. In `rclone config`, create a Google Drive remote named `mail-work-drive`
   with the work account, a reusable OAuth client, and the `drive.file`
   scope. Keep the rclone config private and OAuth client details recoverable
   off this Mac. Recovery needs the same client and account access. Do not use
   the Finder-mounted Drive folder as the repository: it can stage data on
   this disk, and a local write does not prove a remote commit.
3. Set the repository and initialize it once. Enter a unique restic password
   interactively and save it somewhere recoverable after disk loss, separate
   from the repository. Never put it in Git or in command arguments.

   ```sh
   export RESTIC_REPOSITORY=rclone:mail-work-drive:nixos-config-work-mail
   restic --no-cache init
   ```

4. Before taking a migration baseline, use a stable source: pause scheduled
   sync (including the history agent, health-triggered sync and IMAP notifications, if enabled),
   wait for active syncs to finish, and stop client actions that write Maildir.
   Run the backup, record its snapshot ID, then resume normal operation. Treat
   a nonzero backup exit as incomplete, even if a snapshot was created.

   ```sh
   restic --no-cache backup "$HOME/Mail/work"
   restic --no-cache snapshots
   ```

5. Set `snapshot_id` to the recorded ID. Restore into an empty temporary
   directory, never into `~/Mail`. If disk space is tight, verify an Inbox
   sample as below. Omit `--include` for a full restore on a volume with enough
   space. After a successful restore, disconnect the network and build a fresh
   index. The restore reproduces the backed-up absolute path under the target.

   ```sh
   umask 077
   restore=$(mktemp -d "${TMPDIR:-/tmp}/work-mail-restore.XXXXXX")
   restic --no-cache restore "$snapshot_id" --verify --target "$restore" \
     --include "$HOME/Mail/work/inbox"
   ```

   ```sh
   mu init --muhome "$restore/mu" --maildir "$restore$HOME/Mail" &&
   mu index --muhome "$restore/mu" &&
   mu find --muhome "$restore/mu" --maxnum 1 --fields g \
     'maildir:/work/inbox AND flag:trashed AND flag:attach'
   ```

   A result containing `T` confirms the index can find a deleted-flagged
   message that has an attachment. You can also open a known message and its
   attachment. Keep the restore private and remove the test copy when finished.
   Do not let mbsync operate on restored state until it is reconciled with the
   provider. No automatic snapshot expiry is configured by this runbook.

## One-time recovery of unmatched work Inbox files

After importing All Mail, pause mail writers and take a verified work snapshot
as above. From the repository, preview with
`devenv -q shell -- python3 modules/home/mail/recover.py`. This only reports
counts, bytes and a digest of the proposed source filenames and content.
Review the counts. To publish, rerun with `--apply PLAN`, replacing `PLAN`
with the reviewed digest. A changed plan requires a fresh review.

This targets `T`-flagged work Inbox files whose Message-ID has no non-`T`
counterpart in the work account's top-level Maildirs. A matching ID is a
conservative reason to skip a file, not proof of identical content. Missing
IDs are reported and skipped. Nothing is removed from the Inbox. The tool
publishes a new `~/Mail/work/recovered` Maildir with private, byte-verified
copies, preserving timestamps and other flags but not filename UID markers.
It refuses to merge into an existing destination. No channel targets this
folder. Resume the jobs and refresh the indexes. Confirm that the expected
count is searchable using `maildir:/work/recovered AND NOT flag:trashed`
without duplicate suppression. Include the recovered folder in the next
work snapshot. This is not an ongoing retention policy or permission to expunge.

## One-time Work flag reconciliation

`modules/home/mail/reconcile.py` treats the current non-deleted Work Inbox
as authoritative. It does not consult Gmail or either index. For a retained
copy with a matching live Inbox message, mirror Seen and Flagged. Otherwise
mark it read and unflag it, including previously recovered originals. Only
`archive`, `history` and `recovered` are targets. Skip deleted copies,
ambiguous IDs and mismatched message bytes (ignoring line endings and the
isync X-TUID header for comparison). No MIME or synchronization state edits.

1. Let provider changes settle and confirm both Work syncs succeeded afterward.
   Check the live Inbox reflects outstanding actions. Pause sync, automatic
   retries, backups and client writes (including Herbert) for the maintenance
   window. Take and verify a fresh Work snapshot as above. Keep writers paused.
2. Preview from this checkout:
   `devenv -q shell -- python3 modules/home/mail/reconcile.py`.
   Review counts and skips. `complete` and `mirror` count physical copies,
   not distinct messages. No options means no writes.
3. Only after approving the preview, rerun with `--apply PLAN --backup ID`,
   using the full reviewed plan digest and the fresh snapshot ID. The ID is
   your confirmation, not a remote verification by the script. A changed
   inventory requires a new preview. Each rename preserves the UID basename,
   verifies content and refuses to overwrite another file. The batch is not
   atomic: if interrupted, stop and inspect before previewing again.
4. Preview again while paused; expect zero proposed changes. Resume jobs,
   refresh both indexes and check `work-mail-audit`. Do not reset UIDs or
   change the pull-only history policy. This is not a recurring job.

## Mail tray prerequisites (Ubuntu)

For the mail tray icon to work on Ubuntu with the real AppIndicator/GTK backend, install:

- `gir1.2-gtk-3.0`
- `gir1.2-pango-1.0`
- `gir1.2-gdkpixbuf-2.0`
- `gir1.2-appindicator3-0.1`
- `libappindicator3-1`
- `libnotify4`

On GNOME, ensure the AppIndicator/KStatusNotifier extension is enabled (package: `gnome-shell-extension-appindicator`; enable via GNOME Extensions or `gnome-extensions enable appindicator@extensions.gnome.org` and re-login).

If these typelibs are missing at runtime, the tray script will log the expected packages and exit instead of falling back to the dummy backend.
