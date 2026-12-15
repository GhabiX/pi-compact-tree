import assert from "node:assert/strict";
import { after, test } from "node:test";
import { configure } from "./replay/source.mjs";

const source = configure();
const { createFixture } = await import("./replay/fixture.mjs");
const { enableInput } = await import("./replay/input.mjs");
const { visibleWidth } = await import("@earendil-works/pi-tui");
const { default: install } = await import("../extensions/compact-ui2tree.ts");
const { installFleetStyle } = await import("../extensions/fleet-style.ts");
after(() => { source.verify(); source.hook.deregister(); });

const down = "\x1b[B", up = "\x1b[A", left = "\x1b[D", right = "\x1b[C", esc = "\x1b", enter = "\r";
const specs = ["Check notes", "核对任务 👩‍💻", "Write report"].map(task => ({ agent: "scout", task }));
const call = { toolName: "subagent", toolCallId: "tools-1", args: { tasks: specs } };
const child = (status, other = {}) => ({ status, messages: [], model: "testing",
  usage: { input: 4980, output: 120, cacheRead: 9000 }, ...other });
const contents = results => ({ content: [{ type: "text", text: "progress" }], details: { mode: "parallel", results } });
const start = { type: "tool_execution_start", ...call };
const update = (results) => ({ type: "tool_execution_update", ...call, partialResult: contents(results) });
const finish = (results) => ({ type: "tool_execution_end", ...call, isError: false, result: contents(results) });
const usage = { input: 400, output: 0, cacheRead: 1000, cacheWrite: 0, totalTokens: 1400,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

async function setup(t, tuiMode, commands = []) {
  const f = await createFixture({ width: 96, height: 26, history: 15, tuiMode,
    installExtension: api => install({ ...api, getCommands: () => commands }) });
  t.after(() => {
    if (f.mode.renderer.hasOverlay()) f.mode.renderer.hideOverlay();
    assert.equal(f.close().remainingTimers, 0);
  });
  const input = await enableInput(f);
  const editor = f.mode.editor;
  editor.setText("");
  f.session.isStreaming = true;
  f.session.isIdle = false;
  const screen = (raw = false) => {
    const root = f.mode.renderer;
    const host = root.mode === "regular" ? root.captureRenderState() : undefined;
    const lines = host ? host.previousLines.slice(host.previousViewportTop, host.previousViewportTop + host.previousHeight)
      : root.getScreenLines();
    return raw ? lines : lines.map(f.stripTerminalSequences).join("\n");
  };
  const key = async data => { await input.key(data); await f.frame(); return screen(); };
  const emit = async event => { await f.emit(event); await f.frame(); return screen(); };
  await emit({ type: "agent_start" });
  await emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
  return { f, editor, input, key, emit, screen };
}

for (const mode of ["regular", "fullscreen"]) {
  test(`${mode}: live task preview, focus, scroll, peer navigation and completion during inspection`, async t => {
    const { f, editor, input, key, emit, screen } = await setup(t, mode);
    await emit(start);
    const results = [
      child("running", { messages: [{ role: "assistant", content: [
        { type: "toolCall", name: "read", arguments: { path: "notes/one.md" } }] }] }),
      child("running"), child("pending", { usage: { input: 0, output: 0 } })];
    await emit(update(results));
    await f.tick(1100);
    assert.match(screen(), /3 agent tasks · ↓ to manage/);
    assert.match(screen(), /● main[\s\S]*○ scout +Check notes · read notes\/one.md +1s · ↓ 5\.1k tokens/);
    assert.match(screen(), /queued · Write report/);
    assert.match(screen(), /esc to interrupt/);
    assert.match(await key(down), /↑↓ select · Enter details · Esc back/);
    assert.doesNotMatch(screen(), /esc to interrupt/);
    const selected = () => screen(true).filter(line => line.includes(f.context.ui.theme.getBgAnsi("selectedBg")) && line.includes("scout"));
    assert.equal(selected().length, 1);
    assert.match(f.stripTerminalSequences(selected()[0]), /one\.md/);
    await key(down);
    assert.match(f.stripTerminalSequences(selected()[0]), /核对任务/);
    assert.match(await key(enter), /2\/3 scout · running/);
    assert.equal(f.mode.renderer.hasOverlay(), true);
    assert.match(await key(left), /1\/3 scout · running/);
    assert.match(screen(), /› read notes\/one.md/);
    assert.match(await key(right), /2\/3 scout/);
    const output = Array.from({ length: 40 }, (_, i) => `result-line-${i}`).join("\n");
    await emit(finish([child("completed"),
      child("completed", { messages: [{ role: "assistant", content: [{ type: "text", text: output }] }] }),
      child("failed", { errorMessage: "deliberate failure" })]));
    await f.tick(150);
    assert.match(screen(), /2\/3 scout · completed/);
    assert.match(await key("\x1b[F"), /result-line-39/);
    assert.match(await key(right), /deliberate failure/);
    await key(esc);
    assert.equal(f.mode.renderer.hasOverlay(), false);
    assert.equal(f.mode.renderer.getFocusedComponent(), editor);
    assert.match(screen(), /✗ scout +failed/);
    assert.doesNotMatch(await key(esc), /agent tasks|Enter details/);
    assert.equal(editor.getText(), "");
    assert.equal(input.events.filter(e => e.type === "native-abort").length, 0);
    await f.commands.get("tasks").handler("", f.context);
    await f.frame();
    assert.match(screen(), /✓ scout +completed/);
    await key(up);
    assert.doesNotMatch(await key(enter), /agent tasks/);
    assert.equal(input.submissions.length, 0);
  });

  test(`${mode}: drafts, completion popups, overlays and the native abort keep key ownership`, async t => {
    const { f, editor, input, key, emit, screen } = await setup(t, mode);
    await emit(start);
    editor.setText("alpha\nbeta");
    await key(up);
    await key(down);
    assert.doesNotMatch(screen(), /Enter details/);
    assert.equal(editor.getText(), "alpha\nbeta");
    editor.setText("");
    const showing = editor.isShowingAutocomplete;
    editor.isShowingAutocomplete = () => true;
    assert.doesNotMatch(await key(down), /Enter details/);
    editor.isShowingAutocomplete = showing;
    const keys = [];
    const handle = f.mode.renderer.showOverlay({ render: () => ["popup"], invalidate() {}, handleInput(data) { keys.push(data); } });
    await key(down);
    handle.hide();
    assert.deepEqual(keys, [down]);
    assert.match(await key(down), /Enter details/);
    await key("\x1b[200~pasted message\x1b[201~");
    assert.equal(editor.getText(), "pasted message");
    assert.doesNotMatch(screen(), /Enter details/);
    editor.setText("");
    await key(down);
    await key(esc);
    assert.equal(input.events.filter(e => e.type === "native-abort").length, 0);
    assert.doesNotMatch(screen(), /● main/);
    assert.match(screen(), /esc to interrupt/);
    await key(esc);
    assert.equal(input.events.filter(e => e.type === "native-abort").length, 1);
    await emit({ type: "agent_end", messages: [] });
    assert.doesNotMatch(await emit({ type: "agent_settled" }), /agent tasks/);
  });

  test(`${mode}: branch changes dismiss an open inspector and discard its group`, async t => {
    const { f, editor, key, emit, screen } = await setup(t, mode);
    await emit(start);
    await emit(update(specs.map(() => child("running"))));
    await key(down);
    assert.match(await key(enter), /1\/3 scout/);
    await f.handlers.get("session_tree")({}, f.context);
    await f.frame();
    assert.equal(f.mode.renderer.hasOverlay(), false);
    assert.equal(f.mode.renderer.getFocusedComponent(), editor);
    assert.doesNotMatch(screen(), /agent tasks|Check notes|1\/3 scout/);
    await emit(finish(specs.map(() => child("completed"))));
    assert.doesNotMatch(await key(down), /Enter details/);
  });

  test(`${mode}: host usage and delta integration, model switch and reload`, async t => {
    const { f, emit, screen, key } = await setup(t, mode);
    const message = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture-model",
      content: [], timestamp: Date.now(), stopReason: "pending", usage };
    await emit({ type: "message_start", message });
    const body = "Hello streaming world".repeat(20);
    const partial = { ...message, content: [{ type: "text", text: body }] };
    await emit({ type: "message_update", message: partial,
      assistantMessageEvent: { type: "text_delta", delta: body, contentIndex: 0, partial } });
    await f.tick(1200);
    assert.match(screen(), /≈[\d.]+ tps/);
    await emit({ type: "message_end", message: { ...partial, stopReason: "stop", durationMs: 2500, usage: { ...usage, output: 90 } } });
    assert.match(screen(), /36\.0 tps · 100% context left/);
    await emit(start);
    await f.tick(2000);
    assert.match(screen(), /36\.0 tps/);
    await f.handlers.get("model_select")({}, f.context);
    await f.tick(100);
    assert.match(screen(), /— tps/);
    await key(down);
    await f.reload(); await f.frame();
    assert.doesNotMatch(screen(), /agent tasks/);
    assert.equal(f.mode.extensionTerminalInputSubscriptions.size, 1);
    assert.equal(f.mode.extensionWidgetsBelow.size, 0);
  });
}

