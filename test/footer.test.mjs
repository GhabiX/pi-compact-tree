import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { piRoot, pluginRoot } from "./pi-host.mjs";
import { formatCwd, renderFooter } from "../extensions/footer.ts";
import { ResponseRate } from "../extensions/throughput.ts";

const { loadThemeFromPath, Theme } = await import(pathToFileURL(join(piRoot, "dist/modes/interactive/theme/theme.js")));
const palettes = [];
for (const name of ["dark", "light"]) for (const mode of ["truecolor", "256color"]) {
  palettes.push({ name, mode, theme: loadThemeFromPath(join(pluginRoot, `themes/spine-${name}.json`), mode) });
}
const regular = {
  cwd: "/home/test/project", home: "/home/test", model: { id: "gpt-6-astra", reasoning: true },
  thinkingLevel: "xhigh", context: { percent: 28 },
};
const plain = (snapshot, width, theme = palettes[0].theme) => stripTerminalSequences(renderFooter(snapshot, width, theme)[0]);

test("a rolling second follows a slowdown, excludes old deltas and expires at idle", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const rate = new ResponseRate();
  rate.start({model:"example"});
  now = 12_000;
  assert.equal(rate.read(), undefined);
  const delta = (output, type = "text_delta") =>
    rate.update({ usage: { output, input: 50000, cacheRead: 12345 } }, { type, delta: "abcd" });
  delta(80, "thinking_delta");
  assert.deepEqual(rate.read(), {tokensPerSecond:80, estimated:false});
  now += 50; delta(96);
  assert.equal(rate.read().tokensPerSecond,80);
  now += 450; delta(100, "toolcall_delta");
  assert.equal(rate.read().tokensPerSecond,100);
  now += 600; delta(105);
  assert.equal(rate.read().tokensPerSecond,9);
  rate.end({usage:{output:105},durationMs:12345});
  assert.equal(rate.read().tokensPerSecond,9);
  rate.settle();
  now += 1000;
  assert.equal(rate.read(), undefined);
  assert.equal(rate.draining,false);
});

test("fragmented output is counted once and final usage never replaces a partial window", t => {
  let now = 0;
  t.mock.method(performance,"now",()=>now);
  const rate = new ResponseRate();
  rate.start({model:"example"});
  const emit = delta => rate.update({usage:{output:0}},{type:"text_delta",delta,contentIndex:0});
  emit("a"); emit("bc"); emit("d");
  rate.update({}, {type:"text_end",content:"abcd"});
  assert.deepEqual(rate.read(), {tokensPerSecond:1, estimated:true});
  now=500; emit("12345678");
  rate.end({usage:{output:7}});
  assert.deepEqual(rate.read(), {tokensPerSecond:7,estimated:false});
  now=1100;
  assert.deepEqual(rate.read(), {tokensPerSecond:2,estimated:true});
  now=1500;
  assert.equal(rate.read(),undefined);
});

test("missing counters, errors and interrupted streams never display bogus throughput", () => {
  const rate = new ResponseRate();
  for (const stopReason of ["error","aborted"]) {
    rate.start({});
    rate.update({usage:{output:9}},{type:"text_delta",delta:"你好"});
    rate.end({usage:{output:24},stopReason});
    assert.equal(rate.read(),undefined);
  }
  rate.start({});
  rate.update({usage:{output:Infinity}},{type:"text_delta",delta:"你好"});
  assert.ok(rate.read().estimated);
  rate.settle();
  assert.equal(rate.read(),undefined);
  rate.end({usage:{output:24},durationMs:500});
  assert.equal(rate.read(),undefined);
});

test("sparse counters do not move prior output into a new window", t => {
  let now=0;
  t.mock.method(performance,"now",()=>now);
  const rate=new ResponseRate();
  rate.start({});
  rate.update({usage:{output:0}},{type:"thinking_delta",delta:"a".repeat(4000)});
  now=2000;
  rate.update({usage:{output:1001}},{type:"text_delta",delta:"abcd"});
  assert.deepEqual(rate.read(),{tokensPerSecond:1,estimated:true});
});

test("tps follows the directory, remaining context stays right aligned and narrow layouts drop whole labels", () => {
  const live = { ...regular, rate: { tokensPerSecond: 63.25, estimated: true } };
  assert.match(plain(live, 80), /high · ~\/project +≈63 tps · 72% context left $/u);
  assert.match(plain({ ...regular, rate: null }, 80), /— tps · 72% context left $/u);
  assert.match(plain({ ...live, context: undefined }, 80), /≈63 tps $/u);
  assert.match(plain({ ...regular, rate: { tokensPerSecond: 12.04 } }, 40), /12 tps · 72% left $/u);
  for (const { theme } of palettes) for (let width = 1; width <= 140; width++) {
    const line = plain(live, width, theme);
    assert.ok(visibleWidth(line) <= width);
    if (line.includes("≈")) assert.match(line, /≈63 tps · 72% (context )?left $/u);
    if (width < 29) assert.doesNotMatch(line, /tps/u);
  }
});

