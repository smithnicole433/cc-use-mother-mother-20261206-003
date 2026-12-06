import { expect, fingerprint, parse, stable } from '../model/value.js';
import { assess, DEFAULT_WINDOW, range } from '../radio/health.js';
import { verifyReport } from '../radio/proof.js';
import { append } from '../state/audit.js';

const MAX_ROWS = 8192;

function predecessor(q, station, link, sequence) {
  return q.get(`SELECT observed FROM probes WHERE station=? AND link=? AND sequence<?
    ORDER BY sequence DESC LIMIT 1`, station, link, sequence);
}

function successor(q, station, link, sequence) {
  return q.get(`SELECT observed FROM probes WHERE station=? AND link=? AND sequence>?
    ORDER BY sequence ASC LIMIT 1`, station, link, sequence);
}

export function importReport(q, net, raw, now) {
  const verified = verifyReport(raw, net, now);
  const { body, digest } = verified;
  const previous = q.get('SELECT number,digest FROM reports WHERE station=? AND batch=?', body.station, body.batch);
  if (previous) {
    expect(previous.digest === digest, 'report-conflict', 'Report name already binds a different recording');
    loadReport(q, net, previous.number);
    return { digest, number: previous.number, duplicate: true };
  }
  const inserted = q.run(`INSERT INTO reports(digest,station,batch,issued,received,packet) VALUES (?,?,?,?,?,?)`,
    digest, body.station, body.batch, body.issued, now, stable(verified.packet));
  const number = Number(inserted.lastInsertRowid);
  for (const item of body.readings) {
    expect(!q.get('SELECT 1 FROM probes WHERE station=? AND link=? AND sequence=?', body.station, item.link, item.sequence),
      'probe-conflict', 'Station already reported this link position');
    const before = predecessor(q, body.station, item.link, item.sequence);
    const after = successor(q, body.station, item.link, item.sequence);
    expect((!before || before.observed <= item.observed) && (!after || after.observed >= item.observed),
      'probe-order', 'Reading time disagrees with the station sequence');
    q.run('INSERT INTO probes VALUES (?,?,?,?,?)', body.station, item.link, item.sequence, item.observed, number);
  }
  append(q, now, 'reported', digest, { number, station: body.station, readings: body.readings.length });
  return { digest, number, duplicate: false };
}

export function loadReport(q, net, number) {
  const row = q.get('SELECT * FROM reports WHERE number=?', number);
  expect(row, 'report-missing', 'Signed report is missing');
  const proof = verifyReport(parse(row.packet, 'stored report'), net, row.received);
  expect(proof.digest === row.digest && proof.body.station === row.station && proof.body.batch === row.batch &&
    proof.body.issued === row.issued, 'report-integrity', 'Stored report differs from its signed context');
  const items = new Map(proof.body.readings.map(item => [item.link, item]));
  const indexes = q.all('SELECT * FROM probes WHERE report=?', number);
  expect(indexes.length === items.size && indexes.every(position => {
    const item = items.get(position.link);
    return item && item.observed === position.observed && item.sequence === position.sequence &&
      row.station === position.station;
  }), 'report-index', 'Stored index differs from the signed report');
  return { ...proof, items, number, received: row.received };
}

export function inspectReport(q, net, reference) {
  const row = q.get('SELECT number FROM reports WHERE digest=?', fingerprint(reference, 'report digest'));
  expect(row, 'report-missing', 'Signed report is not recorded');
  const verified = loadReport(q, net, row.number);
  return { number: row.number, digest: verified.digest, received: verified.received, packet: verified.packet };
}

export function latestReport(q) {
  return q.get('SELECT coalesce(max(number),0) AS max FROM reports').max;
}

export function healthAt(q, net, period, through) {
  const records = q.all(`SELECT * FROM probes WHERE observed>=? AND observed<=? AND report<=?
    ORDER BY link,station,sequence LIMIT ?`, period.from, period.through, through, MAX_ROWS + 1);
  expect(records.length <= MAX_ROWS, 'observation-volume', 'Choose a narrower observation period');
  const packets = new Map();
  const selected = records.map(row => {
    if (!packets.has(row.report)) packets.set(row.report, loadReport(q, net, row.report));
    const packet = packets.get(row.report);
    return { station: packet.body.station, batch: packet.digest, item: packet.items.get(row.link) };
  });
  return assess(net, period, selected);
}

export function currentHealth(q, net, now, watermark = latestReport(q)) {
  const period = range(Math.max(0, now - DEFAULT_WINDOW), now, now);
  return healthAt(q, net, period, watermark);
}
