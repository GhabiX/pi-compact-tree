import { type Component } from "@earendil-works/pi-tui";
import {
  type TreeCard, type TreeTheme, BODY_ROWS, isRunTool, isVisibleNativeRows,
  pacedRows, proseFlowLimit, renderRun, renderThinking, renderTool, rowText, thinkingFlowLimit,
} from "./format.ts";
import { type DuckTool, toTreeCard } from "./group.ts";
import { createOutputAssembler } from "./output-assembly.ts";
import { armMotion, clearMotion, hasMotionScheduler, motionNow } from "./motion.ts";
import { breath } from "./colors.ts";
import { PaintGate, settleId, sourceId, type Admission, type FlowSource } from "./queue.ts";
import { restEnd, type PaintSpan, type PublishedBlock, type RenderResult, type SnapshotBlock } from "./snapshot.ts";

export type ProjectionItem = DuckTool | "spacer" | "hidden" | undefined;
type ProjectionKind = "process" | "spacer" | "hidden" | "native";
type NativeObservation = { rows: readonly string[]; blocks: readonly SnapshotBlock[]; input: readonly unknown[] };

type Entry<T extends Component> = {
  component: T; projection: ProjectionItem; kind: ProjectionKind;
  card?: TreeCard; native?: NativeObservation; companions?: Entry<T>[];
  dirty: boolean; index?: number; hooked?: boolean; hooks?: Set<HookState>;
};

type HookState = {
  component: Component;
  listeners: Map<ProjectionCache<Component>, Set<Component>>;
  methods: Map<string, { descriptor?: PropertyDescriptor; original: unknown; wrapper: unknown }>;
};

export type ProjectionOptions<T extends Component> = {
  classify: (component: T) => ProjectionItem;
  prose?: (component: T) => { ended: boolean } | undefined;
  agentSettled?: boolean;
  /** Fullscreen history remains addressable; regular scrollback is physically frozen. */
  mutableHistory?: boolean;
  settled?: (component: T) => boolean;
  renderNative: (component: T, width: number) => readonly string[];
  renderFallback?: (children: readonly T[], width: number, reason: string) => readonly SnapshotBlock[];
  layoutId?: string;
  confirmPaint?: boolean;
  thinkingRows?: number;
  nativeBlocks?: (component: T, rows: readonly string[]) => readonly SnapshotBlock[];
  excludedComponents?: ReadonlySet<Component>;
  frozen?: { top: number; published: readonly PublishedBlock[] };
  theme?: TreeTheme | false;
  expanded: boolean;
  styleEpoch: number;
};

export type ColdPrefix<T extends Component> = {
  count: number; components: readonly T[]; width: number;
  expanded: boolean; afterProcess: boolean; blocks: readonly SnapshotBlock[];
};

const HOOK_STATE_KEY = Symbol.for("pi-compact-ui2tree/projection-hook-v1");
const HOOK_METHODS = [
  "updateArgs", "updateResult", "updateContent", "appendOutput",
  "setComplete", "setArgsComplete", "markExecutionStarted",
  "setHideThinkingBlock", "setHiddenThinkingLabel",
  "setText", "setCustomBgFn", "setPaddingX", "setBgFn", "setOutputPad",
  "setLines", "setMessage", "setIndicator", "addChild", "removeChild", "clear", "invalidate",
] as const;

const hookState = (component: Component): HookState | undefined =>
  (component as unknown as Record<PropertyKey, unknown>)[HOOK_STATE_KEY] as HookState | undefined;

function childComponents(node: Component): readonly Component[] {
  const rec = node as unknown as { children?: unknown; child?: unknown; contentContainer?: unknown };
  if (rec.contentContainer && typeof rec.contentContainer === "object") return [];
  if (Array.isArray(rec.children)) return rec.children as readonly Component[];
  if (rec.child && typeof rec.child === "object" && typeof (rec.child as Component).render === "function") {
    return [rec.child as Component];
  }
  return [];
}

const kindOf = (item: ProjectionItem): ProjectionKind =>
  item === "spacer" ? "spacer" : item === "hidden" ? "hidden" : item && typeof item === "object" ? "process" : "native";

function sameChildren<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

const hasHookMethod = (component: Component): boolean => {
  const target = component as unknown as Record<PropertyKey, unknown>;
  return HOOK_METHODS.some((name) => typeof target[name] === "function");
};

function observeNativeSource<T extends Component>(
  component: T, width: number, renderNative: (component: T, width: number) => readonly string[],
  nativeBlocks: ((component: T, rows: readonly string[]) => readonly SnapshotBlock[]) | undefined,
  sourceToken: string, localId: (id: string) => string, mixed: boolean,
): NativeObservation {
  const rows = renderNative(component, width), id = localId(`native:${sourceToken}`);
  let blocks = nativeBlocks?.(component, rows) ?? (rows.length ? [{ id, kind: "native" as const, rows, shape: "native" }] : []);
  if (mixed) blocks = blocks.map((b) => ({ ...b, sources: b.sources ?? [localId(`source:${sourceToken}`)] }));
  const input: unknown[] = [rows.length, ...rows, blocks.length];
  for (const block of blocks) {
    input.push(block.id, block.kind, block.shape, block.rows.length, block.sources?.length ?? 0,
      ...(block.sources ?? []), block.playback, block.paintReserve, ...(block.paint ?? []).flatMap((s) => [s.id, s.text, s.from, s.to]));
  }
  return { rows, blocks, input };
}

type Source<T extends Component> = { entry: Entry<T>; card: TreeCard; id: string; live: boolean; ended: boolean };
type Prose = { id: string; text: string; ended: boolean };
type Part<T extends Component> =
  | { entryIndex: number; source: Source<T> }
  | { entryIndex: number; run: Source<T>[] }
  | { entryIndex: number; native: Entry<T>; prose?: Prose };

type Step<T extends Component> =
  | { entryIndex: number; native: Entry<T>; form: "final"; prose: Prose; done: boolean }
  | { entryIndex: number; native: Entry<T>; form: "pacing"; prose: Prose; shown: string }
  | { entryIndex: number; native: Entry<T>; form: "enters" | "plain" }
  | { entryIndex: number; source: Source<T>; final: true; done: boolean }
  | { entryIndex: number; source: Source<T>; final: false; window: boolean; done: boolean; active: boolean; flowText: string }
  | { entryIndex: number; run: Source<T>[]; final: true; done: boolean }
  | { entryIndex: number; run: Source<T>[]; final: false; shown: number; current: boolean; receipt?: { member: Source<T>; phase?: "out" }; active: boolean };

