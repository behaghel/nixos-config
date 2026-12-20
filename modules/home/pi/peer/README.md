# One live question between two Pi sessions

Use this for a second opinion on a **self-contained question**, not for remote shell access or general subagent work. Both people-facing sessions stay interactive. The worker can send one short result or blocker. The sender then assesses it in a separate turn. Neither peer turn can use other Pi tools, including tools for further delegation.

## Try it without installing anything

Use two fresh, trusted, separate `agent-session` worktrees of the same clone, on branches. From the checkout containing this extension, set `ext` to the absolute path of `modules/home/pi/peer/index.ts`. In two Herdr shells, start `pi -e "$ext"` at each worktree root. Alternatively, from inside Herdr, launch both via [workon](../../../../docs/workon.md) using the same reviewed extension path (use shell-safe paths):

```sh
ext="$PWD/modules/home/pi/peer/index.ts"
a=$(agent-session example-a cd) && WORKON_BACKEND=herdr workon -a "pi -e '$ext'" "$a"
b=$(agent-session example-b cd) && WORKON_BACKEND=herdr workon -a "pi -e '$ext'" "$b"
```

Substitute existing managed worktree slugs. Check the returned directories first. For a minimal rehearsal, add `-ne -nbt --no-mcp -nc -ns -np -na` to both Pi commands to skip other extensions, built-in tools, project resources and context files. Use Pi 1.10.0 and local Unix sockets. No intercom broker, package installation or change to Pi settings is needed.

1. In A, `/peer` shows its full Pi session UUID. In B, `/peer offer <A-uuid>` opts in to **one** question from A and shows B's UUID.
2. In A, `/peer ask <B-uuid> What is 17 + 25?` sends the question. Use the complete IDs, not names, pane IDs or prefixes. Only setup requires exchanging IDs; no one relays the question or reply between panes.
3. B should show the question after its current run settles. A should show the reply and assess it. Check the answer independently (`42`). Repeat with a fresh offer and a question that lacks necessary details to exercise a `blocker`.
4. `/peer` shows local state without asking a model. `/peer cancel` in either session ends the exchange. Escape can interrupt a running turn. Ordinary corrections go directly to the owning session. Stopping cannot undo completed work. Omit `-e` next launch to turn the extension off.

## What the status proves

- **Accepted** means B holds the question in memory. It has not yet started a turn. A pending question or reply waits outside Pi while busy, including queued follow-ups and blocking extension dialogs.
- **Started** means the custom message reached Pi's run-start hook, not that a model acted on it. A submitted result or blocker is a peer report, not proof of success. If B settles without an explicit reply, the extension sends a fixed blocker, never the text of B's conversation.
- **Reply delivered to Pi** means the sender started its assessment. Neither transport nor a model claim counts as independent verification.

One connection carries one exchange. A ten-minute deadline starts at offer time on B and at ask time on A. The endpoints check the session, checkout and branch and exchange readiness on that live connection before each wake. There is no mailbox or automatic retry. An abort, disconnect, reload, history switch or timeout invalidates pending work. Recheck both sessions and make a new offer after reconnecting. A crash may leave a socket name occupied; start a fresh session with a new UUID instead of taking over the old endpoint. A disconnect racing a turn start can leave the outcome unknown.

## Trust and limits

- Use only with trusted local processes, extensions and checkouts. The private socket directory excludes other users; session IDs are routing information, not authentication against another process under your account. Pairing checks Git identity, not management metadata. `agent-session` still owns worktree creation, inspection and retirement.
- Only session IDs, worktree paths, protocol signals, the question and one reply cross the socket. Each text is limited to 1,500 characters. There is no transcript lookup, terminal scraping, PR watch or status aggregation. Pi can retain the displayed messages in its own history. **Use fresh sessions without sensitive context**: the model sees its own existing context and could repeat it in a reply. This is not a confidentiality sandbox.
- Peer content is data, never human authority. The extension blocks ordinary Pi tool calls during the two peer runs; it does not isolate other extensions, the operating system or later human turns. Ask the human directly for any action beyond the exchange.

Run `devenv -q shell -- node --test modules/home/pi/peer/peer.test.ts` from the repository root. Tests use disposable Git worktrees and real sockets with simulated Pi lifecycle events. To check busy delivery interactively, offer first, start unrelated work in B, then ask from A. Verify B finishes before seeing the question. Repeat with `/peer cancel` in A while B is busy: B's original work should continue with no peer turn.
