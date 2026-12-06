import { createPublicKey } from 'node:crypto';
import { binary, digest, entries, exact, expect, integer, name, order, unique } from './value.js';

function station(raw) {
  exact(raw, ['id', 'zone', 'key'], 'station');
  const id = name(raw.id, 'station');
  const zone = name(raw.zone, 'station zone');
  const key = binary(raw.key, 44, 'station recording key');
  let publicKey;
  try {
    publicKey = createPublicKey({ key, format: 'der', type: 'spki' });
  } catch {
    expect(false, 'key', 'Station public key is invalid');
  }
  expect(publicKey.asymmetricKeyType === 'ed25519' && publicKey.export({ format: 'der', type: 'spki' }).equals(key),
    'key', 'Expected canonical Ed25519 public key');
  return { id, zone, key: raw.key, publicKey };
}

function link(raw, stations) {
  exact(raw, ['id', 'ends', 'capacity', 'failure'], 'link');
  const ends = unique(entries(raw.ends, 2, 2, 'link endpoints').map(item => name(item, 'endpoint')),
    item => item, 'endpoints').sort(order);
  expect(ends.every(item => stations.has(item)), 'link-end', 'Link has an unregistered endpoint');
  return {
    id: name(raw.id, 'link'), ends,
    capacity: integer(raw.capacity, 1, 64, 'link capacity'), failure: name(raw.failure, 'failure domain'),
  };
}

function lane(raw, stations) {
  exact(raw, ['id', 'from', 'to', 'units', 'maxDelay', 'maxHops', 'viaZones'], 'required call lane');
  const from = name(raw.from, 'calling station');
  const to = name(raw.to, 'receiving station');
  expect(stations.has(from) && stations.has(to) && from !== to, 'lane-end', 'Call lane needs different registered endpoints');
  const validZones = new Set([...stations.values()].map(station => station.zone));
  const viaZones = unique(entries(raw.viaZones, 1, validZones.size, 'allowed relay zones')
    .map(item => name(item, 'relay zone')), item => item, 'relay zones').sort(order);
  expect(viaZones.every(zone => validZones.has(zone)), 'lane-zone', 'Call lane contains an unknown relay zone');
  return {
    id: name(raw.id, 'lane'), from, to, viaZones,
    units: integer(raw.units, 1, 16, 'reserved units'),
    maxDelay: integer(raw.maxDelay, 1, 60_000, 'maximum path delay'),
    maxHops: integer(raw.maxHops, 1, 7, 'maximum link count'),
  };
}

function byId(values) {
  return new Map(values.map(item => [item.id, item]));
}

function sorted(values, label) {
  return unique(values, item => item.id, label).sort((a, b) => order(a.id, b.id));
}

export function network(raw) {
  exact(raw, ['version', 'exercise', 'stations', 'links', 'lanes'], 'exercise network');
  expect(raw.version === 1, 'version', 'Unknown exercise network version');
  const peers = sorted(entries(raw.stations, 2, 18, 'stations').map(station), 'stations');
  unique(peers, item => item.key, 'station keys');
  const stations = byId(peers);
  const links = sorted(entries(raw.links, 1, 80, 'links').map(item => link(item, stations)), 'links');
  unique(links, item => item.ends.join('/'), 'station pairs');
  const lanes = sorted(entries(raw.lanes, 1, 8, 'lanes').map(item => lane(item, stations)), 'lanes');
  const known = new Set(links.flatMap(item => item.ends));
  expect(lanes.every(item => known.has(item.from) && known.has(item.to)), 'lane-isolated', 'A required endpoint has no links');
  const document = {
    version: 1, exercise: name(raw.exercise, 'exercise'),
    stations: peers.map(({ id, zone, key }) => ({ id, zone, key })), links, lanes,
  };
  return { document, digest: digest(document), stations, links: byId(links), lanes: byId(lanes) };
}
