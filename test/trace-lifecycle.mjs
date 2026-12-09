// T-141 (#224): the Windows trace inbox lifecycle, host-free. A fake collector stands in for the ADR-0103 helper; the
// inbox, run folders and state folder are synthetic temporary folders. No profile, trace or NI tool is touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { volumeHelper, VOLUME_REFUSAL } from './helpers/trace-helper-fake.mjs';

const require = createRequire(import.meta.url);
/** The fs module the compiled store calls through, so a test can watch or interrupt its writes and links. */
const fsModule = require('node:fs');
const {
  ABANDON_TRACES, RETRY_COLLECTION, TRACE_ATTACHMENT_FILE, TRACE_COLLECTION_GUIDE, TRACE_COLLECTION_STEPS, TRACE_INBOX_STALE_MESSAGE,
  TRACES_SAVED, TraceAttachments, readTraceAttachment, removeEmptyRunFolder, traceAttachmentPolicy, traceInboxPath, traceInboxPathsProblem, traceLockClaim,
  traceLockChainMessage, traceLockStorageMessage, traceLockUnverifiableMessage, traceOwnerState, traceStartProblem, validateAbandonReason, windowsProcessCreated,
} = require('../out/traceLifecycle.js');
const { checkTracePaths } = require('../out/traceCollect.js');

/** The synthetic extension hosts' Windows creation times; LATER is a host created a minute after. */
const START = '2026-12-09T09:00:00.000Z';
const LATER = '2026-12-09T09:01:00.000Z';
/** The synthetic collection helper's PID and Windows creation time. */
const HELPER = 4242;
const HELPER_START = '2026-12-09T10:00:00.250Z';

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
  // A synthetic process table: the live PIDs, their creation times (default START) and those whose time cannot be read.
  const live = new Set();
  const created = new Map();
  const unreadable = new Set();
  const queried = [];
  const selfQueries = [];
  const probe = {
    exists: (pid) => live.has(pid),
    created: (pid) => {
      queried.push(pid);
      return unreadable.has(pid) ? undefined : created.get(pid) ?? Date.parse(START);
    },
  };
  // The collection helpers the fake collector creates: each has the PID HELPER and records whether it was killed.
  const spawned = [];
  const spawn = () => {
    const child = { pid: HELPER, killed: false, kill: () => { child.killed = true; return true; } };
    spawned.push(child);
    return child;
  };
  // A window: its PID, its Windows creation time (null: its own query fails), its host's token and any other deps.
  const store = (pid, startedUtc = START, token = `host-${pid}@${startedUtc}`, extra = {}) => new TraceAttachments({
    stateDir,
    pid,
    token,
    hostCreated: () => {
      selfQueries.push(pid);
      return startedUtc === null ? undefined : Date.parse(startedUtc);
    },
    ownerState: (other, started) => traceOwnerState(other, started, probe),
    helperCreated: (other) => (live.has(other) ? probe.created(other) : 'exited'),
    alive: (other) => live.has(other),
    now: () => new Date('2026-12-09T10:00:00.000Z'),
    collect: async (request) => {
      calls.push(request);
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected collection');
      return typeof reply === 'function' ? reply(request) : reply;
    },
    queueCheck: (runFolder, runId) => checks.push({ runFolder, runId }),
    ...extra,
  });
  const run = (runId) => {
    const runFolder = join(captures, `run-${runId}`);
    mkdirSync(runFolder, { recursive: true });
    return { runId, runFolder, inbox };
  };
  return {
    root, inbox, captures, stateDir, calls, checks, replies, live, created, unreadable, queried, selfQueries, probe, spawned, spawn, store,
    run,
  };
}

/** A collector reply that first creates its helper, as the real collector does before it sends the helper any work. */
const helping = (result) => (request) => {
  request.spawn('powershell.exe', []);
  return result;
};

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

test('round 10: a gone owner\'s armed run whose folder was moved away stays pending; folder absence never releases it', (t) => {
  const s = station(t);
  const one = s.run('20261209-100000-aaaa');
  s.store(100).arm(one);
  renameSync(one.runFolder, `${one.runFolder}-moved`);
  const reloaded = s.store(200, LATER);
  assert.equal(nextStart(reloaded).refused?.runId, one.runId, 'the next Start is refused with the run');
  assert.deepEqual([reloaded.reservation()?.runId, reloaded.reservation()?.state], [one.runId, 'pending'], 'its reservation is kept');
  assert.deepEqual(traceAttachmentPolicy(reloaded.attachment(one.runId, one.runFolder)), { check: false, launch: 'refuse', report: 'blocked' },
    'its traces stay required');
  assert.equal(existsSync(one.runFolder), false, 'no folder is created for it');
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

test('a dead owner whose PID now names a process created later or earlier is taken over: resume, collect, abandon, then the next run arms', async (t) => {
  // The workstation's sequence: resume, collect, abandon and the next arm. A reused PID's creation time differs from the
  // owner's either way: earlier once the wall clock has gone back, or later.
  for (const reused of [Date.parse(START) - 60_000, Date.parse(START) + 60_000]) {
    const s = station(t);
    const one = s.run('20261209-100000-aaaa');
    s.store(100).arm(one);
    s.selfQueries.length = 0;
    s.live.add(100);
    s.created.set(100, reused);
    const other = s.store(200, LATER);
    const resumed = other.resume();
    assert.equal(resumed?.runId, one.runId, `the reused PID (created ${reused - Date.parse(START)} ms off) does not keep the run`);
    assert.equal(resumed.state, 'pending', 'the armed run stopped without Stop, so it is pending');
    assert.deepEqual([resumed.ownerPid, resumed.ownerToken, resumed.ownerStartedUtc], [200, `host-200@${LATER}`, null]);
    assert.deepEqual(s.selfQueries, [], 'resume never queries this window\'s own creation time');
    assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
    s.replies.push(busy);
    assert.equal((await other.collect(one.runId)).status, 'pending', 'the taken-over run is collected, not lost');
    assert.deepEqual([s.selfQueries, other.reservation().ownerStartedUtc], [[200], LATER], 'the first collect records this window\'s creation time');
    other.abandon(one.runId, one.runFolder, 'the capturing window crashed');
    assert.equal(other.reservation(), undefined, 'abandon releases the inbox');
    assert.equal(other.arm(s.run('20261209-110000-bbbb')).status, 'armed', 'the next run arms');
    assert.deepEqual(s.selfQueries, [200], 'one creation-time query per window');
  }

  const s2 = station(t);
  const two = s2.run('20261209-120000-cccc');
  const crashed = s2.store(100);
  crashed.arm(two);
  crashed.markPending(two.runId);
  s2.live.add(100);
  s2.created.set(100, Date.parse(START) + 60_000);
  const reloaded = s2.store(200, LATER).resume();
  assert.deepEqual([reloaded?.runId, reloaded?.state, reloaded?.ownerPid], [two.runId, 'pending', 200], 'a pending run is taken over too');
});

test('a live owner keeps its run: no takeover, no release', async (t) => {
  const s = station(t);
  s.live.add(100);
  const owner = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  owner.arm(one);
  owner.markPending(one.runId);
  const other = s.store(200, LATER);
  assert.equal(other.resume(), undefined);
  const refused = other.arm(s.run('20261209-110000-bbbb'));
  assert.equal(refused.status, 'reserved');
  assert.match(refused.message, /reserved for run 20261209-100000-aaaa \(traces pending\)\. It belongs to another open VS Code window/);
  assert.throws(() => other.abandon(one.runId, one.runFolder, 'not this window\'s run'), /another open VS Code window/);
  assert.equal((await other.collect(one.runId)).status, 'lost');
  assert.equal(s.calls.length, 0);
  const kept = owner.reservation();
  assert.deepEqual([kept.ownerPid, kept.ownerStartedUtc, kept.state], [100, START, 'pending']);
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending', 'the refused abandon wrote nothing');
  assert.equal(owner.resume()?.runId, one.runId, 'the owner still has its run');
  s.created.set(100, Date.parse(START) + 999);
  assert.equal(s.store(300, LATER).resume(), undefined, 'rounding within a second is the same process');
});

test('a live owner survives a wall-clock change of 10 minutes either way: its identity is its Windows creation time', (t) => {
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  // The owner process's creation time as Windows records it; the wall clock then moves while it runs.
  const created = Math.round(realNow() - process.uptime() * 1000);
  for (const skew of [-600_000, 600_000]) {
    const s = station(t);
    s.live.add(100);
    s.created.set(100, created);
    Date.now = () => realNow() + skew;
    const window = (pid) => new TraceAttachments({
      stateDir: s.stateDir, pid, token: `host-${pid}`, hostCreated: () => s.created.get(pid) ?? Date.parse(LATER),
      ownerState: (other, started) => traceOwnerState(other, started, s.probe), alive: (other) => s.live.has(other),
      now: () => new Date(Date.now()), collect: async () => { throw new Error('unexpected collection'); }, queueCheck: () => {},
    });
    const owner = window(100);
    const one = s.run('20261209-100000-aaaa');
    assert.equal(owner.arm(one).status, 'armed');
    const other = window(200);
    assert.equal(other.resume(), undefined, `a clock moved ${skew / 60_000} min does not end the owner`);
    const refused = other.arm(s.run('20261209-110000-bbbb'));
    assert.equal(refused.status, 'reserved');
    assert.match(refused.message, /It belongs to another open VS Code window/);
    assert.throws(() => other.abandon(one.runId, one.runFolder, 'not this window\'s run'), /another open VS Code window/);
    const kept = owner.reservation();
    assert.deepEqual([kept.ownerPid, kept.ownerToken, kept.state], [100, 'host-100', 'armed'], 'no takeover');
    assert.equal(traceOwnerState(100, kept.ownerStartedUtc, s.probe), 'live');
    Date.now = realNow;
  }
});

test('an owner that cannot be verified is protected, and the refusal says it could not be verified', async (t) => {
  const s = station(t);
  s.live.add(100);
  s.unreadable.add(100);
  const owner = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  owner.arm(one);
  const other = s.store(200, LATER);
  assert.equal(other.resume(), undefined);
  const refused = other.arm(s.run('20261209-110000-bbbb'));
  assert.equal(refused.status, 'reserved');
  assert.match(refused.message, /could not be verified/);
  assert.doesNotMatch(refused.message, /open VS Code window|active/);
  assert.throws(() => other.abandon(one.runId, one.runFolder, 'not this window\'s run'), /could not be verified/);
  assert.deepEqual([owner.reservation().ownerPid, owner.reservation().state], [100, 'armed'], 'no takeover, no release');
  assert.equal(readTraceAttachment(one.runFolder), undefined, 'the refused abandon wrote nothing');
});

test('a window whose own creation time cannot be read keeps its run, and every other window leaves it alone', async (t) => {
  const s = station(t);
  s.live.add(100);
  const owner = s.store(100, null);
  const one = s.run('20261209-100000-aaaa');
  assert.equal(owner.arm(one).status, 'armed');
  assert.equal(owner.reservation().ownerStartedUtc, null, 'recorded as unknown, never estimated');
  const other = s.store(200, LATER);
  assert.equal(other.resume(), undefined, 'no takeover while the PID runs');
  assert.match(other.arm(s.run('20261209-110000-bbbb')).message, /could not be verified/);
  assert.throws(() => other.abandon(one.runId, one.runFolder, 'not this window\'s run'), /could not be verified/);
  assert.deepEqual(s.queried, [], 'without a recorded creation time there is nothing to compare, so nothing is queried');
  assert.equal(owner.markPending(one.runId)?.state, 'pending', 'the owner window still recognises its run');
  assert.equal(owner.resume()?.runId, one.runId);
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await owner.collect(one.runId)).status, 'copied', 'and collects it');
  assert.equal(s.selfQueries.filter((pid) => pid === 100).length, 1, 'its creation time was queried once');

  const two = s.run('20261209-120000-cccc');
  owner.arm(two);
  owner.markPending(two.runId);
  assert.equal(owner.abandon(two.runId, two.runFolder, 'DETT export was not saved').state, 'abandoned', 'or abandons it');
  assert.equal(owner.reservation(), undefined);

  const three = s.run('20261209-130000-dddd');
  owner.arm(three);
  const reloaded = s.store(100, null, 'host-100-after-reload').resume();
  assert.deepEqual([reloaded?.runId, reloaded?.ownerToken], [three.runId, 'host-100-after-reload'],
    'a later host with the same PID and no readable time is another host: the earlier one has ended');
  assert.equal(s.store(300).resume(), undefined, 'the reloaded window is unverified too, so it keeps the run while its PID runs');
});

test('a reservation with this PID but another host belongs to a dead earlier host, not to this window', (t) => {
  const s = station(t);
  s.live.add(100);
  const one = s.run('20261209-100000-aaaa');
  s.store(100).arm(one);
  const now = s.store(100, LATER);
  assert.equal(now.markPending(one.runId), undefined, 'not this window\'s capture');
  const resumed = now.resume();
  assert.deepEqual([resumed?.runId, resumed?.state, resumed?.ownerToken], [one.runId, 'pending', `host-100@${LATER}`], 'taken over as pending');
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
  assert.deepEqual(s.queried, [], 'no process query for this window\'s own PID');
  now.abandon(one.runId, one.runFolder, 'the earlier host crashed');
  assert.equal(now.reservation(), undefined);
  assert.equal(now.arm(s.run('20261209-110000-bbbb')).status, 'armed');

  const s2 = station(t);
  const two = s2.run('20261209-120000-cccc');
  s2.store(100).arm(two);
  renameSync(two.runFolder, `${two.runFolder}-moved`);
  assert.equal(s2.store(100, LATER).resume()?.state, 'pending', 'an earlier host\'s armed run whose folder is not there stays pending');
  assert.equal(s2.store(100, LATER).reservation()?.runId, two.runId);
});

