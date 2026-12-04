import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PaintGate, settleId} from '../extensions/queue.ts';
import {attachMotionScheduler, stopMotion} from '../extensions/motion.ts';

const source = (id, text, extra = {}) => ({id, text, limit: text, live: true, ended: false, ...extra});
function harness(t) {
  let now = 0, next = 0;
  const timers = new Map();
  attachMotionScheduler(() => {}, {
    now: () => now,
    setInterval(fn) { timers.set(++next, fn); return next; },
    clearInterval(id) { timers.delete(id); },
  });
  const gate = new PaintGate();
  t.after(() => { gate.dispose(); stopMotion(); });
  return {gate, timers, now: () => now, step(ms = 25) { now += ms; gate.advance({now, elapsedMs: ms}); }};
}

test('offscreen buffering advances prefixes and the next source without inventing a physical draw', t => {
  const {gate, timers, step, now} = harness(t);
  const text = 'x'.repeat(200);
  gate.prepare([source('a', text, {ended: true}), source('b', 'NEXT', {ended: true})], true);
  let previous = '';
  for (let i = 0; i < 300 && !gate.flowComplete('a', text); i++) {
    step();
    const shown = gate.flowText('a');
    assert.ok(shown.length > previous.length, 'each buffered prefix releases the next grant');
    assert.equal(timers.size, 0, 'a granted prefix waits for an explicit receipt');
    assert.equal(gate.flowText('b'), '', 'the successor cannot run before the final buffered prefix');
    assert.equal(gate.flowDrawn('a', shown), false);
    assert.equal(gate.buffer('a', shown), true);
    assert.equal(gate.flows.get('a').drawn, undefined);
    assert.equal(gate.flows.get('a').finished, undefined, 'ended is not physically finished by buffering');
    previous = shown;
  }
  assert.equal(gate.flowText('a'), text);
  assert.equal(gate.flowComplete('a', text), true);
  assert.equal(gate.flowDrawn('a', text), false);
  assert.equal(gate.flowDoneAt('a'), now());
  assert.equal(timers.size, 1, 'the next source is armed after offscreen completion');
  step(1000);
  assert.equal(gate.flowText('b'), 'NEXT');
  assert.equal(gate.buffer('b', 'NEXT'), true);
  assert.equal(gate.flowComplete('b', 'NEXT'), true);
  assert.equal(gate.flowDrawn('b', 'NEXT'), false);
  assert.equal(timers.size, 0);

  step(150); // Returning to the viewport supplies the first actual draw receipts.
  assert.equal(gate.acknowledge('a', text), true);
  assert.equal(gate.flowDrawn('a', text), true);
  assert.equal(gate.flows.get('a').drawn, text);
  assert.equal(gate.flows.get('a').finished, true);
  assert.equal(gate.flowDoneAt('a'), now(), 'the real acknowledge records the later draw time');
  assert.equal(gate.flowDrawn('b', 'NEXT'), false, 'acknowledging one source cannot draw another');
  assert.equal(gate.acknowledge('b', 'NEXT'), true);
  assert.equal(gate.flowDrawn('b', 'NEXT'), true);
  assert.equal(gate.acknowledge('a', text), false);
  assert.equal(timers.size, 0);
});

test('buffer rejects unknown, mismatched, duplicate and obsolete prefix receipts', t => {
  const {gate, step} = harness(t);
  gate.prepare([source('a', 'x'.repeat(200))], true);
  step();
  const first = gate.flowText('a');
  const revision = gate.revision;
  assert.equal(gate.buffer('missing', first), false);
  assert.equal(gate.buffer('a', first + 'not granted'), false);
  assert.equal(gate.revision, revision);
  assert.equal(gate.buffer('a', first), true);
  const bufferedRevision = gate.revision;
  assert.equal(gate.buffer('a', first), false);
  assert.equal(gate.revision, bufferedRevision);
  step();
  const next = gate.flowText('a');
  assert.ok(next.length > first.length);
  assert.equal(gate.buffer('a', first), false);
  assert.equal(gate.acknowledge('a', first), false, 'an old buffered prefix is not a current draw receipt');
  assert.equal(gate.flowDrawn('a', next), false);
  assert.equal(gate.acknowledge('a', next), true);
  assert.equal(gate.flows.get('a').drawn, next);
  assert.equal(gate.buffer('a', next), false, 'an already drawn prefix needs no offscreen release');
});

