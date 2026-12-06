import { expect, parse, stable } from '../model/value.js';
import { DEFAULT_WINDOW } from '../radio/health.js';
import { verifyReceipt } from '../radio/proof.js';
import { verifyAudit } from '../state/audit.js';
import { callRoute, eligibility, moveRecord } from './calls.js';
import { currentHealth, loadReport } from './observations.js';
import { assertApproval, checkReserve, reproduce } from './release.js';

function compare(expected, actual, kind) {
  expect(stable(expected) === stable(actual), 'audit-state', 'Stored ' + kind + ' disagrees with the audit');
}

function track(seen, reference, kind) {
  expect(!seen.has(reference), 'audit-state', 'Duplicate ' + kind + ' in audit');
  seen.add(reference);
}

function compareReport(q, net, event, reports) {
  const { number, station, readings } = event.facts;
  track(reports, number, 'report');
  const proof = loadReport(q, net, number);
  compare([event.reference, station, readings, event.occurred],
    [proof.digest, proof.body.station, proof.items.size, proof.received], 'report');
}

function compareProposal(q, net, event, plans) {
  track(plans, event.reference, 'proposal');
  const saved = reproduce(q, net, event.reference);
  compare([event.facts.through, event.facts.usable, event.occurred],
    [saved.through, saved.report.usable, saved.created], 'proposal');
  return saved;
}

function compareRelease(q, net, event, active, releases, plans, calls, watermark) {
  const { number, previous, operator } = event.facts;
  track(releases, number, 'release');
  const candidate = plans.get(event.reference);
  expect(candidate?.report.usable && previous === active &&
    [...calls.values()].every(row => row.status !== 'open'), 'audit-history', 'Release violates the recorded plan transition');
  assertApproval(q, net, candidate, event.occurred, watermark);
  expect(checkReserve(net, candidate, currentHealth(q, net, event.occurred, watermark)).usable,
  'audit-history', 'Release could not support its recorded reservations');
  const row = q.get('SELECT * FROM releases WHERE number=?', number);
  compare({ number, plan: event.reference, previous, operator, created: event.occurred }, row, 'release');
  return event.reference;
}

function historicOccupancy(net, calls, plans, exclude) {
  const counts = new Map();
  for (const row of calls.values()) {
    if (row.id === exclude || row.status !== 'open') continue;
    const line = plans.get(row.plan).report.lanes.find(item => item.lane === row.lane);
    const lane = net.lanes.get(row.lane);
    for (const link of line[row.mode].links) counts.set(link, (counts.get(link) ?? 0) + lane.units);
  }
  return counts;
}

function compareMovement(q, net, event, active, calls, plans, watermark) {
  const id = event.reference;
  const row = q.get('SELECT * FROM calls WHERE id=?', id);
  expect(row && plans.has(row.plan), 'audit-history', 'Call has no plan in its recorded history');
  const { lane, line } = callRoute(q, net, row, plans.get(row.plan));
  const { generation, mode, operator, decision, path } = event.facts;
  const move = moveRecord(q, row, line, generation);
  compare([mode, operator, decision, path, event.occurred],
    [move.mode, move.operator, move.state, move.path, move.occurred], 'call movement');
  const health = currentHealth(q, net, event.occurred, watermark);
  const counts = historicOccupancy(net, calls, plans, id);
  const expected = { primary: eligibility(line.primary, lane, health, counts) };
  if (event.kind === 'switched') expected.backup = eligibility(line.backup, lane, health, counts);
  compare(expected, decision, 'movement decision');
  let replay = calls.get(id);
  if (event.kind === 'started') {
    expect(!replay && row.plan === active && generation === 1 && mode === 'primary' &&
      decision.primary.usable && [...calls.values()].every(prior => prior.status !== 'open' || prior.lane !== row.lane),
    'audit-history', 'Call started without an available active lane');
    replay = { id, lane: row.lane, plan: active, actor: operator, started: event.occurred, status: 'open', ended: null, receipt: null };
    calls.set(id, replay);
  } else {
    expect(replay?.status === 'open' && replay.mode === 'primary' &&
      generation === replay.generation + 1 && mode === 'backup' &&
      !decision.primary.usable && decision.backup.usable,
    'audit-history', 'Call has an invalid switch sequence');
  }
  Object.assign(replay, { generation, mode, changed: event.occurred });
}

