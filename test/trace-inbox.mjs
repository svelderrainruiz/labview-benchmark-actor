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
const refuses = (fn, code, message) => assert.throws(fn, (error) => error.code === code && (!message || message.test(error.message)));
const plan = (names) => planTraceInbox(names).map(({ name, kind, sequence }) => [name, kind, sequence]);
// Synthetic names in the layout a native guest wrote: a manual NI I/O Trace XML export and a DETT File » Export.
const dett = 'Main Application Instance.txt';
const native = ['Capture.xml', dett];

test('the native any-name layout plans one DETT .txt export and one unsplit NI I/O Trace XML', () => {
  assert.deepEqual(plan(['desktop.ini', ...native]), [[dett, 'dett', 0], ['Capture.xml', 'iotrace', 0]]);
  const files = { 'Capture.xml': Buffer.from('<synthetic/>'), [dett]: Buffer.from('synthetic\t0\r\n') };
  const receipt = traceInboxManifest(manifest(files));
  assert.deepEqual(receipt.map((file) => file.name), [dett, 'Capture.xml']);
  assert.equal(sameTraceInboxManifest(receipt, manifest(files)), true);
});

test('arbitrary-base single, many and short-last families match case-insensitively and keep exact names, order and digests', () => {
  const split = (part) => `${part % 2 ? 'SESSION 7' : 'session 7'}.${String(part).padStart(6, '0')}.${part % 3 ? 'XML' : 'xml'}`;
  for (const parts of [0, 1, 10]) {
    const files = { 'Bench Run 7.TXT': Buffer.from([255, 0, 9, 13, 10]), 'Session 7.Xml': Buffer.from('<base/>\r\n') };
    for (let part = parts; part >= 1; part -= 1) {
      files[split(part)] = part === parts ? Buffer.from([1]) : Buffer.alloc(507001, part);
    }
    const planned = planTraceInbox(['desktop.ini', 'Notes.md', ...Object.keys(files)]);
    assert.deepEqual(planned.map((file) => file.name), ['Bench Run 7.TXT', 'Session 7.Xml',
      ...Array.from({ length: parts }, (_, index) => split(index + 1))]);
    assert.deepEqual(planned.map((file) => file.sequence), [0, ...Array.from({ length: parts + 1 }, (_, index) => index)]);
    const receipt = traceInboxManifest(manifest(files).reverse());
    for (const file of receipt) {
      assert.equal(file.bytes, files[file.name].length);
      assert.equal(file.sha256, digest(files[file.name]));
    }
    if (parts) assert.equal(receipt.at(-1).bytes, 1, 'no minimum split size or short-last truncation');
    assert.equal(sameTraceInboxManifest(receipt, manifest(files)), true);
  }
});

test('the previous fixed names remain one valid DETT export and split family', () => {
  assert.deepEqual(plan(['niiotrace.000002.xml', 'NIIOTRACE.000001.XML', 'niiotrace.xml', 'dett.txt']), [
    ['dett.txt', 'dett', 0], ['niiotrace.xml', 'iotrace', 0],
    ['NIIOTRACE.000001.XML', 'iotrace', 1], ['niiotrace.000002.xml', 'iotrace', 2]]);
});

test('arming refuses any prior candidate of any name, including an orphan stale tail, and ignores unrelated files', () => {
  assertTraceInboxEmpty([]);
  assertTraceInboxEmpty(['desktop.ini', 'Notes.md', 'Capture.xml.bak']);
  for (const stale of [dett, 'Capture.xml', 'Capture.000010.xml', 'dett.txt', 'niiotrace.000010.xml',
    'Old Run.DET', 'old.nitrace', 'Export.csv']) {
    const names = [stale, 'desktop.ini'];
    refuses(() => assertTraceInboxEmpty(names), 'stale');
    assert.deepEqual(names, [stale, 'desktop.ini']);
  }
  refuses(() => assertTraceInboxEmpty(['sub/old.txt']), 'invalid-name');
});

test('DETT needs exactly one .txt export of any name', () => {
  refuses(() => planTraceInbox(['Capture.xml', 'desktop.ini']), 'missing',
    /^In DETT, use File » Export to write the \.txt into the inbox, then retry\.$/);
  refuses(() => planTraceInbox([...native, 'Second Instance.TXT']), 'competing-set', /one DETT \.txt/);
  refuses(() => planTraceInbox(['a.txt', 'b.txt']), 'competing-set');
});