test('a dead owner PID is taken over as before, without a process query', (t) => {
  const s = station(t);
  const owner = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  owner.arm(one);
  owner.markPending(one.runId);
  const other = s.store(200, LATER);
  assert.deepEqual([other.resume()?.runId, other.reservation().ownerPid], [one.runId, 200]);
  assert.deepEqual(s.queried, [], 'a PID that no process has needs no creation time');
  other.abandon(one.runId, one.runFolder, 'the capturing window crashed');
  assert.equal(other.reservation(), undefined);
  assert.equal(other.arm(s.run('20261209-110000-bbbb')).status, 'armed');
});

test('the owner identity comes from the Windows creation time, never from the wall clock or uptime', { timeout: 30_000 }, (t) => {
  const s = station(t);
  const realNow = Date.now;
  const realUptime = process.uptime;
  t.after(() => {
    Date.now = realNow;
    process.uptime = realUptime;
  });
  Date.now = () => realNow() - 86_400_000;
  process.uptime = () => 12_345;
  const queries = [];
  const deps = (stateDir, extra) => ({
    stateDir, now: () => new Date(Date.now()), collect: async () => { throw new Error('unexpected collection'); }, queueCheck: () => {}, ...extra,
  });
  const injected = new TraceAttachments(deps(s.stateDir, {
    pid: 100, token: 'host-100', hostCreated: () => {
      queries.push(100);
      return Date.parse(START);
    },
  }));
  assert.deepEqual(queries, [], 'creating the store, as activation does, queries nothing');
  const one = s.run('20261209-100000-aaaa');
  assert.equal(injected.arm(one).reservation?.ownerStartedUtc, START);
  injected.abandon(one.runId, one.runFolder, 'synthetic');
  assert.equal(injected.arm(s.run('20261209-110000-bbbb')).reservation?.ownerStartedUtc, START);
  assert.deepEqual(queries, [100], 'once per window');

  const production = new TraceAttachments(deps(join(s.root, 'production-state'), {}));
  const own = production.arm(s.run('20261209-120000-cccc'));
  Date.now = realNow;
  process.uptime = realUptime;
  assert.equal(own.status, 'armed');
  const expected = process.platform === 'win32' ? new Date(windowsProcessCreated(process.pid)).toISOString() : null;
  assert.equal(own.reservation.ownerStartedUtc, expected, 'Windows: this process\'s creation time; elsewhere: unknown');
});

test('the production owner check: a gone PID is gone; Windows matches the creation time either way; elsewhere a live PID is unverified', { timeout: 30_000 }, () => {
  const exited = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(traceOwnerState(exited, START), 'gone');
  assert.equal(traceOwnerState(process.pid, null), 'unknown', 'no recorded creation time: unverified');
  if (process.platform !== 'win32') {
    assert.equal(traceOwnerState(process.pid, START), 'unknown');
    return;
  }
  const created = windowsProcessCreated(process.pid);
  assert.equal(typeof created, 'number');
  assert.equal(traceOwnerState(process.pid, new Date(created).toISOString()), 'live');
  assert.equal(traceOwnerState(process.pid, new Date(created - 60_000).toISOString()), 'gone',
    'a process created a minute after the recorded time has reused the PID');
  assert.equal(traceOwnerState(process.pid, new Date(created + 60_000).toISOString()), 'gone',
    'a process created a minute before it has reused the PID after a backward clock change');
});

/** Strings `Date.parse` accepts that the writer, `Date#toISOString()` or null, never produces. */
const NON_CANONICAL_STARTS = ['1', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00+01:00', '2026-01-01T00:00:00Z'];

for (const value of NON_CANONICAL_STARTS) {
  test(`a recorded creation time of ${JSON.stringify(value)} makes the reservation unreadable: kept byte for byte, never taken over`, async (t) => {
    for (const ownerLive of [true, false]) {
      const s = station(t);
      if (ownerLive) s.live.add(100);
      const owner = s.store(100);
      const one = s.run('20261209-100000-aaaa');
      owner.arm(one);
      owner.markPending(one.runId);
      const file = join(s.stateDir, 'reservation.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ownerStartedUtc: value }));
      const bytes = readFileSync(file);
      const label = `${ownerLive ? 'live' : 'dead'} owner PID`;
      const other = s.store(200, LATER);
      assert.equal(other.reservation(), undefined, `${label}: unreadable`);
      assert.equal(other.resume(), undefined, `${label}: Resume takes nothing over`);
      const refused = other.arm(s.run('20261209-110000-bbbb'));
      assert.deepEqual([refused.status, refused.reservation], ['reserved', undefined], `${label}: Start is refused`);
      assert.match(refused.message, /The trace inbox reservation could not be read/);
      other.abandon(one.runId, one.runFolder, 'synthetic abandon of an unreadable reservation');
      assert.equal(owner.resume(), undefined, `${label}: not even the writing window reads it as its own`);
      assert.equal((await owner.collect(one.runId)).status, 'lost');
      assert.equal(s.calls.length, 0, `${label}: nothing collected`);
      assert.deepEqual(s.queried, [], `${label}: the value never reaches the creation-time comparison`);
      assert.ok(readFileSync(file).equals(bytes), `${label}: Abandon and Start left the record byte for byte`);
      assert.equal(traceOwnerState(100, value, s.probe), ownerLive ? 'unknown' : 'gone', `${label}: the owner check never compares it`);
    }
  });
}

test('controls: a canonical creation time is compared as before, and null stays unverified', (t) => {
  const s = station(t);
  s.live.add(100);
  const one = s.run('20261209-100000-aaaa');
  s.store(100).arm(one);
  assert.equal(s.store(200, LATER).reservation().ownerStartedUtc, START, 'the writer\'s own form reads back');
  assert.equal(s.store(200, LATER).resume(), undefined, 'a live owner whose creation time matches keeps its run');
  s.created.set(100, Date.parse(START) + 1_001);
  const taken = s.store(300, LATER).resume();
  assert.deepEqual([taken?.runId, taken?.ownerPid], [one.runId, 300], 'a creation time beyond the tolerance is a reused PID');

  const s2 = station(t);
  s2.live.add(100);
  const two = s2.run('20261209-110000-bbbb');
  s2.store(100, null).arm(two);
  const other = s2.store(200, LATER);
  assert.equal(other.reservation().ownerStartedUtc, null, 'null reads back');
  assert.equal(other.resume(), undefined);
  assert.match(other.arm(s2.run('20261209-120000-cccc')).message, /could not be verified/);
  assert.equal(traceOwnerState(100, null, s2.probe), 'unknown');
});

/**
 * Windows (#227): when one of a file's two hard links is removed, the other name can refuse every later replace with
 * EPERM, for minutes and with no process holding the file. This models that rule on the real file system, so it holds on
 * every host: a reservation name whose file lost a link cannot be replaced.
 */
function windowsLinkRule(t) {
  const fs = require('node:fs');
  const real = { linkSync: fs.linkSync, rmSync: fs.rmSync, renameSync: fs.renameSync };
  t.after(() => Object.assign(fs, real));
  const fileId = (file) => {
    try {
      return fs.statSync(file, { bigint: true }).ino;
    } catch {
      return undefined;
    }
  };
  const linkedTo = new Map();
  const unreplaceable = new Set();
  const refuse = new Set();
  fs.linkSync = (from, to) => {
    real.linkSync(from, to);
    linkedTo.set(from, to);
  };
  fs.rmSync = (file, options) => {
    const other = linkedTo.get(file);
    linkedTo.delete(file);
    const id = fileId(file);
    if (other !== undefined && id !== undefined && id === fileId(other)) unreplaceable.add(id);
    return real.rmSync(file, options);
  };
  fs.renameSync = (from, to) => {
    const id = fileId(to);
    if (refuse.has(to) || (id !== undefined && unreplaceable.has(id))) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    }
    return real.renameSync(from, to);
  };
  return { unreplaceable, refuse };
}

test('a reservation stays replaceable after arm: the claim link is never removed from the reservation\'s file', async (t) => {
  const rule = windowsLinkRule(t);
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  assert.equal(window.arm(one).status, 'armed');
  assert.equal(window.markPending(one.runId)?.state, 'pending', 'the first write after arm replaces the reservation');
  assert.equal(rule.unreplaceable.size, 0);
  assert.deepEqual(readdirSync(s.stateDir), ['reservation.json'], 'no claim name is left');
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await window.collect(one.runId)).status, 'copied');
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed', 'and the next run arms');
  assert.equal(s.store(200, LATER).arm(s.run('20261209-120000-cccc')).status, 'reserved', 'still exclusive across windows');
});

test('a reservation that cannot be completed after its claim refuses Start and releases the claim', (t) => {
  const rule = windowsLinkRule(t);
  const s = station(t);
  const window = s.store(100);
  rule.refuse.add(join(s.stateDir, 'reservation.json'));
  const refused = window.arm(s.run('20261209-100000-aaaa'));
  assert.equal(refused.status, 'error');
  assert.match(refused.message, /^The trace inbox could not be reserved: EPERM/);
  assert.deepEqual(readdirSync(s.stateDir), [], 'neither the reservation nor its claim is left');
  rule.refuse.clear();
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed', 'the next Start arms');
});

/** Deleting a file in `refusing` fails, as when Windows holds it: the release after a terminal record did not happen. */
function refuseRemoval(t) {
  const fs = require('node:fs');
  const real = fs.rmSync;
  t.after(() => { fs.rmSync = real; });
  const refusing = new Set();
  fs.rmSync = (file, options) => {
    if (refusing.has(file)) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${file}'`), { code: 'EPERM' });
    return real(file, options);
  };
  return refusing;
}

/** Collects a run whose copy is recorded but whose reservation is not released, as when the host ends in between. */
async function copiedUnreleased(s, refusing, window, one) {
  const file = join(s.stateDir, 'reservation.json');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push({ status: 'collected', receipt });
  refusing.add(file);
  await assert.rejects(window.collect(one.runId), /EPERM/);
  refusing.delete(file);
  assert.equal(readTraceAttachment(one.runFolder).state, 'copied');
  assert.equal(window.reservation()?.state, 'pending', 'the copy is recorded, the reservation still says pending');
}

test('a copied run whose reservation was not released is settled once, in its own window or a later one, and never collected again', async (t) => {
  const refusing = refuseRemoval(t);
  const s = station(t);
  s.live.add(100);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  await copiedUnreleased(s, refusing, window, one);
  assert.equal(s.checks.length, 0, 'the check follows the release, so none was queued');
  assert.equal(window.resume(), undefined, 'its own window does not offer the run again');
  assert.equal(window.reservation(), undefined, 'the reservation is released');
  assert.deepEqual(s.checks, [{ runFolder: one.runFolder, runId: one.runId }], 'and the one check of the run copy is queued');
  assert.deepEqual(readTraceAttachment(one.runFolder).files, { dett: 1, iotrace: 2 }, 'the copied record is kept');

  const two = s.run('20261209-110000-bbbb');
  await copiedUnreleased(s, refusing, window, two);
  const again = await window.collect(two.runId);
  assert.deepEqual([again.status, again.record?.state], ['settled', 'copied'], 'Retry collection settles it');
  assert.equal(s.calls.length, 2, 'the collector is not called again');
  assert.equal(readTraceAttachment(two.runFolder).state, 'copied', 'a retry never turns copied into pending');
  assert.equal(window.reservation(), undefined);
  assert.equal(s.checks.length, 2);

  const three = s.run('20261209-120000-cccc');
  await copiedUnreleased(s, refusing, window, three);
  assert.equal(s.store(200, LATER).resume(), undefined);
  assert.equal(s.store(200, LATER).reservation()?.runId, three.runId, 'a live owner\'s reservation is left to it');
  assert.equal(s.checks.length, 2);
  s.live.delete(100);
  assert.equal(s.store(300, LATER).resume(), undefined, 'a gone owner\'s copied run is settled, not taken over');
  assert.equal(window.reservation(), undefined);
  assert.equal(s.checks.length, 3);
  assert.equal(readTraceAttachment(three.runFolder).state, 'copied');
  assert.equal(s.store(300, LATER).arm(s.run('20261209-130000-dddd')).status, 'armed', 'the next Start arms');
});

test('an abandoned run whose reservation was not released keeps its reason: a retry settles it and collects nothing', async (t) => {
  const refusing = refuseRemoval(t);
  const s = station(t);
  const file = join(s.stateDir, 'reservation.json');
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  refusing.add(file);
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'DETT export was lost'), /EPERM/);
  refusing.delete(file);
  assert.equal(window.reservation()?.state, 'pending');
  s.replies.push({ status: 'collected', receipt });
  const retried = await window.collect(one.runId);
  assert.deepEqual([retried.status, retried.record?.state], ['settled', 'abandoned']);
  assert.equal(s.calls.length, 0, 'the collector is not called');
  const record = readTraceAttachment(one.runFolder);
  assert.deepEqual([record.state, record.reason], ['abandoned', 'DETT export was lost'], 'abandoned never becomes copied');
  assert.equal(window.reservation(), undefined);
  assert.equal(s.checks.length, 0, 'an abandoned run is not checked');
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed');
});

