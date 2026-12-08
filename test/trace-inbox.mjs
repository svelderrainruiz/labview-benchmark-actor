// T-141: synthetic planning/metadata only. No native collector or ownership guarantee is claimed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildLaunchCapture } from '../experiments/mprr-capture-ring/launch-capture.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { assertTraceInboxEmpty, planTraceInbox, traceInboxManifest, sameTraceInboxManifest } = require('../out/traceInbox.js');
const { captureOffsetAtBoundary, captureOffsetPair, readCaptureOffsets } = require('../out/captureOffsets.js');
const { assembleCaptureFromDir } = require('../out/captureAssemble.js');
const { captureUtcOffset } = require('../out/traceCheck.js');
const digest = (data) => createHash('sha256').update(data).digest('hex');
const manifest = (files) => planTraceInbox(Object.keys(files)).map((file) => ({
  ...file, bytes: files[file.name].length, sha256: digest(files[file.name]),
}));
const refuses = (fn, code) => assert.throws(fn, (error) => error.code === code);
const base = ['dett.txt', 'niiotrace.xml'];

test('single, many and short-last plans preserve exact names, ordering and binary digest evidence', () => {
  for (const parts of [0, 1, 10]) {
    const files = { 'DETT.txt': Buffer.from([255, 0, 9, 13, 10]), 'NIIoTrace.xml': Buffer.from('<base/>\r\n') };
    for (let part = parts; part >= 1; part -= 1) {
      files[`niiotrace.${String(part).padStart(6, '0')}.XML`] = part === parts ? Buffer.from([1]) : Buffer.alloc(507001, part);
    }
    const planned = planTraceInbox(['notes.txt', 'notes.xml', 'notes.csv', ...Object.keys(files)]);
    assert.deepEqual(planned.map((file) => file.name), ['DETT.txt', 'NIIoTrace.xml',
      ...Array.from({ length: parts }, (_, index) => `niiotrace.${String(index + 1).padStart(6, '0')}.XML`)]);
    const receipt = traceInboxManifest(manifest(files).reverse());
    for (const file of receipt) {
      assert.equal(file.bytes, files[file.name].length);
      assert.equal(file.sha256, digest(files[file.name]));
    }
    if (parts) assert.equal(receipt.at(-1).bytes, 1, 'no minimum split size or short-last truncation');
    assert.equal(sameTraceInboxManifest(receipt, manifest(files)), true);
  }
});

test('arming refuses all prior trace members, including an orphan stale tail, without requiring a full set', () => {
  assertTraceInboxEmpty(['notes.txt', 'unrelated.xml']);
  for (const stale of ['dett.txt', 'niiotrace.xml', 'niiotrace.000010.xml']) {
    const names = [stale, 'notes.txt'];
    refuses(() => assertTraceInboxEmpty(names), 'stale');
    assert.deepEqual(names, [stale, 'notes.txt']);
  }
});

test('missing, gaps, ambiguous and malformed families fail rather than importing a prefix', () => {
  for (const names of [[], ['dett.txt'], ['niiotrace.xml'], ['dett.txt', 'niiotrace.000001.xml']]) {
    refuses(() => planTraceInbox(names), 'missing');
  }
  assert.throws(() => planTraceInbox([...base, 'niiotrace.000001.xml', 'niiotrace.000003.xml']), /Missing part 000002/);
  for (const name of ['niiotrace.000000.xml', 'niiotrace.1.xml', 'niiotrace.0000001.xml', 'niiotrace.bad.xml',
    'other.000001.xml', 'other.det', 'other.nitrace', 'dett.csv', 'niiotrace.csv']) {
    refuses(() => planTraceInbox([...base, name]), 'competing-set');
  }
  for (const name of ['DETT.TXT', 'NIIOTrace.XML']) refuses(() => planTraceInbox([...base, name]), 'duplicate');
  for (const name of ['..', 'dett.txt:stream', '..\\dett.txt', 'sub/dett.txt', 'niiotrace.xml.', 'dett.txt ', '\0']) {
    refuses(() => planTraceInbox([...base, name]), 'invalid-name');
  }
});

