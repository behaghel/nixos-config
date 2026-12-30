# Native Pi Disposable pilot

Personal, fictional tasks only. No installation into ordinary Pi or `agent-session`.
The Mac runs Pi's own `InteractiveMode`, including authentication, streaming,
tool renderers and context display. Only the coding tools and `!` / `!!` run
in the disposable Linux VM. This is **not** a sandbox for Pi itself.

## Run from the trusted checkout

Requires Apple Silicon, Node 24, Python 3 for the terminal test, `qemu-img`,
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
**`/quit` discards the workspace.** There is no resume, export or mobile sharing.

## Optional standalone `agent-session` binding

For `as sandbox disposable`, use a reviewed, stable copy of this prepared
pilot outside agent-writable checkouts. The command deliberately drops the
caller's PATH. A private executable wrapper can supply `qemu-img`:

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
- The launcher accepts no arguments. A temporary Mac home and working directory
  keep normal user and repository resources out. The SDK registers seven fixed
  tools and one inline control extension, no MCP or package extensions. The
  guest boots and passes preflight before Pi starts. Manual shell routing does
  not rely on the extension remaining loaded. Pending host edit previews are
  disabled; completed guest diffs still use Pi's renderer.
- Guest: one CPU, 512 MiB, no VFS mounts or guest network. Shell timeout defaults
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
replacement refusal and a fresh workspace on restart.