test('the collection helper is recorded on the reservation as soon as it is created, and cleared once it has exited', async (t) => {
  const s = station(t);
  s.live.add(100).add(HELPER);
  s.created.set(HELPER, Date.parse(HELPER_START));
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  let during;
  s.replies.push((request) => {
    request.spawn('powershell.exe', []);
    during = JSON.parse(readFileSync(join(s.stateDir, 'reservation.json'), 'utf8'));
    return busy;
  });
  assert.equal((await window.collect(one.runId)).status, 'pending');
  assert.deepEqual([during?.helperPid, during?.helperStartedUtc], [HELPER, HELPER_START], 'on disk before the helper is given work');
  const after = JSON.parse(readFileSync(join(s.stateDir, 'reservation.json'), 'utf8'));
  assert.ok(!('helperPid' in after) && !('helperStartedUtc' in after), 'a result after its exit clears it');
  assert.equal(s.spawned[0].killed, false);
});

test('a recorded helper is read only in the @4 form: a PID with a null or canonical creation time, or neither field', (t) => {
  const s = station(t);
  const file = join(s.stateDir, 'reservation.json');
  const window = s.store(100);
  window.arm(s.run('20261209-100000-aaaa'));
  const base = JSON.parse(readFileSync(file, 'utf8'));
  for (const helper of [
    { helperPid: HELPER, helperStartedUtc: '1' }, { helperPid: HELPER, helperStartedUtc: '2026-12-09T10:00:00Z' }, { helperPid: HELPER },
    { helperStartedUtc: HELPER_START }, { helperPid: 0, helperStartedUtc: null }, { helperPid: 42.5, helperStartedUtc: null },
    { helperPid: String(HELPER), helperStartedUtc: null },
  ]) {
    writeFileSync(file, JSON.stringify({ ...base, ...helper }));
    assert.equal(window.reservation(), undefined, JSON.stringify(helper));
  }
  for (const helperStartedUtc of [HELPER_START, null]) {
    writeFileSync(file, JSON.stringify({ ...base, helperPid: HELPER, helperStartedUtc }));
    assert.deepEqual([window.reservation()?.helperPid, window.reservation()?.helperStartedUtc], [HELPER, helperStartedUtc]);
  }
});

test('a helper that outlives its host keeps the run: another window neither collects nor abandons until it has gone', async (t) => {
  const s = station(t);
  s.live.add(100).add(HELPER);
  s.created.set(HELPER, Date.parse(HELPER_START));
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  // The host ends during the collection: its collect never returns, and its PID is free.
  s.replies.push((request) => {
    request.spawn('powershell.exe', []);
    return new Promise(() => {});
  });
  void window.collect(one.runId);
  s.live.delete(100);
  const other = s.store(200, LATER, undefined, { spawn: s.spawn });
  const taken = other.resume();
  assert.deepEqual([taken?.ownerPid, taken?.helperPid, taken?.helperStartedUtc], [200, HELPER, HELPER_START], 'the takeover keeps the helper');
  const retry = await other.collect(one.runId);
  assert.equal(retry.status, 'pending');
  assert.match(retry.remedy, /\(Windows PowerShell, PID 4242\) has not exited yet\. Wait for it to end, then retry collection\./);
  assert.throws(() => other.abandon(one.runId, one.runFolder, 'operator gave up'), /PID 4242\) has not exited yet/);
  assert.equal(other.reservation()?.helperPid, HELPER, 'the inbox stays reserved while the helper runs');
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
  assert.equal(s.calls.length, 1, 'no second collection while the helper runs');
  // Windows reuses the PID for a process created later: the helper has gone.
  s.created.set(HELPER, Date.parse(HELPER_START) + 60_000);
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await other.collect(one.runId)).status, 'copied');
  assert.equal(s.calls.length, 2);
});

test('a helper that cannot be recorded is stopped before it is given any work, and the run stays pending', async (t) => {
  const rule = windowsLinkRule(t);
  const s = station(t);
  s.live.add(100).add(HELPER);
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  rule.refuse.add(join(s.stateDir, 'reservation.json'));
  s.replies.push((request) => {
    request.spawn('powershell.exe', []);
    rule.refuse.clear();
    return { status: 'io-error', message: 'The trace collection helper exited before it finished.' };
  });
  const result = await window.collect(one.runId);
  assert.equal(s.spawned[0].killed, true, 'the unrecorded helper is stopped');
  assert.equal(result.status, 'pending');
  assert.match(result.remedy, /^LBA could not record the trace collection helper on the inbox reservation \(EPERM[^)]*\), so it stopped the helper before it was given any work\. Retry collection\.$/);
  assert.equal(window.reservation()?.helperPid, undefined);
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
});

test('after an unconfirmed helper exit, neither a retry nor an abandon runs until that helper has gone', async (t) => {
  const s = station(t);
  s.live.add(100).add(HELPER);
  s.created.set(HELPER, Date.parse(HELPER_START));
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const unconfirmed = { status: 'io-error', cleanup: 'unconfirmed', message: 'The trace collection helper did not exit.' };
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push(helping(unconfirmed));
  assert.equal((await window.collect(one.runId)).status, 'pending');
  assert.deepEqual([window.reservation().helperPid, window.reservation().helperStartedUtc], [HELPER, HELPER_START]);
  const waiting = await window.collect(one.runId);
  assert.equal(waiting.status, 'pending');
  assert.match(waiting.remedy, /has not exited yet/);
  assert.equal(s.calls.length, 1, 'no collection while the earlier helper may still run');
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'operator gave up'),
    /PID 4242\) has not exited yet\. Wait for it to end, then abandon the traces\./);
  assert.equal(window.reservation()?.runId, one.runId, 'its own window does not release the inbox under the helper');
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
  s.live.delete(HELPER);
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await window.collect(one.runId)).status, 'copied');
  assert.equal(s.calls.length, 2);

  // A reused PID (a process created later) is not the helper, so the abandon goes ahead. Each helper has its own start.
  const two = s.run('20261209-110000-bbbb');
  const second = Date.parse(HELPER_START) + 30_000;
  s.live.add(HELPER);
  s.created.set(HELPER, second);
  window.arm(two);
  window.markPending(two.runId);
  s.replies.push(helping(unconfirmed));
  await window.collect(two.runId);
  assert.throws(() => window.abandon(two.runId, two.runFolder, 'operator gave up'), /has not exited yet/);
  s.created.set(HELPER, second + 60_000);
  assert.equal(window.abandon(two.runId, two.runFolder, 'operator gave up').state, 'abandoned');
  assert.equal(window.reservation(), undefined);

  // A helper whose creation time could not be read stays protected while its PID exists.
  const three = s.run('20261209-120000-cccc');
  s.created.delete(HELPER);
  s.unreadable.add(HELPER);
  window.arm(three);
  window.markPending(three.runId);
  s.replies.push(helping(unconfirmed));
  await window.collect(three.runId);
  assert.equal(window.reservation().helperStartedUtc, null);
  assert.throws(() => window.abandon(three.runId, three.runFolder, 'operator gave up'),
    /PID 4242\) could not be verified to have exited, so LBA neither collects nor releases the trace inbox\./);
  s.live.delete(HELPER);
  assert.equal(window.abandon(three.runId, three.runFolder, 'operator gave up').state, 'abandoned');
});

/** A collector reply whose helper starts on the shared PID HELPER and is still running when the collector returns. */
const startedHelper = (s, result) => (request) => {
  s.live.add(HELPER);
  request.spawn('powershell.exe', []);
  return result;
};
const unconfirmedExit = { status: 'io-error', cleanup: 'unconfirmed', message: 'The trace collection helper did not exit.' };

test('a retry\'s helper on the PID of an earlier, gone helper, both without a creation time, blocks the next retry and abandon', async (t) => {
  const s = station(t);
  s.live.add(100);
  s.unreadable.add(HELPER);
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push(startedHelper(s, unconfirmedExit));
  await window.collect(one.runId);
  assert.deepEqual([window.reservation().helperPid, window.reservation().helperStartedUtc], [HELPER, null]);
  s.live.delete(HELPER);
  s.replies.push(startedHelper(s, unconfirmedExit));
  assert.equal((await window.collect(one.runId)).status, 'pending');
  assert.equal(s.calls.length, 2, 'the first helper had gone, so the retry ran');
  assert.deepEqual([window.reservation().helperPid, window.reservation().helperStartedUtc], [HELPER, null], 'its helper reused the PID');
  const retry = await window.collect(one.runId);
  assert.equal(retry.status, 'pending');
  assert.match(retry.remedy, /PID 4242\) could not be verified to have exited/);
  assert.equal(s.calls.length, 2, 'no collection while the second helper may run');
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'operator gave up'), /PID 4242\) could not be verified to have exited/);
  assert.equal(window.reservation()?.helperPid, HELPER, 'the inbox stays reserved');
  assert.equal(readTraceAttachment(one.runFolder).state, 'pending');
  s.live.delete(HELPER);
  assert.equal(window.abandon(one.runId, one.runFolder, 'operator gave up').state, 'abandoned', 'released once its PID is free');
});

test('a later run\'s helper on the PID of an earlier run\'s gone helper, both without a creation time, blocks abandon and retry', async (t) => {
  const s = station(t);
  s.live.add(100);
  s.unreadable.add(HELPER);
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push(startedHelper(s, unconfirmedExit));
  await window.collect(one.runId);
  s.live.delete(HELPER);
  assert.equal(window.abandon(one.runId, one.runFolder, 'operator gave up').state, 'abandoned', 'the first helper has gone');
  const two = s.run('20261209-110000-bbbb');
  assert.equal(window.arm(two).status, 'armed');
  window.markPending(two.runId);
  s.replies.push(startedHelper(s, unconfirmedExit));
  await window.collect(two.runId);
  assert.deepEqual([window.reservation().helperPid, window.reservation().helperStartedUtc], [HELPER, null]);
  assert.throws(() => window.abandon(two.runId, two.runFolder, 'operator gave up'), /PID 4242\) could not be verified to have exited/);
  assert.equal(window.reservation()?.runId, two.runId, 'the inbox stays reserved');
  assert.equal(readTraceAttachment(two.runFolder).state, 'pending');
  const retry = await window.collect(two.runId);
  assert.match(retry.remedy, /could not be verified to have exited/);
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

const BLOCKED = { check: false, launch: 'refuse', report: 'blocked' };
const SYNTHETIC_NOW = () => new Date('2026-12-09T10:00:00.000Z');

/** Makes every atomic write of `file` fail at once (its temporary name is a folder) until the returned undo runs. */
function blockWrite(file) {
  const temp = `${file}.${process.pid}.tmp`;
  mkdirSync(temp, { recursive: true });
  return () => rmSync(temp, { recursive: true, force: true });
}

test('a pending reservation whose record is missing keeps the traces required, and resume writes the record again', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  // What Stop left when it ended after the reservation said pending but before the record was written.
  rmSync(join(one.runFolder, TRACE_ATTACHMENT_FILE));
  assert.equal(window.resume()?.runId, one.runId);
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending', 'the owner window writes the record again');
  rmSync(join(one.runFolder, TRACE_ATTACHMENT_FILE));
  const reloaded = s.store(200, LATER);
  assert.deepEqual(traceAttachmentPolicy(reloaded.attachment(one.runId, one.runFolder)), BLOCKED,
    'while the reservation names the run, a missing record never makes its traces optional');
  assert.equal(reloaded.resume()?.ownerPid, 200, 'a reloaded window takes the run over');
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending', 'and writes the record again');
  assert.deepEqual(traceAttachmentPolicy(readTraceAttachment(one.runFolder)), BLOCKED);
  assert.equal(reloaded.attachment('20261209-110000-bbbb', s.run('20261209-110000-bbbb').runFolder), undefined,
    'a run the reservation does not name and that has no record keeps ADR-0100');
});

test('a record that cannot be written at Stop keeps the traces required: the reservation still says pending, and resume writes the record', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const unblock = blockWrite(join(one.runFolder, TRACE_ATTACHMENT_FILE));
  assert.throws(() => window.markPending(one.runId), /EISDIR/);
  assert.equal(window.reservation().state, 'pending', 'the reservation still says pending');
  assert.equal(readTraceAttachment(one.runFolder), undefined);
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED, 'the traces stay required');
  assert.equal(window.resume()?.runId, one.runId, 'the guide reopens while the record still cannot be written');
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED);
  unblock();
  assert.equal(window.resume()?.runId, one.runId);
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending', 'resume writes the record once it can');
});

test('a run whose Stop could write neither its record nor its reservation is never disarmed, and resume makes it pending', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const unblockRecord = blockWrite(join(one.runFolder, TRACE_ATTACHMENT_FILE));
  const unblockReservation = blockWrite(join(s.stateDir, 'reservation.json'));
  assert.throws(() => window.markPending(one.runId), /EISDIR/);
  assert.equal(window.reservation().state, 'armed');
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED, 'the armed reservation keeps the traces required');
  window.disarm(one.runId);
  assert.equal(window.reservation()?.runId, one.runId, 'a later Start does not release a run that reached Stop');
  unblockRecord();
  unblockReservation();
  assert.equal(window.resume()?.state, 'pending');
  assert.equal(window.reservation().state, 'pending');
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending');
});

/** The next Start's handling of the inbox (armTraceInbox in src/extension.ts): resume, then release this window's own armed run. */
function nextStart(window) {
  const unresolved = window.resume();
  if (unresolved) return { refused: unresolved };
  const held = window.reservation();
  if (held && window.isMine(held) && held.state === 'armed') window.disarm(held.runId);
  return {};
}

