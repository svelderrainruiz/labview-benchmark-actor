// T-141 (#224): the Windows trace inbox lifecycle, host-free. A fake collector stands in for the ADR-0103 helper; the
// inbox, run folders and state folder are synthetic temporary folders. No profile, trace or NI tool is touched.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const {
  ABANDON_TRACES, RETRY_COLLECTION, TRACE_ATTACHMENT_FILE, TRACE_COLLECTION_GUIDE, TRACE_COLLECTION_STEPS, TRACE_INBOX_STALE_MESSAGE,
  TRACES_SAVED, TraceAttachments, readTraceAttachment, traceAttachmentPolicy, traceInboxPath, traceInboxPathsProblem, validateAbandonReason,
} = require('../out/traceLifecycle.js');

const sha = '0'.repeat(64);
const receipt = {
  schema: 'lba-trace-collection@1', status: 'collected', generation: 'a'.repeat(32), startedUtc: '2026-12-09T10:00:00.000Z',
  publishedUtc: '2026-12-09T10:00:01.000Z', recovered: false,
  members: [
    { name: 'Main Application Instance.txt', kind: 'dett', sequence: 0, bytes: 10, sha256: sha },
    { name: 'Capture.xml', kind: 'iotrace', sequence: 0, bytes: 20, sha256: sha },
    { name: 'Capture.000001.xml', kind: 'iotrace', sequence: 1, bytes: 5, sha256: sha },
  ],
};