test("an installed pi-subagents fleet retains the only roster and the Down key", async t => {
  const { f, emit, screen, key } = await setup(t, "regular", [{ name: "subagents-fleet", source: "extension" }]);
  await emit(start);
  await emit(update([child("running")]));
  let delivered = false;
  const off = f.context.ui.onTerminalInput(data => { if (data === down) delivered = true; });
  await key(down);
  off();
  assert.equal(delivered, true);
  assert.equal(f.mode.extensionWidgetsBelow.size, 0);
  assert.doesNotMatch(screen(), /agent tasks|Enter details/);
});

test("FleetView keeps its controls, nested workflow rows, disposal and native layout fallback", async t => {
  const { f, screen } = await setup(t, "regular");
  const ui = f.context.ui, theme = ui.theme;
  const marker = theme.fg("accent", ">");
  const original = Object.freeze(["  ↑↓/jk select · enter inspect · esc back", "", "    main",
    "    scout · running               5s · ↓ 1.2k tokens", "    └─ " + marker + " reviewer · queued",
    "      └─ other workflow details"]);
  let lines = original, disposals = 0;
  const widget = () => ({ render() { return lines; }, invalidate() {}, dispose() { disposals++; } });
  const key = "subagent-fleet-status";
  ui.setWidget("other", widget, { placement: "belowEditor" });
  assert.equal(f.mode.extensionWidgetsBelow.get("other").render(80), original);
  ui.setWidget("other", undefined);
  ui.setWidget(key, widget, { placement: "belowEditor" });
  await f.frame(); await f.frame();
  const view = f.mode.extensionWidgetsBelow.get(key);
  const rendered = view.render(80);
  assert.match(screen(), /● main[\s\S]*○ scout · running[\s\S]*└─ ○ reviewer · queued/);
  assert.doesNotMatch(screen(), /esc to interrupt/);
  assert.equal(visibleWidth(rendered[4]), 80);
  assert.ok(rendered[4].includes(theme.getBgAnsi("selectedBg")));
  assert.equal(rendered[5], original[5]);
  lines = ["new", "unknown", "layout"];
  assert.equal(view.render(80), lines);
  ui.setWidget(key, undefined);
  await f.frame();
  assert.match(screen(), /esc to interrupt/);
  assert.equal(disposals, 2);
  const standalone = { setWidget() {} }, saved = standalone.setWidget;
  const restore = installFleetStyle(standalone, () => {});
  assert.notEqual(standalone.setWidget, saved);
  restore();
  assert.equal(standalone.setWidget, saved);
});

test("resizing an eight-child roster keeps selection visible and leaves room for the footer", async t => {
  const { f, emit, key, screen } = await setup(t, "regular");
  const tasks = Array.from({ length: 8 }, (_, i) => ({ agent: "测试👩‍💻".repeat(3), task: `id${i} 文件世界👩‍💻` }));
  await emit({ ...start, args: { tasks } });
  await emit(update(tasks.map(() => child("running"))));
  await key(down);
  await key("\x1b[F");
  for (const tuiMode of ["regular", "fullscreen"]) {
    if (f.mode.renderer.mode !== tuiMode) f.mode.switchTuiMode(tuiMode);
    for (const columns of [100, 40, 34, 64, 96]) {
      await f.resize({ rows: 18, columns }); await f.frame();
      assert.match(screen(), /id7/);
      assert.match(screen(), /tps/);
      assert.match(screen(), /› Ask Pi/);
      assert.doesNotMatch(screen(), /[\ud800-\udfff\ufffd]/u);
      assert.ok(screen(true).every(line => visibleWidth(line) <= columns));
    }
  }
});