test('a Stop that cannot take the transition lock keeps its run: the next Start resumes it as pending and never releases it', (t) => {
  const s = station(t);
  s.live.add(100).add(300);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const lock = join(s.stateDir, 'reservation.lock');
  // Another window holds the transition lock for longer than Stop waits for it.
  writeFileSync(lock, JSON.stringify({ pid: 300, token: 'host-300', nonce: randomUUID() }));
  assert.throws(() => window.markPending(one.runId), /Another VS Code window is updating the trace inbox reservation/);
  assert.equal(window.reservation().state, 'armed');
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED, 'the armed reservation keeps the traces required');
  rmSync(lock);
  const start = nextStart(window);
  assert.equal(window.reservation()?.state, 'pending', 'the next Start never releases a run that reached Stop');
  assert.equal(start.refused?.runId, one.runId, 'it completes the pending transition, so the Start is refused with the guide');
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending');
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED, 'no trace check or launch');
  window.disarm(one.runId);
  assert.equal(window.reservation()?.state, 'pending');

  // After a reload the window that stopped has gone: its armed run becomes pending, never released.
  const two = s.run('20261209-110000-bbbb');
  window.abandon(one.runId, one.runFolder, 'synthetic reason');
  const ended = s.store(150);
  s.live.add(150);
  ended.arm(two);
  writeFileSync(lock, JSON.stringify({ pid: 300, token: 'host-300', nonce: randomUUID() }));
  assert.throws(() => ended.markPending(two.runId), /Another VS Code window is updating the trace inbox reservation/);
  rmSync(lock);
  s.live.delete(150);
  const reloaded = s.store(200, LATER);
  assert.equal(nextStart(reloaded).refused?.runId, two.runId);
  assert.equal(reloaded.reservation()?.state, 'pending');
  assert.equal(readTraceAttachment(two.runFolder)?.state, 'pending');
});

test('two windows that saw the same ended lock holder: the one that recovers second never removes the lock the first took', (t) => {
  const s = station(t);
  s.live.add(100).add(200);
  const lock = join(s.stateDir, 'reservation.lock');
  mkdirSync(s.stateDir, { recursive: true });
  // A window ended while it held the transition lock (the bare-PID form of earlier builds).
  writeFileSync(lock, '999');
  const one = s.run('20261209-100000-aaaa');
  const two = s.run('20261209-110000-bbbb');
  let held;
  let aHolds = false;
  let intact;
  let checks = 0;
  const overlaps = [];
  const a = s.store(100, START, undefined, { now: () => { held = readFileSync(lock, 'utf8'); return SYNTHETIC_NOW(); } });
  const b = s.store(200, START, undefined, {
    alive: (pid) => {
      if (pid === 999 && held === undefined) {
        // Between B's read of the ended holder and its recovery, A recovers the lock, takes it and still holds it.
        a.abandon(one.runId, one.runFolder, 'synthetic reason');
        writeFileSync(lock, held);
        aHolds = true;
      }
      if (pid === 100 && aHolds && ++checks === 3) {
        intact = readFileSync(lock, 'utf8') === held;
        rmSync(lock);
        aHolds = false;
      }
      return s.live.has(pid);
    },
    now: () => {
      if (aHolds) overlaps.push('B ran its transition while A held the lock');
      return SYNTHETIC_NOW();
    },
  });
  assert.equal(b.abandon(two.runId, two.runFolder, 'synthetic reason').state, 'abandoned');
  assert.deepEqual(overlaps, [], 'only one window runs a transition at a time');
  assert.equal(intact, true, 'A\'s lock was still its own when A released it');
  assert.deepEqual(readdirSync(s.stateDir), [], 'no lock or recovery claim is left');
});

test('the transition lock: an ended holder\'s lock is recovered; a live holder\'s, or one that names no holder, never', (t) => {
  const s = station(t);
  s.live.add(100).add(300);
  const lock = join(s.stateDir, 'reservation.lock');
  const window = s.store(100);
  mkdirSync(s.stateDir, { recursive: true });
  const transition = (runId) => window.abandon(runId, s.run(runId).runFolder, 'synthetic reason');

  const ended = JSON.stringify({ pid: 999, token: 'host-999', nonce: 'n-1' });
  writeFileSync(lock, ended);
  assert.equal(transition('20261209-100000-aaaa').state, 'abandoned', 'a lock whose holder has ended is recovered');

  const earlier = JSON.stringify({ pid: 100, token: 'an earlier host', nonce: 'n-2' });
  writeFileSync(lock, earlier);
  assert.equal(transition('20261209-110000-bbbb').state, 'abandoned', 'this PID under another token is an earlier host that has ended');

  const stranded = JSON.stringify({ pid: 999, token: 'host-999', nonce: 'n-3' });
  writeFileSync(lock, stranded);
  writeFileSync(traceLockClaim(lock, stranded), JSON.stringify({ pid: 998, token: 'host-998', nonce: 'n-4' }));
  assert.equal(transition('20261209-120000-cccc').state, 'abandoned', 'a recovery that ended midway does not block the lock');
  assert.deepEqual(readdirSync(s.stateDir), [], 'no lock or claim is left');

  const live = JSON.stringify({ pid: 300, token: 'host-300', nonce: 'n-5' });
  writeFileSync(lock, live);
  assert.throws(() => transition('20261209-130000-dddd'), /Another VS Code window is updating the trace inbox reservation/);
  assert.equal(readFileSync(lock, 'utf8'), live, 'a live holder\'s lock is never removed');
  assert.equal(readTraceAttachment(s.run('20261209-130000-dddd').runFolder), undefined, 'and nothing is written');

  // An empty or partial lock (an interrupted earlier test build) names no holder: never removed, and the refusal says how.
  for (const legacy of ['', '{"pid":999,"tok']) {
    writeFileSync(lock, legacy);
    assert.throws(() => transition('20261209-140000-eeee'), { message: traceLockUnverifiableMessage(s.stateDir) });
    assert.equal(readFileSync(lock, 'utf8'), legacy, 'a lock that names no holder is left byte for byte');
  }
  assert.equal(readTraceAttachment(s.run('20261209-140000-eeee').runFolder), undefined);
});

/** Records every write and link the store makes to a lock or claim name (not to their temporary names) until the test ends. */
function watchLockNames(t, stateDir) {
  const { writeFileSync: write, linkSync: link } = fsModule;
  const lockName = (file) => typeof file === 'string' && file.startsWith(join(stateDir, 'reservation.lock')) && !file.endsWith('.tmp');
  const writes = [];
  const links = [];
  fsModule.writeFileSync = function watchedWrite(file, ...rest) {
    if (lockName(file)) writes.push(file);
    return write.call(this, file, ...rest);
  };
  fsModule.linkSync = function watchedLink(from, to) {
    const content = readFileSync(from, 'utf8');
    const result = link.call(this, from, to);
    if (lockName(to)) links.push({ to, content });
    return result;
  };
  t.after(() => {
    fsModule.writeFileSync = write;
    fsModule.linkSync = link;
  });
  return { writes, links };
}

test('a lock or claim is published complete: written under a temporary name, then linked, never written in place', (t) => {
  const s = station(t);
  s.live.add(100);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const lock = join(s.stateDir, 'reservation.lock');
  // An ended holder's lock, so the transition publishes a recovery claim as well as its own lock.
  const ended = JSON.stringify({ pid: 999, token: 'host-999', nonce: randomUUID() });
  writeFileSync(lock, ended);
  const seen = watchLockNames(t, s.stateDir);
  assert.equal(window.markPending(one.runId)?.state, 'pending');
  assert.deepEqual(seen.writes, [], 'no lock or claim is ever written in place, so none is ever seen partly written');
  assert.deepEqual(seen.links.map((entry) => entry.to), [traceLockClaim(lock, ended), lock], 'the claim, then the lock, are each linked');
  for (const { content } of seen.links) {
    const holder = JSON.parse(content);
    assert.deepEqual(Object.keys(holder), ['pid', 'token', 'nonce']);
    assert.equal(holder.pid, 100);
    assert.match(holder.nonce, /^[0-9a-f-]{36}$/, 'each from a temporary file that already holds the complete holder record');
  }
  assert.deepEqual(readdirSync(s.stateDir), ['reservation.json'], 'no lock, claim or temporary name is left');
});

test('a host that ends while it publishes the lock leaves no partial lock: a later window takes it at once', (t) => {
  const s = station(t);
  s.live.add(100);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const lock = join(s.stateDir, 'reservation.lock');
  const write = fsModule.writeFileSync;
  t.after(() => {
    fsModule.writeFileSync = write;
  });
  let during;
  let leftover;
  // The host ends partway through writing the lock's content: what it wrote holds only part of it.
  fsModule.writeFileSync = function interruptedWrite(file, data, ...rest) {
    if (typeof file !== 'string' || !file.startsWith(lock)) return write.call(this, file, data, ...rest);
    fsModule.writeFileSync = write;
    write(file, String(data).slice(0, 10));
    leftover = { file, content: readFileSync(file, 'utf8') };
    during = existsSync(lock) ? readFileSync(lock, 'utf8') : undefined;
    throw Object.assign(new Error('synthetic end of the host'), { code: 'EIO' });
  };
  assert.throws(() => window.markPending(one.runId), /synthetic end of the host/);
  assert.equal(during, undefined, 'while the lock\'s content was being written, no lock existed');
  // What the ended host left on disk stays (its cleanup never ran); a later window never reads it.
  write(leftover.file, leftover.content);
  s.live.delete(100);
  const later = s.store(200, LATER);
  const started = Date.now();
  assert.equal(nextStart(later).refused?.runId, one.runId, 'a later window takes the lock and makes the run pending');
  assert.ok(Date.now() - started < 500, 'without waiting out a partial lock');
  assert.equal(later.reservation().state, 'pending');
  assert.deepEqual(readdirSync(s.stateDir).filter((name) => name !== 'reservation.json' && name !== 'reservation.lock' && !name.endsWith('.tmp')), []);
  assert.equal(existsSync(lock), false, 'no lock is left');
});

test('a chain of recovery claims left by ended windows is recovered up to 64 levels deep; a running or unverifiable claimant is waited for', (t) => {
  const s = station(t);
  s.live.add(100).add(300);
  const lock = join(s.stateDir, 'reservation.lock');
  const window = s.store(100);
  mkdirSync(s.stateDir, { recursive: true });
  const transition = (runId) => window.abandon(runId, s.run(runId).runFolder, 'synthetic reason');
  const holder = (pid) => JSON.stringify({ pid, token: `host-${pid}`, nonce: randomUUID() });
  // An ended lock holder, then one claim per level, each left by a window that ended while it recovered the level above.
  const plant = (claimants) => {
    let target = lock;
    let content = holder(999);
    const files = [[lock, content]];
    writeFileSync(lock, content);
    for (const claimant of claimants) {
      const claim = traceLockClaim(target, content);
      writeFileSync(claim, claimant);
      files.push([claim, claimant]);
      target = claim;
      content = claimant;
    }
    return files;
  };
  plant([holder(998), holder(997), holder(996)]);
  assert.equal(transition('20261209-100000-aaaa').state, 'abandoned', 'claims ended three deep do not block the lock');
  assert.deepEqual(readdirSync(s.stateDir), [], 'no lock or claim is left');
  plant([holder(998), holder(997)]);
  assert.equal(transition('20261209-110000-bbbb').state, 'abandoned', 'nor two deep');
  assert.deepEqual(readdirSync(s.stateDir), []);

  for (const [blocker, refusal] of [
    [holder(300), /Another VS Code window is updating the trace inbox reservation/],
    ['', { message: traceLockUnverifiableMessage(s.stateDir) }],
  ]) {
    const files = plant([holder(998), blocker]);
    assert.throws(() => transition('20261209-120000-cccc'), refusal);
    for (const [file, content] of files) assert.equal(readFileSync(file, 'utf8'), content, 'a running or unverifiable claimant keeps every level');
    for (const [file] of files) rmSync(file);
  }
  assert.equal(readTraceAttachment(s.run('20261209-120000-cccc').runFolder), undefined, 'and nothing is written');

  // WORK 37 (b): 64 levels of claims are still recovered in one pass; a 65th level is refused at once with its own
  // remedy, and every level is left as it was.
  const levels = (count) => Array.from({ length: count }, (_, i) => holder(900 - i));
  plant(levels(64));
  assert.equal(transition('20261209-130000-dddd').state, 'abandoned', 'claims ended 64 deep do not block the lock');
  assert.deepEqual(readdirSync(s.stateDir), [], 'no lock or claim is left');
  const deep = plant(levels(65));
  assert.throws(() => transition('20261209-140000-eeee'), { message: traceLockChainMessage(s.stateDir) });
  assert.match(traceLockChainMessage(s.stateDir), /more than 64 recovery claims.*delete the reservation\.lock files in that folder \(keep reservation\.json\)/);
  for (const [file, content] of deep) assert.equal(readFileSync(file, 'utf8'), content, 'a chain too deep keeps every level');
  assert.equal(readTraceAttachment(s.run('20261209-140000-eeee').runFolder), undefined, 'and nothing is written');
});

