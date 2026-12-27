import assert from "node:assert/strict";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { addressableBlockTail, allowsFrozenBlockChange, frozenBlockConstraint, preservesFrozenBlocks } from "./anchor.ts";

export const BEAT_MS = 60_000 / 100;
export const TICK_MS = BEAT_MS / 4;
const BAR_TICKS = 16;
export const motionMs = (rows: number): number => Math.min(Math.max(1, rows), BAR_TICKS) * TICK_MS;
export const restEnd = (at: number): number => (Math.floor(at / BEAT_MS) + 1) * BEAT_MS;

const dim = (row: string) => `\x1b[2m${row.replace(/\x1b\[[0-9;]*m/gu, "")}\x1b[22m`;

function sweep(row: string, presence: number): string {
  const width = visibleWidth(row), edge = Math.ceil(presence * width), band = Math.max(1, Math.ceil(width / 6));
  if (width === 0) return row;
  const plain = stripTerminalSequences(row), solid = Math.max(0, edge - 2 * band), soft = Math.max(0, edge - band);
  return `${sliceByColumn(row, 0, solid)}\x1b[0m\x1b[38;5;244m${sliceByColumn(plain, solid, soft - solid)}` +
    `\x1b[2m${sliceByColumn(plain, soft, edge - soft)}\x1b[0m`;
}

export type PaintSpan = { id: string; text: string; from: number; to: number; settled?: true };
export type SnapshotBlock = {
  id: string; kind: "structure" | "native"; rows: readonly string[]; shape: string;
  enters?: boolean; playback?: boolean; paintReserve?: number; paint?: readonly PaintSpan[];
  sources?: readonly string[]; cold?: true;
};

export type PublishedBlock = SnapshotBlock & {
  phase?: "stable" | "pending" | "transition" | "deferred";
  progress?: number; startedAt?: number; deadlineAt?: number; targetShape?: string;
};

export type DeferredBlock = { id: string; reason: "frozen-block" | "frozen-order" | "host-addressable-tail" };
export type SnapshotPhase = "stable" | "pending" | "transition" | "content" | "committed" | "barrier" | "deferred";
export type SnapshotTarget = { kind?: "committed" | "empty" | "fallback"; blocks: readonly SnapshotBlock[]; structureKey?: string; reason?: string };

export type RenderResult = {
  kind: "committed" | "empty" | "fallback"; blocks?: PublishedBlock[]; deferred?: DeferredBlock[];
  phase: SnapshotPhase; rootRevision: number; structureKey: string; reason?: string; progress?: number;
};

export type PaintRun = { offset: number; blocks: readonly PublishedBlock[] };

type StationarySpan = {
  blocks: SnapshotBlock[];
  published: PublishedBlock[];
  rows?: readonly string[];
  height: number;
  ids: Set<string>;
  sources: Set<string>;
};

type CommittedState = { kind: "committed" | "empty" | "fallback"; blocks: SnapshotBlock[]; structureKey: string; reason?: string };
type LocalMotion = { from: SnapshotBlock; target: SnapshotBlock; startedAt: number; durationMs: number; progress: number; removing: boolean };
type OwnerState = {
  committed: CommittedState; geometryReady: boolean;
  local: {
    latest: CommittedState; visible: SnapshotBlock[]; staged?: SnapshotBlock[];
    motions: Map<string, LocalMotion>; deferred: DeferredBlock[]; event: SnapshotPhase; progress?: number;
  };
};

const copyBlock = <T extends SnapshotBlock>(b: T): T => ({
  ...b, rows: [...b.rows],
  ...(b.sources && { sources: [...b.sources] }),
  ...(b.paint && { paint: b.paint.map((s) => ({ ...s })) }),
});

function matchSpan(blocks: readonly SnapshotBlock[], span: StationarySpan | undefined): number {
  if (!span || !span.blocks.length || blocks.length < span.blocks.length) return -1;
  const first = span.blocks[0], m = span.blocks.length, limit = blocks.length - m;
  let start = -1;
  for (let i = 0; i <= limit; i += 1) {
    if (blocks[i] === first) { start = i; break; }
  }
  if (start < 0) return -1;
  for (let i = 1; i < m; i += 1) if (blocks[start + i] !== span.blocks[i]) return -1;
  return start;
}