type Drawing<T extends Component> = {
  presentation: ProjectionOptions<T>; localId: (id: string) => string;
  options: { width: number; theme: TreeTheme | false | undefined; expanded: boolean; pulse: ReturnType<typeof breath> };
  shared: unknown[]; assembler: ReturnType<typeof createOutputAssembler>; drawn: Set<string>;
};

export class ProjectionCache<T extends Component> {
  private readonly identifySource?: (component: object) => string;
  private childrenRef: readonly T[] | undefined;
  private childrenSnapshot: T[] = [];
  private entries: Entry<T>[] = [];
  private byComponent = new WeakMap<object, Entry<T>>();
  private hooks = new Set<HookState>();
  private presentation: { width: number; expanded: boolean; theme?: TreeTheme | false; styleEpoch: number } | undefined;
  private latestOptions?: ProjectionOptions<T>;
  private get tailEntries(): Entry<T>[] { return this.entries.slice(this.offset); }
  private needsHydrate = true;
  private disabled = false;
  private disposed = false;
  private gate = new PaintGate();
  private paintPrefix = "";
  private coldPrefix: ColdPrefix<T> | undefined;
  private coldHeight = 0;
  private coldDirty = false;
  private unhookedCold: Entry<T>[] = [];
  private processComponents = new Set<object>();
  private observingComponent: T | undefined;
  private structureRevision = 0;
  private cuts = new Map<object, { afterProcess: boolean; id: string }>();
  private interruptedSources = new WeakMap<object, "abandoned" | "cold">();
  private readonly clockKey = {};
  private ticking = false;
  private restDeadline = Infinity;
  private blocks: SnapshotBlock[] = [];
  private blocksHeight = 0;
  private committedKind: RenderResult["kind"] = "empty";
  private committedReason: string | undefined;
  private structureKey = "projection";
  private prepared: RenderResult | undefined;
  private paintIds = new WeakMap<object, string>();
  private nextPaintId = 0;
  private semanticRevision = 0;
  private preparedInput: readonly unknown[] | undefined;
  private preparedBlocks: SnapshotBlock[] = [];
  private derivedRuns = new Map<string, { input: unknown[]; blocks: readonly SnapshotBlock[] }>();

  constructor(identifySource?: (component: object) => string) { this.identifySource = identifySource; }
  get isDisposed(): boolean { return this.disposed; }
  get cold(): ColdPrefix<T> | undefined { return this.coldPrefix; }
  get committedRows(): number | undefined { return this.prepared?.kind === "fallback" ? undefined : this.blocksHeight; }
  private get offset(): number { return this.coldPrefix?.count ?? 0; }

  private coldHolds(children: readonly T[], width: number, expanded: boolean): boolean {
    const cold = this.coldPrefix!, comps = cold.components, count = cold.count;
    if (cold.width !== width || cold.expanded !== expanded || children.length < count) return false;
    for (let i = 0; i < count; i += 1) if (children[i] !== comps[i]) return false;
    return true;
  }

  resetCold(): void {
    if (!this.coldPrefix) return;
    this.coldPrefix = undefined;
    this.coldHeight = 0;
    this.coldDirty = false;
    this.unhookedCold = [];
    this.invalidate();
  }

  advanceCold(
    frozen: number,
    published: readonly PublishedBlock[],
    startIndex = 0,
  ): { cold: ColdPrefix<T>; replaced: string[] } | undefined {
    if (this.disposed || this.disabled || this.prepared?.kind === "fallback" || !this.childrenRef || !this.presentation) return undefined;
    if (this.cuts.size === 0 || this.entries.length - this.offset <= 1) return undefined;
    const candidates: { count: number; cut: { afterProcess: boolean; id: string } }[] = [];
    for (let i = this.offset; i < this.entries.length; i++) {
      const index = i - this.offset, entry = this.entries[i];
      const cut = entry.kind === "native" ? this.cuts.get(entry.component) : undefined;
      if (cut && index > 0) candidates.push({ count: index, cut });
      // Zero rows are not a terminal lifecycle state. Never cross a queued,
      // active, streaming or otherwise unfinished source merely because a later
      // native boundary is already stable.
      if (this.latestOptions?.settled?.(entry.component) === false ||
          (entry.kind === "hidden" && this.latestOptions?.settled?.(entry.component) !== true) ||
          (entry.kind === "process" && (entry.card?.status === "running" ||
            (entry.card?.toolName === "thinking" && (entry.projection as DuckTool).playbackEnded === false))) ||
          this.latestOptions?.prose?.(entry.component)?.ended === false) break;
    }
    if (!candidates.length) return undefined;

    const prevBlocks = this.coldPrefix?.blocks;
    let baseLen = prevBlocks && startIndex + prevBlocks.length <= published.length &&
      (prevBlocks.length === 0 || published[startIndex + prevBlocks.length - 1]?.id === prevBlocks[prevBlocks.length - 1]?.id)
      ? prevBlocks.length : 0;
    if (baseLen > 0) {
      for (let i = 0; i < baseLen; i++) {
        const pub = published[startIndex + i];
        if (pub.id !== prevBlocks![i].id || pub.phase === "pending" || pub.phase === "transition") { baseLen = 0; break; }
      }
    }
    const baseRows = baseLen > 0 ? this.coldHeight : 0;
    const offsets = new Map<string, number>();
    let at = baseRows;
    for (let i = startIndex + baseLen; i < published.length; i++) {
      if (at > frozen) break;
      offsets.set(published[i].id, at);
      at += published[i].rows.length;
    }
    let chosen: { count: number; cut: { afterProcess: boolean; id: string } } | undefined;
    for (const candidate of candidates) {
      if (!offsets.has(candidate.cut.id)) break;
      chosen = candidate;
    }
    if (!chosen) return undefined;
    const { count, cut: mark } = chosen;
    for (let i = baseLen; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      if (block.id === mark.id) break;
      if (block.playback || block.paint?.length) return undefined;
    }
    const tailReplaced: string[] = [];
    let proposedRows = baseRows;
    for (let i = startIndex + baseLen; i < published.length; i++) {
      const block = published[i];
      if (block.id === mark.id) break;
      if (block.phase === "pending" || block.phase === "transition") return undefined;
      tailReplaced.push(block.id);
      proposedRows += block.rows.length;
    }
    const oldRows = this.coldPrefix ? this.coldHeight : 0;
    if ((!baseLen && !tailReplaced.length) || proposedRows <= oldRows) return undefined;
    const replaced = baseLen > 0 ? [...prevBlocks!.map((b) => b.id), ...tailReplaced] : tailReplaced;
    const addedBlocks = published.slice(startIndex + baseLen, startIndex + baseLen + tailReplaced.length)
      .map((block) => ({ ...block, cold: true as const }));
    const blocks = baseLen > 0 ? [...prevBlocks!, ...addedBlocks] : addedBlocks;
    const tailKeep = this.blocks.slice(replaced.length);
    this.commitColdPrefix(count, blocks, proposedRows, mark.afterProcess, this.presentation.width, this.presentation.expanded);
    this.blocks = [...blocks, ...tailKeep];
    let tailRows = 0;
    for (let i = 0; i < tailKeep.length; i += 1) tailRows += tailKeep[i].rows.length;
    this.blocksHeight = proposedRows + tailRows;
    return { cold: this.coldPrefix!, replaced };
  }

