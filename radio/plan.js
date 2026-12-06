import { digest, expect, order } from '../model/value.js';

const MAX_SEARCH = 120_000;
const MAX_LANE_PATHS = 256;
const MAX_PAIRS = 4096;

function budget() {
  let steps = 0;
  return () => {
    steps++;
    expect(steps <= MAX_SEARCH, 'planning-limit', 'Topology needs a narrower exercise scope');
  };
}

function graph(health) {
  const index = new Map();
  for (const edge of health) {
    if (edge.state !== 'usable') continue;
    for (const [from, to] of [edge.ends, edge.ends.toReversed()]) {
      const group = index.get(from) ?? [];
      group.push({ ...edge, to });
      index.set(from, group);
    }
  }
  for (const peers of index.values()) peers.sort((a, b) => order(a.link, b.link));
  return index;
}

function enumerate(net, lane, connections, usedStep) {
  const paths = [];
  const allowed = new Set(lane.viaZones);
  const nodes = [lane.from];
  const edges = [];
  function visit(current, delay) {
    usedStep();
    if (current === lane.to) {
      expect(paths.length < MAX_LANE_PATHS, 'planning-limit', 'Too many paths for one exercise lane');
      paths.push({
        nodes: nodes.slice(), links: edges.map(item => item.link), delay,
        domains: [...new Set(edges.map(item => item.failure))].sort(order),
      });
      return;
    }
    if (edges.length >= lane.maxHops) return;
    for (const edge of connections.get(current) ?? []) {
      if (edge.units < lane.units || nodes.includes(edge.to) || delay + edge.delay > lane.maxDelay) continue;
      if (edge.to !== lane.to && !allowed.has(net.stations.get(edge.to).zone)) continue;
      nodes.push(edge.to);
      edges.push(edge);
      visit(edge.to, delay + edge.delay);
      edges.pop();
      nodes.pop();
    }
  }
  visit(lane.from, 0);
  return paths.sort((a, b) => a.delay - b.delay || a.links.length - b.links.length || order(a.links.join('/'), b.links.join('/')));
}

function paired(paths, usedStep) {
  const pairs = [];
  for (const [i, primary] of paths.entries()) {
    for (let j = i + 1; j < paths.length; j++) {
      usedStep();
      const backup = paths[j];
      if (primary.domains.some(domain => backup.domains.includes(domain))) continue;
      expect(pairs.length < MAX_PAIRS, 'planning-limit', 'Too many failover pairs for one exercise lane');
      pairs.push({ primary, backup, occupied: [...primary.links, ...backup.links] });
    }
  }
  return pairs.sort((a, b) => a.primary.delay + a.backup.delay - b.primary.delay - b.backup.delay ||
    a.primary.delay - b.primary.delay || order(a.occupied.join('/'), b.occupied.join('/')));
}

function allocate(schedule, health, usedStep) {
  const balance = new Map(health.map(edge => [edge.link, edge.units]));
  const applied = new Map();
  function seek(index) {
    usedStep();
    if (index === schedule.length) return true;
    const { lane, pairs } = schedule[index];
    for (const choice of pairs) {
      usedStep();
      if (!choice.occupied.every(link => balance.get(link) >= lane.units)) continue;
      for (const link of choice.occupied) balance.set(link, balance.get(link) - lane.units);
      applied.set(lane.id, choice);
      if (seek(index + 1)) return true;
      applied.delete(lane.id);
      for (const link of choice.occupied) balance.set(link, balance.get(link) + lane.units);
    }
    return false;
  }
  return seek(0) ? { applied, balance } : null;
}

export function buildPlan(net, period, health) {
  const consume = budget();
  const measured = health.slice().sort((a, b) => order(a.link, b.link));
  const connections = graph(measured);
  const lanes = [...net.lanes.values()];
  const candidates = lanes.map(lane => {
    const paths = enumerate(net, lane, connections, consume);
    return { lane, paths: paths.length, pairs: paired(paths, consume) };
  });
  const constrained = candidates.slice().sort((a, b) => a.pairs.length - b.pairs.length || order(a.lane.id, b.lane.id));
  const success = constrained.every(item => item.pairs.length) && allocate(constrained, measured, consume);
  const lines = candidates.map(({ lane, paths, pairs }) => {
    const selected = success ? success.applied.get(lane.id) : null;
    return {
      lane: lane.id, from: lane.from, to: lane.to, units: lane.units, paths, disjointPairs: pairs.length,
      status: selected ? 'ready' : paths === 0 ? 'unreachable' : pairs.length === 0 ? 'no-independent-backup' : 'unallocated',
      primary: selected?.primary ?? null, backup: selected?.backup ?? null,
    };
  });
  const report = {
    network: net.digest, period, usable: !!success, links: measured,
    lanes: lines, reserves: measured.map(edge => ({
      link: edge.link, total: edge.units, held: success ? edge.units - success.balance.get(edge.link) : 0,
    })),
  };
  return { report, digest: digest(report) };
}
