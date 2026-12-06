import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { network } from '../model/network.js';
import { signReceipt, signReport } from '../radio/proof.js';

const entry = fileURLToPath(new URL('desk.js', import.meta.url));
const initial = 1_000_000;
const ids = ['street', 'desk', 'porch', 'garden'];
const operator = 'exercise-operator';
const keys = new Map(ids.map(id => [id, generateKeyPairSync('ed25519')]));
const stations = ids.map(id => ({
  id,
  zone: 'local',
  key: keys.get(id).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
}));
const links = [
  ['street-porch', 'street', 'porch', 'porch-power'],
  ['porch-desk', 'porch', 'desk', 'porch-power'],
  ['street-garden', 'street', 'garden', 'garden-power'],
  ['garden-desk', 'garden', 'desk', 'garden-power'],
].map(([id, a, b, failure]) => ({ id, ends: [a, b], capacity: 4, failure }));
const configuration = {
  version: 1, exercise: 'neighborhood', stations, links,
  lanes: [{ id: 'patrol', from: 'street', to: 'desk', units: 2, maxDelay: 100, maxHops: 3, viaZones: ['local'] }],
};
const net = network(configuration);
const workspace = mkdtempSync(join(tmpdir(), 'patrol-desk-'));
const file = join(workspace, 'request.json');
const db = join(workspace, 'exercise.sqlite');

function command(action, request, refusal = null) {
  writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
  const result = spawnSync(process.execPath, [entry, action, db, file], { encoding: 'utf8', timeout: 5_000 });
  if (result.error) throw result.error;
  if (refusal) {
    assert.equal(result.status, 2, result.stderr);
    const blocked = result.stderr.trim().split('\n').map(line => line.trim()).find(line => line.startsWith('{'));
    assert.equal(JSON.parse(blocked).code, refusal);
    return null;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function call(operation, data, at = null, refusal = null) {
  const request = { operation, ...data };
  if (at !== null) request.at = at;
  return command('run', request, refusal);
}

function reported(id, batch, at, entries) {
  return signReport({
    version: 1, network: net.digest, station: id, batch, issued: at,
    readings: entries,
  }, keys.get(id).privateKey);
}

function pairReports() {
  for (const id of ids) {
    const readings = links.filter(edge => edge.ends.includes(id)).map(edge => ({
      link: edge.id,
      sequence: 1,
      observed: initial + 10,
      available: 4,
      delay: edge.failure === 'porch-power' ? 10 : 16,
    }));
    const packet = reported(id, 'start', initial + 10, readings);
    const result = call('report', { packet }, initial + 20);
    assert.equal(result.duplicate, false);
  }
}

function received(proposal, movement, observed) {
  return signReceipt({
    version: 1, network: net.digest, call: 'check-in', destination: 'desk',
    generation: movement.generation, plan: proposal.digest, path: movement.path, observed,
  }, keys.get('desk').privateKey);
}

try {
  const identity = command('init', { network: configuration, at: initial });
  assert.equal(identity.network, net.digest);
  pairReports();
  const proposal = call('propose', { from: initial, through: initial + 20, operator }, initial + 20);
  assert.equal(proposal.report.usable, true);
  assert.equal(proposal.report.lanes[0].primary.domains[0], 'porch-power');
  const release = call('activate', { plan: proposal.digest, previous: null, operator }, initial + 21);
  assert.equal(release.plan, proposal.digest);
  const first = call('start', { id: 'check-in', lane: 'patrol', operator }, initial + 22);
  const offlineAt = initial + 30;
  const fault = reported('porch', 'relay-fault', offlineAt, [
    { link: 'porch-desk', sequence: 2, observed: offlineAt, available: 0, delay: 0 },
  ]);
  call('report', { packet: fault }, offlineAt);
  const readiness = call('explain', { id: 'check-in', at: offlineAt });
  assert.equal(readiness.options.primary.usable, false);
  assert.equal(readiness.options.backup.usable, true);
  const switched = call('switch', { id: 'check-in', generation: 1, operator }, initial + 31);
  assert.equal(switched.generation, 2);
  call('receive', { packet: received(proposal, first, initial + 23) }, initial + 32, 'receipt-context');
  const final = call('receive', { packet: received(proposal, switched, initial + 32) }, initial + 33);
  assert.equal(final.status, 'received');
  const status = call('status', { at: initial + 33 });
  const audit = call('verify', { head: null });
  assert.deepEqual(status.open, []);
  assert(status.health.every(edge => edge.occupied === 0));
  assert.equal(audit.calls, 1);
  assert.equal(audit.releases, 1);
  assert.equal(audit.reports, 5);
  console.log(JSON.stringify({
    exercise: identity.exercise,
    routeAtStart: proposal.report.lanes[0].primary.nodes,
    routeAfterFault: proposal.report.lanes[0].backup.nodes,
    generation: final.generation,
    outcome: final.status,
    openCalls: status.open.length,
    audit,
  }, null, 2));
} finally {
  rmSync(workspace, { recursive: true });
}