  interrupt(): void {
    // Cold sources already retired from playback. Preserve their observers:
    // a new turn changes neither their topology nor their presentation.
    for (let i = this.offset; i < this.entries.length; i++) {
      const entry = this.entries[i];
      this.interruptedSources.set(entry.component, "abandoned");
      entry.dirty = true;
    }
    this.gate.interrupt();
    this.semanticRevision += 1;
    this.clearDerived();
  }

  acknowledge(id: string, text: string): boolean {
    if (!this.paintPrefix || !id.startsWith(this.paintPrefix) || !this.gate.acknowledge(id.slice(this.paintPrefix.length), text)) return false;
    this.preparedInput = undefined;
    return true;
  }

  buffer(id: string, text: string): boolean {
    if (!this.paintPrefix || !id.startsWith(this.paintPrefix) || !this.gate.buffer(id.slice(this.paintPrefix.length), text)) return false;
    this.preparedInput = undefined;
    return true;
  }

  isBufferedSpan(id: string, text: string): boolean {
    return Boolean(this.paintPrefix && id.startsWith(this.paintPrefix) && this.gate.isBuffered(id.slice(this.paintPrefix.length), text));
  }

  release(blockId: string): boolean {
    let released = false;
    for (const span of this.blocks.find((block) => block.id === blockId)?.paint ?? []) {
      released = this.acknowledge(span.id, span.text) || released;
    }
    return released;
  }

  prepare(children: readonly T[], width: number, presentation: ProjectionOptions<T>): RenderResult {
    this.prepared = this.prepareTarget(children, width, presentation);
    return this.prepared;
  }

  read(): RenderResult {
    const result = this.prepared ?? this.committedResult();
    return {
      ...result,
      blocks: result.blocks?.map((b) => ({
        ...b, rows: [...b.rows],
        ...(b.sources && { sources: [...b.sources] }),
        ...(b.paint && { paint: b.paint.map((s) => ({ ...s })) }),
      })),
    };
  }

  hasActivePlayback(): boolean {
    return this.tailEntries.some((e) => {
      if (e.kind !== "process" || !e.projection || typeof e.projection !== "object") return false;
      const p = e.projection as DuckTool;
      return p.playbackSource === true && p.playbackEnded !== true;
    });
  }

  private prepareTarget(children: readonly T[], width: number, presentation: ProjectionOptions<T>): RenderResult {
    if (this.disposed || this.disabled) return this.fallbackResult(children, width, presentation, "projection-disabled");
    let holds = this.coldPrefix ? this.coldHolds(children, width, presentation.expanded) : false;
    if (presentation.frozen && (!this.coldPrefix || holds)) {
      if (this.advanceCold(presentation.frozen.top, presentation.frozen.published)) holds = true;
    }
    const recheck = this.coldPrefix && !holds &&
      this.coldHolds(children, width, this.coldPrefix.expanded) ? this.coldPrefix : undefined;
    if (this.coldPrefix && !holds) this.resetCold();

    this.latestOptions = presentation;
    if (this.coldPrefix && presentation.mutableHistory && (
        this.coldDirty ||
        this.presentation?.styleEpoch !== presentation.styleEpoch ||
        this.presentation?.theme !== presentation.theme ||
        this.unhookedCold.some((entry) => {
          const observed = this.observeOne(entry.component, width, presentation, (id) => `${presentation.layoutId ?? ""}/${id}`, false);
          return !entry.native || !sameChildren(entry.native.input, observed.input);
        }))) this.resetCold();
    const previousPresentation = this.presentation;
    const presentationChanged = !this.samePresentation(width, presentation);
    if (this.needsHydrate) {
      if (!this.hydrate(children, width, presentation)) return this.fallbackResult(children, width, presentation, "projection-unavailable");
    } else if (!this.syncTopology(children, presentation)) {
      if (!this.hydrate(children, width, presentation)) return this.fallbackResult(children, width, presentation, "topology-unavailable");
    }

    if (presentationChanged && previousPresentation) {
      if (previousPresentation.width !== width) this.clearDerived();
      this.presentation = { width, expanded: presentation.expanded, theme: presentation.theme, styleEpoch: presentation.styleEpoch };
      for (const entry of this.tailEntries) if (entry.kind === "process") entry.dirty = true;
    }

    for (const entry of this.tailEntries) {
      if (!entry.dirty) continue;
      entry.native = undefined;
      const prevKind = entry.kind;
      const next = presentation.classify(entry.component), nextKind = kindOf(next);
      if (prevKind === "process" && nextKind !== "process") this.processComponents.delete(entry.component as object);
      else if (prevKind !== "process" && nextKind === "process") this.processComponents.add(entry.component as object);
      entry.kind = nextKind;
      entry.projection = next;
      entry.card = nextKind === "process" ? toTreeCard(next as DuckTool) : undefined;
      entry.companions = undefined;
      const sub = this.installSubtreeHooks(entry, nextKind);
      if (!sub.ok) { this.disable(); return this.fallbackResult(children, width, presentation, "projection-disabled"); }
      entry.hooked = sub.allHooked;
      entry.dirty = false;
    }

    if (this.gate.hasOwnedState) this.gate.retainSources(this.tailEntries.flatMap((entry) => this.sourceIds(entry)));
    if (!this.coldPrefix && !this.tailEntries.some((entry) => entry.kind === "process" || presentation.prose?.(entry.component))) {
      if (this.entries.some((entry) => entry.kind === "native")) return this.fallbackResult(children, width, presentation, "native-boundary");
      this.blocks = []; this.blocksHeight = 0; this.committedKind = "empty"; this.committedReason = undefined; this.structureKey = "[]";
      return this.committedResult();
    }
    const blocks = this.prepareBlocks(width, presentation);
    if (blocks === this.blocks && this.prepared?.kind !== "fallback") return this.prepared ?? this.committedResult();
    this.blocks = blocks;
    let tailRows = 0;
    const coldLen = this.coldPrefix?.blocks.length ?? 0;
    for (let i = coldLen; i < blocks.length; i += 1) tailRows += blocks[i].rows.length;
    this.blocksHeight = (this.coldPrefix ? this.coldHeight : 0) + tailRows;
    this.structureKey = `projection:${++this.structureRevision}`;
    this.committedKind = blocks.length ? "committed" : "empty";
    this.committedReason = undefined;
    if (recheck && this.drawsAsCold(recheck, children)) {
      const recheckRows = recheck.blocks.reduce((sum, b) => sum + b.rows.length, 0);
      this.commitColdPrefix(recheck.components.length, recheck.blocks, recheckRows, recheck.afterProcess, width, presentation.expanded);
      return this.prepareTarget(children, width, presentation);
    }
    return this.committedResult();
  }

