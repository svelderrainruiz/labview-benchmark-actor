// T-141 (ADR-0103): the post-Stop trace collection transaction. Host-free cases script a fake helper; the Windows cases
// run the real Windows PowerShell helper on synthetic temp trees only and skip elsewhere.
import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync,
  writeFileSync, writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fakeHelper, silentHelper, unstartableHelper, volumeHelper, VOLUME_REFUSAL } from './helpers/trace-helper-fake.mjs';

const require = createRequire(import.meta.url);
const {
  checkTracePaths, collectTraces, parseTraceCollectionReceipt, spawnTraceCollector, traceCollectorCommand, TRACE_COLLECTION_LEFTOVER_LIMIT,
} = require('../out/traceCollect.js');
const { TRACE_COLLECT_HELPER_SOURCE } = require('../out/traceCollectHelper.js');

const sha = (data) => createHash('sha256').update(data).digest('hex');
const GEN = '0123456789abcdef0123456789abcdef';
const DETT = 'Main Application Instance.txt';
const entry = (name, extra = {}) => ({ name, directory: false, reparse: false, ...extra });
const digest = (name, text) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) });
const NOW = () => new Date('2026-12-08T17:00:00.000Z');

const files = { [DETT]: 'synthetic dett\r\n', 'Capture.xml': '<synthetic/>' };
const opened = (overrides = {}) => ({
  event: 'opened', inbox: [entry(DETT), entry('Capture.xml'), entry('desktop.ini')], run: [], destination: null, receipt: null, ...overrides,
});
const readyMembers = [digest(DETT, files[DETT]), digest('Capture.xml', files['Capture.xml'])];

/** The happy-path helper, with per-step overrides. */
function scripted(steps = {}) {
  return fakeHelper((message, out) => {
    const step = steps[message.op];
    if (step) return step(message, out);
    if (message.op === 'open') out.emit(opened());
    else if (message.op === 'plan') out.emit({ event: 'ready', members: readyMembers });
    else if (message.op === 'commit') out.emit({ event: 'recheck', inbox: opened().inbox });
    else if (message.op === 'publish') out.emit({ event: 'verified', members: readyMembers });
    else if (message.op === 'seal') out.emit({ event: 'published' });
    else if (message.op === 'confirm') out.emit({ event: 'confirmed' });
    else if (message.op === 'abort') out.emit({ event: 'aborted' });
    return undefined;
  });
}

const fake = (helper, extra = {}) => collectTraces({
  inbox: 'C:\\Users\\synthetic\\NITraces', runFolder: 'D:\\runs\\run-1', platform: 'win32', spawn: helper.spawn,
  generation: GEN, now: NOW, timeoutMs: 2000, ...extra,
});