test('WORK 37 (a): a lock link the file system keeps refusing while no lock exists is reported as a storage error', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  const link = fsModule.linkSync;
  t.after(() => { fsModule.linkSync = link; });
  fsModule.linkSync = function refusedLink(existing, target, ...rest) {
    if (typeof target === 'string' && target.endsWith('reservation.lock')) throw Object.assign(new Error('synthetic refusal'), { code: 'EPERM' });
    return link.call(this, existing, target, ...rest);
  };
  assert.throws(() => window.markPending(one.runId), { message: traceLockStorageMessage(s.stateDir, 'EPERM') });
  assert.match(traceLockStorageMessage(s.stateDir, 'EPERM'), /could not create the trace inbox lock in .*\(EPERM\) while no other window held it/);
  assert.equal(window.reservation().state, 'armed', 'nothing is changed');
  assert.deepEqual(readdirSync(s.stateDir), ['reservation.json'], 'and nothing is left behind');
  fsModule.linkSync = link;
  // While another window holds the lock, the same wait still names that window, not storage.
  s.live.add(300);
  writeFileSync(join(s.stateDir, 'reservation.lock'), JSON.stringify({ pid: 300, token: 'host-300', nonce: randomUUID() }));
  assert.throws(() => window.markPending(one.runId), /Another VS Code window is updating the trace inbox reservation/);
});

test('WORK 37: a reload keeps an armed run whose capture root is unavailable, and writes its record once the root returns', (t) => {
  const fileOps = { readFileSync: fsModule.readFileSync, writeFileSync: fsModule.writeFileSync };
  t.after(() => Object.assign(fsModule, fileOps));
  /** Makes reads and writes under `folder` fail with `code`, as an unreadable or unplugged capture drive does. */
  const failing = (folder, code) => {
    for (const [name, original] of Object.entries(fileOps)) {
      fsModule[name] = function unavailable(file, ...rest) {
        if (typeof file === 'string' && file.startsWith(folder)) throw Object.assign(new Error(`synthetic ${code}`), { code });
        return original.call(this, file, ...rest);
      };
    }
    return () => Object.assign(fsModule, fileOps);
  };
  const variants = [
    ['the capture root is missing', (s) => {
      renameSync(s.captures, `${s.captures}-away`);
      return () => renameSync(`${s.captures}-away`, s.captures);
    }],
    ['the run folder cannot be read (EIO)', (s, one) => failing(one.runFolder, 'EIO')],
    ['the capture root cannot be read (EACCES)', (s) => failing(s.captures, 'EACCES')],
  ];
  for (const [name, unavailable] of variants) {
    const s = station(t);
    s.live.add(100).add(300);
    const stopped = s.store(100);
    const one = s.run('20261209-100000-aaaa');
    stopped.arm(one);
    // Stop never got the lock, then the window reloaded: the armed reservation is the only evidence of required traces.
    const lock = join(s.stateDir, 'reservation.lock');
    writeFileSync(lock, JSON.stringify({ pid: 300, token: 'host-300', nonce: randomUUID() }));
    assert.throws(() => stopped.markPending(one.runId), /Another VS Code window is updating/);
    rmSync(lock);
    s.live.delete(100);
    const restore = unavailable(s, one);
    const reloaded = s.store(200, LATER);
    assert.equal(nextStart(reloaded).refused?.runId, one.runId, `${name}: the next Start is refused with the run`);
    assert.deepEqual([reloaded.reservation()?.runId, reloaded.reservation()?.state], [one.runId, 'pending'], `${name}: the reservation is kept`);
    assert.deepEqual(traceAttachmentPolicy(reloaded.attachment(one.runId, one.runFolder)), BLOCKED, `${name}: no trace check or launch`);
    restore();
    assert.equal(readTraceAttachment(one.runFolder), undefined, `${name}: no record was written into the unavailable folder`);
    assert.equal(reloaded.resume()?.runId, one.runId, `${name}: once the root returns, resume returns the run`);
    assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending', `${name}: and writes its pending record`);
    assert.deepEqual(traceAttachmentPolicy(reloaded.attachment(one.runId, one.runFolder)), BLOCKED);
  }
});

test('round 10: a first Start on a fresh root arms after its run folder exists; a host gone at the Start prompt leaves a pending run', (t) => {
  const s = station(t);
  // The production layout on first use: `<root>/captures/run-<id>`, with `captures` not created yet.
  rmSync(s.captures, { recursive: true });
  const one = { runId: '20261209-100000-aaaa', runFolder: join(s.captures, 'run-20261209-100000-aaaa'), inbox: s.inbox };
  assert.equal(s.store(100).arm(one).status, 'armed');
  assert.deepEqual(readdirSync(one.runFolder), [], 'the reservation names a run folder that exists (empty) once it is armed');
  // The host ended at the Start prompt; the operator may already have started NI I/O Trace and DETT.
  const reloaded = s.store(200, LATER);
  const resumed = reloaded.resume();
  assert.deepEqual([resumed?.runId, resumed?.state], [one.runId, 'pending'], 'after the reload the run is pending');
  assert.equal(readTraceAttachment(one.runFolder)?.state, 'pending', 'with its record in the run folder');
  assert.deepEqual(traceAttachmentPolicy(reloaded.attachment(one.runId, one.runFolder)), BLOCKED);
  reloaded.abandon(one.runId, one.runFolder, 'the host ended at the Start prompt');
  const record = readTraceAttachment(one.runFolder);
  assert.deepEqual([record?.state, record?.reason], ['abandoned', 'the host ended at the Start prompt'], 'abandon writes the record in the folder');
  assert.equal(reloaded.reservation(), undefined, 'and releases the inbox');
  assert.equal(existsSync(join(s.stateDir, 'outcomes')), false, 'nothing is stored outside the run folder');
});

test('round 10: abandoning a run whose folder is not there stores the outcome; resume writes it into the folder once it is back', async (t) => {
  const s = station(t);
  const one = s.run('20261209-100000-aaaa');
  const owner = s.store(100);
  owner.arm(one);
  owner.markPending(one.runId);
  const moved = `${one.runFolder}-moved`;
  renameSync(one.runFolder, moved);
  const window = s.store(200, LATER);
  assert.equal(window.resume()?.runId, one.runId, 'the run is pending while its folder is away');
  const reason = 'the run folder was moved to another disk';
  const abandoned = window.abandon(one.runId, one.runFolder, reason);
  assert.deepEqual([abandoned.state, abandoned.reason], ['abandoned', reason]);
  assert.equal(window.reservation(), undefined, 'the inbox is released once the outcome is stored');
  const stored = join(s.stateDir, 'outcomes', `run-${one.runId}.json`);
  const kept = JSON.parse(readFileSync(stored, 'utf8'));
  assert.deepEqual([kept.schema, kept.runId, kept.runFolder, kept.state, kept.reason, kept.attempts],
    ['lba-trace-outcome@1', one.runId, one.runFolder, 'abandoned', reason, 0]);
  assert.equal(existsSync(one.runFolder), false, 'no folder is created for it');
  for (const reader of [window, s.store(300)]) {
    const record = reader.attachment(one.runId, one.runFolder);
    assert.deepEqual([record?.state, record?.reason], ['abandoned', reason], 'the run reads as abandoned, never as trace-optional');
    assert.deepEqual(traceAttachmentPolicy(record), { check: true, launch: 'confirm', report: 'incomplete' });
  }
  assert.equal(window.resume(), undefined);
  assert.equal(existsSync(stored), true, 'while the folder is away the outcome stays stored');
  renameSync(moved, one.runFolder);
  assert.equal(window.attachment(one.runId, one.runFolder)?.state, 'abandoned', 'its old pending record does not reopen the run');
  assert.equal(window.resume(), undefined);
  const record = readTraceAttachment(one.runFolder);
  assert.deepEqual([record?.state, record?.reason], ['abandoned', reason], 'resume writes the abandoned record with its reason');
  assert.equal(existsSync(stored), false, 'and only then removes the stored outcome');
  assert.equal(window.arm(s.run('20261209-110000-bbbb')).status, 'armed', 'the inbox is free for the next run');

  // Collection respects a stored outcome: a reservation whose release failed afterwards is settled, never copied.
  const s2 = station(t);
  const two = s2.run('20261209-120000-cccc');
  const holder = s2.store(100);
  holder.arm(two);
  holder.markPending(two.runId);
  renameSync(two.runFolder, `${two.runFolder}-moved`);
  const remove = fsModule.rmSync;
  t.after(() => { fsModule.rmSync = remove; });
  fsModule.rmSync = function failing(file, ...rest) {
    if (typeof file === 'string' && file.endsWith('reservation.json')) throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' });
    return remove.call(this, file, ...rest);
  };
  assert.throws(() => holder.abandon(two.runId, two.runFolder, 'moved away'), /synthetic EBUSY/);
  fsModule.rmSync = remove;
  assert.equal(holder.reservation()?.runId, two.runId, 'the release failed after the outcome was stored');
  const collected = await holder.collect(two.runId);
  assert.deepEqual([collected.status, collected.record?.state, collected.record?.reason], ['settled', 'abandoned', 'moved away']);
  assert.equal(s2.calls.length, 0, 'the collector is never called');
  assert.equal(holder.reservation(), undefined, 'the reservation is settled');
});

test('round 10: an abandonment that cannot be stored releases nothing, and the error reaches the caller', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  renameSync(one.runFolder, `${one.runFolder}-moved`);
  writeFileSync(join(s.stateDir, 'outcomes'), 'synthetic file where the outcomes folder goes');
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'moved away'),
    /could not be recorded in its run folder \(.+\) or in .*outcomes \(.+\); nothing was released/);
  assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [one.runId, 'pending'], 'nothing is released');
  assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED);
  assert.equal(nextStart(window).refused?.runId, one.runId, 'the next Start is refused with the run');
});

test('round 10: the first terminal outcome wins: a second abandon keeps the first reason, and a copied run is never abandoned', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  window.abandon(one.runId, one.runFolder, 'the first reason');
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'a second reason'),
    /already abandoned \(the first reason\); that first reason is kept/);
  assert.equal(readTraceAttachment(one.runFolder).reason, 'the first reason');

  const two = s.run('20261209-110000-bbbb');
  window.arm(two);
  window.markPending(two.runId);
  renameSync(two.runFolder, `${two.runFolder}-moved`);
  window.abandon(two.runId, two.runFolder, 'stored first');
  assert.throws(() => window.abandon(two.runId, two.runFolder, 'stored second'), /already abandoned \(stored first\); that first reason is kept/);
  assert.equal(window.attachment(two.runId, two.runFolder)?.reason, 'stored first');

  const three = s.run('20261209-120000-cccc');
  window.arm(three);
  window.markPending(three.runId);
  s.replies.push({ status: 'collected', receipt });
  assert.equal((await window.collect(three.runId)).status, 'copied');
  assert.throws(() => window.abandon(three.runId, three.runFolder, 'too late'), /already copied/);
  assert.equal(readTraceAttachment(three.runFolder).state, 'copied');
});

/**
 * Makes a run's record or stored outcome unreadable in one way: invalid contents, a directory at its path (EISDIR), a
 * read that fails with EBUSY, or a read that fails with an error that has no code. Returns the problem a refusal names
 * and how to restore the file.
 */
function spoil(t, file, how) {
  const text = readFileSync(file, 'utf8');
  if (how === 'invalid contents') {
    writeFileSync(file, '{"schema": "lba-trace-attachment@1", "state": ');
    return { problem: 'invalid contents', restore: () => writeFileSync(file, text) };
  }
  if (how === 'EISDIR') {
    rmSync(file);
    mkdirSync(file);
    return { problem: 'EISDIR', restore: () => { rmSync(file, { recursive: true }); writeFileSync(file, text); } };
  }
  const read = fsModule.readFileSync;
  t.after(() => { fsModule.readFileSync = read; });
  const failure = how === 'EBUSY'
    ? Object.assign(new Error('synthetic EBUSY: resource busy or locked'), { code: 'EBUSY' })
    : new Error('synthetic read failure without a code');
  fsModule.readFileSync = function spoiled(target, ...rest) {
    if (target === file) throw failure;
    return read.call(this, target, ...rest);
  };
  return { problem: how === 'EBUSY' ? 'EBUSY' : 'Error: synthetic read failure without a code', restore: () => { fsModule.readFileSync = read; } };
}

const SPOILS = ['invalid contents', 'EISDIR', 'EBUSY', 'no code'];

/** A refusal that names the unreadable file and its problem, records nothing and says to retry once it can be read. */
const unreadableRefusal = (file, problem) => (error) => {
  assert.ok(error.message.includes(` in ${file} (${problem}), `), error.message);
  assert.match(error.message, /records no other outcome and keeps the run's trace inbox reservation\. Try again once that file can be read\.$/);
  return true;
};

test('round 11 (a): an abandon while the run\'s copied or abandoned record cannot be read is refused; nothing is written or released', async (t) => {
  const refusing = refuseRemoval(t);
  const s = station(t);
  const reservation = join(s.stateDir, 'reservation.json');
  const outcomes = join(s.stateDir, 'outcomes');
  const window = s.store(100);
  const refusesEveryWay = (run) => {
    const file = join(run.runFolder, TRACE_ATTACHMENT_FILE);
    const first = readFileSync(file, 'utf8');
    for (const how of SPOILS) {
      const spoiled = spoil(t, file, how);
      assert.throws(() => window.abandon(run.runId, run.runFolder, 'a later reason'), unreadableRefusal(file, spoiled.problem), how);
      spoiled.restore();
      assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [run.runId, 'pending'], `${how}: the reservation is kept`);
      assert.equal(existsSync(outcomes), false, `${how}: no outcome is stored`);
      assert.equal(readFileSync(file, 'utf8'), first, `${how}: once the record can be read, the first outcome is intact`);
    }
  };

  const one = s.run('20261209-100000-aaaa');
  await copiedUnreleased(s, refusing, window, one);
  refusesEveryWay(one);
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'a later reason'), /already copied/);
  assert.equal(window.resume(), undefined, 'once it can be read, the copied run is settled');
  assert.deepEqual(readTraceAttachment(one.runFolder).files, { dett: 1, iotrace: 2 });

  const two = s.run('20261209-110000-bbbb');
  window.arm(two);
  window.markPending(two.runId);
  refusing.add(reservation);
  assert.throws(() => window.abandon(two.runId, two.runFolder, 'the first reason'), /EPERM/);
  refusing.delete(reservation);
  refusesEveryWay(two);
  assert.throws(() => window.abandon(two.runId, two.runFolder, 'a later reason'), /already abandoned \(the first reason\); that first reason is kept/);
  assert.equal(readTraceAttachment(two.runFolder).reason, 'the first reason');
  assert.equal(window.resume(), undefined);

  // An abandoned record written without a reason is still the first outcome.
  const three = s.run('20261209-120000-cccc');
  window.arm(three);
  window.markPending(three.runId);
  const file = join(three.runFolder, TRACE_ATTACHMENT_FILE);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), state: 'abandoned' }));
  assert.throws(() => window.abandon(three.runId, three.runFolder, 'a later reason'), /already abandoned \(no reason recorded\)/);
  assert.equal(readTraceAttachment(three.runFolder).reason, undefined);
});

