# workon

## Choose a terminal backend

`workon` defaults to tmux. With `hub.herdr.enable = true;` in Home Manager,
try Herdr for one launch with `WORKON_BACKEND=herdr workon <directory>`.
Set `hub.herdr.workon.enable = true;` to make it the default, and use
`WORKON_BACKEND=tmux workon <directory>` for an occasional tmux launch.

Both backends use the same assistant selection (`-a`, `ASSIST_CMD`, project
configuration, then Pi) and start it on the left with a shell on the right.
In Herdr the session name identifies a workspace and each `workon` call adds
one tab. It switches tabs if you're already inside Herdr, attaches from an
interactive terminal otherwise, and leaves the server running without attaching
when called noninteractively. It doesn't create or retire Git worktrees; use
`as` for that.

For Pi status reporting and conversation restore, optionally run
`herdr integration install pi`. This writes a Pi extension into your active
agent directory; it is not installed automatically by Home Manager.

For a second session to investigate part of an assignment while the first
keeps working, see [local collaboration with remote-pi](../modules/home/pi/peer/README.md#local-collaboration-with-remote-pi).
In this repository, trusted `as <slug> start` and `as <slug> resume` launches
join the named `nixos-config` group by default. From another trusted project
with compatible `agent-session`, use `as <slug> start --peer-group nixos-config`
to join it explicitly. Peer messages can start model turns with normal tools.
Use `as <slug> resume --no-peer` to stay private for one launch. Plain `pi` and
`as <slug> launch` are unchanged. See [personal contribution setup](../modules/home/pi/peer/README.md#optional-personal-contribution-integration)
for the optional connector.

PR babysitting is independent of group membership. This repository requests
automatic babysitting for verified PRs targeting this repository only. Check
`/remote-pi peers` for participants, `/pr auto` for the effective policy and
`/pr list` for actual enrollment. See [Pi package setup](../modules/home/pi/goto-pr/README.md).

Before removing the old Home Manager launcher, check older project pins.
If `agent-session` still delegates to `pi-peers`, upgrade the project pin or
use `AGENT_SESSION_PI_PEERS=0` to launch without peers. Herdr still presents
the sessions.

### BÉPO navigation in Herdr

With `hub.herdr.bepo.enable = true;`, `Ctrl-b` stays the prefix. Use
`Meta+c/t/s/r` to focus left/down/up/right, `Meta+Shift+c/r` for the
previous/next tab, and `Meta+Shift+t/s` for the next/previous workspace.
The same pane direction keys work after the prefix and in
Navigate mode; `Ctrl-b`, then `Ctrl+c/t/s/r`, resizes the pane directly.
Herdr 0.9.5 doesn't expose the internal Copy or Resize mode motion keys as
configuration; use arrows in those modes.

On macOS, Ghostty forwards Option and Command for these Meta shortcuts.
Home Manager owns `~/.config/herdr/config.toml` when settings are configured;
make lasting changes via `hub.herdr.settings` rather than Herdr's settings UI.

## Prompt tags

`workon` projects can opt into prompt context with a project-local `.workonrc`.
The prompt renders tags as `:tag1:tag2:` on the first line.

## `.workonrc` keys

```sh
ASSIST_CMD=claude
WORKON_TAG_RULES="env:CACHET_ENV cloud:gcloud mele"
```

`WORKON_TAG_RULES` is data-only. Logic lives in this repository's workon shell
framework, not in project scripts.

## Tag rules

| Rule | Tag emitted | Notes |
| --- | --- | --- |
| `env:VAR` | value of `$VAR`, e.g. `:dev:` | Empty env vars emit no tag. |
| `cloud:gcloud` | active GCP project as `:gcp/<project>:` | Reads the active gcloud config only for opted-in projects. |
| `mele` | `:mele:` | Detected by scanning project config for MeLE/devenv markers. |

Runtime tags:

| Context | Tag emitted |
| --- | --- |
| Python virtualenv/Conda active inside a `.workonrc` project | `:py/<env-name>:` |

Tags are de-duplicated in order. `:` inside tag values is replaced with `-`;
`/` is preserved, so cloud tags can look like `:gcp/cachet-staging:`.

Project capability checks, such as `mele`, are cached per project root to keep
prompt rendering fast. Dynamic runtime checks, such as env vars, active gcloud
project, and Python environment, are refreshed before each prompt.

## Nix/devenv shell marker

The command character becomes `❄` only when the current shell is inside an
active Nix/devenv shell, not merely because the directory contains `devenv.nix`.
Otherwise the default prompt character is `❯`.

The old separate Starship slots for `nix_shell`, `python`, and `gcloud` are
disabled to keep environment context in one place.