test('host-free: the protocol stages, rechecks and publishes, and reports success only with the published receipt', async () => {
  const helper = scripted();
  let staged;
  const result = await fake(helper, { onReady: (members) => { staged = members; } });
  assert.equal(result.status, 'collected');
  assert.equal(helper.source(), TRACE_COLLECT_HELPER_SOURCE);
  assert.deepEqual(helper.sent.map((message) => message.op), ['open', 'plan', 'commit', 'publish', 'seal']);
  const [open, plan, , publish, seal] = helper.sent;
  assert.deepEqual(open, {
    op: 'open', inbox: 'C:\\Users\\synthetic\\NITraces', run: 'D:\\runs\\run-1', destination: 'NITraces',
    receipt: 'trace-collection.json', staging: `.lba-trace-staging-${GEN}`, receiptTemp: `.lba-trace-collection-${GEN}.tmp`,
    candidates: ['.txt', '.xml', '.det', '.nitrace', '.csv'],
  });
  assert.deepEqual(plan, { op: 'plan', mode: 'stage', members: [DETT, 'Capture.xml'] });
  assert.deepEqual(seal, { op: 'seal' });
  assert.deepEqual(staged.map((member) => member.name), [DETT, 'Capture.xml']);
  const receipt = JSON.parse(publish.receipt);
  assert.deepEqual(receipt, result.receipt);
  assert.deepEqual(parseTraceCollectionReceipt(publish.receipt), receipt);
  assert.equal(receipt.schema, 'lba-trace-collection@1');
  assert.equal(receipt.generation, GEN);
  assert.equal(receipt.recovered, false);
  assert.deepEqual(receipt.members, [
    { name: DETT, kind: 'dett', sequence: 0, ...digest(DETT, files[DETT]) },
    { name: 'Capture.xml', kind: 'iotrace', sequence: 0, ...digest('Capture.xml', files['Capture.xml']) }]);
  assert.doesNotMatch(publish.receipt, /synthetic\\\\|runs|Users/, 'the receipt holds names only, never paths');
  const command = traceCollectorCommand({ SystemRoot: 'C:\\Windows' });
  assert.equal(command.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(command.args.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.deepEqual(helper.calls[0].args, traceCollectorCommand().args);
});

test('host-free: the result is returned only after the helper has exited and released its handles', async () => {
  const helper = scripted();
  const order = [];
  helper.process.stdin.removeAllListeners('finish');
  helper.process.stdin.on('finish', () => setTimeout(() => { order.push('exit'); helper.process.emit('exit', 0); }, 50));
  const result = await fake(helper);
  order.push('result');
  assert.equal(result.status, 'collected');
  assert.deepEqual(order, ['exit', 'result']);
});

test('host-free: no success without the publish confirmation', async () => {
  const exited = await fake(scripted({ publish: (_message, out) => out.end() }));
  assert.equal(exited.status, 'io-error');
  const unsealed = await fake(scripted({ seal: (_message, out) => out.end() }));
  assert.equal(unsealed.status, 'io-error', 'the helper exited before the receipt was committed');
  const other = scripted({ publish: (_message, out) => out.emit({ event: 'verified', members: [readyMembers[0], digest('Capture.xml', '<other/>')] }) });
  const mismatch = await fake(other);
  assert.equal(mismatch.status, 'io-error', 'held bytes that are not the staged manifest are never sealed');
  assert.deepEqual(other.sent.map((message) => message.op), ['open', 'plan', 'commit', 'publish', 'abort']);
  const refused = await fake(scripted({
    publish: (_message, out) => out.emit({ event: 'error', code: 'conflict', message: 'The run trace folder appeared during collection.' }),
  }));
  assert.equal(refused.status, 'conflict');
  assert.match(refused.message, /appeared during collection/);
  const pathy = await fake(scripted({
    plan: (_message, out) => out.emit({ event: 'error', code: 'busy', message: 'C:\\Users\\someone\\NITraces\\x.txt is open' }),
  }));
  assert.equal(pathy.status, 'busy');
  assert.doesNotMatch(pathy.message, /someone/, 'helper text with a path is not shown');
});

test('host-free: planner refusals abort before any plan is sent', async () => {
  const cases = [
    [[entry('Capture.xml'), entry('Capture.000002.xml'), entry(DETT)], 'gap'],
    [[entry('Capture.xml'), entry('Other.xml'), entry(DETT)], 'competing-set'],
    [[entry('Capture.xml'), entry(DETT), entry('old.det')], 'competing-set'],
    [[entry('Capture.xml'), entry(DETT), entry('DETT.TXT')], 'competing-set'],
    [[entry('Capture.xml')], 'missing'],
    [[], 'missing'],
    [[entry('Capture.xml'), entry(DETT), entry('trailing. ')], 'invalid-name'],
  ];
  for (const [inbox, status] of cases) {
    const helper = scripted({ open: (_message, out) => out.emit(opened({ inbox })) });
    const result = await fake(helper);
    assert.equal(result.status, status, JSON.stringify(inbox));
    assert.deepEqual(helper.sent.map((message) => message.op), ['open', 'abort']);
  }
});

test('host-free: reparse or folder members, a late rollover part and helper refusals map to typed outcomes', async () => {
  const junction = scripted({ open: (_m, out) => out.emit(opened({ inbox: [entry(DETT), entry('Capture.xml', { reparse: true })] })) });
  assert.equal((await fake(junction)).status, 'unsafe-path');
  const folder = scripted({ open: (_m, out) => out.emit(opened({ inbox: [entry(DETT, { directory: true }), entry('Capture.xml')] })) });
  assert.equal((await fake(folder)).status, 'unsafe-path');
  const late = scripted({ commit: (_m, out) => out.emit({ event: 'recheck', inbox: [...opened().inbox, entry('Capture.000001.xml')] }) });
  assert.equal((await fake(late)).status, 'changed');
  assert.deepEqual(late.sent.map((message) => message.op), ['open', 'plan', 'commit', 'abort']);
  const stray = scripted({ commit: (_m, out) => out.emit({ event: 'recheck', inbox: [...opened().inbox, entry('late.det')] }) });
  assert.equal((await fake(stray)).status, 'changed');
  for (const code of ['busy', 'missing', 'changed', 'unsafe-path', 'io-error', 'invalid-name']) {
    const result = await fake(scripted({ plan: (_m, out) => out.emit({ event: 'error', code, message: 'Synthetic refusal.' }) }));
    assert.equal(result.status, code);
  }
  const empty = scripted({ plan: (_m, out) => out.emit({ event: 'ready', members: [digest(DETT, ''), readyMembers[1]] }) });
  const result = await fake(empty);
  assert.equal(result.status, 'missing');
  assert.match(result.message, /is empty/);
  assert.equal(empty.sent.at(-1).op, 'abort');
});

test('host-free: malformed, out-of-order, unknown and silent helper output is an io-error', async () => {
  const cases = [
    { open: (_m, out) => out.raw('not json\n') },
    { open: (_m, out) => out.raw('[1]\n') },
    { open: (_m, out) => out.emit({ event: 'ready', members: [] }) },
    { open: (_m, out) => out.emit({ event: 'error', code: 'collected' }) },
    { open: (_m, out) => out.emit(opened({ inbox: [{ name: DETT }] })) },
    { open: (_m, out) => out.emit(opened({ receipt: 7 })) },
    { plan: (_m, out) => out.emit({ event: 'ready', members: [{ ...readyMembers[0], sha256: 'ABC' }, readyMembers[1]] }) },
    { plan: (_m, out) => out.emit({ event: 'ready', members: [readyMembers[1], readyMembers[0]] }) },
    { plan: (_m, out) => out.end() },
  ];
  for (const steps of cases) assert.equal((await fake(scripted(steps))).status, 'io-error');
  const silent = scripted({ open: () => undefined });
  const started = Date.now();
  const result = await fake(silent, { timeoutMs: 100 });
  assert.equal(result.status, 'io-error');
  assert.match(result.message, /timed out/);
  assert.equal(silent.process.killed, true);
  assert.ok(Date.now() - started < 2000);
});

const destination = (members) => ({ directory: true, reparse: false, members: members.map((member) => ({ ...entry(member.name), ...member })) });
const previous = { schema: 'lba-trace-collection@1', status: 'collected', generation: 'f'.repeat(32), startedUtc: '2026-12-08T16:00:00.000Z',
  publishedUtc: '2026-12-08T16:01:00.000Z', recovered: false,
  members: [{ name: DETT, kind: 'dett', sequence: 0, ...readyMembers[0] }, { name: 'Capture.xml', kind: 'iotrace', sequence: 0, ...readyMembers[1] }] };
/** A compare-mode helper over an existing destination: `hashed` echoes the opened state. */
const compare = (state, steps = {}) => scripted({
  open: (_m, out) => out.emit(opened(state)),
  plan: (message, out) => out.emit({ event: 'hashed', members: readyMembers, inbox: opened(state).inbox, destination: opened(state).destination }),
  receipt: (_m, out) => out.emit({ event: 'done' }),
  ...steps,
});

test('host-free: existing destinations are verified no-ops or conflicts, and earlier attempts\' leftovers are reported, never discarded', async () => {
  const same = compare({ destination: destination(readyMembers), receipt: JSON.stringify(previous) });
  const noop = await fake(same);
  assert.equal(noop.status, 'already-collected');
  assert.deepEqual(noop.receipt, previous);
  assert.deepEqual(same.sent.map((message) => message.op), ['open', 'plan', 'confirm']);
  for (const reply of [(_m, out) => out.end(), (_m, out) => out.emit({ event: 'error', code: 'changed' }), (_m, out) => out.emit({ event: 'bogus' }),
    (_m, out) => out.emit({ event: 'aborted' })]) {
    const unconfirmed = compare({ destination: destination(readyMembers), receipt: JSON.stringify(previous) }, { confirm: reply });
    assert.notEqual((await fake(unconfirmed, { exitGraceMs: 20 })).status, 'already-collected', 'a no-op needs an explicit confirmed');
  }
  assert.equal(same.sent[1].mode, 'compare');

  const recovered = compare({ destination: destination(readyMembers) });
  const result = await fake(recovered);
  assert.equal(result.status, 'already-collected');
  assert.equal(result.receipt.recovered, true);
  assert.deepEqual(recovered.sent.map((message) => message.op), ['open', 'plan', 'receipt']);

  for (const state of [
    { destination: destination([readyMembers[0], { ...readyMembers[1], sha256: sha('other') }]) },
    { destination: destination([readyMembers[0], { ...readyMembers[1], name: 'capture.xml' }]) },
    { destination: destination([...readyMembers, digest('extra.txt', 'x')]) },
    { destination: destination(readyMembers), receipt: '{"schema":"other"}' },
    { destination: destination(readyMembers), receipt: JSON.stringify({ ...previous, members: [previous.members[0], { ...previous.members[1], bytes: 99 }] }) },
    { destination: { directory: false, reparse: false, members: [] } },
  ]) {
    const helper = compare(state);
    assert.equal((await fake(helper)).status, 'conflict', JSON.stringify(state).slice(0, 120));
    assert.equal(helper.sent.at(-1).op, 'abort');
  }
  const hashedLate = compare({ destination: destination(readyMembers) }, {
    plan: (_m, out) => out.emit({ event: 'hashed', members: readyMembers, inbox: [...opened().inbox, entry('Capture.000001.xml')],
      destination: destination(readyMembers) }),
  });
  assert.equal((await fake(hashedLate)).status, 'changed', 'a late part after hashing is never accepted as already collected');
  assert.equal(hashedLate.sent.at(-1).op, 'abort');
  const hashedDestination = compare({ destination: destination(readyMembers) }, {
    plan: (_m, out) => out.emit({ event: 'hashed', members: readyMembers, inbox: opened().inbox,
      destination: destination([...readyMembers, digest('extra.txt', 'x')]) }),
  });
  assert.equal((await fake(hashedDestination)).status, 'conflict', 'a destination file added after opening is verified too');
  const orphanReceipt = scripted({ open: (_m, out) => out.emit(opened({ receipt: JSON.stringify(previous) })) });
  assert.equal((await fake(orphanReceipt)).status, 'conflict');
  assert.deepEqual(orphanReceipt.sent.map((message) => message.op), ['open', 'abort']);
  const linked = scripted({ open: (_m, out) => out.emit(opened({ destination: { directory: true, reparse: true, members: [] } })) });
  assert.equal((await fake(linked)).status, 'unsafe-path');

  const owned = [`.lba-trace-collection-${'b'.repeat(32)}.tmp`, `.lba-trace-staging-${'a'.repeat(32)}`];
  const leftovers = scripted({ open: (_m, out) => out.emit(opened({ run: [entry(owned[1], { directory: true }),
    entry(owned[0]), entry('.lba-trace-staging-mine'), entry('capture.json'), entry('NITraces.old', { directory: true })] })) });
  const kept = await fake(leftovers);
  assert.equal(kept.status, 'collected');
  assert.deepEqual(kept.leftovers, owned, 'reported by name, sorted');
  assert.deepEqual(Object.keys(leftovers.sent[1]).sort(), ['members', 'mode', 'op'], 'the helper is never told to discard anything');
  assert.deepEqual((await fake(scripted())).leftovers, [], 'the run was listed and held none: present and empty');
  // This attempt's own names are never reused: an injected generation that a leftover (in any case) already uses.
  const taken = scripted({ open: (_m, out) => out.emit(opened({ run: [entry(`.LBA-TRACE-STAGING-${GEN.toUpperCase()}`, { directory: true })] })) });
  const collision = await fake(taken);
  assert.equal(collision.status, 'conflict');
  assert.match(collision.message, /this attempt's staging/);
  assert.deepEqual(taken.sent.map((message) => message.op), ['open', 'abort']);
  // Bounded: with TRACE_COLLECTION_LEFTOVER_LIMIT leftovers, nothing that could leave another copy is started.
  const many = Array.from({ length: TRACE_COLLECTION_LEFTOVER_LIMIT }, (_, index) => entry(`.lba-trace-staging-${String(index).repeat(32)}`, { directory: true }));
  const crowded = scripted({ open: (_m, out) => out.emit(opened({ run: many })) });
  const refused = await fake(crowded);
  assert.equal(refused.status, 'conflict');
  assert.match(refused.message, /interrupted collections; they were left untouched/);
  assert.equal(refused.leftovers.length, TRACE_COLLECTION_LEFTOVER_LIMIT);
  assert.deepEqual(crowded.sent.map((message) => message.op), ['open', 'abort']);
  const crowdedRecovery = compare({ run: many, destination: destination(readyMembers) });
  assert.equal((await fake(crowdedRecovery)).status, 'conflict', 'a recovery would create a temporary receipt');
  const crowdedNoop = compare({ run: many, destination: destination(readyMembers), receipt: JSON.stringify(previous) });
  const noopCrowded = await fake(crowdedNoop);
  assert.equal(noopCrowded.status, 'already-collected', 'a matching receipt creates nothing, so it is still confirmed');
  assert.equal(noopCrowded.leftovers.length, TRACE_COLLECTION_LEFTOVER_LIMIT);
  const fewer = scripted({ open: (_m, out) => out.emit(opened({ run: many.slice(1) })) });
  assert.equal((await fake(fewer)).status, 'collected');
});

test('host-free: malformed responses, invalid receipts, a stuck helper and bad arguments are refused safely', async () => {
  assert.equal(traceCollectorCommand({}).command, 'powershell.exe');
  assert.equal(traceCollectorCommand({ SYSTEMROOT: 'D:\\Win' }).command, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  await assert.rejects(fake(scripted(), { generation: 'XYZ' }), /generation/);
  const destination = (extra) => opened({ destination: { directory: true, reparse: false, members: [], ...extra } });
  for (const steps of [
    { open: (_m, out) => out.emit(opened({ inbox: 'x' })) },
    { open: (_m, out) => out.emit(opened({ destination: 5 })) },
    { open: (_m, out) => out.emit(destination({ members: 'x' })) },
    { plan: (_m, out) => out.emit({ event: 'ready', members: 'x' }) },
    { commit: (_m, out) => out.emit({ event: 'recheck', inbox: 'x' }) },
  ]) {
    assert.equal((await fake(scripted(steps))).status, 'io-error');
  }
  const folderMember = scripted({
    open: (_m, out) => out.emit(destination({ members: [entry(DETT, { directory: true }), entry('Capture.xml', readyMembers[1])] })),
    plan: (_m, out) => out.emit({ event: 'hashed', members: readyMembers, inbox: opened().inbox,
      destination: { directory: true, reparse: false, members: [entry(DETT, { directory: true }), entry('Capture.xml', readyMembers[1])] } }),
  });
  assert.equal((await fake(folderMember)).status, 'conflict');
  const abortLost = scripted({ open: (_m, out) => out.emit(opened({ inbox: [] })), abort: (_m, out) => out.end() });
  assert.equal((await fake(abortLost)).status, 'missing');
  const valid = { schema: 'lba-trace-collection@1', status: 'collected', generation: GEN, startedUtc: NOW().toISOString(),
    publishedUtc: NOW().toISOString(), recovered: false,
    members: [{ name: DETT, kind: 'dett', sequence: 0, ...readyMembers[0] }, { name: 'Capture.xml', kind: 'iotrace', sequence: 0, ...readyMembers[1] }] };
  assert.ok(parseTraceCollectionReceipt(JSON.stringify(valid)));
  for (const text of ['not json', '[]', 'null', JSON.stringify({ ...valid, members: [{ ...valid.members[0], path: 'C:\\x' }, valid.members[1]] }),
    JSON.stringify({ ...valid, members: [{ ...valid.members[0], sha256: 'ABC' }, valid.members[1]] })]) {
    assert.equal(parseTraceCollectionReceipt(text), undefined, text);
  }
  const stuck = scripted();
  stuck.process.stdin.removeAllListeners('finish');
  assert.equal((await fake(stuck, { exitGraceMs: 20 })).status, 'collected');
  assert.equal(stuck.process.killed, true, 'a helper that ignores the closed stdin is killed before the result returns');
  const unkillable = scripted();
  unkillable.process.stdin.removeAllListeners('finish');
  unkillable.process.kill = () => { unkillable.process.killed = true; };
  const lingering = await fake(unkillable, { exitGraceMs: 20 });
  assert.equal(lingering.status, 'io-error', 'success is withheld while the helper may still hold handles');
  assert.match(lingering.message, /did not exit/);
  assert.equal(lingering.cleanup, 'unconfirmed');
  const parts = Array.from({ length: 8000 }, (_v, index) => `Capture.${String(index + 1).padStart(6, '0')}.xml`);
  const huge = [digest(DETT, 'd'), digest('Capture.xml', 'x'), ...parts.map((name) => digest(name, 'x'))];
  const oversized = scripted({
    open: (_m, out) => out.emit(opened({ inbox: [entry(DETT), entry('Capture.xml'), ...parts.map((name) => entry(name))] })),
    plan: (_m, out) => out.emit({ event: 'ready', members: huge }),
  });
  const tooLarge = await fake(oversized);
  assert.equal(tooLarge.status, 'io-error', 'a receipt the helper could not read back is refused before publication');
  assert.match(tooLarge.message, /too large/);
  assert.deepEqual(oversized.sent.map((message) => message.op), ['open', 'plan', 'abort']);
  const killFails = scripted();
  killFails.process.stdin.removeAllListeners('finish');
  killFails.process.kill = () => { killFails.process.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' })); return false; };
  assert.equal((await fake(killFails, { exitGraceMs: 20 })).status, 'io-error', 'a failed kill is not an exit');

  const repeatedKill = fakeHelper((message, out) => {
    if (message.op === 'open') out.emit(opened());
  });
  repeatedKill.process.stdin.removeAllListeners('finish');
  let killAttempts = 0;
  repeatedKill.process.kill = () => {
    killAttempts += 1;
    repeatedKill.process.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    return false;
  };
  const failedTermination = await fake(repeatedKill, { timeoutMs: 20, exitGraceMs: 20 });
  assert.equal(failedTermination.status, 'io-error');
  assert.equal(killAttempts, 2, 'the timeout and close retry may both report EPERM without rejecting collection');
});

test('host-free: a refusal while the helper has not exited is io-error with unconfirmed cleanup, not a retryable refusal', async () => {
  const busy = (_m, out) => out.emit({ event: 'error', code: 'busy', message: 'Synthetic refusal.' });
  const lingering = (helper) => {
    helper.process.stdin.removeAllListeners('finish');
    helper.process.kill = () => { helper.process.killed = true; };
    return helper;
  };
  const helperRefusal = lingering(scripted({ plan: busy }));
  const refused = await fake(helperRefusal, { exitGraceMs: 20 });
  assert.equal(refused.status, 'io-error', 'busy would invite a retry while the helper may still hold the sources');
  assert.equal(refused.cleanup, 'unconfirmed');
  assert.match(refused.message, /did not exit after refusing \(busy\)/);
  assert.equal(helperRefusal.process.killed, true, 'the lingering helper was killed before the result returned');
  const plannerRefusal = lingering(scripted({ open: (_m, out) => out.emit(opened({ inbox: [] })) }));
  const missing = await fake(plannerRefusal, { exitGraceMs: 20 });
  assert.equal(missing.status, 'io-error');
  assert.equal(missing.cleanup, 'unconfirmed');
  const exits = await fake(scripted({ plan: busy }), { exitGraceMs: 20 });
  assert.equal(exits.status, 'busy', 'a refusal from a helper that exited stays retryable');
  assert.equal(exits.cleanup, undefined);
});

test('host-free: an exception from a callback is kept, but is io-error with unconfirmed cleanup while the helper has not exited', async () => {
  const boom = new Error('Synthetic onReady failure.');
  const onReady = () => { throw boom; };
  const exits = scripted();
  await assert.rejects(fake(exits, { onReady, exitGraceMs: 20 }), (error) => error === boom, 'an exited helper leaves the error as it was');
  assert.deepEqual(exits.sent.map((message) => message.op), ['open', 'plan', 'abort']);
  const unkillable = scripted();
  unkillable.process.stdin.removeAllListeners('finish');
  unkillable.process.kill = () => { unkillable.process.killed = true; };
  const lingering = await fake(unkillable, { onReady, exitGraceMs: 20 });
  assert.equal(lingering.status, 'io-error', 'the caller learns the helper may still hold the traces');
  assert.equal(lingering.cleanup, 'unconfirmed');
  assert.equal(lingering.cause, boom, 'the original failure is preserved');
  assert.match(lingering.message, /did not exit after an unexpected error/);
  assert.equal(unkillable.process.killed, true);
});

test('host-free: a helper that could not be started is io-error with not-started cleanup and no wait for an exit', async () => {
  // Node's real failed-spawn path: no PID, an ENOENT error from spawn, 'close' but never 'exit'.
  const absent = join(tmpdir(), `lba-missing-helper-${randomBytes(8).toString('hex')}`, 'powershell.exe');
  let child;
  const started = Date.now();
  const result = await fake({ spawn: (_command, args) => (child = spawnTraceCollector(absent, args)) }, { exitGraceMs: 2000 });
  assert.equal(child.pid, undefined, 'no process was created');
  assert.equal(result.status, 'io-error');
  assert.equal(result.cleanup, 'not-started');
  assert.match(result.message, /could not be started/);
  assert.doesNotMatch(result.message, /do not retry|has exited|did not exit/, 'no advice to wait for an exit that cannot occur');
  assert.ok(Date.now() - started < 2000, 'no grace period or kill for a process that never existed');
});

test('host-free: a receipt whose timestamps are not real canonical UTC instants is a conflict, never already-collected', async () => {
  for (const field of ['publishedUtc', 'startedUtc']) {
    for (const value of ['2026-02-30T16:01:00.000Z', '2026-12-08T24:00:00.000Z', '2026-13-01T00:00:00.000Z', '2026-12-08T23:59:60.000Z']) {
      const text = JSON.stringify({ ...previous, [field]: value });
      const helper = compare({ destination: destination(readyMembers), receipt: text });
      const result = await fake(helper);
      assert.equal(result.status, 'conflict', `${field} ${value}`);
      assert.deepEqual(helper.sent.map((message) => message.op), ['open', 'plan', 'abort'], 'nothing is written or confirmed');
      assert.equal(parseTraceCollectionReceipt(text), undefined, `${field} ${value}`);
    }
  }
  assert.deepEqual(parseTraceCollectionReceipt(JSON.stringify(previous)), previous);
});

test('host-free: publishedUtc is read when publication is requested, after the ready pause and the recheck', async () => {
  let clock = Date.parse('2026-12-08T17:00:00.000Z');
  const helper = scripted();
  const result = await fake(helper, {
    now: () => new Date(clock),
    onReady: () => { clock += 60_000; },
    beforePublish: () => { clock += 1_000; },
  });
  assert.equal(result.status, 'collected');
  assert.equal(result.receipt.startedUtc, '2026-12-08T17:00:00.000Z');
  assert.equal(result.receipt.publishedUtc, '2026-12-08T17:01:01.000Z', 'not the time the copy was staged');
  const publish = helper.sent.find((message) => message.op === 'publish');
  assert.deepEqual(JSON.parse(publish.receipt), result.receipt);
});

test('host-free: a callback that changes the staged manifest it was given changes nothing sealed or returned', async () => {
  const forged = 'f'.repeat(64);
  // At once: the callback edits its argument before the receipt is built.
  const direct = scripted();
  const result = await fake(direct, { onReady: (members) => { members[1].sha256 = forged; members[1].bytes = 99; members.pop(); } });
  assert.equal(result.status, 'collected', result.message);
  const publish = direct.sent.find((message) => message.op === 'publish');
  assert.deepEqual(JSON.parse(publish.receipt), result.receipt, 'the returned receipt is the sealed text');
  assert.deepEqual(result.receipt.members.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })), readyMembers);
  // Later: a retained reference is edited while the helper publishes, and the helper's verified reply has the edit.
  let retained;
  const late = scripted({
    publish: (_message, out) => {
      retained[1].sha256 = forged;
      out.emit({ event: 'verified', members: [readyMembers[0], { ...readyMembers[1], sha256: forged }] });
    },
  });
  const sealed = await fake(late, { onReady: (members) => { retained = members; } });
  assert.equal(sealed.status, 'io-error', 'held bytes that differ from the private staged manifest are never sealed');
  assert.equal(late.sent.at(-1).op, 'abort');
});

/** The collection result, or 'still pending' if it has not settled within `ms`. */
async function settledWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('still pending'), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

const TERMINATION_TIMEOUT_MS = 10_000;

/** A promise of `child`'s 'exit', already resolved when it has exited. */
const exitOf = (child) => (child.exitCode !== null || child.signalCode !== null
  ? Promise.resolve()
  : new Promise((resolve) => child.once('exit', resolve)));

/**
 * Kills `child` unless it has already exited, then waits at most `timeoutMs` for `ended` (its 'close' or 'exit', a
 * promise made before the kill). A process that does not end in time fails the test as "termination unconfirmed" rather
 * than being reported as cleaned up; `cause` is the failure that led to the kill, if any.
 */
async function terminate(child, ended, label, { timeoutMs = TERMINATION_TIMEOUT_MS, cause } = {}) {
  if (child.exitCode === null && child.signalCode === null) child.kill();
  if (await settledWithin(ended.then(() => 'ended'), timeoutMs) === 'ended') return;
  throw new Error(`Termination unconfirmed: ${label} did not end within ${timeoutMs} ms of being killed.`, cause === undefined ? undefined : { cause });
}

/** Kills the collection helper from a callback, as an interruption would, and waits (bounded) for its exit. */
const interrupt = (helper, options) => terminate(helper, exitOf(helper), 'the collection helper', options);

/**
 * Returns `result` only if its helper is confirmed to have exited, so a test may inspect what the attempt left or run
 * another collection. An io-error with `cleanup: 'unconfirmed'` (with or without a `cause`, which is kept) fails the test
 * as termination unconfirmed instead: its helper may still hold the traces or its staging.
 */
function requireTerminated(result, label = 'the collection helper') {
  const { cause } = result;
  if (result.cleanup === 'unconfirmed') {
    throw new Error(`Termination unconfirmed: ${label} was not confirmed to have exited (${result.status}), so nothing it left is inspected and nothing is retried.${cause === undefined ? '' : ` Cause: ${cause}`}`, cause === undefined ? undefined : { cause });
  }
  // The collector keeps a cause only with unconfirmed cleanup; any other is still the test's own failure.
  if (cause !== undefined) throw cause;
  return result;
}

test('host-free: an interrupted attempt whose helper is not confirmed gone fails as termination unconfirmed before any inspection or retry', async () => {
  // The callback kills the helper; its stdout ends at once, which ends the collection's wait on the callback, but the
  // process exit arrives only in the confirmed control. The callback's own bounded wait is still running then.
  const interrupted = async (exits) => {
    const helper = scripted();
    const child = helper.process;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin.removeAllListeners('finish');
    child.kill = (signal = 'SIGTERM') => {
      child.killed = true;
      child.stdout.end();
      if (exits && child.signalCode === null) setImmediate(() => { child.signalCode = signal; child.emit('exit', null, signal); });
      return true;
    };
    let pending;
    const result = await fake(helper, { exitGraceMs: 20, onReady: () => (pending = interrupt(child, { timeoutMs: 50 })) });
    return { result, pending };
  };
  const confirmed = await interrupted(true);
  assert.equal(confirmed.result.status, 'io-error', confirmed.result.message);
  assert.equal(requireTerminated(confirmed.result), confirmed.result, 'a confirmed exit may be inspected and retried');
  await confirmed.pending;
  const unconfirmed = await interrupted(false);
  assert.deepEqual([unconfirmed.result.status, unconfirmed.result.cleanup, 'cause' in unconfirmed.result], ['io-error', 'unconfirmed', false],
    'an io-error without a cause, which a check of cause and status alone lets through');
  assert.throws(() => requireTerminated(unconfirmed.result),
    /^Error: Termination unconfirmed: the collection helper was not confirmed to have exited \(io-error\), so nothing it left is inspected and nothing is retried\.$/);
  await assert.rejects(unconfirmed.pending, /^Error: Termination unconfirmed: the collection helper did not end within 50 ms of being killed\.$/);
  const failed = new Error('a silent probe');
  assert.throws(() => requireTerminated({ status: 'io-error', cleanup: 'unconfirmed', message: 'm', cause: failed }),
    (error) => /^Termination unconfirmed: .* Cause: Error: a silent probe$/.test(error.message) && error.cause === failed);
});

test('host-free: a callback that never settles is bounded by the deadline and by the helper\'s exit', async () => {
  const never = () => new Promise(() => undefined);
  const started = Date.now();
  const deadline = scripted();
  const timedOut = await settledWithin(fake(deadline, { onReady: never, timeoutMs: 100, exitGraceMs: 50 }), 3000);
  assert.notEqual(timedOut, 'still pending', 'onReady outlived the deadline');
  assert.equal(timedOut.status, 'io-error');
  assert.match(timedOut.message, /timed out/);
  assert.equal(timedOut.cleanup, undefined, 'the killed helper exited');
  assert.equal(deadline.process.killed, true);
  const dies = scripted();
  const died = await settledWithin(fake(dies, { beforePublish: () => { dies.process.kill(); return never(); }, timeoutMs: 60_000 }), 3000);
  assert.notEqual(died, 'still pending', 'beforePublish outlived the helper');
  assert.equal(died.status, 'io-error');
  assert.match(died.message, /exited before it finished/);
  assert.equal(dies.sent.some((message) => message.op === 'publish'), false);
  const unkillable = scripted();
  unkillable.process.stdin.removeAllListeners('finish');
  unkillable.process.kill = () => { unkillable.process.killed = true; };
  const lingering = await settledWithin(fake(unkillable, { onReady: never, timeoutMs: 100, exitGraceMs: 20 }), 3000);
  assert.notEqual(lingering, 'still pending');
  assert.equal(lingering.status, 'io-error');
  assert.equal(lingering.cleanup, 'unconfirmed', 'the helper did not exit after the deadline and a kill');
  assert.ok(Date.now() - started < 5000, 'every wait was bounded');
});

/** A scripted helper whose stdout stays open after it exits, as Node allows ('exit' and stdio closure are separate). */
function exitsWithOutputOpen(steps) {
  const helper = scripted(steps);
  helper.process.removeAllListeners('exit');
  return helper;
}

test('host-free: once the helper has exited, no abort reply is awaited from it, while its last output is still drained', async () => {
  const never = () => new Promise(() => undefined);
  // Exit known before the abort: the callback wait ends at the exit, and the exited helper is not asked anything.
  const exited = exitsWithOutputOpen({ abort: () => undefined });
  let started = Date.now();
  const early = await settledWithin(fake(exited, { onReady: () => { exited.process.emit('exit', 0); return never(); }, timeoutMs: 10_000 }), 3000);
  assert.notEqual(early, 'still pending', 'the collector waited for an abort reply from a helper that had exited');
  assert.equal(early.status, 'io-error');
  assert.match(early.message, /exited before it finished/);
  assert.equal(exited.sent.some((message) => message.op === 'abort'), false, 'no abort handshake with an exited helper');
  assert.ok(Date.now() - started < 3000);
  // Exit while the abort reply is awaited: that read is bounded by the exit grace period, not the session deadline.
  const leaving = exitsWithOutputOpen({
    publish: (_message, out) => out.emit({ event: 'verified', members: [readyMembers[0]] }),
    abort: () => leaving.process.emit('exit', 0),
  });
  started = Date.now();
  const late = await settledWithin(fake(leaving, { timeoutMs: 10_000, exitGraceMs: 200 }), 3000);
  assert.notEqual(late, 'still pending', 'the abort reply was awaited until the deadline');
  assert.equal(late.status, 'io-error');
  assert.match(late.message, /does not match the staged traces/);
  assert.ok(Date.now() - started < 3000);
  // A terminal message the helper wrote just before its exit was reported is still read: success is not lost.
  const finishing = exitsWithOutputOpen({
    seal: (_message, out) => { finishing.process.emit('exit', 0); setImmediate(() => { out.emit({ event: 'published' }); out.end(); }); },
  });
  assert.equal((await fake(finishing, { exitGraceMs: 1000 })).status, 'collected');
});

test('host-free: a buffered reply read after the helper exited is never answered: nothing is written to an exited helper', async () => {
  // Node reports 'exit' apart from stdout closing: here a nonterminal `opened` is delivered after the exit, before EOF.
  let atExit;
  const helper = exitsWithOutputOpen({
    open: (_message, out) => {
      atExit = helper.sent.length;
      helper.process.emit('exit', 0);
      setImmediate(() => out.emit(opened()));
    },
  });
  const result = await settledWithin(fake(helper, { exitGraceMs: 1000 }), 3000);
  assert.notEqual(result, 'still pending');
  assert.equal(result.status, 'io-error', 'never success');
  assert.match(result.message, /exited before it finished/);
  assert.deepEqual(helper.sent.slice(atExit).map((message) => message.op), [], 'no plan (or anything else) after the exit');
});

test('host-free: leftovers are present exactly when a valid opened was received; a busy before it is the run folder\'s admission', async () => {
  // A refusal before `opened` (here the receipt inspection): the run listing never reached Node.
  const early = scripted({ open: (_m, out) => out.emit({ event: 'error', code: 'conflict', message: 'The run\'s collection receipt is not valid UTF-8.' }) });
  const refusedEarly = await fake(early);
  assert.equal(refusedEarly.status, 'conflict');
  assert.equal('leftovers' in refusedEarly, false, 'omitted, which is not proof that the run folder is clear');
  // Listed, with no leftovers: present and empty, so the two cases stay distinguishable.
  const inboxBusy = scripted({ plan: (_m, out) => out.emit({ event: 'error', code: 'busy', message: 'A trace is still open in another program.' }) });
  const refusedLater = await fake(inboxBusy);
  assert.equal(refusedLater.status, 'busy');
  assert.deepEqual(refusedLater.leftovers, []);
  assert.match(refusedLater.message, /DETT or NI I\/O Trace/, 'an inbox source keeps its own advice');
  // The helper is busy before `opened` only when another attempt holds the run folder's admission.
  const admission = scripted({ open: (_m, out) => out.emit({ event: 'error', code: 'busy', message: 'Another trace collection of this run folder is in progress.' }) });
  const held = await fake(admission);
  assert.equal(held.status, 'busy');
  assert.match(held.message, /^Another trace collection of this run folder is in progress in this Windows session; nothing was listed, created or changed\./);
  assert.doesNotMatch(held.message, /DETT/);
  assert.equal('leftovers' in held, false);
  assert.deepEqual(admission.sent.map((message) => message.op), ['open']);
});

test('host-free: no timer outlives the result when the helper exits during either shutdown wait', async () => {
  // A fresh Node process, so its active resources are the collector's alone: the result is checked for live timers at
  // once, and the process must then end by itself. Each helper refuses the open; the first exits when its stdin
  // closes (the first shutdown wait), the second only when it is killed (the second wait). The script is constant
  // text; its inputs travel as data in the environment.
  const script = [
    'import { EventEmitter } from \'node:events\';',
    'import { PassThrough } from \'node:stream\';',
    'import { createRequire } from \'node:module\';',
    'const probe = JSON.parse(process.env.LBA_TIMER_PROBE);',
    'const { collectTraces } = createRequire(probe.base)(\'../out/traceCollect.js\');',
    fakeHelper.toString(),
    'const refusing = () => fakeHelper((_message, out) => out.emit({ event: \'error\', code: \'busy\', message: \'Synthetic refusal.\' }));',
    'const run = (helper, exitGraceMs) => collectTraces({ inbox: probe.inbox, runFolder: probe.runFolder, platform: \'win32\', spawn: helper.spawn, generation: probe.generation, timeoutMs: 60000, exitGraceMs });',
    'const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === \'Timeout\').length;',
    'const onClose = await run(refusing(), 60000);',
    'const afterClose = timers();',
    'const stubborn = refusing();',
    'stubborn.process.stdin.removeAllListeners(\'finish\');',
    'const onKill = await run(stubborn, 200);',
    'const afterKill = timers();',
    'console.log(JSON.stringify([[onClose.status, afterClose], [onKill.status, afterKill]]));',
  ].join('\n');
  const LBA_TIMER_PROBE = JSON.stringify({ base: import.meta.url, inbox: 'C:\\Users\\synthetic\\NITraces', runFolder: 'D:\\runs\\run-1', generation: GEN });
  const child = spawnProcess(process.execPath, ['--input-type=module'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LBA_TIMER_PROBE } });
  let stdout = '';
  let stderr = '';
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const closed = new Promise((resolve) => child.once('close', resolve));
  const line = new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) resolve(stdout.slice(0, stdout.indexOf('\n')));
    });
    child.once('exit', () => reject(new Error(`The probe ended without a result. ${stderr}`)));
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(script);
  try {
    const printed = await settledWithin(line, 20_000);
    assert.notEqual(printed, 'still pending', stderr);
    assert.deepEqual(JSON.parse(printed), [['busy', 0], ['busy', 0]], 'no timer is left running once the result is returned');
    assert.equal(await settledWithin(exited, 20_000), 0, 'nothing keeps the caller\'s process alive after the result');
  } finally {
    await terminate(child, closed, 'the timer probe');
  }
});

