#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { checkpoint } from '../desk/checkpoint.js';
import { createBoard, openBoard } from '../desk/board.js';
import { exact, expect, parse, RuleError } from '../model/value.js';

const MAX_FILE = 2_000_000;
const USAGE = 'Usage: node bin/desk.js init <database> <request.json> | run <database> <request.json> | checkpoint <database> <request.json>';

function requestFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    expect(stat.isFile() && stat.size <= MAX_FILE, 'input-file', 'Request must be a bounded regular JSON file');
    const chunks = [];
    const buffer = Buffer.alloc(8192);
    let size = 0;
    for (let count; (count = readSync(fd, buffer)) > 0;) {
      size += count;
      expect(size <= MAX_FILE, 'input-file', 'Request file grew past its size limit');
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    let value;
    try {
      value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      throw new RuleError('input-encoding', 'Request must use valid UTF-8');
    }
    return parse(value, 'input request');
  } finally {
    closeSync(fd);
  }
}

function run(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(USAGE + '\n');
    return;
  }
  const [command, path, input] = args;
  expect(args.length === 3 && ['init', 'run', 'checkpoint'].includes(command), 'usage', USAGE);
  const raw = requestFile(input);
  if (command === 'init') {
    exact(raw, ['at', 'network'], 'initialization request');
    return createBoard(path, raw.network, raw.at);
  }
  if (command === 'checkpoint') {
    exact(raw, ['destination', 'head'], 'checkpoint request');
    expect(typeof raw.destination === 'string' && raw.destination.length > 0, 'checkpoint-target', 'Choose a destination path');
    return checkpoint(path, raw.destination, raw.head);
  }
  const board = openBoard(path);
  try {
    return board.execute(raw);
  } finally {
    board.close();
  }
}

try {
  const result = run(process.argv.slice(2));
  if (result !== undefined) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} catch (error) {
  const known = error instanceof RuleError;
  const code = known ? error.code : error.code ?? 'unexpected';
  process.stderr.write(JSON.stringify({ code, message: error.message }) + '\n');
  process.exitCode = known ? 2 : 1;
}