  private drawsAsCold(cold: ColdPrefix<T>, children: readonly T[]): boolean {
    const cut = this.cuts.get(children[cold.components.length]);
    const end = cut ? this.blocks.findIndex((block) => block.id === cut.id) : -1;
    if (end < 0) return false;
    const rows = this.blocks.slice(0, end).flatMap((block) => block.rows);
    const frozen = cold.blocks.flatMap((block) => block.rows);
    return rows.length === frozen.length && rows.every((row, index) => row === frozen[index]);
  }

  private committedResult(phase: RenderResult["phase"] = "stable"): RenderResult {
    return {
      kind: this.committedKind, blocks: this.blocks, phase, rootRevision: 0, structureKey: this.structureKey,
      ...(this.committedReason ? { reason: this.committedReason } : {}),
    };
  }

  private fallbackResult(children: readonly T[], width: number, presentation: ProjectionOptions<T>, reason: string): RenderResult {
    const blocks = presentation.renderFallback
      ? (presentation.renderFallback(children, width, reason) as SnapshotBlock[])
      : [{ id: "native-fallback", kind: "native" as const, rows: children.flatMap((c) => presentation.renderNative(c, width)), shape: "native-fallback" }];
    return { kind: "fallback", blocks, phase: "stable", rootRevision: 0, structureKey: "native-fallback", reason };
  }

  invalidate(): void {
    if (this.disposed) return;
    this.disposeHooks();
    this.needsHydrate = true;
    this.semanticRevision += 1;
    this.childrenRef = undefined; this.childrenSnapshot = []; this.entries = [];
    this.processComponents.clear(); this.unhookedCold = [];
    this.byComponent = new WeakMap(); this.presentation = undefined;
    this.clearDerived();
  }

  disable(): void { this.invalidate(); this.disabled = true; }

  dispose(): void {
    if (this.disposed) return;
    clearMotion(this.clockKey);
    this.disposeHooks();
    this.gate.dispose();
    this.coldPrefix = undefined; this.coldHeight = 0; this.coldDirty = false;
    this.unhookedCold = []; this.processComponents.clear(); this.cuts.clear();
    this.entries = []; this.childrenSnapshot = []; this.childrenRef = undefined;
    this.byComponent = new WeakMap(); this.clearDerived();
    this.presentation = undefined; this.prepared = undefined; this.blocks = [];
    this.committedKind = "empty"; this.committedReason = undefined; this.disposed = true;
  }

  private appendEntries(components: readonly T[], classify: (c: T) => ProjectionItem, seen: Set<object>): boolean {
    for (const component of components) {
      const projection = classify(component), kind = kindOf(projection);
      const entry: Entry<T> = { component, projection, kind, dirty: false, index: this.entries.length, hooked: false };
      if (kind === "process") {
        if (seen.has(component as object)) return false;
        seen.add(component as object);
        entry.card = toTreeCard(projection as DuckTool);
      }
      const sub = this.installSubtreeHooks(entry, kind);
      if (!sub.ok) return false;
      entry.hooked = sub.allHooked;
      this.byComponent.set(component as object, entry);
      this.entries.push(entry);
    }
    return true;
  }

  private hydrate(children: readonly T[], width: number, presentation: ProjectionOptions<T>): boolean {
    this.disposeHooks();
    this.childrenRef = children;
    this.childrenSnapshot = children.slice(this.offset);
    this.entries = [];
    this.processComponents.clear();
    this.unhookedCold = [];
    this.byComponent = new WeakMap();
    if (!this.appendEntries(children, presentation.classify, this.processComponents)) { this.disable(); return false; }
    for (let i = 0; i < this.offset; i++) {
      const entry = this.entries[i];
      if (entry && entry.kind === "native" && !entry.hooked) this.unhookedCold.push(entry);
    }
    this.presentation = { width, expanded: presentation.expanded, theme: presentation.theme, styleEpoch: presentation.styleEpoch };
    this.needsHydrate = false;
    this.semanticRevision += 1;
    return true;
  }

  private sourceIds(entry: Entry<T>): string[] {
    const prose = `prose:${this.tokenOf(entry.component)}`;
    if (entry.kind === "native") return [prose];
    if (entry.kind !== "process") return [];
    const primary = entry.projection as DuckTool;
    return [
      ...[primary, ...(primary.companions ?? [])].map((card) => sourceId(this.tokenOf(entry.component), card.toolName)),
      ...(primary.nativePlacement ? [prose] : []),
    ];
  }

