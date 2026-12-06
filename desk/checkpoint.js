import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, fingerprint, RuleError } from '../model/value.js';
import { copyDatabase } from '../state/database.js';
import { openBoard } from './board.js';

function syncPath(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function verify(path, head) {
  const board = openBoard(path);
  try {
    return board.execute({ operation: 'verify', head });
  } finally {
    board.close();
  }
}

function sameCheckpoint(path, head) {
  try {
    const stat = lstatSync(path);
    expect(stat.isFile() && !stat.isSymbolicLink(), 'checkpoint-conflict', 'Checkpoint destination is occupied');
    return verify(path, head);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new RuleError('checkpoint-conflict', 'Existing checkpoint differs from the requested audit head');
  }
}

export function checkpoint(source, destination, head) {
  fingerprint(head, 'checkpoint audit head');
  const original = resolve(source);
  const target = resolve(destination);
  expect(original !== target && !target.endsWith('-wal') && !target.endsWith('-shm'),
    'checkpoint-target', 'Use a separate path for the checkpoint');
  const prior = sameCheckpoint(target, head);
  if (prior) return { file: basename(target), ...prior, duplicate: true };

  const folder = dirname(target);
  const staging = mkdtempSync(join(folder, '.patrol-copy-'));
  const candidate = join(staging, 'copy.sqlite');
  try {
    copyDatabase(original, candidate);
    chmodSync(candidate, 0o600);
    const proof = verify(candidate, head);
    syncPath(candidate);
    try {
      linkSync(candidate, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const concurrent = sameCheckpoint(target, head);
      expect(concurrent, 'checkpoint-conflict', 'Checkpoint destination changed during publication');
      return { file: basename(target), ...concurrent, duplicate: true };
    }
    syncPath(folder);
    return { file: basename(target), ...proof, duplicate: false };
  } finally {
    rmSync(staging, { recursive: true });
  }
}
