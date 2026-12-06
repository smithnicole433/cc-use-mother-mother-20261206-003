import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBoard, openBoard } from '../desk/board.js';
import { network } from '../model/network.js';
import { signReceipt, signReport } from '../radio/proof.js';

export const TIME = 200_000;
export const OPERATOR = 'duty-desk';

export function config() {
  const locations = [
    ['desk', 'west'],
    ['walk', 'west'],
    ['porch', 'west'],
    ['park', 'east'],
  ];
  const keys = new Map(locations.map(([id]) => [id, generateKeyPairSync('ed25519')]));
  const stations = locations.map(([id, zone]) => ({
    id,
    zone,
    key: keys.get(id).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  }));
  const links = [
    ['walk-porch', 'walk', 'porch', 'relay-west'],
    ['porch-desk', 'porch', 'desk', 'relay-west'],
    ['walk-park', 'walk', 'park', 'relay-east'],
    ['park-desk', 'park', 'desk', 'relay-east'],
  ].map(([id, a, b, failure]) => ({ id, ends: [a, b], capacity: 6, failure }));
  const lanes = [{
    id: 'round', from: 'walk', to: 'desk', units: 2, maxDelay: 100, maxHops: 3, viaZones: ['west', 'east'],
  }];
  return { keys, raw: { version: 1, exercise: 'test-neighborhood', stations, links, lanes } };
}

export function setup(t, alter = () => {}) {
  const fixture = config();
  alter(fixture.raw);
  const net = network(fixture.raw);
  const dir = mkdtempSync(join(tmpdir(), 'test-call-desk-'));
  const path = join(dir, 'board.sqlite');
  createBoard(path, fixture.raw, TIME);
  let desk = openBoard(path);
  t.after(() => {
    desk.close();
    rmSync(dir, { recursive: true });
  });
  const execute = (operation, fields = {}) => desk.execute({ operation, ...fields });
  const reopen = () => {
    desk.close();
    desk = openBoard(path);
  };
  function report(station, batch, observed, readings, extras = {}) {
    return signReport({
      version: 1, network: net.digest, station, batch, issued: observed,
      readings: readings.map(item => ({ observed, sequence: 1, available: 6, delay: 12, ...item })),
      ...extras,
    }, fixture.keys.get(station).privateKey);
  }
  function feed(transform = reading => reading, stations = net.stations.keys(), observed = TIME + 20) {
    for (const station of stations) {
      const items = [...net.links.values()].filter(edge => edge.ends.includes(station)).map(edge => transform({
        link: edge.id, delay: edge.failure === 'relay-west' ? 8 : 15, available: edge.capacity,
      }, station, edge));
      execute('report', { packet: report(station, 'initial', observed, items), at: observed });
    }
  }
  function propose(at = TIME + 25, from = TIME, through = at) {
    return execute('propose', { from, through, operator: OPERATOR, at });
  }
  function activate(plan, previous = null, at = TIME + 26) {
    return execute('activate', { plan: plan.digest, previous, operator: OPERATOR, at });
  }
  function start(id = 'check', at = TIME + 27, lane = 'round') {
    return execute('start', { id, lane, operator: OPERATOR, at });
  }
  function fault(link = 'porch-desk', at = TIME + 30, station = 'porch') {
    const packet = report(station, 'fault-' + at, at, [{ link, sequence: 2, available: 0, delay: 0 }]);
    return execute('report', { packet, at });
  }
  function receipt(plan, move, observed, changes = {}) {
    const body = {
      version: 1, network: net.digest, call: move.id, destination: 'desk', generation: move.generation,
      plan: plan.digest, path: move.path, observed, ...changes,
    };
    return signReceipt(body, fixture.keys.get(body.destination).privateKey);
  }
  return { ...fixture, net, path, execute, reopen, report, feed, propose, activate, start, fault, receipt };
}