  private syncTopology(children: readonly T[], presentation: ProjectionOptions<T>): boolean {
    const offset = this.offset, old = this.childrenSnapshot;
    const prefixOf = (length: number) => old.every((component, index) => index >= length || children[offset + index] === component);
    if (this.childrenRef === children && children.length - offset === old.length && prefixOf(old.length)) return true;
    const isAppend = this.childrenRef === children && children.length - offset >= old.length && prefixOf(old.length);
    if (!isAppend) {
      const nextComponents = new Set(children as readonly T[]);
      const removed = this.entries.filter((e) => e.kind === "process" && !nextComponents.has(e.component)).flatMap((e) => this.sourceIds(e));
      this.gate.retireRemoved(removed);
      if (!this.entries.some((e) => e.kind === "process" && nextComponents.has(e.component))) this.gate.reset();
      this.invalidate();
      return false;
    }
    if (!this.appendEntries(children.slice(offset + old.length), presentation.classify, this.processComponents)) { this.invalidate(); return false; }
    this.childrenRef = children;
    this.childrenSnapshot = children.slice(offset);
    this.semanticRevision += 1;
    return true;
  }

  private samePresentation(width: number, presentation: ProjectionOptions<T>): boolean {
    return this.presentation?.width === width && this.presentation.expanded === presentation.expanded &&
      this.presentation.theme === presentation.theme && this.presentation.styleEpoch === presentation.styleEpoch;
  }

  private clearDerived(): void { this.derivedRuns.clear(); this.preparedInput = undefined; this.preparedBlocks = []; }

  private tokenOf(component: object): string {
    if (this.identifySource) return this.identifySource(component);
    let id = this.paintIds.get(component);
    if (!id) { id = String(++this.nextPaintId); this.paintIds.set(component, id); }
    return id;
  }

  private prepareBlocks(width: number, presentation: ProjectionOptions<T>): SnapshotBlock[] {
    const scheduler = hasMotionScheduler();
    const localId = (id: string) => `${presentation.layoutId ?? ""}/${id}`;
    this.paintPrefix = `${presentation.layoutId ?? ""}/`;
    const nativeChanged = this.observe(width, presentation, localId);
    const pulse = scheduler ? breath(motionNow()) : breath(0);
    const input: unknown[] = [
      this.semanticRevision, this.gate.revision, scheduler, this.ticking ? pulse : -1,
      motionNow() >= this.restDeadline, width, presentation.expanded, presentation.theme,
      presentation.styleEpoch, presentation.layoutId, presentation.excludedComponents,
      presentation.confirmPaint, presentation.thinkingRows, presentation.agentSettled ?? true, this.coldPrefix?.blocks,
    ];
    if (!nativeChanged && this.preparedInput && sameChildren(input, this.preparedInput)) return this.preparedBlocks;

    const { parts, flows } = this.segment(width, presentation, scheduler);
    this.gate.prepare(flows, scheduler);
    let dropped = false;
    const assembler = createOutputAssembler(
      (span) => { dropped = this.acknowledge(span.id, span.text) || dropped; },
      this.coldPrefix ? { afterProcess: this.coldPrefix.afterProcess, lastRow: this.coldPrefix.blocks.at(-1)?.rows.at(-1) } : undefined,
    );
    this.cuts = new Map();
    const drawing: Drawing<T> = {
      presentation, localId, assembler, drawn: new Set(),
      options: { width, theme: presentation.theme, expanded: presentation.expanded, pulse },
      shared: [width, presentation.theme, presentation.styleEpoch, presentation.expanded],
    };

    const schedule = this.schedule(parts, presentation, scheduler);
    let next = schedule.next();
    for (; !next.done; next = schedule.next()) this.place(next.value, drawing);
    const { ticking, restDeadline, held } = next.value;
    if (held) this.cut(held, assembler);
    this.ticking = ticking && scheduler;
    this.restDeadline = restDeadline;
    if (this.ticking) armMotion(this.clockKey); else clearMotion(this.clockKey);

    const tailBlocks = assembler.finish();
    for (const id of this.derivedRuns.keys()) if (!drawing.drawn.has(id)) this.derivedRuns.delete(id);
    const blocks = this.coldPrefix ? [...this.coldPrefix.blocks, ...tailBlocks] : tailBlocks;
    if (!dropped) {
      input[1] = this.gate.revision;
      this.preparedInput = input;
      this.preparedBlocks = blocks;
    }
    return blocks;
  }

  private cut(entry: Entry<T>, assembler: Drawing<T>["assembler"]): void {
    if (entry.kind !== "process" && entry.native!.blocks[0]) {
      this.cuts.set(entry.component, { afterProcess: assembler.state().afterProcess, id: entry.native!.blocks[0].id });
    }
  }

  private commitColdPrefix(count: number, blocks: readonly SnapshotBlock[], height: number, afterProcess: boolean, width: number, expanded: boolean): void {
    const children = this.childrenRef!, offset = this.offset + count;
    const coldEntries = this.entries.slice(this.offset, offset);
    for (const entry of coldEntries) {
      this.interruptedSources.set(entry.component, "cold");
      if (entry.kind === "native" && !entry.hooked) this.unhookedCold.push(entry);
    }
    this.gate.retireRemoved(coldEntries.flatMap((e) => this.sourceIds(e)));
    // Keep canonical entries, block IDs and mutation listeners. Only the heavy
    // playback state retires; addressable history can still invalidate its cache.
    this.childrenSnapshot = this.childrenSnapshot.slice(count);
    this.coldHeight = height;
    this.coldDirty = false;
    this.coldPrefix = { count: offset, components: children.slice(0, offset), width, expanded, afterProcess, blocks };
    this.semanticRevision += 1;
    this.preparedInput = undefined;
  }

  private observeOne(component: T, width: number, presentation: ProjectionOptions<T>, localId: (id: string) => string, mixed: boolean): NativeObservation {
    const prev = this.observingComponent;
    this.observingComponent = component;
    try {
      return observeNativeSource(component, width, presentation.renderNative, presentation.nativeBlocks, this.tokenOf(component), localId, mixed);
    } finally {
      this.observingComponent = prev;
    }
  }