test('host-free: an inconsistent verified reply is a protocol io-error, never an inbox outcome, unless withdrawal reports a conflict', async () => {
  for (const members of [
    [digest(DETT, ''), readyMembers[1]],
    [readyMembers[1], readyMembers[0]],
    [readyMembers[0]],
    [...readyMembers, digest('Capture.000001.xml', '<b/>')],
  ]) {
    const helper = scripted({ publish: (_message, out) => out.emit({ event: 'verified', members }) });
    const result = await fake(helper);
    assert.equal(result.status, 'io-error', JSON.stringify(members));
    assert.equal(helper.sent.at(-1).op, 'abort');
  }
  // Except that a conflict the helper reports while withdrawing (the folder was left in place) takes precedence.
  const kept = scripted({
    publish: (_message, out) => out.emit({ event: 'verified', members: [readyMembers[0]] }),
    abort: (_message, out) => out.emit({ event: 'error', code: 'conflict', message: 'The published trace folder holds files this collector did not stage; it was left in place without a receipt.' }),
  });
  const precedence = await fake(kept);
  assert.equal(precedence.status, 'conflict');
  assert.match(precedence.message, /left in place without a receipt/);
});

test('host-free: output after the terminal message, malformed or not, never reports success', async () => {
  const sealed = (trailing) => scripted({ seal: (_message, out) => { out.emit({ event: 'published' }); trailing(out); } });
  const cases = [
    ['malformed line after published', sealed((out) => out.raw('not json\n'))],
    ['second message after published', sealed((out) => out.emit({ event: 'published' }))],
    ['unterminated text after published', sealed((out) => out.raw('{"event":'))],
    ['malformed line after confirmed', compare({ destination: destination(readyMembers), receipt: JSON.stringify(previous) }, {
      confirm: (_message, out) => { out.emit({ event: 'confirmed' }); out.raw('garbage\n'); },
    })],
    ['refusal after done', compare({ destination: destination(readyMembers) }, {
      receipt: (_message, out) => { out.emit({ event: 'done' }); out.emit({ event: 'error', code: 'io-error' }); },
    })],
  ];
  for (const [label, helper] of cases) {
    const result = await fake(helper);
    assert.equal(result.status, 'io-error', label);
    assert.match(result.message, /after it finished/, label);
  }
  assert.equal((await fake(scripted())).status, 'collected', 'a helper that ends cleanly still succeeds');
});

test('host-free: Linux and unsafe paths return before any helper starts', async () => {
  const helper = scripted();
  assert.equal((await fake(helper, { platform: 'linux' })).status, 'unsupported-platform');
  for (const [inbox, runFolder] of [
    ['\\\\server\\share\\NITraces', 'D:\\runs\\run-1'], ['NITraces', 'D:\\runs\\run-1'], ['\\\\?\\C:\\NITraces', 'D:\\runs\\run-1'],
    ['C:\\Users\\synthetic\\NITraces', 'C:\\Users\\synthetic\\NITraces\\run-1'], ['C:\\runs\\run-1\\inbox', 'C:\\RUNS\\run-1'],
    ['C:\\', 'D:\\runs\\run-1'], ['C:\\a\\b:stream', 'D:\\runs\\run-1'],
  ]) {
    assert.equal((await fake(helper, { inbox, runFolder })).status, 'unsafe-path', inbox);
  }
  assert.equal(helper.calls.length, 0);
});

// LBA-REQ-141 (ADR-0104): Start's path check runs the helper's own `open`, then `abort`, so Start refuses what every
// Retry would.
const check = (helper, extra = {}) => checkTracePaths({
  inbox: 'C:\\Users\\synthetic\\NITraces', runFolder: 'D:\\runs\\run-1', platform: 'win32', spawn: helper.spawn, ...extra,
});

test('host-free: Start\'s path check opens both folders through the helper, then aborts; NTFS and ReFS pass, exFAT and FAT are refused', async () => {
  for (const fileSystem of ['NTFS', 'ReFS']) {
    const helper = volumeHelper(fileSystem);
    assert.deepEqual(await check(helper), { status: 'ok' }, fileSystem);
    assert.equal(helper.source(), TRACE_COLLECT_HELPER_SOURCE);
    assert.deepEqual(helper.calls[0].args, traceCollectorCommand().args);
    assert.deepEqual(helper.sent.map((message) => message.op), ['open', 'abort'], 'never a plan: the helper creates nothing');
    const [open] = helper.sent;
    assert.equal(open.inbox, 'C:\\Users\\synthetic\\NITraces');
    assert.equal(open.run, 'D:\\runs\\run-1');
    assert.match(open.staging, /^\.lba-trace-staging-[0-9a-f]{32}$/);
    assert.equal(helper.process.killed, false, 'the helper ended by itself when its stdin closed');
  }
  for (const fileSystem of ['exFAT', 'FAT32', 'FAT']) {
    const helper = volumeHelper(fileSystem);
    assert.deepEqual(await check(helper), { status: 'refused', code: 'unsafe-path', reason: VOLUME_REFUSAL }, fileSystem);
    assert.deepEqual(helper.sent.map((message) => message.op), ['open']);
  }
  // The real helper applies that rule while it opens a path, and ends on an abort before any plan.
  assert.ok(TRACE_COLLECT_HELPER_SOURCE.includes('fileSystem.ToString() != "NTFS" && fileSystem.ToString() != "ReFS"'));
  assert.ok(TRACE_COLLECT_HELPER_SOURCE.includes(`throw new HelperFailure("unsafe-path", "${VOLUME_REFUSAL}");`));
  assert.match(TRACE_COLLECT_HELPER_SOURCE, /Expect\("plan", "abort"\);\s+if \(Text\(plan, "op"\) == "abort"\) \{ Emit\("aborted", null\); return; \}/);
  // A refusal whose text is not a safe sentence is reported with the code's own wording.
  const pathy = fakeHelper((message, out) => out.emit({ event: 'error', code: 'unsafe-path', message: 'C:\\x is a junction.' }));
  const generic = await check(pathy);
  assert.equal(generic.status, 'refused');
  assert.match(generic.reason, /not a plain local folder/);
});

