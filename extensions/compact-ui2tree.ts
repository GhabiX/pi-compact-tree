/**
 * Compact process tree for Pi's terminal UI (regular and fullscreen modes),
 * plus a borderless input panel, working line, and compact footer.
 */
import type { ExtensionAPI, ExtensionContext, MessageStartEvent } from "@earendil-works/pi-coding-agent";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Container, CURSOR_MARKER, MouseRegion, Spacer, Text, stripTerminalSequences, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { showThoughts } from "./thoughts.ts";
import { type FooterSnapshot, renderFooter } from "./footer.ts";
import { ResponseRate, RATE_REFRESH_MS } from "./throughput.ts";
import { TaskPanel } from "./task-panel.ts";
import { type InputStyle, installInputStyle, inputStatusRows } from "./editor.ts";
import { BODY_ROWS, type TreeTheme, isSpawnTool, stripAnsi } from "./format.ts";
import {
  type AssistantDuck, type DuckTool, hasVisibleText, isAssistantCard,
  isDuckTool, hasThinking, thinkingSummary, toolLifecycle,
} from "./group.ts";
import {
  attachMotionScheduler, addMotionTick, armMotion, clearMotion, hasMotionScheduler,
  motionNow, type MotionSample, detachMotionScheduler, elapsedCompact, stopMotion,
  workingIndicatorFrames, WORKING_INDICATOR_INTERVAL_MS,
} from "./motion.ts";
import { fg256, spineSuccess } from "./colors.ts";
import { ProjectionCache, type ProjectionItem } from "./projection.ts";
import { FrameCoordinator, materialize, type SnapshotBlock, type SnapshotTarget } from "./snapshot.ts";
import { resetPaintQueue } from "./queue.ts";
import { fitBottom, type BottomSlice } from "./bottom-layout.ts";

const PATCH_STATE_KEY = Symbol.for("pi-compact-ui2tree/container-render-v1");
const SELF_KEY = Symbol.for("pi-compact-ui2tree/tui-self");
const SESSION_REPLACEMENTS = new Set(["reload", "new", "resume", "fork"]);

type Child = Container["children"][number];
type ContainerLayoutChild = { component: Child; height: number };
type LegacyMouseLayout = { width: number; children: ContainerLayoutChild[] };
type ChildLinesLayout = {
  width: number;
  children: Child[];
  parts: { readonly length: number; readonly [index: number]: string }[];
  lines: readonly string[];
};
type ChildEntry = { kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: ChildEntries };
type ChildEntries = { width: number; children: Child[]; entries: ChildEntry[]; height: number };
type LayoutContainer = {
  mouseLayout?: LegacyMouseLayout;
  childLines?: ChildLinesLayout | ChildEntries;
};

// Pi <= 1.5 stores Container.mouseLayout; Pi >= 1.6 stores Container.childLines.
const USES_CHILD_LINES = Object.hasOwn(new Container(), "childLines");
// Pi >= 1.11 keeps them in a class of its own that joins the lines on demand. It
// is not exported, so take it from a rendered container.
const ChildEntriesClass = (() => {
  const probe = new Container();
  probe.render(1);
  const lines = (probe as unknown as LayoutContainer).childLines;
  return lines && "entries" in lines
    ? lines.constructor as new (width: number, children: Child[], entries: ChildEntry[]) => ChildEntries : undefined;
})();

function readContainerLayout(container: Container): readonly ContainerLayoutChild[] | undefined {
  const raw = container as unknown as LayoutContainer;
  if (raw.childLines && "entries" in raw.childLines) {
    const { children, entries } = raw.childLines;
    return children.map((component, index) => {
      const entry = entries[index];
      return { component, height: entry.kind === "lines" ? entry.lines.length : entry.childLines.height };
    });
  }
  if (raw.childLines) {
    const { children, parts } = raw.childLines;
    return children.map((component, index) => ({ component, height: parts[index]?.length ?? 0 }));
  }
  return raw.mouseLayout?.children;
}

function writeContainerLayout(
  container: Container,
  width: number,
  entries: ContainerLayoutChild[],
): void {
  const raw = container as unknown as LayoutContainer;
  if (ChildEntriesClass) {
    // Only the heights matter to mouse dispatch. Blank rows keep Pi's scroll anchor
    // readable on a width change, and a native render replaces every row that differs.
    raw.childLines = new ChildEntriesClass(width, entries.map((entry) => entry.component),
      entries.map((entry) => ({ kind: "lines", lines: new Array<string>(entry.height).fill("") })));
  } else if (USES_CHILD_LINES) {
    // Store O(1) length-only parts with empty lines:
    // - dispatchMouseToChildLines reads only children[i] and parts[i].length.
    // - renderChildLines checks sameLines(realPart, parts[i]): for any height > 0,
    //   parts[i][0] is undefined !== string so it recomputes fresh lines; for all
    //   height === 0, real lines are indeed [].
    raw.childLines = {
      width,
      children: entries.map((entry) => entry.component),
      parts: entries.map((entry) => ({ length: entry.height })),
      lines: [],
    };
  } else {
    raw.mouseLayout = { width, children: entries };
  }
}

const publishedBlocks = (coordinator: FrameCoordinator) => coordinator.readBlocks();

