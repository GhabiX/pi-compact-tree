/** Main-model output received during (now - 1s, now]. No request averages. */
import type { MessageStartEvent, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";

type Reply = Extract<MessageStartEvent["message"], { role: "assistant" }>;
export type Rate = { tokensPerSecond: number; estimated: boolean };
type Delta = { at: number; block: number; text: string; increment?: number };
export const RATE_REFRESH_MS = 125;

export class ResponseRate {
  private streaming = false;
  private deltas: Delta[] = [];
  private reported = 0;
  private skipped = false;
  private first?: number;
  private total?: number;
  private sample?: Rate;
  private refreshAt = 0;

  reset(): void {
    this.streaming = false;
    this.deltas = [];
    this.first = this.total = this.sample = undefined;
    this.reported = this.refreshAt = 0;
    this.skipped = false;
  }

  start(): void {
    this.reset();
    this.streaming = true;
  }

  private expire(now: number): void {
    let i = 0;
    while (i < this.deltas.length && this.deltas[i].at <= now - 1000) i++;
    if (i) this.deltas.splice(0, i);
  }

  update(message: Reply, event: MessageUpdateEvent["assistantMessageEvent"]): void {
    if (!this.streaming || !event || (event.type !== "text_delta" && event.type !== "thinking_delta" &&
        event.type !== "toolcall_delta") || !event.delta) return;
    const at = performance.now();
    this.expire(at);
    this.first ??= at;
    const output = message.usage?.output;
    const fresh = Number.isFinite(output) && output > this.reported;
    const increment = fresh && !this.skipped ? output - this.reported : undefined;
    if (fresh) this.reported = output;
    this.skipped = !fresh;
    this.deltas.push({ at, block: event.contentIndex, text: event.delta, increment });
  }

  read(): Rate | undefined {
    const now = performance.now();
    if (now < this.refreshAt) return this.sample;
    this.expire(now);
    if (!this.deltas.length) return this.sample = undefined;
    this.refreshAt = now + RATE_REFRESH_MS;
    // The final cumulative counter is valid only while the entire reply fits.
    if (this.total !== undefined && this.first! > now - 1000)
      return this.sample = { tokensPerSecond: this.total, estimated: false };
    const chunks: string[] = [];
    let tokens = 0, previous: number | undefined;
    for (const { block, text, increment } of this.deltas) {
      tokens += increment ?? NaN;
      if (block !== previous || !chunks.length) chunks.push(text);
      else chunks[chunks.length-1] += text;
      previous = block;
    }
    if (Number.isFinite(tokens)) return this.sample = { tokensPerSecond: tokens, estimated: false };
    // Join adjacent fragments of the same block before counting, independent
    // of network packet boundaries. Four UTF-8 bytes make about one token.
    const estimate = chunks.reduce((sum, text) => sum + Buffer.byteLength(text) / 4, 0);
    return this.sample = { tokensPerSecond: Math.max(1, Math.round(estimate)), estimated: true };
  }

  end(message: Reply): void {
    if (!this.streaming || message.stopReason === "error" || message.stopReason === "aborted") return this.reset();
    this.streaming = false;
    const output = message.usage?.output;
    if (Number.isFinite(output) && output > 0) this.total = output;
    this.refreshAt = 0;
  }

  get draining(): boolean { return !this.streaming && this.deltas.length > 0; }

  settle(): void {
    if (this.streaming) this.reset();
  }
}
