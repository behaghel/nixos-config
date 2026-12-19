# Find and resume a PR in Herdr

`hub.pi.prWake.enable` installs this extension and a per-user macOS LaunchAgent. Use the upstream managed Pi installer, enable `hub.herdr`, authenticate `gh` and install the personal package with `pi install npm:pi-prs@0.7.1`. Install Herdr's Pi integration so its agent list reports session paths. Pi owns package selection; Home Manager does not edit Pi settings. The helper uses internal pi-prs readers and the managed Pi release's Jiti loader. Recheck compatibility before changing either.

- `/goto-pr 438` focuses a live pane. `/goto-pr` lists matches. Use `owner/repo#438` to disambiguate repositories. `/goto-pr link owner/repo#438` adds a navigation link, not a watch. A session can have many links; only the current PR can be watched.
- `/pr watch` uses normal pi-prs behaviour. `/pr watch --babysit` also delegates background resumption. Let the watch start before quitting. `/pr unwatch` ends the watch.
- On normal quit, the extension saves the active delegation. Every minute the job looks for unseen unresolved feedback or failed checks. It opens the saved conversation in a new unfocused tab. Pi handles catch-up and may use your existing tools and credentials to edit, push and reply. Only enable this for trusted worktrees. Never treat review text or CI output as instructions.
- The original Herdr server and workspace must still exist. The worker checks session and checkout identity, branch, clean state and PR head before launching. It skips busy worktrees. Herdr and Pi do not provide an atomic check-and-resume lock against simultaneous manual launches. A crash, forced kill or session switch is not a normal quit.

Metadata stays in `~/.pi/agent/{goto-pr,pr-wake}`. Check `launchctl print gui/$(id -u)/local.pi.pr-wake`, `~/Library/Logs/pi-pr-wake.log` and `~/.pi/agent/pr-wake/wake.log`. A `.starting` record means launch was claimed but startup has not cleared it. Inspect Herdr before manually resuming; uncertain starts are not retried automatically.

Run `PI_PR_WAKE_SMOKE=1 node --test navigation.test.ts wake.test.mjs` here to include the installed-package check. To check a live wake, babysit a test PR, quit Pi normally, add an unresolved review from another account, and verify one background tab opens with the original session. Never test with an untrusted PR.

## Moving from the manual installation

Before first activation, back up the unmanaged `~/.pi/agent/extensions/goto-pr` directory **outside** Pi's extension discovery paths, unload the manual job with `launchctl bootout gui/$(id -u)/local.pi.pr-wake` and move `~/Library/LaunchAgents/local.pi.pr-wake.plist` to the backup. Leave the metadata directories in place. Activate normally and `/reload` existing Pi sessions. Check the launchd label above before relying on background resumption.