function restoreProp(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

function unwrapTui<T extends object>(tui: T): T {
  const proto = Object.getPrototypeOf(tui);
  if (proto && proto !== Object.prototype && !Object.getOwnPropertyDescriptor(proto, SELF_KEY)) {
    Object.defineProperty(proto, SELF_KEY, { configurable: true, get() { return this; } });
  }
  return ((tui as Record<PropertyKey, unknown>)[SELF_KEY] as T | undefined) ?? tui;
}

type RootFrame = {
  container: WeakRef<Container>; coordinator: FrameCoordinator; mode: "regular" | "fullscreen";
  width: number; geometry: string; viewportTop: number; host: boolean; hostHasFrame: boolean;
  target: SnapshotTarget; overlayHeld?: boolean; interruptPending?: boolean;
  bottom?: { documentHeight: number }; sample?: MotionSample;
  drawnExpanded: boolean; toggled: readonly string[]; reprint: boolean; fullRedrawn?: boolean;
  chatChildren?: readonly Child[]; hadChatChildren?: boolean;
  adopted?: {
    history: SnapshotBlock; covered: ReadonlySet<string>; sources: ReadonlySet<string>;
    components?: ReadonlySet<Child>; nativeComponents?: ReadonlySet<Child>;
  };
};

type PatchState = {
  assistantContents: WeakSet<Container>;
  originalRender: typeof Container.prototype.render;
  wrapper: typeof Container.prototype.render;
  active: boolean;
  render: (container: Container, width: number, tick?: MotionSample) => readonly string[] | undefined;
  caches: Set<WeakRef<ProjectionCache<Child>>>;
  cacheFinalizer: FinalizationRegistry<WeakRef<ProjectionCache<Child>>>;
  cacheByContainer: WeakMap<Container, ProjectionCache<Child>>;
  rootFrames: WeakMap<Container, RootFrame>;
  roots: Set<WeakRef<RootFrame>>;
  detachRootClock?: () => void;
  styleEpoch: number;
  frameBlocks: WeakMap<object, readonly SnapshotBlock[]>;
  layoutIds: WeakMap<object, string>;
  nextLayoutId: number;
};

type PatchedContainerPrototype = typeof Container.prototype & Record<symbol, PatchState | undefined>;

type HostBoundary = {
  mode: "regular" | "fullscreen"; rawRoot?: Container; viewportTop: number; rows: number;
  host: boolean; hasFrame: boolean; previousLines?: readonly string[]; overlay: boolean;
  bottom?: { document: Container; regions: readonly Container[]; panel?: TaskPanel };
  chatContainer?: Container; heightReflow?: boolean;
};

let liveMessages = new WeakMap<object, WeakRef<object> | undefined>();
let liveToolCalls = new Map<string, { ended: boolean; owner?: WeakRef<object> }>();
const pendingTools = new Set<string>();
let steeringSubmissions = 0;
let agentSettled = true;
let readTheme: (() => TreeTheme) | undefined;
let readToolsExpanded: (() => boolean) | undefined;
let readHostAnchor: ((container?: Container) => HostBoundary | undefined) | undefined;
let frameDepth = 0;
let confirmPaint = false;
let thinkingRows = BODY_ROWS + 1;
let mutableHistory = false;
let excludedComponents: ReadonlySet<Child> | undefined;
let nativeComponents: ReadonlySet<Child> | undefined;

const resetLiveClaims = (): void => { liveMessages = new WeakMap(); liveToolCalls = new Map(); pendingTools.clear(); };

function withNative<T>(state: PatchState, fn: () => T): T {
  const active = state.active;
  state.active = false;
  try { return fn(); }
  finally { state.active = active; }
}

function isLiveMessage(component: object, message: object | undefined): boolean {
  if (!message || !liveMessages.has(message)) return false;
  const owner = liveMessages.get(message);
  if (!owner) { liveMessages.set(message, new WeakRef(component)); return true; }
  return owner.deref() === component;
}

function isLiveTool(component: object, toolCallId: string): boolean {
  const entry = liveToolCalls.get(toolCallId);
  if (!entry) return false;
  if (!entry.owner) { entry.owner = new WeakRef(component); return true; }
  return entry.owner.deref() === component;
}

// Below this height every row goes to the chat, the input and the model line. The
// choice depends on the screen alone: a row that came and went with playback
// would push the input up and down.
const STATUS_MIN_ROWS = BODY_ROWS + 4;
type FooterStatusSource = { getExtensionStatuses?: () => ReadonlyMap<string, string> } | undefined;
const snapshotFooter = (ctx: ExtensionContext, rate: ResponseRate, footerData?: FooterStatusSource): FooterSnapshot => ({
  cwd: ctx.sessionManager.getCwd(),
  home: process.env.HOME || process.env.USERPROFILE,
  model: ctx.model ? { id: ctx.model.id, reasoning: ctx.model.reasoning } : undefined,
  thinkingLevel: ctx.thinkingLevel,
  context: ctx.getContextUsage(),
  rate: rate.read() ?? null,
  statuses: footerData?.getExtensionStatuses?.(),
});

function interruptPlayback(state: PatchState): void {
  for (const ref of state.caches) ref.deref()?.interrupt();
  for (const ref of state.roots) {
    const frame = ref.deref();
    if (frame) frame.interruptPending = true;
  }
}

// A regular Pi renderer exposes the same fields captureRenderState clones.
// Read them synchronously during this draw only. Respect custom capture hooks.
function screenState(root: any) {
  if (typeof root.captureRenderState !== "function") return undefined;
  if (!Object.hasOwn(root, "captureRenderState") && Array.isArray(root.previousLines) &&
      Number.isFinite(root.previousWidth) && Number.isFinite(root.previousHeight) && Number.isFinite(root.previousViewportTop)) {
    return root;
  }
  return root.captureRenderState();
}

function installFooter(ctx: ExtensionContext, state: PatchState, redraw: boolean, rate: ResponseRate, panel?: TaskPanel): () => void {
  let dispose: (() => void) | undefined;
  ctx.ui.setFooter((tui, _theme, footerData) => {
    dispose?.();
    let input: { component: Child; style?: InputStyle } | undefined;
    let paintRoot: Container | undefined;
    let disposePaint: (() => void) | undefined;

    const syncInput = (component: Child | undefined) => {
      if (input?.component === component) return;
      input?.style?.dispose();
      input = component ? { component, style: installInputStyle(component, () => ctx.ui.theme) } : undefined;
    };

    const bindHost = (candidate?: Container) => {
      const raw = unwrapTui(tui as object) as any;
      const mode = raw.mode === "fullscreen" ? "fullscreen" : raw.mode === "regular" ? "regular" : undefined;
      if (!mode) { syncInput(undefined); return undefined; }
      const children = raw.children ?? candidate?.children;
      const hasRegions = Array.isArray(children) && children.length === 7 &&
        children.every((c: unknown) => c instanceof Container) && (children[6] as Container).children.includes(footer);
      const editorChildren = hasRegions ? (children[4] as Container).children : undefined;
      syncInput(editorChildren?.length === 1 ? editorChildren[0] : undefined);
      const targetRoot = (typeof raw.doRender === "function" ? raw : candidate && typeof (candidate as any).doRender === "function" ? candidate : undefined) as Container | undefined;
      if (targetRoot && targetRoot !== paintRoot) {
        const switchedMode = paintRoot !== undefined;
        disposePaint?.();
        paintRoot = targetRoot;
        if (switchedMode) {
          for (const ref of state.caches) ref.deref()?.resetCold();
          for (const ref of state.roots) {
            const frame = ref.deref();
            if (frame) { clearMotion(frame); frame.coordinator.dispose(); }
          }
          state.roots.clear();
          state.rootFrames = new WeakMap();
          if (mode === "regular" && typeof (targetRoot as any).resetRenderState === "function") {
            (targetRoot as any).resetRenderState();
          }
        }
        disposePaint = observePaint(targetRoot, state, () => { bindHost(); });
      }
      return { raw, mode, children, hasRegions };
    };

    const read = (container?: Container): HostBoundary | undefined => {
      const bound = bindHost(container);
      if (!bound) return undefined;
      const { raw, mode, children, hasRegions } = bound;
      const rows = raw.terminal?.rows;
      if (typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0) return undefined;

      if (mode === "fullscreen") {
        if (!hasRegions || container !== children[0]) return undefined;
        const lastDoc = (children[0] as Container).children.at(-1);
        return {
          mode: "fullscreen", rawRoot: raw as Container, viewportTop: 0, rows: Math.floor(rows),
          host: true, hasFrame: true, overlay: raw.hasOverlay?.() === true,
          chatContainer: lastDoc instanceof Container ? lastDoc : undefined,
        };
      }

      if (raw.captureRenderState && container !== raw && container !== tui && container?.children !== raw.children) return undefined;
      const captured = screenState(raw);
      const top = captured?.previousViewportTop ?? raw.previousViewportTop;
      let viewportTop = typeof top === "number" && Number.isFinite(top) ? Math.max(0, top) : 0;
      const bottom = captured && hasRegions ? { document: children[0] as Container, regions: children.slice(1) as Container[], panel } : undefined;
      const lastDoc = bottom?.document.children.at(-1);
      const widthChanged = Boolean(captured?.previousWidth && captured.previousWidth !== raw.terminal?.columns);
      const heightChanged = Boolean(captured?.previousHeight && captured.previousHeight !== rows);
      const geometryReset = Boolean(bottom && (widthChanged || (heightChanged && !process.env.TERMUX_VERSION)));
      if (geometryReset) viewportTop = 0;
      else if (bottom && heightChanged) viewportTop = Math.max(0, viewportTop + captured!.previousHeight - rows);
      return {
        mode: "regular", rawRoot: raw as Container, viewportTop, rows: Math.floor(rows),
        host: captured !== undefined, hasFrame: Boolean(captured?.previousLines.length),
        previousLines: captured?.previousLines, overlay: raw.hasOverlay?.() === true, bottom,
        chatContainer: lastDoc instanceof Container ? lastDoc : undefined,
        heightReflow: Boolean(bottom && heightChanged && !geometryReset),
      };
    };

    readHostAnchor = read;
    if (redraw) { redraw = false; tui.requestRender(true); }
    const requestRender = () => tui.requestRender();
    attachMotionScheduler(requestRender);
    let inputActive = true;
    let restoreInputObservation: (() => void) | undefined;
    const disposeInput = ctx.ui.onTerminalInput((data) => {
      restoreInputObservation?.();
      bindHost();
      const root = (paintRoot ?? unwrapTui(tui as object)) as any;
      const editor = input?.component as any;
      if (!root || root.hasOverlay?.() || !editor || editor.constructor.name !== "CustomEditor" || root.getFocusedComponent?.() !== editor) return;
      if (panel?.visible && !editor.isInPaste && !editor.isShowingAutocomplete?.() && !(editor.historyIndex >= 0) &&
          editor.getText() === "" && panel.handleInput(data)) return { consume: true };
      const restores: Array<() => void> = [];
      const observe = (key: "onEscape" | "onSubmit", after: (args: unknown[], result: unknown, before: number) => void) => {
        const original = editor[key];
        if (typeof original !== "function") return;
        const descriptor = Object.getOwnPropertyDescriptor(editor, key);
        const wrapped = function (this: unknown, ...args: unknown[]) {
          const before = steeringSubmissions;
          const result = original.apply(this, args);
          after(args, result, before);
          return result;
        };
        editor[key] = wrapped;
        restores.push(() => { if (editor[key] === wrapped) restoreProp(editor, key, descriptor); });
      };
      const interrupt = () => { if (inputActive) { interruptPlayback(state); requestRender(); } };
      observe("onEscape", () => { if (!root.hasOverlay?.()) interrupt(); });
      observe("onSubmit", (args, result, before) => {
        const text = String(args[0] ?? "").trim();
        if (!text || text.startsWith("/") || text.startsWith("!")) return;
        Promise.resolve(result).then(() => { if (steeringSubmissions !== before) interrupt(); }, () => {});
      });
      const restore = () => { for (const apply of restores) apply(); };
      restoreInputObservation = restore;
      queueMicrotask(restore);
    });

    // The native working indicator drives live renders. After the stream
    // closes, keep refreshing just until the one-second window empties.
    let tailTimer: ReturnType<typeof setInterval> | undefined;
    const stopTail = () => {
      if (tailTimer !== undefined) clearInterval(tailTimer);
      tailTimer = undefined;
    };
    const footer = {
      render(width: number) {
        bindHost();
        const screenRows = (unwrapTui(tui as object) as any).terminal?.rows;
        const snapshot = snapshotFooter(ctx, rate, screenRows < STATUS_MIN_ROWS ? undefined : footerData);
        if (!rate.draining) stopTail();
        else tailTimer ??= setInterval(() => {
          if (!rate.draining || !rate.read()) stopTail();
          requestRender();
        }, RATE_REFRESH_MS);
        return renderFooter(snapshot, width, ctx.ui.theme);
      },
      invalidate() { bindHost(); },
      dispose() {
        stopTail();
        if (readHostAnchor === read) readHostAnchor = undefined;
        detachMotionScheduler(requestRender);
        inputActive = false;
        disposeInput();
        restoreInputObservation?.();
        syncInput(undefined);
        disposePaint?.();
      },
    };
    bindHost();
    dispose = () => footer.dispose();
    return footer;
  });
  return () => dispose?.();
}

function observePaint(container: Container, state: PatchState, beforeRender?: () => void): () => void {
  const root = container as any;
  const prior = Object.getOwnPropertyDescriptor(root, "doRender"), original = root.doRender;
  const priorInvalidate = Object.getOwnPropertyDescriptor(root, "invalidate"), invalidate = root.invalidate;
  let active = true;
  function invalidated(this: any, ...args: unknown[]) {
    if (active) { state.styleEpoch += 1; beforeRender?.(); }
    return invalidate.apply(this, args);
  }
  function wrapped(this: any, ...args: unknown[]) {
    if (active) {
      beforeRender?.();
      const priorFrame = state.rootFrames.get(container);
      const chat = (this.children?.[0] as Container | undefined)?.children?.at(-1);
      if (this.mode === "regular" && !this.hasOverlay?.() && priorFrame && chat instanceof Container &&
          priorFrame.chatChildren && chat.children !== priorFrame.chatChildren && priorFrame.hadChatChildren &&
          (this.previousViewportTop > 0 || (this.previousHeight > 0 && this.previousHeight !== this.terminal?.rows)) &&
          this.previousLines?.length && typeof this.resetRenderState === "function") {
        this.resetRenderState();
      }
    }
    const result = original.apply(this, args);
    if (!active || this.stopped || this.hasOverlay?.()) return result;
    const frame = state.rootFrames.get(container);
    if (!frame) return result;

    const runs = frame.coordinator.readPaintRuns();
    if (!frame.reprint && !frame.coordinator.hasDeferred && !runs.some((run) => run.blocks.some((b) => b.paint?.length))) {
      frame.fullRedrawn = false;
      return result;
    }

    if (this.mode === "fullscreen") {
      // Use the completed layout, not the semantic publication, as the viewport
      // oracle. Search/selection/flashes can still alter its final screen bytes.
      const document = frame.container.deref();
      const find = (box: any): any => !box ? undefined : box.component === document ? box :
        box.children?.map(find).find(Boolean);
      const box = find(this.currentLayout?.root);
      if (!box) return result;
      let parent = box, scroll: any;
      while (parent) { if (parent.scrollView) { scroll = parent.scrollView; break; } parent = parent.parent; }
      const screen = this.getScreenLines();
      let resume = false;
      for (const run of runs) {
        let at = run.offset;
        for (const block of run.blocks) {
          for (const span of block.paint ?? []) {
            if ((span.settled && block.phase !== "stable") || span.to <= span.from || span.to > block.rows.length) continue;
            const from = box.rect.y + at + span.from - (box.lineOffset ?? 0), to = from + span.to - span.from;
            const visible = from >= box.clip.y && to <= box.clip.y + box.clip.height && from >= 0 && to <= screen.length;
            const matches = visible && block.rows.slice(span.from, span.to).every((row, index) => {
              const text = hostText(row);
              // Native scrollbars may occupy trailing padding, never body glyphs.
              return text === hostText(sliceByColumn(screen[from + index] ?? "", box.rect.x, visibleWidth(text)));
            });
            for (const ref of state.caches) {
              const cache = ref.deref();
              if (matches) resume = cache?.acknowledge(span.id, span.text) === true || resume;
              else if (!visible && scroll?.isFollowingEnd === false)
                resume = cache?.buffer(span.id, span.text) === true || resume;
            }
          }
          at += block.rows.length;
        }
      }
      if (resume) this.requestRender();
      return result;
    }

    const painted = screenState(this);
    if (!painted || painted.previousWidth !== frame.width || painted.previousHeight !== this.terminal.rows) return result;
    const minPaintedRow = frame.fullRedrawn ? 0 : painted.previousViewportTop;
    frame.fullRedrawn = false;
    let resume = false;
    for (const run of runs) {
      let at = run.offset;
      for (const block of run.blocks) {
        if (block.paint?.length) {
          for (const span of block.paint) {
            if (span.settled && block.phase !== "stable") continue;
            if (span.to <= span.from || span.to > block.rows.length ||
                at + span.from < minPaintedRow ||
                at + span.to > painted.previousViewportTop + painted.previousHeight) continue;
            const matches = block.rows.slice(span.from, span.to).every((row, index) =>
              hostText(row) === hostText(painted.previousLines[at + span.from + index] ?? ""));
            if (matches) for (const ref of state.caches) resume = ref.deref()?.acknowledge(span.id, span.text) === true || resume;
          }
        }
        at += block.rows.length;
      }
    }
    for (const id of frame.coordinator.readFrozen()) {
      for (const ref of state.caches) resume = ref.deref()?.release(id) === true || resume;
    }
    if (frame.reprint) { frame.reprint = false; this.requestRender(true); return result; }
    if (resume) this.requestRender();
    return result;
  }
  Object.defineProperty(root, "doRender", { configurable: true, writable: true, value: wrapped });
  Object.defineProperty(root, "invalidate", { configurable: true, writable: true, value: invalidated });
  return () => {
    active = false;
    if (root.invalidate === invalidated) restoreProp(root, "invalidate", priorInvalidate);
    if (root.doRender === wrapped) restoreProp(root, "doRender", prior);
  };
}

const hasToolCall = (message: { content?: Array<{ type: string }> } | undefined): boolean =>
  Boolean(message?.content?.some((block) => block.type === "toolCall" || block.type === "tool_use"));

const providerErrorDuck = (text: string): DuckTool => ({
  toolName: "provider_error", args: { text }, result: { isError: true, content: [] },
});

function assistantErrorLine(message: AssistantDuck["lastMessage"]): string | undefined {
  if (message?.stopReason !== "error") return undefined;
  const detail = message.errorMessage?.trim() || "Unknown error";
  return detail.startsWith("Error:") ? detail : `Error: ${detail}`;
}

function assistantThinkingCard(card: AssistantDuck): DuckTool | "hidden" | undefined {
  const errorText = assistantErrorLine(card.lastMessage), stopReason = card.lastMessage?.stopReason;
  const nativeDiagnostic = stopReason === "length" || (stopReason === "aborted" && !hasToolCall(card.lastMessage));
  const nativeContent = hasVisibleText(card.lastMessage) || nativeDiagnostic;
  const firstContent = card.lastMessage?.content?.find((block) =>
    (block.type === "thinking" && String(block.thinking ?? "").trim()) ||
    (block.type === "text" && String(block.text ?? "").trim()));
  const nativePlacement = firstContent?.type === "text" ? ("before" as const) : ("after" as const);
  if (!hasThinking(card.lastMessage)) {
    if (errorText && hasToolCall(card.lastMessage)) {
      return { ...providerErrorDuck(errorText), ...(hasVisibleText(card.lastMessage) ? { nativePlacement } : {}) };
    }
    if (errorText && !hasVisibleText(card.lastMessage)) return providerErrorDuck(errorText);
    return !hasVisibleText(card.lastMessage) && hasToolCall(card.lastMessage) ? "hidden" : undefined;
  }
  const isThinking = card.isStreaming && card.lastMessage?.content?.at(-1)?.type === "thinking";
  const thinking: DuckTool = {
    toolName: "thinking", playbackSource: isLiveMessage(card, card.lastMessage),
    playbackEnded: card.isStreaming === false, ...(nativeContent ? { nativePlacement } : {}),
    args: isThinking ? {} : { thinking: thinkingSummary(card.lastMessage) },
    isStreaming: isThinking, lastMessage: card.lastMessage,
  };
  if (errorText && (!nativeContent || hasToolCall(card.lastMessage))) thinking.companions = [providerErrorDuck(errorText)];
  return thinking;
}

const renderNative = (component: Component, width: number, state: PatchState): readonly string[] =>
  nativeComponents?.has(component) ? withNative(state, () => component.render(width)) : component.render(width);

function renderAssistantContent(children: Container["children"], width: number): string[] {
  const lines: string[] = [];
  let spaced = false;
  for (const child of children) {
    if (child instanceof MouseRegion) continue;
    if (child instanceof Spacer) { spaced = true; continue; }
    const rows = child.render(width);
    if (!rows.length) continue;
    if (spaced) lines.push("");
    for (const row of rows) lines.push(row);
    spaced = false;
  }
  return lines;
}

function textOf(value: unknown): string | undefined {
  if (!(value instanceof Text)) return undefined;
  const raw = (value as unknown as { text?: unknown }).text;
  return typeof raw === "string" ? stripAnsi(raw).replace(/\s+/gu, " ").trim() : undefined;
}

function cacheMissCard(value: unknown): DuckTool | undefined {
  const text = textOf(value);
  return text && text.startsWith("Cache miss") && text.includes("tokens re-billed")
    ? { toolName: "cache_miss", args: { text }, result: { isError: false, content: [] } } : undefined;
}

function chatErrorCard(value: unknown): DuckTool | undefined {
  const text = textOf(value);
  return text && /^Error: \S/u.test(text) ? providerErrorDuck(text) : undefined;
}

function manualBashCard(value: unknown): DuckTool | undefined {
  const bash = value as Record<string, unknown>;
  if (typeof bash?.getCommand !== "function" || typeof bash.appendOutput !== "function" ||
      typeof bash.setComplete !== "function" || typeof bash.setExpanded !== "function") return undefined;
  if (bash.status === "error" || bash.status === "cancelled" ||
      bash.truncationResult !== undefined || bash.fullOutputPath !== undefined) return undefined;
  const output = typeof bash.getOutput === "function" ? String((bash.getOutput as () => unknown)()) : undefined;
  return {
    toolName: "bash", args: { command: String((bash.getCommand as () => unknown)()) },
    isPartial: bash.status === "running",
    result: { isError: false, content: output === undefined ? [] : [{ type: "text", text: output }] },
  };
}

function projectComponent(component: Child): ProjectionItem {
  if (nativeComponents?.has(component)) return undefined;
  if (component instanceof Spacer) return "spacer";
  const item = cacheMissCard(component) ?? chatErrorCard(component) ??
    (isAssistantCard(component) ? assistantThinkingCard(component) : undefined) ?? manualBashCard(component);
  if (item !== undefined) return item;
  if (isDuckTool(component) && !isSpawnTool(component.toolName) &&
      typeof component.setExpanded === "function" &&
      typeof (component as unknown as { updateResult?: unknown }).updateResult === "function") {
    if (toolLifecycle(component) === "queued") return "hidden";
    const tool = component as DuckTool & { toolCallId?: string; argsComplete?: boolean };
    return {
      ...component, playbackSource: tool.toolCallId !== undefined && isLiveTool(tool, tool.toolCallId),
      playbackEnded: tool.argsComplete === true || tool.executionStarted === true ||
        (tool.toolCallId !== undefined && liveToolCalls.get(tool.toolCallId)?.ended === true),
    };
  }
  return undefined;
}

function layoutId(state: PatchState, component: object): string {
  let id = state.layoutIds.get(component);
  if (!id) { id = `component:${++state.nextLayoutId}`; state.layoutIds.set(component, id); }
  return id;
}

function nativeBlocks(state: PatchState, component: object, rows: readonly string[]): readonly SnapshotBlock[] {
  const nested = state.frameBlocks.get(component);
  if (nested) {
    if (nested.some((block) => block.cold)) return nested;
    let cursor = 0;
    const same = nested.every((block) => block.rows.every((row) => row === rows[cursor++]));
    if (same && cursor === rows.length) return nested;
  }
  const id = layoutId(state, component);
  return [{ id, kind: "native", rows, shape: id }];
}

const blockTarget = (blocks: readonly SnapshotBlock[]): SnapshotTarget => ({ blocks });

function findBlockIndexFromEnd(blocks: readonly SnapshotBlock[], id: string): number {
  for (let i = blocks.length - 1; i >= 0; i -= 1) if (blocks[i].id === id) return i;
  return -1;
}

function findBlockFromEnd<T extends SnapshotBlock>(blocks: readonly T[], id: string): T | undefined {
  const index = findBlockIndexFromEnd(blocks, id);
  return index >= 0 ? blocks[index] : undefined;
}

export const hostRow = (row: string): string =>
  row.replace(/[\u0e33\u0eb3]/gu, (c) => (c === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2")).replaceAll("\t", "   ");

export const hostText = (row: string): string => stripTerminalSequences(hostRow(row)).trimEnd();

const OSC133_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/u;
const sameHostRow = (row: string, printed: string): boolean => {
  const normalized = hostRow(row);
  return normalized === printed || normalized.replace(OSC133_PREFIX, "") === printed.replace(OSC133_PREFIX, "");
};

const unresetHostRow = (row: string): string => {
  const reset = "\x1b[0m\x1b]8;;\x07";
  return row.endsWith(reset) ? row.slice(0, -reset.length) : row;
};

function adoptHostHistory(blocks: readonly SnapshotBlock[], hostRows: readonly string[], id: string) {
  const rows = hostRows.map(unresetHostRow);
  let end = rows.length, firstTail = blocks.length;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block.kind !== "native" || block.rows.length > end ||
        block.rows.some((row, offset) => !sameHostRow(row, rows[end - block.rows.length + offset]))) break;
    end -= block.rows.length;
    firstTail = index;
  }
  const initial = blocks.slice(0, firstTail);
  const covered = new Set(initial.map((b) => b.id)), sources = new Set(initial.flatMap((b) => b.sources ?? []));
  const history: SnapshotBlock = { id: `${id}/adopted-history`, kind: "native", rows: rows.slice(0, end), shape: "adopted-history", sources: [...sources] };
  return { history, covered, sources };
}

function adoptedBlocks(adopted: NonNullable<RootFrame["adopted"]>, blocks: readonly SnapshotBlock[]): readonly SnapshotBlock[] {
  return [
    adopted.history,
    ...blocks.filter((b) => adopted.components
      ? b.kind !== "native" || !adopted.covered.has(b.id)
      : !adopted.covered.has(b.id) && !b.sources?.some((s) => adopted.sources.has(s))),
  ];
}

function printedDocument(state: PatchState, document: Container, hostRows: readonly string[], height: number, boundary: number, width: number) {
  let rows = hostRows.slice(0, height).map(unresetHostRow);
  const covered = new Set<string>(), components = new Set<Child>(), live = new Set<Child>();
  const nativeRows = withNative(state, () => state.originalRender.call(document, width));
  let retained = rows.length, liveStart = rows.length;
  const visit = (parent: Container, start: number, collect: boolean) => {
    const layout = readContainerLayout(parent);
    let at = start;
    for (const entry of layout ?? []) {
      const end = at + entry.height;
      const same = entry.height > 0 && end <= retained && end <= nativeRows.length &&
        nativeRows.slice(at, end).every((row, index) => sameHostRow(row, rows[at + index]));
      if (same && collect) {
        if (at >= liveStart && entry.component.constructor !== Container) live.add(entry.component);
        else if (end <= liveStart) { components.add(entry.component); covered.add(layoutId(state, entry.component)); }
      }
      if (!collect && same && at >= boundary && entry.component.constructor !== Container && projectComponent(entry.component) === undefined) {
        liveStart = Math.min(liveStart, at);
      }
      if (!collect && entry.height && !same && at >= boundary && at < retained) retained = at;
      else if (entry.component.constructor === Container && at < retained) visit(entry.component as Container, at, collect);
      at = end;
    }
  };
  visit(document, 0, false);
  rows = rows.slice(0, retained);
  liveStart = Math.min(liveStart, retained);
  visit(document, 0, true);
  rows = rows.slice(0, liveStart);
  return { rows, covered, components, nativeComponents: live.size ? live : undefined };
}

const adoptPrintedDocument = (printed: ReturnType<typeof printedDocument>, id: string) => ({
  history: { id: `${id}/adopted-history`, kind: "native" as const, rows: printed.rows, shape: "adopted-history" },
  covered: printed.covered, sources: new Set<string>(), components: printed.components, nativeComponents: printed.nativeComponents,
});

type BottomFrame = { blocks: readonly SnapshotBlock[]; slices: BottomSlice[]; document: Container; regions: readonly Container[] };

function previousDocumentHeight(container: Container, boundary: NonNullable<HostBoundary["bottom"]>, hostRows?: readonly string[]): number | undefined {
  const nativeLayout = readContainerLayout(container);
  const nativeBottom = boundary.regions.map((r) => nativeLayout?.find((e) => e.component === r));
  if (hostRows?.length && nativeBottom.every((e) => e !== undefined)) {
    return hostRows.length - nativeBottom.reduce((h, e) => h + e!.height, 0);
  }
  return nativeLayout?.find((e) => e.component === boundary.document)?.height;
}

function isComponentSettled(c: Component): boolean {
  if (isAssistantCard(c)) return c.isStreaming === false;
  if ((c as { status?: unknown })?.status === "running") return false;
  if (isDuckTool(c)) return toolLifecycle(c) !== "queued" && toolLifecycle(c) !== "running";
  const rec = c as unknown as { children?: unknown; child?: unknown };
  if (Array.isArray(rec.children)) return (rec.children as Component[]).every(isComponentSettled);
  if (rec.child && typeof rec.child === "object" && typeof (rec.child as Component).render === "function") {
    return isComponentSettled(rec.child as Component);
  }
  return true;
}

function prepareBottom(
  state: PatchState, boundary: NonNullable<HostBoundary["bottom"]>, width: number, height: number,
  held: readonly SnapshotBlock[] = [], heldViewportTop?: number,
): BottomFrame {
  // A playback receipt covers the whole Thinking window. Size that window
  // before rendering it so its first row can never hide above the viewport.
  const nativeRows = boundary.regions.map((r) => state.originalRender.call(r, width));
  const statusRows = inputStatusRows(boundary.regions[3].children[0]);
  const panelHeight = Math.min(nativeRows[3].length, statusRows + 3) + nativeRows[5].length + Math.min(1, nativeRows[0].length);
  thinkingRows = Math.min(BODY_ROWS + 1, Math.max(1, height - panelHeight));
  const documentBlocks = documentFrame(boundary.document, width, state);
  let playback: SnapshotBlock | undefined;
  if (confirmPaint) {
    const hasUnbufferedPaint = (b: SnapshotBlock) =>
      Boolean(b.paint?.some((span) => ![...state.caches].some((ref) => ref.deref()?.isBufferedSpan(span.id, span.text) === true)));
    for (let i = 0; i < documentBlocks.length; i += 1) {
      const b = documentBlocks[i];
      if (!b.cold && (b.playback || hasUnbufferedPaint(b))) { playback = b; break; }
    }
  }
  const activePlayback = confirmPaint && [...state.caches].some((ref) => ref.deref()?.hasActivePlayback?.() === true);
  const heldBoundary = findBlockIndexFromEnd(held, layoutId(state, boundary.regions[0]));
  const heldHeight = heldViewportTop === undefined ? 0 : Math.max(0,
    held.slice(0, heldBoundary).reduce((sum, b) => sum + b.rows.length, 0) - heldViewportTop);
  const activePlaybackHeight = activePlayback && height >= BODY_ROWS + 4 ? BODY_ROWS + 2 : 0;
  const playbackHeight = playback
    ? Math.max(playback.paintReserve ?? playback.rows.length, findBlockFromEnd(held, playback.id)?.rows.length ?? 0)
    : activePlaybackHeight;
  // A long playback block can scroll above the viewport. Keep space for
  // the working line, three input rows and the footer while it does.
  const reserve = Math.min(Math.max(Math.min(playbackHeight, height - panelHeight), heldHeight),
    Math.max(0, height - (statusRows ? 3 : 2)));
  const selected = boundary.panel?.selectedLine;
  const slices = fitBottom(nativeRows, height - reserve, CURSOR_MARKER, statusRows,
    selected ? nativeRows[4].indexOf(selected) : -1);
  let admitted = documentBlocks;
  if (confirmPaint && playback) {
    const front = documentBlocks.lastIndexOf(playback);
    const budget = height - slices.reduce((sum, s) => sum + s.rows.length, 0);
    let used = 0, end = front;
    for (; end < documentBlocks.length; end++) {
      const block = documentBlocks[end];
      const cost = Math.max(block.paintReserve ?? block.rows.length, findBlockFromEnd(held, block.id)?.rows.length ?? 0);
      if (end > front && used + cost > budget) break;
      used += cost;
    }
    admitted = documentBlocks.slice(0, end);
  }
  const blocks = admitted.concat(boundary.regions.map((r, i) => {
    const id = layoutId(state, r);
    return { id, kind: "native" as const, rows: slices[i].rows, shape: id };
  }));
  return { ...boundary, blocks, slices };
}

function retainHeightReflow(container: Container, state: PatchState, frame: RootFrame, bottom: BottomFrame, viewport: HostBoundary, now: number): void {
  const held = publishedBlocks(frame.coordinator);
  const firstBottom = findBlockIndexFromEnd(held, layoutId(state, bottom.regions[0]));
  let cursor = 0;
  const document = held.slice(0, firstBottom).map((block) => {
    if (block.cold) { cursor += block.rows.length; return block; }
    return {
      ...block,
      rows: block.rows.map((row) => {
        const index = cursor++;
        const printed = index < viewport.viewportTop ? viewport.previousLines?.[index] : undefined;
        if (printed === undefined) return row;
        const retained = unresetHostRow(printed);
        return sameHostRow(row, retained) ? row : retained;
      }),
    };
  });
  if (cursor < viewport.viewportTop) {
    const id = `${layoutId(state, container)}/frozen-layout`;
    const tail = document.at(-1)?.id === id ? document.pop()!.rows : [];
    document.push({ id, kind: "native", shape: id, rows: [...tail, ...viewport.previousLines!.slice(cursor, viewport.viewportTop).map(unresetHostRow)] });
  }
  frame.coordinator.onGeometryChange();
  frame.coordinator.stage(blockTarget([...document, ...bottom.blocks.slice(-bottom.regions.length)]), now);
  frame.coordinator.commit();
  frame.coordinator.observeAvailableBoundary(viewport.viewportTop);
}

function hostRows(frame: RootFrame, at = 0, padding = 0): readonly string[] {
  const rows = frame.coordinator.readRows(at, padding);
  // Pre-1.6 renderers and non-Pi callers may mutate the returned array.
  return USES_CHILD_LINES && frame.host ? rows : rows.slice();
}

function placeBottom(container: Container, state: PatchState, frame: RootFrame, bottom: BottomFrame, viewport: HostBoundary, width: number): readonly string[] {
  const blocks = publishedBlocks(frame.coordinator);
  const firstBottom = findBlockIndexFromEnd(blocks, layoutId(state, bottom.regions[0]));
  const native = blocks.slice(firstBottom);
  const rows = bottom.regions.map((r) => native.find((b) => b.id === layoutId(state, r))!.rows);
  const bottomHeight = rows.reduce((sum, part) => sum + part.length, 0);
  const documentHeight = frame.coordinator.publishedHeight - bottomHeight;
  const padding = Math.max(0, viewport.viewportTop + viewport.rows - documentHeight - bottomHeight);
  const mouseChildren: { component: Component; height: number }[] = [{ component: bottom.document, height: documentHeight }];
  if (padding) mouseChildren.push({ component: { render: () => [], invalidate() {} }, height: padding });
  for (let i = 0; i < bottom.regions.length; i += 1) {
    const region = bottom.regions[i], slice = bottom.slices[i];
    mouseChildren.push({
      component: slice.rows.length === slice.sourceHeight ? region : {
        render: () => [...rows[i]], invalidate() {},
        handleMouse: (event) => region.handleMouse({
          ...event,
          y: event.y < (slice.prefix ?? 0) ? event.y : event.y - (slice.prefix ?? 0) + slice.start,
          height: slice.sourceHeight,
        }),
      },
      height: rows[i].length,
    });
  }
  writeContainerLayout(container, width, mouseChildren);
  frame.bottom = { documentHeight };
  return hostRows(frame, firstBottom, padding);
}

function disposeProjectionCaches(state: PatchState): void {
  for (const ref of state.caches) { ref.deref()?.dispose(); state.cacheFinalizer.unregister(ref); }
  state.caches.clear();
  state.cacheByContainer = new WeakMap();
  for (const ref of state.roots) {
    const frame = ref.deref();
    if (frame) { frame.coordinator.dispose(); clearMotion(frame); }
  }
  state.roots = new Set();
  state.rootFrames = new WeakMap();
}

function nativeBoundary(container: Container, width: number, state: PatchState): SnapshotBlock[] {
  const frames = container.children.map((c) => projectComponent(c) === "hidden" ? [] : frameOf(c, width, state));
  writeContainerLayout(
    container,
    width,
    container.children.map((component, i) => {
      const childCache = component instanceof Container ? state.cacheByContainer.get(component) : undefined;
      const cachedRows = frames[i].length > 0 && frames[i] === state.frameBlocks.get(component) ? childCache?.committedRows : undefined;
      return { component, height: cachedRows ?? frames[i].reduce((sum, b) => sum + b.rows.length, 0) };
    }),
  );
  if (frames.length === 3) return frames[0].concat(frames[1], frames[2]);
  let totalLen = 0;
  for (let i = 0; i < frames.length; i += 1) totalLen += frames[i].length;
  const out = new Array<SnapshotBlock>(totalLen);
  let k = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const part = frames[i];
    for (let j = 0; j < part.length; j += 1) out[k++] = part[j];
  }
  return out;
}

