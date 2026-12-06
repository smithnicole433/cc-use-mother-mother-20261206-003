import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoard } from '../desk/board.js';
import { setup, OPERATOR, TIME } from './fixture.js';

test('a call reserves its actual path and prevents releasing a replacement plan until it ends', t => {
  const s = setup(t);
  assert.throws(() => s.start(), { code: 'no-active-plan' });
  s.feed();
  const first = s.propose();
  s.activate(first);
  const move = s.start();
  assert.equal(move.generation, 1);
  const repeated = s.start('check', TIME + 28);
  assert.deepEqual(repeated, { ...move, duplicate: true });
  assert.throws(() => s.start('another', TIME + 28), { code: 'lane-busy' });
  const second = s.propose(TIME + 29);
  assert.throws(() => s.activate(second, first.digest, TIME + 29), { code: 'calls-open' });
  const occupied = s.execute('status', { at: TIME + 29 }).health.filter(item => item.occupied);
  assert.deepEqual(occupied.map(item => [item.link, item.occupied]), [['porch-desk', 2], ['walk-porch', 2]]);
  const close = s.execute('cancel', {
    id: 'check', generation: 1, at: TIME + 30, operator: OPERATOR, reason: 'round-finished',
  });
  assert.equal(close.status, 'cancelled');
  assert.equal(s.activate(second, first.digest, TIME + 31).number, 2);
  assert.equal(s.execute('call', { id: 'check' }).plan, first.digest);
  assert(s.execute('status', { at: TIME + 31 }).health.every(item => item.occupied === 0));
});

test('failover generation survives reopening and only a bound current receipt releases capacity', t => {
  const s = setup(t);
  s.feed();
  const approved = s.propose();
  s.activate(approved);
  const first = s.start();
  const switchAt = TIME + 31;
  assert.throws(() => s.execute('switch', {
    id: 'check', generation: 1, operator: OPERATOR, at: switchAt,
  }), { code: 'primary-still-usable' });
  s.fault();
  const next = s.execute('switch', {
    id: 'check', generation: 1, operator: OPERATOR, at: switchAt,
  });
  s.reopen();
  const repeat = s.execute('switch', {
    id: 'check', generation: 1, operator: OPERATOR, at: switchAt,
  });
  assert.deepEqual(repeat, { ...next, duplicate: true });
  const differentOperator = { id: 'check', generation: 1, operator: 'other', at: switchAt };
  assert.throws(() => s.execute('switch', differentOperator), { code: 'call-changed' });
  const primary = s.receipt(approved, first, TIME + 28);
  assert.throws(() => s.execute('receive', { packet: primary, at: TIME + 32 }), { code: 'receipt-context' });
  const view = s.execute('call', { id: 'check' });
  assert.equal(view.status, 'open');
  assert.deepEqual(view.moves.map(move => move.mode), ['primary', 'backup']);
  assert.equal(view.moves[1].state.primary.missing[0].state, 'offline');
  const live = s.execute('status', { at: TIME + 32 });
  assert.deepEqual(live.health.filter(item => item.occupied).map(item => item.link), ['park-desk', 'walk-park']);
  const packet = s.receipt(approved, next, TIME + 32);
  const done = s.execute('receive', { packet, at: TIME + 33 });
  assert.equal(done.status, 'received');
  s.reopen();
  assert.deepEqual(s.execute('receive', { packet, at: TIME + 100_000 }), { ...done, duplicate: true });
  assert(s.execute('status', { at: TIME + 100_000 }).health.every(item => item.occupied === 0));
  assert.equal(s.execute('verify', { head: null }).calls, 1);
});

