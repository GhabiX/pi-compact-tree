/** Pure process-item formatting; width is terminal columns, minus a right gutter. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fg256, pulse256 } from "./colors.ts";

export type ToolStatus = "running" | "completed" | "errored" | "notice";
export type InnerCall = { name: string; args: string; status: string; error?: string };

export type TreeCard = {
  toolName: string;
  args: Record<string, unknown>;
  status: ToolStatus;
  detail?: string;
  output?: string;
  diff?: string;
  calls?: readonly InnerCall[];
};

export type TreeTheme = Pick<Theme, "bold">;

export const BINARY_NOTICE = "Binary output hidden";
export const BODY_INDENT = 3;
const RESULT_INDENT = BODY_INDENT + 3;
const GUTTER = 2;
export const MAX_COLUMNS = 100;
export const BODY_ROWS = 8;
export const PREVIEW_WORDS = 10;
export const TAIL_ROWS = 4;
export const HEAD_ROWS = 3;
export const DIFF_ROWS = 20;
export const DIFF_CONTEXT = 2;

const contentWidth = (width: number): number => Math.max(0, Math.min(width - GUTTER, MAX_COLUMNS));
export const isSpawnTool = (name: string): boolean => name === "spine_spawn";
export const isNoticeCard = (card: Pick<TreeCard, "toolName">): boolean => card.toolName === "cache_miss";
export const isProviderErrorCard = (card: Pick<TreeCard, "toolName">): boolean => card.toolName === "provider_error";
export const statusMarker = (status: ToolStatus): string => (status === "notice" ? "!" : "●");

function paintMarker(status: ToolStatus, pulse: number): string {
  const marker = statusMarker(status);
  if (status === "notice") return fg256("warning", marker);
  if (status === "errored") return fg256("error", marker);
  if (status === "completed") return fg256("success", marker);
  return pulse256(pulse, marker);
}

// Plain external text only. Never run this on themed rows or native Pi markup.
export const stripAnsi = (text: string): string => stripTerminalSequences(text)
  .replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ");

const lineCount = (text: string) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
export const collapseWs = (text: string): string => text.replace(/\s+/gu, " ").trim();
const finalizePreview = (text: string): string => collapseWs(stripAnsi(text));

export function basename(path: string): string {
  if (!path || path === "." || path === "~") return path;
  const trimmed = path.replace(/[/\\]+$/u, "");
  if (!trimmed) return path;
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash < 0 ? trimmed : trimmed.slice(slash + 1) || trimmed;
}

const asString = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";

const firstQuery = (value: unknown): string =>
  typeof value === "string" ? value : Array.isArray(value) && typeof value[0] === "string" ? value[0] : "";

function argumentPreview(args: Record<string, unknown>, columns: number): string {
  if (columns <= 0) return "";
  const limit = Math.max(16, columns * 4);
  let remainingValues = 16;
  const quote = (text: string): string => {
    let prefix = text.slice(0, limit);
    if (prefix.length < text.length && /[\uD800-\uDBFF]$/u.test(prefix)) prefix = prefix.slice(0, -1);
    const sampled = collapseWs(prefix) + (prefix.length < text.length ? "…" : "");
    return JSON.stringify(sampled).replace(/[\u007f-\u009f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  };
  const keyText = (key: string): string => (key.length <= limit && /^[A-Za-z_$][\w$]*$/u.test(key) ? key : quote(key));
  const valueText = (value: unknown, depth: number): string => {
    remainingValues -= 1;
    if (typeof value === "string") return quote(value);
    if (value === null || typeof value !== "object") return String(value);
    const array = Array.isArray(value);
    const [open, close] = array ? ["[", "]"] : ["{", "}"];
    return depth >= 2 ? `${open}…${close}` : open + entries(value as Record<string, unknown>, depth + 1, array ? "" : ":", ", ") + close;
  };
  const entries = (object: Record<string, unknown>, depth: number, separator: string, joiner: string): string => {
    const parts: string[] = [];
    let length = 0;
    for (const key in object) {
      if (!Object.hasOwn(object, key)) continue;
      if (remainingValues <= 0 || length >= limit) { parts.push("…"); break; }
      const part = (separator ? keyText(key) + separator : "") + valueText(object[key], depth);
      parts.push(part);
      length += part.length + joiner.length;
    }
    return parts.join(joiner);
  };
  return truncateToWidth(entries(args, 0, "=", " "), columns, "…");
}

function delegatedTasks(args: Record<string, unknown>): number {
  if (args.action) return 0;
  if (Array.isArray(args.tasks) && args.tasks.length) return args.tasks.length;
  if (Array.isArray(args.chain) && args.chain.length) return args.chain.length;
  return args.agent && args.task ? 1 : 0;
}

export function toolPreview(name: string, args: Record<string, unknown>, columns = 120): string {
  switch (name) {
    case "subagent": {
      const count = delegatedTasks(args);
      if (!count) return argumentPreview(args, columns);
      if (Array.isArray(args.chain) && args.chain.length) return `${count} sequential ${count === 1 ? "step" : "steps"}`;
      if (Array.isArray(args.tasks) && args.tasks.length) return `${count} parallel ${count === 1 ? "task" : "tasks"}`;
      const preview = `${asString(args.agent).slice(0, 80)} · ${asString(args.task).slice(0, 512)}`;
      const safe = stripTerminalSequences(preview).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ")
        .replace(/[\ud800-\udfff]/gu, "");
      return truncateToWidth(collapseWs(safe), Math.max(0, columns), "…");
    }
    case "bash": return finalizePreview(asString(args.command)) || "(empty command)";
    case "powershell": return finalizePreview(asString(args.command));
    case "read": return finalizePreview(asString(args.path)) || "(no path)";
    case "write":
    case "edit": return finalizePreview(asString(args.path));
    case "grep": return finalizePreview(asString(args.pattern));
    case "find": return finalizePreview(basename(asString(args.path) || asString(args.pattern) || "."));
    case "ls": return finalizePreview(basename(asString(args.path) || "."));
    case "spine_open": return finalizePreview(asString(args.goal) || asString(args.summary));
    case "spine_next": return finalizePreview(asString(args.summary) || asString(args.goal));
    case "spine_close": return "";
    case "thinking": return finalizePreview(asString(args.thinking));
    case "cache_miss":
    case "provider_error": return finalizePreview(asString(args.text));
    case "web_search": return finalizePreview(firstQuery(args.query) || firstQuery(args.queries));
    default: return argumentPreview(args, columns);
  }
}

export function toolCallText(card: Pick<TreeCard, "toolName" | "args">): string {
  if (card.toolName === "thinking" || isNoticeCard(card) || isProviderErrorCard(card)) return "";
  const visibleControls = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (c) => (c.charCodeAt(0) >= 0x7f ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : JSON.stringify(c).slice(1, -1)));
  if ((card.toolName === "bash" || card.toolName === "powershell") && typeof card.args.command === "string") {
    const { command, ...rest } = card.args;
    const suffix = Object.keys(rest).length ? `\n\nArguments:\n${JSON.stringify(rest, null, 2)}` : "";
    return visibleControls(command + suffix);
  }
  return visibleControls(JSON.stringify(card.args, null, 2));
}

export function toolLabel(name: string): string {
  if (name === "cache_miss" || name === "provider_error") return "";
  const raw = name.startsWith("spine_") ? name.slice("spine_".length) : name;
  return finalizePreview(raw).replace(/(^|[_-])([a-z])/gu, (_m, sep, first) => `${sep === "_" || sep === "-" ? " " : sep}${first.toUpperCase()}`);
}

const flowGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const thinkingWords = new Intl.Segmenter("zh", { granularity: "word" });
const TITLE_END = /\n|[。，；：！？]|[.,;:!?](?=[\s*]|$)/gu;

export function normalizeThinkingPrefix(text: string, shown: string): string {
  if (!text.startsWith(shown) || !shown) return "";
  const part = flowGraphemes.segment(text).containing(shown.length - 1)!;
  return part.index + part.segment.length === shown.length ? shown : text.slice(0, part.index);
}

export function thinkingTitle(text: string): { start: number; end: number; rest: number; cut: boolean } {
  const start = /^[\s*#]*/u.exec(text)![0].length;
  TITLE_END.lastIndex = start;
  let end = TITLE_END.exec(text)?.index ?? text.length, cut = false, words = 0;
  for (const part of thinkingWords.segment(text.slice(start, end))) {
    if (part.isWordLike && ++words > PREVIEW_WORDS) { end = start + part.index; cut = true; break; }
  }
  end = start + text.slice(start, end).replace(/[\s*]+$/u, "").length;
  return { start, end, rest: end + /^[\s*。，；：！？.,;:!?]*/u.exec(text.slice(end))![0].length, cut };
}