// The stock document only lays out plain header, resources and chat containers.
// Each section already owns its subtree. Observing them again from here would
// re-walk the full transcript whenever chat.addChild fires.
function documentFrame(document: Container, width: number, state: PatchState): readonly SnapshotBlock[] {
  if (state.cacheByContainer.has(document) || document.render !== state.wrapper || document.children.length !== 3 ||
      !document.children.every((c) => Object.getPrototypeOf(c) === Container.prototype && c.render === state.wrapper && projectComponent(c) === undefined)) {
    return frameOf(document, width, state);
  }
  layoutId(state, document);
  const blocks = nativeBoundary(document, width, state);
  state.frameBlocks.set(document, blocks);
  return blocks;
}

function renderChildren(container: Container, width: number, state: PatchState): readonly SnapshotBlock[] {
  const children = container.children, expanded = readToolsExpanded?.() === true;
  let cache = state.cacheByContainer.get(container);
  if (!cache || cache.isDisposed) {
    cache = new ProjectionCache<Child>(confirmPaint ? (source) => layoutId(state, source) : undefined);
    state.cacheByContainer.set(container, cache);
    const ref = new WeakRef(cache);
    state.caches.add(ref);
    state.cacheFinalizer.register(cache, ref, ref);
  }
  const projected = cache.prepare(children, width, {
    classify: projectComponent,
    prose: (c) => isAssistantCard(c) && isLiveMessage(c, c.lastMessage) ? { ended: c.isStreaming === false } : undefined,
    agentSettled, mutableHistory,
    settled: isComponentSettled,
    renderNative: (c, w) => renderNative(c, w, state),
    renderFallback: (_children, currentWidth, reason) => {
      if (reason === "native-boundary") {
        return nativeBoundary(container, currentWidth, state);
      }
      const rows = withNative(state, () => state.originalRender.call(container, currentWidth));
      const mouseChildren = readContainerLayout(container) ?? [];
      let cursor = 0;
      return mouseChildren.map(({ component, height }) => {
        const id = layoutId(state, component);
        cursor += height;
        return { id, kind: "native" as const, rows: rows.slice(cursor - height, cursor), shape: id };
      });
    },
    layoutId: layoutId(state, container),
    nativeBlocks: (c, r) => nativeBlocks(state, c, r),
    excludedComponents, confirmPaint, thinkingRows, theme: readTheme?.(), expanded, styleEpoch: state.styleEpoch,
  });
  return projected.blocks ?? [];
}

