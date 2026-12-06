import { expect, integer, name, order, parse, stable } from '../model/value.js';
import { currentPath, DEFAULT_WINDOW, pathIdentity } from '../radio/health.js';
import { verifyReceipt } from '../radio/proof.js';
import { append } from '../state/audit.js';
import { currentHealth } from './observations.js';
import { readPlan } from './release.js';

export function callRecord(q, id) {
  const row = q.get('SELECT * FROM calls WHERE id=?', name(id, 'call'));
  expect(row, 'call-missing', 'Call is not recorded');
  return row;
}

export function callRoute(q, net, row, plan = readPlan(q, net, row.plan)) {
  const lane = net.lanes.get(row.lane);
  const line = plan.report.lanes.find(item => item.lane === row.lane);
  expect(lane && line?.status === 'ready', 'call-plan', 'Call lane has no approved route');
  return { lane, line };
}

export function moveRecord(q, row, line, generation = row.generation) {
  const move = q.get('SELECT * FROM moves WHERE call=? AND generation=?', row.id, generation);
  const route = move && line[move.mode];
  expect(route && move.path === pathIdentity(route), 'call-path', 'Call movement does not match its approved path');
  expect(generation === 1 ? move.mode === 'primary' && move.occurred === row.started :
    generation === 2 && move.mode === 'backup' && move.occurred >= row.started,
  'call-movement', 'Movement cannot be ordered in the recorded call lifecycle');
  if (generation === row.generation) {
    expect(row.mode === move.mode && row.changed === move.occurred, 'call-index',
      'Call index disagrees with its latest movement');
  }
  return { ...move, state: parse(move.state, 'movement decision'), route };
}

export function occupied(q, net, excluding = null) {
  const counts = new Map();
  const plans = new Map();
  const rows = q.all("SELECT * FROM calls WHERE status='open' ORDER BY lane");
  for (const row of rows) {
    if (row.id === excluding) continue;
    if (!plans.has(row.plan)) plans.set(row.plan, readPlan(q, net, row.plan));
    const { lane, line } = callRoute(q, net, row, plans.get(row.plan));
    const current = moveRecord(q, row, line);
    for (const link of current.route.links) counts.set(link, (counts.get(link) ?? 0) + lane.units);
  }
  return counts;
}

export function eligibility(path, lane, health, counts) {
  const result = currentPath(path, health, lane.units, lane.maxDelay);
  const links = new Map(health.map(item => [item.link, item]));
  const shortages = path.links.filter(link => links.get(link).state === 'usable')
    .map(link => ({ link, held: counts.get(link) ?? 0, available: links.get(link).units }))
    .filter(item => item.held + lane.units > item.available)
    .sort((a, b) => order(a.link, b.link));
  return { ...result, usable: result.usable && !shortages.length, shortages };
}

function recordMove(q, id, generation, mode, path, decision, at, operator) {
  const fingerprint = pathIdentity(path);
  q.run('INSERT INTO moves VALUES (?,?,?,?,?,?,?)', id, generation, mode, fingerprint, stable(decision), at, operator);
  append(q, at, generation === 1 ? 'started' : 'switched', id, { generation, mode, path: fingerprint, operator, decision });
  return fingerprint;
}

export function start(q, net, before, id, laneId, now, operator) {
  name(id, 'call');
  name(laneId, 'lane');
  name(operator, 'calling operator');
  const old = q.get('SELECT * FROM calls WHERE id=?', id);
  if (old) {
    expect(old.lane === laneId && old.actor === operator, 'call-conflict', 'Call ID is already assigned to another request');
    const { line } = callRoute(q, net, old);
    return { id, generation: old.generation, status: old.status,
      path: moveRecord(q, old, line).path, duplicate: true };
  }
  expect(before.active, 'no-active-plan', 'Activate an approved plan before opening calls');
  expect(!q.get("SELECT 1 FROM calls WHERE lane=? AND status='open'", laneId), 'lane-busy', 'Lane already has an open call');
  const row = { id, lane: laneId, plan: before.active };
  const { lane, line } = callRoute(q, net, row);
  const health = currentHealth(q, net, now);
  const decision = eligibility(line.primary, lane, health, occupied(q, net));
  expect(decision.usable, 'primary-unavailable', 'Primary path cannot accept a new call');
  q.run(`INSERT INTO calls (id,lane,plan,status,mode,generation,started,changed,actor)
    VALUES (?,?,?,'open','primary',1,?,?,?)`, id, lane.id, before.active, now, now, operator);
  const path = recordMove(q, id, 1, 'primary', line.primary, { primary: decision }, now, operator);
  return { id, generation: 1, status: 'open', path, duplicate: false };
}