function checkedBlocks(blocks: readonly SnapshotBlock[], span?: StationarySpan): SnapshotBlock[] {
  const s = matchSpan(blocks, span);
  if (s >= 0 && span) {
    const m = span.blocks.length, ids = new Set<string>();
    for (let i = 0; i < blocks.length; i += 1) {
      if (i === s) { i += m - 1; continue; }
      const id = blocks[i].id;
      assert.ok(id && !span.ids.has(id) && !ids.has(id), `duplicate or empty snapshot block: ${id}`);
      ids.add(id);
    }
    return [...blocks];
  }
  const ids = new Set<string>();
  for (const block of blocks) {
    assert.ok(block.id && !ids.has(block.id), `duplicate or empty snapshot block: ${block.id}`);
    ids.add(block.id);
  }
  return [...blocks];
}

const sameShape = (a: SnapshotBlock, b: SnapshotBlock): boolean => a.id === b.id && a.kind === b.kind && a.shape === b.shape;
const sameRows = (a: readonly string[], b: readonly string[]): boolean => a === b || (a.length === b.length && a.every((r, i) => r === b[i]));

function sameBlock(left: SnapshotBlock, right: SnapshotBlock): boolean {
  if (left === right) return true;
  if (left.cold || right.cold) return left.cold === right.cold && sameShape(left, right) && left.rows === right.rows;
  return sameShape(left, right) && left.playback === right.playback && left.paintReserve === right.paintReserve &&
    left.enters === right.enters && JSON.stringify(left.paint) === JSON.stringify(right.paint) &&
    sameRows(left.rows, right.rows) && sameRows(left.sources ?? [], right.sources ?? []);
}

function sameBlocks(a: readonly SnapshotBlock[], b: readonly SnapshotBlock[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!sameBlock(a[i], b[i])) return false;
  return true;
}

const cloneResult = (r: RenderResult): RenderResult => ({
  ...r, blocks: r.blocks?.map(copyBlock), deferred: r.deferred?.map((e) => ({ ...e })),
});

const sameTarget = (a: CommittedState, b: CommittedState): boolean =>
  a.kind === b.kind && a.structureKey === b.structureKey && a.reason === b.reason && sameBlocks(a.blocks, b.blocks);

function transitionRows(from: readonly string[], to: readonly string[], progress: number): string[] {
  const amount = Math.max(0, Math.min(1, progress));
  if (amount <= 0) return [...from];
  if (amount >= 1) return [...to];
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(from.length, to.length) && from[prefix] === to[prefix]) prefix += 1;
  while (suffix < Math.min(from.length, to.length) - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix += 1;
  const before = from.length - prefix - suffix, after = to.length - prefix - suffix;
  const h = before + (after - before) * amount;
  const shown = Math.ceil(h - 1e-9), presence = h - Math.floor(h), partial = presence > 1e-9;
  let middle: string[];
  if (after < before) {
    const end = from.length - suffix, tail = from.slice(end - (shown - after), end);
    if (partial && presence <= 0.5 && tail.length) tail[0] = dim(tail[0]);
    middle = [...to.slice(prefix, to.length - suffix), ...tail];
  } else {
    middle = to.slice(prefix, prefix + shown);
    if (partial && middle.length) middle[middle.length - 1] = sweep(middle.at(-1)!, presence);
  }
  return [...to.slice(0, prefix), ...middle, ...to.slice(to.length - suffix)];
}

function intermediate(motion: LocalMotion, frozenPrefix?: readonly string[]): SnapshotBlock {
  if (motion.progress <= 0) return frozenPrefix?.length
    ? { ...motion.from, rows: [...frozenPrefix, ...motion.from.rows.slice(frozenPrefix.length)] }
    : motion.from;
  if (motion.progress >= 1) return motion.target;
  const { from, target } = motion, rows = transitionRows(from.rows, target.rows, motion.progress);
  const held = frozenPrefix?.length ? [...frozenPrefix, ...rows.slice(frozenPrefix.length)] : rows;
  return {
    ...from, rows: held,
    ...((from.sources || target.sources) && { sources: [...new Set([...(from.sources ?? [from.id]), ...(target.sources ?? [target.id])])] }),
  };
}