function nativeContainerRows(container: Container, width: number, state: PatchState): readonly string[] | undefined {
  if (container instanceof UserMessageComponent || nativeComponents?.has(container)) {
    return withNative(state, () => state.originalRender.call(container, width));
  }
  if (state.assistantContents.has(container)) return renderAssistantContent(container.children, width);
  if (isAssistantCard(container)) {
    state.assistantContents.add((container as unknown as { contentContainer: Container }).contentContainer);
    return state.originalRender.call(container, width);
  }
  return undefined;
}

function frameOf(component: Child, width: number, state: PatchState): readonly SnapshotBlock[] {
  if (component.render === state.wrapper) return containerFrame(component as Container, width, state);
  const id = layoutId(state, component);
  return [{ id, kind: "native", rows: renderNative(component, width, state), shape: id }];
}

function containerFrame(container: Container, width: number, state: PatchState): readonly SnapshotBlock[] {
  const rows = nativeContainerRows(container, width, state);
  if (rows) {
    const id = layoutId(state, container);
    return [{ id, kind: "native", rows, shape: id }];
  }
  const blocks = renderChildren(container, width, state);
  state.frameBlocks.set(container, blocks);
  return blocks;
}

function renderPatched(container: Container, width: number, state: PatchState, tick?: MotionSample): readonly string[] {
  const rootFrame = frameDepth === 0;
  if (rootFrame && tick === undefined) {
    const pending = state.rootFrames.get(container);
    if (pending?.sample) { tick = pending.sample; pending.sample = undefined; }
  }
  const viewport = rootFrame ? readHostAnchor?.(container) : undefined;
  const chatContainer = viewport?.chatContainer;
  let applyChatClear = false;

  if (rootFrame) {
    const previous = state.rootFrames.get(container);
    confirmPaint = viewport?.host === true;
    mutableHistory = viewport?.mode === "fullscreen";
    const chatCleared = Boolean(previous && chatContainer && previous.chatChildren &&
      chatContainer.children !== previous.chatChildren && previous.hadChatChildren);
    const resets = previous && !viewport?.heightReflow && (
      previous.geometry !== JSON.stringify([width, viewport?.rows]) ||
      previous.mode !== (viewport?.mode ?? "regular") ||
      (viewport?.host && (!viewport.hasFrame || viewport.viewportTop < previous.viewportTop))
    );
    applyChatClear = chatCleared && !viewport?.overlay;
    if (applyChatClear && agentSettled) resetLiveClaims();
    if (applyChatClear && chatContainer) {
      const cache = state.cacheByContainer.get(chatContainer);
      if (cache) { cache.dispose(); state.cacheByContainer.delete(chatContainer); }
    }
    if (resets || applyChatClear || (viewport?.heightReflow && [...state.caches].some((ref) =>
      ref.deref()?.read().blocks?.some((block) => block.playback || block.paint?.length)))) {
      for (const ref of state.caches) ref.deref()?.resetCold();
    }
    if ((resets || applyChatClear) && previous?.adopted?.nativeComponents) {
      for (const cache of state.caches) cache.deref()?.invalidate();
    }
    excludedComponents = resets || applyChatClear ? undefined : previous?.adopted?.components;
    nativeComponents = resets || applyChatClear ? undefined : previous?.adopted?.nativeComponents;
  }

  const priorFrame = state.rootFrames.get(container);
  const priorDocumentHeight = !priorFrame && viewport?.bottom
    ? previousDocumentHeight(container, viewport.bottom, viewport.previousLines) : undefined;
  const printed = viewport?.bottom && viewport.host && viewport.viewportTop > 0 && viewport.previousLines?.length &&
    !priorFrame && priorDocumentHeight !== undefined
    ? printedDocument(state, viewport.bottom.document, viewport.previousLines, Math.max(viewport.viewportTop, priorDocumentHeight), viewport.viewportTop, width)
    : undefined;
  if (printed) {
    excludedComponents = printed.components;
    nativeComponents = printed.nativeComponents;
    if (nativeComponents) for (const cache of state.caches) cache.deref()?.invalidate();
  }

  frameDepth += 1;
  try {
    if (rootFrame) state.frameBlocks = new WeakMap();
    if (!rootFrame) return materialize(containerFrame(container, width, state));

    const bottom = viewport?.bottom && prepareBottom(
      state, viewport.bottom, width, viewport.rows,
      priorFrame && publishedBlocks(priorFrame.coordinator),
      viewport.overlay ? viewport.viewportTop : undefined,
    );
    const blocks = bottom?.blocks ?? (viewport?.mode === "fullscreen"
      ? documentFrame(container, width, state) : containerFrame(container, width, state));
    const now = tick?.now ?? motionNow(), viewportTop = viewport?.viewportTop ?? 0, mode = viewport?.mode ?? "regular";
    const geometry = JSON.stringify([width, viewport?.rows]);
    let frame = state.rootFrames.get(container);
    const hostReset = frame && viewport?.host && ((frame.hostHasFrame && !viewport.hasFrame) || viewportTop < frame.viewportTop);
    const resetFrame = Boolean((frame && (frame.geometry !== geometry || frame.mode !== mode || hostReset)) || applyChatClear);
    let target = blockTarget(blocks);

    if (!frame) {
      const coordinator = new FrameCoordinator();
      const adopted = mode === "regular" && viewport?.host && viewportTop > 0 && viewport.previousLines?.length
        ? printed ? adoptPrintedDocument(printed, layoutId(state, container)) : adoptHostHistory(blocks, viewport.previousLines, layoutId(state, container))
        : undefined;
      if (adopted) target = blockTarget(adoptedBlocks(adopted, blocks));
      coordinator.register(target);
      coordinator.publish();
      coordinator.observeAvailableBoundary(viewportTop);
      frame = {
        container: new WeakRef(container), coordinator, mode, width, geometry, viewportTop,
        host: viewport?.host === true, hostHasFrame: viewport?.hasFrame === true, target, adopted,
        overlayHeld: viewport?.overlay === true, drawnExpanded: readToolsExpanded?.() === true, toggled: [], reprint: false,
        fullRedrawn: viewport?.host === true && !viewport.hasFrame,
        chatChildren: chatContainer?.children, hadChatChildren: (chatContainer?.children.length ?? 0) > 0,
      };
      state.rootFrames.set(container, frame);
      if (viewport?.rawRoot && viewport.rawRoot !== container) state.rootFrames.set(viewport.rawRoot, frame);
      state.roots.add(new WeakRef(frame));
    } else {
      const coordinator = frame.coordinator;
      if (viewport?.rawRoot && viewport.rawRoot !== container) state.rootFrames.set(viewport.rawRoot, frame);
      if (resetFrame) {
        if (!applyChatClear && bottom && viewport?.heightReflow && frame.bottom) {
          retainHeightReflow(container, state, frame, bottom, viewport, now);
        } else {
          coordinator.onGeometryChange();
          frame.adopted = undefined;
          frame.toggled = [];
          frame.fullRedrawn = true;
        }
      } else if (!viewport?.overlay) {
        coordinator.observeAvailableBoundary(viewportTop);
      }
      if (frame.adopted) target = blockTarget(adoptedBlocks(frame.adopted, blocks));
      if (viewport?.overlay && !resetFrame) {
        if (!frame.overlayHeld) { coordinator.cancel(); coordinator.publish(); }
        const heldBlocks = publishedBlocks(coordinator);
        const padding = mode === "regular" ? viewportTop + viewport.rows - coordinator.publishedHeight : 0;
        if (bottom) {
          const boundary = findBlockIndexFromEnd(heldBlocks, layoutId(state, bottom.regions[0]));
          const live = blockTarget([...heldBlocks.slice(0, boundary), ...bottom.blocks.slice(-bottom.regions.length)]);
          if (coordinator.stage(live, now) !== "unchanged") coordinator.publish();
        } else if (padding > 0) {
          const tailId = `${layoutId(state, container)}/overlay-tail`, padded = [...heldBlocks];
          const tailRows = padded.at(-1)?.id === tailId ? padded.pop()!.rows : [];
          padded.push({ id: tailId, kind: "native", rows: [...tailRows, ...Array<string>(padding).fill("")], shape: "overlay-tail" });
          coordinator.stage(blockTarget(padded), now);
          coordinator.commit();
        }
        frame.overlayHeld = true;
      } else {
        frame.overlayHeld = viewport?.overlay === true;
        const expanded = readToolsExpanded?.() === true, toggle = expanded !== frame.drawnExpanded;
        const changed = coordinator.stage(target, now) !== "unchanged";
        if (resetFrame || frame.interruptPending || !hasMotionScheduler() || (mode === "fullscreen" && toggle)) {
          if (changed || coordinator.hasPending) coordinator.commit();
        } else if (changed) {
          coordinator.publish();
        }
        if (tick && coordinator.hasPending) coordinator.advanceTo(now);
        if (mode === "regular" && (toggle || frame.toggled.length)) {
          if (coordinator.hasDeferred) frame.reprint = true;
          frame.toggled = frame.reprint ? [] : coordinator.readPaintRuns().flatMap((run) => run.blocks)
            .filter((b) => (b.phase === "pending" || b.phase === "transition") && (toggle || frame!.toggled.includes(b.id)))
            .map((b) => b.id);
        }
        frame.drawnExpanded = expanded;
      }
      const doc = bottom?.document ?? (mode === "fullscreen" ? container : undefined);
      if (!resetFrame && !frame.reprint && doc && viewport?.host && !viewport.overlay && !frame.adopted && !nativeComponents && !coordinator.hasPending) {
        const published = publishedBlocks(coordinator);
        let nextBlocks: SnapshotBlock[] | undefined;
        let searchFrom = 0, top = 0;
        for (const child of doc.children) {
          const cache = child instanceof Container ? state.cacheByContainer.get(child) : undefined;
          const own = cache && state.frameBlocks.get(child);
          if (!cache || !own?.length) continue;
          const source = nextBlocks ?? published;
          let idx = -1;
          for (let i = searchFrom; i < source.length; i += 1) {
            if (source[i].id === own[0].id) { idx = i; break; }
            top += source[i].rows.length;
          }
          if (idx < 0) continue;
          searchFrom = idx;
          const step = cache.advanceCold(mode === "fullscreen" ? Infinity : viewportTop - top, source, idx);
          if (step) {
            nextBlocks ??= [...published];
            state.frameBlocks.set(child, [...step.cold.blocks, ...own.slice(step.replaced.length)]);
            // Sealing replaces blocks one for one. A spread into splice can
            // exceed the engine's argument limit on long transcripts.
            for (let j = 0; j < step.cold.blocks.length; j++) nextBlocks[idx + j] = step.cold.blocks[j];
          }
        }
        if (nextBlocks) {
          const firstBottom = bottom ? findBlockIndexFromEnd(nextBlocks, layoutId(state, bottom.regions[0])) : nextBlocks.length;
          state.frameBlocks.set(doc, nextBlocks.slice(0, firstBottom));
          target = blockTarget(nextBlocks);
          if (coordinator.stage(target, now) !== "unchanged") coordinator.publish();
        }
      }
      frame.interruptPending = false; frame.mode = mode; frame.width = width;
      frame.geometry = geometry; frame.viewportTop = viewportTop;
      frame.host = viewport?.host === true; frame.hostHasFrame = viewport?.hasFrame === true;
      frame.target = target;
      if (!viewport?.overlay || resetFrame) {
        frame.chatChildren = chatContainer?.children;
        frame.hadChatChildren = Boolean(chatContainer && (chatContainer.children.length > 0 || (frame.hadChatChildren && !applyChatClear)));
      }
    }
    if (frame.coordinator.hasPending) armMotion(frame);
    else clearMotion(frame);
    return bottom ? placeBottom(container, state, frame, bottom, viewport!, width) : hostRows(frame);
  } finally {
    frameDepth -= 1;
    if (rootFrame) { excludedComponents = undefined; nativeComponents = undefined; confirmPaint = false; mutableHistory = false; thinkingRows = BODY_ROWS + 1; }
  }
}

