import { createHash } from 'node:crypto';

export class RuleError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function expect(condition, code, message) {
  if (!condition) throw new RuleError(code, message);
}

export function exact(raw, fields, label) {
  expect(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).length === fields.length && fields.every(key => Object.hasOwn(raw, key)),
  'shape', label + ' must have exactly the specified fields');
  return raw;
}

export function name(raw, label) {
  expect(typeof raw === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(raw), 'identifier', label + ' must be an identifier');
  return raw;
}

export function integer(raw, min, max, label) {
  expect(Number.isSafeInteger(raw) && raw >= min && raw <= max, 'integer', label + ' is outside its range');
  return raw;
}

export function timestamp(raw, label) {
  return integer(raw, 0, 8_640_000_000_000_000, label);
}

export function choice(raw, options, label) {
  expect(options.includes(raw), 'choice', label + ' is unsupported');
  return raw;
}

export function entries(raw, min, max, label) {
  expect(Array.isArray(raw) && raw.length >= min && raw.length <= max, 'array', label + ' has invalid length');
  return raw;
}

export function unique(items, key, label) {
  expect(new Set(items.map(key)).size === items.length, 'duplicate', label + ' must have distinct identifiers');
  return items;
}

export function order(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

export function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort(order).map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function digest(value) {
  return createHash('sha256').update(stable(value)).digest('hex');
}

export function fingerprint(raw, label) {
  expect(typeof raw === 'string' && /^[a-f0-9]{64}$/u.test(raw), 'digest', label + ' must be a SHA-256 digest');
  return raw;
}

export function binary(raw, size, label) {
  expect(typeof raw === 'string' && raw.length === Math.ceil(size * 4 / 3) && /^[a-zA-Z0-9_-]+$/u.test(raw),
    'encoding', label + ' must be canonical base64url');
  const decoded = Buffer.from(raw, 'base64url');
  expect(decoded.length === size && decoded.toString('base64url') === raw, 'encoding', label + ' is malformed');
  return decoded;
}

export function parse(text, label, limit = 2_000_000) {
  expect(typeof text === 'string' && Buffer.byteLength(text) <= limit, 'size', label + ' is too large');
  try {
    return JSON.parse(text);
  } catch {
    throw new RuleError('json', label + ' must be valid JSON');
  }
}
