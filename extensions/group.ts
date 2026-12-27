/** Normalize Pi assistant/tool sources into semantic process cards. */
import { BINARY_NOTICE, collapseWs, type InnerCall, type ToolStatus, type TreeCard, stripAnsi } from "./format.ts";

export type AssistantContent = { type: string; text?: string; thinking?: string };

export type DuckTool = {
  toolName: string;
  args?: Record<string, unknown>;
  playbackSource?: boolean;
  playbackEnded?: boolean;
  setExpanded?: (expanded: boolean) => void;
  isPartial?: boolean;
  executionStarted?: boolean;
  isStreaming?: boolean;
  lastMessage?: { stopReason?: string; errorMessage?: string; content?: AssistantContent[] };
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    details?: { diff?: unknown; calls?: unknown };
  };
  companions?: DuckTool[];
  nativePlacement?: "before" | "after";
};

function outputText(card: DuckTool): string {
  const parts = card.result?.content?.filter((part) => part.type === "text" && part.text) ?? [];
  // A folding extension may add a separate model-only address after the real result.
  if (parts.length > 1 && /^\n〔#\d+(?: · temp-view)?〕$/u.test(parts.at(-1)!.text!)) parts.pop();
  const header = card.toolName === "codemode" && parts.length > 1;
  const text = parts.slice(header ? 1 : 0).map((part) => part.text).join("");
  // NUL is a valid filename separator. Hide only dense binary-looking output.
  const sample = text.slice(0, 4096);
  if (sample.includes("\0") && (sample.match(/[\u0001-\u0008\u000b\u000c\u000e-\u001a\ufffd]/gu)?.length ?? 0)
    >= Math.max(4, sample.length / 10)) return BINARY_NOTICE;
  return stripAnsi(text);
}

export function isDuckTool(value: unknown): value is DuckTool {
  return value !== null && typeof value === "object" && typeof (value as DuckTool).toolName === "string";
}

export function hasVisibleText(message: { content?: AssistantContent[] } | undefined): boolean {
  return Boolean(message?.content?.some((block) => block.type === "text" && String(block.text ?? "").trim()));
}

export function hasThinking(message: { content?: AssistantContent[] } | undefined): boolean {
  return Boolean(message?.content?.some((block) => block.type === "thinking" && String(block.thinking ?? "").trim()));
}

export function thinkingSummary(message: { content?: AssistantContent[] } | undefined): string {
  const text = message?.content?.filter((block) => block.type === "thinking").map((block) => block.thinking ?? "").join(" ") ?? "";
  return collapseWs(stripAnsi(text));
}

export type AssistantDuck = {
  updateContent: (message: unknown, isStreaming?: boolean) => void;
  setHiddenThinkingLabel: (label: string) => void;
  render: (width?: number) => string[];
  lastMessage?: { stopReason?: string; errorMessage?: string; content?: AssistantContent[] };
  isStreaming?: boolean;
};

export function isAssistantCard(value: unknown): value is AssistantDuck {
  if (value === null || typeof value !== "object") return false;
  const card = value as { updateContent?: unknown; setHiddenThinkingLabel?: unknown };
  return typeof card.updateContent === "function" && typeof card.setHiddenThinkingLabel === "function";
}

export type ToolLifecycle = "queued" | "running" | "completed" | "errored";

export function toolLifecycle(card: DuckTool): ToolLifecycle {
  if (card.toolName === "cache_miss") return "completed";
  if (card.toolName === "thinking") {
    if (card.isStreaming) return "running";
    const reason = card.lastMessage?.stopReason;
    return reason === "error" || reason === "aborted" ? "errored" : "completed";
  }
  if (card.executionStarted === false && !card.result) return "queued";
  if (!card.result || card.isPartial) return "running";
  return card.result.isError ? "errored" : "completed";
}

export function cardStatus(card: DuckTool): ToolStatus | undefined {
  if (card.toolName === "cache_miss") return "notice";
  const lifecycle = toolLifecycle(card);
  return lifecycle === "queued" ? undefined : lifecycle;
}

export function toTreeCard(card: DuckTool): TreeCard | undefined {
  const status = cardStatus(card);
  if (!status) return undefined;
  const base = { toolName: card.toolName, args: card.args ?? {}, status };
  if (card.toolName === "thinking") {
    const detail = card.lastMessage?.content?.filter((part) => part.type === "thinking" && part.thinking)
      .map((part) => stripAnsi(part.thinking!).replace(/\t/gu, "    ")).join("\n\n");
    return { ...base, ...(detail ? { detail } : {}) };
  }
  const output = outputText(card);
  const { diff, calls } = card.result?.details ?? {};
  return {
    ...base,
    ...(output ? { output } : {}),
    ...(typeof diff === "string" && diff ? { diff } : {}),
    ...(Array.isArray(calls) && calls.length ? { calls: calls as InnerCall[] } : {}),
  };
}
