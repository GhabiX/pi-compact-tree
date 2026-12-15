/** Keep pi-subagents' own roster, inspector, workflow rows and key handling. */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

type UI = ExtensionContext["ui"];
const KEY = "subagent-fleet-status";

// Only restyle the known FleetView marker column. A new layout or an
// unfamiliar row (workflow, checklist, etc.) must pass through unchanged.
function style(lines: readonly string[], width: number, theme: Theme, select: (line?: string) => void): readonly string[] {
  if (lines.length < 3 || !/^  [> ] main$/u.test(stripTerminalSequences(lines[2]))) {
    select();
    if (lines.length !== 1) return lines;
    const title = lines[0].match(/\d+ active (?:agents?|jobs?)\b/u)?.[0];
    return title ? [lines[0].replace(title, theme.fg("accent", title))] : lines;
  }
  let selected: string | undefined;
  const result = lines.map((line, index) => {
    if (index < 2) return line;
    const plain = stripTerminalSequences(line);
    const match = /^(    [├└]─ |  )([> ]) (\S.*)$/u.exec(plain);
    if (!match) return line;
    const [, indent, marker, label] = match;
    if (index !== 2 && marker !== ">" && !label.includes(" · ")) return line;
    const body = indent + (index === 2 ? "● " : "○ ") + label;
    const text = index === 2 ? theme.bold(body) : body;
    if (marker !== ">") return theme.fg(index === 2 ? "text" : "muted", text);
    selected = theme.bg("selectedBg", theme.fg("text", text) + " ".repeat(Math.max(0, width - visibleWidth(body))));
    return selected;
  });
  select(selected);
  return result;
}

/** Pi shares one UI object across the session. Decorate just this named
 * factory, without looking up package paths or importing optional packages. */
export function installFleetStyle(ui: UI, select: (line?: string) => void): () => void {
  const original = ui.setWidget;
  if (!Object.getOwnPropertyDescriptor(ui, "setWidget")?.writable) return () => {};
  let active = true;
  const setWidget: UI["setWidget"] = (key, content, options) => {
    if (typeof content !== "function") return original(key, content, options);
    if (!active || key !== KEY) return original(key, content, options);
    original(key, (tui, theme) => {
      const widget = content(tui, theme);
      return {
        ...widget,
        render(width) {
          const rows = widget.render(width);
          return active ? style(rows, width, ui.theme, select) : rows;
        },
        invalidate() { widget.invalidate(); },
        dispose() {
          if (active) select();
          widget.dispose?.();
        },
      };
    }, options);
  };
  ui.setWidget = setWidget;
  return () => {
    active = false;
    if (ui.setWidget === setWidget) ui.setWidget = original;
  };
}
