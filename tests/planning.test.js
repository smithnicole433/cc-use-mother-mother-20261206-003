import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { buildPlan } from '../radio/plan.js';
import { setup, OPERATOR, TIME } from './fixture.js';

test('deterministic planning reserves both paths and checks the approved relay zone', t => {
  const s = setup(t);
  s.feed();
  const plan = s.propose();
  const [lane] = plan.report.lanes;
  assert.deepEqual(lane.primary.nodes, ['walk', 'porch', 'desk']);
  assert.deepEqual(lane.backup.nodes, ['walk', 'park', 'desk']);
  assert.deepEqual(lane.primary.domains, ['relay-west']);
  assert.deepEqual(lane.backup.domains, ['relay-east']);
  assert.equal(lane.disjointPairs, 1);
  assert.deepEqual(plan.report.reserves.map(item => item.held), [2, 2, 2, 2]);
  assert.deepEqual(s.execute('replay', { digest: plan.digest }), plan);
  const otherOrder = buildPlan(s.net, plan.report.period, plan.report.links.toReversed());
  assert.deepEqual(otherOrder.report, plan.report);
  assert.equal(otherOrder.report.lanes[0].primary.links[0], 'walk-porch');
  assert.equal(otherOrder.report.lanes[0].backup.links[0], 'walk-park');
});

test('distinct links do not establish independent relay power', t => {
  const s = setup(t, raw => {
    raw.links[2].failure = 'relay-west';
  });
  s.feed();
  const plan = s.propose();
  assert.equal(plan.report.usable, false);
  assert.equal(plan.report.lanes[0].paths, 2);
  assert.equal(plan.report.lanes[0].disjointPairs, 0);
  assert.equal(plan.report.lanes[0].status, 'no-independent-backup');
  assert.equal(plan.report.lanes[0].primary, null);
  assert.throws(() => s.activate(plan), { code: 'plan-unusable' });
  assert.equal(s.execute('status', { at: TIME + 26 }).active, null);
});

test('a relay zone restriction can disqualify a faster path without removing its measurements', t => {
  const s = setup(t, raw => {
    raw.lanes[0].viaZones = ['east'];
  });
  s.feed();
  const plan = s.propose();
  assert.equal(plan.report.links.filter(item => item.state === 'usable').length, 4);
  assert.equal(plan.report.lanes[0].paths, 1);
  assert.equal(plan.report.lanes[0].status, 'no-independent-backup');
  assert(plan.report.reserves.every(item => item.held === 0));
});

test('each route can be feasible in isolation while total primary and backup reserves do not fit', t => {
  const s = setup(t, raw => {
    raw.lanes[0].units = 4;
    raw.lanes.push({ ...raw.lanes[0], id: 'reverse', from: 'desk', to: 'walk' });
  });
  s.feed();
  const plan = s.propose();
  assert.deepEqual(plan.report.lanes.map(line => line.disjointPairs), [1, 1]);
  assert.deepEqual(plan.report.lanes.map(line => line.status), ['unallocated', 'unallocated']);
  assert(plan.report.reserves.every(item => item.held === 0));
  assert.throws(() => s.activate(plan), { code: 'plan-unusable' });
});

test('planner backtracks out of the fastest pair so every lane has a full reserve', t => {
  const relay = generateKeyPairSync('ed25519');
  const s = setup(t, raw => {
    raw.stations.push({
      id: 'gate', zone: 'west', key: relay.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    });
    raw.links[0].failure = 'domain-a';
    raw.links[1].failure = 'domain-c';
    raw.links[2].failure = 'domain-b';
    raw.links[3].failure = 'domain-c';
    raw.links.push(
      { id: 'walk-desk', ends: ['walk', 'desk'], capacity: 2, failure: 'domain-a' },
      { id: 'walk-gate', ends: ['walk', 'gate'], capacity: 2, failure: 'domain-b' },
      { id: 'gate-desk', ends: ['gate', 'desk'], capacity: 2, failure: 'domain-b' },
    );
    raw.links.forEach(link => { link.capacity = 2; });
    raw.lanes.push({ ...raw.lanes[0], id: 'second' });
  });
  s.keys.set('gate', relay);
  s.feed(reading => ({
    ...reading,
    delay: reading.link === 'walk-desk' ? 2 : reading.link.includes('gate') ? 3 : 12,
  }));
  const plan = s.propose();
  assert.equal(plan.report.usable, true);
  const [first, second] = plan.report.lanes;
  assert.deepEqual(first.primary.links, ['walk-desk']);
  assert.deepEqual(first.backup.links, ['walk-park', 'park-desk']);
  assert.deepEqual(second.primary.links, ['walk-gate', 'gate-desk']);
  assert.deepEqual(second.backup.links, ['walk-porch', 'porch-desk']);
  assert(plan.report.reserves.every(link => link.held === 2));
});

test('late authenticated evidence revokes an approval while the original remains reproducible', t => {
  const s = setup(t);
  s.feed();
  const approved = s.propose();
  const packet = s.report('porch', 'late-fault', TIME + 24, [
    { link: 'porch-desk', sequence: 2, available: 0, delay: 0 },
  ]);
  s.execute('report', { packet, at: TIME + 26 });
  assert.throws(() => s.activate(approved), { code: 'plan-evidence-changed' });
  assert.deepEqual(s.execute('replay', { digest: approved.digest }), approved);
  const updated = s.propose(TIME + 27, TIME, TIME + 25);
  assert.notEqual(updated.digest, approved.digest);
  assert.equal(updated.report.usable, false);
  assert.equal(s.execute('status', { at: TIME + 27 }).active, null);
});

test('activation distinguishes later live degradation from changes inside the approved period', t => {
  const s = setup(t);
  s.feed();
  const approved = s.propose();
  s.fault();
  assert.throws(() => s.activate(approved, null, TIME + 31), { code: 'plan-live-capacity' });
  assert.throws(() => s.activate(approved, null, TIME + 61_000), { code: 'plan-stale' });
  assert.equal(s.execute('verify', { head: null }).releases, 0);
});

test('releases use compare-and-set and cannot be reissued after replacement', t => {
  const s = setup(t);
  s.feed();
  const first = s.propose();
  const released = s.activate(first);
  assert.deepEqual(s.activate(first, null, TIME + 28), { ...released, duplicate: true });
  assert.throws(() => s.execute('activate', {
    plan: first.digest, previous: null, at: TIME + 28, operator: 'different',
  }), { code: 'release-conflict' });
  const second = s.propose(TIME + 31);
  assert.throws(() => s.activate(second, null, TIME + 32), { code: 'active-changed' });
  const advanced = s.activate(second, first.digest, TIME + 32);
  assert.equal(advanced.previous, first.digest);
  assert.equal(advanced.number, 2);
  assert.throws(() => s.activate(first, second.digest, TIME + 33), { code: 'plan-retired' });
  assert.equal(s.execute('verify', { head: null }).active, second.digest);
});