test('round 11 (b): a record that names another run is never taken for no outcome: abandon and collection are refused', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  const file = join(one.runFolder, TRACE_ATTACHMENT_FILE);
  const own = JSON.parse(readFileSync(file, 'utf8'));
  for (const state of ['pending', 'copied']) {
    const text = JSON.stringify({ ...own, runId: '20261209-090000-zzzz', state });
    writeFileSync(file, text);
    assert.throws(() => window.abandon(one.runId, one.runFolder, 'a reason'), unreadableRefusal(file, 'it names run "20261209-090000-zzzz"'), state);
    s.replies.push({ status: 'collected', receipt });
    const collected = await window.collect(one.runId);
    s.replies.length = 0;
    assert.equal(collected.status, 'pending', state);
    assert.ok(collected.remedy.includes(`${file} (it names run "20261209-090000-zzzz")`), collected.remedy);
    assert.equal(s.calls.length, 0, `${state}: the collector is not called`);
    assert.equal(readFileSync(file, 'utf8'), text, `${state}: the other run's record is not changed`);
    assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [one.runId, 'pending'], `${state}: the reservation is kept`);
    assert.equal(window.resume()?.runId, one.runId, `${state}: resume neither settles nor releases the run`);
    assert.equal(existsSync(join(s.stateDir, 'outcomes')), false);
  }
});

test('round 11 (c): a stored abandonment that cannot be read is never taken for no outcome: no collection, no release', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  renameSync(one.runFolder, `${one.runFolder}-moved`);
  const remove = fsModule.rmSync;
  t.after(() => { fsModule.rmSync = remove; });
  fsModule.rmSync = function failing(target, ...rest) {
    if (typeof target === 'string' && target.endsWith('reservation.json')) throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' });
    return remove.call(this, target, ...rest);
  };
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'moved away'), /synthetic EBUSY/);
  fsModule.rmSync = remove;
  const stored = join(s.stateDir, 'outcomes', `run-${one.runId}.json`);
  assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [one.runId, 'pending'], 'the outcome is stored; its release failed');
  for (const how of SPOILS) {
    const spoiled = spoil(t, stored, how);
    s.replies.push({ status: 'collected', receipt });
    const collected = await window.collect(one.runId);
    s.replies.length = 0;
    assert.equal(collected.status, 'pending', how);
    assert.ok(collected.remedy.includes(` in ${stored} (${spoiled.problem}), `), collected.remedy);
    assert.equal(s.calls.length, 0, `${how}: the collector is never called`);
    assert.deepEqual(traceAttachmentPolicy(window.attachment(one.runId, one.runFolder)), BLOCKED, `${how}: the gates stay closed`);
    assert.equal(window.resume()?.runId, one.runId, `${how}: resume keeps the run pending`);
    assert.throws(() => window.abandon(one.runId, one.runFolder, 'a later reason'), unreadableRefusal(stored, spoiled.problem), how);
    spoiled.restore();
    assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [one.runId, 'pending'], `${how}: the reservation is kept`);
  }
  assert.equal(window.resume(), undefined, 'once the outcome can be read, resume settles the run');
  assert.equal(window.reservation(), undefined);
  assert.equal(s.calls.length, 0, 'still with no collection');
  const record = window.attachment(one.runId, one.runFolder);
  assert.deepEqual([record?.state, record?.reason], ['abandoned', 'moved away']);
});

test('round 11 (d): an outcome that appears while the collector runs is never overwritten by copied', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const appearing = (run, write) => {
    window.arm(run);
    window.markPending(run.runId);
    const file = join(run.runFolder, TRACE_ATTACHMENT_FILE);
    s.replies.push(() => {
      write(file, JSON.parse(readFileSync(file, 'utf8')));
      return { status: 'collected', receipt };
    });
    return file;
  };

  const one = s.run('20261209-100000-aaaa');
  const oneFile = appearing(one, (file, record) => writeFileSync(file, JSON.stringify({ ...record, state: 'abandoned', reason: 'abandoned meanwhile' })));
  const abandoned = await window.collect(one.runId);
  assert.deepEqual([abandoned.status, abandoned.record?.state, abandoned.record?.reason], ['settled', 'abandoned', 'abandoned meanwhile']);
  assert.equal(readTraceAttachment(one.runFolder).reason, 'abandoned meanwhile', 'the abandoned record is not overwritten');
  assert.equal(JSON.parse(readFileSync(oneFile, 'utf8')).files, undefined);
  assert.equal(window.reservation(), undefined, 'the run is settled');
  assert.equal(s.checks.length, 0, 'an abandoned run is not checked');

  const two = s.run('20261209-110000-bbbb');
  appearing(two, (file, record) => writeFileSync(file, JSON.stringify({ ...record, state: 'copied', attempts: 7, files: { dett: 1, iotrace: 9 } })));
  const copied = await window.collect(two.runId);
  assert.deepEqual([copied.status, copied.record?.attempts], ['settled', 7]);
  assert.deepEqual(readTraceAttachment(two.runFolder).files, { dett: 1, iotrace: 9 }, 'the earlier copied record is kept');
  assert.deepEqual(s.checks, [{ runFolder: two.runFolder, runId: two.runId }], 'its one check is queued');

  const three = s.run('20261209-120000-cccc');
  const threeFile = appearing(three, (file) => writeFileSync(file, '{"schema": '));
  const unreadable = await window.collect(three.runId);
  assert.equal(unreadable.status, 'pending');
  assert.equal(unreadable.result, undefined);
  assert.ok(unreadable.remedy.includes(` in ${threeFile} (invalid contents), `), unreadable.remedy);
  assert.match(unreadable.remedy, /The traces this collection copied are in the run folder\.$/);
  assert.equal(readFileSync(threeFile, 'utf8'), '{"schema": ', 'the unreadable record is not overwritten');
  assert.deepEqual([window.reservation()?.runId, window.reservation()?.state], [three.runId, 'pending'], 'the reservation is kept');
  assert.equal(s.calls.length, 3);
});

/** The collector results without a receipt: a busy export, a conflicting run folder and a helper failure. */
const NO_RECEIPT = [
  busy,
  { status: 'conflict', message: 'The run folder already holds a different trace set. Check it, then retry.' },
  { status: 'io-error', message: 'Trace collection failed: synthetic helper failure.' },
];

/** A fresh station whose collector creates its helper, runs `during` on the run's record, then returns `result`. */
async function collectWhile(t, result, during = () => {}) {
  const s = station(t);
  const window = s.store(100, START, undefined, { spawn: s.spawn });
  const run = s.run('20261209-100000-aaaa');
  window.arm(run);
  window.markPending(run.runId);
  const file = join(run.runFolder, TRACE_ATTACHMENT_FILE);
  const own = JSON.parse(readFileSync(file, 'utf8'));
  let text;
  s.replies.push((request) => {
    request.spawn('powershell.exe', []);
    text = during(file, own);
    return result;
  });
  const outcome = await window.collect(run.runId);
  return { s, window, run, file, outcome, text };
}

test('round 12: a collection that ends without a receipt settles an outcome that appeared meanwhile; with none it writes the retry record', async (t) => {
  for (const result of NO_RECEIPT) {
    const label = result.status;
    const abandoned = await collectWhile(t, result, (file, own) => {
      const text = JSON.stringify({ ...own, state: 'abandoned', reason: 'abandoned meanwhile' });
      writeFileSync(file, text);
      return text;
    });
    assert.deepEqual([abandoned.outcome.status, abandoned.outcome.record?.reason], ['settled', 'abandoned meanwhile'], label);
    assert.equal(readFileSync(abandoned.file, 'utf8'), abandoned.text, `${label}: the abandoned record and its reason are not overwritten`);
    assert.equal(abandoned.window.reservation(), undefined, `${label}: the abandoned run is settled`);
    assert.deepEqual(abandoned.s.checks, [], `${label}: an abandoned run is not checked`);

    const copied = await collectWhile(t, result, (file, own) => {
      const text = JSON.stringify({ ...own, state: 'copied', attempts: 7, files: { dett: 1, iotrace: 9 } });
      writeFileSync(file, text);
      return text;
    });
    assert.deepEqual([copied.outcome.status, copied.outcome.record?.attempts], ['settled', 7], label);
    assert.equal(readFileSync(copied.file, 'utf8'), copied.text, `${label}: the copied record is not overwritten`);
    assert.equal(copied.window.reservation(), undefined, `${label}: the copied run is settled`);
    assert.deepEqual(copied.s.checks, [{ runFolder: copied.run.runFolder, runId: copied.run.runId }], `${label}: its one check is queued`);

    const none = await collectWhile(t, result);
    assert.deepEqual([none.outcome.status, none.outcome.remedy, none.outcome.result], ['pending', result.message, result], label);
    const retry = readTraceAttachment(none.run.runFolder);
    assert.deepEqual([retry.state, retry.attempts, retry.remedy], ['pending', 1, result.message], `${label}: the retry record is written`);
    assert.deepEqual([none.window.reservation()?.state, none.window.reservation()?.attempts], ['pending', 1]);
    assert.equal(none.window.reservation()?.helperPid, undefined, `${label}: the exited helper is not kept`);
  }
});

test('round 12: a collection that ends without a receipt keeps a record that cannot be read or names another run, and an unconfirmed helper', async (t) => {
  const kept = (done, label) => {
    assert.equal(readFileSync(done.file, 'utf8'), done.text, `${label}: the record is not overwritten`);
    const held = done.window.reservation();
    assert.deepEqual([held?.runId, held?.state, held?.attempts, held?.remedy], [done.run.runId, 'pending', 1, done.outcome.result.message],
      `${label}: the reservation is kept and records the attempt`);
    assert.deepEqual(traceAttachmentPolicy(done.window.attachment(done.run.runId, done.run.runFolder)), BLOCKED, `${label}: the gates stay closed`);
  };
  for (const result of NO_RECEIPT) {
    const label = result.status;
    const unreadable = await collectWhile(t, result, (file) => {
      writeFileSync(file, '{"schema": ');
      return '{"schema": ';
    });
    assert.equal(unreadable.outcome.status, 'pending', label);
    assert.ok(unreadable.outcome.remedy.includes(` in ${unreadable.file} (invalid contents), `), unreadable.outcome.remedy);
    assert.ok(unreadable.outcome.remedy.endsWith(`Try again once that file can be read. This collection did not complete: ${result.message}`),
      unreadable.outcome.remedy);
    kept(unreadable, `${label} unreadable`);
    assert.equal(unreadable.window.reservation()?.helperPid, undefined, `${label}: the exited helper is not kept`);

    const other = await collectWhile(t, result, (file, own) => {
      const text = JSON.stringify({ ...own, runId: '20261209-090000-zzzz' });
      writeFileSync(file, text);
      return text;
    });
    assert.equal(other.outcome.status, 'pending', label);
    assert.ok(other.outcome.remedy.includes(`${other.file} (it names run "20261209-090000-zzzz")`), other.outcome.remedy);
    kept(other, `${label} another run`);
  }

  // A helper whose exit is unconfirmed keeps its identity on the kept reservation, so no retry or abandon runs under it.
  const unconfirmed = { status: 'io-error', cleanup: 'unconfirmed', message: 'The trace collection helper did not exit.' };
  const running = await collectWhile(t, unconfirmed, (file) => {
    writeFileSync(file, '{"schema": ');
    return '{"schema": ';
  });
  assert.equal(running.outcome.status, 'pending');
  kept(running, 'unconfirmed');
  assert.equal(running.window.reservation()?.helperPid, HELPER, 'the unconfirmed helper is kept');
});

/** This window's pending run whose collection ended with its helper's exit unconfirmed: the helper is still running. */
async function unconfirmedRun(s, window) {
  const run = s.run('20261209-100000-aaaa');
  window.arm(run);
  window.markPending(run.runId);
  s.replies.push(startedHelper(s, unconfirmedExit));
  assert.equal((await window.collect(run.runId)).status, 'pending');
  assert.equal(window.reservation()?.helperPid, HELPER);
  return { ...run, file: join(run.runFolder, TRACE_ATTACHMENT_FILE) };
}

/** The run's record turned terminal by a transition that ended before it released the reservation. */
function terminalRecord(file, state) {
  const own = JSON.parse(readFileSync(file, 'utf8'));
  const text = JSON.stringify(state === 'copied'
    ? { ...own, state, attempts: 7, files: { dett: 1, iotrace: 9 } }
    : { ...own, state, reason: 'abandoned meanwhile' });
  writeFileSync(file, text);
  return text;
}

