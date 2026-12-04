import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {configure} from './replay/source.mjs';
import {piRoot} from './pi-host.mjs';
import folding from './fixtures/sophon-folding-1875677f.ts';

// Run with node --experimental-strip-types --import ./test/register.mjs --test test/fullscreen-invariants.test.mjs.
// The real host fixture replaces global clocks; these tests must remain sequential.
const source = configure();
const {createFixture} = await import('./replay/fixture.mjs');
const theme = await import(pathToFileURL(`${piRoot}/dist/modes/interactive/theme/theme.js`).href);
const {loadExtensions} = await import(pathToFileURL(`${piRoot}/dist/core/extensions/loader.js`).href);
after(() => { try { source.verify(); } finally { source.hook.deregister(); } });

const usage = {input:0, output:1, cacheRead:0, cacheWrite:0, totalTokens:1,
  cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}};
const assistant = (content, stopReason='stop') => ({role:'assistant', api:'openai-responses',
  provider:'fixture', model:'fixture-model', content, stopReason, timestamp:1, usage});
const thought = text => assistant([{type:'thinking', thinking:text}]);
const user = text => ({role:'user', content:[{type:'text', text}], timestamp:2});
const state = f => f.Container.prototype[Symbol.for('pi-compact-ui2tree/container-render-v1')];
const cache = f => state(f).cacheByContainer.get(f.mode.chatContainer);
const coordinator = f => state(f).rootFrames.get(f.mode.renderer).coordinator;
const blocks = f => coordinator(f).readBlocks();
const screen = f => f.mode.renderer.getScreenLines().map(f.stripTerminalSequences);
const blockRows = f => blocks(f).flatMap(b => b.rows).map(f.stripTerminalSequences);
const flows = f => [...cache(f).gate.flows.values()];
const ticks = async (f, count) => { for (let i=0; i<count; i++) await f.tick(25); };
const draw = async f => {
  f.mode.ui.requestRender();
  while (await f.frame());
  await ticks(f, 80);
};
async function fixture(t, options={}) {
  const f = await createFixture({settings:{quietStartup:true}, ...options});
  t.after(() => assert.equal(f.close().remainingTimers, 0, 'shutdown disposes every timer'));
  return f;
}
async function endTurn(f, message) {
  await f.emit({type:'message_end', message});
  await f.emit({type:'agent_end', messages:[]});
  await f.emit({type:'agent_settled'});
}
function uniqueBlocks(f) {
  const ids = blocks(f).map(b => b.id);
  assert.equal(new Set(ids).size, ids.length, 'published block IDs are unique');
}

