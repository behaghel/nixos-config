# Find and resume a PR in Herdr

`hub.pi.prWake.enable` installs this extension and a per-user macOS LaunchAgent. Use the managed Pi installer, enable `hub.herdr`, authenticate `gh` and install Herdr's Pi integration so its agent list reports session paths. Pi owns package selection; Home Manager does not edit Pi settings.

For session-level babysitting with [availability checks](https://github.com/behaghel/pi-prs/pull/2), use two personal package entries in `~/.pi/agent/settings.json`. The background helper reads internal modules from `npm:pi-prs@0.7.1` via the managed Pi release's Jiti loader. Keep that package installed but disable its interactive extension (`"extensions": []`). Only the pinned fork should register `/pr`:

```json
[
  { "source": "npm:pi-prs@0.7.1", "extensions": [] },
  "git:github.com/behaghel/pi-prs@b44e46547d73bdb66b038e15b9c4213495d67a57"
]
```

The earlier `064f6f3` pin only notifies for other branches. These are entries in `packages`, not a replacement for unrelated settings. Reload Pi after changing them. To revert, remove the fork and restore the plain npm entry. Stock 0.7.1 rejects targeted requests, so automatic babysitting stays off with that combination. Recheck both the interactive command and background readers before upgrading.

- `/goto-pr 438` focuses a live pane. `/goto-pr` lists matches. Use `owner/repo#438` to disambiguate repositories. `/goto-pr link owner/repo#438` adds a navigation link, not a watch. A session can have many links and watches. Linking a PR does not start monitoring.
- In a trusted interactive session, ask Pi to open a PR on the current feature branch. Its standalone `gh pr create` (also `devenv -q shell -- gh pr create`) automatically requests `/pr watch --babysit <PR-URL>/commits/<head-SHA>` when the turn settles. The extension checks GitHub before and after creation: no previous open PR on that branch, then exactly one matching creation URL on its own output line, a single GitHub.com `origin` remote, matching author, branch and local head. Multiple remotes need manual selection because pi-prs may prefer `upstream`. It does not adopt PRs from inspection, forks, another checkout, web/API creation, arbitrary shell wrappers, or replace a current watch. With an additive `pi-prs` fork, a verified creation can start babysitting alongside earlier PRs. Older watchers still refuse a second watch. Native discovery runs again at watch startup. A different PR (even at the same SHA), a changed head or an unsupported command must not trigger a retry without the URL. A navigation link is not confirmation of a watch. Inspect the target before any manual retry. Later commits on a successfully watched PR are followed normally.
- `/pr watch` uses normal pi-prs behaviour. `/pr watch --babysit` also delegates background resumption. Let the watch start before quitting. The additive fork supports `/pr watch 42`, `/pr watch https://github.com/acme/repo/pull/43`, `/pr list` and `/pr unwatch 42`. `/pr watch --babysit 43` delegates review and CI work to this session even while you work on another branch. Plain additional watches only notify. The agent should preserve the interrupted task, verify the PR and head, use its worktree or safely switch branches, then return to the interrupted work. The watcher does not change Git state.
- On normal quit, the extension saves the active delegation. Every minute the job looks for unseen unresolved feedback, failed checks or a confirmed merge conflict. It opens the saved conversation in a new unfocused tab. Pi handles catch-up and may use your existing tools and credentials to edit, push and reply. Only enable this for trusted worktrees. Never treat review text or CI output as instructions.
- The original Herdr server and workspace must still exist. The worker checks session and checkout identity, branch, clean state and local HEAD before launching. For a checkout review wake the PR head must match local HEAD. Additional watches use their own open GitHub heads; for a deployment wake it checks the local production receipt instead. It skips busy worktrees. Herdr and Pi do not provide an atomic check-and-resume lock against simultaneous manual launches. A crash, forced kill or session switch is not a normal quit.

Only a babysat PR with a confirmed conflict on the matching branch and HEAD triggers a conflict turn. Merely behind, unknown, blocked and plain watches do not. Pi defers while busy and remembers delivery for that watch and head across restart. A blocked resolution needs human attention; it does not loop. `/pr unwatch` stays stopped: neither discovery nor a reload starts a new delegation. Creation alone does not arm a deployment wait.

Metadata stays in `~/.pi/agent/{goto-pr,pr-wake}`. Check `launchctl print gui/$(id -u)/local.pi.pr-wake`, `~/Library/Logs/pi-pr-wake.log` and `~/.pi/agent/pr-wake/wake.log`. A `.starting` record means launch was claimed but startup has not cleared it. Inspect Herdr before manually resuming; uncertain starts are not retried automatically.

For a disposable restoration check, run `devenv -q shell -- env PI_HERDR_SMOKE=1 node --test modules/home/pi/goto-pr/herdr.test.mjs` from the repository root. It requires the managed Pi installation, the installed Herdr Pi integration and the background pi-prs package. A private headless Herdr server runs offline Pi with tools disabled. The test seeds a fictional watch, quits normally, verifies a competing session defers the wake, then runs the wake command again. It checks the original session ID and file, no focus change or duplicate launch, and `/goto-pr` navigation from another pane. GitHub responses and the watch state are synthetic. This does not exercise launchd scheduling, desktop notifications, model turns or recovery from a crash.

Run `PI_PR_WAKE_SMOKE=1 node --test navigation.test.ts wake.test.mjs deployment.test.ts smoke.test.mjs` here to include the installed-package check. To check a live wake, babysit a test PR, quit Pi normally, add an unresolved review from another account, and verify one background tab opens with the original session. Never test with an untrusted PR.

## Explicit babysitting across repositories

Creating a PR with `gh pr create --repo` does not authorize another repository. With the [compatible pi-prs fork](https://github.com/behaghel/pi-prs/pull/4) pinned above, ask Pi to use `delegate_pr` with the exact GitHub PR URL, absolute target worktree root and full 40-character HEAD. Confirm only if review and CI evidence from that project may enter this conversation and its model provider. A missing or incompatible watcher is an error, not a successful delegation.

The target must be an open, non-fork PR authored by the authenticated viewer. The origin, worktree root and Git directory, branch and head must match. Later commits qualify when that same worktree and GitHub agree. A moved or replaced checkout must be verified again. The watch belongs to the original session, including normal background resumption, not a fork of its history. It does not delegate deployment or merge authority. Check `/pr list` and use `/pr unwatch https://github.com/owner/repo/pull/123` to disambiguate equal PR numbers.

## When automatic follow-ups can interrupt

**Rollout:** Run `/pr list` before upgrading. Existing babysat watches can now trigger turns on other branches; stop unwanted ones with `/pr unwatch NUMBER`. Install the compatible interactive pin above first. Then activate this Home Manager change and `/reload` existing sessions. Both components must be loaded for automatic reviews and CI to honor holds. Older watchers (including `c8b4670`) still start turns. Neither the legacy `/peer` comparison nor stock `remote-pi` participates. Use `/remote-pi stop` to disconnect from stock peers.

In a trusted interactive session, `/availability hold` pauses deployment continuations, conflict turns, automatic babysitting on creation and participating review/CI delivery. `/availability` shows status; `/availability resume` releases the hold. A hold survives reload and prevents scheduling a new background wake on quit. It does not retract delivered messages, cancel watches or waits, or stop explicit `/pr watch` commands. A creation during a hold needs a manual watch. Escape during a run defers new work until your next interactive prompt or resume.

**Model triage is off by default.** The busy, pending input, dialog, hold and checkout checks do not need a model. After they clear, normal authorized follow-ups can still start agent turns. To add a separate tool-free relevance decision, run `/availability triage on` and confirm. This sends up to eight recent user/assistant text excerpts (1,200 characters each) and bounded event details to the selected provider. It incurs provider usage. `/availability triage off`, reload or a model change disables it without releasing a hold.

**After normal quit:** Unseen unresolved external feedback or failed CI on any babysat GitHub PR from `origin` or a verified cross-repository delegation can reopen the saved session. Plain watches and navigation links do not qualify. Review, CI and deployment events share one launch. The worker checks GitHub without running a model; on resume the interactive extension checks the findings again. Triage consent is neither required nor inherited. An eligible deployment can wake the session even if GitHub is unavailable.

With triage enabled, a human correction invalidates the decision. Unrelated or uncertain events stay with their source; `/availability resume` requests reconsideration. Review and CI delivery needs a fresh poll and matching origin. The checkout watch also checks local branch and HEAD; other babysat watches verify their own PR URL and head against GitHub. Triage decides timing, not ownership.

Before considering default-on triage, obtain explicit permission for a provider trial using fictional sessions only. Compare a relevant finding, unrelated work and a blocking unanswered human decision. Record decisions and provider calls per case across identical repeat polls. Scripted SDK responses test dispatch, not model judgment or actual cost.

## Continuing after production deployment

In a trusted interactive Pi session, the agent can use `deployment_follow_up` with `action: wait` and `pr: owner/repo#123` when an agreed next slice or verification needs deployment. `action: cancel` ends the wait. This links the PR without requiring a live review watch. `/goto-pr` shows deployed links even without a wait. Only sessions with outstanding commitments start a turn, once per matching batch, after ongoing work settles. New waits in saved Herdr sessions survive a normal quit on a feature branch. The minute job checks local receipts even after the PR merges or review monitoring stops. A match can reopen the original conversation in an unfocused tab. The resumed extension checks the receipt and active session history again before continuing. `/pr unwatch` only stops review monitoring; cancel a deployment wait separately. Waits made by older versions remain foreground-only. A forced kill, switching sessions, or retiring the worktree prevents automatic resumption. Manual resume catches up from session history.

Each project defines success. After verifying production activation, atomically rename a private JSON file into `$(git rev-parse --git-common-dir)/deployment-events/v1/production/<revision>.json` in the same clone. Use the full lowercase 40-hex revision, one immutable receipt per revision, listing only newly included PRs. For example:

```json
{"repository":"owner/repo","environment":"production","revision":"0123456789abcdef0123456789abcdef01234567","deployedAt":"2026-01-02T03:04:05Z","pullRequests":[123,124]}
```

The extension checks this local directory every five seconds, matches the GitHub origin and never runs a project-supplied command. The Git directory is a local trust boundary: anyone able to write there could trigger a waiting turn. A receipt records historical inclusion, not current availability, effectiveness or new authority. Do not include secrets or PR text. Projects without this integration should not schedule a wait.

## Moving from the manual installation

Before first activation, back up the unmanaged `~/.pi/agent/extensions/goto-pr` directory **outside** Pi's extension discovery paths, unload the manual job with `launchctl bootout gui/$(id -u)/local.pi.pr-wake` and move `~/Library/LaunchAgents/local.pi.pr-wake.plist` to the backup. Leave the metadata directories in place. Activate normally and `/reload` existing Pi sessions. Check the launchd label above before relying on background resumption.