test('manifest comparison detects late rollover, changed bytes/lengths and name differences; exact retry is equal', () => {
  const files = { 'dett.txt': Buffer.from('synthetic'), 'niiotrace.xml': Buffer.from('<a/>') };
  const before = manifest(files);
  assert.equal(sameTraceInboxManifest(before, JSON.parse(JSON.stringify(before))), true);
  for (const changed of [
    { ...files, 'niiotrace.000001.xml': Buffer.from('<b/>') },
    { ...files, 'niiotrace.xml': Buffer.from('<b/>') },
    { ...files, 'niiotrace.xml': Buffer.from('<long/>') },
    { 'DETT.txt': files['dett.txt'], 'niiotrace.xml': files['niiotrace.xml'] },
  ]) assert.equal(sameTraceInboxManifest(before, manifest(changed)), false);
  for (const patch of [{ bytes: 0 }, { bytes: -1 }, { bytes: 0.1 }, { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { sha256: 'not a digest' }, { kind: 'iotrace' }, { sequence: 1 }]) {
    refuses(() => traceInboxManifest([{ ...before[0], ...patch }, before[1]]), 'invalid-digest');
  }
  refuses(() => traceInboxManifest([...before, { ...before[0], name: 'notes.txt' }]), 'invalid-digest');
});

test('boundary hooks observe capture clock only on Windows and retain a changed offset as evidence', () => {
  const clock = (minutes) => ({ getTimezoneOffset: () => -minutes });
  assert.equal(captureOffsetAtBoundary('win32', clock(345)), 345);
  assert.deepEqual(captureOffsetPair(345, 300), { utcOffsetMinutes: 345, stopUtcOffsetMinutes: 300 });
  assert.equal(captureOffsetAtBoundary('linux', { getTimezoneOffset: () => assert.fail('Linux clock not read') }), undefined);
  assert.equal(captureOffsetPair(undefined, undefined), undefined);
  assert.equal(readCaptureOffsets({}), undefined);
  for (const pair of [[undefined, 60], [60, undefined], [60.5, 60], [60, 841], [NaN, 0]]) {
    assert.throws(() => captureOffsetPair(...pair), /UTC offsets/);
  }
  assert.throws(() => captureOffsetAtBoundary('win32', clock(NaN)), /invalid UTC offset/);
});

test('capture-meta and the real builder preserve both offsets, reject partial pairs and retain legacy/Linux omission', () => {
  const work = join(root, '.validation');
  mkdirSync(work, { recursive: true });
  const directory = mkdtempSync(join(work, 'trace-offsets-'));
  try {
    writeFileSync(join(directory, 'frame-00001.png'), Buffer.from('synthetic frame'));
    for (const offsets of [{ utcOffsetMinutes: 345, stopUtcOffsetMinutes: 300 }, {}]) {
      const meta = { workload: 'labview-launch', plane: 'WIN', source: 'ffmpeg-gdigrab', ...offsets };
      writeFileSync(join(directory, 'capture-meta.json'), JSON.stringify(meta));
      const record = assembleCaptureFromDir(directory, { buildLaunchCapture });
      assert.deepEqual(readCaptureOffsets(record.meta), readCaptureOffsets(meta));
      assert.deepEqual(JSON.parse(readFileSync(join(directory, 'capture.json'), 'utf8')).meta, record.meta);
    }
    const linux = { workload: 'labview-launch', plane: 'LINUX', source: 'ffmpeg-x11grab' };
    writeFileSync(join(directory, 'capture-meta.json'), JSON.stringify(linux));
    assert.equal(readCaptureOffsets(assembleCaptureFromDir(directory, { buildLaunchCapture }).meta), undefined);
    for (const fields of [{ utcOffsetMinutes: 60 }, { stopUtcOffsetMinutes: 60 }]) {
      writeFileSync(join(directory, 'capture-meta.json'), JSON.stringify({ ...linux, ...fields }));
      assert.throws(() => assembleCaptureFromDir(directory, { buildLaunchCapture }), /two integer/);
    }
    for (const fields of [{ utcOffsetMinutes: 345, stopUtcOffsetMinutes: 345 }, {}]) {
      writeFileSync(join(directory, 'capture.json'), JSON.stringify({ startMs: 1, meta: fields }));
      const previous = Date.prototype.getTimezoneOffset;
      try {
        Date.prototype.getTimezoneOffset = () => assert.fail('review-host timezone must not be read');
        assert.equal(captureUtcOffset(directory), fields.utcOffsetMinutes === undefined ? undefined : '+05:45');
      } finally {
        Date.prototype.getTimezoneOffset = previous;
      }
    }
    for (const fields of [{ utcOffsetMinutes: 60 }, { stopUtcOffsetMinutes: 60 },
      { utcOffsetMinutes: 60, stopUtcOffsetMinutes: 120 }, { utcOffsetMinutes: null, stopUtcOffsetMinutes: null },
      { utcOffsetMinutes: '60', stopUtcOffsetMinutes: 60 }, { utcOffsetMinutes: 1.5, stopUtcOffsetMinutes: 1.5 },
      { utcOffsetMinutes: 841, stopUtcOffsetMinutes: 841 }]) {
      writeFileSync(join(directory, 'capture.json'), JSON.stringify({ meta: fields }));
      assert.throws(() => captureUtcOffset(directory), /UTC offset/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
