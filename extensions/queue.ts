/** Paced prefixes (Thinking, live prose), admission records, and settle receipts. */
import { normalizeThinkingPrefix } from "./format.ts";
import { addMotionTick, armMotion, clearMotion, motionNow, type MotionSample } from "./motion.ts";

export const RATE_MS = 1000;
export const CATCHUP_MS = 1000;
export const UNITS_PER_TOKEN = 4;
export const MIN_TOKENS_PER_SECOND = 10;

const graphemeSegmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
type GraphemeIndex = { source: string; ends: number[]; units: number[] };

const isHan = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
};

const unitLength = (text: string): number => {
  let units = 0;
  for (const char of text) units += isHan(char) ? UNITS_PER_TOKEN : 1;
  return units;
};

function prefixByUnits(text: string, units: number, key: string, cache: Map<string, GraphemeIndex>): string {
  if (units <= 0) return "";
  let index = cache.get(key);
  if (index?.source !== text) {
    const ends: number[] = [], costs: number[] = [];
    let total = 0;
    for (const part of graphemeSegmenter.segment(text)) {
      ends.push(part.index + part.segment.length);
      total += unitLength(part.segment);
      costs.push(total);
    }
    index = { source: text, ends, units: costs };
    cache.set(key, index);
  }
  let lo = 0, hi = index.units.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (index.units[mid] <= units) lo = mid + 1;
    else hi = mid;
  }
  return text.slice(0, lo ? index.ends[lo - 1] : 0);
}

export const sourceId = (token: string, tool: string): string => `card:${token}:${tool}`;
export const settleId = (source: string, phase?: string): string => `settle:${source}${phase ? `#${phase}` : ""}`;
const settleOwner = (id: string): string => id.slice("settle:".length).split("#")[0];

export type Admission = "play" | "final";
export type FlowSource = { id: string; text: string; live: boolean; ended: boolean; interrupted?: boolean; limit: string };

function commonPrefix(left: string, right: string): string {
  let end = 0;
  while (end < left.length && end < right.length && left[end] === right[end]) end += 1;
  return left.slice(0, end);
}

type Flow = {
  text: string; shown: string; drawn?: string; buffered?: string; limit: string;
  credit: number; rate: number; seenAt: number; doneAt?: number; ended: boolean; finished?: true;
};

const gates = new Map<WeakRef<PaintGate>, object>();
const activeGates = new Set<WeakRef<PaintGate>>();
const releaseGate = (ref: WeakRef<PaintGate>): void => {
  const token = gates.get(ref);
  if (token) clearMotion(token);
  activeGates.delete(ref);
  gates.delete(ref);
};
const finalizer = new FinalizationRegistry<WeakRef<PaintGate>>(releaseGate);
addMotionTick((sample) => {
  for (const ref of activeGates) {
    const gate = ref.deref();
    if (gate) gate.advance(sample);
    else releaseGate(ref);
  }
});

export class PaintGate {
  private readonly token = {};
  private readonly ref = new WeakRef(this);
  private flows = new Map<string, Flow>();
  private settled = new Map<string, number>();
  /** Explicit offscreen releases are progress, never evidence of a physical draw. */
  private bufferedSettles = new Map<string, number>();
  private indexes = new Map<string, GraphemeIndex>();
  private active: string[] = [];
  private revisionValue = 0;
  get revision(): number { return this.revisionValue; }

  constructor() { gates.set(this.ref, this.token); finalizer.register(this, this.ref, this.ref); }

  prepare(sources: readonly FlowSource[], scheduler: boolean): void {
    this.active = sources.filter((s) => scheduler && s.live && !s.interrupted).map((s) => s.id);
    for (const source of sources) {
      if (!scheduler || !source.live || source.interrupted) {
        if (this.flows.delete(source.id)) this.revisionValue++;
        this.indexes.delete(source.id);
        continue;
      }
      let flow = this.flows.get(source.id);
      if (!flow) {
        flow = {
          text: source.text, shown: "", limit: source.limit,
          drawn: source.text === "" ? "" : undefined, credit: 0, rate: 0, seenAt: motionNow(), ended: source.ended,
        };
        this.flows.set(source.id, flow);
        this.revisionValue++;
      } else if (flow.finished) {
        if (flow.text !== source.text) {
          flow.text = flow.shown = flow.limit = source.text;
          if (source.text === "") {
            flow.drawn = "";
            flow.buffered = undefined;
          } else {
            flow.drawn = undefined;
            flow.buffered = source.text;
            delete flow.finished;
          }
          this.indexes.delete(source.id);
          this.revisionValue++;
        }
      } else {
        if (flow.text !== source.text) {
          if (source.text.startsWith(flow.text)) {
            const now = motionNow(), seconds = (now - flow.seenAt) / 1000;
            const weight = 1 - Math.exp((-seconds * 1000) / RATE_MS);
            if (seconds > 0) flow.rate += weight * (unitLength(source.text.slice(flow.text.length)) / seconds - flow.rate);
            flow.seenAt = now;
          }
          const normalized = normalizeThinkingPrefix(source.text, commonPrefix(source.text, flow.shown));
          if (!source.text.startsWith(flow.shown) || (flow.drawn !== flow.shown && normalized !== flow.shown)) {
            flow.shown = normalized;
            if (source.text === "") { flow.drawn = ""; flow.buffered = undefined; }
            else {
              if (flow.drawn !== normalized) flow.drawn = undefined;
              if (flow.buffered !== normalized) flow.buffered = undefined;
            }
            flow.credit = 0;
          }
          this.indexes.delete(source.id);
          flow.text = source.text;
          this.revisionValue++;
        }
        flow.limit = source.limit;
      }
      flow.ended = source.ended;
      if (flow.ended && flow.drawn === flow.text) flow.finished = true;
    }
    this.arm();
  }

