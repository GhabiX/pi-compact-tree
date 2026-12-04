import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { isGapRow } from "./format.ts";
import type { PaintSpan, SnapshotBlock } from "./snapshot.ts";

export type OutputSpan = {
  id: string;
  at: number;
  kind: SnapshotBlock["kind"];
  shape: string;
  sources?: readonly string[];
  playback?: boolean;
  enters?: boolean;
  paintReserve?: number;
  paint?: readonly PaintSpan[];
};

export type NativeOutput = {
  mixed?: boolean;
  excluded?: boolean;
  rows: readonly string[];
  blocks: readonly SnapshotBlock[];
};

export type OutputInitialState = {
  afterProcess: boolean;
  lastRow?: string;
};

const visibleNative = (row: string): boolean =>
  stripTerminalSequences(row).trim() !== "" || /\x1b\[[0-9;]*m/u.test(row);

export function createOutputAssembler(
  onDrop?: (span: PaintSpan) => void,
  initial?: OutputInitialState,
): {
  process(blocks: readonly SnapshotBlock[]): void;
  native(source: NativeOutput): void;
  state(): { at: number; afterProcess: boolean; spanCount: number };
  finish(): SnapshotBlock[];
} {
  const lines: string[] = [];
  const spans: OutputSpan[] = [];
  let afterProcess = initial?.afterProcess ?? false;
  const drop = (paint: readonly PaintSpan[] | undefined) => {
    if (onDrop && paint) for (const span of paint) onDrop(span);
  };
  const hasOutput = () => lines.length > 0 || initial !== undefined;
  const lastOutput = () => (lines.length ? lines[lines.length - 1] : initial?.lastRow);
  const append = (rows: readonly string[]) => {
    for (const row of rows) lines.push(row);
  };

  const process = (blocks: readonly SnapshotBlock[]) => {
    for (const block of blocks) if (!block.rows.length) drop(block.paint);
    if (!blocks.some((block) => block.rows.length)) return;
    while (lines.length && isGapRow(lines[lines.length - 1])) lines.pop();
    while (spans.length && spans[spans.length - 1].at >= lines.length) {
      drop(spans.pop()!.paint);
    }
    const tail = spans.at(-1);
    if (tail?.paint?.length) {
      const kept = lines.length - tail.at;
      tail.paint = tail.paint.flatMap((span) => {
        if (span.to <= span.from || span.from >= kept) { onDrop?.(span); return []; }
        return [span.to > kept ? { ...span, to: kept } : span];
      });
    }
    let first = true;
    for (const block of blocks) {
      if (!block.rows.length) continue;
      const at = lines.length;
      const pad = first && hasOutput() ? 1 : 0;
      if (pad) lines.push("");
      append(block.rows);
      spans.push({
        id: block.id, at, kind: block.kind, shape: block.shape, sources: block.sources,
        playback: block.playback,
        ...(block.paintReserve === undefined ? {} : { paintReserve: block.paintReserve + pad }),
        paint: block.paint?.map((span) => ({ ...span, from: span.from + pad, to: span.to + pad })),
      });
      first = false;
    }
    afterProcess = true;
  };

  const native = (source: NativeOutput) => {
    if (source.mixed && source.excluded) {
      for (const block of source.blocks) drop(block.paint);
      return;
    }
    const at = lines.length;
    let first = 0, contentAt = at;
    if (afterProcess) {
      while (first < source.rows.length && isGapRow(source.rows[first])) first += 1;
      if (first >= source.rows.length) {
        for (const block of source.blocks) drop(block.paint);
        return;
      }
      const head = source.rows[first];
      if (visibleNative(head) && (!hasOutput() || !isGapRow(lastOutput() ?? ""))) lines.push("");
      contentAt = lines.length;
      append(source.rows.slice(first));
      afterProcess = false;
    } else {
      append(source.rows);
    }
    if (lines.length <= at) {
      for (const block of source.blocks) drop(block.paint);
      return;
    }
    let offset = 0, emitted = false;
    for (const block of source.blocks) {
      const end = offset + block.rows.length;
      if (end > first) {
        const dropped = Math.max(0, first - offset), padding = emitted ? 0 : contentAt - at;
        const paint = block.paint?.flatMap((span) => {
          if (span.to <= span.from || span.to <= dropped) { onDrop?.(span); return []; }
          return [{ ...span, from: Math.max(0, span.from - dropped) + padding, to: span.to - dropped + padding }];
        });
        spans.push({
          id: block.id, kind: block.kind, shape: block.shape, sources: block.sources,
          at: emitted ? contentAt + offset - first : at,
          playback: block.playback, enters: block.enters,
          ...(block.paintReserve === undefined ? {} : { paintReserve: block.paintReserve - dropped + padding }),
          ...(block.paint === undefined ? {} : { paint }),
        });
        emitted = true;
      } else {
        drop(block.paint);
      }
      offset = end;
    }
  };

  return {
    process,
    native,
    state: () => ({ at: lines.length, afterProcess, spanCount: spans.length }),
    finish: () => spans.map(({ at, ...span }, index) => ({
      ...span,
      rows: lines.slice(at, spans[index + 1]?.at ?? lines.length),
    })).filter((block) => block.rows.length > 0),
  };
}