function targetState(target: SnapshotTarget, span?: StationarySpan): CommittedState {
  const blocks = checkedBlocks(target.blocks, span);
  const hasRows = blocks.some((b) => b.rows.length);
  const kind = target.kind ?? (hasRows ? "committed" : "empty");
  if (kind === "fallback") assert.ok(typeof target.reason === "string", "fallback requires a reason");
  return { kind, blocks, structureKey: target.structureKey ?? kind, reason: target.reason };
}

const heightRange = (blocks: readonly SnapshotBlock[], from = 0, to = blocks.length): number => {
  let h = 0;
  for (let i = from; i < to; i += 1) h += blocks[i].rows.length;
  return h;
};

const heightOf = (blocks: readonly SnapshotBlock[]): number => heightRange(blocks);

export function materialize(blocks: readonly SnapshotBlock[], gap?: { at: number; rows: readonly string[] }): string[] {
  let total = gap ? gap.rows.length : 0;
  for (let i = 0; i < blocks.length; i += 1) total += blocks[i].rows.length;
  const rows = new Array<string>(total);
  let out = 0;
  for (let i = 0; i <= blocks.length; i += 1) {
    if (gap?.at === i) {
      const g = gap.rows;
      for (let j = 0; j < g.length; j += 1) rows[out++] = g[j];
    }
    if (i < blocks.length) {
      const br = blocks[i].rows;
      for (let j = 0; j < br.length; j += 1) rows[out++] = br[j];
    }
  }
  return rows;
}

export class FrameCoordinator {
  private rootRevision = 0;
  private viewportTop = 0;
  private owner: OwnerState | undefined;
  private coldSpan: StationarySpan | undefined;
  private publication: {
    height: number; owners: RenderResult[]; paintRuns: readonly PaintRun[];
    coldAt: number; layout?: { at: number; padding: number; rows: readonly string[] };
  } | undefined;

  register(initial: SnapshotTarget = { blocks: [] }): void {
    assert.ok(!this.owner, "the root is already registered");
    const committed = targetState(initial);
    this.owner = {
      committed, geometryReady: true,
      local: { latest: committed, visible: committed.blocks, motions: new Map(), deferred: [], event: "stable" },
    };
  }

  onGeometryChange(): void {
    const owner = this.requireOwner();
    this.viewportTop = 0;
    this.coldSpan = undefined;
    owner.local.motions.clear(); owner.local.deferred = []; owner.local.staged = undefined;
    owner.geometryReady = false;
  }

  stage(target: SnapshotTarget, now = 0): "opened" | "rebased" | "unchanged" {
    const owner = this.requireOwner();
    assert.ok(Number.isFinite(now), "snapshot stage uses finite monotonic milliseconds");
    const latest = owner.local.latest;
    const hasRows = target.blocks.some((b) => b.rows.length);
    const kind = target.kind ?? (hasRows ? "committed" : "empty");
    if (owner.geometryReady && latest.kind === kind && latest.reason === target.reason &&
        latest.structureKey === (target.structureKey ?? kind) && sameBlocks(latest.blocks, target.blocks)) return "unchanged";
    return this.stageBlocks(owner, targetState(target, this.coldSpan), now);
  }

  advance(progress: number): RenderResult[] {
    assert.ok(progress >= 0 && progress <= 1, "snapshot progress must be between 0 and 1");
    const owner = this.requireOwner();
    if (owner.local.motions.size) this.advanceBlocks(owner, () => progress);
    return this.publish();
  }

  advanceTo(now: number): RenderResult[] | undefined {
    const owner = this.requireOwner();
    const changed = owner.local.motions.size > 0 && this.advanceBlocks(owner, (m) =>
      Math.max(m.progress, Math.min(1, (now - m.startedAt) / m.durationMs)));
    return changed ? this.publish() : undefined;
  }

  commit(): RenderResult[] { return this.advance(1); }

  cancel(): void {
    const owner = this.owner;
    if (!owner) return;
    owner.local.motions.clear(); owner.local.deferred = []; owner.local.staged = undefined;
    owner.local.latest = { ...owner.committed, blocks: owner.local.visible };
  }