test('buffering later prefixes preserves the last genuinely acknowledged prefix', t => {
  const {gate, step} = harness(t);
  const text = 'x'.repeat(200);
  gate.prepare([source('a', text)], true);
  step();
  const drawn = gate.flowText('a');
  gate.acknowledge('a', drawn);
  step(1000);
  assert.equal(gate.flowText('a'), text);
  assert.equal(gate.buffer('a', text), true);
  assert.equal(gate.flowComplete('a', text), true);
  assert.equal(gate.flowDrawn('a', text), false);
  assert.equal(gate.flowDrawn('a', drawn), true);
  assert.equal(gate.flows.get('a').drawn, drawn);
  assert.equal(gate.acknowledge('a', text), true);
  assert.equal(gate.flows.get('a').drawn, text);
});

test('appended text needs a new buffered receipt and remains undrawn until viewport acknowledge', t => {
  const {gate, step} = harness(t);
  gate.prepare([source('a', 'abc')], true);
  step(1000);
  gate.buffer('a', 'abc');
  gate.prepare([source('a', 'abcdef', {ended: true})], true);
  assert.equal(gate.flowText('a'), 'abc');
  assert.equal(gate.flowComplete('a', 'abcdef'), false);
  assert.equal(gate.flowDrawn('a', 'abc'), false);
  assert.equal(gate.flows.get('a').drawn, undefined);
  step(1000);
  assert.equal(gate.flowText('a'), 'abcdef');
  assert.equal(gate.flowComplete('a', 'abcdef'), false, 'granting text is not buffering it');
  assert.equal(gate.buffer('a', 'abc'), false);
  assert.equal(gate.buffer('a', 'abcdef'), true);
  assert.equal(gate.flowComplete('a', 'abcdef'), true);
  assert.equal(gate.flowDrawn('a', 'abcdef'), false);
  assert.equal(gate.acknowledge('a', 'abcdef'), true);
  assert.equal(gate.flowDrawn('a', 'abcdef'), true);
});

test('finished flows whose text changes on reflow clear drawn and finished until re-acknowledged', t => {
  const {gate, step} = harness(t);
  gate.prepare([source('a', 'short line', {ended: true})], true);
  step(1000);
  assert.equal(gate.acknowledge('a', 'short line'), true);
  assert.equal(gate.flows.get('a').finished, true);
  gate.prepare([source('a', 'short\nline', {ended: true})], true);
  assert.equal(gate.flowText('a'), 'short\nline');
  assert.equal(gate.flowComplete('a', 'short\nline'), true, 'reflowed finished text stays buffered without re-pacing');
  assert.equal(gate.flowDrawn('a', 'short\nline'), false, 'unseen reflowed text is not marked drawn');
  assert.equal(gate.flows.get('a').drawn, undefined);
  assert.equal(gate.flows.get('a').finished, undefined);
  assert.equal(gate.acknowledge('a', 'short\nline'), true);
  assert.equal(gate.flowDrawn('a', 'short\nline'), true);
  assert.equal(gate.flows.get('a').finished, true);
});

