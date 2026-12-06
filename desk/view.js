import { expect, integer, parse, timestamp } from '../model/value.js';
import { range } from '../radio/health.js';
import { page } from '../state/audit.js';
import { callRecord, callRoute, eligibility, moveRecord, occupied } from './calls.js';
import { currentHealth, healthAt, latestReport } from './observations.js';
import { checkReserve, readPlan } from './release.js';

export function detail(q, net, id) {
  const row = callRecord(q, id);
  const { lane, line } = callRoute(q, net, row);
  const moves = q.all('SELECT generation FROM moves WHERE call=? ORDER BY generation', id);
  expect(moves.length === row.generation, 'call-history', 'Movement history is incomplete');
  const terminal = q.get("SELECT kind,facts FROM audit WHERE reference=? AND kind IN ('received','cancelled')", id);
  return {
    id, lane: lane.id, plan: row.plan, destination: lane.to, units: lane.units,
    status: row.status, mode: row.mode, generation: row.generation,
    started: row.started, ended: row.ended, operator: row.actor,
    moves: moves.map(({ generation }) => moveRecord(q, row, line, generation)),
    receipt: row.receipt ? parse(row.receipt, 'stored receipt') : null,
    ending: terminal ? { kind: terminal.kind, ...parse(terminal.facts, 'call outcome') } : null,
  };
}

export function boardStatus(q, net, before, now) {
  timestamp(now, 'view time');
  expect(now >= before.clock, 'view-clock', 'Status view cannot precede the current board transaction');
  const health = currentHealth(q, net, now);
  const counts = occupied(q, net);
  const open = q.all("SELECT id,lane,mode,generation FROM calls WHERE status='open' ORDER BY lane");
  const proposal = before.active && readPlan(q, net, before.active);
  return {
    exercise: net.document.exercise, network: net.digest, at: now, clock: before.clock, active: before.active,
    open,
    health: health.map(item => ({ ...item, occupied: counts.get(item.link) ?? 0 })),
    reserve: proposal ? checkReserve(net, proposal, health) : null,
  };
}

export function explain(q, net, id, now) {
  const row = callRecord(q, id);
  const output = detail(q, net, id);
  if (row.status !== 'open') return { call: output, options: null };
  const { lane, line } = callRoute(q, net, row);
  const health = currentHealth(q, net, now);
  const counts = occupied(q, net, id);
  return { call: output, options: {
    primary: eligibility(line.primary, lane, health, counts),
    backup: eligibility(line.backup, lane, health, counts),
  } };
}

export function observationView(q, net, before, from, through, watermark) {
  const period = range(from, through, before.clock);
  const limit = latestReport(q);
  const evidence = watermark === null ? limit : integer(watermark, 0, limit, 'report watermark');
  return { period, through: evidence, links: healthAt(q, net, period, evidence) };
}

export function history(q, after, limit) {
  return page(q, after, limit);
}

