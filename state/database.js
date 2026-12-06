import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, timestamp } from '../model/value.js';

const SCHEMA_ID = 0x50434C31;
const VERSION = 1;
const TABLES = `
CREATE TABLE board (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  configuration TEXT NOT NULL,
  network TEXT NOT NULL,
  clock INTEGER NOT NULL,
  active TEXT REFERENCES plans(digest)
) STRICT;
CREATE TABLE reports (
  number INTEGER PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  station TEXT NOT NULL,
  batch TEXT NOT NULL,
  issued INTEGER NOT NULL,
  received INTEGER NOT NULL,
  packet TEXT NOT NULL,
  UNIQUE(station,batch)
) STRICT;
CREATE TABLE probes (
  station TEXT NOT NULL,
  link TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence>0),
  observed INTEGER NOT NULL,
  report INTEGER NOT NULL REFERENCES reports(number),
  PRIMARY KEY(station,link,sequence),
  UNIQUE(report,link)
) STRICT;
CREATE INDEX probe_window ON probes(observed,report);
CREATE INDEX report_probes ON probes(report);
CREATE TABLE plans (
  digest TEXT PRIMARY KEY,
  since INTEGER NOT NULL,
  until INTEGER NOT NULL,
  through_report INTEGER NOT NULL,
  created INTEGER NOT NULL,
  document TEXT NOT NULL
) STRICT;
CREATE TABLE releases (
  number INTEGER PRIMARY KEY,
  plan TEXT NOT NULL UNIQUE REFERENCES plans(digest),
  previous TEXT REFERENCES plans(digest),
  operator TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  plan TEXT NOT NULL REFERENCES plans(digest),
  status TEXT NOT NULL CHECK(status IN ('open','received','cancelled')),
  mode TEXT NOT NULL CHECK(mode IN ('primary','backup')),
  generation INTEGER NOT NULL,
  started INTEGER NOT NULL,
  changed INTEGER NOT NULL,
  ended INTEGER,
  actor TEXT NOT NULL,
  receipt TEXT,
  CHECK ((status='open')=(ended IS NULL)),
  CHECK ((status='received')=(receipt IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_open_call ON calls(lane) WHERE status='open';
CREATE TABLE moves (
  call TEXT NOT NULL REFERENCES calls(id),
  generation INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('primary','backup')),
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  occurred INTEGER NOT NULL,
  operator TEXT NOT NULL,
  PRIMARY KEY(call,generation)
) STRICT;
CREATE TABLE audit (
  number INTEGER PRIMARY KEY,
  occurred INTEGER NOT NULL,
  kind TEXT NOT NULL,
  reference TEXT NOT NULL,
  facts TEXT NOT NULL,
  previous TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE
) STRICT;
`;

function connect(path) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function adapter(db) {
  const cache = new Map();
  function statement(sql) {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  }
  const q = {
    get: (sql, ...args) => statement(sql).get(...args),
    all: (sql, ...args) => statement(sql).all(...args),
    run: (sql, ...args) => statement(sql).run(...args),
  };
  function transaction(command, work) {
    db.exec(command);
    try {
      const answer = work(q);
      db.exec('COMMIT');
      return answer;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    read: work => transaction('BEGIN', work),
    initialize: work => transaction('BEGIN IMMEDIATE', work),
    write(at, work) {
      timestamp(at, 'operation time');
      return transaction('BEGIN IMMEDIATE', query => {
        const before = board(query);
        expect(at >= before.clock, 'clock-regressed', 'Mutation cannot precede the most recent transaction');
        const output = work(query, before);
        query.run('UPDATE board SET clock=? WHERE singleton=1', at);
        return output;
      });
    },
    close: () => db.close(),
  };
}

export function board(q) {
  const row = q.get('SELECT * FROM board WHERE singleton=1');
  expect(row, 'database-board', 'Exercise board has not been initialized');
  return row;
}

export function createDatabase(path, seed) {
  closeSync(openSync(path, 'wx', 0o600));
  const db = connect(path);
  const store = adapter(db);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    return store.initialize(q => {
      db.exec(`PRAGMA application_id=${SCHEMA_ID}; PRAGMA user_version=${VERSION}; ${TABLES}`);
      return seed(q);
    });
  } finally {
    store.close();
  }
}

export function openDatabase(path) {
  closeSync(openSync(path, 'r+'));
  const db = connect(path);
  try {
    expect(db.prepare('PRAGMA application_id').get().application_id === SCHEMA_ID &&
      db.prepare('PRAGMA user_version').get().user_version === VERSION, 'database-version', 'Unsupported exercise database');
    return adapter(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export function copyDatabase(path, destination) {
  closeSync(openSync(path, 'r'));
  const db = connect(path);
  try {
    expect(db.prepare('PRAGMA application_id').get().application_id === SCHEMA_ID &&
      db.prepare('PRAGMA user_version').get().user_version === VERSION, 'database-version', 'Unsupported exercise database');
    db.prepare('VACUUM main INTO ?').run(destination);
  } finally {
    db.close();
  }
}