const thinkingMarkdown = (text: string): string => stripAnsi(text).replace(/\*\*([^*\n]+)\*\*/gu, "\x1b[1m$1\x1b[22m");

export function thinkingFlowLimit(text: string, shown: string, width: number): string {
  const budget = Math.max(1, contentWidth(width) - BODY_INDENT);
  shown = normalizeThinkingPrefix(text, shown);
  let columns = 0, end = shown.length;
  for (const part of flowGraphemes.segment(text.slice(end))) {
    const cost = visibleWidth(part.segment), newline = part.segment.includes("\n");
    if ((newline || columns + cost > budget) && end > shown.length) break;
    columns += cost;
    end = shown.length + part.index + part.segment.length;
    if (newline || columns >= budget) break;
  }
  const start = Math.max(thinkingTitle(text).rest, text.lastIndexOf("\n", shown.length - 1) + 1);
  if (shown.length <= start) return text.slice(0, end);
  const rows = (to: number) => wrapTextWithAnsi(thinkingMarkdown(text.slice(start, to)), budget).length;
  const allowed = rows(shown.length) + 1;
  if (rows(end) <= allowed) return text.slice(0, end);
  const ends = [...flowGraphemes.segment(text.slice(shown.length, end))].map((p) => shown.length + p.index + p.segment.length);
  let lo = 0, hi = ends.length - 1, best = ends[0];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows(ends[mid]) <= allowed) { best = ends[mid]; lo = mid + 1; } else hi = mid;
  }
  return text.slice(0, best);
}