test('wrong receiving station, path digest, and observation period are independently refused', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  const call = s.start();
  const at = TIME + 31;
  const badPackets = [
    [s.receipt(plan, call, at, { destination: 'walk' }), 'receipt-context'],
    [s.receipt(plan, call, at, { path: 'a'.repeat(64) }), 'receipt-context'],
    [s.receipt(plan, call, at, { plan: 'b'.repeat(64) }), 'receipt-context'],
    [s.receipt(plan, call, TIME + 26), 'receipt-time'],
    [s.receipt(plan, call, at + 1), 'receipt-time'],
  ];
  for (const [packet, code] of badPackets) {
    assert.throws(() => s.execute('receive', { packet, at }), { code });
    assert.equal(s.execute('call', { id: call.id }).status, 'open');
  }
  const packet = s.receipt(plan, call, at);
  assert.equal(s.execute('receive', { packet, at }).status, 'received');
  const changed = s.receipt(plan, call, at + 1);
  assert.throws(() => s.execute('receive', { packet: changed, at: at + 2 }), { code: 'receipt-conflict' });
});

test('failed backup preserves the open primary and late approval cannot move the call', t => {
  const s = setup(t);
  s.feed();
  const prepared = s.propose();
  s.activate(prepared);
  s.start();
  s.fault();
  s.fault('park-desk', TIME + 31, 'park');
  assert.throws(() => s.execute('switch', {
    id: 'check', generation: 1, operator: OPERATOR, at: TIME + 31,
  }), { code: 'backup-unavailable' });
  const explanation = s.execute('explain', { id: 'check', at: TIME + 32 });
  assert.equal(explanation.call.generation, 1);
  assert.equal(explanation.call.moves.length, 1);
  assert.deepEqual(explanation.options.backup.missing, [{ link: 'park-desk', state: 'offline' }]);
  const status = s.execute('status', { at: TIME + 32 });
  assert.equal(status.health.find(item => item.link === 'porch-desk').occupied, 2);
  assert.equal(s.execute('verify', { head: null }).calls, 1);
});

test('two simultaneous claims observe a single limit when live capacity shrinks', t => {
  const s = setup(t, raw => {
    raw.lanes.push({ ...raw.lanes[0], id: 'return', from: 'desk', to: 'walk' });
  });
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  s.start('first');
  const at = TIME + 29;
  for (const station of ['walk', 'porch']) {
    const packet = s.report(station, 'reduced', at, [{ link: 'walk-porch', sequence: 2, available: 3 }]);
    s.execute('report', { packet, at });
  }
  const other = openBoard(s.path);
  t.after(other.close);
  const request = { operation: 'start', id: 'other', lane: 'return', at, operator: OPERATOR };
  assert.throws(() => other.execute(request), { code: 'primary-unavailable' });
  const cancelled = s.execute('cancel', { id: 'first', at, generation: 1, operator: OPERATOR, reason: 'relieved' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(other.execute(request).generation, 1);
  const status = s.execute('status', { at });
  assert.deepEqual(status.open.map(row => row.id), ['other']);
  assert.equal(status.health.find(item => item.link === 'walk-porch').occupied, 2);
  assert.equal(s.execute('verify', { head: null }).calls, 2);
});

test('cancellation retry requires the same reason and cannot shadow a receipt', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  const call = s.start();
  const decision = { id: call.id, generation: 1, operator: OPERATOR, reason: 'manual', at: TIME + 30 };
  const recorded = s.execute('cancel', decision);
  assert.deepEqual(s.execute('cancel', { ...decision, at: TIME + 31 }), { ...recorded, duplicate: true });
  assert.throws(() => s.execute('cancel', { ...decision, reason: 'other', at: TIME + 32 }), { code: 'cancel-conflict' });
  assert.throws(() => s.execute('cancel', { ...decision, generation: 2, at: TIME + 32 }), { code: 'call-changed' });
  const packet = s.receipt(plan, call, TIME + 29);
  assert.throws(() => s.execute('receive', { packet, at: TIME + 32 }), { code: 'call-ended' });
  assert.deepEqual(s.execute('call', { id: call.id }).ending, {
    kind: 'cancelled', generation: 1, operator: OPERATOR, reason: 'manual',
  });
  assert.equal(s.start('next', TIME + 33).generation, 1);
});