  private observe(width: number, presentation: ProjectionOptions<T>, localId: (id: string) => string): boolean {
    let changed = false;
    for (const entry of this.tailEntries) {
      if (entry.kind !== "native" && !(entry.kind === "process" && (entry.projection as DuckTool).nativePlacement)) continue;
      const observed = this.observeOne(entry.component, width, presentation, localId, entry.kind === "process");
      if (!entry.native || !sameChildren(entry.native.input, observed.input)) { entry.native = observed; changed = true; }
    }
    return changed;
  }

  private segment(width: number, presentation: ProjectionOptions<T>, scheduler: boolean): { parts: Part<T>[]; flows: FlowSource[] } {
    const parts: Part<T>[] = [], flows: FlowSource[] = [];
    let run: Source<T>[] | undefined;
    const addNative = (entry: Entry<T>, entryIndex: number) => {
      if (entry.kind === "process" && presentation.excludedComponents?.has(entry.component)) return;
      if (isVisibleNativeRows(entry.native!.rows)) run = undefined;
      const live = presentation.prose?.(entry.component);
      if (!live || !scheduler || !presentation.confirmPaint || this.interruptedSources.has(entry.component)) {
        parts.push({ entryIndex, native: entry }); return;
      }
      const id = `prose:${this.tokenOf(entry.component)}`, text = entry.native!.rows.map(rowText).join("\n");
      flows.push({ id, text, live: this.gate.admission(id) !== "final", ended: live.ended, limit: proseFlowLimit(text, this.gate.flowText(id)) });
      parts.push({ entryIndex, native: entry, prose: { id, text, ended: live.ended } });
    };
    const addCard = (entry: Entry<T>, entryIndex: number) => {
      const card = entry.card;
      if (!card) return;
      const duck = entry.projection as DuckTool, id = sourceId(this.tokenOf(entry.component), card.toolName);
      const live = !this.interruptedSources.has(entry.component) && !!presentation.confirmPaint &&
        (duck.playbackSource === true || (card.toolName === "thinking" && duck.playbackSource !== false));
      const source: Source<T> = {
        entry, card, id, live, ended: card.status !== "running" && (card.toolName !== "thinking" || duck.playbackEnded !== false),
      };
      if (presentation.excludedComponents?.has(entry.component)) return;
      if (!isRunTool(card)) { run = undefined; parts.push({ entryIndex, source }); }
      else if (run) run.push(source);
      else parts.push({ entryIndex, run: (run = [source]) });
      if (card.toolName === "thinking") {
        const text = card.detail ?? "", shown = this.gate.flowText(id);
        flows.push({
          id, text, live: live && this.gate.admission(id) !== "final", ended: source.ended,
          interrupted: this.interruptedSources.has(entry.component),
          limit: live && shown !== text ? thinkingFlowLimit(text, shown, width) : text,
        });
      }
    };
    for (const [entryIndex, entry] of this.tailEntries.entries()) {
      if (entry.kind === "hidden" || entry.kind === "spacer") continue;
      if (entry.kind === "native") { addNative(entry, entryIndex); continue; }
      const duck = entry.projection as DuckTool;
      if (duck.nativePlacement === "before") addNative(entry, entryIndex);
      addCard(entry, entryIndex);
      entry.companions ??= (duck.companions ?? []).flatMap((d) => {
        const card = toTreeCard(d);
        return card ? [{ component: entry.component, projection: d, kind: "process" as const, card, dirty: false }] : [];
      });
      for (const companion of entry.companions) addCard(companion, entryIndex);
      if (duck.nativePlacement === "after") addNative(entry, entryIndex);
    }
    return { parts, flows };
  }

