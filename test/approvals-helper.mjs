import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(join(tmpdir(), 'lba-approvals-'));
try {
  for (const dir of ['scripts', 'test/helpers', 'test/approvals']) mkdirSync(join(temp, dir), { recursive: true });
  for (const file of ['scripts/approve.mjs', 'test/helpers/approvals.mjs']) copyFileSync(join(root, file), join(temp, file));
  const { encodeJson, replacePlaceholders, verifyApproval } = await import(pathToFileURL(join(temp, 'test/helpers/approvals.mjs')));
  const approved = (name, ext = 'json') => join(temp, 'test/approvals', `${name}.approved.${ext}`);
  const received = (name, ext = 'json') => join(temp, 'test/approvals', `${name}.received.${ext}`);
  const run = (args = [], env = {}) => spawnSync(process.execPath, [join(temp, 'scripts/approve.mjs'), ...args], {
    encoding: 'utf8', env: { ...process.env, CI: '', ...env },
  });

  assert.equal(encodeJson({ z: [-0, NaN, Infinity, -Infinity, 12n], a: { 10: 1, 2: 2 } }),
    '{\n  "a": {\n    "10": 1,\n    "2": 2\n  },\n  "z": [\n    "-0",\n    "NaN",\n    "Infinity",\n    "-Infinity",\n    "12"\n  ]\n}\n');
  const replacements = new Map([['/synthetic/work', '<work>'], ['synthetic-user', '<user>'], ['synthetic-host', '<host>'], ['2026-01-01T00:00:00Z', '<now>']]);
  assert.deepEqual(replacePlaceholders({ path: '/synthetic/work', user: 'synthetic-user', host: 'synthetic-host', time: '2026-01-01T00:00:00Z', other: '/synthetic/work/other' }, replacements),
    { path: '<work>', user: '<user>', host: '<host>', time: '<now>', other: '/synthetic/work/other' });
  assert.throws(() => verifyApproval('../escape', {}), /approval name/);
  assert.throws(() => verifyApproval('sample', {}, { kind: 'bad' }), /unknown approval kind/);
  assert.throws(() => verifyApproval('sample', {}, { kind: 'text' }), /requires a string/);
  assert.throws(() => verifyApproval('sample', { b: 2 }), /baseline missing; first difference at line 1/);
  assert.equal(readFileSync(received('sample'), 'utf8'), '{\n  "b": 2\n}\n');
  assert.match(run().stdout, /sample\.received\.json/);
  assert.equal(existsSync(approved('sample')), false);
  assert.notEqual(run(['sample'], { CI: 'true' }).status, 0);
  assert.notEqual(run(['sample', 'missing']).status, 0);
  assert.equal(existsSync(approved('sample')), false);
  assert.equal(run(['sample']).status, 0);
  assert.equal(existsSync(received('sample')), false);
  assert.throws(() => verifyApproval('sample', { b: 3 }), /first difference at line 2\napproved:   "b": 2\nreceived:   "b": 3/);
  verifyApproval('sample', { b: 2 });
  assert.equal(existsSync(received('sample')), false);
  writeFileSync(approved('text', 'txt'), 'one\ntwo\n');
  verifyApproval('text', 'one\r\ntwo\r', { kind: 'text' });
  assert.throws(() => verifyApproval('text', 'one\r\nthree', { kind: 'text' }), /first difference at line 2/);
  assert.equal(readFileSync(received('text', 'txt'), 'utf8'), 'one\nthree\n');
  verifyApproval('text', 'one\ntwo', { kind: 'text' });
  assert.equal(existsSync(received('text', 'txt')), false);
  console.log('approval harness: PASS');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
