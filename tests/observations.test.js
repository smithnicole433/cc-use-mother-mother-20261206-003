import assert from 'node:assert/strict';
import test from 'node:test';
import { network } from '../model/network.js';
import { verifyReport } from '../radio/proof.js';
import { config, setup, TIME } from './fixture.js';

test('configuration is canonical across orderings but binds lane capacity', () => {
  const { raw } = config();
  const baseline = network(raw);
  const reordered = structuredClone(raw);
  reordered.stations.reverse();
  reordered.links.reverse();
  reordered.links.forEach(edge => edge.ends.reverse());
  reordered.lanes[0].viaZones.reverse();
  const imported = network(reordered);
  assert.equal(imported.digest, baseline.digest);
  assert.deepEqual(imported.document, baseline.document);
  reordered.lanes[0].units++;
  assert.notEqual(network(reordered).digest, baseline.digest);
  assert.equal(network(reordered).lanes.get('round').units, 3);
});

test('topology refuses duplicate station pairs and unknown relay zones', () => {
  const { raw } = config();
  const duplicate = structuredClone(raw);
  duplicate.links.push({ ...duplicate.links[0], id: 'another' });
  assert.throws(() => network(duplicate), { code: 'duplicate' });
  const unknown = structuredClone(raw);
  unknown.lanes[0].viaZones = ['south'];
  assert.throws(() => network(unknown), { code: 'lane-zone' });
  const sharedKey = structuredClone(raw);
  sharedKey.stations[0].key = sharedKey.stations[1].key;
  assert.throws(() => network(sharedKey), { code: 'duplicate' });
});

test('a valid signature carries the exact network identity and endpoint authority', t => {
  const s = setup(t);
  const original = s.report('walk', 'one', TIME, [{ link: 'walk-park' }]);
  const proof = verifyReport(original, s.net, TIME);
  assert.equal(proof.body.station, 'walk');
  assert.equal(proof.body.readings[0].available, 6);
  const edited = structuredClone(original);
  edited.body.readings[0].delay = 30;
  assert.throws(() => s.execute('report', { packet: edited, at: TIME }), { code: 'signature' });
  const foreign = s.report('walk', 'one', TIME, [{ link: 'walk-park' }], { network: 'c'.repeat(64) });
  assert.throws(() => s.execute('report', { packet: foreign, at: TIME }), { code: 'binding' });
  const outOfScope = s.report('walk', 'one', TIME, [{ link: 'park-desk' }]);
  assert.throws(() => s.execute('report', { packet: outOfScope, at: TIME }), { code: 'station-scope' });
  assert.equal(s.execute('verify', { head: null }).reports, 0);
});

test('recording repeats preserve the report number and reject reused names', t => {
  const s = setup(t);
  const packet = s.report('walk', 'one', TIME, [{ link: 'walk-park' }]);
  const first = s.execute('report', { packet, at: TIME });
  const duplicate = s.execute('report', { packet, at: TIME + 5 });
  assert.deepEqual(duplicate, { ...first, duplicate: true });
  const different = s.report('walk', 'one', TIME, [{ link: 'walk-park', available: 3 }]);
  assert.throws(() => s.execute('report', { packet: different, at: TIME + 5 }), { code: 'report-conflict' });
  const original = s.execute('recording', { digest: first.digest });
  assert.deepEqual(original.packet, packet);
  assert.equal(original.received, TIME);
  assert.equal(s.execute('verify', { head: null }).events, 2);
});

test('a conflict in the second reading rolls back the first reading and its report', t => {
  const s = setup(t);
  const prior = s.report('walk', 'one', TIME, [{ link: 'walk-porch' }]);
  s.execute('report', { packet: prior, at: TIME });
  const both = s.report('walk', 'two', TIME + 1, [{ link: 'walk-park' }, { link: 'walk-porch' }]);
  assert.throws(() => s.execute('report', { packet: both, at: TIME + 1 }), { code: 'probe-conflict' });
  const varied = s.report('walk', 'two', TIME + 2, [{ link: 'walk-park' }, { link: 'walk-porch', sequence: 2 }]);
  assert.equal(s.execute('report', { packet: varied, at: TIME + 2 }).number, 2);
  const view = s.execute('observations', { from: TIME, through: TIME + 2, watermark: null });
  assert.equal(view.through, 2);
  assert.equal(view.links.find(edge => edge.link === 'walk-porch').evidence[1].sequence, 2);
});