test('NI I/O Trace needs exactly one contiguous XML family: no base, competing families, part 000000 and gaps fail', () => {
  for (const names of [[], [dett]]) refuses(() => planTraceInbox(names), 'missing');
  refuses(() => planTraceInbox([dett]), 'missing', /^Export or save the NI I\/O Trace XML into the inbox, then retry\.$/);
  for (const parts of [['Capture.000001.xml'], ['capture.000002.XML', 'Capture.000001.xml']]) {
    refuses(() => planTraceInbox([dett, ...parts]), 'missing', /^Restore Capture\.xml,/);
  }
  refuses(() => planTraceInbox(['dett.txt', 'niiotrace.000001.xml']), 'missing', /^Restore niiotrace\.xml,/);
  for (const extra of [['Other.xml'], ['niiotrace.xml'], ['Other.000001.xml'], ['Capture.000001.000001.xml'],
    ['Capture.1.xml'], ['Capture.0000001.xml'], ['Capture.bad.xml']]) {
    refuses(() => planTraceInbox([...native, ...extra]), 'competing-set', /one NI I\/O Trace XML family/);
  }
  refuses(() => planTraceInbox([dett, 'x.000001.xml', 'y.000001.xml']), 'competing-set');
  refuses(() => planTraceInbox([...native, 'Capture.000000.xml']), 'competing-set', /000000/);
  refuses(() => planTraceInbox([...native, 'Capture.000001.xml', 'CAPTURE.000003.XML']), 'gap',
    /^Missing part 000002; restore the part and retry\.$/);
  refuses(() => planTraceInbox([...native, 'Capture.000002.xml']), 'gap', /^Missing part 000001;/);
});

test('binary and CSV exports are refused, unrelated files ignored, and names stay exact unique Windows basenames', () => {
  for (const name of ['Capture.det', 'Main Application Instance.DET', 'trace.nitrace', 'Capture.CSV', 'dett.csv']) {
    refuses(() => planTraceInbox([...native, name]), 'competing-set', /\.det, \.nitrace or \.csv/);
  }
  assert.deepEqual(plan([...native, 'desktop.ini', 'Thumbs.db', 'Notes.md', 'Capture.xml.bak', 'dett', 'niiotrace']),
    plan(native));
  for (const name of ['MAIN APPLICATION INSTANCE.TXT', 'capture.XML']) refuses(() => planTraceInbox([...native, name]), 'duplicate');
  refuses(() => planTraceInbox([...native, 'Capture.000001.xml', 'CAPTURE.000001.XML']), 'duplicate');
  for (const name of ['..', 'dett.txt:stream', '..\\dett.txt', 'sub/Capture.xml', 'Capture.xml.', 'dett.txt ', '\0']) {
    refuses(() => planTraceInbox([...native, name]), 'invalid-name');
  }
});

test('manifest comparison detects late rollover, changed bytes/lengths and name differences; exact retry is equal', () => {
  const files = { [dett]: Buffer.from('synthetic'), 'Capture.xml': Buffer.from('<a/>') };
  const before = manifest(files);
  assert.equal(sameTraceInboxManifest(before, JSON.parse(JSON.stringify(before))), true);
  for (const changed of [
    { ...files, 'Capture.000001.xml': Buffer.from('<b/>') },
    { ...files, 'Capture.xml': Buffer.from('<b/>') },
    { ...files, 'Capture.xml': Buffer.from('<long/>') },
    { 'main application instance.txt': files[dett], 'Capture.xml': files['Capture.xml'] },
    { 'Other Instance.txt': files[dett], 'Capture.xml': files['Capture.xml'] },
  ]) assert.equal(sameTraceInboxManifest(before, manifest(changed)), false);
  for (const patch of [{ bytes: 0 }, { bytes: -1 }, { bytes: 0.1 }, { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { sha256: 'not a digest' }, { kind: 'iotrace' }, { sequence: 1 }]) {
    refuses(() => traceInboxManifest([{ ...before[0], ...patch }, before[1]]), 'invalid-digest');
  }
  refuses(() => traceInboxManifest([...before, { ...before[0], name: 'desktop.ini' }]), 'invalid-digest');
  refuses(() => traceInboxManifest([...before, { ...before[0], name: 'Notes.txt' }]), 'competing-set');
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
