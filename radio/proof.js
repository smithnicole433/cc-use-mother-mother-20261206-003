import { sign, verify } from 'node:crypto';
import { binary, digest, entries, exact, expect, fingerprint, integer, name, order, stable, timestamp, unique } from '../model/value.js';

const DOMAIN = 'patrol-network.link-report.v1';
const RECEIPT_DOMAIN = 'patrol-network.call-receipt.v1';
const MAX_AGE = 15 * 60_000;
export const SKEW = 1500;

function reading(raw) {
  exact(raw, ['link', 'sequence', 'observed', 'available', 'delay'], 'link reading');
  const available = integer(raw.available, 0, 64, 'observed availability');
  const delay = integer(raw.delay, 0, 60_000, 'observed delay');
  expect((available === 0) === (delay === 0), 'reading', 'Offline reports have no transmission delay');
  return {
    link: name(raw.link, 'link'), sequence: integer(raw.sequence, 1, Number.MAX_SAFE_INTEGER, 'reading sequence'),
    observed: timestamp(raw.observed, 'observed at'), available, delay,
  };
}

function report(raw) {
  exact(raw, ['version', 'network', 'station', 'batch', 'issued', 'readings'], 'report');
  expect(raw.version === 1, 'version', 'Unknown recording version');
  const readings = unique(entries(raw.readings, 1, 80, 'readings').map(reading), item => item.link, 'reported links')
    .sort((a, b) => order(a.link, b.link));
  return {
    version: 1, network: fingerprint(raw.network, 'network digest'), station: name(raw.station, 'station'),
    batch: name(raw.batch, 'batch'), issued: timestamp(raw.issued, 'report issue time'), readings,
  };
}

function receipt(raw) {
  exact(raw, ['version', 'network', 'call', 'destination', 'generation', 'plan', 'path', 'observed'], 'call receipt');
  expect(raw.version === 1, 'version', 'Unknown receipt version');
  return {
    version: 1, network: fingerprint(raw.network, 'network digest'), call: name(raw.call, 'call'),
    destination: name(raw.destination, 'receiving station'),
    generation: integer(raw.generation, 1, Number.MAX_SAFE_INTEGER, 'call generation'),
    plan: fingerprint(raw.plan, 'plan digest'), path: fingerprint(raw.path, 'path digest'),
    observed: timestamp(raw.observed, 'receipt time'),
  };
}

function bytes(domain, body) {
  return Buffer.from(stable([domain, body]));
}

function signed(domain, body, key) {
  expect(key?.type === 'private' && key.asymmetricKeyType === 'ed25519', 'key', 'Expected Ed25519 private key');
  return { body, signature: sign(null, bytes(domain, body), key).toString('base64url') };
}

function verifyRecord(domain, envelope, document, station, net) {
  const peer = net.stations.get(station);
  expect(document.network === net.digest && peer, 'binding', 'Record does not name this network and a trusted station');
  const proof = binary(envelope.signature, 64, 'signature');
  expect(verify(null, bytes(domain, document), peer.publicKey, proof), 'signature', 'Invalid station signature');
  const packet = { body: document, signature: envelope.signature };
  return { packet, body: document, digest: digest(packet) };
}

export function signReport(raw, key) {
  return signed(DOMAIN, report(raw), key);
}

export function verifyReport(envelope, net, now = null) {
  exact(envelope, ['body', 'signature'], 'signed report');
  const body = report(envelope.body);
  const checked = verifyRecord(DOMAIN, envelope, body, body.station, net);
  expect(now === null || body.issued <= now, 'future-report', 'Report has not yet been issued');
  for (const item of body.readings) {
    const edge = net.links.get(item.link);
    expect(edge?.ends.includes(body.station), 'station-scope', 'Only a direct endpoint may report this link');
    expect(item.available <= edge.capacity, 'link-capacity', 'Reported units exceed registered link capacity');
    expect(item.observed <= body.issued && body.issued - item.observed <= MAX_AGE,
      'observation-age', 'Probe does not belong to the reported observation interval');
  }
  return checked;
}

export function signReceipt(raw, key) {
  return signed(RECEIPT_DOMAIN, receipt(raw), key);
}

export function verifyReceipt(envelope, net) {
  exact(envelope, ['body', 'signature'], 'signed call receipt');
  const body = receipt(envelope.body);
  return verifyRecord(RECEIPT_DOMAIN, envelope, body, body.destination, net);
}