test('host-free: Start\'s path check fails closed, and never leaves a helper behind', async () => {
  // A helper that could not start: Node's real failed-spawn path and its stand-in.
  const absent = join(tmpdir(), `lba-missing-helper-${randomBytes(8).toString('hex')}`, 'powershell.exe');
  for (const spawn of [(_command, args) => spawnTraceCollector(absent, args), unstartableHelper().spawn]) {
    const started = Date.now();
    const result = await check({ spawn }, { exitGraceMs: 2000 });
    assert.equal(result.status, 'failed');
    assert.equal(result.cleanup, 'not-started');
    assert.match(result.reason, /could not be started/);
    assert.ok(Date.now() - started < 2000, 'no wait for a process that never existed');
  }
  // A silent helper is stopped at the deadline.
  const silent = silentHelper();
  const late = await check(silent, { timeoutMs: 50 });
  assert.deepEqual(late, { status: 'failed', reason: 'The trace collection helper timed out.' });
  assert.equal(silent.process.killed, true);
  // One that survives the kill is reported as such.
  const stubborn = silentHelper();
  stubborn.process.stdin.removeAllListeners('finish');
  stubborn.process.kill = () => { stubborn.process.killed = true; };
  const lingering = await check(stubborn, { timeoutMs: 50, exitGraceMs: 20 });
  assert.equal(lingering.status, 'failed');
  assert.equal(lingering.cleanup, 'unconfirmed');
  assert.match(lingering.reason, /did not exit/);
  // A malformed answer, an unknown refusal, and a spawn that throws are failures too.
  const malformed = fakeHelper((message, out) => out.emit({ event: 'opened', inbox: 'listing', run: [], destination: null, receipt: null }));
  assert.deepEqual(await check(malformed), { status: 'failed', reason: 'The trace collection helper returned an invalid response.' });
  const unknown = fakeHelper((message, out) => out.emit({ event: 'error', code: 'mystery' }));
  assert.equal((await check(unknown)).status, 'failed');
  assert.deepEqual(await check({ spawn: () => { throw new Error('synthetic spawn failure'); } }), { status: 'failed', reason: 'synthetic spawn failure' });
  assert.deepEqual(await check({ spawn: () => { throw 'synthetic'; } }), { status: 'failed', reason: 'synthetic' });
});

test('host-free: Start\'s path check refuses Linux and unsafe paths before any helper starts', async () => {
  const helper = volumeHelper('NTFS');
  assert.equal((await check(helper, { platform: 'linux' })).status, 'failed');
  // The host's own platform when none is given: only Windows runs the helper.
  const host = await checkTracePaths({ inbox: 'C:\\Users\\synthetic\\NITraces', runFolder: 'D:\\runs\\run-1', spawn: volumeHelper('NTFS').spawn });
  assert.equal(host.status, process.platform === 'win32' ? 'ok' : 'failed');
  for (const [inbox, runFolder] of [
    ['NITraces', 'D:\\runs\\run-1'], ['C:\\Users\\synthetic\\NITraces', 'C:\\Users\\synthetic\\NITraces\\run-1'], ['C:\\runs\\run-1\\inbox', 'C:\\RUNS\\run-1'],
  ]) {
    const result = await check(helper, { inbox, runFolder });
    assert.equal(result.status, 'refused', inbox);
    assert.equal(result.code, 'unsafe-path', inbox);
  }
  assert.equal(helper.calls.length, 0);
});

// ---------- Windows: the real PowerShell helper on synthetic temp trees ----------
const windows = process.platform === 'win32';
const native = { skip: windows ? false : 'Windows PowerShell helper (Windows only)' };

function tree(inboxFiles) {
  const root = mkdtempSync(join(tmpdir(), 'lba-215-collect-'));
  const inbox = join(root, 'NITraces');
  const run = join(root, 'run-00000000-0000-4000-8000-000000000000');
  mkdirSync(inbox);
  mkdirSync(run);
  for (const [name, data] of Object.entries(inboxFiles)) writeFileSync(join(inbox, name), data);
  return { root, inbox, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const collect = (fixture, extra = {}) => collectTraces({ inbox: fixture.inbox, runFolder: fixture.run, timeoutMs: 120_000, ...extra });
const listing = (folder) => readdirSync(folder).sort();
const inboxDigest = (fixture) => Object.fromEntries(listing(fixture.inbox).map((name) => [name, sha(readFileSync(join(fixture.inbox, name)))]));
const ran = [];
/** The 8.3 spelling of a folder, or '' when the volume has no short names for it. */
function shortPath(folder) {
  const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:LBA_SHORT_PROBE).ShortPath'],
  { encoding: 'utf8', env: { ...process.env, LBA_SHORT_PROBE: folder } }).trim();
  return short && short.toLowerCase() !== folder.toLowerCase() ? short : '';
}
// The names this collector creates in a run folder (staging and temporary receipts), whoever's attempt they are.
const OWNED_NAME = /^\.lba-trace-(?:staging-[0-9a-f]{32}|collection-[0-9a-f]{32}\.tmp)$/;
const ownedEntries = (run) => listing(run).filter((name) => OWNED_NAME.test(name));

/** A collection paused in `onReady` (admitted, staged, holding its sources) until `release()`. */
async function pausedCollection(fixture, extra = {}) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let pause;
  const paused = new Promise((resolve) => { pause = resolve; });
  const result = collect(fixture, { ...extra, onReady: async (members) => { await extra.onReady?.(members); pause(); await gate; } });
  await Promise.race([paused, result.then((ended) => { throw new Error(`the paused attempt ended first: ${ended.status} ${ended.message ?? ''}`); })]);
  return { result, release };
}

/** Holds the first protocol line matching `pattern` back from the real helper until `release()`. */
function holdOp(pattern) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reach;
  const reached = new Promise((resolve) => { reach = resolve; });
  let held = false;
  const spawn = (command, args) => {
    const child = spawnTraceCollector(command, args);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...writeArgs) => {
      if (!held && typeof chunk === 'string' && pattern.test(chunk)) {
        held = true;
        reach();
        gate.then(() => write(chunk, ...writeArgs));
        return true;
      }
      return write(chunk, ...writeArgs);
    };
    return child;
  };
  return { spawn, reached, release };
}

function multipart(base = 'Session 7') {
  // NI's "200 KB" limit is 200 × 1024 B and parts overshoot to the next record boundary (up to ~0.6 KB); sizes never matter.
  const parts = {
    'Bench Run.TXT': Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x09, 0xff, 0x0d, 0x0a]),
    [`${base}.Xml`]: Buffer.alloc(204_800 + 611, 1),
    [`${base.toUpperCase()}.000001.XML`]: Buffer.alloc(204_800, 2),
    [`${base.toLowerCase()}.000002.xml`]: Buffer.alloc(204_800 + 7, 3),
    [`${base}.000003.xml`]: Buffer.from('<short/>'),
  };
  return parts;
}

function recoveryFixture() {
  const payload = Buffer.alloc(64 * 1024 * 1024, 0x5a);
  const fixture = tree({ [DETT]: payload, 'Capture.xml': '<a/>' });
  const destination = join(fixture.run, 'NITraces');
  mkdirSync(destination);
  writeFileSync(join(destination, DETT), readFileSync(join(fixture.inbox, DETT)));
  writeFileSync(join(destination, 'Capture.xml'), '<a/>');
  return fixture;
}

function mutateDuringReceiptHash(fixture, mutation, delayMs = 20, launch = spawnTraceCollector) {
  let resolveMutation;
  let rejectMutation;
  const mutationDone = new Promise((resolve, reject) => {
    resolveMutation = resolve;
    rejectMutation = reject;
  });
  // Handled at once: a helper that fails early rejects this before the test awaits it.
  mutationDone.catch(() => undefined);
  const spawn = (command, args) => {
    const child = launch(command, args);
    const write = child.stdin.write.bind(child.stdin);
    let scheduled = false;
    // A helper that fails (or never starts) before the receipt is sent never runs the mutation: settle with that, so
    // the test reaches its assertions and fixture cleanup instead of awaiting forever. The collection deadline bounds
    // a helper that neither sends nor exits.
    child.once('close', () => {
      if (!scheduled) rejectMutation(new Error('The helper closed before the receipt was sent, so the mutation never ran.'));
    });
    child.stdin.write = (chunk, ...writeArgs) => {
      if (!scheduled && typeof chunk === 'string' && chunk.includes('"op":"receipt"')) {
        scheduled = true;
        setTimeout(() => {
          try {
            mutation();
            resolveMutation();
          } catch (error) {
            rejectMutation(error);
          }
        }, delayMs);
      }
      return write(chunk, ...writeArgs);
    };
    return child;
  };
  return { fixture, spawn, mutationDone };
}

/** Runs `action` synchronously just before the first protocol line matching `pattern` is forwarded to the real helper. */
function beforeOp(pattern, action) {
  let fired = false;
  const spawn = (command, args) => {
    const child = spawnTraceCollector(command, args);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...writeArgs) => {
      if (!fired && typeof chunk === 'string' && pattern.test(chunk)) {
        fired = true;
        action();
      }
      return write(chunk, ...writeArgs);
    };
    return child;
  };
  return { spawn, fired: () => fired };
}

test('host-free: the receipt-hash mutation hook settles, without mutating, when the helper closes before the receipt', async () => {
  // As when Add-Type is blocked: the helper fails before any receipt is sent (here it cannot even start).
  const absent = join(tmpdir(), `lba-missing-helper-${randomBytes(8).toString('hex')}`, 'powershell.exe');
  let mutated = false;
  const hook = mutateDuringReceiptHash(null, () => { mutated = true; }, 0, (_command, args) => spawnTraceCollector(absent, args));
  let state = 'pending';
  hook.mutationDone.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  let closed;
  const result = await fake({
    spawn: (command, args) => {
      const child = hook.spawn(command, args);
      closed = new Promise((resolve) => child.once('close', resolve));
      return child;
    },
  });
  assert.equal(result.status, 'io-error');
  await closed;
  await new Promise(setImmediate);
  assert.equal(state, 'rejected', 'settled as soon as the helper closed, so the test can assert and clean up');
  await assert.rejects(hook.mutationDone, /closed before the receipt was sent/);
  assert.equal(mutated, false);
});

async function expectCollected(fixture, expected) {
  const before = inboxDigest(fixture);
  const result = await collect(fixture);
  assert.equal(result.status, 'collected', result.message);
  const published = join(fixture.run, 'NITraces');
  assert.deepEqual(listing(published), Object.keys(expected).sort(), 'exact names, case included');
  for (const [name, data] of Object.entries(expected)) {
    assert.equal(sha(readFileSync(join(published, name))), sha(data), name);
  }
  assert.deepEqual(listing(fixture.run), ['NITraces', 'trace-collection.json'], 'no staging or temporary receipt is left');
  const receipt = readFileSync(join(fixture.run, 'trace-collection.json'), 'utf8');
  assert.deepEqual(parseTraceCollectionReceipt(receipt), result.receipt);
  assert.ok(!receipt.includes(fixture.root) && !receipt.includes(tmpdir()), 'the receipt holds no paths');
  assert.deepEqual(inboxDigest(fixture), before, 'the inbox is never changed');
  return result;
}

test('windows: Start\'s path check accepts a plain folder pair, changes nothing, and refuses a junction', native, async () => {
  const fixture = tree({ [DETT]: 'synthetic\t0\r\n' });
  const alias = join(fixture.root, 'linked-run');
  try {
    const before = [listing(fixture.root), listing(fixture.inbox), listing(fixture.run), inboxDigest(fixture)];
    assert.deepEqual(await checkTracePaths({ inbox: fixture.inbox, runFolder: fixture.run }), { status: 'ok' });
    assert.deepEqual([listing(fixture.root), listing(fixture.inbox), listing(fixture.run), inboxDigest(fixture)], before, 'nothing created or changed');
    symlinkSync(fixture.run, alias, 'junction');
    const refused = await checkTracePaths({ inbox: fixture.inbox, runFolder: alias });
    assert.equal(refused.status, 'refused');
    assert.equal(refused.code, 'unsafe-path');
    assert.equal(refused.reason, 'A folder on the collection path is a junction, link or other reparse point.');
  } finally {
    fixture.cleanup();
  }
  ran.push('Start path check');
});

test('windows: native any-name layout, unsplit XML and a 3+1-part case-mixed family keep exact names and bytes', native, async () => {
  const single = tree({ [DETT]: 'synthetic\t0\r\n', 'Capture.xml': '<synthetic/>', 'desktop.ini': '[x]' });
  try {
    const result = await expectCollected(single, { [DETT]: 'synthetic\t0\r\n', 'Capture.xml': '<synthetic/>' });
    assert.deepEqual(result.receipt.members.map((member) => [member.name, member.kind, member.sequence]),
      [[DETT, 'dett', 0], ['Capture.xml', 'iotrace', 0]]);
  } finally {
    single.cleanup();
  }
  const parts = multipart();
  const split = tree(parts);
  try {
    const result = await expectCollected(split, parts);
    assert.deepEqual(result.receipt.members.map((member) => member.sequence), [0, 0, 1, 2, 3]);
    assert.equal(result.receipt.members.at(-1).bytes, 8, 'short last part');
  } finally {
    split.cleanup();
  }
  ran.push('native layout', 'unsplit XML', 'multi-part any-name family', 'byte/name fidelity');
});

test('windows: no files, DETT only, gaps, competing sets and leftovers are refused without publishing', native, async () => {
  const cases = [
    [{}, 'missing'],
    [{ [DETT]: 'x' }, 'missing'],
    [{ [DETT]: 'x', 'Capture.xml': 'a', 'Capture.000002.xml': 'c' }, 'gap'],
    [{ [DETT]: 'x', 'Capture.xml': 'a', 'Other.xml': 'b' }, 'competing-set'],
    [{ [DETT]: 'x', 'second.txt': 'y', 'Capture.xml': 'a' }, 'competing-set'],
    [{ [DETT]: 'x', 'Capture.xml': 'a', 'old.det': 'd' }, 'competing-set'],
    [{ [DETT]: 'x', 'Capture.xml': 'a', 'old.nitrace': 'd' }, 'competing-set'],
    [{ [DETT]: 'x', 'Capture.xml': 'a', 'old.csv': 'd' }, 'competing-set'],
  ];
  for (const [inbox, status] of cases) {
    const fixture = tree(inbox);
    try {
      const before = inboxDigest(fixture);
      assert.equal((await collect(fixture)).status, status, Object.keys(inbox).join());
      assert.deepEqual(listing(fixture.run), []);
      assert.deepEqual(inboxDigest(fixture), before);
    } finally {
      fixture.cleanup();
    }
  }
  const absent = tree({});
  try {
    rmSync(absent.inbox, { recursive: true });
    assert.equal((await collect(absent)).status, 'missing');
  } finally {
    absent.cleanup();
  }
  ran.push('no files', 'DETT only', 'gap', 'competing sets', 'leftover .det/.nitrace/.csv', 'missing inbox');
});

test('windows: an identical destination is a no-op and a different one conflicts untouched', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    const first = await expectCollected(fixture, inbox);
    const receipt = readFileSync(join(fixture.run, 'trace-collection.json'));
    const again = await collect(fixture);
    assert.equal(again.status, 'already-collected');
    assert.deepEqual(again.receipt, first.receipt);
    assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt);
    writeFileSync(join(fixture.inbox, 'Capture.xml'), '<b/>');
    const different = await collect(fixture);
    assert.equal(different.status, 'conflict');
    assert.equal(readFileSync(join(fixture.run, 'NITraces', 'Capture.xml'), 'utf8'), '<a/>');
    assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt);
  } finally {
    fixture.cleanup();
  }
  const manual = tree(inbox);
  try {
    mkdirSync(join(manual.run, 'NITraces'));
    writeFileSync(join(manual.run, 'NITraces', 'other.txt'), 'operator file');
    assert.equal((await collect(manual)).status, 'conflict');
    assert.deepEqual(listing(join(manual.run, 'NITraces')), ['other.txt']);
    assert.deepEqual(listing(manual.run), ['NITraces']);
  } finally {
    manual.cleanup();
  }
  ran.push('identical destination no-op', 'different destination conflict');
});

