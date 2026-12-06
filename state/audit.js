import { digest, expect, fingerprint, integer, parse, stable } from '../model/value.js';

const ROOT = '0'.repeat(64);

function seal(row) {
  return digest(['patrol-network.audit.v1', row.number, row.occurred, row.kind, row.reference, row.facts, row.previous]);
}

export function append(q, at, kind, reference, facts) {
  const tail = q.get('SELECT number,digest FROM audit ORDER BY number DESC LIMIT 1');
  const row = {
    number: (tail?.number ?? 0) + 1, occurred: at, kind, reference,
    facts: stable(facts), previous: tail?.digest ?? ROOT,
  };
  q.run('INSERT INTO audit VALUES (?,?,?,?,?,?,?)', row.number, at, kind, reference, row.facts, row.previous, seal(row));
}

function rows(q, after, limit) {
  return q.all('SELECT * FROM audit WHERE number>? ORDER BY number LIMIT ?', after, limit);
}

export function page(q, after, limit) {
  integer(after, 0, Number.MAX_SAFE_INTEGER, 'audit cursor');
  integer(limit, 1, 128, 'audit page size');
  const results = rows(q, after, limit + 1);
  const hasMore = results.length > limit;
  if (hasMore) results.pop();
  return { items: results.map(row => ({ ...row, facts: parse(row.facts, 'audit facts') })),
    next: results.at(-1)?.number ?? after, hasMore };
}

export function verifyAudit(q, anchor, visit) {
  if (anchor !== null) fingerprint(anchor, 'audit head');
  let number = 0;
  let previous = ROOT;
  let at = 0;
  while (true) {
    const list = rows(q, number, 64);
    if (!list.length) break;
    for (const row of list) {
      expect(row.number === number + 1 && row.occurred >= at && row.previous === previous &&
        row.digest === seal(row), 'audit-integrity', 'Audit does not extend its verified history');
      visit({ ...row, facts: parse(row.facts, 'audit facts') });
      number = row.number;
      previous = row.digest;
      at = row.occurred;
    }
  }
  expect(anchor === null || anchor === previous, 'audit-head', 'Audit differs from the independent head');
  return { events: number, head: previous };
}