  observeBoundary(viewportTop: number): RenderResult[] | undefined {
    assert.ok(Number.isInteger(viewportTop) && viewportTop >= 0, "viewport boundary must be a nonnegative row");
    if (viewportTop <= this.viewportTop) return undefined;
    assert.ok(this.publication, "publish an initial frame before observing its boundary");
    assert.ok(viewportTop <= this.publication.height, "viewport boundary is outside the publication");
    this.viewportTop = viewportTop;
    const owner = this.requireOwner(), before = owner.local.deferred, hadMotion = owner.local.motions.size;
    this.reconcileBlocks(owner, 0);
    const changed = hadMotion !== owner.local.motions.size || !sameBlocks(owner.local.visible, owner.local.staged!) ||
      before.length !== owner.local.deferred.length || before.some((e, i) => e.id !== owner.local.deferred[i]?.id || e.reason !== owner.local.deferred[i]?.reason);
    if (changed) return this.publish();
    owner.local.staged = undefined;
    return undefined;
  }

  observeAvailableBoundary(viewportTop: number): RenderResult[] | undefined {
    assert.ok(Number.isInteger(viewportTop) && viewportTop >= 0, "viewport boundary must be a nonnegative row");
    assert.ok(this.publication, "publish an initial frame before observing its boundary");
    return this.observeBoundary(Math.min(viewportTop, this.publication.height));
  }

  publish(): RenderResult[] {
    const owner = this.requireOwner();
    this.rootRevision += 1;
    const current = owner.committed;
    if (!owner.geometryReady) {
      const barrier: RenderResult = {
        kind: "empty", phase: "barrier", rootRevision: this.rootRevision, structureKey: current.structureKey, reason: current.reason,
      };
      this.publication = { height: 0, owners: [barrier], paintRuns: [], coldAt: -1 };
      return [barrier];
    }
    const published = this.publishBlocks(owner, this.rootRevision);
    this.publication = { height: published.height, owners: [published.result], paintRuns: published.paintRuns, coldAt: published.coldAt };
    return [published.result];
  }

  readBlocks(): readonly PublishedBlock[] {
    assert.ok(this.publication, "snapshot coordinator has no publication");
    return this.publication.owners[0].blocks ?? [];
  }

  /** One read-only host layout per publication. Padding is outside document history. */
  readRows(at = 0, padding = 0): readonly string[] {
    const blocks = this.readBlocks(), publication = this.publication!;
    const cached = publication.layout;
    if (cached && cached.at === at && cached.padding === padding) return cached.rows;

    const span = this.coldSpan, start = publication.coldAt;
    const end = start + (span?.blocks.length ?? 0);
    const gap = padding ? { at, rows: Array<string>(padding).fill("") } : undefined;
    let rows: string[];
    if (span && start >= 0 && (!gap || at <= start || at >= end)) {
      span.rows ??= materialize(span.published);
      const head = materialize(blocks.slice(0, start), gap && at <= start ? gap : undefined);
      const tail = materialize(blocks.slice(end), gap && at >= end ? { ...gap, at: at - end } : undefined);
      rows = head.concat(span.rows, tail);
    } else {
      rows = materialize(blocks, gap);
    }
    publication.layout = { at, padding, rows };
    return rows;
  }

  readPaintRuns(): readonly PaintRun[] {
    assert.ok(this.publication, "snapshot coordinator has no publication");
    return this.publication.paintRuns;
  }

  get publishedHeight(): number {
    assert.ok(this.publication, "snapshot coordinator has no publication");
    return this.publication.height;
  }

  get hasDeferred(): boolean { return (this.publication?.owners[0].deferred?.length ?? 0) > 0; }
  readFrozen(): readonly string[] {
    assert.ok(this.publication, "snapshot coordinator has no publication");
    return (this.publication.owners[0].deferred ?? []).filter((e) => e.reason === "frozen-block").map((e) => e.id);
  }

  render(): { rootRevision: number; rows: string[]; owners: RenderResult[] } {
    assert.ok(this.publication, "snapshot coordinator has no publication");
    return { rootRevision: this.rootRevision, rows: materialize(this.readBlocks()), owners: this.publication.owners.map(cloneResult) };
  }

  get currentRootRevision(): number { return this.rootRevision; }
  get hasPending(): boolean { return (this.owner?.local.motions.size ?? 0) > 0; }
  dispose(): void { this.cancel(); }