test('windows: a source still open for writing is busy and nothing is staged', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  const writer = openSync(join(fixture.inbox, DETT), 'r+');
  try {
    const result = await collect(fixture);
    assert.equal(result.status, 'busy', result.message);
    assert.deepEqual(listing(fixture.run), []);
  } finally {
    closeSync(writer);
    fixture.cleanup();
  }
  ran.push('busy source');
});

test('windows: a source touched after it was copied is busy at commit, nothing is published and a retry collects', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>', 'Capture.000001.xml': '<b/>' });
  try {
    const result = await collect(fixture, {
      // Attribute writes are not blocked by the helper's read-only share; the last-write snapshot must catch them.
      onReady: () => utimesSync(join(fixture.inbox, 'Capture.000001.xml'), new Date(), new Date('2030-01-01T00:00:00Z')),
    });
    assert.equal(result.status, 'busy', result.message);
    assert.deepEqual(listing(fixture.run), [], 'staging removed, no NITraces, no receipt');
    assert.equal((await collect(fixture)).status, 'collected');
  } finally {
    fixture.cleanup();
  }
  ran.push('source changed after copy');
});

test('windows: a late rollover part at the ready/commit pause is changed and nothing is published', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>', 'Capture.000001.xml': '<b/>' });
  try {
    let staged;
    const result = await collect(fixture, {
      onReady: (members) => {
        staged = members.map((member) => member.name);
        assert.ok(listing(fixture.run).some((name) => name.startsWith('.lba-trace-staging-')));
        writeFileSync(join(fixture.inbox, 'Capture.000002.xml'), '<late/>');
      },
    });
    assert.equal(result.status, 'changed', result.message);
    assert.deepEqual(staged, [DETT, 'Capture.xml', 'Capture.000001.xml']);
    assert.deepEqual(listing(fixture.run), [], 'staging removed, no NITraces, no receipt');
    const retry = await collect(fixture);
    assert.equal(retry.status, 'collected');
    assert.equal(retry.receipt.members.length, 4);
  } finally {
    fixture.cleanup();
  }
  ran.push('late rollover at ready/commit');
});

test('windows: a part appearing after the recheck is caught before publication and nothing is published', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>', 'Capture.000001.xml': '<b/>' });
  try {
    const result = await collect(fixture, {
      beforePublish: () => writeFileSync(join(fixture.inbox, 'Capture.000002.xml'), '<late/>'),
    });
    assert.equal(result.status, 'changed', result.message);
    assert.deepEqual(listing(fixture.run), [], 'staging removed, no NITraces, no receipt');
    const retry = await collect(fixture);
    assert.equal(retry.status, 'collected');
    assert.equal(retry.receipt.members.length, 4);
  } finally {
    fixture.cleanup();
  }
  ran.push('late part after recheck');
});

test('windows: a run folder on a SUBST drive rooted at the inbox is unsafe-path', native, async (t) => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  const used = new Set(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[IO.DriveInfo]::GetDrives() | % { $_.Name.Substring(0,1) }'], { encoding: 'utf8' }).split(/\s+/).filter(Boolean));
  const letter = 'QRSTUVWXYZ'.split('').reverse().find((candidate) => !used.has(candidate));
  if (!letter) { fixture.cleanup(); t.skip('no free drive letter'); return; }
  execFileSync('subst', [`${letter}:`, fixture.inbox]);
  try {
    const before = inboxDigest(fixture);
    mkdirSync(`${letter}:\\run-1`);
    const result = await collectTraces({ inbox: fixture.inbox, runFolder: `${letter}:\\run-1`, timeoutMs: 120_000 });
    assert.equal(result.status, 'unsafe-path', result.message);
    assert.deepEqual(readdirSync(`${letter}:\\run-1`), [], 'nothing was created inside the inbox');
    rmSync(join(fixture.inbox, 'run-1'), { recursive: true });
    assert.deepEqual(inboxDigest(fixture), before);
    ran.push('SUBST drive at inbox');

    execFileSync('subst', [`${letter}:`, '/D']);
    const mappedRoot = join(fixture.inbox, 'mapped-root');
    mkdirSync(mappedRoot);
    execFileSync('subst', [`${letter}:`, mappedRoot]);
    mkdirSync(`${letter}:\\run-2`);
    const nested = await collectTraces({ inbox: fixture.inbox, runFolder: `${letter}:\\run-2`, timeoutMs: 120_000 });
    assert.equal(nested.status, 'unsafe-path', nested.message);
    assert.deepEqual(readdirSync(`${letter}:\\run-2`), [], 'nothing was staged under a SUBST root below the inbox');
    rmSync(join(mappedRoot, 'run-2'), { recursive: true });
    rmSync(mappedRoot, { recursive: true });
    assert.deepEqual(inboxDigest(fixture), before);
    ran.push('SUBST drive below inbox');
  } finally {
    execFileSync('subst', [`${letter}:`, '/D']);
    fixture.cleanup();
  }
});

test('windows: a split appearing during the final recovery hash prevents receipt recovery', native, async () => {
  const fixture = recoveryFixture();
  const latePart = 'Capture.000001.xml';
  const recovery = mutateDuringReceiptHash(fixture, () => writeFileSync(join(fixture.inbox, latePart), '<late/>'));
  try {
    const result = await collect(fixture, { spawn: recovery.spawn });
    await recovery.mutationDone;
    assert.equal(result.status, 'changed', result.message);
    assert.ok(listing(fixture.inbox).includes(latePart));
    assert.deepEqual(listing(fixture.run), ['NITraces']);
  } finally {
    fixture.cleanup();
  }
  ran.push('split during recovery hash');
});

test('windows: a file added during the final destination hash is a conflict', native, async () => {
  const fixture = recoveryFixture();
  const extra = 'late-extra.txt';
  const recovery = mutateDuringReceiptHash(fixture, () => writeFileSync(join(fixture.run, 'NITraces', extra), 'synthetic extra'));
  try {
    const result = await collect(fixture, { spawn: recovery.spawn });
    await recovery.mutationDone;
    assert.equal(result.status, 'conflict', result.message);
    assert.equal(readFileSync(join(fixture.run, 'NITraces', extra), 'utf8'), 'synthetic extra');
    assert.deepEqual(listing(fixture.run), ['NITraces']);
  } finally {
    fixture.cleanup();
  }
  ran.push('destination addition during final hash');
});

test('windows: a source touched after its own hash, while a later source is hashed, is busy, not already-collected', native, async () => {
  // DETT is hashed first and is tiny; the large XML base and its destination copy keep the helper hashing afterwards.
  // DETT is touched repeatedly, each time with a new timestamp, from shortly after the plan until the helper exits.
  const inbox = { [DETT]: 'x', 'Capture.xml': Buffer.alloc(256 * 1024 * 1024, 0x3c) };
  const fixture = tree(inbox);
  try {
    await expectCollected(fixture, inbox);
    const receipt = readFileSync(join(fixture.run, 'trace-collection.json'));
    let touches = 0;
    const spawn = (command, args) => {
      const child = spawnTraceCollector(command, args);
      const write = child.stdin.write.bind(child.stdin);
      let timer;
      const stop = () => { clearTimeout(timer); clearInterval(timer); };
      child.once('exit', stop);
      child.stdin.write = (chunk, ...writeArgs) => {
        if (!timer && typeof chunk === 'string' && chunk.includes('"op":"plan"')) {
          timer = setTimeout(() => {
            timer = setInterval(() => {
              touches += 1;
              utimesSync(join(fixture.inbox, DETT), new Date(), new Date(Date.UTC(2030, 0, 1) + touches * 1000));
            }, 5);
          }, 30);
        }
        return write(chunk, ...writeArgs);
      };
      return child;
    };
    const result = await collect(fixture, { spawn });
    assert.ok(touches > 0, 'DETT was touched while the helper ran');
    assert.equal(result.status, 'busy', result.message);
    assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt, 'the receipt is unchanged');
    assert.deepEqual(listing(fixture.run), ['NITraces', 'trace-collection.json']);
    assert.equal((await collect(fixture)).status, 'already-collected', 'a retry once the source is quiet verifies the collection');
  } finally {
    fixture.cleanup();
  }
  ran.push('source touched during compare hashing');
});

test('windows: a source touched during the final recovery destination hash is busy and no receipt is written', native, async () => {
  const fixture = recoveryFixture();
  const recovery = mutateDuringReceiptHash(fixture,
    () => utimesSync(join(fixture.inbox, 'Capture.xml'), new Date(), new Date('2030-01-01T00:00:00Z')));
  try {
    const result = await collect(fixture, { spawn: recovery.spawn });
    await recovery.mutationDone;
    assert.equal(result.status, 'busy', result.message);
    assert.deepEqual(listing(fixture.run), ['NITraces'], 'no receipt is committed');
    const retry = await collect(fixture);
    assert.equal(retry.status, 'already-collected', retry.message);
    assert.equal(retry.receipt.recovered, true);
  } finally {
    fixture.cleanup();
  }
  ran.push('source touched during recovery hash');
});

test('windows: a run folder reached through an 8.3 alias of the inbox is unsafe-path', native, async (t) => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  try {
    const short = shortPath(fixture.root);
    if (!short) {
      t.skip('8.3 short names are disabled on this volume');
      return;
    }
    const before = inboxDigest(fixture);
    const nested = join(fixture.inbox, 'run-00000000-0000-4000-8000-000000000001');
    mkdirSync(nested);
    const result = await collectTraces({ inbox: fixture.inbox, runFolder: join(short, 'NITraces', basename(nested)), timeoutMs: 120_000 });
    assert.equal(result.status, 'unsafe-path', result.message);
    assert.deepEqual(readdirSync(nested), [], 'nothing was created inside the inbox');
    rmSync(nested, { recursive: true });
    assert.deepEqual(inboxDigest(fixture), before);
    ran.push('8.3 alias nesting');
  } finally {
    fixture.cleanup();
  }
});

test('windows: junctions in the inbox path, as a candidate or as the destination are unsafe-path', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  try {
    const alias = join(fixture.root, 'alias');
    symlinkSync(fixture.inbox, alias, 'junction');
    assert.equal((await collect({ ...fixture, inbox: alias })).status, 'unsafe-path');
    const viaParent = join(fixture.root, 'parent-alias');
    symlinkSync(fixture.root, viaParent, 'junction');
    assert.equal((await collect({ ...fixture, inbox: join(viaParent, 'NITraces') })).status, 'unsafe-path');
    assert.deepEqual(listing(fixture.run), []);
    rmSync(join(fixture.inbox, 'Capture.xml'));
    const elsewhere = join(fixture.root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(fixture.inbox, 'Capture.xml'), 'junction');
    assert.equal((await collect(fixture)).status, 'unsafe-path');
    assert.deepEqual(listing(fixture.run), []);
  } finally {
    fixture.cleanup();
  }
  const destination = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  try {
    const target = join(destination.root, 'target');
    mkdirSync(target);
    symlinkSync(target, join(destination.run, 'NITraces'), 'junction');
    assert.equal((await collect(destination)).status, 'unsafe-path');
    assert.deepEqual(listing(target), []);
  } finally {
    destination.cleanup();
  }
  ran.push('junction inbox path', 'junction ancestor', 'junction candidate', 'junction destination');
});

test('windows: an interrupted transaction is recovered by verification on retry', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    let helper;
    const killed = await collect(fixture, {
      spawn: (command, args) => (helper = spawnTraceCollector(command, args)),
      onReady: () => interrupt(helper),
    });
    // Nothing is inspected or retried unless the killed helper is confirmed gone; a cause (an onReady failure on a live
    // helper) is kept in that failure.
    requireTerminated(killed);
    assert.equal(killed.status, 'io-error');
    const leftover = listing(fixture.run);
    assert.equal(leftover.length, 1);
    assert.match(leftover[0], /^\.lba-trace-staging-[0-9a-f]{32}$/);
    const staged = Object.fromEntries(listing(join(fixture.run, leftover[0])).map((name) => [name, sha(readFileSync(join(fixture.run, leftover[0], name)))]));
    // The killed attempt's identities died with it: its staging is a leftover the retry reports and never deletes. Its
    // run admission ended with its process, so the retry is admitted, not busy.
    const retry = await collect(fixture);
    assert.equal(retry.status, 'collected', retry.message);
    assert.deepEqual(retry.leftovers, leftover);
    assert.deepEqual(listing(fixture.run), [...leftover, 'NITraces', 'trace-collection.json'].sort());
    assert.deepEqual(Object.fromEntries(listing(join(fixture.run, leftover[0])).map((name) => [name, sha(readFileSync(join(fixture.run, leftover[0], name)))])), staged);
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), Object.keys(inbox).sort());
  } finally {
    fixture.cleanup();
  }
  const published = tree(inbox);
  const partial = `.lba-trace-collection-${'c'.repeat(32)}.tmp`;
  try {
    mkdirSync(join(published.run, 'NITraces'));
    for (const [name, data] of Object.entries(inbox)) writeFileSync(join(published.run, 'NITraces', name), data);
    writeFileSync(join(published.run, partial), 'partial');
    const result = await collect(published);
    assert.equal(result.status, 'already-collected', result.message);
    assert.equal(result.receipt.recovered, true);
    assert.deepEqual(result.leftovers, [partial]);
    assert.deepEqual(listing(published.run), [partial, 'NITraces', 'trace-collection.json'].sort());
    assert.equal(readFileSync(join(published.run, partial), 'utf8'), 'partial', 'the earlier temporary receipt is untouched');
    assert.deepEqual(parseTraceCollectionReceipt(readFileSync(join(published.run, 'trace-collection.json'), 'utf8')), result.receipt);
    assert.equal((await collect(published)).status, 'already-collected');
  } finally {
    published.cleanup();
  }
  ran.push('interrupted staging retry', 'published-without-receipt recovery');
});

test('windows: a split appearing just before the matching-receipt confirmation is changed, not already-collected', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    await expectCollected(fixture, inbox);
    const receipt = readFileSync(join(fixture.run, 'trace-collection.json'));
    // The part lands after `hashed` and before the line that ends the matching-receipt branch reaches the helper
    // (`confirm`; before the fix the branch was acknowledged with `abort`).
    const late = beforeOp(/"op":"(?:confirm|abort)"/, () => writeFileSync(join(fixture.inbox, 'Capture.000001.xml'), '<late/>'));
    const result = await collect(fixture, { spawn: late.spawn });
    assert.ok(late.fired());
    assert.equal(result.status, 'changed', result.message);
    assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt, 'the receipt is unchanged');
    assert.deepEqual(listing(fixture.run), ['NITraces', 'trace-collection.json']);
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), [DETT, 'Capture.xml'].sort(), 'the destination is unchanged');
  } finally {
    fixture.cleanup();
  }
  ran.push('split before matching-receipt confirmation');
});