export function switchRoute(q, net, id, expected, now, operator) {
  integer(expected, 1, Number.MAX_SAFE_INTEGER, 'expected generation');
  name(operator, 'switch operator');
  const row = callRecord(q, id);
  const { lane, line } = callRoute(q, net, row);
  const move = moveRecord(q, row, line);
  if (row.mode === 'backup' && row.generation === expected + 1 && move.operator === operator) {
    return { id, generation: row.generation, status: row.status, path: move.path, duplicate: true };
  }
  expect(row.status === 'open', 'call-ended', 'Call occupancy has already been released');
  expect(row.generation === expected, 'call-changed', 'Call generation has changed');
  expect(row.mode === 'primary', 'backup-exhausted', 'Call already uses its approved backup');
  const health = currentHealth(q, net, now);
  const counts = occupied(q, net, id);
  const primary = eligibility(line.primary, lane, health, counts);
  expect(!primary.usable, 'primary-still-usable', 'Current measurements support keeping the primary path');
  const backup = eligibility(line.backup, lane, health, counts);
  expect(backup.usable, 'backup-unavailable', 'Backup path cannot carry the call at current occupancy');
  const generation = row.generation + 1;
  q.run("UPDATE calls SET mode='backup',generation=?,changed=? WHERE id=?", generation, now, id);
  const path = recordMove(q, id, generation, 'backup', line.backup, { primary, backup }, now, operator);
  return { id, generation, status: 'open', path, duplicate: false };
}

export function receive(q, net, packet, now) {
  const proof = verifyReceipt(packet, net);
  const { body } = proof;
  const row = callRecord(q, body.call);
  const { lane, line } = callRoute(q, net, row);
  const move = moveRecord(q, row, line);
  expect(body.destination === lane.to && body.plan === row.plan && body.generation === row.generation &&
    body.path === move.path, 'receipt-context', 'Receipt does not acknowledge the current destination and route generation');
  const document = stable(proof.packet);
  if (row.status === 'received') {
    expect(row.receipt === document, 'receipt-conflict', 'Call has already closed on another receipt');
    return { id: row.id, status: row.status, generation: row.generation, duplicate: true };
  }
  expect(row.status === 'open', 'call-ended', 'Call is already cancelled');
  expect(body.observed >= move.occurred && body.observed <= now && now - body.observed <= DEFAULT_WINDOW,
    'receipt-time', 'Receipt time is outside the current route window');
  q.run("UPDATE calls SET status='received',ended=?,receipt=? WHERE id=?", now, document, row.id);
  append(q, now, 'received', row.id, { receipt: proof.digest, generation: row.generation, destination: lane.to });
  return { id: row.id, status: 'received', generation: row.generation, duplicate: false };
}

export function cancel(q, id, expected, now, operator, reason) {
  integer(expected, 1, Number.MAX_SAFE_INTEGER, 'expected generation');
  name(operator, 'cancelling operator');
  name(reason, 'cancellation reason');
  const row = callRecord(q, id);
  expect(expected === row.generation, 'call-changed', 'Call generation has changed');
  const facts = { generation: expected, operator, reason };
  if (row.status === 'cancelled') {
    const final = q.get("SELECT facts FROM audit WHERE kind='cancelled' AND reference=?", id);
    expect(final?.facts === stable(facts), 'cancel-conflict', 'Call was cancelled with another decision');
    return { id, status: row.status, generation: expected, duplicate: true };
  }
  expect(row.status === 'open', 'call-ended', 'Call has already been received');
  q.run("UPDATE calls SET status='cancelled',ended=? WHERE id=?", now, id);
  append(q, now, 'cancelled', id, facts);
  return { id, status: 'cancelled', generation: expected, duplicate: false };
}