  private requireOwner(): OwnerState {
    assert.ok(this.owner, "register the root before using the coordinator");
    return this.owner;
  }

  private stageBlocks(owner: OwnerState, target: CommittedState, now: number): "opened" | "rebased" | "unchanged" {
    if (owner.geometryReady && sameTarget(owner.local.latest, target)) return "unchanged";
    const rebased = owner.local.motions.size > 0;
    if (!owner.geometryReady) {
      owner.local = { latest: target, visible: target.blocks, staged: target.blocks, motions: new Map(), deferred: [], event: "committed" };
    } else {
      owner.local.latest = target;
      this.reconcileBlocks(owner, now);
    }
    owner.geometryReady = true;
    return rebased ? "rebased" : "opened";
  }

  private reconcileBlocks(owner: OwnerState, now: number): void {
    const local = owner.local;
    const current = local.visible, latest = local.latest.blocks;
    const span = this.coldSpan, sCur = matchSpan(current, span), sLat = matchSpan(latest, span);
    if (span && span.blocks.length > 1 && sCur >= 0 && sLat >= 0 &&
        ![...local.motions.keys()].some((id) => span.ids.has(id))) {
      const m = span.blocks.length;
      const overlapsSpan = (b: SnapshotBlock) =>
        span.ids.has(b.id) || (b.sources ?? [b.id]).some((s) => span.sources.has(s));
      let disjoint = true;
      for (let i = 0; i < current.length && disjoint; i += 1) {
        if (i === sCur) { i += m - 1; continue; }
        if (overlapsSpan(current[i])) disjoint = false;
      }
      for (let i = 0; i < latest.length && disjoint; i += 1) {
        if (i === sLat) { i += m - 1; continue; }
        if (overlapsSpan(latest[i])) disjoint = false;
      }
      if (disjoint) {
        const sentinelRows = { length: span.height } as unknown as readonly string[];
        const sentinel: SnapshotBlock = { id: "\0cold-span", kind: "native", rows: sentinelRows, shape: "\0cold-span", cold: true };
        const reducedCur = [...current.slice(0, sCur), sentinel, ...current.slice(sCur + m)];
        const reducedLat = [...latest.slice(0, sLat), sentinel, ...latest.slice(sLat + m)];
        const constraint = frozenBlockConstraint(reducedCur, reducedLat, this.viewportTop);
        if (constraint.topologyCompatible) {
          const reducedNext = this.reconcileCore(local, reducedCur, reducedLat, constraint, now);
          const idx = reducedNext.indexOf(sentinel);
          local.staged = [...reducedNext.slice(0, idx), ...span.blocks, ...reducedNext.slice(idx + 1)];
          local.event = "content"; local.progress = undefined;
          return;
        }
      }
    }
    local.staged = this.reconcileCore(local, current, latest, frozenBlockConstraint(current, latest, this.viewportTop), now);
    local.event = "content"; local.progress = undefined;
  }