  flowText(id: string): string { return this.flows.get(id)?.shown ?? ""; }
  flowComplete(id: string, text: string): boolean { const flow = this.flows.get(id); return !flow || flow.drawn === text || flow.buffered === text; }
  flowDrawn(id: string, text: string): boolean { const flow = this.flows.get(id); return !flow || flow.drawn === text; }
  isBuffered(id: string, text: string): boolean {
    return id.startsWith("settle:") ? this.bufferedSettles.has(id) : this.flows.get(id)?.buffered === text;
  }
  isSettled(source: string, phase?: string): boolean { const id = settleId(source, phase); return this.settled.has(id) || this.bufferedSettles.has(id); }
  settledAt(source: string, phase?: string): number | undefined { const id = settleId(source, phase); return this.settled.get(id) ?? this.bufferedSettles.get(id); }
  flowDoneAt(id: string): number | undefined { return this.flows.get(id)?.doneAt; }

  admit(source: string, how: Admission): Admission {
    const decided = this.admission(source);
    if (decided) return decided;
    this.settled.set(settleId(source, how), motionNow());
    return how;
  }

  admission(source: string): Admission | undefined {
    return this.settled.has(settleId(source, "play")) ? "play" : this.settled.has(settleId(source, "final")) ? "final" : undefined;
  }

  acknowledge(id: string, text: string): boolean {
    if (id.startsWith("settle:")) {
      if (this.settled.has(id)) return false;
      this.settled.set(id, motionNow());
      this.revisionValue++;
      return true;
    }
    const flow = this.flows.get(id);
    if (!flow || text !== flow.shown || text === flow.drawn) return false;
    flow.drawn = text;
    if (text === flow.text) {
      this.indexes.delete(id);
      flow.doneAt = motionNow();
      if (flow.ended) flow.finished = true;
    }
    this.revisionValue++;
    this.arm();
    return true;
  }

  buffer(id: string, text: string): boolean {
    if (id.startsWith("settle:")) {
      if (this.settled.has(id) || this.bufferedSettles.has(id)) return false;
      this.bufferedSettles.set(id, motionNow());
    } else {
      const flow = this.flows.get(id);
      if (!flow || text !== flow.shown || text === flow.drawn || text === flow.buffered) return false;
      flow.buffered = text;
      if (text === flow.text) { this.indexes.delete(id); flow.doneAt = motionNow(); }
    }
    this.revisionValue++;
    this.arm();
    return true;
  }

  advance(sample: MotionSample): void {
    const id = this.active.find((key) => { const flow = this.flows.get(key)!; return !this.flowComplete(key, flow.text); });
    if (id) {
      const flow = this.flows.get(id)!;
      if (flow.shown === "" || flow.drawn === flow.shown || flow.buffered === flow.shown) {
        const pending = unitLength(flow.text.slice(flow.shown.length));
        const rate = Math.max(MIN_TOKENS_PER_SECOND * UNITS_PER_TOKEN, flow.rate + (pending * 1000) / CATCHUP_MS);
        flow.credit += (rate * Math.max(0, sample.elapsedMs)) / 1000;
        const units = unitLength(flow.shown) + Math.floor(flow.credit);
        const prefix = prefixByUnits(flow.text, units, id, this.indexes);
        const shown = prefix.length > flow.limit.length ? flow.limit : prefix;
        if (shown.length > flow.shown.length) {
          flow.credit -= unitLength(shown.slice(flow.shown.length));
          if (prefix.length >= flow.limit.length) flow.credit %= 1;
          flow.shown = shown;
          this.revisionValue++;
        }
      }
    }
    this.arm();
  }

  interrupt(): void {
    this.flows.clear(); this.indexes.clear(); this.active = [];
    this.revisionValue++;
    this.disarm();
  }

  get hasOwnedState(): boolean { return this.flows.size > 0 || this.settled.size > 0 || this.bufferedSettles.size > 0; }

  retainSources(ids: readonly string[]): void {
    const current = new Set(ids);
    const owned = [...this.flows.keys(), ...[...this.settled.keys(), ...this.bufferedSettles.keys()].map(settleOwner)];
    const removed = owned.filter((id) => !current.has(id));
    if (removed.length) this.retireRemoved(removed);
  }

  retireRemoved(ids: readonly string[]): void {
    if (!ids.length) return;
    const removed = new Set(ids);
    for (const id of ids) { this.flows.delete(id); this.indexes.delete(id); }
    for (const records of [this.settled, this.bufferedSettles])
      for (const id of records.keys()) if (removed.has(settleOwner(id))) records.delete(id);
    this.active = this.active.filter((id) => !removed.has(id));
    this.revisionValue++;
    this.arm();
  }

  reset(): void {
    this.flows.clear(); this.indexes.clear(); this.settled.clear(); this.bufferedSettles.clear(); this.active = [];
    this.revisionValue++;
    this.disarm();
  }

  dispose(): void { this.reset(); releaseGate(this.ref); finalizer.unregister(this.ref); }

  private arm(): void {
    const id = this.active.find((key) => { const flow = this.flows.get(key)!; return !this.flowComplete(key, flow.text); });
    const flow = id && this.flows.get(id);
    if (flow && (flow.shown === "" || flow.drawn === flow.shown || flow.buffered === flow.shown)) {
      activeGates.add(this.ref); armMotion(this.token);
    } else this.disarm();
  }

  private disarm(): void { activeGates.delete(this.ref); clearMotion(this.token); }
}

export function resetPaintQueue(): void {
  for (const ref of gates.keys()) ref.deref()?.reset();
}
