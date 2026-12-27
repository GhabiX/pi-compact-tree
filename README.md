# pi-compact-tree

English | [简体中文](README.zh-CN.md)

A compact process view for Pi's terminal UI. Each step of the agent collapses into a single line: tool calls fold into a group summary such as `Read 2 files, ran 1 shell command`, thinking folds into its title, and edits keep their diff. Your scrollback records what happened, not every byte of raw output.

![pi-compact-tree during a small bug fix](https://raw.githubusercontent.com/GhabiX/pi-compact-tree/main/media/compact-tree.gif)

The same session, with and without the extension:

![The same session: 63 rows in Pi's default view, 31 rows with pi-compact-tree](https://raw.githubusercontent.com/GhabiX/pi-compact-tree/main/media/compare.png)

## Why it is built this way

- **Display only.** The extension projects Pi's existing components into a shorter view without modifying the transcript, session history, or tool execution. Disable it to return to Pi's default view; RPC, JSON, and print modes stay native.
- **One step, one line.** The process renders as a flat list of entries in source order: thinking, edits and writes, notices such as provider errors, and groups of consecutive tool calls. Each group shows one summary sentence plus one line per failed call, so twenty reads collapse into a single line.
- **Never far behind the agent.** While following live output, all motion follows a single clock set to a musical meter (♩ = 100, one row per sixteenth note). Live text streams at its arrival rate plus any accumulated backlog. Entries that have not started playing when newer entries arrive enter directly in their final, folded form. Once the model stops, the display needs at most the remainder of the current entry, one rest, and one bar to catch up, however long the backlog was.
- **Pi still draws the text.** Pi itself renders assistant replies, user messages, and diagnostics while the extension controls only how much of them is shown, keeping terminal links, mouse regions, and line wrapping native.

## Features

- Process entries modeled on Claude Code: a `●` marker that pulses while running and turns green on completion or red on failure, a summary sentence per group of tool calls, and failed calls listed underneath.
- Thinking streams inside an eight-line window, then folds into its first clause as a title. `/thoughts` opens a read-only overlay with the full saved thinking of the session.
- Edits and writes keep their own entries: an edit shows a short diff (`Updated src/price.js with 1 addition and 1 removal`), a write one line (`Wrote 12 lines to src/price.js`).
- Ctrl+O keeps Pi's shortcut. Expanded, each tool block and each thinking body shows at most eight rows; an edit's diff keeps up to 20.
- A borderless input panel with a keyboard-accessible subagent list. The footer shows `model thinking · directory` on the left and `≈52 tps · 72% context left` on the right. Statuses that other extensions set with `ctx.ui.setStatus()` appear on a second row, which takes no space when there are none or when the terminal has fewer than 12 rows.
- Regular and fullscreen terminal modes, including live switching in `/settings`; the same compact entries, input panel, and footer work in both.
- Two bundled themes: `spine-dark` and `spine-light`.

## Subagents and output speed

With Pi's example `subagent` extension, single calls, parallel groups and chains appear below the editor. Each row shows the assignment, recent activity, elapsed execution time and cumulative input plus output tokens, excluding cache counters. Queued work has no running clock. The list previews up to four rows and folds while you type.

| Key | Action |
| --- | --- |
| ↓ in an empty editor | Select the first running task |
| ↑ / ↓ or k / j | Select a task or `main` |
| Enter | Inspect the selected task, or return to the editor from `main` |
| ↑ / ↓, PgUp / PgDn, Home / End in details | Scroll the assignment and recent tool calls and replies |
| ← / → in details | Switch tasks |
| Esc | Return one level. Back in the editor, Esc interrupts as usual. |

`/tasks` reopens the current or latest group until you switch sessions or branches, reload, or quit. Details are read-only, with bounded excerpts held in memory. Execution, cancellation and concurrency stay with the subagent extension. If you use `pi-subagents` with FleetView, use its own ↓ and `/subagents-fleet` controls. The compact theme highlights the selection in that list without registering a second one.

The footer counts main-model output received in the last second, refreshing at most every 125 ms. It includes reasoning, text and tool arguments and excludes subagents. After a second without output it shows `—`. Continuous provider counters take priority. `≈` indicates an estimate from streamed text, subject to packet boundaries, buffering and hidden tokens. Narrow terminals prioritize remaining context.

In regular mode, long queues leave three rows for the input panel when space allows. Short windows reduce the live thinking preview. Tool previews filter terminal controls and replace conspicuous binary data with `Binary output hidden`. The transcript and model input are unchanged.

## Install

```sh
pi install npm:@spinejit/pi-compact-tree
```

Both Pi terminal modes are supported: `fullscreen` (Pi's default) and `regular`. Select either in `/settings` or set `"tuiMode": "regular"` / `"tuiMode": "fullscreen"` in `~/.pi/agent/settings.json`. You can switch during playback without restarting the session.

Optionally select a bundled theme in `/settings`, or set `"theme": "spine-dark"`. Themes are registered only when the package is installed, not when the entry file is loaded directly with `-e`.

Do not combine this package with other extensions that redraw the chat (`pi-quiet`, `pi-compact-display`, `pi-compact-ui`). When using `@each1024/pi-mini-mode`, let only one of the two extensions provide the footer.

## How it works

Entries enter one at a time in source order. Once a playing entry finishes, the display rests until the next beat before the next entry enters, so only the newest entry moves at any moment. Each row of motion takes one sixteenth note (150 ms), and transitions taller than sixteen rows compress into a single bar. Growing and folding share the same motion model. Visible playback advances on receipts checked against Pi's completed screen; fullscreen Ctrl+O changes apply immediately.

In regular mode, rows above the viewport keep their drawn bytes during ordinary playback; folding across that boundary is deferred. Explicit Ctrl+O conflicts, geometry resets, or chat rebuilds can trigger a native full redraw. Fullscreen history stays addressable and can be reprojected after theme or content changes. If you scroll away from live output, offscreen prefixes may advance in the document buffer, but do not count as drawn until you return to the playback frontier and the screen matches. Overlays acknowledge neither drawing nor offscreen progress.

Settled history keeps its original blocks, components and change listeners. A new message interrupts playback at the live end of the conversation. Pi can reuse the same rows for repeated reads of a frame with unchanged spacing. Changes to theme or content still invalidate fullscreen history. See [the v2 design and invariants](doc/DESIGN_V2.md).

The input panel reuses Pi's own editor object, so paste markers, undo, history, completion, and shortcuts keep working. In the editor, pressing Esc or submitting a message preserves Pi's native interrupt and steer behavior while immediately skipping any unplayed display backlog from the previous answer.

## Limits

- In regular mode, parts of an entry already in terminal scrollback may not fold into a single line. Fullscreen uses Pi's scrollable transcript, not terminal scrollback.
- Mouse routing and scrolling remain Pi's responsibility. Automated scroll tests do not establish manual mouse/selection behavior across terminals; screen text changed by search or selection cannot acknowledge playback.
- Very small terminals leave less room for chat, input, and widgets; not all can remain visible at once.
- Real-terminal coverage remains limited for Termux, mouse use, images, and very large dynamic overlays.

## Changes in 0.2.4

- Support Pi 1.11 and 1.12, which store container layouts differently. With 0.2.3, Pi exits at startup there in regular mode.
- Show statuses from other extensions on a second footer row. Contributed by Mario Žagar in [#1](https://github.com/GhabiX/pi-compact-tree/pull/1).
- Add a keyboard-accessible subagent list with `/tasks`, and the main model's output speed in the footer.
- Fix multi-line and CRLF provider errors, notices and tool output that shifted rows and left stale text on screen. Contributed by LeiYongkang in [#3](https://github.com/GhabiX/pi-compact-tree/pull/3). The same filtering now covers diffs, thinking, nested calls and tool names.
- Replace conspicuous binary output with `Binary output hidden`, and leave room for the reason on folded failure lines.
- Keep three input rows when many messages are queued, and shorten the live thinking window on short screens.

## Changes in 0.2.3

- In Pi's standard layout, the header, resources and chat each track their own descendants. Appending a message no longer makes the parent walk the entire conversation again. Custom layouts keep the general projection path.
- Reuse rows for settled history and repeated reads of a frame. Regular mode checks the completed screen on demand, avoiding redundant copies. Folding rules, animation timing and scrolling behavior stay the same.
- Schedule large groups of animations in one pass over existing motions, without exceeding the JavaScript argument limit.
- Use one Node module resolution hook for tests and replay to fix loading on Node 22.

## 0.2.2 fixes

- Adapt container layout reads/writes and render return types for Pi 1.6.0–1.8.0 (`Container.childLines` + read-only cached render arrays) while preserving compatibility with Pi 1.3.0–1.5.x (`Container.mouseLayout`).

## 0.2.1 fixes

- Prevent queued, running, or streaming sources from being retired behind a later cold boundary.
- Check fullscreen receipts against the actual layout and final screen body columns; separate offscreen buffer progress from real drawing, and withhold receipts under overlays.
- Reproject mutable cold history after theme/style changes, native `setText`, or component `invalidate()` updates; preserve canonical block IDs and entries without synthetic cold blocks, while skipping stationary cold spans during reconciliation and receipt checks.
- Rebind render/input adapters on mode switches while retaining live flow progress; clean up hooks, clocks, caches, and terminal listeners on reload without stacking wrappers.

## Compatibility

This revision was tested in both terminal modes with Pi 1.10.0, 1.11.0 and 1.12.0. Earlier revisions were also tested with Pi 1.3.0, 1.4.0, 1.5.1 and 1.8.0. The extension depends on Pi's internal components and renderers. Rerun the scene tests when upgrading Pi. Requires Node >= 22.19.

## Development

```sh
npm test          # unit tests and frame-by-frame scenes on Pi's real InteractiveMode with a virtual clock
npm run test:e2e  # tmux sessions with a scripted model
node test/e2e/run.mjs agents  # six scripted children using Pi 1.10's bundled subagent example
```

With Pi 1.11 or later, run the unit tests on Node 24. End-to-end tests need tmux and `pi` on `PATH`. They launch Pi inside tmux with a separate `PI_CODING_AGENT_DIR`, leaving your user Pi settings untouched. The `user_stack` scenario runs only when named (`node test/e2e/run.mjs user_stack`): it loads the local packages from your own Pi settings, and needs the `st` CLI when SpineTree is among them.

## More from @spinejit

- [pi-btw-cached](https://github.com/GhabiX/pi-btw-cached): `/btw` side questions on the main session's own request.
- [pi-background-job](https://github.com/GhabiX/pi-background-job): background jobs and output monitors that wake the agent when events occur.
- [pi-timeout-policy](https://github.com/GhabiX/pi-timeout-policy): one timeout policy for bash, grep, and find.

## License

Apache-2.0. See [LICENSE](LICENSE).