  private reconcileCore(
    local: OwnerState["local"], current: readonly SnapshotBlock[], latest: readonly SnapshotBlock[],
    constraint: ReturnType<typeof frozenBlockConstraint>, now: number,
  ): SnapshotBlock[] {
    const currentById = new Map(current.map((b) => [b.id, b]));
    const desiredById = new Map(latest.map((b) => [b.id, b]));
    const boundary = this.viewportTop;
    const frozenRows = new Map<string, number>();
    let start = 0;
    for (const block of current) { frozenRows.set(block.id, Math.max(0, boundary - start)); start += block.rows.length; }
    const { pinned, topologyCompatible, order } = constraint;
    local.deferred = topologyCompatible ? [] : [{ id: "root", reason: "frozen-order" }];
    {
      const ordered = new Set(order);
      let successor: string | undefined;
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const old = current[i];
        if (ordered.has(old.id)) { successor = old.id; continue; }
        if (old.kind !== "structure" || pinned.has(old.id)) continue;
        order.splice(successor === undefined ? order.length : order.indexOf(successor), 0, old.id);
        ordered.add(old.id); successor = old.id;
      }
    }
    const retained = new Set<string>(), unmergedSources = new Set<string>();
    for (const id of pinned) {
      const old = currentById.get(id)!, target = desiredById.get(id);
      const targetSources = topologyCompatible || !target ? undefined : new Set(target.sources ?? [id]);
      const keepsSources = !targetSources || (old.sources ?? [id]).every((s) => targetSources.has(s));
      if (!target || !keepsSources || !allowsFrozenBlockChange(old.rows, target.rows, frozenRows.get(id)!)) {
        retained.add(id);
        for (const source of target?.sources ?? []) unmergedSources.add(source);
      }
    }
    const next: SnapshotBlock[] = [], entering = new Map<LocalMotion, number>();
    let enteringRows = 0;
    for (const id of order) {
      const old = currentById.get(id), desired = desiredById.get(id), removing = !desired && !pinned.has(id);
      const target = desired ?? (removing ? { ...old!, rows: [], shape: `removed:${old!.shape}` } : old!);
      const motion = local.motions.get(id);
      if (retained.has(id) || (removing && old!.sources?.some((s) => unmergedSources.has(s)))) {
        local.motions.delete(id);
        if (!desired || !sameBlock(old!, target)) local.deferred.push({ id, reason: "frozen-block" });
        next.push(old!); continue;
      }
      if (!target.playback && motion && sameShape(motion.target, target) && motion.target.rows.length === target.rows.length) {
        motion.target = target; motion.removing = removing;
        next.push(intermediate(motion, pinned.has(id) ? old!.rows.slice(0, frozenRows.get(id)) : undefined));
        continue;
      }
      local.motions.delete(id);
      const from = old ?? { ...target, rows: [], shape: `inserted:${target.shape}` };
      const structural = from.kind === "structure" || target.kind === "structure" || !!target.enters;
      if (!target.playback && structural && !removing && from.rows.length !== target.rows.length) {
        const rows = Math.abs(target.rows.length - from.rows.length);
        const m: LocalMotion = { from, target, removing, startedAt: Math.ceil(now / TICK_MS) * TICK_MS, progress: 0, durationMs: motionMs(rows) };
        if (from.rows.length === 0) { entering.set(m, rows); enteringRows += rows; }
        local.motions.set(id, m); next.push(from);
      } else if (!removing) next.push(target);
    }
    if (enteringRows > 0) {
      // New entries share one bar after motions already in flight. Scan once,
      // without expanding the history into function arguments.
      const rowMs = motionMs(enteringRows) / enteringRows;
      let at = Math.ceil(now / TICK_MS) * TICK_MS;
      for (const motion of local.motions.values()) {
        if (!entering.has(motion)) at = Math.max(at, motion.startedAt + motion.durationMs);
      }
      for (const [motion, rows] of entering) {
        motion.startedAt = at;
        motion.durationMs = rows * rowMs;
        at += motion.durationMs;
      }
    }
    const ordered = new Set(order);
    for (const id of local.motions.keys()) if (!ordered.has(id)) local.motions.delete(id);
    return next;
  }

  private advanceBlocks(owner: OwnerState, progressAt: (motion: LocalMotion) => number): boolean {
    const local = owner.local, boundary = this.viewportTop, source = local.staged ?? local.visible;
    const span = this.coldSpan, s = matchSpan(source, span);
    if (span && span.blocks.length > 1 && s >= 0 && ![...local.motions.keys()].some((id) => span.ids.has(id))) {
      const m = span.blocks.length, head: SnapshotBlock[] = [], tail: SnapshotBlock[] = [];
      let changed = false, start = 0;
      const step = (block: SnapshotBlock, out: SnapshotBlock[]) => {
        const frozenRows = Math.max(0, boundary - start);
        start += block.rows.length;
        const motion = local.motions.get(block.id);
        if (!motion) { out.push(block); return; }
        const progress = progressAt(motion);
        changed = changed || progress !== motion.progress;
        motion.progress = local.progress = progress;
        const visible = intermediate(motion, frozenRows > 0 ? block.rows.slice(0, frozenRows) : undefined);
        if (progress >= 1) { local.motions.delete(block.id); if (motion.removing) return; }
        out.push(visible);
      };
      for (let i = 0; i < s; i += 1) step(source[i], head);
      start += span.height;
      for (let i = s + m; i < source.length; i += 1) step(source[i], tail);
      if (changed) { local.staged = [...head, ...span.blocks, ...tail]; local.event = "committed"; }
      return changed;
    }
    const next: SnapshotBlock[] = [];
    let changed = false, start = 0;
    for (const block of source) {
      const frozenRows = Math.max(0, boundary - start);
      start += block.rows.length;
      const motion = local.motions.get(block.id);
      if (!motion) { next.push(block); continue; }
      const progress = progressAt(motion);
      changed = changed || progress !== motion.progress;
      motion.progress = local.progress = progress;
      const visible = intermediate(motion, frozenRows > 0 ? block.rows.slice(0, frozenRows) : undefined);
      if (progress >= 1) { local.motions.delete(block.id); if (motion.removing) continue; }
      next.push(visible);
    }
    if (changed) { local.staged = next; local.event = "committed"; }
    return changed;
  }

  private updateColdSpan(
    blocks: readonly SnapshotBlock[], published: readonly PublishedBlock[], motions: ReadonlyMap<string, LocalMotion>, reusedAt: number,
  ): { start: number; len: number; headHeight: number } {
    const eligible = (i: number) =>
      Boolean(blocks[i]?.cold && published[i]?.phase === "stable" && !blocks[i].playback && !blocks[i].paint?.length && !motions.has(blocks[i].id));
    let first = -1;
    for (let i = 0; i < blocks.length; i += 1) {
      if (eligible(i)) { first = i; break; }
    }
    if (first < 0) {
      this.coldSpan = undefined;
      return { start: -1, len: 0, headHeight: 0 };
    }
    const prev = this.coldSpan;
    if (prev && prev.blocks.length > 0 && first + prev.blocks.length <= blocks.length && blocks[first] === prev.blocks[0]) {
      let matchesPrev = true;
      // Reusing the published span already checked identity and excluded
      // all moving/deferred IDs. Only a newly extended tail needs inspection.
      for (let k = 1; first !== reusedAt && k < prev.blocks.length; k += 1) {
        if (blocks[first + k] !== prev.blocks[k] || !eligible(first + k)) { matchesPrev = false; break; }
      }
      if (matchesPrev) {
        let end = first + prev.blocks.length;
        while (end < blocks.length && eligible(end)) end += 1;
        for (let k = first + prev.blocks.length; k < end; k += 1) {
          const b = blocks[k];
          prev.rows = undefined;
          prev.blocks.push(b);
          prev.published.push(published[k]);
          prev.height += b.rows.length;
          prev.ids.add(b.id);
          for (const s of b.sources ?? [b.id]) prev.sources.add(s);
        }
        return { start: first, len: prev.blocks.length, headHeight: heightRange(blocks, 0, first) };
      }
    }
    let end = first + 1;
    while (end < blocks.length && eligible(end)) end += 1;
    const spanBlocks = blocks.slice(first, end), spanPub = published.slice(first, end);
    const ids = new Set<string>(), sources = new Set<string>();
    let height = 0;
    for (const b of spanBlocks) {
      height += b.rows.length;
      ids.add(b.id);
      for (const s of b.sources ?? [b.id]) sources.add(s);
    }
    this.coldSpan = { blocks: spanBlocks, published: spanPub, height, ids, sources };
    return { start: first, len: spanBlocks.length, headHeight: heightRange(blocks, 0, first) };
  }

  private preservesFrozenWithSpan(committed: readonly SnapshotBlock[], blocks: readonly SnapshotBlock[], boundary: number, sBlocks: number): boolean {
    if (boundary <= 0) return true;
    const span = this.coldSpan;
    if (span && sBlocks >= 0 && matchSpan(committed, span) === sBlocks) {
      let rem = boundary, headAligned = true;
      for (let i = 0; i < sBlocks; i += 1) {
        if (committed[i].rows.length !== blocks[i].rows.length) { headAligned = false; break; }
        if (!allowsFrozenBlockChange(committed[i].rows, blocks[i].rows, rem)) return false;
        rem -= committed[i].rows.length;
        if (rem <= 0) return true;
      }
      if (headAligned) {
        rem -= span.height;
        if (rem <= 0) return true;
        const m = span.blocks.length;
        return preservesFrozenBlocks(committed.slice(sBlocks + m), blocks.slice(sBlocks + m), rem);
      }
    }
    return preservesFrozenBlocks(committed, blocks, boundary);
  }

  private publishBlocks(owner: OwnerState, rootRevision: number): { result: RenderResult; height: number; paintRuns: readonly PaintRun[]; coldAt: number } {
    const local = owner.local, boundary = this.viewportTop, candidate = local.staged ?? local.visible;
    const span = this.coldSpan, sCand = matchSpan(candidate, span);
    const candHeight = span && sCand >= 0
      ? heightRange(candidate, 0, sCand) + span.height + heightRange(candidate, sCand + span.blocks.length, candidate.length)
      : heightOf(candidate);
    const tail = boundary > 0 && candHeight === boundary ? addressableBlockTail(local.visible, candidate, boundary) : { blocks: candidate };
    if (tail.retained) {
      local.motions.delete(tail.retained);
      local.deferred = local.deferred.filter((e) => e.id !== tail.retained);
      local.deferred.push({ id: tail.retained, reason: "host-addressable-tail" });
    }
    const blocks = tail.blocks as SnapshotBlock[];
    const sBlocks = tail.retained ? matchSpan(blocks, span) : sCand;
    assert.ok(this.preservesFrozenWithSpan(owner.committed.blocks, blocks, boundary, sBlocks), "publication changed the frozen prefix");
    const prior = owner.committed, moving = [...local.motions.values()];
    const phase = moving.length ? (moving.some((m) => m.progress > 0) ? "transition" : "pending") : local.deferred.length ? "deferred" : local.event;
    owner.committed = { ...local.latest, blocks, structureKey: moving.length || local.deferred.length ? prior.structureKey : local.latest.structureKey };
    local.visible = blocks; local.staged = undefined;
    const frozen = new Set(local.deferred.map((e) => e.id));
    const toPublished = (block: SnapshotBlock): PublishedBlock => {
      const m = local.motions.get(block.id);
      return {
        ...block, phase: m ? (m.progress > 0 ? "transition" : "pending") : frozen.has(block.id) ? "deferred" : "stable",
        progress: m?.progress, startedAt: m?.startedAt, deadlineAt: m && m.startedAt + m.durationMs,
        targetShape: m?.target.shape ?? block.shape,
      };
    };
    let published: PublishedBlock[];
    let totalHeight: number, reusedAt = -1;
    if (span && sBlocks >= 0 &&
        ![...local.motions.keys()].some((id) => span.ids.has(id)) &&
        !local.deferred.some((e) => span.ids.has(e.id))) {
      const m = span.blocks.length;
      const headPub: PublishedBlock[] = [], tailPub: PublishedBlock[] = [];
      for (let i = 0; i < sBlocks; i += 1) headPub.push(toPublished(blocks[i]));
      for (let i = sBlocks + m; i < blocks.length; i += 1) tailPub.push(toPublished(blocks[i]));
      reusedAt = sBlocks;
      published = headPub.concat(span.published, tailPub);
      totalHeight = tail.retained
        ? heightRange(blocks, 0, sBlocks) + span.height + heightRange(blocks, sBlocks + m, blocks.length)
        : candHeight;
    } else {
      published = blocks.map(toPublished);
      totalHeight = tail.retained ? heightOf(blocks) : candHeight;
    }
    const result: RenderResult = {
      kind: totalHeight && local.latest.kind === "empty" ? "committed" : local.latest.kind,
      phase, rootRevision, structureKey: owner.committed.structureKey, reason: local.latest.reason,
      progress: moving.length ? moving.reduce((min, m) => Math.min(min, m.progress), 1) : local.progress,
      deferred: local.deferred.map((e) => ({ ...e })),
      blocks: published,
    };
    local.event = "stable"; local.progress = undefined;
    const updated = this.updateColdSpan(blocks, published, local.motions, reusedAt);
    const paintRuns: readonly PaintRun[] = updated.start >= 0 && updated.len > 0
      ? [
          ...(updated.start > 0 ? [{ offset: 0, blocks: published.slice(0, updated.start) }] : []),
          ...(updated.start + updated.len < published.length
            ? [{ offset: updated.headHeight + this.coldSpan!.height, blocks: published.slice(updated.start + updated.len) }]
            : []),
        ]
      : [{ offset: 0, blocks: published }];
    return { result, height: totalHeight, paintRuns, coldAt: updated.start };
  }
}
