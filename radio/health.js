import { digest, expect, order, timestamp } from '../model/value.js';
import { SKEW } from './proof.js';

export const DEFAULT_WINDOW = 60_000;

export function range(from, through, now) {
  timestamp(from, 'observation period start');
  timestamp(through, 'observation period end');
  timestamp(now, 'evaluation time');
  expect(from <= through && through <= now && through - from <= 10 * DEFAULT_WINDOW,
    'period', 'Choose a bounded observation period ending no later than now');
  return { from, through };
}

function assessment(edge, latest) {
  const [left, right] = edge.ends.map(station => latest.get(edge.id + '/' + station));
  const evidence = edge.ends.map((station, i) => {
    const found = i === 0 ? left : right;
    return found ? { station, batch: found.batch, sequence: found.item.sequence, observed: found.item.observed } : { station };
  });
  const record = { link: edge.id, ends: edge.ends, failure: edge.failure, evidence };
  if (left?.item.available === 0 || right?.item.available === 0) return { ...record, state: 'offline', units: 0, delay: null };
  if (!(left && right)) return { ...record, state: 'missing', units: 0, delay: null };
  if (Math.abs(left.item.observed - right.item.observed) > SKEW) {
    return { ...record, state: 'unmatched-time', units: 0, delay: null };
  }
  return { ...record, state: 'usable', units: Math.min(left.item.available, right.item.available, edge.capacity),
    delay: Math.max(left.item.delay, right.item.delay) };
}

export function assess(net, period, records) {
  const latest = new Map();
  for (const record of records) {
    const { item, station } = record;
    if (item.observed < period.from || item.observed > period.through) continue;
    const key = item.link + '/' + station;
    const prior = latest.get(key);
    if (!prior || item.sequence > prior.item.sequence) latest.set(key, record);
  }
  return [...net.links.values()].map(edge => assessment(edge, latest));
}

export function pathIdentity(path) {
  return digest(['patrol-network.path.v1', path.nodes, path.links]);
}

export function currentPath(path, health, units, delayLimit) {
  const byLink = new Map(health.map(edge => [edge.link, edge]));
  const links = path.links.map(name => byLink.get(name));
  const missing = links.filter(item => item.state !== 'usable' || item.units < units)
    .map(item => ({ link: item.link, state: item.state === 'usable' ? 'capacity' : item.state }))
    .sort((a, b) => order(a.link, b.link));
  const delay = links.some(item => item.delay === null) ? null : links.reduce((sum, item) => sum + item.delay, 0);
  return { usable: !missing.length && delay !== null && delay <= delayLimit, missing, delay };
}