export function proseFlowLimit(text: string, shown: string): string {
  const end = text.indexOf("\n", shown.length);
  return end < 0 ? text : text.slice(0, end + 1);
}

export const rowText = (row: string): string => stripTerminalSequences(row).trimEnd();
export const isGapRow = (row: string): boolean => row.trim() === "";
export const isVisibleNativeRows = (rows: readonly string[]): boolean =>
  rows.some((row) => stripTerminalSequences(row).trim() !== "");

export function pacedRows(rows: readonly string[], shown: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (const row of rows) {
    const plain = rowText(row);
    if (at + plain.length <= shown.length) out.push(row);
    else {
      if (at < shown.length) out.push(sliceByColumn(row, 0, visibleWidth(shown.slice(at))));
      break;
    }
    at += plain.length + 1;
  }
  return out;
}

function callRows(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let row = "", columns = 0;
    for (const { segment } of flowGraphemes.segment(line.replace(/\t/gu, "   "))) {
      const cost = visibleWidth(segment);
      if (columns + cost > width && columns > 0) { rows.push(row); row = ""; columns = 0; }
      row += segment;
      columns += cost;
    }
    rows.push(row);
  }
  return rows;
}

function normalizeTailRows(rows: string[]): string[] {
  const first = rows.findIndex((row) => !isGapRow(row));
  if (first < 0) return [];
  let last = rows.length - 1;
  while (last >= first && isGapRow(rows[last])) last -= 1;
  const normalized: string[] = [];
  let gap = false;
  for (const row of rows.slice(first, last + 1)) {
    if (isGapRow(row)) {
      if (!gap) { gap = true; normalized.push(""); }
    } else {
      gap = false;
      normalized.push(row);
    }
  }
  return normalized;
}

