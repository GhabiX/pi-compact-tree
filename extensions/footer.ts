/** Pure footer projection: one line for model, effort, cwd, throughput and remaining context, plus extension statuses when any are set. */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Rate } from "./throughput.ts";

export type FooterSnapshot = {
  cwd: string;
  home?: string;
  model?: { id?: string; reasoning?: boolean };
  thinkingLevel?: string;
  context?: { percent: number | null };
  rate?: Rate | null;
  /** Texts other extensions publish with `ctx.ui.setStatus()`, keyed by status id. */
  statuses?: ReadonlyMap<string, string>;
};

type FooterTheme = Pick<Theme, "getFgAnsi" | "fg">;

export function formatCwd(cwd: string, home = homedir()): string {
  const rel = relative(resolve(home), resolve(cwd));
  const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  return !insideHome ? cwd : rel === "" ? "~" : `~${sep}${rel}`;
}

const sanitize = (text: string): string =>
  stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/ +/gu, " ").trim();

// Keep each extension's SGR styling, but no other sequence or control may move the cursor or add rows.
const sanitizeStatus = (text: string): string => text.split(/(\x1b\[[0-9;:]*m)/u)
  .map((part, index) => index % 2 ? part : stripTerminalSequences(part).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " "))
  .join("").replace(/ +/gu, " ").trim();

/** Extension statuses on one inset row, sorted by id like Pi's native footer. */
function statusRow(statuses: FooterSnapshot["statuses"], inset: number, available: number, theme: FooterTheme): string[] {
  const line = [...(statuses ?? [])].sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) => sanitizeStatus(text)).filter((text) => visibleWidth(text) > 0).join(" ");
  return line ? [" ".repeat(inset) + truncateToWidth(line, Math.max(1, available), theme.fg("dim", "…"))] : [];
}

function accent(theme: FooterTheme, key: "syntaxType" | "syntaxString", text: string): string {
  let ansi = theme.getFgAnsi(key);
  const rgb = /^\x1b\[38;2;(\d+);(\d+);(\d+)m$/u.exec(ansi);
  if (rgb) {
    const [r, g, b] = rgb.slice(1).map(Number);
    const luma = Math.floor((77 * r + 150 * g + 29 * b) / 256);
    ansi = `\x1b[38;2;${[r, g, b].map((c) => Math.floor((c * 85 + luma * 15 + 50) / 100)).join(";")}m`;
  }
  return `${ansi}${text}\x1b[39m`;
}

export function renderFooter(snapshot: FooterSnapshot, width: number, theme: FooterTheme): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const inset = Math.min(2, safeWidth - 1);
  const rightInset = safeWidth >= 4 ? 1 : 0;
  const available = safeWidth - inset - rightInset;
  const model = sanitize(snapshot.model?.id ?? "") || "no-model";
  const level = snapshot.model?.reasoning ? sanitize(snapshot.thinkingLevel ?? "") || "off" : "";
  const identity = level ? `${model} ${level}` : model;
  const percent = snapshot.context?.percent;
  const remaining = typeof percent === "number" && Number.isFinite(percent)
    ? Math.round(100 - Math.max(0, Math.min(100, percent))) : undefined;
  const context = remaining === undefined ? "" : `${remaining}% ${safeWidth >= 60 ? "context left" : "left"}`;
  const budget = available - 2 - Math.min(8, visibleWidth(identity));
  const rate = snapshot.rate;
  const reading = rate && Number.isFinite(rate.tokensPerSecond) && rate.tokensPerSecond > 0
    ? `${rate.estimated ? "≈" : ""}${Math.round(rate.tokensPerSecond)} tps`
    : rate === undefined ? "" : "— tps";
  // Reserve the same columns at rest and through 9 → 10 → 100 tps.
  const speed = reading ? reading.padStart(8) : "";
  const right = [speed && context && `${speed} · ${context}`, context, speed]
    .find((label) => label && visibleWidth(label) <= budget) ?? "";
  const leftBudget = available - (right ? visibleWidth(right) + 2 : 0);
  const compactModel = truncateToWidth(identity, leftBudget, "…");
  let left = accent(theme, "syntaxType", compactModel);
  const pathBudget = leftBudget - visibleWidth(compactModel) - 3;
  const path = sanitize(formatCwd(snapshot.cwd, snapshot.home));
  if (path && pathBudget >= 4) left += theme.fg("dim", " · ") + accent(theme, "syntaxString", truncateToWidth(path, pathBudget, "…"));
  const start = " ".repeat(inset) + left;
  const statuses = statusRow(snapshot.statuses, inset, available, theme);
  if (!right) return [start, ...statuses];
  const gap = safeWidth - rightInset - visibleWidth(start) - visibleWidth(right);
  return [start + " ".repeat(gap) + theme.fg("muted", right) + " ".repeat(rightInset), ...statuses];
}
