/** An editor-adjacent task list. Pi keeps ownership of the editor and its draft. */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { AgentTasks, type AgentTask, oneLine } from "./agent-tasks.ts";
import { installFleetStyle } from "./fleet-style.ts";
import { elapsedCompact } from "./motion.ts";

const WIDGET = "pi-compact-tree/agent-tasks";
const markers = { pending: "◌", running: "○", completed: "✓", failed: "✗", aborted: "■", skipped: "–" };
const statusLabel = (row: AgentTask) => row.status === "pending" ? "queued" : row.status;
const elapsed = (row: AgentTask) => row.started === undefined ? "" : elapsedCompact((row.ended ?? performance.now()) - row.started);
const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
const fit = (s: string, width: number) => truncateToWidth(s, Math.max(0, width), "…");
const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - visibleWidth(s)));

function taskLine(row: AgentTask, nameWidth: number, width: number, selected: boolean, theme: Theme): string {
  const title = pad(fit(row.agent, nameWidth), nameWidth);
  const time = elapsed(row);
  const spent = (row.input ?? 0) + (row.output ?? 0);
  const amount = spent ? `↓ ${tokens(spent)}${width >= 62 ? " tokens" : ""}` : "";
  const stats = [time, amount].filter(Boolean).join(" · ");
  const right = visibleWidth(stats) + nameWidth + 17 <= width ? stats : width >= 30 ? time : "";
  const task = oneLine(row.task);
  const tone = row.status === "failed" ? "error" : row.status === "completed" ? "success"
    : row.status === "aborted" ? "warning" : selected ? "text" : "muted";
  const prefix = `  ${theme.fg(tone, markers[row.status] + " " + title)}  `;
  const space = width - visibleWidth(prefix) - (right ? visibleWidth(right) + 2 : 0);
  const activity = row.status === "running" && row.activity && row.activity !== task && space >= 24
    ? ` · ${fit(row.activity, Math.floor(space / 2) - 3)}` : "";
  const detail = row.status === "running" ? task : `${statusLabel(row)} · ${oneLine(row.error || task)}`;
  const left = prefix + theme.fg(selected ? "text" : "muted", fit(detail, space - visibleWidth(activity))) +
    (activity ? theme.fg(selected ? "muted" : "dim", activity) : "");
  const line = fit(right ? pad(left, width - visibleWidth(right) - 1) + theme.fg("muted", right) : left, width);
  return selected ? theme.bg("selectedBg", pad(line, width)) : line;
}

export class TaskPanel {
  tasks = new AgentTasks();
  private ctx: ExtensionContext;
  private focusChanged: () => void;
  private redraw?: () => void;
  private selected = -1;  // -1 editor, 0 main, 1..N children
  private folded = false;
  private inspecting = false;
  private dismiss?: () => void;
  private room = false;
  private ownLine?: string;
  private fleetLine?: string;
  private restoreFleet: () => void;

  get focused(): boolean { return this.selected >= 0; }
  get visible(): boolean { return this.focused || this.tasks.active; }
  get browsing(): boolean { return this.focused || this.fleetLine !== undefined; }
  get selectedLine(): string | undefined { return this.focused ? this.ownLine : this.fleetLine; }

  constructor(ctx: ExtensionContext, focusChanged: () => void) {
    this.ctx = ctx;
    this.focusChanged = focusChanged;
    this.restoreFleet = installFleetStyle(ctx.ui, line => {
      const changed = (this.fleetLine === undefined) !== (line === undefined);
      this.fleetLine = line;
      if (changed) queueMicrotask(focusChanged);
    });
  }

  start(id: string, args: unknown): void {
    if (!this.tasks.active) this.folded = false;
    this.tasks.start(id, args, this.focused);
    if (!this.tasks.active || this.redraw) return;
    this.ctx.ui.setWidget(WIDGET, (tui) => {
      this.redraw = () => tui.requestRender();
      return {
        render: (width) => this.render(width, tui.terminal.rows),
        invalidate() {},
        dispose: () => { this.redraw = undefined; },
      };
    }, { placement: "belowEditor" });
  }

  dispose(): void {
    this.restoreFleet();
    this.dismiss?.();
    if (this.redraw) this.ctx.ui.setWidget(WIDGET, undefined);
    this.redraw = undefined;
  }

  reset(): void {
    this.dismiss?.();
    this.close();
    this.tasks = new AgentTasks();
  }

  open(): void {
    if (!this.tasks.rows.length) {
      this.ctx.ui.notify("No subagent tasks to show yet.", "info");
      return;
    }
    const first = this.tasks.rows.findIndex(row => row.status === "running");
    this.selected = first < 0 ? 1 : first + 1;
    this.focusChanged();
    this.redraw?.();
  }

  private close(): void {
    if (!this.focused) return;
    this.folded = true;
    this.selected = -1;
    this.focusChanged();
    this.redraw?.();
  }

  handleInput(data: string): boolean {
    if (this.inspecting || isKeyRelease(data)) return false;
    if (this.selected < 0) {
      if (!this.tasks.active || !this.room || !matchesKey(data, "down")) return false;
      this.open();
      return true;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) this.selected = Math.min(this.tasks.rows.length, this.selected + 1);
    else if (matchesKey(data, "up") || matchesKey(data, "k")) {
      if (this.selected === 0) this.close();
      else this.selected--;
    } else if (matchesKey(data, "home")) this.selected = 0;
    else if (matchesKey(data, "end")) this.selected = this.tasks.rows.length;
    else if (matchesKey(data, "escape") || (matchesKey(data, "enter") && this.selected === 0)) this.close();
    else if (matchesKey(data, "enter")) {
      void this.inspect().catch(error => this.ctx.ui.notify(String(error), "error"));
    } else {
      this.close();
      return false; // e.g. starting a draft or pasting belongs to Pi
    }
    this.redraw?.();
    return true;
  }