  private *schedule(
    parts: readonly Part<T>[], presentation: ProjectionOptions<T>, scheduler: boolean,
  ): Generator<Step<T>, { ticking: boolean; restDeadline: number; held?: Entry<T> }> {
    const now = motionNow();
    let restDeadline = Infinity;
    const resting = (at: number | undefined) => {
      if (at === undefined || now >= restEnd(at)) return false;
      restDeadline = Math.min(restDeadline, restEnd(at));
      return true;
    };
    const playing = (source: Source<T>) => source.live && scheduler &&
      (!source.ended || !this.gate.flowComplete(source.id, source.card.detail ?? "") || resting(this.gate.flowDoneAt(source.id)));
    const settled = (source: Source<T>, phase?: string) => !source.live || !scheduler || this.gate.isSettled(source.id, phase);
    const followedAt = parts.map(() => false);
    for (let at = parts.length - 2, seen = false; at >= 0; at--) {
      const next = parts[at + 1];
      seen ||= !("native" in next) || isVisibleNativeRows(next.native.native!.rows);
      followedAt[at] = seen;
    }
    const followed = (index: number) => followedAt[index];
    const admit = (id: string, live: boolean, ended: boolean, index: number): Admission | undefined =>
      live && scheduler ? this.gate.admit(id, ended && followed(index) ? "final" : "play") : undefined;

    let passagePending = false, passageAt: number | undefined, ticking = false, followsLive = false;
    const passage = (source: { id: string }) => {
      if (!this.gate.isSettled(source.id)) passagePending = true;
      else passageAt = Math.max(passageAt ?? 0, this.gate.settledAt(source.id)!);
    };
    const afterPassage = () => {
      if (!passagePending && !resting(passageAt)) return true;
      ticking = true;
      return false;
    };

    for (const [index, part] of parts.entries()) {
      const { entryIndex } = part;
      if ("native" in part) {
        const { prose } = part;
        const final = prose && admit(prose.id, true, prose.ended, index) === "final";
        if (!final && !afterPassage()) return { ticking, restDeadline, held: part.native };
        if (final && prose) {
          const done = this.gate.isSettled(prose.id);
          if (part.native.native!.blocks.some((block) => block.rows.length > 0)) passage(prose);
          followsLive = true;
          yield { entryIndex, native: part.native, form: "final", prose, done };
          continue;
        }
        if (prose && !(prose.ended && this.gate.flowDrawn(prose.id, prose.text))) {
          yield { entryIndex, native: part.native, form: "pacing", prose, shown: this.gate.flowText(prose.id) };
          if (!this.gate.flowComplete(prose.id, prose.text)) { ticking = true; break; }
          if (!prose.ended) break;
          continue;
        }
        yield { entryIndex, native: part.native, form: !prose && followsLive ? "enters" : "plain" };
        continue;
      }
      if ("run" in part) {
        const members = part.run, ended = members.every((m) => m.ended);
        const finished = ended && (followed(index) || (presentation.agentSettled ?? true) || !members.some((m) => m.live));
        const decided = members.map((m) => this.gate.admission(m.id));
        const final = scheduler && members.some((m) => m.live) &&
          (decided.every((how) => how === "final") || (decided.every((how) => how === undefined) && ended && followed(index)));
        if (final) {
          for (const member of members) this.gate.admit(member.id, "final");
          followsLive = true;
          yield { entryIndex, run: members, final: true, done: settled(members[0]) };
          passage(members[0]);
          continue;
        }
        if (!afterPassage()) break;
        let shown = members.length, current = false, waiting = false;
        let receipt: { member: Source<T>; phase?: "out" } | undefined;
        for (const [at, member] of members.entries()) {
          const open = (wait: boolean) => { shown = at + 1; current = true; waiting = wait; };
          if (!settled(member)) {
            if (at < members.length - 1 && this.gate.admit(member.id, "final") === "final") continue;
            this.gate.admit(member.id, "play");
            open(true); receipt = { member }; break;
          }
          if (at === members.length - 1 && !finished) { open(false); break; }
          if (resting(this.gate.settledAt(member.id))) { open(true); break; }
          if (!settled(member, "out")) { shown = at + 1; waiting = true; receipt = { member, phase: "out" }; break; }
        }
        const folded = !waiting && !current, rest = folded && resting(this.gate.settledAt(members.at(-1)!.id, "out"));
        const active = members.slice(0, shown).some((m) => m.card.status === "running");
        ticking ||= active || waiting || rest;
        followsLive ||= members.some((m) => m.live);
        yield { entryIndex, run: members, final: false, shown, current, receipt, active };
        if (!folded || rest) break;
        continue;
      }
      const { source } = part;
      if (admit(source.id, source.live, source.ended, index) === "final") {
        followsLive = true;
        yield { entryIndex, source, final: true, done: settled(source) };
        passage(source);
        continue;
      }
      if (!afterPassage()) break;
      followsLive ||= source.live;
      const isThinking = source.card.toolName === "thinking", window = isThinking && playing(source);
      const done = settled(source), active = window || source.card.status === "running";
      ticking ||= active;
      const flowText = isThinking && source.live && scheduler ? this.gate.flowText(source.id) : isThinking ? source.card.detail ?? "" : "";
      yield { entryIndex, source, final: false, window, done, active, flowText };
      if (!done || resting(this.gate.settledAt(source.id))) { ticking = true; break; }
    }
    return { ticking, restDeadline };
  }

  private place(step: Step<T>, drawing: Drawing<T>): void {
    const { presentation, localId, options, shared, assembler } = drawing;
    const settle = (rows: readonly string[], source: Source<T>, phase?: string): PaintSpan[] =>
      [{ id: localId(settleId(source.id, phase)), text: "settled", from: rows.length - 1, to: rows.length, settled: true }];
    if ("native" in step) {
      const entry = step.native;
      this.cut(entry, assembler);
      let blocks = entry.native!.blocks;
      if (step.form === "final") {
        const last = blocks.findLastIndex((b) => b.rows.length > 0);
        blocks = blocks.map((b, at) => ({
          ...b, enters: true,
          ...(at === last && !step.done ? { paint: [{ id: localId(settleId(step.prose.id)), text: "settled", from: b.rows.length - 1, to: b.rows.length, settled: true as const }] } : {}),
        }));
      } else if (step.form === "pacing") {
        let rest = step.shown;
        const paced = blocks.map((b) => {
          const rows = pacedRows(b.rows, rest);
          rest = rest.slice(Math.min(rest.length, b.rows.map(rowText).join("\n").length + 1));
          return { ...b, rows };
        });
        const edge = paced.findLastIndex((b) => b.rows.length > 0), front = paced[edge]?.rows.length ?? 0;
        const complete = this.gate.flowComplete(step.prose.id, step.prose.text);
        if (edge >= 0) {
          paced[edge] = {
            ...paced[edge],
            ...(!complete ? { playback: true, paintReserve: 1 } : {}),
            paint: [{ id: localId(step.prose.id), text: step.shown, from: front - 1, to: front }],
          };
        }
        blocks = paced;
      } else if (step.form === "enters") {
        blocks = blocks.map((b) => ({ ...b, enters: true }));
      }
      assembler.native({
        mixed: entry.kind === "process", excluded: presentation.excludedComponents?.has(entry.component),
        rows: blocks.flatMap((b) => b.rows), blocks,
      });
      return;
    }

    const item = (id: string, input: unknown[], make: () => Omit<SnapshotBlock, "id" | "kind">, owners: readonly Source<T>[]) => {
      drawing.drawn.add(id);
      const cached = this.derivedRuns.get(id);
      if (cached && sameChildren(input, cached.input)) { assembler.process(cached.blocks); return; }
      const block: SnapshotBlock = {
        id: localId(id), kind: "structure", ...make(),
        sources: [...new Set(owners.map((owner) => localId(`source:${this.tokenOf(owner.entry.component)}`)))],
      };
      this.derivedRuns.set(id, { input, blocks: [block] });
      assembler.process([block]);
    };

    const runShape = JSON.stringify(["run", presentation.expanded]);
    if ("run" in step) {
      const members = step.run;
      if (step.final) {
        item(`item:run:${members[0].id}`, [...shared, "final", step.done, ...members.map((m) => m.card)], () => {
          const rows = renderRun(members.map((m) => m.card), { ...options, current: false });
          return { rows, shape: runShape, paint: step.done ? [] : settle(rows, members[0]) };
        }, members);
        return;
      }
      const { shown, current, receipt } = step;
      item(`item:run:${members[0].id}`, [...shared, shown, current, receipt?.phase ?? !!receipt, step.active && options.pulse, ...members.slice(0, shown).map((m) => m.card)], () => {
        const rows = renderRun(members.slice(0, shown).map((m) => m.card), { ...options, current });
        return { rows, shape: runShape, paint: receipt ? settle(rows, receipt.member, receipt.phase) : [] };
      }, members);
      return;
    }

    const { source } = step, { card } = source, isThinking = card.toolName === "thinking";
    if (step.final) {
      item(`item:${source.id}`, [...shared, "final", step.done, card], () => {
        const rows = isThinking ? renderThinking(card, { ...options, text: card.detail ?? "", window: false }).rows : renderTool(card, options);
        return {
          rows, shape: JSON.stringify(isThinking ? ["thinking", false, presentation.expanded] : ["tool", presentation.expanded]),
          paint: step.done ? [] : settle(rows, source),
        };
      }, [source]);
      return;
    }
    const { window, done, flowText } = step;
    const text = isThinking ? card.detail ?? "" : "";
    const undrawnFlow = isThinking && source.live && !this.gate.flowDrawn(source.id, text);
    item(`item:${source.id}`, [...shared, window, presentation.thinkingRows, done, undrawnFlow, step.active && options.pulse, flowText, card], () => {
      const { rows, paced } = isThinking
        ? renderThinking(card, { ...options, maxRows: presentation.thinkingRows, text: presentation.expanded && !window ? text : flowText, window })
        : { rows: renderTool(card, options), paced: undefined };
      return {
        rows, playback: window,
        shape: JSON.stringify(isThinking ? ["thinking", window, presentation.expanded] : ["tool", presentation.expanded]),
        paint: paced ? [{ id: localId(source.id), text: flowText, ...paced }] : [
          ...(undrawnFlow ? [{ id: localId(source.id), text, from: rows.length - 1, to: rows.length }] : []),
          ...(!window && !done ? settle(rows, source) : []),
        ],
        ...(window ? { paintReserve: presentation.thinkingRows ?? 1 + BODY_ROWS } : {}),
      };
    }, [source]);
  }

