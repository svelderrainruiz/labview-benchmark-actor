import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'approvals');

export function approvalName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new TypeError('approval name must contain only letters, digits, underscores and hyphens');
  }
  return name;
}

export function replacePlaceholders(value, replacements) {
  if (typeof value === 'string') return replacements.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => replacePlaceholders(item, replacements));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replacePlaceholders(item, replacements)]));
  }
  return value;
}

function encode(value, depth = 0) {
  if (typeof value === 'number' && (Object.is(value, -0) || !Number.isFinite(value))) {
    return JSON.stringify(Object.is(value, -0) ? '-0' : String(value));
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError('unsupported approval value');
    return encoded;
  }
  const indent = '  '.repeat(depth);
  const childIndent = '  '.repeat(depth + 1);
  const entries = Array.isArray(value)
    ? Array.from(value, (item) => encode(item, depth + 1))
    : Object.keys(value).sort().map((key) => `${JSON.stringify(key)}: ${encode(value[key], depth + 1)}`);
  if (!entries.length) return Array.isArray(value) ? '[]' : '{}';
  return `${Array.isArray(value) ? '[' : '{'}\n${childIndent}${entries.join(`,\n${childIndent}`)}\n${indent}${Array.isArray(value) ? ']' : '}'}`;
}

export function encodeJson(value) {
  return `${encode(value)}\n`;
}

export function verifyApproval(name, value, { kind = 'json' } = {}) {
  approvalName(name);
  if (kind !== 'json' && kind !== 'text') throw new TypeError(`unknown approval kind: ${kind}`);
  if (kind === 'text' && typeof value !== 'string') throw new TypeError('text approval requires a string');
  const ext = kind === 'json' ? 'json' : 'txt';
  const approved = join(directory, `${name}.approved.${ext}`);
  const received = join(directory, `${name}.received.${ext}`);
  const text = kind === 'json' ? encodeJson(value) : value.replace(/\r\n?/g, '\n').replace(/\n?$/, '\n');
  const expected = existsSync(approved) ? readFileSync(approved, 'utf8') : null;
  if (expected === text) {
    rmSync(received, { force: true });
    return;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(received, text, 'utf8');
  const expectedLines = expected?.split('\n') ?? [];
  const actualLines = text.split('\n');
  let line = 0;
  while (line < expectedLines.length && line < actualLines.length && expectedLines[line] === actualLines[line]) line += 1;
  assert.fail(`${name}: ${expected === null ? 'baseline missing; ' : ''}first difference at line ${line + 1}\napproved: ${expectedLines[line] ?? '<EOF>'}\nreceived: ${actualLines[line] ?? '<EOF>'}`);
}
