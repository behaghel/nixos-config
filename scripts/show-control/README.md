# Show control

The Stream Deck and keyboard send the same commands to a small cue runner.
The flow decides what each cue does. No background service, plugin install,
or separate configuration language is required.

| Module | Responsibility |
| --- | --- |
| `stream-deck.mjs`, `stream_deck.py` | Receive local button presses and build a six-key Mini profile. |
| `runner.mjs` | Advance, go back, replay, jump, debounce, interrupt and report progress. |
| `obs.mjs`, `obs-background.py` | Connect to OBS, change scenes and images, control media and check the keyed camera. |
| `wwtbam.mjs`, `scorecard.mjs` | WWTBAM scene names, timing, slide order, score validation and verdict sounds. |
| `meet-close.py` | Optional handoff to the camera in Google Meet after OBS returns to the meeting scene. |

For another flow, supply an array of `{label, jump?}` cues with any additional
fields your `take` function needs. `createRunner(plan, {take, host, stop})`
returns a command handler for `listen`. `take(cue, stillRunning)` can call
`stillRunning()` before each side effect to abort after silence. Omitting the
actions runs the sequence in practice mode. `scripts/wwtbam-show.mjs` wires
these parts together; `scripts/wwtbam.mjs` rehearses just the entrance.

## Next year's WWTBAM

Use a **fresh local folder**. Do not copy the old controller or launchers.
Keep the folder outside Git. Supply:

- `scorecard.json` with `thresholdPercent`, ordered `questions` (each with
  `slug`, numeric `crowd`, positive `benchmark`, boolean `correct`) and
  `files` (ordered PNG basenames). A result is correct when absolute
  percentage error is at or below the threshold, before rounding.
- `png/01-demo-question.png`, `png/02-demo-crowd.png`, `png/03-demo-result.png`,
  then `04-…` for the next slug. Use 1920×1080 PNGs and lowercase slugs.
- `SHA256SUMS.txt` covering the scorecard and PNG paths relative to the pack.
- To keep the installed buttons, **copy just `Show.streamDeckProfile`** from
  the previous pack. Without it, packaging generates new local URLs and you
  must import the new profile. Treat this file as private.

Run from the repo root in `devenv shell` with Node 24, Python 3 and ImageMagick.
The CLI accepts the folder argument or `WWTBAM_PACK`; no year is implicit.

```sh
export WWTBAM_PACK="$HOME/Downloads/my-new-pack"
node scripts/wwtbam-show.mjs list
python3 scripts/wwtbam-profile.py
open "$WWTBAM_PACK/Practice.command"
```

Set `WWTBAM_MEET_CLOSE=1` **before packaging** to opt into Meet handoff.
Practice never connects to OBS. Quit with Q before opening another controller.
Number keys jump to questions 1–9 when present; NEXT works for any pack size.

Reuse the existing OBS collection with the Presenter, Soundboard and meeting
scenes. With OBS WebSocket authentication enabled, switch away from Cards
and stop recording, streaming and Virtual Camera before `prepare`. It creates
Cards once or points the existing image input at the new opening card. It
does not rebuild the layout. `check` and `live` reject a stale card path.

```sh
node scripts/wwtbam-show.mjs prepare
node scripts/wwtbam-show.mjs check
open "$WWTBAM_PACK/Show.command"
```

Grant Terminal Accessibility for camera control. For Meet, start OBS Virtual
Camera, share the projector with system audio, and keep the Meet tab selected.
The launcher uses the bundled runtime, not the worktree. Keep the pack in place
because OBS stores absolute paths. Q exits without changing the program feed.
