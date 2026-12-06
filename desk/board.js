import { network } from '../model/network.js';
import { exact, expect, parse, stable, timestamp } from '../model/value.js';
import { append } from '../state/audit.js';
import { board, createDatabase, openDatabase } from '../state/database.js';
import { cancel, receive, start, switchRoute } from './calls.js';
import { importReport, inspectReport } from './observations.js';
import { verifyBoard } from './reconcile.js';
import { activate, preview, propose, readPlan, reproduce } from './release.js';
import { boardStatus, detail, explain, history, observationView } from './view.js';

export function createBoard(path, raw, at) {
  const net = network(raw);
  timestamp(at, 'initial time');
  return createDatabase(path, q => {
    q.run('INSERT INTO board VALUES (1,?,?,?,NULL)', stable(net.document), net.digest, at);
    append(q, at, 'created', net.digest, { exercise: net.document.exercise });
    return { network: net.digest, exercise: net.document.exercise, clock: at };
  });
}

const mutations = {
  report: {
    fields: ['packet'],
    run: (q, net, before, r) => importReport(q, net, r.packet, r.at),
  },
  propose: {
    fields: ['from', 'through', 'operator'],
    run: (q, net, before, r) => propose(q, net, r.from, r.through, r.at, r.operator),
  },
  activate: {
    fields: ['plan', 'previous', 'operator'],
    run: (q, net, before, r) => activate(q, net, before, r.plan, r.previous, r.at, r.operator),
  },
  start: {
    fields: ['id', 'lane', 'operator'],
    run: (q, net, before, r) => start(q, net, before, r.id, r.lane, r.at, r.operator),
  },
  switch: {
    fields: ['id', 'generation', 'operator'],
    run: (q, net, before, r) => switchRoute(q, net, r.id, r.generation, r.at, r.operator),
  },
  receive: {
    fields: ['packet'],
    run: (q, net, before, r) => receive(q, net, r.packet, r.at),
  },
  cancel: {
    fields: ['id', 'generation', 'operator', 'reason'],
    run: (q, net, before, r) => cancel(q, r.id, r.generation, r.at, r.operator, r.reason),
  },
};

const queries = {
  status: { fields: ['at'], run: (q, net, before, r) => boardStatus(q, net, before, r.at) },
  observations: {
    fields: ['from', 'through', 'watermark'],
    run: (q, net, before, r) => observationView(q, net, before, r.from, r.through, r.watermark),
  },
  recording: { fields: ['digest'], run: (q, net, before, r) => inspectReport(q, net, r.digest) },
  plan: { fields: ['digest'], run: (q, net, before, r) => readPlan(q, net, r.digest) },
  preview: {
    fields: ['digest', 'at'],
    run(q, net, before, r) {
      timestamp(r.at, 'preview time');
      expect(r.at >= before.clock, 'view-clock', 'Preview cannot precede the current transaction');
      return preview(q, net, before, r.digest, r.at);
    },
  },
  replay: { fields: ['digest'], run: (q, net, before, r) => reproduce(q, net, r.digest) },
  call: { fields: ['id'], run: (q, net, before, r) => detail(q, net, r.id) },
  explain: {
    fields: ['id', 'at'],
    run(q, net, before, r) {
      timestamp(r.at, 'explanation time');
      expect(r.at >= before.clock, 'view-clock', 'Explanation cannot precede the current transaction');
      return explain(q, net, r.id, r.at);
    },
  },
  audit: { fields: ['after', 'limit'], run: (q, net, before, r) => history(q, r.after, r.limit) },
  verify: { fields: ['head'], run: (q, net, before, r) => verifyBoard(q, net, before, r.head) },
};

export function openBoard(path) {
  const db = openDatabase(path);
  function execute(request) {
    expect(request && typeof request === 'object', 'request', 'Expected an exercise request');
    const operation = request.operation;
    expect(typeof operation === 'string', 'operation', 'Select an exercise operation');
    const mutation = Object.hasOwn(mutations, operation);
    expect(mutation || Object.hasOwn(queries, operation), 'operation', 'Unknown exercise operation');
    const handler = mutation ? mutations[operation] : queries[operation];
    const fields = mutation ? ['operation', 'at', ...handler.fields] : ['operation', ...handler.fields];
    exact(request, fields, operation + ' request');
    const apply = (q, before = board(q)) => {
      const net = network(parse(before.configuration, 'stored network'));
      expect(net.digest === before.network, 'network-integrity', 'Network identity differs from its configuration');
      return handler.run(q, net, before, request);
    };
    return mutation ? db.write(request.at, apply) : db.read(apply);
  }
  return { execute, close: db.close };
}