// Positive regressions of aux-queued-probe.mjs, aux-cold-probe.mjs and boundary-probe.mjs.
// Do not assert that a component enters the old irreversible cold representation: retiring
// less aggressively is a valid repair. The actual screen, not published rows, is the draw oracle.
test('M1 fullscreen: queued -> native notify -> execution_start -> error keeps the command and failure', async t => {
  const f = await fixture(t, {tuiMode:'fullscreen'});
  await f.emit({type:'agent_start'});
  await f.emit({type:'message_start', message:assistant([], 'toolUse')});
  const call = {type:'toolCall', id:'queued-call', name:'bash',
    arguments:{command:'printf QUEUED_TOOL_SENTINEL'}};
  const message = assistant([{type:'thinking', thinking:'Completed plan.'}, call], 'toolUse');
  await f.emit({type:'message_update', message});
  await f.emit({type:'message_end', message});
  const tool = f.mode.pendingTools.get(call.id);
  assert.ok(tool, 'the real host created a queued tool component');
  assert.notEqual(tool.executionStarted, true);
  f.context.ui.notify('NATIVE_NOTICE_BEFORE_EXECUTION', 'warning');
  await ticks(f, 320);
  assert.ok(screen(f).some(r => r.includes('NATIVE_NOTICE_BEFORE_EXECUTION')));
  await f.emit({type:'tool_execution_start', toolCallId:call.id, toolName:'bash', args:call.arguments});
  await f.emit({type:'tool_execution_end', toolCallId:call.id, isError:true,
    result:{content:[{type:'text', text:'QUEUED_FAILURE_SENTINEL'}], isError:true}});
  await f.emit({type:'agent_end', messages:[]});
  await f.emit({type:'agent_settled'});
  await ticks(f, 160);
  assert.equal(tool.executionStarted, true);
  assert.equal(tool.result.isError, true);
  const rows = screen(f);
  assert.ok(rows.some(r => /shell command|Bash\(/.test(r) || r.includes('QUEUED_TOOL_SENTINEL')),
    'a genuinely executed shell command must be visible after the notification boundary');
  assert.ok(rows.some(r => r.includes('QUEUED_FAILURE_SENTINEL')),
    'the failed command diagnostic must remain visible');
});

test('M2 fullscreen: offscreen streaming advances the final buffer without drawn ack; scrolling back draws it', async t => {
  const f = await fixture(t, {tuiMode:'fullscreen', history:40});
  const scroll = f.mode.transcriptScrollView;
  scroll.scrollToStart();
  while (await f.frame());
  assert.equal(scroll.isFollowingEnd, false);
  let seenOffscreen = false, falseAck = false;
  const stop = f.onRender(() => {
    seenOffscreen ||= screen(f).some(r => r.includes('OFFSCREEN_SENTINEL'));
    falseAck ||= flows(f).some(x => x.text.includes('OFFSCREEN_SENTINEL') && !!x.drawn);
  });
  const body = Array.from({length:12}, (_, i) =>
    `OFFSCREEN_SENTINEL_${i} is a live assistant body.`).join('\n');
  const message = assistant([{type:'text', text:body}]);
  await f.emit({type:'agent_start'});
  await f.emit({type:'message_start', message:assistant([])});
  await f.emit({type:'message_update', message});
  await f.frame();
  await endTurn(f, message);
  await ticks(f, 600);
  stop();
  // The flow owns rendered native rows, including the host's blank/padding rows.
  const flow = flows(f).find(x => x.text.includes('OFFSCREEN_SENTINEL_11'));
  const normalizeBody = text => text?.split('\n').map(r => r.trim()).filter(Boolean).join('\n');
  const offscreen = {seen:seenOffscreen, falseAck, following:scroll.isFollowingEnd,
    shown:flow?.shown, drawn:flow?.drawn, rows:blockRows(f)};

  // Exercise recovery even when an offscreen invariant is broken, so the regression
  // also verifies that returning to the viewport can produce a real host receipt.
  let seenAtBottom = false;
  f.onRender(() => { seenAtBottom ||= screen(f).some(r => r.includes('OFFSCREEN_SENTINEL_11')); });
  scroll.scrollToEnd();
  await draw(f);
  await ticks(f, 600);
  assert.equal(scroll.isFollowingEnd, true);
  assert.equal(seenAtBottom, true, 'the final body really reached the physical fullscreen viewport');
  assert.ok(screen(f).some(r => r.includes('OFFSCREEN_SENTINEL_11')));
  assert.deepEqual({seen:offscreen.seen, falseAck:offscreen.falseAck, following:offscreen.following},
    {seen:false, falseAck:false, following:false}, 'no hidden prefix may receive a drawn receipt');
  assert.ok(offscreen.drawn === undefined || offscreen.drawn === '', 'offscreen means not drawn');
  assert.equal(normalizeBody(offscreen.shown), body, 'the final buffered prefix must advance even without a draw receipt');
  assert.ok(offscreen.rows.some(r => r.includes('OFFSCREEN_SENTINEL_11')),
    'the final document buffer must not stall behind an invisible playback prefix');
  assert.ok(flow, 'the real stream owns a flow before returning to the viewport');
  assert.equal(flow.drawn, flow.text,
    'only after scrolling back can the complete body be acknowledged drawn');
});

test('M3 fullscreen: Text.setText refreshes native bytes behind a settled boundary', async t => {
  const f = await fixture(t, {tuiMode:'fullscreen', restored:[thought('Cold thought.')]});
  const status = new f.Text('OLD_DYNAMIC_STATUS', 0, 0);
  f.mode.chatContainer.addChild(status);
  f.mode.chatContainer.addChild(new f.Text('TAIL_BOUNDARY', 0, 0));
  await draw(f); await draw(f);
  assert.ok(screen(f).some(r => r.includes('OLD_DYNAMIC_STATUS')));
  status.setText('NEW_DYNAMIC_STATUS');
  await draw(f);
  assert.ok(status.render(80).some(r => r.includes('NEW_DYNAMIC_STATUS')), 'native component did mutate');
  assert.ok(screen(f).some(r => r.includes('NEW_DYNAMIC_STATUS')), 'addressable history must refresh');
  assert.ok(!screen(f).some(r => r.includes('OLD_DYNAMIC_STATUS')), 'stale native bytes must disappear');

  let customLabel = 'CUSTOM_COLD_BEFORE';
  const custom = {
    invalidate() {},
    render() { return [customLabel]; },
  };
  f.mode.chatContainer.addChild(custom);
  f.mode.chatContainer.addChild(new f.Text('CUSTOM_TAIL_CUT', 0, 0));
  await draw(f); await draw(f);
  assert.ok(cache(f).cold?.components.includes(custom), 'custom native component entered cold prefix');
  assert.ok(screen(f).some(r => r.includes('CUSTOM_COLD_BEFORE')));
  customLabel = 'CUSTOM_COLD_AFTER';
  custom.invalidate();
  await draw(f);
  assert.ok(screen(f).some(r => r.includes('CUSTOM_COLD_AFTER')), 'component.invalidate() refreshes cold fullscreen history');
  assert.ok(!screen(f).some(r => r.includes('CUSTOM_COLD_BEFORE')));

  const nestedBox = new f.Container();
  const nestedText = new f.Text('NESTED_COLD_OLD', 0, 0);
  nestedBox.addChild(nestedText);
  f.mode.chatContainer.addChild(nestedBox);
  f.mode.chatContainer.addChild(new f.Text('NESTED_TAIL_CUT', 0, 0));
  await draw(f); await draw(f);
  assert.ok(cache(f).cold?.components.includes(nestedBox), 'nested container entered cold prefix');
  assert.ok(screen(f).some(r => r.includes('NESTED_COLD_OLD')));
  nestedText.setText('NESTED_COLD_NEW');
  await draw(f);
  assert.ok(screen(f).some(r => r.includes('NESTED_COLD_NEW')), 'descendant Text.setText invalidates ancestor cold cache');
  assert.ok(!screen(f).some(r => r.includes('NESTED_COLD_OLD')));
});

test('B1 fullscreen: offscreen Thinking completion settles successor content and stops motion timers without forging drawn', async t => {
  const f1 = await fixture(t, {tuiMode:'fullscreen', history:40});
  f1.mode.transcriptScrollView.scrollToStart();
  while (await f1.frame());
  const thinkBody = 'OFFSCREEN_THINK_TITLE.\n' + Array.from({length:12}, (_, i) => `offscreen step ${i} ${'z'.repeat(30)}`).join('\n');
  const thinkMsg = thought(thinkBody);
  await f1.emit({type:'agent_start'});
  await f1.emit({type:'message_start', message:thought('')});
  await f1.emit({type:'message_update', message:thinkMsg});
  await f1.frame();
  await ticks(f1, 40);
  f1.context.ui.notify('AFTER_OFFSCREEN_THINK_NOTICE', 'warning');
  await endTurn(f1, thinkMsg);
  await ticks(f1, 600);
  const thinkFlow = flows(f1).find(x => x.text === thinkBody);
  assert.ok(thinkFlow, 'offscreen Thinking owns a flow until drawn');
  assert.equal(thinkFlow.drawn, undefined, 'offscreen Thinking is never marked drawn while scrolled up');
  assert.ok(blockRows(f1).some(r => r.includes('AFTER_OFFSCREEN_THINK_NOTICE')),
    'successor notification enters the document buffer without deadlocking behind offscreen Thinking');
  assert.equal(cache(f1).ticking, false, 'motion clock stops once offscreen Thinking and successor settle');
  f1.mode.transcriptScrollView.scrollToEnd();
  await draw(f1);
  assert.ok(screen(f1).some(r => r.includes('OFFSCREEN_THINK_TITLE')), 'scrolling back reveals folded Thinking');
  assert.ok(screen(f1).some(r => r.includes('AFTER_OFFSCREEN_THINK_NOTICE')));
  assert.equal(thinkFlow.drawn, thinkBody, 'scrolling back records the genuine drawn receipt');
});

test('B2 fullscreen: a queued duck-typed tool nested inside a Container blocks advanceCold and renders subsequent failure', async t => {
  const f2 = await fixture(t, {tuiMode:'fullscreen', restored:[thought('Initial settled thought.')]});
  const wrapper = new f2.Container();
  const nestedTool = {
    toolCallId:'nested-queued-1',
    toolName:'bash',
    args:{command:'printf NESTED_QUEUED_CMD'},
    argsComplete:true,
    executionStarted:false,
    isPartial:false,
    result:undefined,
    setExpanded() {},
    markExecutionStarted() { this.executionStarted = true; },
    updateResult(r) { this.result = r; },
    render() { return this.result ? ['NESTED_RAW_ERROR'] : []; },
  };
  wrapper.addChild(nestedTool);
  f2.mode.chatContainer.addChild(wrapper);
  f2.mode.chatContainer.addChild(new f2.Text('AFTER_NESTED_QUEUED_CUT', 0, 0));
  await draw(f2); await draw(f2);
  assert.ok(!cache(f2).cold?.components.includes(wrapper), 'nested queued tool blocks cold advancement across its ancestor');
  nestedTool.markExecutionStarted();
  nestedTool.updateResult({isError:true, content:[{type:'text', text:'NESTED_QUEUED_FAILURE'}]});
  await draw(f2);
  assert.ok(screen(f2).some(r => r.includes('NESTED_QUEUED_FAILURE')),
    'nested queued tool execution and failure diagnostic render after boundary');
});

test('B3 fullscreen: reflowing a finished prose flow while scrolled offscreen does not forge drawn until scrolled back', async t => {
  const f3 = await fixture(t, {tuiMode:'fullscreen', history:40, width:80});
  const proseBody = Array.from({length:6}, (_, i) => `REFLOW_PROSE_${i} words that wrap differently when narrowed to forty columns.`).join('\n');
  const proseMsg = assistant([{type:'text', text:proseBody}]);
  await f3.emit({type:'agent_start'});
  await f3.emit({type:'message_start', message:assistant([])});
  await f3.emit({type:'message_update', message:proseMsg});
  await f3.frame();
  await endTurn(f3, proseMsg);
  await ticks(f3, 600);
  await draw(f3);
  const proseFlow = flows(f3).find(x => x.text.includes('REFLOW_PROSE_5'));
  assert.ok(proseFlow?.finished, 'prose flow finished at width 80 while visible');
  const width80Len = proseFlow.text.length;
  f3.mode.transcriptScrollView.scrollToStart();
  while (await f3.frame());
  assert.equal(f3.mode.transcriptScrollView.isFollowingEnd, false);
  await f3.resize({columns:40});
  while (await f3.frame());
  assert.notEqual(proseFlow.text.length, width80Len, 'width 40 reflow changed wrapped prose text');
  assert.equal(proseFlow.drawn, undefined, 'offscreen reflow must not forge drawn for unseen 40-col text');
  assert.equal(proseFlow.finished, undefined, 'offscreen reflow clears finished until redrawn on screen');
  f3.mode.transcriptScrollView.scrollToEnd();
  await draw(f3);
  assert.equal(proseFlow.drawn, proseFlow.text, 'scrolling back to bottom acknowledges the 40-col prose');
  assert.equal(proseFlow.finished, true);
});

test('M3 fullscreen: a theme switch recolors addressable native history behind a settled boundary', async t => {
  const f = await fixture(t, {tuiMode:'fullscreen', restored:[thought('Cold thought.')]});
  for (const text of ['THEME_USER', 'NEXT_BOUNDARY']) {
    const message = user(text);
    await f.emit({type:'message_start', message});
    await f.emit({type:'message_end', message});
  }
  await draw(f); await draw(f);
  const before = f.mode.renderer.getScreenLines().find(r => r.includes('THEME_USER'));
  assert.ok(before);
  const oldBg = theme.theme.getBgAnsi('userMessageBg');
  assert.ok(before.includes(oldBg), 'initial row uses the dark user-message background');
  assert.equal(f.context.ui.setTheme('light').success, true);
  await draw(f);
  const expectedBg = theme.theme.getBgAnsi('userMessageBg');
  assert.notEqual(expectedBg, oldBg, 'the host actually changed theme');
  const nativeUser = f.mode.chatContainer.children.find(c => c.text === 'THEME_USER');
  assert.ok(nativeUser, 'the real host retains the native user component');
  assert.ok(nativeUser.render(80).some(r => r.includes(expectedBg)), 'fresh native render uses light theme');
  const after = f.mode.renderer.getScreenLines().find(r => r.includes('THEME_USER'));
  assert.ok(after?.includes(expectedBg), 'the actual visible historical row must use the current theme');
  assert.notEqual(after, before, 'fullscreen history cannot retain frozen dark-theme bytes');
});

for (const tuiMode of ['regular', 'fullscreen']) {
  test(`M4 ${tuiMode}: settled prefixes retain canonical block IDs, never a synthetic /cold ID`, async t => {
    const f = await fixture(t, {tuiMode, restored:[thought('CANONICAL_WORK.')]});
    await draw(f);
    const original = blocks(f).filter(b => b.rows.some(r => f.stripTerminalSequences(r).includes('CANONICAL_WORK')));
    assert.ok(original.length > 0, 'capture the original semantic blocks before adding a cold cut');
    assert.ok(original.every(b => !/\/cold$/.test(b.id)), 'the initial IDs are canonical');
    const synthetic = new Set();
    f.onRender(() => { for (const b of blocks(f)) if (/\/cold$/.test(b.id)) synthetic.add(b.id); });
    // In regular mode the extra rows move the original block out of the physical
    // viewport; in fullscreen the same native boundaries exercise addressable history.
    f.mode.chatContainer.addChild(new f.Text(Array.from({length:40}, (_, i) => `NATIVE_BOUNDARY_${i}`).join('\n'), 0, 0));
    f.mode.chatContainer.addChild(new f.Text('FINAL_CANONICAL_BOUNDARY', 0, 0));
    await draw(f); await draw(f);
    uniqueBlocks(f);
    const finalIds = new Set(blocks(f).map(b => b.id));
    assert.deepEqual([...synthetic], [], 'cold retirement must never publish a synthetic /cold replacement');
    for (const b of original) assert.ok(finalIds.has(b.id), `retain original block ID ${b.id}`);
    assert.equal(blockRows(f).filter(r => r.includes('CANONICAL_WORK')).length, 1);
  });
}

// Remaining positive boundary-probe oracles: tiny regular viewport and an actual
// in-flight mode switch (not merely switching after a fully drained turn).
test('regular tiny viewport: long Thinking eventually drains without a pending coordinator', async t => {
  const f = await fixture(t, {tuiMode:'regular', height:8});
  const body = 'SMALL_HEIGHT_TITLE.\n' + Array.from({length:20}, (_, i) => `small body ${i} ${'x'.repeat(35)}`).join('\n');
  const message = thought(body);
  await f.emit({type:'agent_start'});
  await f.emit({type:'message_start', message:thought('')});
  await f.emit({type:'message_update', message});
  await f.frame();
  await ticks(f, 120);
  await endTurn(f, message);
  await ticks(f, 1000);
  assert.equal(flows(f).find(x => x.text === body)?.drawn, body);
  assert.equal(coordinator(f).hasPending, false);
});

test('live regular -> fullscreen -> regular preserves the cache and partially played flow', async t => {
  const f = await fixture(t);
  const body = 'SWITCH_LIVE_TITLE.\n' + Array.from({length:30}, (_, i) => `switch detail ${i} ${'q'.repeat(40)}`).join('\n');
  const message = thought(body);
  await f.emit({type:'agent_start'});
  await f.emit({type:'message_start', message:thought('')});
  await f.emit({type:'message_update', message});
  await ticks(f, 20);
  const before = cache(f), flow = flows(f)[0], shown = flow.shown.length;
  assert.ok(shown > 0 && shown < body.length, 'switch during partially granted playback');
  assert.equal(f.mode.switchTuiMode('fullscreen'), true);
  while (await f.frame());
  assert.equal(cache(f), before);
  assert.equal(flows(f)[0], flow);
  assert.ok(flow.shown.length >= shown);
  assert.equal(f.mode.switchTuiMode('regular'), true);
  while (await f.frame());
  assert.equal(cache(f), before);
  assert.equal(flows(f)[0], flow);
  await endTurn(f, message);
  await ticks(f, 900);
  assert.equal(flow.drawn, body);
  assert.equal(coordinator(f).hasPending, false);
});

function wire(loaded, api) {
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  for (const [name, handlers] of loaded.extensions[0].handlers)
    for (const handler of handlers) api.on(name, handler);
  for (const [name, command] of loaded.extensions[0].commands) api.registerCommand(name, command);
}
for (const tuiMode of ['regular', 'fullscreen']) {
  test(`${tuiMode}: three independent host module reloads do not stack wrappers or terminal listeners`, async t => {
    const plugin = fileURLToPath(new URL('../extensions/compact-ui2tree.ts', import.meta.url));
    const first = await loadExtensions([plugin], process.cwd());
    const f = await fixture(t, {tuiMode, installExtension:api => wire(first, api)});
    const wrapper = f.Container.prototype.render;
    const expectedRoots = state(f).roots.size; // fullscreen owns document plus region frames
    for (let i=0; i<3; i++) {
      const message = thought(`Reload plan ${i}.\ndetail`);
      await f.emit({type:'agent_start'});
      await f.emit({type:'message_start', message});
      await f.frame();
      await endTurn(f, message);
      await draw(f);
      await f.handlers.get('session_shutdown')({reason:'reload'}, f.context);
      const oldRender = state(f).render;
      f.mode.resetExtensionUI();
      const loaded = await loadExtensions([plugin], process.cwd());
      assert.notEqual(state(f).render, oldRender, 'a fresh module closure replaces the old renderer');
      f.handlers.clear(); f.commands.clear();
      wire(loaded, {on:(n,h) => f.handlers.set(n,h), registerCommand:(n,c) => f.commands.set(n,c)});
      f.startReason = 'reload';
      await f.mode.rebindCurrentSession();
      await draw(f);
      assert.equal(f.Container.prototype.render, wrapper, 'the prototype wrapper is never stacked');
      assert.equal(f.mode.extensionTerminalInputSubscriptions.size, 1, 'exactly one terminal listener survives replacement');
      assert.equal(state(f).roots.size, expectedRoots, 'reload does not accumulate root references');
    }
  });

  test(`Sophon folding@1875677f ${tuiMode}: model edits, raw UI history, branches and repeated compaction stay distinct`, async t => {
    const restored = [];
    for (let i=0; i<5; i++) restored.push(user(`FOLD_USER_${i}`),
      assistant([{type:'thinking', thinking:`OLD_WORK_${i}.`},
        {type:'toolCall', id:`fold-call-${i}`, name:'bash', arguments:{command:`printf OLD_WORK_${i}`}}], 'toolUse'),
      {role:'toolResult', toolCallId:`fold-call-${i}`, toolName:'bash',
        content:[{type:'text', text:`OLD_RESULT_${i}`}], isError:false, timestamp:2},
      assistant([{type:'text', text:`KEPT_ANSWER_${i}`} ]));
    const f = await fixture(t, {tuiMode, restored});
    await draw(f);
    const before = f.sessionManager.getLeafId();
    const handlers = new Map(), tools = new Map();
    folding({on:(n,h) => handlers.set(n,h), registerTool:tool => tools.set(tool.name,tool)});
    await tools.get('fold').execute('probe-fold', {from:'#2', budget:0}, undefined, undefined,
      {sessionManager:f.sessionManager});
    const drafts = handlers.get('agent_before_settle')({outcome:'completed', entries:[]},
      {sessionManager:f.sessionManager}).entries;
    let nodes = 0, edits = 0;
    for (const d of drafts) {
      if (d.type === 'custom_message') {
        const id = f.sessionManager.appendCustomMessageEntry(d.customType, d.content, d.display, d.details);
        await f.emit({type:'entry_appended', entry:f.sessionManager.getEntry(id)});
        nodes++;
      } else if (d.type === 'context_edit') {
        f.sessionManager.appendContextEdit(d.targetId, d.replacement); edits++;
      } else assert.fail(`unexpected folding draft: ${d.type}`);
    }
    assert.equal(nodes, 5);
    assert.equal(edits, 10);
    const folded = f.sessionManager.getLeafId();
    const projected = f.sessionManager.buildSessionProjection().messages;
    const reordered = handlers.get('context')({messages:projected}, {sessionManager:f.sessionManager}).messages;
    assert.ok(!JSON.stringify(projected).includes('OLD_WORK_'), 'model projection removes folded work');
    assert.ok(JSON.stringify(projected).includes('KEPT_ANSWER_4'), 'model projection keeps the final answer');
    const foldAt = reordered.findIndex(m => m.customType === 'fold');
    const answerAt = reordered.findIndex(m => JSON.stringify(m).includes('KEPT_ANSWER_0'));
    assert.ok(foldAt >= 0 && answerAt > foldAt, 'context hook orders a fold before its retained answer');
    for (const leaf of [folded, before, folded]) {
      f.sessionManager.branch(leaf);
      await f.handlers.get('session_tree')({}, f.context);
      f.mode.rebuildChatFromMessages();
      await draw(f);
      uniqueBlocks(f);
      const lines = blockRows(f);
      assert.equal(lines.filter(r => r.includes('KEPT_ANSWER_4')).length, 1);
      // Pi's UI uses raw buildContextEntries, NOT buildSessionProjection. The old
      // work remains once in the terminal; context_edit does not erase the transcript.
      assert.equal(lines.filter(r => r.includes('● OLD_WORK_0')).length, 1,
        'raw UI history is retained once, never duplicated or wrongly erased');
      assert.equal(JSON.stringify(f.sessionManager.buildSessionProjection().messages).includes('OLD_WORK_0'),
        leaf === before, 'tree navigation restores the correct model projection');
    }
    const keep = f.sessionManager.buildContextEntries().find(e => e.type === 'message' &&
      JSON.stringify(e).includes('FOLD_USER_4')).id;
    for (let i=0; i<2; i++) {
      const id = f.sessionManager.appendCompaction(`COMPACT_SUMMARY_${i}`, keep, 10000);
      const entry = f.sessionManager.getEntry(id);
      await f.emit({type:'session_compact', compactionEntry:entry, fromExtension:false, reason:'manual', willRetry:false});
      await f.emit({type:'compaction_end', reason:'manual', aborted:false, willRetry:false,
        result:{summary:entry.summary, firstKeptEntryId:keep, tokensBefore:10000, estimatedTokensAfter:500}});
      await draw(f);
      uniqueBlocks(f);
      assert.equal(blockRows(f).filter(r => r.includes('KEPT_ANSWER_4')).length, 1);
    }
  });
}
