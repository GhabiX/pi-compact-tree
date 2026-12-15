import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentTasks } from "../extensions/agent-tasks.ts";

const task = task => ({ agent: "scout", task });
const result = (status, extra = {}) => ({ status, messages: [], usage: { input: 123, output: 42 }, ...extra });

test("overlapping calls and same-name parallel tasks keep identity, status and independent clocks", () => {
  const model = new AgentTasks();
  model.start("one", { tasks: [task("a"), task("b")] }, false);
  model.start("two", task("c"), false);
  const [a, b, c] = model.rows;
  model.update("one", { results: [result("running"), result("pending")] }, 0);
  model.update("two", { results: [result("running")] }, 120);
  model.update("one", { results: [result("running"), result("running")] }, 200);
  model.update("one", { results: [result("running"), result("completed")] }, 350);
  model.update("two", { results: [result("failed", { errorMessage: "test failed" })] }, 380);
  model.finish("two", true, 381);
  assert.equal(model.active, true);
  model.update("one", { results: [result("completed"), result("completed")] }, 420);
  model.finish("one", false, 425);
  model.update("two", { results: [result("running")] }, 500);
  assert.equal(model.active, false);
  assert.deepEqual([a, b, c].map(r => [r.task, r.status, r.started, r.ended]),
    [["a", "completed", 0, 420], ["b", "completed", 200, 350], ["c", "failed", 120, 380]]);
  assert.equal(c.error, "test failed");
  assert.equal(a.input, 123);
  assert.equal(a.output, 42);
  model.start("next", task("d"), false);
  assert.deepEqual(model.rows.map(r => r.task), ["d"]);
});

test("chain updates use step identity, retain templates, and mark never-started steps as skipped", () => {
  const model = new AgentTasks();
  model.start("chain", { chain: [task("scan"), task("review {previous}"), task("test")] }, false);
  model.update("chain", { results: [result("completed", { step: 1 })] }, 50);
  model.update("chain", { results: [result("running", { step: 2, task: "huge substituted output" })] }, 100);
  model.update("chain", { results: [result("aborted", { step: 2 })] }, 200);
  model.finish("chain", true, 210);
  assert.deepEqual(model.rows.map(r => r.status), ["completed", "aborted", "skipped"]);
  assert.equal(model.rows[1].task, "review {previous}");
  assert.equal(model.rows[2].started, undefined);
});

test("shell activity follows outstanding call IDs within the child, not the parent's tools", () => {
  const model = new AgentTasks();
  model.start("id", task("run checks"), false);
  const messages = [{ role: "assistant", content: ["first", "second"].map(id =>
    ({ type: "toolCall", id, name: "bash", arguments: { command: "echo " + id } })) }];
  const show = () => model.update("id", { results: [result("running", { messages })] }, 10);
  show();
  assert.equal(model.rows[0].activity, "waiting on 2 shells");
  messages.push({ role: "toolResult", toolCallId: "second" });
  show();
  assert.equal(model.rows[0].activity, "waiting on 1 shell");
  messages.push({ role: "toolResult", toolCallId: "first" });
  show();
  assert.doesNotMatch(model.rows[0].activity, /waiting/);
  assert.deepEqual(model.rows[0].transcript, ["› bash echo first", "› bash echo second"]);
});

test("partial data is bounded, sanitized and never projects private reasoning or tool results", () => {
  const model = new AgentTasks();
  for (const data of [null, {}, { action: "status" }, { tasks: [null] }, { agent: "invalid" }]) {
    model.start("ignore", data, false);
    assert.equal(model.active, false);
  }
  model.start("id", { agent: "scout\n\x1b[31mred", task: "x".repeat(2047) + "🌱".repeat(10) }, false);
  const messages = [{ role: "assistant", content: [{ type: "thinking", thinking: "hidden" },
    { type: "text", text: "progress\none\x07" }, { type: "toolCall", name: "read", arguments: { path: "目录/a.ts" } }] },
    { role: "toolResult", content: [{ type: "text", text: "hidden" }] }];
  const details = { results: [result("running", { messages })] };
  const before = structuredClone(details);
  model.update("id", details, 0);
  assert.deepEqual(details, before);
  const row = model.rows[0];
  assert.deepEqual(row.transcript, ["progress\none", "› read 目录/a.ts"]);
  assert.equal(row.activity, "read 目录/a.ts");
  assert.equal(row.agent, "scout red");
  assert.doesNotMatch(row.task, /[\ud800-\udfff]/u);
  assert.ok(row.task.length <= 2049);
  model.settle(1000);
  assert.equal(row.status, "aborted");
  assert.equal(model.active, false);
});