test('round 12b (a): an outcome that appears while a collection\'s helper exit is unconfirmed keeps the reservation and that helper', async (t) => {
  for (const state of ['copied', 'abandoned']) {
    const s = station(t);
    s.live.add(100);
    s.created.set(HELPER, Date.parse(HELPER_START));
    const window = s.store(100, START, undefined, { spawn: s.spawn });
    const run = s.run('20261209-100000-aaaa');
    window.arm(run);
    window.markPending(run.runId);
    const file = join(run.runFolder, TRACE_ATTACHMENT_FILE);
    let text;
    s.replies.push((request) => {
      s.live.add(HELPER);
      request.spawn('powershell.exe', []);
      text = terminalRecord(file, state);
      return unconfirmedExit;
    });
    const outcome = await window.collect(run.runId);
    assert.equal(outcome.status, 'pending', state);
    assert.ok(outcome.remedy.endsWith('(Windows PowerShell, PID 4242) could not be verified to have exited, so LBA neither collects nor '
      + 'releases the trace inbox. Wait for it to end, then retry collection.'), outcome.remedy);
    assert.equal(readFileSync(file, 'utf8'), text, `${state}: the terminal record is unchanged`);
    const held = window.reservation();
    assert.deepEqual([held?.runId, held?.state, held?.attempts, held?.helperPid, held?.helperStartedUtc],
      [run.runId, 'pending', 1, HELPER, HELPER_START], `${state}: the reservation is kept with the helper's identity`);
    assert.deepEqual(s.checks, [], `${state}: nothing is checked before the release`);
    s.live.delete(HELPER);
    const retry = await window.collect(run.runId);
    assert.deepEqual([retry.status, retry.record?.state], ['settled', state], `${state}: Retry settles once the helper is gone`);
    assert.equal(window.reservation(), undefined, `${state}: released`);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.deepEqual(s.checks, state === 'copied' ? [{ runFolder: run.runFolder, runId: run.runId }] : [], `${state}: a copied run is checked once`);
    assert.equal(s.calls.length, 1, `${state}: the settled run is not collected again`);
  }
});

test('round 12b (b): a Retry of a run already copied or abandoned while its recorded helper may run releases nothing', async (t) => {
  for (const [state, verdict] of [['copied', 'live'], ['abandoned', 'unknown']]) {
    const s = station(t);
    s.live.add(100);
    if (verdict === 'unknown') s.unreadable.add(HELPER);
    const window = s.store(100, START, undefined, { spawn: s.spawn });
    const run = await unconfirmedRun(s, window);
    const text = terminalRecord(run.file, state);
    const retry = await window.collect(run.runId);
    assert.equal(retry.status, 'pending', `${state}, ${verdict} helper`);
    assert.match(retry.remedy, verdict === 'live' ? /PID 4242\) has not exited yet\. Wait for it to end, then retry collection\./
      : /PID 4242\) could not be verified to have exited, so LBA neither collects nor releases the trace inbox\./);
    assert.deepEqual([window.reservation()?.runId, window.reservation()?.helperPid], [run.runId, HELPER], `${state}: the inbox stays reserved`);
    assert.equal(readFileSync(run.file, 'utf8'), text, `${state}: the record is unchanged`);
    assert.deepEqual([s.calls.length, s.checks.length], [1, 0], `${state}: no collection and no check`);
    s.live.delete(HELPER);
    assert.equal((await window.collect(run.runId)).status, 'settled', `${state}: settled once the helper is gone`);
    assert.equal(window.reservation(), undefined);
    assert.equal(s.checks.length, state === 'copied' ? 1 : 0);
  }
});

test('round 12b (c): a resume of a run already copied or abandoned while its recorded helper may run releases nothing', async (t) => {
  for (const [state, verdict] of [['copied', 'live'], ['abandoned', 'unknown']]) {
    const s = station(t);
    s.live.add(100).add(200);
    if (verdict === 'unknown') s.unreadable.add(HELPER);
    const window = s.store(100, START, undefined, { spawn: s.spawn });
    const run = await unconfirmedRun(s, window);
    const text = terminalRecord(run.file, state);
    const label = `${state}, ${verdict} helper`;
    assert.equal(window.resume()?.runId, run.runId, `${label}: its own window keeps the run pending`);
    assert.equal(window.reservation()?.helperPid, HELPER, `${label}: its own window releases nothing`);
    // After a reload (the owner has gone) the next window takes the run over, with its helper, and still releases nothing.
    s.live.delete(100);
    const next = s.store(200);
    const taken = next.resume();
    assert.deepEqual([taken?.runId, taken?.state, taken?.ownerPid, taken?.helperPid], [run.runId, 'pending', 200, HELPER], label);
    assert.deepEqual([next.reservation()?.ownerPid, next.reservation()?.helperPid], [200, HELPER], `${label}: the inbox stays reserved`);
    assert.equal(readFileSync(run.file, 'utf8'), text, `${label}: no record is written`);
    assert.equal(next.attachment(run.runId, run.runFolder)?.state, state, `${label}: the run still reads as its first outcome`);
    assert.deepEqual(s.checks, [], `${label}: nothing is checked before the release`);
    s.live.delete(HELPER);
    assert.equal(next.resume(), undefined, `${label}: settled once the helper is gone`);
    assert.equal(next.reservation(), undefined);
    assert.equal(readFileSync(run.file, 'utf8'), text);
    assert.deepEqual(s.checks, state === 'copied' ? [{ runFolder: run.runFolder, runId: run.runId }] : [], `${label}: a copied run is checked once`);
  }
});

test('round 11: a stored outcome is read strictly: invalid contents or another run is unreadable, never absent; a digest name round-trips', (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  const outcomes = join(s.stateDir, 'outcomes');
  mkdirSync(outcomes, { recursive: true });
  const file = join(outcomes, `run-${one.runId}.json`);
  const valid = {
    schema: 'lba-trace-outcome@1', runId: one.runId, runFolder: one.runFolder, state: 'abandoned', reason: 'stored', attempts: 1,
    updatedUtc: '2026-12-09T10:00:00.000Z',
  };
  const invalid = [
    ['not JSON', '{"schema": '], ['null', 'null'], ['a number', '5'], ['an array', '[]'],
    ['schema', { ...valid, schema: 'lba-trace-outcome@0' }], ['runId', { ...valid, runId: 7 }], ['runFolder', { ...valid, runFolder: null }],
    ['state', { ...valid, state: 'copied' }], ['reason', { ...valid, reason: 3 }], ['attempts', { ...valid, attempts: 1.5 }],
    ['updatedUtc', { ...valid, updatedUtc: 0 }],
  ];
  for (const [label, value] of invalid) {
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    const record = window.attachment(one.runId, one.runFolder);
    assert.deepEqual([record?.state, record?.remedy], ['pending', `The stored trace outcome of this run in ${outcomes} could not be read.`], label);
    assert.throws(() => window.abandon(one.runId, one.runFolder, 'a reason'), unreadableRefusal(file, 'invalid contents'), label);
    assert.equal(window.resume(), undefined, label);
    assert.equal(existsSync(file), true, `${label}: reconcile leaves it`);
    assert.equal(readTraceAttachment(one.runFolder), undefined, `${label}: and writes nothing into the folder`);
  }
  writeFileSync(file, JSON.stringify({ ...valid, runId: '20261209-090000-zzzz' }));
  assert.throws(() => window.abandon(one.runId, one.runFolder, 'a reason'), unreadableRefusal(file, 'it names run "20261209-090000-zzzz"'));
  writeFileSync(file, JSON.stringify(valid));
  assert.deepEqual([window.attachment(one.runId, one.runFolder)?.state, window.attachment(one.runId, one.runFolder)?.reason], ['abandoned', 'stored']);
  assert.equal(window.resume(), undefined);
  assert.deepEqual([readTraceAttachment(one.runFolder)?.state, readTraceAttachment(one.runFolder)?.reason], ['abandoned', 'stored']);
  assert.equal(existsSync(file), false);

  // A run ID that is not a plain name is stored under its digest, and written back from there.
  const odd = s.run('synthetic run 1');
  window.arm(odd);
  window.markPending(odd.runId);
  const moved = `${odd.runFolder}-moved`;
  renameSync(odd.runFolder, moved);
  window.abandon(odd.runId, odd.runFolder, 'moved away');
  const names = readdirSync(outcomes);
  assert.equal(names.length, 1);
  assert.match(names[0], /^run-[0-9a-f]{32}\.json$/);
  assert.equal(window.attachment(odd.runId, odd.runFolder)?.reason, 'moved away');
  renameSync(moved, odd.runFolder);
  assert.equal(window.resume(), undefined);
  assert.deepEqual([readTraceAttachment(odd.runFolder)?.state, readTraceAttachment(odd.runFolder)?.reason], ['abandoned', 'moved away']);
  assert.deepEqual(readdirSync(outcomes), []);
});

