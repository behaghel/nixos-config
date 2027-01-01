# Native Pi VM pilots

Personal, fictional tasks only. No installation into ordinary Pi or `agent-session`.
The Mac runs Pi's own `InteractiveMode`, including authentication, streaming,
tool renderers and context display. Only the coding tools and `!` / `!!` run
in the disposable Linux VM. This is **not** a sandbox for Pi itself.

## Run from the trusted checkout

Requires Apple Silicon, Node 24, Python 3 for the terminal test, `qemu-img`,
`qemu-system-aarch64` in the same trusted tool directory for offline modes,
the operator's cached Gondolin Alpine base 0.5.0 arm64 build
`54dcf475-f250-58af-9aec-79b62dab0ad1` and the separate pilot Codex login at
`~/.pi-isle/agent/auth.json`. The host cache and installed dependencies are
trusted; the launcher does not fetch an image or authenticate automatically.

```sh
devenv -q shell -- sh -ec 'cd modules/home/pi/disposable; npm ci --ignore-scripts; node prepare.mjs; npm test'
devenv -q shell -- modules/home/pi/disposable/launch.sh
```

Only the second command uses your dedicated login. Do not run another session
refreshing that login concurrently. Normal provider usage applies. `/gondolin`
shows the mode. Try `!uname -sm; pwd; ls /sys/class/net`. Expect Linux,
`/workspace` and `lo`. `/reload` keeps the VM. Session replacement is refused.
**`/quit` discards the workspace.** No resume or mobile sharing. Patch export
is available only in the managed Restricted pilot below.

### Verify offline isolation without a login