function detailRows(text: string, width: number, markdown = false, full = false): string[] {
  const normalized = normalizeTailRows(wrapTextWithAnsi(markdown ? thinkingMarkdown(text) : stripAnsi(text), Math.max(1, width)));
  if (full) return normalized;
  if (normalized.length && /\n[^\S\n]*$/u.test(text)) normalized.push("");
  return normalized.slice(-BODY_ROWS);
}

export type ItemOptions = { width: number; theme?: TreeTheme | false; expanded: boolean; pulse: number };
type Line = { text: string; color?: "dim" | "error" | "success" | "warning" };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const paintLine = (line: Line, theme: TreeTheme | false | undefined): string => (theme && line.color ? fg256(line.color, line.text) : line.text);
const resultPrefix = (theme: TreeTheme | false | undefined) => " ".repeat(BODY_INDENT) + (theme ? fg256("dim", "⎿") : "⎿") + "  ";

function clipped(lines: readonly Line[], limit: number, from: "head" | "tail"): Line[] {
  if (lines.length <= limit + 1) return [...lines];
  const more: Line = { text: `… +${lines.length - limit} lines`, color: "dim" };
  return from === "head" ? [...lines.slice(0, limit), more] : [more, ...lines.slice(-limit)];
}

const wrapped = (lines: readonly Line[], width: number): Line[] =>
  lines.flatMap((line) => wrapTextWithAnsi(line.text, width).map((text) => ({ ...line, text })));

export function renderThinking(
  card: TreeCard, options: ItemOptions & { text: string; window: boolean; maxRows?: number },
): { rows: string[]; paced?: { from: number; to: number } } {
  const { width, theme, expanded, text, window } = options;
  const room = contentWidth(width), source = card.detail ?? "";
  const { start, end, rest, cut } = thinkingTitle(source);
  const head = finalizePreview(text.slice(start, end)).replace(/\*\*/gu, "") + (cut && text.length >= end ? "…" : "");
  const marker = theme ? (window ? pulse256(options.pulse, "●") : fg256("dim", "●")) : "●";
  const rows = [truncateToWidth(` ${marker}${head ? ` ${theme ? theme.bold(head) : head}` : ""}`, room, "…")];
  if (expanded || window) {
    const open = expanded && !window;
    const body = text.length > rest ? detailRows(text.slice(rest), room - BODY_INDENT, true, open) : [];
    const shown = open ? clipped(body.map((r) => ({ text: r })), BODY_ROWS, "head").map((l) => paintLine(l, theme)) : body;
    if (window && options.maxRows !== undefined && shown.length >= options.maxRows) {
      if (options.maxRows === 1) rows.length = 0;
      shown.splice(0, shown.length - Math.max(1, options.maxRows - 1));
    }
    rows.push(...shown.map((row) => truncateToWidth(" ".repeat(BODY_INDENT) + row, room, "")));
  }
  return { rows, ...(window ? { paced: { from: 0, to: rows.length } } : {}) };
}

function outputLines(text: string): string[] {
  const lines = normalizeTailRows(stripAnsi(text).replace(/\t/gu, "   ").split("\n"));
  return lines.length === 1 && lines[0] === "" ? [] : lines;
}

function diffLines(diff: string): Line[] {
  const lines = stripAnsi(diff).replace(/\t/gu, "   ").split("\n");
  const changed = lines.map((line) => line.startsWith("+") || line.startsWith("-"));
  const near = (index: number) => changed.slice(Math.max(0, index - DIFF_CONTEXT), index + DIFF_CONTEXT + 1).some(Boolean);
  const out: Line[] = [];
  let skipped = false;
  lines.forEach((text, index) => {
    if (!changed[index] && (!near(index) || /^\s*\.\.\.$/u.test(text))) { skipped = out.length > 0; return; }
    if (skipped) out.push({ text: "     ⋯", color: "dim" });
    skipped = false;
    out.push({ text, color: text.startsWith("+") ? "success" : text.startsWith("-") ? "error" : "dim" });
  });
  return out;
}

const innerFailed = (call: InnerCall) => call.status === "error" || call.status === "cancelled";