test('rewritten text retains only its common prefix and rejects obsolete buffered text', t => {
  const {gate, step} = harness(t);
  gate.prepare([source('a', 'abcdef')], true);
  step(1000);
  gate.buffer('a', 'abcdef');
  gate.prepare([source('a', 'abcXYZ')], true);
  assert.equal(gate.flowText('a'), 'abc');
  assert.equal(gate.flows.get('a').buffered, undefined, 'obsolete buffered value is cleared on non-prefix rewrite');
  assert.equal(gate.flows.get('a').credit, 0);
  assert.equal(gate.flowComplete('a', 'abcXYZ'), false);
  assert.equal(gate.flowDrawn('a', 'abcXYZ'), false);
  assert.equal(gate.buffer('a', 'abcdef'), false);
  assert.equal(gate.acknowledge('a', 'abcdef'), false);
  assert.equal(gate.buffer('a', 'abc'), true);
  step(1000);
  assert.equal(gate.flowText('a'), 'abcXYZ');
  assert.equal(gate.flowComplete('a', 'abcXYZ'), false);
  assert.equal(gate.buffer('a', 'abcXYZ'), true);
  assert.equal(gate.flowComplete('a', 'abcXYZ'), true);
  assert.equal(gate.flows.get('a').drawn, undefined);
  assert.equal(gate.acknowledge('a', 'abcXYZ'), true);
  assert.equal(gate.flowDrawn('a', 'abcXYZ'), true);
});

test('buffered combining and ZWJ prefixes cannot count as draws of changed graphemes', t => {
  const {gate, step} = harness(t);
  for (const [id, before, after] of [['latin', 'e', 'é!'], ['emoji', '👨', '👨‍👩‍👧‍👦!']]) {
    gate.prepare([source(id, before)], true);
    step(1000);
    gate.buffer(id, before);
    gate.prepare([source(id, after)], true);
    assert.equal(gate.flowText(id), '');
    assert.equal(gate.buffer(id, before), false);
    assert.equal(gate.acknowledge(id, before), false);
    assert.equal(gate.flowComplete(id, after), false);
    step(1000);
    assert.equal(gate.flowText(id), after);
    assert.equal(gate.buffer(id, after), true);
    assert.equal(gate.flowComplete(id, after), true);
    assert.equal(gate.flowDrawn(id, after), false);
    assert.equal(gate.flows.get(id).drawn, undefined);
    assert.equal(gate.acknowledge(id, after), true);
  }
});

test('buffered settle phases release progress separately from real settle draw timestamps', t => {
  const {gate, step} = harness(t);
  step(150);
  for (const phase of [undefined, 'out']) {
    const id = settleId('card:a:bash', phase);
    assert.equal(gate.buffer(id, 'settled'), true);
    assert.equal(gate.bufferedSettles.get(id), 150);
    assert.equal(gate.settled.has(id), false, 'offscreen release never enters the physical receipt map');
    assert.equal(gate.isSettled('card:a:bash', phase), true);
    assert.equal(gate.settledAt('card:a:bash', phase), 150);
    assert.equal(gate.buffer(id, 'settled'), false);
  }
  assert.equal(gate.settled.size, 0);
  assert.equal(gate.admission('card:a:bash'), undefined);
  step(150);
  for (const phase of [undefined, 'out']) {
    const id = settleId('card:a:bash', phase);
    assert.equal(gate.acknowledge(id, 'settled'), true, 'buffering cannot swallow the later real draw');
    assert.equal(gate.settled.get(id), 300);
    assert.equal(gate.settledAt('card:a:bash', phase), 300, 'real draw time supersedes offscreen release time');
    assert.equal(gate.acknowledge(id, 'settled'), false);
    assert.equal(gate.buffer(id, 'settled'), false);
  }
  assert.equal(gate.settled.size, 2);
});

