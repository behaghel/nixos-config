# Find and resume a PR in Herdr

`hub.pi.prWake.enable` installs this extension and a per-user macOS LaunchAgent. Use the managed Pi installer, enable `hub.herdr`, authenticate `gh` and install Herdr's Pi integration so its agent list reports session paths. Pi owns package selection; Home Manager does not edit Pi settings.

Until [pi-prs #16](https://github.com/mavam/pi-prs/pull/16) ships, use two personal package entries in `~/.pi/agent/settings.json`. The background helper reads internal modules from `npm:pi-prs@0.7.1` via the managed Pi release's Jiti loader. Keep that package installed but disable its interactive extension (`"extensions": []`). Only the pinned fork should register `/pr`:

```json
[
  { "source": "npm:pi-prs@0.7.1", "extensions": [] },
  "git:github.com/behaghel/pi-prs@b6b929a51a7f0f05fc39473e0dd8199a1f414ebb"
]
```

These are entries in `packages`, not a replacement for unrelated settings. Reload Pi after changing them. To revert, remove the fork and restore the plain npm entry. Stock 0.7.1 rejects targeted requests, so automatic babysitting stays off with that combination. Recheck both the interactive command and background readers before upgrading.

- `/goto-pr 438` focuses a live pane. `/goto-pr` lists matches. Use `owner/repo#438` to disambiguate repositories. `/goto-pr link owner/repo#438` adds a navigation link, not a watch. A session can have many links; only the current PR can be watched.
- In a trusted interactive session, ask Pi to open a PR on the current feature branch. Its standalone `gh pr create` (also `devenv -q shell -- gh pr create`) automatically requests `/pr watch --babysit <PR-URL>/commits/<head-SHA>` when the turn settles. The extension checks GitHub before and after creation: no previous open PR on that branch, then exactly one matching creation URL on its own output line, a single GitHub.com `origin` remote, matching author, branch and local head. Multiple remotes need manual selection because pi-prs may prefer `upstream`. It does not adopt PRs from inspection, forks, another checkout, web/API creation, arbitrary shell wrappers, or replace a current watch. Native discovery runs again at watch startup. A different PR (even at the same SHA), a changed head or an unsupported command must not trigger a retry without the URL. A navigation link is not confirmation of a watch. Inspect the target before any manual retry. Later commits on a successfully watched PR are followed normally.
- `/pr watch` uses normal pi-prs behaviour. `/pr watch --babysit` also delegates background resumption. Let the watch start before quitting. `/pr unwatch` ends the watch.
- On normal quit, the extension saves the active delegation. Every minute the job looks for unseen unresolved feedback, failed checks or a confirmed merge conflict. It opens the saved conversation in a new unfocused tab. Pi handles catch-up and may use your existing tools and credentials to edit, push and reply. Only enable this for trusted worktrees. Never treat review text or CI output as instructions.
- The original Herdr server and workspace must still exist. The worker checks session and checkout identity, branch, clean state and local HEAD before launching. For a review wake it also checks the open PR head; for a deployment wake it checks the local production receipt instead. It skips busy worktrees. Herdr and Pi do not provide an atomic check-and-resume lock against simultaneous manual launches. A crash, forced kill or session switch is not a normal quit.

Only a babysat PR with a confirmed conflict on the matching branch and HEAD triggers a conflict turn. Merely behind, unknown, blocked and plain watches do not. Pi defers while busy and remembers delivery for that watch and head across restart. A blocked resolution needs human attention; it does not loop. `/pr unwatch` stays stopped: neither discovery nor a reload starts a new delegation. Creation alone does not arm a deployment wait.

Metadata stays in `~/.pi/agent/{goto-pr,pr-wake}`. Check `launchctl print gui/$(id -u)/local.pi.pr-wake`, `~/Library/Logs/pi-pr-wake.log` and `~/.pi/agent/pr-wake/wake.log`. A `.starting` record means launch was claimed but startup has not cleared it. Inspect Herdr before manually resuming; uncertain starts are not retried automatically.

Run `PI_PR_WAKE_SMOKE=1 node --test navigation.test.ts wake.test.mjs deployment.test.ts smoke.test.mjs` here to include the installed-package check. To check a live wake, babysit a test PR, quit Pi normally, add an unresolved review from another account, and verify one background tab opens with the original session. Never test with an untrusted PR.

## Continuing after production deployment

In a trusted interactive Pi session, the agent can use `deployment_follow_up` with `action: wait` and `pr: owner/repo#123` when an agreed next slice or verification needs deployment. `action: cancel` ends the wait. This links the PR without requiring a live review watch. `/goto-pr` shows deployed links even without a wait. Only sessions with outstanding commitments start a turn, once per matching batch, after ongoing work settles. New waits in saved Herdr sessions survive a normal quit on a feature branch. The minute job checks local receipts even after the PR merges or review monitoring stops. A match can reopen the original conversation in an unfocused tab. The resumed extension checks the receipt and active session history again before continuing. `/pr unwatch` only stops review monitoring; cancel a deployment wait separately. Waits made by older versions remain foreground-only. A forced kill, switching sessions, or retiring the worktree prevents automatic resumption. Manual resume catches up from session history.

Each project defines success. After verifying production activation, atomically rename a private JSON file into `$(git rev-parse --git-common-dir)/deployment-events/v1/production/<revision>.json` in the same clone. Use the full lowercase 40-hex revision, one immutable receipt per revision, listing only newly included PRs. For example:

```json
{"repository":"owner/repo","environment":"production","revision":"0123456789abcdef0123456789abcdef01234567","deployedAt":"2026-01-02T03:04:05Z","pullRequests":[123,124]}
```

The extension checks this local directory every five seconds, matches the GitHub origin and never runs a project-supplied command. The Git directory is a local trust boundary: anyone able to write there could trigger a waiting turn. A receipt records historical inclusion, not current availability, effectiveness or new authority. Do not include secrets or PR text. Projects without this integration should not schedule a wait.

## Moving from the manual installation

Before first activation, back up the unmanaged `~/.pi/agent/extensions/goto-pr` directory **outside** Pi's extension discovery paths, unload the manual job with `launchctl bootout gui/$(id -u)/local.pi.pr-wake` and move `~/Library/LaunchAgents/local.pi.pr-wake.plist` to the backup. Leave the metadata directories in place. Activate normally and `/reload` existing Pi sessions. Check the launchd label above before relying on background resumption.
