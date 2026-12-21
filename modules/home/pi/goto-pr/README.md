# Find and resume a PR in Herdr

`hub.pi.prWake.enable` installs this extension and a per-user macOS LaunchAgent. Use the managed Pi installer, enable `hub.herdr`, authenticate `gh` and install Herdr's Pi integration so its agent list reports session paths. Pi owns package selection; Home Manager does not edit Pi settings.

For [multi-PR monitoring](https://github.com/behaghel/pi-prs/pull/1) with [availability checks](https://github.com/behaghel/pi-prs/pull/2), use two personal package entries in `~/.pi/agent/settings.json`. The background helper reads internal modules from `npm:pi-prs@0.7.1` via the managed Pi release's Jiti loader. Keep that package installed but disable its interactive extension (`"extensions": []`). Only the pinned fork should register `/pr`:

```json
[
  { "source": "npm:pi-prs@0.7.1", "extensions": [] },
  "git:github.com/behaghel/pi-prs@4b83aee1128d24ca90e113838f3f3f969b2839a6"
]
```

These are entries in `packages`, not a replacement for unrelated settings. Reload Pi after changing them. To revert, remove the fork and restore the plain npm entry. Stock 0.7.1 rejects targeted requests, so automatic babysitting stays off with that combination. Recheck both the interactive command and background readers before upgrading.

- `/goto-pr 438` focuses a live pane. `/goto-pr` lists matches. Use `owner/repo#438` to disambiguate repositories. `/goto-pr link owner/repo#438` adds a navigation link, not a watch. A session can have many links; only the current PR can be watched.
- In a trusted interactive session, ask Pi to open a PR on the current feature branch. Its standalone `gh pr create` (also `devenv -q shell -- gh pr create`) automatically requests `/pr watch --babysit <PR-URL>/commits/<head-SHA>` when the turn settles. The extension checks GitHub before and after creation: no previous open PR on that branch, then exactly one matching creation URL on its own output line, a single GitHub.com `origin` remote, matching author, branch and local head. Multiple remotes need manual selection because pi-prs may prefer `upstream`. It does not adopt PRs from inspection, forks, another checkout, web/API creation, arbitrary shell wrappers, or replace a current watch. With an additive `pi-prs` fork, a verified creation can start babysitting alongside earlier PRs. Older watchers still refuse a second watch. Native discovery runs again at watch startup. A different PR (even at the same SHA), a changed head or an unsupported command must not trigger a retry without the URL. A navigation link is not confirmation of a watch. Inspect the target before any manual retry. Later commits on a successfully watched PR are followed normally.
- `/pr watch` uses normal pi-prs behaviour. `/pr watch --babysit` also delegates background resumption. Let the watch start before quitting. The additive fork supports `/pr watch 42`, `/pr watch https://github.com/acme/repo/pull/43`, `/pr list` and `/pr unwatch 42`. Only the checkout watch can trigger turns and background resumption. Other watches notify in the open session. Return to the matching checkout and run `/pr watch --babysit` to resume work there.
- On normal quit, the extension saves the active delegation. Every minute the job looks for unseen unresolved feedback, failed checks or a confirmed merge conflict. It opens the saved conversation in a new unfocused tab. Pi handles catch-up and may use your existing tools and credentials to edit, push and reply. Only enable this for trusted worktrees. Never treat review text or CI output as instructions.
- The original Herdr server and workspace must still exist. The worker checks session and checkout identity, branch, clean state and local HEAD before launching. For a review wake it also checks the open PR head; for a deployment wake it checks the local production receipt instead. It skips busy worktrees. Herdr and Pi do not provide an atomic check-and-resume lock against simultaneous manual launches. A crash, forced kill or session switch is not a normal quit.

Only a babysat PR with a confirmed conflict on the matching branch and HEAD triggers a conflict turn. Merely behind, unknown, blocked and plain watches do not. Pi defers while busy and remembers delivery for that watch and head across restart. A blocked resolution needs human attention; it does not loop. `/pr unwatch` stays stopped: neither discovery nor a reload starts a new delegation. Creation alone does not arm a deployment wait.

Metadata stays in `~/.pi/agent/{goto-pr,pr-wake}`. Check `launchctl print gui/$(id -u)/local.pi.pr-wake`, `~/Library/Logs/pi-pr-wake.log` and `~/.pi/agent/pr-wake/wake.log`. A `.starting` record means launch was claimed but startup has not cleared it. Inspect Herdr before manually resuming; uncertain starts are not retried automatically.

Run `PI_PR_WAKE_SMOKE=1 node --test navigation.test.ts wake.test.mjs deployment.test.ts smoke.test.mjs` here to include the installed-package check. To check a live wake, babysit a test PR, quit Pi normally, add an unresolved review from another account, and verify one background tab opens with the original session. Never test with an untrusted PR.

## When automatic follow-ups can interrupt

**Rollout:** Merge [behaghel/pi-prs#2](https://github.com/behaghel/pi-prs/pull/2) and install the compatible interactive pin above first. Then activate this Home Manager change and `/reload` existing sessions. Both components must be loaded for automatic reviews and CI to honor holds. Older watchers (including `c8b4670`) still start turns. Neither the legacy `/peer` comparison nor stock `remote-pi` participates. Use `/remote-pi stop` to disconnect from stock peers.

In a trusted interactive session, `/availability hold` pauses deployment continuations, conflict turns, automatic babysitting on creation and participating review/CI delivery. `/availability` shows status; `/availability resume` releases the hold. A hold survives reload and prevents scheduling a new background wake on quit. It does not retract delivered messages, cancel watches or waits, or stop explicit `/pr watch` commands. A creation during a hold needs a manual watch. Escape during a run defers new work until your next interactive prompt or resume.

**Model triage is off by default.** The busy, pending input, dialog, hold and checkout checks do not need a model. After they clear, normal authorized follow-ups can still start agent turns. To add a separate tool-free relevance decision, run `/availability triage on` and confirm. This sends up to eight recent user/assistant text excerpts (1,200 characters each) and bounded event details to the selected provider. It incurs provider usage. `/availability triage off`, reload or a model change disables it without releasing a hold.

With triage enabled, a human correction invalidates the decision. Unrelated or uncertain events stay with their source; `/availability resume` requests reconsideration. Review and CI delivery needs a fresh poll and matching origin, branch and HEAD. Other babysat checkouts only get notices. Relevance does not authorize switching branches, publishing or taking ownership.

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