test('windows: a file added to the published folder while it is verified is a conflict and no receipt is written', native, async () => {
  // The addition is triggered by observing the publication rename; DETT is large so the published copy is still being
  // hashed when it lands. Any addition between the rename and the receipt rename must be refused.
  const inbox = { [DETT]: Buffer.alloc(128 * 1024 * 1024, 0x44), 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const published = join(fixture.run, 'NITraces');
  const extra = 'late-extra.txt';
  let added;
  const publication = beforeOp(/"op":"publish"/, () => {
    const deadline = Date.now() + 60_000;
    added = new Promise((resolve, reject) => {
      const poll = () => {
        try {
          if (existsSync(published)) {
            writeFileSync(join(published, extra), 'synthetic extra');
            resolve();
          } else if (Date.now() > deadline) {
            reject(new Error('the publication rename was never observed'));
          } else {
            setImmediate(poll);
          }
        } catch (error) {
          reject(error);
        }
      };
      setImmediate(poll);
    });
  });
  try {
    const result = await collect(fixture, { spawn: publication.spawn });
    assert.ok(publication.fired());
    await added;
    assert.equal(result.status, 'conflict', result.message);
    assert.deepEqual(listing(fixture.run), ['NITraces'], 'no receipt is committed');
    assert.deepEqual(listing(published), [DETT, 'Capture.xml', extra].sort());
    assert.equal(readFileSync(join(published, extra), 'utf8'), 'synthetic extra', 'the added file is left untouched');
    assert.equal((await collect(fixture)).status, 'conflict', 'a retry does not adopt the changed folder');
  } finally {
    fixture.cleanup();
  }
  ran.push('destination addition during publication verify');
});

test('windows: an existing receipt that is not valid UTF-8 is a conflict and both artifacts are left untouched', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    await expectCollected(fixture, inbox);
    const receiptPath = join(fixture.run, 'trace-collection.json');
    const invalid = Buffer.concat([Buffer.from('{"schema":"lba-trace-collection@1","note":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
    writeFileSync(receiptPath, invalid);
    const result = await collect(fixture);
    assert.equal(result.status, 'conflict', result.message);
    assert.deepEqual(readFileSync(receiptPath), invalid, 'the receipt is unchanged');
    assert.deepEqual(listing(fixture.run), ['NITraces', 'trace-collection.json']);
    assert.equal(readFileSync(join(fixture.run, 'NITraces', 'Capture.xml'), 'utf8'), '<a/>');
  } finally {
    fixture.cleanup();
  }
  ran.push('invalid UTF-8 receipt');
});

test('windows: an unrelated inbox file added mid-transaction is ignored, while a competing export is still changed', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    const result = await collect(fixture, { beforePublish: () => writeFileSync(join(fixture.inbox, 'desktop.ini'), '[x]') });
    assert.equal(result.status, 'collected', result.message);
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), [DETT, 'Capture.xml'].sort());
  } finally {
    fixture.cleanup();
  }
  const recovery = (late) => {
    const published = tree(inbox);
    mkdirSync(join(published.run, 'NITraces'));
    for (const [name, data] of Object.entries(inbox)) writeFileSync(join(published.run, 'NITraces', name), data);
    return { fixture: published, hook: beforeOp(/"op":"receipt"/, () => writeFileSync(join(published.inbox, late), 'x')) };
  };
  const unrelated = recovery('Thumbs.db');
  try {
    const result = await collect(unrelated.fixture, { spawn: unrelated.hook.spawn });
    assert.ok(unrelated.hook.fired());
    assert.equal(result.status, 'already-collected', result.message);
    assert.equal(result.receipt.recovered, true);
    assert.deepEqual(listing(unrelated.fixture.run), ['NITraces', 'trace-collection.json']);
  } finally {
    unrelated.fixture.cleanup();
  }
  const competing = recovery('late.csv');
  try {
    const result = await collect(competing.fixture, { spawn: competing.hook.spawn });
    assert.ok(competing.hook.fired());
    assert.equal(result.status, 'changed', result.message);
    assert.deepEqual(listing(competing.fixture.run), ['NITraces'], 'no receipt is committed');
  } finally {
    competing.fixture.cleanup();
  }
  ran.push('unrelated inbox file ignored', 'competing export before recovered receipt');
});

test('windows: a published trace cannot be rewritten between its verification and the receipt commit', native, async () => {
  const inbox = { [DETT]: 'synthetic dett', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const published = join(fixture.run, 'NITraces');
  const target = join(published, 'Capture.xml');
  const attempts = {};
  // The rewrite keeps the name and the length: only the bytes the receipt records would differ.
  const sealing = beforeOp(/"op":"seal"/, () => {
    const attempt = (name, action) => {
      try {
        action();
        attempts[name] = 'done';
      } catch (error) {
        attempts[name] = error.code;
      }
    };
    attempt('rewrite', () => {
      const fd = openSync(target, 'r+');
      try {
        writeSync(fd, Buffer.from('<b/>'), 0, 4, 0);
      } finally {
        closeSync(fd);
      }
    });
    attempt('rename', () => {
      renameSync(target, `${target}.moved`);
      renameSync(`${target}.moved`, target);
    });
  });
  try {
    const result = await collect(fixture, { spawn: sealing.spawn });
    assert.ok(sealing.fired(), 'the writer ran after verification and before the receipt commit');
    assert.equal(result.status, 'collected', result.message);
    const receipt = parseTraceCollectionReceipt(readFileSync(join(fixture.run, 'trace-collection.json'), 'utf8'));
    assert.deepEqual(receipt, result.receipt);
    assert.deepEqual(listing(published), [DETT, 'Capture.xml'].sort());
    for (const member of receipt.members) {
      const bytes = readFileSync(join(published, member.name));
      assert.equal(sha(bytes), member.sha256, `${member.name}: the receipt records the committed bytes`);
      assert.equal(bytes.length, member.bytes);
    }
    assert.deepEqual(attempts, { rewrite: 'EBUSY', rename: 'EBUSY' }, 'the held published files refuse a writer and a rename');
    assert.equal(readFileSync(target, 'utf8'), '<a/>');
  } finally {
    fixture.cleanup();
  }
  ran.push('published rewrite refused before receipt commit');
});

test('windows: a published trace already open in another program is a conflict, left in place without a receipt', native, async () => {
  const inbox = { [DETT]: 'synthetic dett', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const outside = join(fixture.root, 'outside-link.xml');
  let fd;
  // A hard link outside the run lets a writer hold the staged file open without blocking the publication rename.
  const linked = beforeOp(/"op":"publish"/, () => {
    linkSync(join(fixture.run, `.lba-trace-staging-${GEN}`, 'Capture.xml'), outside);
    fd = openSync(outside, 'r+');
  });
  try {
    const result = await collect(fixture, { spawn: linked.spawn, generation: GEN });
    assert.ok(linked.fired());
    assert.equal(result.status, 'conflict', result.message);
    assert.match(result.message, /open in another program/);
    assert.deepEqual(listing(fixture.run), ['NITraces'], 'no receipt is committed and the folder is left in place');
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), [DETT, 'Capture.xml'].sort());
  } finally {
    if (fd !== undefined) closeSync(fd);
    fixture.cleanup();
  }
  ran.push('published trace open elsewhere');
});

/** Replaces the collector's `seal` line, after the helper has verified and is holding the published members. */
const replacingSeal = (replace) => (command, args) => {
  const child = spawnTraceCollector(command, args);
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, ...writeArgs) => (typeof chunk === 'string' && chunk.includes('"op":"seal"')
    ? replace(child, write) : write(chunk, ...writeArgs));
  return child;
};
const sealReplacements = [
  ['abort', (_child, write) => write('{"op":"abort"}\n')],
  ['closed', (child) => { child.stdin.end(); return true; }],
];

test('windows: an abort or a closed protocol at the seal pause withdraws the published copy and writes no receipt', native, async () => {
  const inbox = { [DETT]: 'synthetic dett', 'Capture.xml': '<a/>' };
  for (const [label, replace] of sealReplacements) {
    const fixture = tree(inbox);
    try {
      const result = await collect(fixture, { spawn: replacingSeal(replace) });
      requireTerminated(result);
      assert.equal(result.status, 'io-error', `${label}: ${result.message}`);
      assert.deepEqual(listing(fixture.run), [], `${label}: no NITraces, staging or receipt is left`);
      await expectCollected(fixture, inbox);
    } finally {
      fixture.cleanup();
    }
  }
  ran.push('abort at seal withdraws', 'closed protocol at seal withdraws');
});

test('windows: a file the collector did not stage survives a withdrawal at the seal pause, left in place as a conflict', native, async () => {
  const inbox = { [DETT]: 'synthetic dett', 'Capture.xml': '<a/>' };
  for (const [label, replace] of sealReplacements) {
    const fixture = tree(inbox);
    const published = join(fixture.run, 'NITraces');
    const foreign = join(published, 'operator notes.txt');
    try {
      // Added after `verified`: the published members are held, but a new file can still be created in the folder.
      const result = await collect(fixture, {
        spawn: replacingSeal((child, write) => { writeFileSync(foreign, 'not the collector\'s'); return replace(child, write); }),
      });
      assert.equal(result.status, 'conflict', `${label}: ${result.message}`);
      assert.match(result.message, /did not stage/);
      assert.deepEqual(listing(fixture.run), ['NITraces'], `${label}: the folder is left in place and no receipt is written`);
      assert.deepEqual(listing(published), [DETT, 'Capture.xml', 'operator notes.txt'].sort());
      assert.equal(readFileSync(foreign, 'utf8'), 'not the collector\'s', `${label}: the foreign file is intact`);
      assert.equal((await collect(fixture)).status, 'conflict', `${label}: a retry does not adopt the folder`);
      assert.deepEqual(listing(fixture.run), ['NITraces']);
    } finally {
      fixture.cleanup();
    }
  }
  ran.push('foreign file survives abort at seal', 'foreign file survives closed protocol at seal');
});

test('windows: abandoned staging cleanup deletes only the files the collector staged, by name and identity', native, async () => {
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
  const staging = join(fixture.run, `.lba-trace-staging-${GEN}`);
  try {
    const result = await collect(fixture, {
      generation: GEN,
      onReady: () => {
        writeFileSync(join(staging, 'operator.txt'), 'not the collector\'s');
        rmSync(join(staging, 'Capture.xml'));
        writeFileSync(join(staging, 'Capture.xml'), 'replaced by someone else');
        writeFileSync(join(fixture.inbox, 'Capture.000001.xml'), '<late/>');
      },
    });
    assert.equal(result.status, 'changed', result.message);
    assert.deepEqual(listing(fixture.run), [basename(staging)], 'the leftover is kept: it is not only the collector\'s');
    assert.deepEqual(listing(staging), ['Capture.xml', 'operator.txt'], 'only the staged DETT copy was deleted');
    assert.equal(readFileSync(join(staging, 'Capture.xml'), 'utf8'), 'replaced by someone else', 'a replaced staged name is not deleted');
    const retry = await collect(fixture);
    assert.equal(retry.status, 'collected', retry.message);
    assert.deepEqual(retry.leftovers, [basename(staging)], 'reported to the caller as a leftover');
    assert.deepEqual(listing(fixture.run), [basename(staging), 'NITraces', 'trace-collection.json'], 'a later attempt leaves it too');
    assert.deepEqual(listing(staging), ['Capture.xml', 'operator.txt']);
  } finally {
    fixture.cleanup();
  }
  ran.push('staging cleanup by identity');
});

test('windows: an earlier attempt\'s staging and temporary receipt are never deleted on retry, even holding only member names', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const staging = `.lba-trace-staging-${'d'.repeat(32)}`;
  const temporary = `.lba-trace-collection-${'e'.repeat(32)}.tmp`;
  try {
    // Exactly what an interrupted attempt leaves, a plan member's name in staging, but nothing proves who made it.
    mkdirSync(join(fixture.run, staging));
    writeFileSync(join(fixture.run, staging, 'Capture.xml'), 'someone else\'s bytes under a member name');
    writeFileSync(join(fixture.run, temporary), 'not a receipt');
    const result = await collect(fixture);
    assert.equal(result.status, 'collected', result.message);
    assert.deepEqual(result.leftovers, [temporary, staging]);
    assert.deepEqual(listing(fixture.run), [temporary, staging, 'NITraces', 'trace-collection.json']);
    assert.deepEqual(listing(join(fixture.run, staging)), ['Capture.xml']);
    assert.equal(readFileSync(join(fixture.run, staging, 'Capture.xml'), 'utf8'), 'someone else\'s bytes under a member name');
    assert.equal(readFileSync(join(fixture.run, temporary), 'utf8'), 'not a receipt');
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), Object.keys(inbox).sort());
    const again = await collect(fixture);
    assert.equal(again.status, 'already-collected', 'leftovers beside NITraces take no part in the receipt check');
    assert.deepEqual(again.leftovers, [temporary, staging]);
  } finally {
    fixture.cleanup();
  }
  ran.push('earlier staging and temporary receipt kept');
});

test('windows: an earlier attempt\'s leftover of the wrong type is kept too, and the retry collects', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const staging = `.lba-trace-staging-${'d'.repeat(32)}`;
  const temporary = `.lba-trace-collection-${'e'.repeat(32)}.tmp`;
  for (const [label, prepare, intact] of [
    ['a staging name that is a file', (run) => writeFileSync(join(run, staging), 'a file, not a folder'),
      (run) => assert.equal(readFileSync(join(run, staging), 'utf8'), 'a file, not a folder')],
    ['a temporary receipt name that is a folder holding a member name', (run) => {
      mkdirSync(join(run, temporary));
      writeFileSync(join(run, temporary, 'Capture.xml'), 'inside');
    }, (run) => assert.equal(readFileSync(join(run, temporary, 'Capture.xml'), 'utf8'), 'inside')],
    ['a member name that is a folder in staging', (run) => {
      mkdirSync(join(run, staging, 'Capture.xml'), { recursive: true });
      writeFileSync(join(run, staging, 'Capture.xml', 'nested.txt'), 'nested');
    }, (run) => assert.equal(readFileSync(join(run, staging, 'Capture.xml', 'nested.txt'), 'utf8'), 'nested')],
  ]) {
    const fixture = tree(inbox);
    try {
      prepare(fixture.run);
      const before = listing(fixture.run);
      const result = await collect(fixture);
      assert.equal(result.status, 'collected', `${label}: ${result.message}`);
      assert.deepEqual(result.leftovers, before, label);
      assert.deepEqual(listing(fixture.run), [...before, 'NITraces', 'trace-collection.json'].sort(), label);
      intact(fixture.run);
    } finally {
      fixture.cleanup();
    }
  }
  ran.push('earlier staging-named file kept', 'earlier temporary-receipt-named folder kept', 'earlier staging with a member-named folder kept');
});

/**
 * The real helper with its `n`th ownership inspection failing, as a listing or identity read can: a deterministic seam
 * that patches the helper source the collector sends (the anchors exist exactly once, before and after the fix).
 */
const failingInspection = (n, launch = spawnTraceCollector) => (command, args) => {
  const child = launch(command, args);
  const write = child.stdin.write.bind(child.stdin);
  let patched = false;
  child.stdin.write = (chunk, ...writeArgs) => {
    if (patched || typeof chunk !== 'string') return write(chunk, ...writeArgs);
    patched = true;
    let source = Buffer.from(chunk.trim(), 'base64').toString('utf8');
    for (const [anchor, replacement] of [
      ['static bool OwnsStaging()', 'static int lbaInspections; static bool OwnsStaging()'],
      ['List<Entry> entries = Enumerate(staging);',
        `if (++lbaInspections == ${n}) throw new HelperFailure("io-error", "Injected ownership inspection failure."); List<Entry> entries = Enumerate(staging);`],
    ]) {
      assert.equal(source.split(anchor).length, 2, anchor);
      source = source.replace(anchor, replacement);
    }
    return write(`${Buffer.from(source, 'utf8').toString('base64')}\n`, ...writeArgs);
  };
  return child;
};