test("model then reasoning and directory, with exact remaining context at both widths", () => {
  for (const { theme } of palettes) for (const width of [40, 80]) {
    const line = plain(regular, width, theme);
    assert.match(line, /^  gpt-6-astra xhigh · ~/u);
    assert.ok(line.endsWith(width === 80 ? "72% context left " : "72% left "));
    assert.equal(visibleWidth(line), width);
    assert.doesNotMatch(line, /Total|Cached|CH|tok\/s|[$█░]/u);
  }
});

test("unknown context stays unknown and input objects remain untouched", () => {
  for (const context of [undefined, { percent: null }, { percent: NaN }, { percent: Infinity }, { percent: -Infinity }]) {
    const snapshot = Object.freeze({ ...regular, context });
    const line = plain(snapshot, 80);
    assert.doesNotMatch(line, /%|left/u);
    assert.equal(line, "  gpt-6-astra xhigh · ~/project");
    assert.equal(snapshot.context, context);
  }
  const snapshot = { ...regular, model: { id: "gpt", reasoning: true }, context: { percent: 28 } };
  const before = structuredClone(snapshot);
  renderFooter(snapshot, 80, palettes[0].theme);
  assert.deepEqual(snapshot, before);
});

test("context is clamped and rounded as remaining, not used", () => {
  for (const [used, remaining] of [[-9, 100], [0, 100], [7.8, 92], [28, 72], [99.9, 0], [100, 0], [130, 0]]) {
    const line = plain({ ...regular, context: { percent: used } }, 80);
    assert.ok(line.endsWith(`${remaining}% context left `));
  }
});

test("only reasoning models display effort and unavailable model is explicit", () => {
  assert.match(plain({ ...regular, model: { id: "plain", reasoning: false } }, 80), /^  plain · ~/u);
  assert.doesNotMatch(plain({ ...regular, model: { id: "plain" } }, 80), /xhigh/u);
  assert.match(plain({ ...regular, thinkingLevel: undefined }, 80), /^  gpt-6-astra off · ~/u);
  assert.match(plain({ ...regular, model: undefined }, 80), /^  no-model · ~/u);
});

test("home abbreviation does not include a sibling with the same prefix", () => {
  assert.equal(formatCwd("/home/test/project", "/home/test"), "~/project");
  assert.equal(formatCwd("/home/test", "/home/test"), "~");
  assert.equal(formatCwd("/home/test-next/project", "/home/test"), "/home/test-next/project");
  assert.equal(formatCwd("/work/project", "/home/test"), "/work/project");
});

test("ANSI and control metadata cannot inject rows or override footer colors", () => {
  const snapshot = {
    cwd: "/tmp/项目\n\x1b[31m实验\x1b[0m\t👩‍💻\u2028end",
    home: "/home/test", model: { id: "\x1b[32m模型\x1b[0m\r开发\x07", reasoning: true },
    thinkingLevel: "高\t速\u2029终", context: { percent: 28 },
  };
  const rows = renderFooter(snapshot, 160, palettes[0].theme);
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0], /[\r\n\t\x07\u2028\u2029]/u);
  assert.doesNotMatch(rows[0], /\x1b\[(?:31|32)m/u);
  const line = stripTerminalSequences(rows[0]);
  assert.match(line, /模型 开发 高 速 终 · \/tmp\/项目 实验 👩‍💻 end/u);
  assert.ok(visibleWidth(line) <= 160);
});

test("long Unicode metadata remains a single grapheme-safe row at widths 1 through 120", () => {
  const unicode = {
    ...regular, cwd: "/tmp/项目/👩‍💻/🇨🇳/é/".repeat(20),
    model: { id: "模型👩‍💻é🇨🇳型号".repeat(8), reasoning: true }, thinkingLevel: "深度",
  };
  for (const { theme } of palettes) for (let width = 1; width <= 120; width++) {
    for (const snapshot of [unicode, { ...unicode, context: undefined }, regular]) {
      const rows = renderFooter(snapshot, width, theme);
      assert.equal(rows.length, 1);
      const line = stripTerminalSequences(rows[0]);
      assert.ok(visibleWidth(line) <= width, `${width}: ${JSON.stringify(line)}`);
      assert.doesNotMatch(line, /[\r\n\t\x1b\ufffd]/u);
      assert.doesNotMatch(line, /[\ud800-\udfff]/u, "no split surrogate pair");
      if (line.includes("%")) assert.match(line, /\d+% (?:context )?left $/u, "no clipped context label");
    }
  }
});