/** A synthetic station: an inbox, a captures folder, a state folder and a scripted collector. */
function station(t) {
  const root = mkdtempSync(join(tmpdir(), 'lba-224-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inbox = join(root, 'profile', 'NITraces');
  const captures = join(root, 'captures');
  const stateDir = join(root, 'global-storage', 'trace-inbox');
  mkdirSync(inbox, { recursive: true });
  mkdirSync(captures, { recursive: true });
  const calls = [];
  const checks = [];
  const replies = [];
  const live = new Set();
  const store = (pid) => new TraceAttachments({
    stateDir,
    pid,
    alive: (other) => live.has(other),
    now: () => new Date('2026-12-09T10:00:00.000Z'),
    collect: async (request) => {
      calls.push(request);
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected collection');
      return typeof reply === 'function' ? reply(request) : reply;
    },
    queueCheck: (runFolder, runId) => checks.push({ runFolder, runId }),
  });
  const run = (runId) => {
    const runFolder = join(captures, `run-${runId}`);
    mkdirSync(runFolder, { recursive: true });
    return { runId, runFolder, inbox };
  };
  return { root, inbox, captures, stateDir, calls, checks, replies, live, store, run };
}

const busy = { status: 'busy', message: 'A trace is still open in DETT or NI I/O Trace. Finish saving and close the export, then retry.' };

test('arming is refused while any earlier trace set remains, and nothing in the inbox is changed', (t) => {
  const s = station(t);
  const window = s.store(100);
  for (const name of ['Old.txt', 'Old.xml', 'Old.000001.xml', 'old.det', 'old.nitrace', 'old.csv']) {
    writeFileSync(join(s.inbox, name), 'synthetic earlier trace');
    const result = window.arm(s.run('20261209-100000-aaaa'));
    assert.equal(result.status, 'stale', name);
    assert.equal(result.message, TRACE_INBOX_STALE_MESSAGE);
    assert.match(result.detail, /never deletes, truncates or moves/);
    assert.equal(readFileSync(join(s.inbox, name), 'utf8'), 'synthetic earlier trace', `${name} untouched`);
    assert.equal(window.reservation(), undefined, 'a refused arm releases its claim');
    rmSync(join(s.inbox, name));
  }
  writeFileSync(join(s.inbox, 'desktop.ini'), 'ignored');
  const armed = window.arm(s.run('20261209-100000-aaaa'));
  assert.equal(armed.status, 'armed');
  assert.equal(window.reservation().state, 'armed');
  assert.deepEqual(readdirSync(s.inbox), ['desktop.ini'], 'arming creates nothing in the inbox');
});

test('a second run cannot claim an unresolved inbox, from this window or another', (t) => {
  const s = station(t);
  s.live.add(100).add(200);
  const first = s.store(100);
  const other = s.store(200);
  const one = s.run('20261209-100000-aaaa');
  assert.equal(first.arm(one).status, 'armed');
  for (const window of [first, other]) {
    const second = window.arm(s.run('20261209-110000-bbbb'));
    assert.equal(second.status, 'reserved');
    assert.match(second.message, /reserved for run 20261209-100000-aaaa \(capturing\)/);
  }
  assert.equal(other.resume(), undefined, 'a live owner keeps its armed run');
  first.markPending(one.runId);
  assert.equal(other.resume(), undefined, 'a live owner keeps its pending run');
  assert.match(other.arm(s.run('20261209-110000-bbbb')).message, /traces pending/);
  assert.equal(first.reservation().runId, one.runId, 'the refused runs left the reservation as it was');
});

test('pending survives a reload, and an armed run whose window has gone becomes pending', (t) => {
  const s = station(t);
  const before = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  before.arm(one);
  assert.equal(before.resume(), undefined, 'this window\'s capture in progress is not resumed');
  const pending = before.markPending(one.runId);
  assert.equal(pending.state, 'pending');
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
  assert.equal(before.resume().runId, one.runId, 'the owner window reopens its pending run');
  const after = s.store(300);
  const resumed = after.resume();
  assert.equal(resumed.runId, one.runId);
  assert.equal(resumed.state, 'pending');
  assert.equal(resumed.ownerPid, 300, 'the reloaded window owns the run');
  assert.equal(resumed.runFolder, one.runFolder);

  const s2 = station(t);
  const crashed = s2.store(100);
  const two = s2.run('20261209-120000-cccc');
  crashed.arm(two);
  const reloaded = s2.store(400);
  assert.equal(reloaded.resume().state, 'pending');
  assert.equal(readTraceAttachment(two.runFolder).state, 'pending');
  s2.live.add(400);
  assert.equal(s2.store(500).resume(), undefined, 'a third window leaves the live reloaded window\'s run alone');
});

test('an armed run whose folder was never created is released on reload', (t) => {
  const s = station(t);
  const crashed = s.store(100);
  crashed.arm({ runId: '20261209-100000-aaaa', runFolder: join(s.captures, 'run-never-created'), inbox: s.inbox });
  assert.equal(s.store(200).resume(), undefined);
  assert.equal(crashed.reservation(), undefined);
});

test('Traces saved calls the collector exactly once; busy stays pending with a retry; a retry reaches copied', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push(busy);
  const first = await window.collect(one.runId);
  assert.equal(s.calls.length, 1, 'one selection, one collection');
  assert.deepEqual(s.calls[0], { inbox: s.inbox, runFolder: one.runFolder });
  assert.equal(first.status, 'pending');
  assert.equal(first.remedy, busy.message);
  assert.equal(window.reservation().state, 'pending');
  assert.equal(window.reservation().attempts, 1);
  const record = readTraceAttachment(one.runFolder);
  assert.equal(record.state, 'pending');
  assert.equal(record.remedy, busy.message);
  assert.equal(s.checks.length, 0, 'no check while pending');
  assert.equal(existsSync(join(one.runFolder, 'NITraces')), false, 'nothing is published by the lifecycle');

  s.replies.push({ status: 'gap', message: 'Missing part 000002; restore the part and retry.', leftovers: ['.lba-trace-staging-' + 'b'.repeat(32)] });
  const gap = await window.collect(one.runId);
  assert.equal(gap.status, 'pending');
  assert.match(gap.remedy, /^Missing part 000002; restore the part and retry\. Left by an interrupted collection/);
  assert.equal(s.calls.length, 2);

  s.replies.push({ status: 'collected', receipt });
  const done = await window.collect(one.runId);
  assert.equal(s.calls.length, 3);
  assert.equal(done.status, 'copied');
  assert.deepEqual(done.record.files, { dett: 1, iotrace: 2 });
  assert.equal(readTraceAttachment(one.runFolder).state, 'copied');
  assert.equal(readTraceAttachment(one.runFolder).attempts, 3);
  assert.equal(window.reservation(), undefined, 'copied releases the inbox');
  assert.deepEqual(s.checks, [{ runFolder: one.runFolder, runId: one.runId }], 'exactly one check, on the run copy');
  assert.notEqual(s.checks[0].runFolder, s.inbox);

  const again = await window.collect(one.runId);
  assert.equal(again.status, 'lost', 'a released run is never collected again');
  assert.equal(s.calls.length, 3);
  assert.equal(s.checks.length, 1);
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed', 'the next run can arm');
});

test('a second selection while a collection runs starts nothing; already-collected queues one check', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  let finish;
  s.replies.push(() => new Promise((resolve) => { finish = resolve; }));
  const running = window.collect(one.runId);
  assert.deepEqual(await window.collect(one.runId), { status: 'in-progress' });
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'changed my mind'), /still running/);
  finish({ status: 'already-collected', receipt });
  assert.equal((await running).status, 'copied');
  assert.equal(s.calls.length, 1);
  assert.equal(s.checks.length, 1);
});

test('abandon needs a reason, records incomplete evidence and releases the inbox', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  for (const reason of ['', '   ', 'two\nlines', 'x'.repeat(201)]) {
    assert.ok(validateAbandonReason(reason), JSON.stringify(reason));
    assert.throws(() => window.abandon(one.runId, one.runFolder, reason));
  }
  assert.equal(window.reservation().state, 'pending', 'a refused abandon keeps the run pending');
  const record = window.abandon(one.runId, one.runFolder, '  DETT export was not saved  ');
  assert.equal(record.state, 'abandoned');
  assert.equal(record.reason, 'DETT export was not saved');
  assert.deepEqual(readTraceAttachment(one.runFolder), record);
  assert.equal(window.reservation(), undefined);
  assert.equal((await window.collect(one.runId)).status, 'lost', 'an abandoned run grants no retry');
  assert.equal(s.calls.length, 0);
  assert.equal(s.checks.length, 0);
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed');
});