test('late reports fit between neighbors without overwriting a newer observation', t => {
  const s = setup(t);
  const one = s.report('walk', 'first', TIME + 10, [{ link: 'walk-park', sequence: 1 }]);
  const three = s.report('walk', 'third', TIME + 30, [{ link: 'walk-park', sequence: 3 }]);
  s.execute('report', { packet: one, at: TIME + 10 });
  s.execute('report', { packet: three, at: TIME + 30 });
  const late = s.report('walk', 'middle', TIME + 20, [{ link: 'walk-park', sequence: 2 }]);
  assert.equal(s.execute('report', { packet: late, at: TIME + 40 }).number, 3);
  const wrong = s.report('walk', 'future-sequence', TIME + 25, [{ link: 'walk-park', sequence: 4 }]);
  assert.throws(() => s.execute('report', { packet: wrong, at: TIME + 40 }), { code: 'probe-order' });
  const prior = s.execute('observations', { from: TIME, through: TIME + 25, watermark: 2 });
  const revised = s.execute('observations', { from: TIME, through: TIME + 25, watermark: 3 });
  assert.equal(prior.links.find(edge => edge.link === 'walk-park').evidence[1].observed, TIME + 10);
  assert.equal(revised.links.find(edge => edge.link === 'walk-park').evidence[1].observed, TIME + 20);
  const current = s.execute('status', { at: TIME + 40 });
  assert.equal(current.health.find(edge => edge.link === 'walk-park').evidence[1].sequence, 3);
});

test('both endpoint measurements must agree on time and the lower ceiling wins', t => {
  const s = setup(t);
  const west = s.report('walk', 'a', TIME + 10, [{ link: 'walk-porch', available: 4, delay: 10 }]);
  const east = s.report('porch', 'b', TIME + 1511, [{ link: 'walk-porch', available: 5, delay: 28 }]);
  s.execute('report', { packet: west, at: TIME + 10 });
  assert.equal(s.execute('status', { at: TIME + 10 }).health.find(edge => edge.link === 'walk-porch').state, 'missing');
  s.execute('report', { packet: east, at: TIME + 1511 });
  const mismatch = s.execute('status', { at: TIME + 1511 }).health.find(edge => edge.link === 'walk-porch');
  assert.equal(mismatch.state, 'unmatched-time');
  assert.equal(mismatch.units, 0);
  const aligned = s.report('walk', 'c', TIME + 1511, [{ link: 'walk-porch', available: 4, delay: 10, sequence: 2 }]);
  s.execute('report', { packet: aligned, at: TIME + 1511 });
  const merged = s.execute('status', { at: TIME + 1511 }).health.find(edge => edge.link === 'walk-porch');
  assert.equal(merged.state, 'usable');
  assert.equal(merged.units, 4);
  assert.equal(merged.delay, 28);
  assert.equal(s.execute('status', { at: TIME + 61512 }).health.find(edge => edge.link === 'walk-porch').state, 'missing');
});

test('future, over-capacity and observations outside issuing interval do not advance time', t => {
  const s = setup(t);
  const future = s.report('walk', 'future', TIME + 50, [{ link: 'walk-park' }]);
  assert.throws(() => s.execute('report', { packet: future, at: TIME + 10 }), { code: 'future-report' });
  const over = s.report('walk', 'over', TIME + 20, [{ link: 'walk-park', available: 7 }]);
  assert.throws(() => s.execute('report', { packet: over, at: TIME + 20 }), { code: 'link-capacity' });
  const old = s.report('walk', 'old', TIME + 900_001, [{ link: 'walk-park', observed: TIME }]);
  assert.throws(() => s.execute('report', { packet: old, at: TIME + 900_001 }), { code: 'observation-age' });
  assert.equal(s.execute('status', { at: TIME }).clock, TIME);
  assert.equal(s.execute('audit', { after: 0, limit: 10 }).items.length, 1);
});