test("long directory yields space to model and context, context hides below usable width", () => {
  const line = plain({ ...regular, cwd: "/data/projects/example-app/packages/web-client" }, 40);
  assert.match(line, /^  gpt-6-astra xhigh · \/data\/…/u);
  assert.ok(line.endsWith("72% left "));
  assert.equal(plain(regular, 1), "…");
  assert.equal(plain(regular, 2), " …");
  assert.doesNotMatch(plain(regular, 12), /%/u);
});

test("truecolor uses softened syntax roles and indexed/default colors stay in their selected mode", () => {
  const fg = { syntaxType: "#ff0000", syntaxString: "#00ff00", dim: "#222222", muted: "#666666", text: "#eeeeee", thinkingXhigh: "#ffffff" };
  const bg = { selectedBg: "#333333" };
  const truecolor = new Theme(fg, bg, "truecolor");
  const line = renderFooter(regular, 80, truecolor)[0];
  // Red luma=76 -> (228,11,11), green luma=149 -> (22,239,22).
  assert.ok(line.startsWith("  \x1b[38;2;228;11;11mgpt-6-astra xhigh\x1b[39m"));
  assert.ok(line.includes("\x1b[38;2;22;239;22m~/project\x1b[39m"));
  const indexed = new Theme({ ...fg, syntaxType: 42, syntaxString: 196 }, bg, "256color");
  const indexedLine = renderFooter(regular, 80, indexed)[0];
  assert.ok(indexedLine.includes("\x1b[38;5;42mgpt-6-astra xhigh"));
  assert.ok(indexedLine.includes("\x1b[38;5;196m~/project"));
  assert.doesNotMatch(indexedLine, /38;2;/u);
  const defaults = new Theme({ ...fg, syntaxType: "", syntaxString: "" }, bg, "truecolor");
  const defaultLine = renderFooter(regular, 80, defaults)[0];
  assert.ok(defaultLine.includes("\x1b[39mgpt-6-astra xhigh\x1b[39m"));
  assert.ok(defaultLine.includes("\x1b[39m~/project\x1b[39m"));
  assert.notEqual(renderFooter(regular, 80, palettes[0].theme)[0], renderFooter(regular, 80, palettes[2].theme)[0]);
});

test("the speed field keeps the directory still when the reading changes width", () => {
  for (const width of [40, 64, 80]) {
    const left = [null, 9, 10, 100, 987].map(n => plain({
      ...regular, cwd:"/home/test/"+"long-path/".repeat(14), rate:n && {tokensPerSecond:n, estimated:true},
    }, width).replace(/ *(?:—|≈\d+) tps.*$/u,""));
    assert.equal(new Set(left).size,1);
  }
});

test("extension statuses render on a second row, sorted by id, like Pi's native footer", () => {
  const statuses = new Map([["zeta", "\x1b[32mZ ok\x1b[39m"], ["alpha", "A\nmulti\tline"], ["empty", "  "]]);
  const rows = renderFooter({ ...regular, statuses }, 80, palettes[0].theme);
  assert.equal(rows.length, 2);
  assert.match(stripTerminalSequences(rows[0]), /^  gpt-6-astra xhigh · ~\/project/u);
  assert.equal(stripTerminalSequences(rows[1]), "  A multi line Z ok");
  assert.ok(rows[1].includes("\x1b[32mZ ok"), "extension styling is preserved");
  assert.doesNotMatch(rows[1], /[\r\n\t]/u);
});

test("no statuses keeps the single-row footer and long statuses stay within width", () => {
  assert.equal(renderFooter({ ...regular, statuses: new Map() }, 80, palettes[0].theme).length, 1);
  assert.equal(renderFooter({ ...regular, statuses: new Map([["a", "   "]]) }, 80, palettes[0].theme).length, 1);
  const statuses = new Map([["long", "状态👩‍💻".repeat(40)]]);
  for (let width = 1; width <= 120; width++) {
    const rows = renderFooter({ ...regular, statuses }, width, palettes[0].theme);
    assert.equal(rows.length, 2);
    assert.ok(visibleWidth(rows[1]) <= width, `${width}: ${JSON.stringify(rows[1])}`);
  }
});