  private render(width: number, height: number): string[] {
    if (!this.visible) return [];
    this.room = height >= 8 && width >= 24;
    const focused = this.focused;
    const { rows } = this.tasks;
    const { theme } = this.ctx.ui;
    const empty = this.ctx.ui.getEditorText() === "";
    const preview = this.room && empty && !this.folded && rows.length > 1;
    const limit = focused ? Math.min(8, Math.floor(height / 2) - 2)
      : preview ? Math.min(4, Math.floor(height / 3) - 2) : 0;
    const count = Math.max(0, Math.min(rows.length, limit));
    const focus = focused ? this.selected - 1 : rows.findIndex(row => row.status === "running");
    const first = Math.max(0, Math.min(rows.length - count, focus - (focused ? count - 1 : 0)));
    const title = `${rows.length} agent task${rows.length === 1 ? "" : "s"}`;
    const hint = focused ? (width >= 60 ? "↑↓ select · Enter details · Esc back" : "↵ view · Esc")
      : this.room && empty ? (width >= 30 ? "↓ to manage" : "↓") : "";
    let header = `  ${theme.fg("accent", title)}${hint ? theme.fg("dim", ` · ${hint}`) : ""}`;
    if (rows.length === 1 && !focused) {
      header += theme.fg("muted", ` · ${rows[0].agent} · ${oneLine(rows[0].task)}`);
    } else if (rows.length > count && count > 0) {
      const range = focused || first > 0 ? `${first + 1}–${first + count} of ${rows.length}` : `↓ ${rows.length - count} more`;
      if (visibleWidth(header) + range.length + 3 <= width) header = pad(header, width - range.length - 1) + theme.fg("dim", range);
    }
    const result = [fit(header, width)];
    if (!count) return result;
    if (height >= 24) result.push("");
    const main = theme.fg("text", theme.bold("  ● main"));
    result.push(this.selected === 0 ? theme.bg("selectedBg", pad(fit(main, width), width)) : fit(main, width));
    const nameWidth = Math.min(rows.reduce((max, row) => Math.max(max, visibleWidth(row.agent)), 0), Math.floor(width / 4), 24);
    for (let i = first; i < first + count; i++) {
      result.push(taskLine(rows[i], nameWidth, width, this.selected === i + 1, theme));
    }
    const mainIndex = result.length - count - 1;
    this.ownLine = focused ? result[mainIndex + (this.selected > 0 ? this.selected - first : 0)] : undefined;
    return result;
  }

  private async inspect(): Promise<void> {
    this.inspecting = true;
    try {
      await this.ctx.ui.custom<void>((tui, theme, _keys, done) => {
        this.dismiss = done;
        let offset = 0, page = 1, lines: string[] = [], cachedWidth = -1;
        let cached: AgentTask | undefined, transcript: string[] | undefined;
        let error: string | undefined;
        return {
          render: (width) => {
            const row = this.tasks.rows[this.selected - 1];
            if (!row) return [];
            const height = Math.max(1, tui.terminal.rows);
            page = Math.max(1, height - 2);
            const title = [`${this.selected}/${this.tasks.rows.length} ${row.agent}`, statusLabel(row), elapsed(row),
              row.output !== undefined ? `↑ ${tokens(row.input ?? 0)} ↓ ${tokens(row.output)} tokens` : "", row.model].filter(Boolean).join(" · ");
            if (cached !== row || transcript !== row.transcript || error !== row.error || cachedWidth !== width) {
              const body = [row.task, row.error, ...row.transcript].filter(Boolean).join("\n\n");
              lines = wrapTextWithAnsi(body, Math.max(1, width - 2));
              cached = row; transcript = row.transcript; error = row.error; cachedWidth = width;
            }
            offset = Math.max(0, Math.min(offset, lines.length - page));
            const body = lines.slice(offset, offset + page).map(line => theme.fg("text", fit(" " + line, width)));
            if (height < 3) return body;
            const hint = ` Esc back · ↑↓ scroll · ←→ agent · ${offset + 1}–${offset + body.length}/${lines.length}`;
            return [theme.fg("accent", fit(" " + title, width)), ...body, ...Array<string>(page - body.length).fill(""),
              theme.fg("dim", fit(hint, width))];
          },
          handleInput: (data) => {
            if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { done(); return; }
            if (matchesKey(data, "up")) offset--;
            else if (matchesKey(data, "down")) offset++;
            else if (matchesKey(data, "pageUp")) offset -= page;
            else if (matchesKey(data, "pageDown")) offset += page;
            else if (matchesKey(data, "home")) offset = 0;
            else if (matchesKey(data, "end")) offset = Infinity;
            else if (matchesKey(data, "left") && this.selected > 1) { this.selected--; offset = 0; }
            else if (matchesKey(data, "right") && this.selected < this.tasks.rows.length) { this.selected++; offset = 0; }
            else return;
            tui.requestRender();
          },
          invalidate() { cachedWidth = -1; },
        };
      }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center" } });
    } finally {
      this.dismiss = undefined;
      this.inspecting = false;
      this.redraw?.();
    }
  }
}