function innerCall(call: InnerCall): string {
  let args: unknown;
  try { args = JSON.parse(call.args); } catch { args = undefined; }
  const preview = args && typeof args === "object" ? toolPreview(call.name, args as Record<string, unknown>, 60) : finalizePreview(call.args);
  return `${toolLabel(call.name)}(${preview})`;
}

function callLines(calls: readonly InnerCall[]): Line[] {
  return calls.flatMap((call) => {
    const failed = innerFailed(call);
    const line: Line = { text: innerCall(call), ...(failed ? { color: "error" as const } : {}) };
    return failed ? [line, { text: `  ${call.status === "cancelled" ? "Cancelled" : `Error: ${finalizePreview(call.error ?? "")}`}`, color: "error" as const }] : [line];
  });
}

function resultLines(card: TreeCard): Line[] {
  const output = outputLines(card.output ?? "");
  const calls = card.calls?.length ? callLines(card.calls) : [];
  if (card.status === "running") {
    const tail = clipped(output.map((text) => ({ text, color: "dim" as const })), TAIL_ROWS, "tail");
    return [...calls, ...(tail.length || calls.length ? tail : [{ text: "Running…", color: "dim" as const }])];
  }
  if (card.status === "errored") {
    const tail = clipped(output.map((text) => ({ text, color: "error" as const })), HEAD_ROWS, "tail");
    if (tail[0] && !/^error\b/iu.test(tail[0].text) && !tail[0].text.startsWith("…")) tail[0] = { ...tail[0], text: `Error: ${tail[0].text}` };
    return [...calls, ...tail];
  }
  const path = finalizePreview(asString(card.args.path));
  if (card.output === BINARY_NOTICE) return [{ text: BINARY_NOTICE, color: "dim" }];
  if (card.toolName === "read") return [{ text: `Read ${plural(lineCount(card.output ?? ""), "line")}` }];
  if (card.toolName === "write") return [{ text: `Wrote ${plural(lineCount(asString(card.args.content)), "line")} to ${path}` }];
  if (card.toolName === "edit" && card.diff) {
    const diff = diffLines(card.diff);
    const added = diff.filter((line) => line.color === "success").length;
    const removed = diff.filter((line) => line.color === "error").length;
    return [{ text: `Updated ${path} with ${plural(added, "addition")} and ${plural(removed, "removal")}` }, ...clipped(diff, DIFF_ROWS, "head")];
  }
  const head = clipped(output.map((text) => ({ text })), HEAD_ROWS, "head");
  return [...calls, ...(head.length || calls.length ? head : [{ text: "(No output)", color: "dim" as const }])];
}

function callText(card: TreeCard, columns: number, theme: TreeTheme | false | undefined): string {
  const label = toolLabel(card.toolName);
  const preview = toolPreview(card.toolName, card.args, Math.max(0, columns - visibleWidth(label) - 2));
  return preview ? `${theme ? theme.bold(label) : label}(${preview})` : theme ? theme.bold(label) : label;
}

export function renderTool(card: TreeCard, options: ItemOptions): string[] {
  const { width, theme, expanded } = options;
  const room = contentWidth(width);
  const marker = theme ? paintMarker(card.status, options.pulse) : statusMarker(card.status);
  if (isNoticeCard(card) || isProviderErrorCard(card)) {
    const text = finalizePreview(asString(card.args.text));
    return [truncateToWidth(` ${marker} ${theme ? fg256(isNoticeCard(card) ? "warning" : "error", text) : text}`, room, "…")];
  }
  const rows = [truncateToWidth(` ${marker} ${callText(card, room - BODY_INDENT, theme)}`, room, "…)")];
  const result = resultPrefix(theme), indent = " ".repeat(RESULT_INDENT), textRoom = Math.max(1, room - RESULT_INDENT);
  if (expanded) {
    const input = callRows(toolCallText(card), textRoom).map((text) => ({ text, color: "dim" as const }));
    const body = wrapped([...input, ...(card.calls?.length ? callLines(card.calls) : []),
      ...(card.diff ? [] : outputLines(card.output ?? "").map((text) => ({ text })))], textRoom);
    const lines = [...clipped(body, BODY_ROWS, card.status === "running" ? "tail" : "head"),
      ...(card.diff ? clipped(wrapped(diffLines(card.diff), textRoom), DIFF_ROWS, "head") : [])];
    rows.push(...lines.map((line, index) => truncateToWidth((index ? indent : result) + paintLine(line, theme), room, "")));
    return rows;
  }
  resultLines(card).forEach((line, index) => {
    rows.push(truncateToWidth((index ? indent : result) + paintLine(line, theme), room, "…"));
  });
  return rows;
}