test('retiring a source clears its flow and both settle maps without touching survivors', t => {
  const {gate, step} = harness(t);
  gate.prepare([source('a', 'AAAA'), source('b', 'BBBB')], true);
  step(1000);
  gate.buffer('a', 'AAAA');
  step(1000);
  gate.buffer('b', 'BBBB');
  for (const id of ['a', 'b']) {
    gate.buffer(settleId(id), 'settled');
    gate.buffer(settleId(id, 'out'), 'settled');
    gate.acknowledge(settleId(id, 'out'), 'settled');
  }
  gate.retireRemoved(['a']);
  assert.equal(gate.flows.has('a'), false);
  assert.equal(gate.flowText('a'), '');
  assert.equal(gate.buffer('a', 'AAAA'), false);
  assert.equal(gate.acknowledge('a', 'AAAA'), false);
  for (const phase of [undefined, 'out']) {
    assert.equal(gate.bufferedSettles.has(settleId('a', phase)), false);
    assert.equal(gate.settled.has(settleId('a', phase)), false);
    assert.equal(gate.isSettled('a', phase), false);
    assert.equal(gate.settledAt('a', phase), undefined);
    assert.equal(gate.isSettled('b', phase), true);
  }
  assert.equal(gate.flowComplete('b', 'BBBB'), true);
  assert.equal(gate.flowDrawn('b', 'BBBB'), false);
  assert.equal(gate.acknowledge('b', 'BBBB'), true);
  gate.retireRemoved(['b']);
  assert.equal(gate.flows.size, 0);
  assert.equal(gate.bufferedSettles.size, 0);
  assert.equal(gate.settled.size, 0);
  assert.equal(gate.hasOwnedState, false);
});

test('buffer-only settle receipts are owned state until retired', t => {
  const {gate} = harness(t);
  gate.buffer(settleId('a'), 'settled');
  assert.equal(gate.flows.size, 0);
  assert.equal(gate.settled.size, 0);
  assert.equal(gate.bufferedSettles.size, 1);
  assert.equal(gate.hasOwnedState, true, 'buffered-only owners must remain visible to lifecycle cleanup');
  gate.retireRemoved(['a']);
  assert.equal(gate.bufferedSettles.size, 0);
  assert.equal(gate.hasOwnedState, false);
});

test('retaining sources also cleans up buffered-only settle phases', t => {
  const {gate} = harness(t);
  for (const id of ['a', 'b']) for (const phase of [undefined, 'out']) gate.buffer(settleId(id, phase), 'settled');
  gate.retainSources(['b']);
  assert.deepEqual([...gate.bufferedSettles.keys()], [settleId('b'), settleId('b', 'out')]);
  assert.equal(gate.isSettled('a'), false);
  assert.equal(gate.isSettled('b'), true);
  gate.retainSources([]);
  assert.equal(gate.bufferedSettles.size, 0);
});

test('reset clears buffered flows, both settle maps and timers before the same IDs are reused', t => {
  const {gate, timers, step} = harness(t);
  gate.prepare([source('a', 'AAAA'), source('b', 'BBBB')], true);
  step(1000);
  gate.buffer('a', 'AAAA');
  gate.buffer(settleId('a'), 'settled');
  gate.acknowledge(settleId('a', 'out'), 'settled');
  assert.equal(timers.size, 1);
  gate.reset();
  assert.equal(gate.flows.size, 0);
  assert.equal(gate.bufferedSettles.size, 0);
  assert.equal(gate.settled.size, 0);
  assert.equal(gate.hasOwnedState, false);
  assert.equal(gate.isSettled('a'), false);
  assert.equal(gate.isSettled('a', 'out'), false);
  assert.equal(gate.settledAt('a'), undefined);
  assert.equal(timers.size, 0);
  assert.equal(gate.buffer('a', 'AAAA'), false);
  gate.prepare([source('a', 'AAAA')], true);
  assert.equal(gate.flowText('a'), '');
  assert.equal(gate.flowComplete('a', 'AAAA'), false);
  assert.equal(gate.flowDrawn('a', 'AAAA'), false);
  assert.equal(gate.flowDoneAt('a'), undefined);
  step(1000);
  assert.equal(gate.flowComplete('a', 'AAAA'), false, 'old buffer records cannot complete a reused source');
  assert.equal(gate.acknowledge('a', 'AAAA'), true);
  assert.equal(gate.flowDrawn('a', 'AAAA'), true);
});