test('a lost reservation never authorizes a collection into the run', async (t) => {
  const s = station(t);
  s.live.add(100);
  const owner = s.store(100);
  const other = s.store(200);
  const one = s.run('20261209-100000-aaaa');
  owner.arm(one);
  owner.markPending(one.runId);
  const lost = await other.collect(one.runId);
  assert.equal(lost.status, 'lost', 'only the owner window collects');
  assert.equal(s.calls.length, 0);
});

test('after an unconfirmed helper exit, a retry waits until that helper has gone', async (t) => {
  const s = station(t);
  const window = new TraceAttachments({
    stateDir: s.stateDir, pid: 100, alive: (pid) => s.live.has(pid),
    spawn: () => ({ pid: 4242 }),
    collect: async (request) => {
      s.calls.push(request);
      request.spawn('powershell.exe', []);
      return s.replies.shift();
    },
    queueCheck: (runFolder, runId) => s.checks.push({ runFolder, runId }),
  });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push({ status: 'io-error', cleanup: 'unconfirmed', message: 'The trace collection helper did not exit.' });
  assert.equal((await window.collect(one.runId)).status, 'pending');
  assert.equal(window.reservation().helperPid, 4242);
  s.live.add(4242);
  const waiting = await window.collect(one.runId);
  assert.equal(waiting.status, 'pending');
  assert.match(waiting.remedy, /has not exited yet/);
  assert.equal(s.calls.length, 1, 'no collection while the earlier helper may still run');
  s.live.delete(4242);
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await window.collect(one.runId)).status, 'copied');
  assert.equal(s.calls.length, 2);
});

test('no check, launch or seal while pending; abandoned is incomplete; copied attaches bytes only', (t) => {
  const s = station(t);
  const one = s.run('20261209-100000-aaaa');
  assert.deepEqual(traceAttachmentPolicy(readTraceAttachment(one.runFolder)), { check: true, launch: 'open', report: 'not-required' },
    'a run without the inbox keeps ADR-0100');
  const window = s.store(100);
  window.arm(one);
  window.markPending(one.runId);
  assert.deepEqual(traceAttachmentPolicy(readTraceAttachment(one.runFolder)), { check: false, launch: 'refuse', report: 'blocked' });
  writeFileSync(join(one.runFolder, TRACE_ATTACHMENT_FILE), '{not json');
  assert.deepEqual(traceAttachmentPolicy(readTraceAttachment(one.runFolder)), { check: false, launch: 'refuse', report: 'blocked' },
    'an unreadable record never opens a gate');
  assert.deepEqual(traceAttachmentPolicy({ state: 'abandoned' }), { check: true, launch: 'confirm', report: 'incomplete' });
  assert.deepEqual(traceAttachmentPolicy({ state: 'copied' }), { check: true, launch: 'open', report: 'attached' });
});

test('the post-Stop guide gives the operator\'s stop order exactly', () => {
  assert.deepEqual([...TRACE_COLLECTION_STEPS], [
    'LBA Stop (already done)', 'stop NI I/O Trace logging', 'stop DETT and finish its File » Export', 'select Traces saved',
  ]);
  assert.ok(TRACE_COLLECTION_GUIDE.includes(
    'LBA Stop (already done), then stop NI I/O Trace logging, then stop DETT and finish its File » Export, then select Traces saved.'));
  assert.equal(TRACES_SAVED, 'Traces saved');
  assert.equal(RETRY_COLLECTION, 'Retry collection');
  assert.equal(ABANDON_TRACES, 'Abandon traces');
});

test('only a Windows profile has an inbox, and only a local run folder outside it can be collected', () => {
  assert.equal(traceInboxPath('linux', { USERPROFILE: 'C:\\Users\\operator', HOME: '/home/operator' }), undefined);
  assert.equal(traceInboxPath('win32', {}), undefined);
  assert.equal(traceInboxPath('win32', { USERPROFILE: '\\\\server\\profile' }), undefined);
  assert.equal(traceInboxPath('win32', { USERPROFILE: 'C:\\Users\\operator' }), 'C:\\Users\\operator\\NITraces');
  assert.equal(traceInboxPathsProblem('D:\\captures\\run-1', 'C:\\Users\\operator\\NITraces'), undefined);
  assert.ok(traceInboxPathsProblem('\\\\server\\captures\\run-1', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('C:\\Users\\operator\\NITraces\\run-1', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('c:\\users\\operator', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('C:\\Users\\operator\\NITraces\\\\', 'C:/Users/operator/NITraces/'));
});
