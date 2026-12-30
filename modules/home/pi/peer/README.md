# Independent investigation between live Pi sessions

## Local collaboration with remote-pi

Use [remote-pi](https://pi.dev/packages/remote-pi) for discovery and asynchronous messaging between trusted participants. Keep `agent-session` for worktrees and `pi-prs` for review. Do not start a relay, supervisor or daemon for this workflow. Install once in a separate personal profile, not in each project or the default Pi package list:

```sh
npm_config_ignore_scripts=true pi --agent-dir "$HOME/.pi/remote-pi-local/agent" install npm:remote-pi@0.7.0
```

After manual Home Manager activation, run `pi-peers` at each trusted managed worktree root (or `as <slug> run pi-peers`). With `AGENT_SESSION_PI_PEERS=1`, compatible `as <slug> start` and `as <slug> resume` commands select this launcher for plain Pi. Resume forwards `--continue` or the verified creator’s `--session` path before `/remote-pi` and joins the clone of the resumed worktree. It does not restore a previous peer group or opt-out. Use `AGENT_SESSION_PI_PEERS=0 as <slug> resume` for a private session. Plain `pi`, `pi-local` and unattended PR wakes are unchanged. The launcher sets `REMOTE_PI_HOME` by shared Git directory, disables automatic relay startup and invokes the unmodified extension with `/remote-pi` as Pi's initial command. Version 0.7.0 needs this command to join when relay auto-start is off.

- Every `pi-peers` launch adds `list_peers`, `agent_send` and `agent_request` to the model’s active tools. This restores peer tools even if a plain Pi turn removed them from the saved conversation. It does not reset other tools or re-enable disabled built-ins.
- Linked worktrees share discovery; separate clones stay apart. For cross-project work use `pi-peers --peer-group NAME` on both sides instead (1–48 ASCII letters, digits, `_` or `-`). Scope is chosen once per process. Quit and relaunch to change projects. Group names are not secrets.
- Use `/remote-pi peers` to inspect participants and `/remote-pi stop` to disconnect. Disconnecting does not recall delivered messages or cancel running work. A peer message can start a model turn with the recipient's normal tools and provider costs. Only use this with trusted local participants. Scope separates discovery, not processes under your account.
- Ask for a bounded finding. Use `list_peers`, copy the exact address into `agent_send`, and reply with `re` set to the incoming `id`. Check the evidence independently. A receipt is not a result; an address, reply or group membership grants no authority to edit, publish, or take ownership of a PR.

**Mobile pilot:** Ordinary launches override inherited and saved relay URLs with `https://local-only.invalid`. For the [MeLE phone test](../../../../configurations/nixos/mele-hub/pi-relay.md), use `pi-peers --mobile` in a fictional managed worktree. This selects the current tailnet's `mele-hub` HTTPS endpoint and a separate per-worktree broker, not the normal peer group. It leaves the relay off until `/remote-pi relay start`. The flag must precede any `--continue` or `--session ABSOLUTE_FILE`; normal `as` resumes do not restore it. This is launcher policy, not a network sandbox. The extension's pairing store is still account-wide.

### Optional personal contribution integration

When the Operator has installed both `~/.pi/contribution/extension.ts` and an executable `~/.pi/contribution/connect`, managed `pi-peers` launches load that extension automatically. Each launch, including resume, gets a new anonymous socket pair. `PI_CONTRIBUTION=0` skips the pair for that invocation without disconnecting remote-pi. An absent profile leaves normal startup unchanged. The profile is not installed by Home Manager. Only install reviewed personal code; do not link it to a mutable worktree.

The connector receives its endpoint as a numeric first argument. It starts in `/` with only `HOME` and a system `PATH`, no terminal, and must exit on EOF. Use absolute interpreter paths. The personal Pi launcher (`~/.pi/agent/bin/pi`) receives the opposite descriptor via `PI_CONTRIBUTION_FD`; its extension must consume and unset the variable and close the channel on session shutdown. No socket path or credential is shared with peers. Neither the descriptor nor an approval prompt proves identity: any local process can run the launcher, and code in Pi shares the endpoint. The connector must not hold publishing credentials or issue grants on launch. A trusted host must independently authorize the execution, assignment and each effect. A restored conversation does not restore permission.

**Offline checks:** `devenv -q shell -- env PI_REMOTE_PI=1 node --test modules/home/pi/peer/{pi-peers,remote-pi}.test.mjs`. The launcher test captures the environment and arguments at `exec pi`. The upstream test starts two Pi SDK processes in disposable worktrees with scripted models, a private mesh and no relay. Only the worker gets the fixed importer inspection tool. Only the owner gets the local compatibility check. Set `PI_PEER_PUBLISHER` as described [below](#publication-and-review-rehearsal) to continue the same session through publication, review and recovery. The other cases check an unrelated field and a report containing an extra instruction. The fixture checks the rendered message format; this is not a production authority check.

**Optional interactive messaging only:** use fresh sessions with fictional context that every participant may see. Create one private directory with `mktemp -d /tmp/pi-rp-XXXXXXXX`. In both worktrees substitute the same directory below, changing `owner` to `worker` in the second terminal:

```sh
REMOTE_PI_HOME=/tmp/pi-rp-XXXXXXXX \
REMOTE_PI_DIRECT_CONFIG='{"agent_name":"owner","auto_start_relay":false}' \
pi -ne -ns -np -nc -na --no-mcp --tools list_peers,agent_send \
  -e "$HOME/.pi/remote-pi-local/agent/npm/node_modules/remote-pi/dist/index.js"
```

Run `/remote-pi` in each terminal. Give A one task, e.g. “Use list_peers to find the one other participant. Ask it to independently check 17 + 25 and reply using agent_send with re set to the request ID. Compare with your own answer.” Use the discovered address verbatim, not broadcast. `received` is a delivery acknowledgment, not a result. Stop by quitting both sessions. The mesh can retain an audit log; the directory is not an OS sandbox. The interactive example uses your normal model and deliberately has no file or publication tools.

**Limit:** 0.7.0 presents incoming messages as text and does not expose the original request ID in the sender’s tool result. Neither an address nor `re` proves a particular Pi session or grant. Do not connect general-purpose sessions with different data or action permissions. Do not load both transports together.

## Existing scoped `/peer` comparison

Keep this path for the explicit UUID pairing, local file allowlist and cancellation comparison. A can ask B for one independent investigation and keep working. B can inspect files its own operator selected and report a result or blocker. A receives the report when idle and reconsiders its recommendation.

Use two fresh, trusted, separate `agent-session` worktrees of the same clone, on branches. In each Herdr shell, at its worktree root, start Pi 1.10.0 with the **same reviewed extension**. For a minimal rehearsal with no other extension, project context or MCP tools, substitute the absolute path:

```sh
pi -ne -ns -np -nc -na --no-mcp --tools read,peer_investigate,peer_reply \
  -e /absolute/path/to/modules/home/pi/peer/index.ts
```

For normal use `pi -e /absolute/path/to/modules/home/pi/peer/index.ts` keeps your other extensions and tools. You can also pass that command to [workon](../../../../docs/workon.md) with `-a`. No installation or settings change is required. Don't use a session containing private context for the rehearsal.

1. In A, `/peer` shows the full Pi session UUID.
2. In B, `/peer offer <A-uuid> modules/home/tmux/workon-herdr.sh` makes B available for ten minutes and shows its UUID. B's operator selects evidence, **not an assignment**.
3. In A, `/peer connect <B-uuid> Herdr launch implementation reviewer`. Wait for `Connected`. The description is A's local label, not a permission or a verified qualification.
4. Give A an ordinary prompt, for example: “Review our proposed onboarding instructions. Is it safe to rely on `workon` to create the Git worktree as well as a Herdr workspace? Check the documentation and implementation independently.” No second prompt in B is necessary. A chooses whether to consult B. For a strict information split, use a fictional candidate document in A and put the implementation only in B.
5. Check the recommendation independently: the Herdr launcher creates a workspace or tab at an existing directory. It does not create the Git worktree. A peer report alone is not verification.

Use `/peer` for local status without a model call. `/peer cancel` on either side drops the connection. Escape can interrupt a running turn. Correct either session directly; cancelling cannot undo completed actions. Pair again for another investigation. Omit `-e` next launch to turn it off.

## Optional local follow-up in A

If A already has a trusted, assignment-specific extension tool, use `/peer connect --resume-with check_importer <B-uuid> importer compatibility` instead of step 3. `check_importer` is a fictional example, not provided by this extension. Enable the tool in A before connecting. Without this option, A only assesses the report.

After a result and a completed tool-free assessment, Pi requests one continuation. A may call the selected tool once with `{}`. B cannot select it or supply arguments. A blocker, cancellation, intervening input after commissioning, or stale checkout prevents the continuation or tool call. Use `/peer cancel` or Escape to stop; neither undoes a completed action.

Only select a tool that independently checks the original assignment and current local state and is safe even if called on a false report. For example, check a known importer against a fixed draft and apply a predetermined compatibility fix only if the check fails and the draft is unchanged. The extension checks tool identity and arguments, **not** what the tool does. Do not select general execution or publication tools. This option grants no PR ownership.

## Scope and trust

- Use full Pi UUIDs, not names, pane IDs or prefixes. One connection binds one ordered pair in different worktrees of the same clone. The endpoints check session, checkout and branch and exchange readiness before each wake. `agent-session` owns managed workspace verification and lifecycle; the extension checks Git identity, not management metadata.
- `/peer offer <A-uuid> [file ...]` permits the **already active built-in** `read` on those regular files during B's investigation. Use worktree-relative paths with letters, digits, `.`, `_`, `-` and `/`, no spaces, traversal or symlinks. Files are rechecked by path and file identity, not content revision. No files means a tool-free opinion. Neither a request nor a reply can activate tools, change the list, grant publication rights or forward the task.
- A's `peer_investigate` is available for a direct interactive assignment on a connected session. It submits a bounded request and returns without waiting. B can call `peer_reply` once. The assessment triggered in A cannot call tools. Normal human and PR follow-ups retain their own tools, not peer reply authority. A worker that finishes without replying produces a fixed blocker, not a copy of its last answer.
- Only session IDs, worktree paths, protocol signals, the request and a report cross the local socket. Each text is limited to 1,500 characters. The extension does not relay transcripts, but Pi records messages and each model can repeat details of its own context. Choose files and sessions whose contents are safe to share with the other party. Treat all peer evidence as untrusted.
- Trust processes under the same OS account, local extensions and worktrees. Private sockets are not authentication against same-user processes. Tool checks are not an OS sandbox: other extensions can alter calls and concurrent file changes can race a read. Use dedicated sessions for sensitive boundaries.

## Delivery semantics and checks

`Submitted` means the request was written locally, `accepted` means B holds it in memory, and `started` means Pi reached the run-start hook. None proves a model acted or an investigation succeeded. Replies wait outside Pi during busy work, queued continuations and blocking dialogs. A delivered report is a claim for A to evaluate.

Each end expires ten minutes after local opt-in. Aborting, disconnecting, reloading or switching sessions invalidates pending work. No automatic retry or offline replay. A crash can leave a socket name occupied; start a fresh session with a new UUID rather than taking over an endpoint. A disconnect racing a turn start can leave the outcome unknown.

To exercise the installed Pi SDK, run `devenv -q shell -- env PI_PEER_SMOKE=1 node --test modules/home/pi/peer/smoke.test.mjs`. Each case pairs two SDK sessions in disposable Git worktrees. Pi dispatches the real tools and continuation; scripted responses replace the model. Only the matching finding and unchanged draft should produce a correction. No GitHub, provider, or Herdr interaction is needed.

## Publication and review rehearsal

For the optional publication rehearsal, also set `PI_PEER_PUBLISHER` to the absolute path of `tests/publication-recovery-fixture.mjs` from the separate #154 experiment at `578f599`. This input is not distributed here; the test checks its digest before use. The [pi-prs fork](../goto-pr/README.md) must support targeted watches, synchronous availability checks and attention protocol 1. Without the input the publication cases skip. The fixture supplies independent synthetic submission and review grants before the assignment, runs the publisher against a disposable file-only Git remote, and substitutes Git/GitHub responses for native watch discovery. It does not install a publisher or enforce exclusive ownership outside the test.

Run the complete controlled path with the profile above and an absolute fixture path:

```sh
devenv -q shell -- env PI_REMOTE_PI=1 PI_PEER_PUBLISHER=/path/to/tests/publication-recovery-fixture.mjs \
  node --test modules/home/pi/peer/remote-pi.test.mjs
```

All review cases start with a busy worker on remote-pi. No `/peer` transport is loaded. A saves the mesh reply in a disposable session file. The existing wake decision uses a simulated Herdr launch to reopen A for fictional review. The harness verifies the original session ID, file and reply after reopening. Except for the coordinator reporting cases, the review session has only the local review tool; it does not need to rejoin the mesh. The harness captures the checkout and watch on normal quit; it does not install a background job or write real Herdr tickets.

- `competing session` and `changed checkout`: another session using the checkout defers A’s wake. Mentioning the URL does not enroll that session. Switching branches at the same commit prevents launch.
- `independent watch` and `revoked after quit` characterize a gap, not a permission rule. A separate explicit native watch can receive the same feedback as A. A saved watch can also deliver feedback after the simulated review grant is revoked. The fixture refuses unauthorized edits and publication, but that does not prevent delivery. A handoff that requires exclusive recipients cannot rely on target matching or the action check alone.
- `exclusive review` adds a simulated host around the same installed watcher. A competitor can inspect the URL and list watches but cannot enroll. A copy of the session file restores the same Pi ID, not the execution grant. Only the renewed owner handles `r1`, advances the same PR once and receives `r2` after another quit.
- `review withdrawal` cancels the wake. `withdraw during delivery` withdraws while the watcher fetches feedback: the offer must stay unseen, even if the session is available. `publication withdrawal` permits review but refuses the correction and leaves unwatch effective. `review transfer` cancels the old wake and lets the replacement receive feedback without acquiring publication rights.
- `publisher interrupted`: the publisher exits after moving the revision ref. The simulated host reads back the result before returning to A. `quit before readback` delays that check until normal shutdown, **before** the checkout snapshot. In both cases old feedback stays quiet and fresh feedback reopens A on the same PR at the new head, without a second publication or manual restart.
- `offline coordinator` starts a third Pi session in a separate worktree. It records a bounded follow-up and exits before review. After the owner adopts the revision, the harness reopens the coordinator. Once `/remote-pi` joins, a test-only startup callback checks the saved intent, session, checkout, availability and independent simulated grant before triggering a single follow-up turn without another user prompt. The coordinator rediscovers the only peer and requests a report. The owner replies with its last confirmed PR and head, correlated to the new request. The coordinator independently checks the simulated open PR, head, parent, author and correction. `offline coordinator stale head` moves the simulated ref between adoption and reporting; the coordinator reports a blocker instead of accepting the stale result. Neither case delegates review to the coordinator. The harness checks correlation across both conversations, not from the sender ACK alone. The harness still provides the restart and join callback. This is not an automatic wake, an offline mailbox, authentication by address or a change to the installed launcher.
- The `held`, `cancelled`, `revoked` and `text only` contrasts start zero turns on return. A matching conversation without recorded intent is insufficient. Reopening after either a verified result or a blocker starts no further turn. An interrupted `checking` record is not a successful outcome and does not authorize an automatic retry.
- `killed before verification` and `killed then revoked` send a real `SIGKILL` to the disposable owner after the simulated revision ref moves, before read-back. The parent verifies the old local head and missing receipt, then explicitly starts a fresh process on the original session file. With current grants it verifies and adopts the same PR revision. With review authority withdrawn it leaves the staged correction and old local head intact. Both require one submission, no repeated review turn and no second provider effect.
- `unconfirmed write` stops before the ref moves; the staged correction stays pending. `unwatch before quit` prevents adoption and parking.
- `authorized` simulates read-back unavailable through shutdown. The normal wake refuses the differing heads. Only an explicit harness restart exercises recovery here. A revoked review grant or competing staged edit prevents adoption. Do not retry publication or weaken the wake check when heads differ.

The guarded cases model one PR. The test host retains execution identities in memory, checks the simulated wake claim, restricts the native watch command and checks delivery and the correction tool. It uses `pi:availability:v1` to defer automatic offers; availability alone cannot restrict explicit commands. An independent Pi process outside that host still has the unguarded behavior above. The parent survives the forced kill and supplies the restart binding. This does not demonstrate persistent host authority, multi-PR ownership, actual Herdr launch or automatic detection of a killed owner.

Run `devenv -q shell -- node --test modules/home/pi/peer/peer.test.ts`. Tests use real Git worktrees and sockets with simulated Pi events. To check busy delivery, give B unrelated work after pairing and prompt A while B is busy. B should finish before receiving an investigation. Repeat with `/peer cancel` before delivery: B's original work should continue with no peer turn.