function attachRootClock(state: PatchState): void {
  state.detachRootClock?.();
  state.detachRootClock = addMotionTick((sample) => {
    if (!state.active) return;
    for (const ref of state.roots) {
      const frame = ref.deref(), container = frame?.container.deref();
      if (frame && container) frame.sample = sample;
      else {
        if (frame) { clearMotion(frame); frame.coordinator.dispose(); }
        state.roots.delete(ref);
      }
    }
  });
}

function patchContainer(): PatchState {
  const proto = Container.prototype as PatchedContainerPrototype;
  const existing = proto[PATCH_STATE_KEY];
  if (existing) {
    existing.wrapper ??= proto.render;
    existing.render = (container, width, tick) => renderPatched(container, width, existing, tick);
    attachRootClock(existing);
    return existing;
  }
  const caches = new Set<WeakRef<ProjectionCache<Child>>>();
  const state: PatchState = {
    assistantContents: new WeakSet(), originalRender: proto.render, wrapper: proto.render, active: false,
    render: (container, width, tick) => renderPatched(container, width, state, tick),
    caches, cacheFinalizer: new FinalizationRegistry((ref) => caches.delete(ref)),
    cacheByContainer: new WeakMap(), rootFrames: new WeakMap(), roots: new Set(),
    styleEpoch: 0, frameBlocks: new WeakMap(), layoutIds: new WeakMap(), nextLayoutId: 0,
  };
  attachRootClock(state);
  proto.render = state.wrapper = function (this: Container, width: number): readonly string[] {
    if (!state.active) return state.originalRender.call(this, width);
    return state.render(this, width) ?? state.originalRender.call(this, width);
  };
  Object.defineProperty(proto, PATCH_STATE_KEY, { value: state });
  return state;
}