function compareEnding(q, net, event, calls) {
  const row = calls.get(event.reference);
  expect(row?.status === 'open' && row.generation === event.facts.generation,
    'audit-history', 'Call outcome does not follow an open movement');
  if (event.kind === 'received') {
    const saved = q.get('SELECT receipt FROM calls WHERE id=?', row.id);
    const proof = verifyReceipt(parse(saved.receipt, 'stored receipt'), net);
    const { lane, line } = callRoute(q, net, row);
    const move = moveRecord(q, row, line);
    const { body } = proof;
    expect(proof.digest === event.facts.receipt && event.facts.destination === lane.to &&
      body.destination === lane.to && body.call === row.id && body.plan === row.plan &&
      body.generation === row.generation && body.path === move.path &&
      body.observed >= move.occurred && body.observed <= event.occurred && event.occurred - body.observed <= DEFAULT_WINDOW,
    'audit-state', 'Receipt differs from the recorded call outcome');
    row.receipt = stable(proof.packet);
  }
  row.status = event.kind;
  row.ended = event.occurred;
}

export function verifyBoard(q, net, board, anchor) {
  const reports = new Set();
  const proposals = new Set();
  const plans = new Map();
  const releases = new Set();
  const calls = new Map();
  let active = null;
  let started = false;
  let latest = 0;
  let watermark = 0;
  const result = verifyAudit(q, anchor, event => {
    latest = event.occurred;
    if (!started) {
      compare(['created', net.digest, { exercise: net.document.exercise }],
        [event.kind, event.reference, event.facts], 'genesis');
      started = true;
      return;
    }
    switch (event.kind) {
      case 'reported':
        compareReport(q, net, event, reports);
        expect(event.facts.number === watermark + 1, 'audit-history', 'Report watermarks are discontinuous');
        watermark = event.facts.number;
        break;
      case 'proposed':
        expect(event.facts.through === watermark, 'audit-history', 'Proposal used an inconsistent report watermark');
        plans.set(event.reference, compareProposal(q, net, event, proposals));
        break;
      case 'activated':
        active = compareRelease(q, net, event, active, releases, plans, calls, watermark);
        break;
      case 'started':
      case 'switched':
        compareMovement(q, net, event, active, calls, plans, watermark);
        break;
      case 'received':
      case 'cancelled':
        compareEnding(q, net, event, calls);
        break;
      default:
        expect(false, 'audit-kind', 'Audit contains an unrecognized operation');
    }
  });
  expect(started && board.active === active && board.clock >= latest, 'audit-state', 'Board disagrees with its verified history');
  compare(reports.size, q.get('SELECT count(*) AS n FROM reports').n, 'report count');
  compare(plans.size, q.get('SELECT count(*) AS n FROM plans').n, 'plan count');
  compare(releases.size, q.get('SELECT count(*) AS n FROM releases').n, 'release count');
  compare(calls.size, q.get('SELECT count(*) AS n FROM calls').n, 'call count');
  let movements = 0;
  for (const row of calls.values()) {
    compare(row, q.get('SELECT * FROM calls WHERE id=?', row.id), 'call state');
    movements += row.generation;
  }
  compare(movements, q.get('SELECT count(*) AS n FROM moves').n, 'movement count');
  const reversed = q.get(`
    SELECT station,link FROM (
      SELECT station,link,observed,lag(observed) OVER (
        PARTITION BY station,link ORDER BY sequence
      ) AS earlier
      FROM probes
    ) WHERE earlier>observed LIMIT 1
  `);
  expect(!reversed, 'audit-history', 'Recorded endpoint sequence goes backwards in observation time');
  expect(!q.get('PRAGMA foreign_key_check'), 'audit-state', 'Database contains broken references');
  return { ...result, reports: reports.size, plans: plans.size, releases: releases.size, calls: calls.size, active };
}
