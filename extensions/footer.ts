/** Pure single-line footer projection: model, effort, cwd, throughput and remaining context. */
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
};

type FooterTheme = Pick<Theme, "getFgAnsi" | "fg">;

export function formatCwd(cwd: string, home = homedir()): string {
  const rel = relative(resolve(home), resolve(cwd));
  const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  return !insideHome ? cwd : rel === "" ? "~" : `~${sep}${rel}`;
}

const sanitize = (text: string): string =>
  stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/ +/gu, " ").trim();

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
  if (!right) return [start];
  const gap = safeWidth - rightInset - visibleWidth(start) - visibleWidth(right);
  return [start + " ".repeat(gap) + theme.fg("muted", right) + " ".repeat(rightInset)];
}
