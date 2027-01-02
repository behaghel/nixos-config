# NixOS Configurations

This repository uses Nix flakes. Development environments and formatting are provided via `nix develop` and `treefmt` with the [Alejandra](https://github.com/kamadorueda/alejandra) formatter.

An `.editorconfig` file defines the coding style so that editors can enforce it while editing.

Git hooks are stored in the `githooks` directory. Point `core.hooksPath` to this folder to automatically format code after each commit:

```bash
git config core.hooksPath githooks
```

## Running checks

From the repository root in `devenv shell` (or prefix with `devenv -q shell --`):

- `check list` shows the current system's checks and what they cover.
- `check pi-module marketplace` builds one or more named checks without creating a `result` link. Nix reuses cached successes.
- `check changed` maps staged and unstaged paths since `HEAD` to checks, prints the matches and builds their union. It stops on untracked files (invisible to Git flakes) or unmapped paths. Choose checks explicitly in that case. These mappings cover known inputs, not every transitive dependency or earlier commit.
- `check all` runs `nix flake check` before a PR, including flake evaluation beyond the named checks.

For flake evaluation alone, use `nix flake check --no-build`. Combine it with
`--all-systems` to evaluate the other declared systems without cross-building.

The source-discovery regression is `as . run python3 tests/test-flake-source-root.py`.
It exercises the actual flake entrypoint against fresh sources, without fetching
project inputs or relying on previously realised source copies.

## Pi and managed worktrees

This repository enables its local [agent-session module](modules/flake/agent-session/README.md)
in `devenv.nix`, with `pi` as the agent and `.worktrees/` as the ignored workspace
root. Enter `devenv shell` to make `as` and its shell integration available; no
system activation is required. Pi must already be available on your PATH.

Human operators can launch Pi in a new managed worktree:

```sh
devenv shell
as my-task start
```

An existing Pi session must prepare without launching another agent:

```sh
devenv -q shell -- as my-task create --json
```

Use the returned `session.worktreePath` for all subsequent edits and command
working directories. Existing managed tasks use `as . status --json`,
`as . run <command>`, and `as . doctor --json` from their worktree, including nested
directories. A shell `cd` does not move an already-running Pi process or change
future tool-call directories. Pi automatically loads [AGENTS.md](AGENTS.md), which
contains the coding-agent workflow. Pi resources use native Pi settings and
packages; devenv provides the environment and launcher, not client configuration.

Creation requires the primary checkout to be clean and on its upstream default
branch. A feature branch or someone else's dirty work is a blocker to report,
not permission to switch their checkout or bypass the tool's guards. After
merging this setup, use an updated checkout and a new Pi session (or reload its
instructions) to pick up the workflow.

Only existing `.envrc.local`, `devenv.local.nix`, `devenv.local.yaml`, and
`.workon-assistant` are linked into newly created worktrees. They are ignored by
Git; no contents are copied or committed. Existing worktrees are not changed.
Doctor may identify missing links in older worktrees; metadata `repair` does not
restore links, and existing files must never be overwritten blindly. Worktrees
separate Git work, not operating-system permissions or credential access.

### Pi installation

Pi is installed and updated manually with the upstream managed installer and
`pi update`. Home Manager supplies Node/npm and Pi integrations, but does not
replace the launcher by default. Legacy activation-time npm provisioning remains
available via `hub.pi.npm.enable = true` (currently enabled on Linux).

### Restricted Pi mode (experimental, macOS)

The opt-in `agent-sandbox` devenv profile wraps the existing Pi runtime
with revision-pinned [agent-sandbox.nix](https://github.com/archie-judd/agent-sandbox.nix).
Normal `as` commands and the host Nix configuration are unchanged. The wrapper
reads `~/.pi/agent/install/current-version` to select the managed release,
falling back to `~/.local/share/pi-npm` when no managed version is recorded. Custom managed installation roots are
not supported by this pilot. It requires a prepared linked worktree and refuses
a primary checkout or a launch from a worktree subdirectory.

From a host terminal, launch it in an existing managed worktree:

```sh
as my-task run devenv -q --profile agent-sandbox shell -- pi-sandboxed
```

The inner devenv command provisions the opt-in profile on the host **before**
entering the sandbox. Inside, use the supplied tools directly: Python, Node,
Git and basic CLI tools. Nix/devenv, MCP, discovered extensions/skills/context,
Git signing and publication stay outside this mode. No host credential variables
or global Git configuration are forwarded; commit signing remains required.
Pi management subcommands are refused, except `auth check`.
Review changes, commit, sign and push from the host with normal `as` commands.

State is separate at `~/.local/state/pi-sandbox/agent`, initially empty. No
credentials, settings, extensions or histories are copied from normal Pi.
To authenticate, start ordinary Pi on the host with this dedicated state:

```sh
PI_CODING_AGENT_DIR="$HOME/.local/state/pi-sandbox/agent" \
  pi --no-approve --no-extensions --no-mcp --no-context-files \
     --no-skills --no-prompt-templates --no-themes
```

Use `/login`, then exit; return to `pi-sandboxed` for actual work. Dedicated
credentials are visible to the sandboxed agent and must be treated accordingly.
Your ordinary Pi runtime is read-only inside; updating that runtime remains a
separate host operation. This mode does not pin or replace the Pi installation.

The sandbox permits worktree edits and dedicated state writes while hiding
unrelated home files. Internet access is **unrestricted**; host-local ports and
UNIX sockets (including the Nix daemon) are denied. Shared Git history and much
of its metadata remain accessible, so this is not isolation between branches
or a guarantee that other agents' Git work cannot be affected. Protected Git
configuration/hooks are read-only. macOS uses deprecated `sandbox-exec`, not a
VM; do not treat the pilot as an absolute security boundary.

Run the real boundary checks from a linked worktree; the test uses a disposable
fixture, does not call a model, and never invokes your signing key:

```sh
as . run devenv -q --profile agent-sandbox shell -- python3 tests/test-agent-sandbox.py -v
```

Each boundary run prints individual outcomes and retains a mode-0600 JSON report
in `.devenv/state/sandbox-evidence/` (ignored, never committed). It records the
original absolute host paths, the sandbox's synthetic HOME, actual errno values,
and successful host controls before and after the sandbox attempt. An unavailable
host control fails the test; `ENOENT` is labelled `not_visible`, not a permission
denial. Reports also identify the probe executable and hash of the test source.
Normal Pi state is tested by listing its original host directory, not by reading
credential contents; directory entries are not recorded. The Nix positive control
opens and closes a daemon socket connection without sending requests.

These are specific boundary probes using the same confinement policy as Pi,
not model-driven Pi turns or proof against every escape/exfiltration route.

### Nix discovery in Pi

The project-local `.pi/mcp.json` connects current Pi's native MCP support to a
[MCP-NixOS](https://github.com/utensils/mcp-nixos) server pinned in `devenv.yaml`.
Start Pi from the worktree root with `as . run pi` or inside the project shell.
Devenv builds the server before Pi starts, so the build doesn't count against
Pi's connection timeout. Pi launches `mcp-nixos` directly from `PATH`.
The server needs no API credentials and provides package/option lookups and
read-only flake source inspection, not configuration activation. Pi's project
trust controls loading this configuration; it does not install a global server.

Check connectivity with `as . run pi mcp list`; inside Pi, use `/mcp` to inspect
or disable the server. Run `/reload` after changing the configuration, or start
a fresh session. `pi --no-mcp` disables MCP for one launch.

Online documentation describes its own release/channel, not necessarily this
project's locked dependencies. Inspect pinned flake sources and evaluate the
local package/option before asserting availability. Source inspection can
establish a declaration; it cannot prove a successful build or runtime result.
The server exposes read-only query operations but is not a security sandbox;
local Nix discovery can fetch inputs and populate caches/the Nix store, and
online searches send query text to upstream services. Keep secrets out of queries.

Run the checks from the worktree root:

```sh
as . run python3 tests/test-pi-mcp.py
# Opt in to real server, online search, and pinned-source checks:
as . run env MCP_NIXOS_LIVE=1 python3 tests/test-pi-mcp.py
```

### Clickable file references in Pi

With `hub.pi.enable`, Pi and `pi-local` make existing inline-code file paths
and relative Markdown links in assistant responses clickable. The visible path
stays relative; its hyperlink targets an absolute `file://` URL. Paths resolve
from the Git worktree root, even when Pi starts in a subdirectory. Outside Git,
the window's `workon` root takes precedence over Pi's starting directory.
Code blocks, images, web links, user messages, and stored history are unchanged.
This requires a current Pi with `registerMarkdownTransformer` support.

On macOS in Ghostty/tmux, Cmd+Shift+click opens Markdown files through the
existing Emacs association. After manually activating the configuration, reload
tmux with prefix + r, detach/reattach the Ghostty client to refresh terminal
capabilities, and restart Pi or run `/reload`. To smoke-test, start Pi from a
repository subdirectory and ask it to mention `AGENTS.md` in inline code;
Cmd+Shift+click should open the file at that worktree's root in Emacs.

The regression suite is `nix build .#checks.aarch64-darwin.pi-relative-paths`
(use the appropriate system name on other platforms).

## Agent Skills

- Repo-local agent skills live under `.agents/skills/`.
- Use `npx skills ...` to add or update shared skills; Home Manager installs `nodejs`, which provides `npx`.
- Reuse the existing global `devenv-project-workflow` skill for `devenv.nix` and `.envrc` work instead of copying it into `.agents/skills/`.

## Prerequisite: Install Nix

This repository assumes Nix (or Lix) is available before you run any of the `nix run` or `nix develop` commands. For nix-darwin hosts we recommend the [Lix installer](https://lix.systems/install/), which provides a compatible multi-user setup:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://install.lix.systems/lix | sh -s -- install
```

If you previously installed Determinate Nix, remove it first:

```bash
sudo /Library/determinate/uninstaller
```

After installing Lix, restart your shell and verify with `nix --version`.

## Importing modules from another flake

Pin this repository as a flake input named `platform`. Import named outputs rather than paths inside its source tree. For example, a consumer using `nixpkgs.lib.nixosSystem` can include the following without importing nixos-unified:

```nix
modules = [
  platform.nixosModules.localNetwork
  platform.nixosModules.fonts
];
```

| Output | Consumer contract |
| --- | --- |
| `nixosModules.localNetwork`, `darwinModules.localNetwork` | Configure `hub.localNetwork`; no hosts are selected by default. |
| `nixosModules.fonts`, `darwinModules.fonts` | Add the shared font selection. |
| `nixosModules.managedUsers`, `darwinModules.managedUsers` | Import Home Manager's system module too. `myusers` maps usernames to Home Manager modules or paths, e.g. `myusers.alice = ./profiles/alice.nix;`. No accounts or Nix trust are implicit. |
| `darwinModules.utm-builder` | Optional local builder, disabled by default. |
| `homeModules.me` | Home Manager identity options; sets `home.username` from `me.username`. |
| `homeModules.dev` | Set `hub.devenv.package` to choose a pinned package; defaults to `pkgs.devenv`. |
| `homeModules.nix` | Enables nix-index without requiring a database input. |
| `lib.mkHomeProfile` | To retain the previous package order, replace `homeModules.default` with `(platform.lib.mkHomeProfile { nixIndexModule = inputs.nix-index-database.homeModules.nix-index; })` and set `programs.nix-index-database.comma.enable = true` in the profile. |
| `lib.mkOverlays` | Set `nixpkgs.overlays = platform.lib.mkOverlays { inherit (inputs) emacs; };` to opt into the shared overlays on Darwin. |
| `flakeModules.nixpkgs` | flake-parts package configuration. Supply `nixpkgs` and `emacs` inputs. Includes overlays, Darwin SDK settings and `allowUnfree = true`. |
| `flakeModules.homeActivation` | flake-parts default Home Manager app. Supply `packages.<system>.activate` accepting `username@` and forwarded arguments. Receipts are opt-in. |

See [the standalone consumer check](tests/module-api.nix) for examples. When migrating from list-valued `myusers`, replace each name with an explicit profile binding. The Darwin default no longer selects overlays and the Home Manager default no longer selects a database input. Neither needs a `flake` module argument. The deployment flake owns host selection and activation policy.

## Adding NixOS Host Configurations

Keep reusable modules in `modules/nixos/` and live host definitions in a separate deployment flake. With nixos-unified autowiring, place each host in `configurations/nixos/HOSTNAME/default.nix` in that deployment checkout. Before deploying, evaluate `nix eval --raw .#nixosConfigurations.HOSTNAME.config.system.build.toplevel.drvPath` there, replacing `HOSTNAME` with the host name.

## Workflow

The public flake uses [nixos-unified discovery](https://nixos-unified.org/guide/autowiring) only for `homeModules`, `darwinModules` and `nixosModules`. A `foo.nix` or `foo/default.nix` directly under `modules/home`, `modules/darwin` or `modules/nixos` publishes `foo` automatically. Keep helpers inside a module directory. Shared aliases, overlays and opt-in integrations are explicit in `modules/flake/exports.nix`.

Discovery does not publish hosts, profiles or activation commands. The remaining Linux system and synthetic examples are listed in `modules/flake/toplevel.nix`; the Linux account is embedded in its system only. Import `platform.flakeModules.homeActivation` only in a deployment flake that provides `packages.<system>.activate`. Consumers do not need to import nixos-unified.

### Hardware tokens
- [YubiKey setup notes](docs/yubikey.md) – ties the upstream drduh guide into this repo’s GnuPG/SSH configuration.

### Evaluate the workstation examples

The Darwin configurations and personal workstation profile have moved out of this flake. Evaluate the synthetic examples without activating them:

```sh
nix eval --raw .#darwinConfigurations.example.system.drvPath
nix eval --raw .#homeConfigurations.example.activationPackage.drvPath
```

Keep real profiles in a deployment flake that pins this repository. Select managed accounts with `myusers`; grant any additional Nix trust separately. Run Home Manager from the deployment checkout, not from these examples.

### Optional deployment receipts

The shared `modules/flake/activate-home.nix` wrapper publishes no [deployment receipts](modules/home/pi/goto-pr/README.md#continuing-after-production-deployment) by default. To opt in, set `homeActivation.receipt` in the deployment flake with its `repository`, `branch`, `host`, `user` and full first-parent `baseline` revision. Only a successful plain `nix run` on the designated Mac and account, from the matching clean checkout, qualifies. Receipt eligibility does not restrict activation itself.

### Update sources
Run `nix flake update <input>` for the selected dependency and review the lock diff before evaluation.
