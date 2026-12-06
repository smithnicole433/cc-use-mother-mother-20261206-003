import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openBoard } from '../desk/board.js';
import { checkpoint } from '../desk/checkpoint.js';
import { setup, OPERATOR, TIME } from './fixture.js';

test('audit pages resume from the last returned event and a separately saved head detects later changes', t => {
  const s = setup(t);
  const initial = s.execute('verify', { head: null });
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  assert.throws(() => s.execute('verify', { head: initial.head }), { code: 'audit-head' });
  const one = s.execute('audit', { after: 0, limit: 2 });
  const two = s.execute('audit', { after: one.next, limit: 2 });
  const three = s.execute('audit', { after: two.next, limit: 128 });
  assert.deepEqual(one.items.map(row => row.number), [1, 2]);
  assert.deepEqual(two.items.map(row => row.number), [3, 4]);
  assert.deepEqual(three.items.map(row => row.number), [5, 6, 7]);
  assert(one.hasMore && two.hasMore);
  assert.equal(three.hasMore, false);
  const head = three.items.at(-1).digest;
  assert.equal(s.execute('verify', { head }).head, head);
  assert.deepEqual(s.execute('audit', { after: three.next, limit: 3 }), { items: [], next: 7, hasMore: false });
});

test('recovery rejects a snapshot when its report index disagrees with signed content', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  const head = s.execute('verify', { head: null }).head;
  const db = new DatabaseSync(s.path);
  try {
    db.exec("UPDATE probes SET observed=observed+1 WHERE station='walk' AND link='walk-park'");
  } finally {
    db.close();
  }
  assert.throws(() => s.execute('verify', { head }), { code: 'report-index' });
  const destination = join(dirname(s.path), 'refused.sqlite');
  assert.throws(() => checkpoint(s.path, destination, head), { code: 'report-index' });
  assert.equal(existsSync(destination), false);
});

test('audit reconciliation notices a changed call index even when the hash chain is intact', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  s.start();
  const head = s.execute('verify', { head: null }).head;
  const db = new DatabaseSync(s.path);
  try {
    db.exec("UPDATE calls SET actor='other' WHERE id='check'");
  } finally {
    db.close();
  }
  assert.equal(s.execute('audit', { after: 7, limit: 2 }).items[0].digest, head);
  assert.throws(() => s.execute('verify', { head }), { code: 'audit-state' });
});

test('checkpoint keeps open occupancy in the copy and can be retried after source advances', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  s.activate(plan);
  s.start();
  const proof = s.execute('verify', { head: null });
  const destination = join(dirname(s.path), 'restore.sqlite');
  const saved = checkpoint(s.path, destination, proof.head);
  assert.equal(saved.active, plan.digest);
  assert.equal(saved.events, proof.events);
  assert.equal(saved.duplicate, false);
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  s.execute('cancel', { id: 'check', generation: 1, operator: OPERATOR, reason: 'done', at: TIME + 33 });
  const current = s.execute('verify', { head: null });
  assert.notEqual(current.head, proof.head);
  assert.deepEqual(checkpoint(s.path, destination, proof.head), { ...saved, duplicate: true });
  assert.throws(() => checkpoint(s.path, destination, current.head), { code: 'checkpoint-conflict' });
  const restored = openBoard(destination);
  try {
    assert.equal(restored.execute({ operation: 'verify', head: proof.head }).calls, 1);
    const state = restored.execute({ operation: 'status', at: TIME + 33 });
    assert.equal(state.open[0].id, 'check');
    assert.equal(state.health.find(edge => edge.link === 'walk-porch').occupied, 2);
  } finally {
    restored.close();
  }
  assert.deepEqual(s.execute('status', { at: TIME + 33 }).open, []);
});

test('activation preview explains blocked capacity and does not change the board', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  const first = s.execute('preview', { digest: plan.digest, at: TIME + 27 });
  assert.equal(first.eligible, true);
  assert.deepEqual(first.changes[0].primary, { from: [], to: ['walk-porch', 'porch-desk'] });
  s.fault();
  const next = s.execute('preview', { digest: plan.digest, at: TIME + 31 });
  assert.equal(next.currentWatermark, first.currentWatermark + 1);
  assert.equal(next.candidateWatermark, first.candidateWatermark);
  assert.deepEqual(next.blocks, ['plan-live-capacity']);
  assert.deepEqual(next.reserve.shortage.map(item => item.link), ['porch-desk']);
  assert.equal(s.execute('status', { at: TIME + 31 }).active, null);
  assert.equal(s.execute('verify', { head: null }).releases, 0);
});

test('checkpoint cannot supply a claimed stale head at a new path', t => {
  const s = setup(t);
  const prior = s.execute('verify', { head: null });
  s.feed();
  const destination = join(dirname(s.path), 'not-written.sqlite');
  assert.throws(() => checkpoint(s.path, destination, prior.head), { code: 'audit-head' });
  assert.equal(existsSync(destination), false);
});