export default function compactUi2Tree(pi: ExtensionAPI): void {
  pi.registerCommand("thoughts", {
    description: "Read saved Thinking in the current session branch",
    handler: async (_args, ctx) => showThoughts(ctx),
  });
  const rate = new ResponseRate();
  let panel: TaskPanel | undefined;
  // Check only on use, when Pi has bound extension actions. pi-subagents
  // already owns the roster, Down and its async controls.
  const hasFleet = () => pi.getCommands?.().some(c => c.source === "extension" && c.name === "subagents-fleet");
  pi.registerCommand("tasks", {
    description: "Inspect the current or most recent group of subagents",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (hasFleet()) ctx.ui.notify("Use /subagents-fleet to inspect this session's agents.", "info");
      else panel?.open();
    },
  });
  let disposeFooter: (() => void) | undefined;
  let workingTimer: ReturnType<typeof setInterval> | undefined;
  let refreshWorking: (() => void) | undefined;
  const stopWorking = (ctx: ExtensionContext): void => {
    if (workingTimer !== undefined) clearInterval(workingTimer);
    workingTimer = undefined;
    refreshWorking = undefined;
    ctx.ui.setWorkingMessage();
    ctx.ui.setWorkingIndicator();
  };

  const patchState = patchContainer();
  const clearSessionState = (): void => {
    resetLiveClaims();
    rate.reset();
    panel?.dispose();
    panel = undefined;
    disposeFooter?.();
    disposeFooter = undefined;
    stopMotion();
    resetPaintQueue();
    disposeProjectionCaches(patchState);
    patchState.assistantContents = new WeakSet();
    readHostAnchor = undefined;
    frameDepth = 0;
  };

  pi.on("input", (event) => {
    if (event.source === "interactive" && event.streamingBehavior === "steer") steeringSubmissions += 1;
  });
  const trackMessage = (type: "message_start" | "message_update" | "message_end", message: MessageStartEvent["message"]) => {
    if (type === "message_start" && message.role === "user") interruptPlayback(patchState);
    if (message.role !== "assistant") return;
    if (!liveMessages.has(message)) liveMessages.set(message, undefined);
    for (const part of message.content) {
      if (part.type !== "toolCall" || liveToolCalls.has(part.id)) continue;
      liveToolCalls.set(part.id, { ended: false });
      pendingTools.add(part.id);
    }
    if (type === "message_end") {
      for (const id of pendingTools) liveToolCalls.get(id)!.ended = true;
      pendingTools.clear();
    }
  };
  pi.on("message_start", (event) => {
    trackMessage("message_start", event.message);
    if (patchState.active && event.message.role === "assistant") rate.start();
  });
  pi.on("message_update", (event) => {
    trackMessage("message_update", event.message);
    if (patchState.active && event.message.role === "assistant") rate.update(event.message, event.assistantMessageEvent);
  });
  pi.on("message_end", (event) => {
    trackMessage("message_end", event.message);
    if (patchState.active && event.message.role === "assistant") rate.end(event.message);
  });
  pi.on("model_select", () => rate.reset());
  pi.on("tool_execution_start", (event) => {
    if (panel && event.toolName === "subagent" && !hasFleet()) panel.start(event.toolCallId, event.args);
    const prev = liveToolCalls.get(event.toolCallId);
    liveToolCalls.set(event.toolCallId, { ended: true, owner: prev?.owner });
    pendingTools.delete(event.toolCallId);
  });
  pi.on("tool_execution_update", (event) => {
    if (event.toolName === "subagent") panel?.tasks.update(event.toolCallId, event.partialResult?.details, performance.now());
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolName !== "subagent" || !panel) return;
    const now = performance.now();
    panel.tasks.update(event.toolCallId, event.result?.details, now);
    panel.tasks.finish(event.toolCallId, event.isError, now);
  });
  pi.on("session_compact", resetLiveClaims);
  pi.on("session_tree", () => {
    resetLiveClaims();
    rate.reset();
    panel?.reset();
  });
  pi.on("session_start", (event, ctx) => {
    clearSessionState();
    patchState.styleEpoch += 1;
    patchState.active = ctx.mode === "tui";
    if (!patchState.active) return;
    readToolsExpanded = typeof ctx.ui.getToolsExpanded === "function" ? () => ctx.ui.getToolsExpanded() : undefined;
    readTheme = () => ctx.ui.theme;
    stopWorking(ctx);
    panel = new TaskPanel(ctx, () => refreshWorking?.());
    disposeFooter = installFooter(ctx, patchState, SESSION_REPLACEMENTS.has(event.reason), rate, panel);
  });
  pi.on("agent_start", (_event, ctx) => {
    agentSettled = false;
    if (ctx.mode !== "tui" || workingTimer !== undefined) return;
    const startedAt = Date.now();
    ctx.ui.setWorkingIndicator({ frames: workingIndicatorFrames(ctx.ui.theme), intervalMs: WORKING_INDICATOR_INTERVAL_MS });
    refreshWorking = () => {
      const word = spineSuccess(ctx.ui.theme.bold("Resonating"));
      const hint = panel?.browsing ? "" : " • esc to interrupt";
      ctx.ui.setWorkingMessage(word + fg256("dim", ` (${elapsedCompact(Date.now() - startedAt)}${hint})`));
    };
    refreshWorking();
    workingTimer = setInterval(refreshWorking, 1_000);
  });
  pi.on("agent_settled", (_event, ctx) => {
    agentSettled = true;
    rate.settle();
    panel?.tasks.settle(performance.now());
    if (ctx.mode === "tui") stopWorking(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    agentSettled = true;
    if (ctx.mode === "tui") stopWorking(ctx);
    clearSessionState();
    readTheme = undefined;
    readToolsExpanded = undefined;
    patchState.active = false;
  });
}
