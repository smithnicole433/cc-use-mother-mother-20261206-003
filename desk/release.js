import { digest, expect, fingerprint, name, parse, stable } from '../model/value.js';
import { currentPath, DEFAULT_WINDOW, range } from '../radio/health.js';
import { buildPlan } from '../radio/plan.js';
import { append } from '../state/audit.js';
import { currentHealth, healthAt, latestReport } from './observations.js';

function materialize(q, net, period, through) {
  const health = healthAt(q, net, period, through);
  const { report } = buildPlan(net, period, health);
  const document = { report, through };
  return { digest: digest(document), ...document };
}

export function propose(q, net, from, through, now, operator) {
  name(operator, 'plan operator');
  const period = range(from, through, now);
  const proposal = materialize(q, net, period, latestReport(q));
  const existing = q.get('SELECT created FROM plans WHERE digest=?', proposal.digest);
  if (existing) return readPlan(q, net, proposal.digest);
  const document = stable({ report: proposal.report, through: proposal.through });
  q.run('INSERT INTO plans VALUES (?,?,?,?,?,?)', proposal.digest, from, through, proposal.through, now, document);
  append(q, now, 'proposed', proposal.digest, { through: proposal.through, usable: proposal.report.usable, operator });
  return { ...proposal, created: now };
}

export function readPlan(q, net, reference) {
  fingerprint(reference, 'plan digest');
  const row = q.get('SELECT * FROM plans WHERE digest=?', reference);
  expect(row, 'plan-missing', 'Plan is not recorded');
  const period = range(row.since, row.until, row.created);
  const document = parse(row.document, 'stored plan');
  expect(digest(document) === reference && document.report.network === net.digest &&
    stable(document.report.period) === stable(period) && document.through === row.through_report,
  'plan-integrity', 'Plan record bindings are inconsistent');
  return { ...document, digest: reference, created: row.created };
}

export function reproduce(q, net, reference) {
  const saved = readPlan(q, net, reference);
  const copy = materialize(q, net, saved.report.period, saved.through);
  expect(copy.digest === reference, 'plan-replay', 'Plan cannot be reproduced from its frozen evidence');
  return saved;
}

export function checkReserve(net, proposal, health) {
  const live = new Map(health.map(entry => [entry.link, entry]));
  const shortage = proposal.report.reserves.filter(reserve => reserve.held > live.get(reserve.link).units);
  const paths = proposal.report.lanes.flatMap(line => {
    const lane = net.lanes.get(line.lane);
    return ['primary', 'backup'].flatMap(mode => {
      const result = currentPath(line[mode], health, lane.units, lane.maxDelay);
      return result.usable ? [] : [{ lane: lane.id, mode, ...result }];
    });
  });
  return { usable: !shortage.length && !paths.length, shortage, paths };
}

function approvedEvidence(q, net, saved, watermark) {
  const fresh = materialize(q, net, saved.report.period, watermark);
  return stable(fresh.report) === stable(saved.report);
}

export function assertApproval(q, net, saved, now, watermark) {
  expect(saved.report.usable, 'plan-unusable', 'A viable primary and backup are required for every lane');
  expect(now - saved.report.period.through <= DEFAULT_WINDOW, 'plan-stale', 'Plan review has expired');
  expect(approvedEvidence(q, net, saved, watermark), 'plan-evidence-changed',
    'Evidence changed within the approved observation period');
}

function plannedPath(path) {
  return path ? path.links : [];
}

function changes(current, candidate) {
  const prior = new Map(current?.report.lanes.map(lane => [lane.lane, lane]));
  return candidate.report.lanes.map(lane => {
    const existing = prior.get(lane.lane);
    return {
      lane: lane.lane,
      primary: { from: plannedPath(existing?.primary), to: plannedPath(lane.primary) },
      backup: { from: plannedPath(existing?.backup), to: plannedPath(lane.backup) },
      state: lane.status,
    };
  });
}

export function preview(q, net, before, reference, now) {
  const candidate = reproduce(q, net, reference);
  const current = before.active ? readPlan(q, net, before.active) : null;
  const released = q.get('SELECT number FROM releases WHERE plan=?', reference);
  const open = q.all("SELECT id,lane,generation FROM calls WHERE status='open' ORDER BY lane");
  const watermark = latestReport(q);
  const evidenceUpdated = !approvedEvidence(q, net, candidate, watermark);
  const expired = now - candidate.report.period.through > DEFAULT_WINDOW;
  const reserve = candidate.report.usable ? checkReserve(net, candidate, currentHealth(q, net, now, watermark)) : null;
  const blocks = [];
  if (released) blocks.push(before.active === reference ? 'already-active' : 'plan-retired');
  if (!candidate.report.usable) blocks.push('plan-unusable');
  if (expired) blocks.push('plan-stale');
  if (evidenceUpdated) blocks.push('plan-evidence-changed');
  if (open.length) blocks.push('calls-open');
  if (reserve && !reserve.usable) blocks.push('plan-live-capacity');
  return {
    active: before.active,
    candidate: candidate.digest,
    at: now,
    open,
    changes: changes(current, candidate),
    candidateWatermark: candidate.through,
    currentWatermark: watermark,
    eligible: blocks.length === 0,
    blocks,
    reserve,
  };
}

export function activate(q, net, before, reference, previous, now, operator) {
  name(operator, 'release operator');
  if (previous !== null) fingerprint(previous, 'expected active plan');
  const saved = reproduce(q, net, reference);
  if (before.active === reference) {
    const existing = q.get('SELECT * FROM releases WHERE plan=?', reference);
    expect(existing && existing.previous === previous && existing.operator === operator,
      'release-conflict', 'Existing release does not match the requested activation');
    return { ...existing, duplicate: true };
  }
  expect(before.active === previous, 'active-changed', 'The active plan changed after review');
  expect(!q.get('SELECT 1 FROM releases WHERE plan=?', reference), 'plan-retired', 'A superseded plan cannot be reactivated');
  assertApproval(q, net, saved, now, latestReport(q));
  expect(!q.get("SELECT 1 FROM calls WHERE status='open' LIMIT 1"), 'calls-open', 'Finish open calls before replacing their plan');
  const availability = checkReserve(net, saved, currentHealth(q, net, now));
  expect(availability.usable, 'plan-live-capacity', 'Current observations cannot support the approved reservations');
  const inserted = q.run('INSERT INTO releases(plan,previous,operator,created) VALUES (?,?,?,?)',
    reference, previous, operator, now);
  const number = Number(inserted.lastInsertRowid);
  q.run('UPDATE board SET active=? WHERE singleton=1', reference);
  append(q, now, 'activated', reference, { number, previous, operator });
  return { number, plan: reference, previous, operator, created: now, duplicate: false };
}