export function isRunTool(card: Pick<TreeCard, "toolName">): boolean {
  return card.toolName !== "thinking" && card.toolName !== "edit" && card.toolName !== "write" &&
    !isNoticeCard(card) && !isProviderErrorCard(card);
}

const RUN_PHRASES: Record<string, readonly [verb: string, noun: string, plural?: string]> = {
  read: ["read", "file"],
  bash: ["ran", "shell command"],
  powershell: ["ran", "shell command"],
  grep: ["searched for", "pattern"],
  find: ["searched for", "file pattern"],
  ls: ["listed", "directory", "directories"],
  codemode: ["ran", "script"],
  web_search: ["searched the web for", "query", "queries"],
};

export function runSummary(cards: readonly TreeCard[]): string {
  const counts = new Map<string, { phrase: readonly [string, string, string?]; count: number }>();
  for (const card of cards) {
    const delegated = card.toolName === "subagent" ? delegatedTasks(card.args) : 0;
    const phrase = delegated ? ["delegated", "task"] as const
      : RUN_PHRASES[card.toolName] ?? [`called ${toolLabel(card.toolName)}`, "time"];
    const key = phrase.join("|");
    const entry = counts.get(key) ?? { phrase, count: 0 };
    entry.count += delegated || 1;
    counts.set(key, entry);
  }
  const text = [...counts.values()].map(({ phrase: [verb, noun, pl], count }) =>
    `${verb} ${count} ${count === 1 ? noun : pl ?? `${noun}s`}`).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function renderRun(cards: readonly TreeCard[], options: ItemOptions & { current: boolean }): string[] {
  const { width, theme, expanded } = options;
  if (expanded) return cards.flatMap((card, index) => [...(index ? [""] : []), ...renderTool(card, options)]);
  const room = contentWidth(width);
  const current = options.current ? cards.at(-1) : undefined;
  const failure = (card: TreeCard) => card.status === "errored" || !!card.calls?.some(innerFailed);
  const failed = cards.filter((card) => failure(card) && card !== current);
  const marker = !theme ? "●" : cards.some((c) => c.status === "running") ? pulse256(options.pulse, "●")
    : fg256(cards.some(failure) ? "error" : "success", "●");
  const rows = [truncateToWidth(` ${marker} ${runSummary(cards)}`, room, "…")];
  const result = resultPrefix(theme), indent = " ".repeat(RESULT_INDENT);
  const failures = failed.flatMap((card) => card.calls?.some(innerFailed)
    ? card.calls.filter(innerFailed).map((inner) => ({
      call: innerCall(inner),
      error: inner.status === "cancelled" ? "Cancelled" : finalizePreview(inner.error ?? ""),
    }))
    : [{ call: callText(card, Math.min(40, room - RESULT_INDENT), false), error: outputLines(card.output ?? "").at(-1) ?? "" }]);
  for (const { call, error } of failures) {
    const text = ` · ${/^(error|cancelled)\b/iu.test(error) ? error : `Error: ${error}`}`;
    const available = Math.max(0, room - RESULT_INDENT);
    const errorWidth = Math.min(visibleWidth(text), Math.ceil(available * 0.6));
    const label = truncateToWidth(call, available - errorWidth, "…)");
    rows.push(truncateToWidth(result + label + (theme ? fg256("error", text) : text), room, "…"));
  }
  if (current) {
    rows.push(truncateToWidth(result + callText(current, room - RESULT_INDENT, theme), room, "…)"));
    for (const line of resultLines(current)) rows.push(truncateToWidth(indent + paintLine(line, theme), room, "…"));
  }
  return rows;
}