  private markDirty(component: T, mutatedNode?: Component): void {
    if (this.disposed || this.disabled || (mutatedNode !== undefined && this.observingComponent === mutatedNode) || this.observingComponent === component) return;
    const entry = this.byComponent.get(component as object);
    if (entry) {
      if ((entry.index ?? Infinity) < this.offset) {
        this.coldDirty = true;
        if (this.latestOptions?.mutableHistory && this.coldPrefix) this.resetCold();
      }
      entry.dirty = true; this.semanticRevision += 1;
    }
  }

  private installSubtreeHooks(entry: Entry<T>, kind: ProjectionKind): { ok: boolean; allHooked: boolean } {
    const owner = entry.component, self = this as unknown as ProjectionCache<Component>;
    const prevHooks = entry.hooks, nextHooks = new Set<HookState>();
    let allHooked = true;
    if (kind !== "spacer") {
      const stack: Component[] = [owner], visited = new Set<object>();
      while (stack.length) {
        const node = stack.pop()!;
        if (visited.has(node as object)) continue;
        visited.add(node as object);
        if (hasHookMethod(node)) {
          const state = this.installHookOn(node, owner);
          if (!state) return { ok: false, allHooked: false };
          nextHooks.add(state);
        } else {
          allHooked = false;
        }
        if (node === owner && kind === "process") continue;
        for (const child of childComponents(node)) stack.push(child);
      }
    }
    if (prevHooks) {
      for (const old of prevHooks) {
        if (nextHooks.has(old)) continue;
        const owners = old.listeners.get(self);
        owners?.delete(owner);
        if (owners && owners.size === 0) {
          old.listeners.delete(self);
          this.hooks.delete(old);
          if (old.listeners.size === 0) this.restoreHook(old);
        }
      }
    }
    entry.hooks = nextHooks;
    return { ok: true, allHooked };
  }

  private installHookOn(node: Component, owner: T): HookState | undefined {
    const self = this as unknown as ProjectionCache<Component>;
    const existing = hookState(node);
    if (existing) {
      let owners = existing.listeners.get(self);
      if (!owners) { owners = new Set(); existing.listeners.set(self, owners); }
      owners.add(owner);
      this.hooks.add(existing);
      return existing;
    }
    const target = node as unknown as Record<PropertyKey, unknown>;
    const state: HookState = { component: node, listeners: new Map([[self, new Set([owner])]]), methods: new Map() };
    try {
      Object.defineProperty(target, HOOK_STATE_KEY, { configurable: true, enumerable: false, value: state, writable: true });
      for (const name of HOOK_METHODS) {
        const original = target[name];
        if (typeof original !== "function") continue;
        const descriptor = Object.getOwnPropertyDescriptor(target, name);
        const wrapper = function (this: Component, ...args: unknown[]) {
          try { return (original as (...values: unknown[]) => unknown).apply(this, args); }
          finally {
            for (const [cache, owners] of state.listeners) {
              for (const rootOwner of owners) cache.markDirty(rootOwner, node);
            }
          }
        };
        Object.defineProperty(target, name, { configurable: true, enumerable: descriptor?.enumerable ?? false, value: wrapper, writable: true });
        state.methods.set(name, { descriptor, original, wrapper });
      }
      if (!state.methods.size) { delete target[HOOK_STATE_KEY]; return state; }
      this.hooks.add(state);
      return state;
    } catch {
      this.restoreHook(state);
      return undefined;
    }
  }

  private disposeHooks(): void {
    const self = this as unknown as ProjectionCache<Component>;
    for (const state of this.hooks) {
      state.listeners.delete(self);
      if (state.listeners.size === 0) this.restoreHook(state);
    }
    this.hooks.clear();
  }

  private restoreHook(state: HookState): void {
    const target = state.component as unknown as Record<PropertyKey, unknown>;
    for (const [name, method] of state.methods) {
      if (target[name] !== method.wrapper) continue;
      try {
        if (method.descriptor) Object.defineProperty(target, name, method.descriptor);
        else delete target[name];
      } catch { /* best effort */ }
    }
    if (target[HOOK_STATE_KEY] === state) {
      try { delete target[HOOK_STATE_KEY]; } catch { /* best effort */ }
    }
  }
}