test('round 11: reconcile writes only into a record that is missing or pending, at most 64 a call, and never fails resume', (t) => {
  const s = station(t);
  const window = s.store(100);
  const outcomes = join(s.stateDir, 'outcomes');
  mkdirSync(outcomes, { recursive: true });
  const store = (run, name = `run-${run.runId}.json`) => {
    const file = join(outcomes, name);
    writeFileSync(file, JSON.stringify({
      schema: 'lba-trace-outcome@1', runId: run.runId, runFolder: run.runFolder, state: 'abandoned', reason: `stored for ${run.runId}`,
      attempts: 0, updatedUtc: '2026-12-09T10:00:00.000Z',
    }));
    return file;
  };
  const record = (run, value) => {
    const text = JSON.stringify({ schema: 'lba-trace-attachment@1', runId: run.runId, state: 'pending', updatedUtc: '', attempts: 0, ...value });
    writeFileSync(join(run.runFolder, TRACE_ATTACHMENT_FILE), text);
    return text;
  };
  const one = s.run('20261209-100000-aaaa');
  const misnamed = store(one, 'run-20261209-100000-zzzz.json');
  const two = s.run('20261209-110000-bbbb');
  const twoRecord = record(two, { runId: '20261209-090000-yyyy' });
  const twoStored = store(two);
  const three = s.run('20261209-120000-cccc');
  const threeRecord = record(three, { state: 'copied', attempts: 1, files: { dett: 1, iotrace: 1 } });
  const threeStored = store(three);
  const four = s.run('20261209-130000-dddd');
  record(four, {});
  const fourStored = store(four);

  const link = fsModule.linkSync;
  t.after(() => { fsModule.linkSync = link; });
  fsModule.linkSync = () => {
    fsModule.linkSync = link;
    throw Object.assign(new Error('synthetic ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  assert.equal(window.resume(), undefined, 'a lock that cannot be taken does not fail resume');
  assert.deepEqual(readdirSync(outcomes).sort(), [misnamed, twoStored, threeStored, fourStored].map((file) => file.slice(outcomes.length + 1)).sort(),
    'every stored outcome stays');
  assert.equal(readTraceAttachment(four.runFolder).state, 'pending');

  assert.equal(window.resume(), undefined);
  assert.equal(existsSync(misnamed), true, 'a file not named for its run is left alone');
  assert.equal(readTraceAttachment(one.runFolder), undefined);
  assert.equal(readFileSync(join(two.runFolder, TRACE_ATTACHMENT_FILE), 'utf8'), twoRecord, 'another run\'s record is never overwritten');
  assert.equal(existsSync(twoStored), true, 'and its stored outcome stays');
  assert.equal(readFileSync(join(three.runFolder, TRACE_ATTACHMENT_FILE), 'utf8'), threeRecord, 'a copied record is the first outcome and is kept');
  assert.equal(existsSync(threeStored), false, 'and the stored copy is deleted');
  assert.deepEqual([readTraceAttachment(four.runFolder).state, readTraceAttachment(four.runFolder).reason], ['abandoned', `stored for ${four.runId}`]);
  assert.equal(existsSync(fourStored), false);

  const s2 = station(t);
  const later = s2.store(100);
  const runs = Array.from({ length: 65 }, (_, index) => s2.run(`20261209-1000${String(index).padStart(2, '0')}-eeee`));
  mkdirSync(join(s2.stateDir, 'outcomes'), { recursive: true });
  for (const run of runs) {
    writeFileSync(join(s2.stateDir, 'outcomes', `run-${run.runId}.json`), JSON.stringify({
      schema: 'lba-trace-outcome@1', runId: run.runId, runFolder: run.runFolder, state: 'abandoned', reason: 'stored', attempts: 0,
      updatedUtc: '2026-12-09T10:00:00.000Z',
    }));
  }
  assert.equal(later.resume(), undefined);
  assert.deepEqual(readdirSync(join(s2.stateDir, 'outcomes')), [`run-${runs[64].runId}.json`], 'one call writes at most 64');
  assert.equal(readTraceAttachment(runs[64].runFolder), undefined);
  assert.equal(later.resume(), undefined);
  assert.deepEqual(readdirSync(join(s2.stateDir, 'outcomes')), [], 'the next call writes the rest');
  assert.ok(runs.every((run) => readTraceAttachment(run.runFolder)?.state === 'abandoned'));
  assert.equal(later.resume(), undefined, 'an empty outcomes folder changes nothing');
});

test('round 11: a start that did not begin removes its run folder only while it is empty, and logs only a real failure', (t) => {
  const s = station(t);
  const lines = [];
  const output = { appendLine: (line) => lines.push(line) };
  const empty = join(s.captures, 'run-20261209-100000-aaaa');
  mkdirSync(empty);
  removeEmptyRunFolder(empty, output);
  assert.equal(existsSync(empty), false, 'an empty run folder is removed');
  removeEmptyRunFolder(empty, output);
  const used = s.run('20261209-110000-bbbb').runFolder;
  writeFileSync(join(used, 'Capture.xml'), '<synthetic/>');
  removeEmptyRunFolder(used, output);
  assert.equal(existsSync(join(used, 'Capture.xml')), true, 'a folder that is not empty is kept');
  assert.deepEqual(lines, [], 'a folder already gone or not empty is kept quietly');
  const busyFolder = s.run('20261209-120000-cccc').runFolder;
  const rmdir = fsModule.rmdirSync;
  t.after(() => { fsModule.rmdirSync = rmdir; });
  fsModule.rmdirSync = () => { throw Object.assign(new Error('synthetic EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
  removeEmptyRunFolder(busyFolder, output);
  fsModule.rmdirSync = rmdir;
  assert.equal(existsSync(busyFolder), true);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(`the empty run folder ${busyFolder} of a start that did not begin could not be removed. synthetic EBUSY`), lines[0]);
});

test('round 11: a collection reports its leftovers, survives a lost reservation and a non-Error failure, and resume restores its remedy', async (t) => {
  const s = station(t);
  const window = s.store(100);
  const one = s.run('20261209-100000-aaaa');
  window.arm(one);
  window.markPending(one.runId);
  s.replies.push({ status: 'collected', receipt, leftovers: ['.lba-collect-synthetic.partial'] });
  const copied = await window.collect(one.runId);
  assert.deepEqual([copied.status, copied.leftovers], ['copied', ['.lba-collect-synthetic.partial']]);

  const two = s.run('20261209-110000-bbbb');
  window.arm(two);
  window.markPending(two.runId);
  s.replies.push(() => { throw 'synthetic failure that is not an Error'; });
  const failed = await window.collect(two.runId);
  assert.deepEqual([failed.status, failed.remedy], ['pending', 'Trace collection failed: synthetic failure that is not an Error']);
  rmSync(join(two.runFolder, TRACE_ATTACHMENT_FILE));
  assert.equal(window.resume()?.runId, two.runId);
  assert.equal(readTraceAttachment(two.runFolder).remedy, failed.remedy, 'resume writes the missing record with the run\'s remedy');
  window.abandon(two.runId, two.runFolder, 'synthetic test cleanup');

  // The helper's creation time cannot be read, and the reservation is gone before the helper is recorded.
  const helped = s.store(200, LATER, undefined, { spawn: s.spawn, helperCreated: () => { throw new Error('synthetic query failure'); } });
  const three = s.run('20261209-120000-cccc');
  helped.arm(three);
  helped.markPending(three.runId);
  s.replies.push((request) => {
    rmSync(join(s.stateDir, 'reservation.json'));
    request.spawn('powershell.exe', []);
    return busy;
  });
  const lost = await helped.collect(three.runId);
  assert.equal(lost.status, 'pending');
  assert.match(lost.remedy, /could not record the trace collection helper on the inbox reservation \(run 20261209-120000-cccc no longer holds the trace inbox reservation\), so it stopped the helper/);
  assert.equal(s.spawned.at(-1).killed, true, 'the helper that could not be recorded is stopped');
  assert.equal(helped.reservation(), undefined, 'no reservation is written for a run that lost it');
  assert.equal(readTraceAttachment(three.runFolder).state, 'pending', 'its record is not changed');

  // The reservation is lost after the first check, before the transition lock is taken: nothing is collected.
  const fresh = s.store(300, LATER);
  const four = s.run('20261209-130000-dddd');
  fresh.arm(four);
  fresh.markPending(four.runId);
  const link = fsModule.linkSync;
  t.after(() => { fsModule.linkSync = link; });
  fsModule.linkSync = function losing(...args) {
    fsModule.linkSync = link;
    rmSync(join(s.stateDir, 'reservation.json'));
    return link.apply(this, args);
  };
  const calls = s.calls.length;
  s.replies.push({ status: 'collected', receipt });
  const raced = await fresh.collect(four.runId);
  s.replies.length = 0;
  assert.equal(raced.status, 'lost');
  assert.equal(s.calls.length, calls, 'the collector is not called');
  assert.equal(readTraceAttachment(four.runFolder).state, 'pending');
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
  assert.equal(traceInboxPathsProblem('D:\\captures\\run-1', 'C:\\Users\\operator\\NITraces', folderProbe()), undefined);
  assert.ok(traceInboxPathsProblem('\\\\server\\captures\\run-1', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('C:\\Users\\operator\\NITraces\\run-1', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('c:\\users\\operator', 'C:\\Users\\operator\\NITraces'));
  assert.ok(traceInboxPathsProblem('C:\\Users\\operator\\NITraces\\\\', 'C:/Users/operator/NITraces/'));
});

/**
 * Round 14: a synthetic Windows file system for Start's folder check. Every folder is plain unless the case names it a
 * link, a file or an error. The probe offers lstat only: the check never resolves a path (round 15: not even a drive
 * root), so a valid folder reached through an 8.3 short name or a second drive letter is never refused here.
 */
function folderProbe({ links = [], files = [], errors = {} } = {}) {
  const calls = [];
  return {
    calls,
    lstat(folder) {
      calls.push(`lstat ${folder}`);
      if (errors[folder]) throw Object.assign(new Error(`${errors[folder]}: ${folder}`), { code: errors[folder] });
      const link = links.includes(folder);
      const file = files.includes(folder);
      return { isSymbolicLink: () => link, isDirectory: () => !link && !file };
    },
  };
}

const RUN = 'D:\\lba\\captures\\run-1';
const INBOX = 'C:\\Users\\operator\\NITraces';
const PLAIN_LOCAL = /no junction, symbolic link, SUBST drive or mapped network drive on either path/;

test('Start refuses an inbox that is, or is reached through, a junction or symbolic link', () => {
  for (const link of [INBOX, 'C:\\Users\\operator']) {
    const problem = traceInboxPathsProblem(RUN, INBOX, folderProbe({ links: [link] }));
    assert.ok(problem?.startsWith(`Trace collection cannot use ${link}: it is a junction or symbolic link.`), problem);
    assert.match(problem, PLAIN_LOCAL);
  }
});

test('Start refuses a run folder whose ancestor is a junction', () => {
  const probe = folderProbe({ links: ['D:\\lba'] });
  const problem = traceInboxPathsProblem(RUN, INBOX, probe);
  assert.match(problem ?? '', /^Trace collection cannot use D:\\lba: it is a junction or symbolic link\. /);
  assert.match(problem, /labviewBenchmarkActor\.captureStorageRoot/);
  assert.deepEqual(probe.calls, ['lstat D:\\lba'], 'the walk stops at the first link');
});

test('Start refuses a path with a file on it, or a folder it cannot check', () => {
  assert.match(traceInboxPathsProblem(RUN, INBOX, folderProbe({ files: [INBOX] })) ?? '',
    /^Trace collection cannot use C:\\Users\\operator\\NITraces: it is not a folder\. /);
  assert.match(traceInboxPathsProblem(RUN, INBOX, folderProbe({ errors: { 'D:\\lba\\captures': 'EACCES' } })) ?? '',
    /^Trace collection could not check D:\\lba\\captures \(EACCES\)\. /);
  assert.match(traceInboxPathsProblem(RUN, INBOX, { lstat: () => { throw new Error('no drive'); } }) ?? '',
    /^Trace collection could not check D:\\lba \(no drive\)\. /);
  assert.match(traceInboxPathsProblem(RUN, INBOX, { lstat: () => { throw 'gone'; } }) ?? '',
    /^Trace collection could not check D:\\lba \(gone\)\. /);
});

test('a plain local pair passes once every folder of both paths is checked, and no path is resolved', () => {
  const probe = folderProbe();
  assert.equal(traceInboxPathsProblem(`${RUN}\\`, 'c:/Users/operator/NITraces', probe), undefined);
  assert.deepEqual(probe.calls, [
    'lstat D:\\lba', 'lstat D:\\lba\\captures', 'lstat D:\\lba\\captures\\run-1',
    'lstat c:\\Users', 'lstat c:\\Users\\operator', 'lstat c:\\Users\\operator\\NITraces',
  ]);
  // #228 item 20: a drive letter whose root resolves elsewhere (a second letter for the same volume) is the helper's to judge.
  assert.equal(traceInboxPathsProblem('E:\\lba\\captures\\run-1', INBOX, folderProbe()), undefined);
});

test('a plain folder reached through an 8.3 short name passes: no whole-path realpath comparison', () => {
  // As on a host whose %TEMP% is C:\Users\OPERAT~1\AppData\Local\Temp: its realpath spells the long name.
  const probe = folderProbe();
  const run = 'C:\\Users\\OPERAT~1\\AppData\\Local\\Temp\\lba\\captures\\run-1';
  assert.equal(traceInboxPathsProblem(run, 'C:\\Users\\OPERAT~1\\NITraces', probe), undefined);
  assert.ok(probe.calls.includes('lstat C:\\Users\\OPERAT~1'), 'the short-named folder is checked on its own');
});

/** Start's helper check through the real protocol client, with a helper on a volume formatted `fileSystem`. */
const helperCheck = (fileSystem, seen = []) => (request) => {
  seen.push(request);
  return checkTracePaths({ ...request, platform: 'win32', spawn: volumeHelper(fileSystem).spawn });
};

test('Start refuses an exFAT or FAT capture folder or inbox, as every Retry would, through the collection helper itself', async () => {
  for (const fileSystem of ['exFAT', 'FAT32']) {
    const seen = [];
    const problem = await traceStartProblem(RUN, INBOX, helperCheck(fileSystem, seen), folderProbe());
    assert.ok(problem?.startsWith(`Trace collection cannot use this capture folder or %USERPROFILE%\\NITraces. ${VOLUME_REFUSAL} `), problem);
    assert.match(problem, /a plain local folder on an NTFS or ReFS volume \(not exFAT or FAT/);
    assert.match(problem, PLAIN_LOCAL);
    assert.deepEqual(seen, [{ inbox: INBOX, runFolder: RUN }]);
  }
  for (const fileSystem of ['NTFS', 'ReFS']) {
    const seen = [];
    assert.equal(await traceStartProblem(RUN, INBOX, helperCheck(fileSystem, seen), folderProbe()), undefined, fileSystem);
    assert.deepEqual(seen, [{ inbox: INBOX, runFolder: RUN }]);
  }
});

test('Start refuses a SUBST, mapped or other non-local drive as the helper reports it, and when the helper gives no answer', async () => {
  for (const reason of ['Collection paths must not use a SUBST drive.', 'Collection paths must be on a local fixed or removable drive.']) {
    const problem = await traceStartProblem('Z:\\lba\\captures\\run-1', INBOX, async () => ({ status: 'refused', code: 'unsafe-path', reason }), folderProbe());
    assert.ok(problem?.startsWith(`Trace collection cannot use this capture folder or %USERPROFILE%\\NITraces. ${reason} `), problem);
    assert.match(problem, PLAIN_LOCAL);
  }
  assert.equal(await traceStartProblem(RUN, INBOX, async () => ({ status: 'failed', reason: 'The trace collection helper timed out.' }), folderProbe()),
    'Trace collection could not check this capture folder and %USERPROFILE%\\NITraces, so the capture did not start. '
    + 'The trace collection helper timed out. Start the capture again, or rename the NITraces folder to capture without collecting traces.');
});

test('Start does not ask the helper when the Node check already refuses', async () => {
  let checks = 0;
  const counting = async () => { checks += 1; return { status: 'ok' }; };
  assert.match(await traceStartProblem(RUN, INBOX, counting, folderProbe({ links: [INBOX] })) ?? '', /junction or symbolic link/);
  assert.match(await traceStartProblem('\\\\server\\captures\\run-1', INBOX, counting) ?? '', /on a local drive/);
  assert.equal(checks, 0);
});
test('on Windows, a real junction on the capture storage root is refused and a real 8.3 short name is not', { skip: process.platform !== 'win32' }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'lba-trace-plain-folder-check-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const storage = join(base, 'storage-with-a-long-name');
  const inbox = join(base, 'profile', 'NITraces');
  mkdirSync(join(storage, 'captures', 'run-1'), { recursive: true });
  mkdirSync(inbox, { recursive: true });
  // `mklink /J` without administrator rights: a directory junction, which Windows lstat reports as a link.
  const alias = join(base, 'storage-junction');
  const cmd = (line) => spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
  const made = cmd(`mklink /J "${alias}" "${storage}"`);
  assert.equal(made.status, 0, made.stderr);
  const problem = traceInboxPathsProblem(join(alias, 'captures', 'run-1'), inbox);
  assert.ok(problem?.startsWith(`Trace collection cannot use ${alias}: it is a junction or symbolic link.`), problem);
  assert.equal(traceInboxPathsProblem(join(storage, 'captures', 'run-1'), inbox), undefined);
  const short = cmd(`for %I in ("${storage}") do @echo %~sI`).stdout.trim();
  if (short && short.toLowerCase() !== storage.toLowerCase()) {
    assert.notEqual(fsModule.realpathSync.native(short).toLowerCase(), short.toLowerCase(), 'the short name expands under realpath');
    assert.equal(traceInboxPathsProblem(join(short, 'captures', 'run-1'), inbox), undefined, `the 8.3 spelling ${short} passes`);
  } else {
    t.diagnostic('8.3 short names are off on this volume; the synthetic case pins the rule');
  }
});
