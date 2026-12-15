/** Output per second for one main-model request. No tool time or child usage. */
import type { MessageStartEvent, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";

type Reply = Extract<MessageStartEvent["message"], { role: "assistant" }>;
export type Rate = { tokensPerSecond: number; estimated: boolean };

export class ResponseRate {
  private startMs?: number;
  private bytes = 0;
  private reported = 0;
  private sample?: Rate;
  private sampledAt = 0;

  reset(): void {
    this.startMs = undefined;
    this.sample = undefined;
    this.reported = this.bytes = this.sampledAt = 0;
  }

  start(message: Reply): void {
    this.reset();
    // Providers may open the stream after sending the request. Only the initial
    // offset needs wall time, the running clock is monotonic.
    const offset = message.timestamp > 0 ? Math.max(0, Date.now() - message.timestamp) : 0;
    this.startMs = performance.now() - offset;
  }

  update(message: Reply, event: MessageUpdateEvent["assistantMessageEvent"]): void {
    if (this.startMs === undefined) return;
    if (message.usage?.output > 0) this.reported = message.usage.output;
    if (event?.type === "text_delta" || event?.type === "thinking_delta" || event?.type === "toolcall_delta") {
      this.bytes += Buffer.byteLength(event.delta);
    }
  }

  read(): Rate | undefined {
    if (this.startMs === undefined) return this.sample;
    const now = performance.now();
    const elapsed = now - this.startMs;
    // Most providers report usage only at the end. Count each delta once and
    // mark the provisional reading, including streams with partial counters.
    if (elapsed >= 500 && (!this.sample || now - this.sampledAt >= 250)) {
      const output = this.reported || this.bytes / 4;
      if (output > 0) this.sample = { tokensPerSecond: output * 1000 / elapsed, estimated: true };
      this.sampledAt = now;
    }
    return this.sample;
  }

  end(message: Reply): void {
    const elapsed = ("durationMs" in message && typeof message.durationMs === "number")
      ? message.durationMs : this.startMs === undefined ? 0 : performance.now() - this.startMs;
    this.reset();
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    const output = message.usage?.output;
    if (output > 0 && elapsed > 0 && Number.isFinite(output) && Number.isFinite(elapsed)) {
      this.sample = { tokensPerSecond: output * 1000 / elapsed, estimated: false };
    }
  }

  settle(): void {
    if (this.startMs !== undefined) this.reset();
  }
}