test('windows: an ownership inspection that fails while withdrawing at the seal pause keeps or restores the folder as a conflict', native, async () => {
  const inbox = { [DETT]: 'synthetic dett', 'Capture.xml': '<a/>' };
  for (const [label, replace] of sealReplacements) {
    // 1: the check while the folder is still published; 2: the check after it was renamed back, before any deletion.
    for (const n of [1, 2]) {
      const fixture = tree(inbox);
      const published = join(fixture.run, 'NITraces');
      try {
        const result = await collect(fixture, { spawn: failingInspection(n, replacingSeal(replace)) });
        assert.equal(result.status, 'conflict', `${label} #${n}: ${result.message}`);
        assert.match(result.message, /ownership could not be established/);
        assert.deepEqual(listing(fixture.run), ['NITraces'], `${label} #${n}: kept as NITraces, no staging, nothing deleted, no receipt`);
        assert.deepEqual(listing(published), Object.keys(inbox).sort());
        for (const [name, data] of Object.entries(inbox)) assert.equal(readFileSync(join(published, name), 'utf8'), data, name);
        const retry = await collect(fixture);
        assert.equal(retry.status, 'already-collected', `${label} #${n}: the kept folder still verifies: ${retry.message}`);
        assert.equal(retry.receipt.recovered, true);
      } finally {
        fixture.cleanup();
      }
    }
  }
  ran.push('failed ownership inspection keeps the published folder', 'failed ownership inspection restores the withdrawn folder');
});

test('windows: a published trace open in another program on a retry is a conflict, as on first publication', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const receiptPath = join(fixture.run, 'trace-collection.json');
  const member = join(fixture.run, 'NITraces', 'Capture.xml');
  try {
    await expectCollected(fixture, inbox);
    for (const [label, prepare, expected] of [
      ['matching receipt', () => undefined, ['NITraces', 'trace-collection.json']],
      ['receipt recovery', () => rmSync(receiptPath), ['NITraces']],
    ]) {
      prepare();
      const before = existsSync(receiptPath) ? readFileSync(receiptPath) : undefined;
      const fd = openSync(member, 'r+');
      let result;
      try {
        result = await collect(fixture);
      } finally {
        closeSync(fd);
      }
      assert.equal(result.status, 'conflict', `${label}: ${result.message}`);
      assert.match(result.message, /open in another program/, label);
      assert.deepEqual(listing(fixture.run), expected, `${label}: nothing is written`);
      if (before) assert.deepEqual(readFileSync(receiptPath), before);
      assert.equal(readFileSync(member, 'utf8'), '<a/>');
    }
    const recovered = await collect(fixture);
    assert.equal(recovered.status, 'already-collected', recovered.message);
    assert.equal(recovered.receipt.recovered, true);
  } finally {
    fixture.cleanup();
  }
  ran.push('published trace open elsewhere on retry', 'published trace open elsewhere on recovery');
});

test('windows: a file added to the published folder after the receipt commit makes a retry a conflict, not already-collected', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    await expectCollected(fixture, inbox);
    const receipt = readFileSync(join(fixture.run, 'trace-collection.json'));
    writeFileSync(join(fixture.run, 'NITraces', 'late.txt'), 'added after the receipt');
    const retry = await collect(fixture);
    assert.equal(retry.status, 'conflict', retry.message);
    assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt, 'the receipt is untouched');
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), [DETT, 'Capture.xml', 'late.txt'].sort());
  } finally {
    fixture.cleanup();
  }
  ran.push('post-commit destination addition');
});

// A separate process holds an exclusive read-write-handle oplock (FSCTL_REQUEST_OPLOCK) on one file: another program's
// open of that file breaks it and then waits inside the file system until the holder closes its handle on `release`.
const OPLOCK_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class LbaTestOplock
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle handle, uint code, IntPtr input, int inputSize, IntPtr output, int outputSize, IntPtr returned, IntPtr overlapped);

    public static int Run(string path)
    {
        // GENERIC_READ, share read/write/delete, OPEN_EXISTING, FILE_FLAG_OVERLAPPED.
        SafeFileHandle handle = CreateFileW(path, 0x80000000, 7, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
        if (handle.IsInvalid) { Console.Out.WriteLine("open-failed " + Marshal.GetLastWin32Error()); return 2; }
        IntPtr input = Marshal.AllocHGlobal(12);
        IntPtr output = Marshal.AllocHGlobal(24);
        IntPtr overlapped = Marshal.AllocHGlobal(32);
        for (int offset = 0; offset < 32; offset += 4) Marshal.WriteInt32(overlapped, offset, 0);
        for (int offset = 0; offset < 24; offset += 4) Marshal.WriteInt32(output, offset, 0);
        // REQUEST_OPLOCK_INPUT_BUFFER: version 1, length 12, read | handle | write caching, REQUEST_OPLOCK_INPUT_FLAG_REQUEST.
        Marshal.WriteInt16(input, 0, 1);
        Marshal.WriteInt16(input, 2, 12);
        Marshal.WriteInt32(input, 4, 7);
        Marshal.WriteInt32(input, 8, 1);
        Marshal.WriteInt16(output, 0, 1);
        Marshal.WriteInt16(output, 2, 24);
        ManualResetEvent broken = new ManualResetEvent(false);
        Marshal.WriteIntPtr(overlapped, IntPtr.Size * 2 + 8, broken.SafeWaitHandle.DangerousGetHandle());
        if (DeviceIoControl(handle, 0x00090240, input, 12, output, 24, IntPtr.Zero, overlapped)) { Console.Out.WriteLine("not-granted"); return 3; }
        int error = Marshal.GetLastWin32Error();
        if (error != 997) { Console.Out.WriteLine("not-granted " + error); return 3; }
        Console.Out.WriteLine("armed");
        broken.WaitOne();
        Console.Out.WriteLine("broken");
        Console.In.ReadLine();
        handle.Dispose();
        return 0;
    }
}
`;
const OPLOCK_BOOTSTRAP = [
  "$ErrorActionPreference='Stop'",
  '$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))',
  'Add-Type -TypeDefinition $s -Language CSharp | Out-Null',
  'exit [LbaTestOplock]::Run([Console]::In.ReadLine())',
].join(';');

const OPLOCK_ARM_TIMEOUT_MS = 30_000;
const OPLOCK_BREAK_TIMEOUT_MS = 60_000;
const OPLOCK_EXIT_TIMEOUT_MS = 10_000;

/**
 * Starts the oplock holder and returns at once, so a caller can register `stop` (kill the holder if it is still
 * running, then wait at most `killTimeoutMs` for it to end, else reject as termination unconfirmed) before waiting on
 * `armed`. Every `stop` shares that one attempt, and if it fails every wait on the holder rejects with its error. `armed`
 * resolves to `{ broken, release }` once the oplock is granted; otherwise, including when the holder is silent for
 * `armTimeoutMs`, it stops the holder and rejects. `broken` resolves 'broken' once another open of the file waits on the
 * oplock, or undefined if the holder ended first; a holder silent for `breakTimeoutMs` is stopped and `broken` rejects.
 * `release` lets the holder close its handle and waits at most `exitTimeoutMs` for it to exit, then stops it.
 */
function oplock(path, {
  armTimeoutMs = OPLOCK_ARM_TIMEOUT_MS,
  breakTimeoutMs = OPLOCK_BREAK_TIMEOUT_MS,
  exitTimeoutMs = OPLOCK_EXIT_TIMEOUT_MS,
  killTimeoutMs = TERMINATION_TIMEOUT_MS,
  spawn = spawnProcess,
  command = traceCollectorCommand().command,
  args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', OPLOCK_BOOTSTRAP],
} = {}) {
  const holder = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => holder.once('close', resolve));
  holder.on('error', () => undefined);
  holder.stdin.on('error', () => undefined);
  holder.stderr.resume();
  // A holder that could not be stopped never ends its output: its failed stop must end every wait on that output.
  let stopping;
  let stopFailed;
  const failed = new Promise((_resolve, reject) => { stopFailed = reject; });
  failed.catch(() => undefined);
  const stop = (cause) => (stopping ??= terminate(holder, exited, 'the test oplock holder', { timeoutMs: killTimeoutMs, cause })
    .catch((error) => { stopFailed(error); throw error; }));
  const lines = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
  const line = () => Promise.race([lines.next().then((reply) => reply.value), failed]);
  /** The holder's next line within `ms`; on a failure or the deadline the holder is stopped and the wait rejects. */
  const within = async (ms, late) => {
    let timer;
    const deadline = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(late)), ms); });
    try {
      return await Promise.race([line(), deadline]);
    } catch (error) {
      await stop(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  holder.stdin.write(`${Buffer.from(OPLOCK_SOURCE, 'utf8').toString('base64')}\n${path}\n`);
  const armed = (async () => {
    const reply = await within(armTimeoutMs, `The test oplock holder did not arm within ${armTimeoutMs} ms.`);
    if (reply !== 'armed') {
      const refused = new Error(`The test oplock was not granted: ${reply ?? 'the holder exited before arming'}`);
      await stop(refused);
      throw refused;
    }
    const broken = within(breakTimeoutMs, `The oplocked file was not opened within ${breakTimeoutMs} ms.`);
    broken.catch(() => undefined);
    return {
      broken,
      release: async () => {
        holder.stdin.end('release\n');
        if (await settledWithin(exited.then(() => 'closed'), exitTimeoutMs) !== 'closed') await stop();
      },
    };
  })();
  armed.catch(() => undefined);
  return { armed, stop: () => stop(), process: holder };
}

/**
 * Holds the open of `held` inside the file system while the helper opens its sources (armed just before the plan is
 * forwarded), and touches `touched`, a source the helper opened before `held`, while that open waits. The holder's
 * `stop` is registered as soon as it is spawned, and the helper's exit runs it, so the holder never outlives the
 * collection. `done` settles only after the holder has ended, or rejects as termination unconfirmed (within the kill
 * bound) when it cannot be stopped; a successful stop does not complete the operation: `done` then settles from the
 * holder's own outcome.
 */
function touchWhileOpening(fixture, held, touched, mtime, holderOptions = {}) {
  const state = { touched: false, done: Promise.resolve(), stop: async () => undefined };
  const spawn = (command, args) => {
    const child = spawnTraceCollector(command, args);
    // A failed stop reaches `done` (and the caller's own `stop`) through the holder's waits, so it is not reported here.
    child.once('close', () => { state.stop().catch(() => undefined); });
    const write = child.stdin.write.bind(child.stdin);
    let planned = false;
    child.stdin.write = (chunk, ...writeArgs) => {
      if (planned || typeof chunk !== 'string' || !chunk.includes('"op":"plan"')) return write(chunk, ...writeArgs);
      planned = true;
      const lock = oplock(join(fixture.inbox, held), holderOptions);
      state.stop = lock.stop;
      state.holder = lock.process;
      state.done = (async () => {
        try {
          let granted;
          try {
            granted = await lock.armed;
          } finally {
            write(chunk, ...writeArgs);
          }
          if ((await granted.broken) !== 'broken') throw new Error(`The helper never opened ${held}.`);
          utimesSync(join(fixture.inbox, touched), new Date(), mtime);
          state.touched = true;
          await granted.release();
        } finally {
          await lock.stop();
        }
      })();
      state.done.catch(() => undefined);
      return true;
    };
    return child;
  };
  return { spawn, state };
}

test('host-free: the test oplock holder is stopped and awaited when it is silent, whether its deadline or the caller ends the wait', async () => {
  const silent = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'] };
  const exited = (holder) => holder.exitCode !== null || holder.signalCode !== null;
  const timedOut = oplock('unused', { ...silent, armTimeoutMs: 200 });
  await assert.rejects(timedOut.armed, /^Error: The test oplock holder did not arm within 200 ms\.$/);
  assert.ok(exited(timedOut.process), 'the holder has exited once the arming deadline rejects');
  const stopped = oplock('unused', { ...silent, armTimeoutMs: 60_000 });
  await stopped.stop();
  assert.ok(exited(stopped.process), 'cleanup is available before arming and waits for the exit');
  await assert.rejects(stopped.armed, /not granted: the holder exited before arming/);
  const unbroken = oplock('unused', { command: process.execPath, args: ['-e', 'console.log("armed"); setInterval(() => {}, 1 << 30)'], breakTimeoutMs: 200 });
  await assert.rejects((await unbroken.armed).broken, /^Error: The oplocked file was not opened within 200 ms\.$/);
  assert.ok(exited(unbroken.process), 'an armed holder whose file is never opened is stopped at its deadline');
});

test('host-free: the oplock hook\'s done rejects as termination unconfirmed when the helper\'s exit cannot stop the armed holder', async () => {
  // A synthetic holder arms at once and never reports 'broken'; the unstoppable one ignores its kill and never closes.
  // The "helper" is a real echo process, so its echo of the plan shows that the hook forwarded it after arming.
  const holder = (stoppable) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.stdin.once('data', () => child.stdout.write('armed\n'));
    child.kill = (signal = 'SIGTERM') => {
      if (stoppable && child.signalCode === null) {
        child.signalCode = signal;
        child.stdout.end();
        setImmediate(() => { child.emit('exit', null, signal); child.emit('close', null, signal); });
      }
      return true;
    };
    return child;
  };
  const run = async (stoppable) => {
    const hook = touchWhileOpening({ inbox: 'unused' }, 'held.xml', 'touched.txt', new Date(), {
      spawn: () => holder(stoppable), command: 'unused', args: [], killTimeoutMs: 20,
    });
    const helper = hook.spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)']);
    const closed = new Promise((resolve) => helper.once('close', resolve));
    let echoed = '';
    const forwarded = new Promise((resolve) => {
      helper.stdout.on('data', (chunk) => { echoed += chunk; if (echoed.includes('"op":"plan"')) resolve('forwarded'); });
    });
    helper.stdin.write('{"op":"plan"}\n');
    try {
      assert.equal(await settledWithin(forwarded, 10_000), 'forwarded', 'the plan is forwarded once the holder has armed');
    } finally {
      helper.kill();
      assert.equal(await settledWithin(closed.then(() => 'closed'), 10_000), 'closed');
    }
    // The helper's exit has run the hook's stop, whose kill bound is 20 ms.
    const outcome = await settledWithin(hook.state.done.then(() => 'resolved', (error) => error), 100);
    return { outcome: String(outcome), touched: hook.state.touched };
  };
  assert.deepEqual(await run(false), {
    outcome: 'Error: Termination unconfirmed: the test oplock holder did not end within 20 ms of being killed.', touched: false,
  }, 'a holder that survives its stop fails done within the bound');
  assert.deepEqual(await run(true), { outcome: 'Error: The helper never opened held.xml.', touched: false },
    'after a successful stop, done reports the holder\'s own outcome, never a completed operation');
});

test('windows: the oplock hook stops a silent holder when the helper exits or arming times out', native, async () => {
  const silent = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'] };
  const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>', 'Capture.000001.xml': '<b/>' });
  const exited = (holder) => holder.exitCode !== null || holder.signalCode !== null;
  try {
    const killed = touchWhileOpening(fixture, 'Capture.000001.xml', DETT, new Date(), { ...silent, armTimeoutMs: 600_000 });
    const died = await collect(fixture, {
      spawn: (command, args) => {
        const child = killed.spawn(command, args);
        const write = child.stdin.write;
        child.stdin.write = (chunk, ...writeArgs) => {
          const accepted = write(chunk, ...writeArgs);
          if (typeof chunk === 'string' && chunk.includes('"op":"plan"')) child.kill();
          return accepted;
        };
        return child;
      },
    });
    requireTerminated(died);
    assert.equal(died.status, 'io-error', 'the helper died while the holder was silent');
    await assert.rejects(killed.state.done, /not granted: the holder exited before arming/);
    assert.ok(exited(killed.state.holder), 'the helper exit stopped the holder');
    assert.equal(killed.state.touched, false);
    const timedOut = touchWhileOpening(fixture, 'Capture.000001.xml', DETT, new Date(), { ...silent, armTimeoutMs: 200 });
    const collected = requireTerminated(await collect(fixture, { spawn: timedOut.spawn }));
    await assert.rejects(timedOut.state.done, /^Error: The test oplock holder did not arm within 200 ms\.$/);
    assert.ok(exited(timedOut.state.holder), 'the arming deadline stopped the holder');
    assert.equal(collected.status, 'collected', 'the plan is forwarded once arming fails');
  } finally {
    fixture.cleanup();
  }
  ran.push('silent oplock holder stopped on helper exit', 'silent oplock holder arming deadline');
});

test('windows: an attribute write to an opened source while a later part is being opened is busy, not absorbed', native, async () => {
  // The plan opens the DETT first and the last split part last; the DETT is touched while the last part's open waits.
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>', 'Capture.000001.xml': '<b/>' };
  const fixture = tree(inbox);
  const outcomes = [];
  const attempt = async (mtime) => {
    const hook = touchWhileOpening(fixture, 'Capture.000001.xml', DETT, mtime);
    try {
      const result = requireTerminated(await collect(fixture, { spawn: hook.spawn }));
      await hook.state.stop();
      await hook.state.done;
      assert.ok(hook.state.touched, 'the DETT was touched while the last part was being opened');
      outcomes.push(result.status);
      return result;
    } finally {
      await hook.state.stop();
    }
  };
  try {
    const first = await attempt(new Date('2030-01-01T00:00:00Z'));
    if (first.status === 'busy') assert.deepEqual(listing(fixture.run), [], 'nothing is staged, published or receipted');
    outcomes.push(requireTerminated(await collect(fixture)).status);
    const receipt = readFileSync(join(fixture.run, 'trace-collection.json'));
    const matching = await attempt(new Date('2031-01-01T00:00:00Z'));
    if (matching.status === 'busy') assert.deepEqual(readFileSync(join(fixture.run, 'trace-collection.json')), receipt, 'the receipt is untouched');
    outcomes.push(requireTerminated(await collect(fixture)).status);
    assert.deepEqual(outcomes, ['busy', 'collected', 'busy', 'already-collected'],
      'first collection, retry, matching-receipt check, retry');
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), Object.keys(inbox).sort());
  } finally {
    fixture.cleanup();
  }
  ran.push('source touched while a later source opens', 'source touched while a later source opens on a matching receipt');
});

test('windows: a late name the planner rejects is changed after the recheck, whatever it ends with', native, async () => {
  // A trailing dot or space is not an exact Windows basename (planTraceInbox: invalid-name); Node's fs creates the names
  // through the \\?\ namespace, as NI or a script could.
  const outcomes = {};
  for (const late of ['Capture.000001.xml.', 'desktop.ini ']) {
    const fixture = tree({ [DETT]: 'x', 'Capture.xml': '<a/>' });
    try {
      const result = requireTerminated(await collect(fixture, { beforePublish: () => writeFileSync(join(fixture.inbox, late), '<late/>') }));
      assert.ok(listing(fixture.inbox).includes(late), `${JSON.stringify(late)} kept its exact name`);
      outcomes[late] = result.status;
      if (result.status === 'changed') assert.deepEqual(listing(fixture.run), [], 'nothing is published and no receipt is written');
    } finally {
      fixture.cleanup();
    }
  }
  assert.deepEqual(outcomes, { 'Capture.000001.xml.': 'changed', 'desktop.ini ': 'changed' });
  ran.push('late trailing-dot part name', 'late trailing-space name');
});

test('windows: one attempt per run folder: an overlapping attempt is busy before it lists or creates anything, so the leftover limit holds', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const seeded = ['a', 'b', 'c'].map((digit) => `.lba-trace-staging-${digit.repeat(32)}`);
  for (const name of seeded) mkdirSync(join(fixture.run, name));
  let peak = 0;
  const count = () => { peak = Math.max(peak, ownedEntries(fixture.run).length); };
  const hold = holdOp(/"op":"plan"/);
  try {
    // The first attempt has been admitted and has listed the run (three leftovers, under the limit); its plan is held
    // back, so it has created nothing yet.
    const first = collect(fixture, { spawn: hold.spawn, onReady: count });
    await Promise.race([hold.reached, first.then((ended) => { throw new Error(`the first attempt ended before its plan: ${ended.status}`); })]);
    const beforeSecond = listing(fixture.run);
    let afterSecond;
    // The second starts while the first holds the run. If it is admitted it stages too, and only then lets the first go on.
    const second = collect(fixture, { onReady: async () => { count(); hold.release(); await first; } }).then((result) => {
      try {
        requireTerminated(result, 'the second attempt\'s helper');
        afterSecond = listing(fixture.run);
      } finally {
        hold.release();
      }
      return result;
    });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual({ first: a.status, second: b.status, peak }, { first: 'collected', second: 'busy', peak: TRACE_COLLECTION_LEFTOVER_LIMIT },
      'never more of the collector\'s entries in the run than the limit');
    assert.match(b.message, /in progress in this Windows session/);
    assert.equal('leftovers' in b, false, 'the refused attempt never listed the run');
    assert.deepEqual(afterSecond, beforeSecond, 'the refused attempt changed nothing in the run folder');
    assert.deepEqual(a.leftovers, seeded, 'the inventory is the full exact-match list');
    assert.deepEqual(listing(fixture.run), [...seeded, 'NITraces', 'trace-collection.json'].sort());
  } finally {
    hold.release();
    fixture.cleanup();
  }
  ran.push('overlapping attempt on the same run');
});

test('windows: run admission is keyed by the folder\'s identity: another case or 8.3 spelling is busy, another run folder is not', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const other = join(fixture.root, 'run-00000000-0000-4000-8000-000000000002');
  mkdirSync(other);
  let paused;
  try {
    const aliases = { 'other case': fixture.run.toUpperCase() };
    const short = shortPath(fixture.run);
    if (short) aliases['8.3 name'] = short;
    paused = await pausedCollection(fixture);
    const outcomes = {};
    for (const [label, runFolder] of Object.entries(aliases)) {
      const result = requireTerminated(await collectTraces({ inbox: fixture.inbox, runFolder, timeoutMs: 120_000 }), `the ${label} attempt's helper`);
      outcomes[label] = result.status;
    }
    const published = listing(fixture.run).filter((name) => !OWNED_NAME.test(name));
    // The same inbox into a different run folder is a separate admission.
    outcomes['other run'] = requireTerminated(await collectTraces({ inbox: fixture.inbox, runFolder: other, timeoutMs: 120_000 }), 'the other run\'s helper').status;
    paused.release();
    outcomes.first = requireTerminated(await paused.result).status;
    assert.deepEqual(outcomes, { ...Object.fromEntries(Object.keys(aliases).map((label) => [label, 'busy'])), 'other run': 'collected', first: 'collected' });
    assert.deepEqual(published, [], 'no alias published anything while the first attempt held the run');
    assert.deepEqual(listing(fixture.run), ['NITraces', 'trace-collection.json']);
    assert.deepEqual(listing(other), ['NITraces', 'trace-collection.json']);
    console.log(`# run admission aliases: ${Object.keys(aliases).join(', ')}`);
  } finally {
    paused?.release();
    fixture.cleanup();
  }
  ran.push('run admission by case alias', 'run admission by 8.3 alias (when short names exist)', 'separate run folders admitted');
});

