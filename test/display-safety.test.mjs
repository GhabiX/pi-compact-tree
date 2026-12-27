import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderRun, renderTool, renderThinking } from "../extensions/format.ts";
import { toTreeCard } from "../extensions/group.ts";

const options = { width: 80, expanded: false, current: true, pulse: 0, theme: false };
const tool = (name, parts, isError = false, details = {}, args = {}) => toTreeCard({
  toolName: name, args, result: { content: parts.map(text => ({ type: "text", text })), isError, details },
});
const safe = (rows, width) => {
  for (const row of rows) {
    assert.doesNotMatch(row, /\p{Cc}/u);
    assert.ok(visibleWidth(row) <= width);
  }
};
test("binary results stay out of every preview without masking null-separated paths", () => {
  const raw = "\0\ufffd\u000b\f".repeat(50);
  const source = {toolName:"bash",result:{content:[{type:"text",text:raw}]}};
  for (const expanded of [false,true]) {
    const rows = renderRun([toTreeCard(source)], {...options,expanded});
    assert.match(rows.join(" "), /Binary output hidden/);
    safe(rows.map(stripTerminalSequences), 80);
    assert.equal(source.result.content[0].text, raw);
  }
  assert.match(tool("bash",["a\0b\0"]).output,/a b/);
});
test("terminal controls, multi-line diagnostics and diff text cannot move the cursor", () => {
  const text = "A\r\nB\rC\tD\b\v\f\x07\x1b[2J\x1b]0;title\x07\x1b[31mred\x1b[0m\x9b\x7f\x1b";
  const card = tool("bash",[text],false,{}, {command:text});
  for (const width of [16, 40, 80, 100]) for (const expanded of [false,true]) {
    const opts = {...options,width,expanded};
    for (const c of [card,tool("edit",[],false,{diff:"+"+text},{path:text}),tool("write",[],false,{}, {path:text}),
      tool("provider_error",[],true,{}, {text}),tool("codemode",[],true,{calls:[{name:"bash",args:"{}",status:"error",error:text}]})]) {
      for(const rows of [renderTool(c,opts),renderRun([c],opts),renderRun([c],{...opts,current:false})]) {
        safe(rows.map(row=>row.replace(/\x1b\[[0-9;]*m/gu,"")),width);
      }
    }
  }
  const thought=toTreeCard({toolName:"thinking",lastMessage:{content:[{type:"thinking",thinking:text}]}});
  safe(renderThinking(thought,{...options,text:thought.detail,window:true}).rows.map(stripTerminalSequences),80);
  assert.match(card.output,/A\nB/);
  assert.doesNotMatch(card.output,/title/);
});
test("fold addresses never replace errors and standalone codemode errors survive",()=>{
  const error=tool("bash",["failed\nexit code 3","\n〔#24〕"],true);
  assert.match(renderRun([error],{...options,current:false}).join(" "), /exit code 3/);
  assert.match(tool("codemode",["Validation failed for tool"],true).output,/Validation failed/);
  assert.equal(tool("read",["\n〔#12〕"]).output,"\n〔#12〕");
});
test("count file lines before preview folding, ignoring trailing newline and metadata",()=>{
  const content="one\n\n\nfour\n";
  assert.match(renderTool(tool("read",[content,"\n〔#4〕"]),options).join(" "),/Read 4 lines/);
  assert.match(renderTool(tool("write",[],false,{}, {content}),options).join(" "),/Wrote 4 lines/);
});
test("a long failed command leaves room for the error on the same line", () => {
  const error = tool("bash",["bad path","\n〔#24〕"],true,{}, {command:"echo foo ".repeat(30)});
  for (const width of [40,80,120]) {
    const rows = renderRun([error],{...options, width, current:false});
    assert.match(stripTerminalSequences(rows[1]),/Bash.*Error: bad path/);
    assert.ok(visibleWidth(rows[1])<=width);
  }
});
