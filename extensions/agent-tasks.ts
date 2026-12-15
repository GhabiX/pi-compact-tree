/** Project the official subagent tool's snapshots. Never retain the child transcripts. */
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { toolPreview } from "./format.ts";

type Status = "pending" | "running" | "completed" | "failed" | "aborted" | "skipped";
export type AgentTask = {
  agent: string; task: string; status: Status;
  started?: number; ended?: number;
  model?: string; input?: number; output?: number;
  activity?: string; error?: string; transcript: string[];
};

type Item = Record<string, unknown>;
const object = (v: unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, limit = 512): string => {
  if (typeof v !== "string") return "";
  const clipped = v.length > limit ? v.slice(0, limit).replace(/[\ud800-\udbff]$/u, "") + "…" : v;
  return stripTerminalSequences(clipped).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").trim();
};
export const oneLine = (s: string): string => s.replace(/\s+/gu, " ").trim();
const count = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const live = (row: AgentTask) => row.status === "pending" || row.status === "running";

function childActivity(row: AgentTask, messages: unknown[]): void {
  // A parallel update carries all siblings. Only inspect a bounded tail of each
  // transcript and never show system prompts, thinking, or raw tool results.
  const lines: string[] = [];
  const shells = new Set<string>();
  let activity = "";
  for (const message of messages.slice(-20)) {
    if (!object(message)) continue;
    if (message.role === "toolResult" && typeof message.toolCallId === "string") shells.delete(message.toolCallId);
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    shells.clear();
    for (const part of message.content.slice(-12)) {
      if (!object(part)) continue;
      if (part.type === "text") {
        const body = text(part.text, 4096);
        if (body) { lines.push(body); activity = body; }
      } else if (part.type === "toolCall") {
        const tool = text(part.name, 64);
        const args = object(part.arguments) ? part.arguments : {};
        const shell = tool === "bash" || tool === "powershell";
        if (shell && typeof part.id === "string") shells.add(part.id);
        const preview = shell || ["read", "write", "edit", "ls", "find", "grep"].includes(tool)
          ? text(toolPreview(tool, args), 240) : "";
        activity = oneLine(`${tool} ${preview}`);
        lines.push(`› ${activity}`);
      }
    }
  }
  row.activity = shells.size ? `waiting on ${shells.size} shell${shells.size === 1 ? "" : "s"}` : oneLine(activity);
  row.transcript = lines.slice(-12);
}

function setStatus(row: AgentTask, status: Status, now: number): void {
  if (status === "running") row.started ??= now;
  if (status !== "pending" && status !== "running") row.ended ??= now;
  row.status = status;
}

export class AgentTasks {
  // Position in a call (one-based step for chains) is stable even when all
  // workers have the same name and finish out of order.
  private calls = new Map<string, AgentTask[]>();
  rows: AgentTask[] = [];

  get active(): boolean { return this.calls.size > 0; }

  start(id: string, args: unknown, keepSelection: boolean): void {
    if (!object(args) || args.action || this.calls.has(id)) return;
    const specs = Array.isArray(args.chain) && args.chain.length ? args.chain
      : Array.isArray(args.tasks) && args.tasks.length ? args.tasks : [args];
    const rows: AgentTask[] = [];
    for (const spec of specs) {
      if (!object(spec) || typeof spec.agent !== "string" || typeof spec.task !== "string") return;
      rows.push({ agent: oneLine(text(spec.agent, 80)), task: text(spec.task, 2048), status: "pending", transcript: [] });
    }
    if (!this.active && !keepSelection) this.rows = [];
    this.calls.set(id, rows);
    this.rows = this.rows.concat(rows);
  }

  update(id: string, details: unknown, now: number): void {
    const rows = this.calls.get(id);
    if (!rows || !object(details) || !Array.isArray(details.results)) return;
    for (const [index, result] of details.results.entries()) {
      if (!object(result)) continue;
      const row = rows[typeof result.step === "number" ? result.step - 1 : index];
      if (!row || !live(row)) continue;
      const status = result.status;
      if (status !== "pending" && status !== "running" && status !== "completed" &&
          status !== "failed" && status !== "aborted") continue;
      setStatus(row, status, now);
      row.model = oneLine(text(result.model, 128));
      if (object(result.usage)) {
        row.input = count(result.usage.input);
        row.output = count(result.usage.output);
      }
      if (Array.isArray(result.messages)) childActivity(row, result.messages);
      if (status === "failed" || status === "aborted") row.error = text(result.errorMessage) || text(result.stderr);
    }
  }

  finish(id: string, isError: boolean, now: number): void {
    const rows = this.calls.get(id);
    if (!rows) return;
    this.calls.delete(id);
    for (const row of rows) {
      if (row.status === "pending") setStatus(row, "skipped", now);
      else if (row.status === "running") setStatus(row, isError ? "failed" : "aborted", now);
    }
  }

  settle(now: number): void {
    for (const id of this.calls.keys()) this.finish(id, false, now);
  }
}