// A second process that opens (and never keeps) the named mutex a collection attempt holds for a run folder, so that
// mutex object outlives a killed holder and is abandoned rather than destroyed. Its key is derived here independently of
// the helper; `held()` (true only while another process owns it) shows that it is the attempt's own.
const ADMISSION_PROBE = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LbaAdmissionProbe
{
    [StructLayout(LayoutKind.Sequential)]
    struct FILE_ID_INFO { public ulong VolumeSerialNumber; public ulong FileIdLow; public ulong FileIdHigh; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FILE_ID_INFO info, uint size);
    public static string Key(string path)
    {
        using (SafeFileHandle handle = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
        {
            if (handle.IsInvalid) throw new Win32Exception();
            FILE_ID_INFO info;
            if (!GetFileInformationByHandleEx(handle, 18, out info, (uint)Marshal.SizeOf(typeof(FILE_ID_INFO)))) throw new Win32Exception();
            return info.VolumeSerialNumber.ToString("x16") + "." + info.FileIdHigh.ToString("x16") + info.FileIdLow.ToString("x16");
        }
    }
}
'@
$mutex = New-Object System.Threading.Mutex($false, ('Local\LbaTraceCollect.Run.' + [LbaAdmissionProbe]::Key($env:LBA_ADMISSION_RUN)))
[Console]::Out.WriteLine('open')
[Console]::Out.Flush()
while ($null -ne [Console]::In.ReadLine()) {
    $owned = $false
    try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if ($owned) { $mutex.ReleaseMutex(); [Console]::Out.WriteLine('free') } else { [Console]::Out.WriteLine('held') }
    [Console]::Out.Flush()
}
$mutex.Dispose()
`;

const ADMISSION_PROBE_REPLY_TIMEOUT_MS = 30_000;
const ADMISSION_PROBE_EXIT_TIMEOUT_MS = 10_000;

/**
 * Starts the admission probe. Each reply (`opened`, `held()`) is bounded by `replyTimeoutMs`: a probe that stays silent
 * is killed and the wait rejects. `close` ends its stdin and waits up to `exitTimeoutMs` for it to exit, then kills it.
 * After a kill it waits at most `killTimeoutMs` for the probe to end, else rejects as termination unconfirmed, so
 * neither a test nor its cleanup can hang on the probe or report it gone while it may still run.
 */
function admissionProbe(run, {
  command = 'powershell.exe',
  args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ADMISSION_PROBE, 'utf16le').toString('base64')],
  spawn = spawnProcess,
  replyTimeoutMs = ADMISSION_PROBE_REPLY_TIMEOUT_MS,
  exitTimeoutMs = ADMISSION_PROBE_EXIT_TIMEOUT_MS,
  killTimeoutMs = TERMINATION_TIMEOUT_MS,
} = {}) {
  const child = spawn(command, args, { env: { ...process.env, LBA_ADMISSION_RUN: run }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exited = new Promise((resolve) => child.once('close', resolve));
  child.on('error', () => undefined);
  child.stdin.on('error', () => undefined);
  const kill = (cause) => terminate(child, exited, 'the admission probe', { timeoutMs: killTimeoutMs, cause });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const reply = await settledWithin(replies.next(), replyTimeoutMs);
    if (reply === 'still pending') {
      const silent = new Error(`The admission probe did not reply within ${replyTimeoutMs} ms.`);
      await kill(silent);
      throw silent;
    }
    if (reply.done) throw new Error('the admission probe ended');
    return reply.value;
  };
  const opened = next();
  opened.catch(() => undefined);
  return {
    opened,
    process: child,
    held: async () => {
      child.stdin.write('probe\n');
      return (await next()) === 'held';
    },
    close: async () => {
      child.stdin.end();
      if (await settledWithin(exited.then(() => 'closed'), exitTimeoutMs) !== 'closed') await kill();
    },
  };
}

test('host-free: a silent admission probe is killed and awaited: its reply and its shutdown are bounded', async () => {
  const silent = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'] };
  const exited = (child) => child.exitCode !== null || child.signalCode !== null;
  const mute = admissionProbe('unused', { ...silent, replyTimeoutMs: 200 });
  await assert.rejects(mute.opened, /^Error: The admission probe did not reply within 200 ms\.$/);
  assert.ok(exited(mute.process), 'the probe has exited once its reply deadline rejects');
  const stuck = admissionProbe('unused', { ...silent, replyTimeoutMs: 600_000, exitTimeoutMs: 200 });
  await stuck.close();
  assert.ok(exited(stuck.process), 'close kills a probe that ignores the end of its stdin and waits for its exit');
});

test('host-free: a test process that survives its kill fails the test as termination unconfirmed, never as cleaned up', async () => {
  // Real silent children whose kill is ignored; each is really killed afterwards, so none outlives the test.
  const children = [];
  const ignoresKill = (command, args, options) => {
    const child = spawnProcess(command, args, options);
    const closed = new Promise((resolve) => child.once('close', resolve));
    const kill = child.kill.bind(child);
    child.kill = () => true;
    children.push({ child, closed, kill });
    return child;
  };
  const silent = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'], spawn: ignoresKill, killTimeoutMs: 200 };
  const arms = { ...silent, args: ['-e', 'console.log("armed"); setInterval(() => {}, 1 << 30)'] };
  const unconfirmed = (label) => new RegExp(`^Error: Termination unconfirmed: ${label} did not end within 200 ms of being killed\\.$`);
  try {
    const mute = admissionProbe('unused', { ...silent, replyTimeoutMs: 100 });
    await assert.rejects(mute.opened, (error) => unconfirmed('the admission probe').test(String(error))
      && /did not reply within 100 ms/.test(String(error.cause)));
    const stuck = admissionProbe('unused', { ...silent, replyTimeoutMs: 600_000, exitTimeoutMs: 100 });
    await assert.rejects(stuck.close(), unconfirmed('the admission probe'));
    const unarmed = oplock('unused', { ...silent, armTimeoutMs: 100 });
    await assert.rejects(unarmed.armed, (error) => unconfirmed('the test oplock holder').test(String(error))
      && /did not arm within 100 ms/.test(String(error.cause)));
    await assert.rejects(unarmed.stop(), unconfirmed('the test oplock holder'));
    const armed = oplock('unused', { ...arms, exitTimeoutMs: 100 });
    await assert.rejects((await armed.armed).release(), unconfirmed('the test oplock holder'));
    const helper = ignoresKill(silent.command, silent.args, {});
    await assert.rejects(terminate(helper, exitOf(helper), 'the collection helper', { timeoutMs: 200 }), unconfirmed('the collection helper'));
    assert.ok(children.every(({ child }) => child.exitCode === null && child.signalCode === null), 'every child really was still running');
  } finally {
    for (const { kill } of children) kill();
    assert.equal(await settledWithin(Promise.all(children.map(({ closed }) => closed)).then(() => 'closed'), 10_000), 'closed');
  }
});

test('windows: an attempt that dies holding run admission does not block the run: the abandoned admission is taken over', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  const probe = admissionProbe(fixture.run);
  try {
    assert.equal(await probe.opened, 'open');
    let helper;
    let ownedByAttempt;
    const killed = await collect(fixture, {
      spawn: (command, args) => (helper = spawnTraceCollector(command, args)),
      onReady: async () => {
        ownedByAttempt = await probe.held();
        await interrupt(helper);
      },
    });
    // The retry runs only once the killed helper is confirmed gone; a cause (a silent probe, or the helper surviving its
    // kill) is kept in that failure.
    requireTerminated(killed);
    assert.equal(ownedByAttempt, true, 'the probe has the running attempt\'s own admission mutex open');
    assert.equal(killed.status, 'io-error');
    // The probe's handle kept the mutex object alive, so the killed owner abandoned it.
    const retry = await collect(fixture);
    assert.equal(retry.status, 'collected', retry.message);
    assert.equal(retry.leftovers.length, 1, 'the killed attempt\'s staging is reported, never deleted');
    assert.deepEqual(listing(join(fixture.run, 'NITraces')), Object.keys(inbox).sort());
  } finally {
    await probe.close();
    fixture.cleanup();
  }
  ran.push('abandoned run admission');
});

test('windows: leftovers are reported only after a valid opened: absent on an earlier refusal, empty when there are none', native, async () => {
  const inbox = { [DETT]: 'x', 'Capture.xml': '<a/>' };
  const fixture = tree(inbox);
  try {
    const clean = await expectCollected(fixture, inbox);
    assert.deepEqual(clean.leftovers, [], 'listed, and none found');
    const leftover = `.lba-trace-staging-${'d'.repeat(32)}`;
    mkdirSync(join(fixture.run, leftover));
    const receiptPath = join(fixture.run, 'trace-collection.json');
    // Refused while the receipt is inspected, before the helper sends `opened`: the run listing never reaches Node.
    writeFileSync(receiptPath, Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
    const refused = await collect(fixture);
    assert.equal(refused.status, 'conflict', refused.message);
    assert.equal('leftovers' in refused, false, 'omitted: not proof that the run folder is clear');
    assert.deepEqual(listing(fixture.run), [leftover, 'NITraces', 'trace-collection.json'].sort());
  } finally {
    fixture.cleanup();
  }
  ran.push('leftovers omitted before opened');
});

test('windows integration cases run', native, () => {
  console.log(`# windows trace-collect cases: ${ran.join('; ')}`);
  assert.ok(ran.length >= 20);
});