Disposable and all Restricted launches (including resume and mobile) explicitly
use Gondolin’s QEMU backend without a network device. Do not rely on older
pilot copies: [Gondolin 0.15.0’s krun runner](https://github.com/earendil-works/gondolin/blob/main/docs/upgrading.md#krun-without-a-network)
can provide host networking through an implicit socket device even with only
`lo` visible. Restart with the updated launcher; `/reload` keeps the original VM.
Project uses krun with a mediated network device and is not an offline mode.

```sh
devenv -q shell -- node --test --test-name-pattern 'offline VMs' modules/home/pi/disposable/test.mjs
```

This boots both offline modes with fictional credentials, checks for the absence
of virtio-vsock and requires the guest kernel to report no route for an IPv4
UDP socket without sending a datagram. The runtime also checks devices before
workspace import. These checks cover the reported regression, not every possible
network path. Do not switch offline modes back to krun without verifying the
upstream runner, daemon and SDK safeguards together.

## Managed Project start

**Live writes and public web access.** Guest commands can upload visible
files without another approval. Use fictional data only. From the trusted checkout with the
prerequisites above, run a fictional managed project:

```sh
devenv -q shell -- bash tests/demo-pi-restricted.sh --project
```

Expect `Project · Linux · public HTTP/S · LIVE worktree`. The demo prints
its temporary host worktree path before launch. There is no `src/`. Try in Pi:

```text
!pwd; ls /sys/class/net; ls -a
!test ! -e .git && test ! -e local.txt && echo protected
!./total
!sed -i s/+/-/ lib/total.cjs; ./total
/quit
```

Expect `/workspace`, `eth0`, `lo`, `lib`, `total` and `protected`. The root script
uses the library; its result changes from `1000` to `600`. The host reports
` M lib/total.cjs` (unstaged) and
`Primary unchanged. Removing demo.` The demo deletes its temporary project.
It does not execute the edited file on the host. No model turn is required.

The demo uses `agent-session audit start --sandbox project` with a temporary
operator policy and wrapper around `project.sh`. Outside the demo, edits and
deletions take effect immediately and persist in the managed worktree even
on failed commands or abnormal exit. There is no quit review or rollback.
`launch` and `resume` are refused; the conversation is in memory only.
This pilot does not enable phone access or install a personal binding.

The adapter verifies the session, branch and creation commit. Gondolin mounts
the managed worktree at `/workspace`. The commit supplies **names**, not file
contents: visible files are live. New guest files write through too. No host
preparation, Git credentials or publication tools are added.

### Project networking

Project alone enables Gondolin-mediated outbound HTTP (80) and HTTPS (443).
This changes the default for any existing pilot Project wrapper. For an
optional check before `/quit`, run these in Pi:

```text
!npm ping --fetch-retries=0 --fetch-timeout=8000
!curl -sS -o /dev/null -w '%{http_code}' https://example.com/
!curl -sS -o /dev/null -w '%{http_code}' http://192.0.2.1/
```

Expect `PONG`, `200`, then `403` for the reserved documentation address.
The first two require Internet access. No model request is needed.

Gondolin provides synthetic guest DNS, intercepts TLS using its guest trust
material and checks resolved destinations. The adapter blocks internal and
special-use ranges, local interface networks, known metadata addresses and
local names. No WebSockets, SSH, generic TCP forwarding or inbound routes are
configured. TLS pinning, private registries and nonstandard ports may fail.
This is not a company firewall: public endpoints, including relays, public
front doors to private services and public IPs routed via VPNs, can still be
reachable. HTTP methods and payloads are not restricted to downloads. Never
supply credentials or rely on this to prevent disclosure.

### Project filesystem

At startup the adapter hides paths absent from the creation tree, dot-prefixed
entries (including `.git`, `.env` and `.github`), common credential filenames
and key extensions. It rejects links, sockets, other special files and device
changes in the scanned tree. Limits: 10,000 scanned entries, 1 MiB Git listing.
VFS hooks also deny new links, protected names and moving or changing permissions
on ancestors of hidden entries. These conservative rules may block build tools.

To hide more, commit `.agent-session-exclude` at the repository root before
starting. Use one literal relative file or directory path per line, e.g.
`local.txt` or `config/private`. No globbing, overrides, trailing slashes or
`..` components. Empty lines are ignored. Invalid rules or files over 16 KiB
refuse startup. The policy itself is hidden and cannot grant access.

Filename rules are **not secret detection**. Use an exclusive, trusted tree:
no credentials, concurrent host writers, automatic watchers or mounted subtrees.
Anything visible may reach the model. Review changes, including build scripts,
before running anything on the host. This is not a storage quota, isolation of
host Pi, or protection against a host changing paths during execution. Use
Restricted for unfamiliar sources or approval before host changes.

## Managed Restricted start

After preparing the dependencies above, run from the trusted repository root:

```sh
devenv -q shell -- bash tests/demo-pi-restricted.sh
```

This creates a temporary fictional Git repository, local origin and operator
policy, then invokes `agent-session audit start --sandbox restricted` with the
real Pi adapter. It uses the dedicated pilot login, not your everyday Pi
profile. `!./total` should print `1000`. Ask Pi to subtract refunds and verify
the result, or run `!sed -i s/+/-/ src/total.cjs; ./total` for a no-model
check. Expect `600`, also after `/reload`. The footer should say `review on quit`.
The script checks the managed checkout and removes the demo after Pi exits;
an explicitly saved patch survives.

`restricted.sh` accepts **start only**. `launch` and `resume` refuse rather
than substitute a new VM. For opt-in suspension use `persistent.sh` below. Do not bind the
Disposable launcher to this profile. See the [managed contract](../../../flake/agent-session/README.md#managed-restricted-execution).

The adapter checks the v4 session ID, canonical worktree, initial `agent/<slug>`
branch and creation commit. These checks detect mismatches, not caller identity.
Only raw committed regular files are copied over guest stdin, including tracked
dotfiles and binaries. Staged, unstaged and untracked changes are not imported.
No `.git` history, host directory mount, checkout filters or archive substitutions
are needed for the import. Links, submodules, unsupported names, more than
4,096 files, over 1 MiB of tree listing or over 8 MiB of file data are refused.
The host clone, Git configuration, worktree creation and session metadata must
still be trusted. **Do not use a repository containing sensitive data:** tools
can read all imported files and send their contents to the model provider.

### Suspend and resume a managed Restricted session

From the trusted repository root, try the isolated demo:

```sh
devenv -q shell -- bash tests/demo-pi-restricted.sh --resume
```

1. Run `!sed -i s/+/-/ src/total.cjs; ./total` (expect `600`). Optionally
   ask Pi a question so there is a model conversation to continue.
2. `/quit` → **Suspend and quit**. The first VM and Pi process exit. Leave
   the demo shell open: it owns the temporary repository, policy and state.
3. Press Enter. The shell runs `agent-session audit resume`. Expect **Resumed
   Restricted**, previous history, `!./total` → `600`, and `/changes` showing
   the diff against the same original commit. Resume itself sends no prompt.
4. `/quit` → **Discard session and quit** to remove the demo. Exporting a
   reviewed patch on quit also ends the session; remove any saved patch separately.

For independent invocations, a trusted operator can bind a **fresh** managed
session to `persistent.sh` under `restricted.pi` in the operator policy. Use
an absolute wrapper like the one below but end with
`exec /absolute/trusted/pi-disposable/persistent.sh "$@"`. Run
`as audit start --sandbox restricted` and later `as audit resume` from the
same trusted project. Unlike the demo these do not require a waiting shell.
`launch` is not a synonym for resume. No existing binding changes automatically.

Suspension writes **plaintext** Pi history (including tool data, other branches
and the selected leaf) plus all regular `/workspace` files, including ignored
files, into a single private `~/.pi-restricted/<session-id>.json` outside the
checkout. It excludes the separate login store, phone pairing and VM state.
No automatic sharing, running processes, empty directories, package installs
outside the workspace, or file metadata beyond the executable bit survive.
The ordinary workspace limits apply, with 32 MiB for the combined record.
Unsupported files or a failed save keep Pi open. Keep this fictional-only.

The adapter rechecks the managed binding and creation commit. Missing, damaged,
unsafe or mismatched checkpoints do not start a fresh session. The checksum
only detects accidental damage. A private lock directory blocks concurrent
use. After a crash, confirm the prior process has stopped before inspecting
any leftover `<session-id>.json.lock`; never remove a live lock. Only explicit
suspension saves work. A crash may leave the last suspended version, not later
edits. Finishing by discard or quit-export removes the saved session. Removal
is not secure erasure. Finish or discard before retiring the managed worktree;
agent-session does not manage these adapter files.

### Review and export a candidate

Every Restricted pilot checks for changes on interactive `/quit`. With a clean
workspace Pi exits normally unless suspension is enabled, in which case even a
conversation without file changes can be saved. With changes, Enter keeps working. Choose **Review
and export**, inspect the diff on the desktop, then **Save patch and quit**.
The terminal prints the private patch path. Nothing is applied or signed.
The contribution rehearsal below offers submission instead of export.

Cancellation, a changed diff or a failed save keeps the VM alive. **Discard
changes** exits without saving, even if the change cannot be represented as a
patch. A previous manual export does not mark guest files clean. Forced exit,
signals and terminal loss are not interactive review or recovery paths.

To inspect or export while continuing to work:

1. In idle native Pi, use `/changes` to display the complete unified diff
   against the imported commit. Review all additions, deletions and mode changes.
   All guest workspace files count, including ignored files and generated data.
2. Use `/export-patch` with no arguments. Enter cancels. Down then Enter saves.
   Every attempt consumes the review; repeat `/changes` after cancellation,
   a changed candidate or reload. The adapter checks again before and after the
   prompt and writes only the bytes offered for review. Pi's built-in `/export`
   still exports the conversation, **not** guest changes.
3. Copy the displayed Mac path before `/quit`. The patch is a private 0600 file
   at `/tmp/pi-candidate-XXXXXX/<base-commit>.patch` in a fresh 0700 directory.
   It is temporary, not durable storage. Inspect it again on the host and remove
   the file and directory when done. Nothing applies, stages, signs or publishes
   changes. A patch is untrusted data, not proof of approval or authorship.

The host constructs patch syntax from bounded guest data, not a guest-provided
patch. Only small LF UTF-8 text changes are supported: up to 32 changed files,
128 KiB per changed file, 32 KiB and 500 lines of patch. Changed paths use ASCII
letters, digits, dot, underscore, slash and hyphen. Unsupported files (including
links), ambiguous paths, binary changes, terminal controls and oversized or
complex changes refuse the whole export. This does not detect secrets or certify
that the VM reported its filesystem faithfully. The confirmation is local to the
trusted Pi interface and does not authorize applying a patch.

### Review on quit and revise in the same VM

From the trusted repository root, with `ssh-keygen` available:

```sh
devenv -q shell -- bash tests/demo-pi-restricted.sh --contribution
```

In Pi run `!sed -i s/+/-/ src/total.cjs; ./total` (expect `600`), then `/quit`.
Only this demo configures a trusted verifier. No changes means normal exit.
With edits, Enter keeps working. Select **Review and submit changes** to see
the host-checked diff or **Discard changes** to exit without signing.

- **Reject and revise** (default) returns to the same live VM. Try `!./total`
  again, revise the change and `/quit` to review the new version.
- **Accept and sign** rechecks the guest diff and base. A failed check keeps
  Pi open. Success exits with `Verified signature, parent and complete tree`
  and `Host checkout unchanged.` The clone, key and checkpoint are temporary.

Pi sends the candidate over a private pipe, not an exported file. `/changes`
and manual `/export-patch` remain independent. Stop active work before quitting.
Signals and forced exit do not offer recovery. The quit hook depends on the
pinned Pi interactive implementation; exercise the PTY tests on upgrades.

This test accepts only a single printable ASCII replacement line in
`src/total.cjs` against the original fictional commit. The host constructs the
expected Git tree from that line independently of applying the patch in a
separate local clone. It compares the complete staged tree **before signing**,
then verifies the temporary SSH signature, sole parent and expected tree.

This is not a production signer. The host trusts the demo repository, tools,
operator terminal and local account. It never runs the candidate, contacts a
publisher or uses personal signing keys. The signature does not establish
correctness, guest provenance or an authenticated human approval record.

### Continue a fictional expense tracker from a phone

Opt-in personal trial only. Prepare the native VM pilot as above. Separately
prepare a trusted checkout of `https://github.com/behaghel/pi-mobile` at
`1d549c3b1f7b4cf13cbf0e17596765877cde0c21` under `~/ws/pi-mobile`, with
its locked dependencies (`npm ci --ignore-scripts`). Do not install it in
normal Pi. The trial checks HEAD and runtime paths; the checkout, installed
dependencies and host tools are trusted. No Docker or standalone relay.

**Before launching:** confirm in the live tailnet policy that only the
intended phone can reach this Mac on TCP 9443 over both address families.
The flag records your confirmation; it cannot check the policy. Require
Tailscale HTTPS and a private terminal. HTTPS certificates publicly disclose
the host DNS name. Clear any earlier pilot site data on the phone first.

```sh
PILOT_PHONE_ONLY=confirmed devenv -q shell -- bash tests/demo-pi-restricted.sh --mobile
```

Start on the Mac. Suggested prompt (uses the dedicated model subscription):

> Build a small JavaScript CLI for monthly spending reports from expenses.csv.
> Use only Node built-ins. Handle quoted CSV, integer cents, refunds and multiple
> currencies. Inspect the sample and ask me how to attribute refunds across months
> before implementing. Stop for my answer. Then add tests and report progress.

At that pause, use `/phone share` on the Mac. Scan the single-use QR privately
in Chrome on the designated phone. Do not copy, log or share it. Open **Expense
tracker**, answer the question as a chat message, and change a requirement while
the agent works. For instance, ask for a per-category breakdown. Compare the
phone and desktop histories. Human-facing messages may contain sensitive text:
use fictional data only. The trial permits conversational input and interruption,
not remote control of desktop dialogs, slash commands, device settings, push or
voice. No extra summarizer. Some unsupported controls may still be visible.

Run `/phone off` on the Mac and confirm the phone can no longer send. The guest
stays live. Check `!node --test` and `/changes`, then `/quit` to review and
export. Quit decisions are desktop-only. While the menu is open the phone
cannot send or interrupt. No signing or automatic application. Remove any saved patch
when done. The browser may keep pairing state; clear site data after the trial.

The QR expires after ten minutes. Pairing grants **seven days** in this running
Pi process (see the optional continuation trial below). `/phone status` shows the UTC expiry and whether a phone stream is
connected. A disconnected phone can reconnect with its existing pairing while
the grant is active and the Mac is awake and reachable. `/phone renew` on the
Mac resets an active pairing to seven days from now. It cannot revive a revoked
or expired pairing. `/phone off`, reload, tree navigation, expiry or loss of the
hub or HTTPS process ends the grant. Run `/phone share` again and scan the new
code in the same VM. To replace a still-active pairing, use `/phone off` first.
Quitting Pi still discards the VM. The phone’s offline timestamp is its last
connection time, not necessarily the time sharing stopped.

After disconnecting, confirm `tailscale serve status --json` has no active
`Foreground` or `TCP` mappings. Check manually after abnormal termination;
never reset unrelated Serve settings. This is not hardened device authentication.

### Suspend a shared conversation and reconnect without scanning again

Use the same fictional-only setup and first verify the live phone-only policy
above. This separate opt-in combines the expense demo and managed resume:

```sh
PILOT_PHONE_ONLY=confirmed devenv -q shell -- bash tests/demo-pi-restricted.sh --mobile-resume
```

1. Start the expense assignment. Run `/phone share`, scan once and exchange a
   message. Note the UTC deadline in `/phone status`.
2. While idle, choose `/quit` → **Suspend with phone**. This option appears
   only when paired. Both Pi and the VM exit; the phone cannot reach the
   session while suspended. Leave the temporary demo shell open.
3. If phone-only access is still in effect, press Enter to resume. To revoke
   before resuming instead, type `private`. Type `stop` to remove the demo.
4. Return to the original Chrome tab. Reopen **Expense tracker** if needed.
   Check the earlier messages, send a follow-up and verify it on the Mac.
   No new QR or extension of the original deadline is expected. The Mac must
   be awake and reachable. Resume does not launch a new model turn.
5. `/phone off` revokes. Finish with `/quit` → **Discard session and quit**
   or export a reviewed patch. Clear site data and verify Serve cleanup as above.

**Suspend and quit** saves only the conversation and files. Only **Suspend
with phone** also stores a private, unencrypted, single-use `.json.phone` file
alongside the demo checkpoint. Treat it as a credential. It contains the paired
client record, replay history, HTTPS origin, display identity, conversation ID
and original expiry, not a QR code. The workspace checkpoint contains only a
checksum of that handoff, not the pairing key. The handoff is consumed before
restoring access. A missing, mismatched or expired handoff does not authorize
sharing. If HTTPS cannot restart at the original origin, the session stays
private; use `/phone share` to pair again. The conversation route rotates on
resume, so resend any unacknowledged message only after checking history.

This is not protection against same-account tampering or restoring backups of
both files. Do not copy the files. No persistent binding is installed, and
ordinary `--resume` and `--mobile` retain their existing behavior.

Offline verification from the repository root (prepared fork required):

```sh
devenv -q shell -- node modules/home/pi/disposable/mobile.test.mjs
devenv -q shell -- python3 modules/home/pi/disposable/terminal.py --mobile
```

These use a scripted model, real offline VM, simulated phone on loopback and
simulated Serve in the terminal test. They do not prove live phone usability.

## Optional standalone `agent-session` binding

For `as sandbox disposable`, use a reviewed, stable copy of this prepared
pilot outside agent-writable checkouts. The command deliberately drops the
caller's PATH. A private executable wrapper can supply `qemu-img` and
`qemu-system-aarch64`:

```sh
#!/bin/sh
export PATH="/absolute/trusted/qemu/bin:$PATH"
exec /absolute/trusted/pi-disposable/launch.sh
```

In the operator's `~/.config/agent-session/sandbox.json` (or absolute XDG
config directory), select the **wrapper**, not ordinary Pi:

```json
{ "harness": "pi", "disposable": { "pi": "/absolute/trusted/bin/pi-disposable" } }
```

See the [standalone contract](../../../flake/agent-session/README.md#standalone-disposable-sandbox).
No binding is installed by this pilot.

## Boundaries

- `prepare.mjs` extracts just the file/search operations from the hash-checked
  Pi 1.12.0 Gondolin example into ignored `node_modules`. Repeat after `npm ci`.
  The sample's host mount, shell environment and VM startup code are excluded.
- The Disposable launcher accepts no arguments. A temporary Mac home and working directory
  keep normal user and repository resources out. The SDK registers seven fixed
  tools and one inline control extension, no MCP or package extensions. The
  guest boots and passes preflight before Pi starts. Manual shell routing does
  not rely on the extension remaining loaded. Pending host edit previews are
  disabled; completed guest diffs still use Pi's renderer.
- Guest: one CPU, 512 MiB. Only Project mounts host files and enables public HTTP/S. Shell timeout defaults
  to 60 seconds (maximum 120); output is capped at 32,000 bytes or 1,800 lines.
  File search and rendering still process guest data on the host. This is not
  protection against resource exhaustion, malicious terminal output, host bugs
  or hypervisor compromise. Cleanup on ordinary exit is not secure erasure.
- The trusted operator still has host-side Pi features such as clipboard,
  authentication and export. The provider receives model context including tool
  results. Offline guest networking does not prevent that disclosure. Do not
  use this for confidential work or add untrusted extensions.

`npm test` uses real VMs, scripted SDK turns and a native pseudo-terminal with
fictional credentials. No live model call is needed. The terminal test exercises
startup failure, missing adapter/login, manual commands, cancellation, reload,
replacement refusal and a fresh workspace on restart. The Restricted PTY test
uses the same demo with fictional credentials, edits guest files with shell
commands, checks cancellation and confirmed patch export and verifies the host
checkout after Pi exits. Patch tests apply only to a separate synthetic repository. Run from this repository
through devenv so the matching `agent-session` command is available.
