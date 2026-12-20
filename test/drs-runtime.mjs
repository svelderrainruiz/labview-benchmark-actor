import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';

const require = createRequire(import.meta.url);
const fsPromises = require('node:fs/promises');
const {
  checkDrsTraces, DETT_EXPORT_HINT, detectDrs, draftDrsFindings, drsFailureMessage, forgetReviewedStationRoot, recordReviewedStationRoot, resolveDrsSnapshot,
  reviewedStationRoot, runDrs, validateDrsStationRoot,
} = require('../out/drsRuntime.js');
const {
  captureUtcOffset, hasNoTraces, listTraceFiles, MAX_CAUSE_LENGTH, parseTraceCheck, TRACE_CHECK_UNSUPPORTED, TRACE_GUIDE_STEPS, traceCheckFailure,
  traceCheckLines, TraceCheckQueue, TraceFolderWatcher, traceFindingsText, traceGate, traceInputsText, traceSetComplete, traceRunKey, traceSetIdentity, traceStatusText, TRUNCATED_MARKER, utcOffsetText,
} = require('../out/traceCheck.js');
const { installPinnedDrs } = require('../out/drsPin.js');
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'lba-drs-runtime-')));
try {
  const packageDirectory = path.join(root, 'package');
  const storageDirectory = path.join(root, 'global storage');
  await mkdir(packageDirectory);
  const zip = new yazl.ZipFile();
  for (const name of [
    'diadem-support.json', 'diadem-support.schema.json', 'diadem/launch.vbs', 'diadem/review.vbs',
    'diadem/requirements.vbs', 'tools/diadem-registration.ps1', 'tools/drs-entry.mjs', 'tools/drs-entry.ps1',
    'tools/open-review.ps1', 'tools/open-requirements.ps1', 'src/diadem-support.mjs',
  ]) {
    zip.addBuffer(Buffer.from('Package-only fixture; no DIAdem or capture data.'), name);
  }
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const archive = 'diadem-reviewer-station-v0.1.0.zip';
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  await writeFile(path.join(packageDirectory, archive), bytes);
  await writeFile(path.join(packageDirectory, 'drs-pin.json'), JSON.stringify({
    repository: 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station',
    version: 'v0.1.0', archive, sha256: hash(bytes),
  }));
  const paths = { packageDirectory, storageDirectory };
  const noProcess = async () => { throw new Error('No process may run'); };

  // T-118: other platforms neither unpack the station nor start a metadata probe.
  assert.equal(await detectDrs({ packageDirectory: path.join(root, 'absent'), storageDirectory }, 'linux', noProcess), false);
  await assert.rejects(stat(storageDirectory), { code: 'ENOENT' });
  const probes = [];
  for (const available of [true, false]) {
    assert.equal(await detectDrs(paths, 'win32', async (command, args) => {
      probes.push({ command, args });
      return { stdout: JSON.stringify({ available }), stderr: '' };
    }), available);
  }
  assert.equal(probes.length, 2);
  assert.ok(probes.every(({ command, args }) => command === 'node' && args.at(-1).startsWith('file:')));
  await assert.rejects(() => detectDrs(paths, 'win32', async () => ({ stdout: '{"available":"yes"}', stderr: '' })), /invalid result/);
  await assert.rejects(() => detectDrs(paths, 'win32', async () => { throw new Error('metadata unreadable'); }), /metadata unreadable/);

  // T-119: argument-array launch, every known capture protected, and no reverse writes.
  const capture = path.join(root, 'run-package-only');
  const otherCapture = path.join(root, 'run-other-package-only');
  await mkdir(capture);
  await mkdir(otherCapture);
  const captureBytes = Buffer.from('read-only package test fixture');
  await writeFile(path.join(capture, 'capture.json'), captureBytes);
  const request = {
    kind: 'capture', runFolder: capture, stationRoot: path.join(root, 'review output'),
    captureDirectories: [capture, otherCapture], captureRoots: [],
  };
  for (const stationRoot of ['', 'relative', capture, path.join(otherCapture, 'nested', 'output'), root]) {
    await assert.rejects(() => runDrs(paths, { ...request, stationRoot }, noProcess), /absolute|overlap/);
  }
  assert.equal(await validateDrsStationRoot(`${capture}-separate`, [capture]), `${capture}-separate`);
  const emptyCaptures = path.join(root, 'new storage', 'captures');
  for (const stationRoot of [emptyCaptures, path.join(emptyCaptures, 'unfinished', 'review')]) {
    await assert.rejects(() => validateDrsStationRoot(stationRoot, [], [emptyCaptures]), /overlap/);
  }
  assert.equal(await validateDrsStationRoot(path.dirname(emptyCaptures), [], [emptyCaptures]), path.dirname(emptyCaptures));
  for (const marker of ['capture.json', 'capture-meta.json', 'capture-status.json', 'active-capture-session.json',
    'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.jsonl', 'gpu.json', 'tdms.json', 'NITraces', 'frame-00001.png']) {
    const historical = path.join(root, `historical-${marker}`);
    await mkdir(historical);
    await writeFile(path.join(historical, marker), '');
    for (const stationRoot of [historical, path.join(historical, 'nested', 'review')]) {
      await assert.rejects(() => runDrs(paths, { ...request, stationRoot, captureDirectories: [] }, noProcess), /overlap/);
    }
    assert.deepEqual(await readdir(historical), [marker]);
    assert.equal(await readFile(path.join(historical, marker), 'utf8'), '');
  }
  const tdmsCapture = path.join(root, 'historical-tdms.json');
  await mkdir(path.join(tdmsCapture, 'tdms'));
  await writeFile(path.join(tdmsCapture, 'tdms', 'part.tdms'), captureBytes);
  for (const stationRoot of [tdmsCapture, path.join(tdmsCapture, 'nested', 'review')]) {
    await assert.rejects(() => runDrs(paths, { ...request, stationRoot, captureDirectories: [] }, noProcess), /overlap/);
  }
  assert.deepEqual((await readdir(tdmsCapture)).sort(), ['tdms', 'tdms.json']);
  assert.deepEqual(await readdir(path.join(tdmsCapture, 'tdms')), ['part.tdms']);
  assert.deepEqual(await readFile(path.join(tdmsCapture, 'tdms', 'part.tdms')), captureBytes);
  for (const seriesName of ['stream-1-640x480', 'renamed-owned-series']) {
    const historical = path.join(root, `only-${seriesName}`);
    const series = path.join(historical, 'tdms', seriesName);
    await mkdir(series, { recursive: true });
    await writeFile(path.join(series, 'images-00000.tdms'), captureBytes);
    if (seriesName === 'renamed-owned-series') {
      await writeFile(path.join(series, 'index.owner.json'), '{"Capture":"host-free fixture"}\n');
    }
    const listing = (await readdir(series)).sort();
    assert.deepEqual(await readdir(historical), ['tdms'], 'no top-level capture marker masks the TDMS-series check');
    for (const stationRoot of [historical, path.join(historical, 'new output'), path.join(series, 'nested output')]) {
      await assert.rejects(() => runDrs(paths, { ...request, stationRoot, captureDirectories: [] }, noProcess), /overlap/);
    }
    assert.deepEqual(await readdir(historical), ['tdms']);
    assert.deepEqual((await readdir(series)).sort(), listing);
    assert.deepEqual(await readFile(path.join(series, 'images-00000.tdms')), captureBytes);
  }
  const existingStation = path.join(root, 'earlier station');
  await mkdir(path.join(existingStation, 'tdms', 'ordinary-output'), { recursive: true });
  await writeFile(path.join(existingStation, 'tdms', 'ordinary-output', 'run.tdms'), captureBytes);
  assert.equal(await validateDrsStationRoot(existingStation, []), existingStation);
  assert.equal(await validateDrsStationRoot(path.join(existingStation, 'tdms'), []), path.join(existingStation, 'tdms'));
  const redirected = path.join(root, 'redirected historical');
  await symlink(path.join(root, 'historical-frames.jsonl'), redirected, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => validateDrsStationRoot(path.join(redirected, 'new review'), []), /overlap/);
  const dangling = path.join(root, 'dangling review');
  await symlink(emptyCaptures, dangling, process.platform === 'win32' ? 'junction' : 'dir');
  for (const stationRoot of [dangling, path.join(dangling, 'nested output')]) {
    await assert.rejects(() => runDrs(paths, { ...request, stationRoot, captureRoots: [emptyCaptures] }, noProcess),
      /cannot resolve|unresolved/i);
  }
  if (process.platform === 'win32') {
    // T-141: the required capture-account inbox is a sibling, not origin evidence for the entire profile.
    // Only synthetic fixture paths are substituted; the real inbox is never opened, moved or removed.
    const savedProfile = process.env.USERPROFILE;
    const profile = path.join(root, 'capture-account');
    const inbox = path.join(profile, 'NITraces');
    await mkdir(inbox, { recursive: true });
    const traceBytes = Buffer.from('synthetic inbox bytes\r\n');
    await writeFile(path.join(inbox, 'dett.txt'), traceBytes);
    try {
      process.env.USERPROFILE = profile;
      const sibling = path.join(profile, 'station');
      await mkdir(sibling);
      for (const stationRoot of [sibling, path.join(sibling, 'new output'), path.join(profile, 'NITraces-other')]) {
        assert.equal(await validateDrsStationRoot(stationRoot, []), stationRoot);
      }
      const profileAlias = path.join(root, 'profile alias');
      await symlink(profile, profileAlias, 'junction');
      assert.equal(await validateDrsStationRoot(path.join(profileAlias, 'station', 'new output'), []),
        path.join(sibling, 'new output'));
      for (const stationRoot of [profile, inbox, path.join(inbox, 'new output')]) {
        await assert.rejects(() => validateDrsStationRoot(stationRoot, []), /overlap|traverse/);
      }
      const inboxAlias = path.join(root, 'inbox alias');
      await symlink(inbox, inboxAlias, 'junction');
      await assert.rejects(() => validateDrsStationRoot(path.join(inboxAlias, 'new output'), []), /overlap/);
      const escape = path.join(inbox, 'outbound junction');
      await symlink(sibling, escape, 'junction');
      await assert.rejects(() => validateDrsStationRoot(path.join(escape, 'new output'), []), /traverse/);
      await assert.rejects(() => validateDrsStationRoot(path.join(inboxAlias, 'outbound junction', 'new output'), []), /traverse/);

      // Copilot r4841707776: an unregistered historical run, outside the account inbox, is hidden by two junctions.
      const historicalInbox = path.join(root, 'run-87654321-1234-4234-8234-123456789abc', 'NITraces');
      const external = path.join(root, 'external station');
      await mkdir(path.join(historicalInbox, 'nested'), { recursive: true });
      await mkdir(external);
      await writeFile(path.join(historicalInbox, 'dett.txt'), traceBytes);
      for (const [label, target] of [['inbox', historicalInbox], ['nested', path.join(historicalInbox, 'nested')]]) {
        const inbound = path.join(root, `historical ${label} alias`);
        await symlink(target, inbound, 'junction');
        await symlink(external, path.join(target, 'out'), 'junction');
        await assert.rejects(() => validateDrsStationRoot(path.join(target, 'out', 'review'), [], []), /traverse/);
        await assert.rejects(() => validateDrsStationRoot(path.join(inbound, 'out', 'review'), [], []), /traverse/,
          `${label}: canonicalized intermediate prefix traverses historical NITraces before escaping`);
      }
      assert.deepEqual(await readFile(path.join(historicalInbox, 'dett.txt')), traceBytes);
      assert.equal(await validateDrsStationRoot(external, [], []), external);
      assert.equal(await validateDrsStationRoot(sibling, [], []), sibling);

      const run = path.join(profile, 'historical run');
      await mkdir(path.join(run, 'NITraces'), { recursive: true });
      await writeFile(path.join(run, 'capture.json'), '{}');
      for (const stationRoot of [run, path.join(run, 'review'), path.join(run, 'NITraces', 'review')]) {
        await assert.rejects(() => validateDrsStationRoot(stationRoot, []), /overlap/);
      }
      const unfinishedRun = path.join(profile, 'run-12345678-1234-4234-8234-123456789abc');
      await mkdir(path.join(unfinishedRun, 'NITraces'), { recursive: true });
      await assert.rejects(() => validateDrsStationRoot(path.join(unfinishedRun, 'review'), []), /overlap/);
      // Other capture-origin markers, run identities and explicit capture/storage boundaries still exclude runs.
      await assert.rejects(() => validateDrsStationRoot(sibling, [profile]), /overlap/);
      await assert.rejects(() => validateDrsStationRoot(sibling, [], [profile]), /overlap/);
      await writeFile(path.join(profile, 'capture-meta.json'), '{}');
      await assert.rejects(() => validateDrsStationRoot(sibling, []), /identified by its files/);
      assert.deepEqual(await readFile(path.join(inbox, 'dett.txt')), traceBytes);
      assert.deepEqual((await readdir(inbox)).sort(), ['dett.txt', 'outbound junction']);

      const redirectedProfile = path.join(root, 'redirected account');
      const redirectedTarget = path.join(root, 'trace target');
      await mkdir(redirectedProfile);
      await mkdir(redirectedTarget);
      await symlink(redirectedTarget, path.join(redirectedProfile, 'NITraces'), 'junction');
      process.env.USERPROFILE = redirectedProfile;
      assert.equal(await validateDrsStationRoot(path.join(redirectedProfile, 'station'), []),
        path.join(redirectedProfile, 'station'));
      for (const stationRoot of [redirectedTarget, path.join(redirectedTarget, 'new output'),
        path.join(redirectedProfile, 'NITraces', 'new output')]) {
        await assert.rejects(() => validateDrsStationRoot(stationRoot, []), /overlap/);
      }
      const targetAlias = path.join(root, 'target alias');
      await symlink(redirectedTarget, targetAlias, 'junction');
      await assert.rejects(() => validateDrsStationRoot(path.join(targetAlias, 'new output'), []), /overlap/);
    } finally {
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
    }
  }
  const launches = [];
  const launch = async (command, args) => {
    launches.push({ command, args });
    return { stdout: 'DRS Review opened\n', stderr: '' };
  };
  assert.equal(await runDrs(paths, request, launch), 'DRS Review opened');
  const args = launches[0].args;
  assert.equal(launches[0].command, 'powershell.exe');
  assert.equal(args[args.indexOf('-RunFolder') + 1], capture);
  assert.equal(args[args.indexOf('-StationRoot') + 1], request.stationRoot);
  assert.deepEqual(await readdir(capture), ['capture.json']);
  assert.deepEqual(await readFile(path.join(capture, 'capture.json')), captureBytes);
  const installation = await installPinnedDrs(packageDirectory, path.join(storageDirectory, 'drs-packages'));
  const entry = path.join(installation.installationRoot, 'tools', 'open-review.ps1');
  const originalEntry = await readFile(entry);
  await writeFile(entry, 'changed');
  await assert.rejects(() => runDrs(paths, request, noProcess), /does not match the pinned archive/);
  await writeFile(entry, originalEntry);
  for (const ending of ['', '\n', '\r\n']) {
    assert.equal(await runDrs(paths, request, async () => ({ stdout: `DRS Review opened${ending}`, stderr: '' })), 'DRS Review opened');
  }
  for (const stdout of [' DRS Review opened', 'DRS Review opened ', '\nDRS Review opened',
    'DRS Review opened\n\n', 'DRS Review opened\r\n\r\n', 'DRS Review opened\r', 'DRS Review opened\nunexpected output']) {
    await assert.rejects(() => runDrs(paths, request, async () => ({ stdout, stderr: '' })), /open confirmation/);
  }
  {
    // LBA-REQ-129: beforeLaunch runs after the station root and the package are checked, right before the spawn.
    const order = [];
    const spawn = async () => { order.push('spawn'); return { stdout: 'DRS Review opened', stderr: '' }; };
    assert.equal(await runDrs(paths, { ...request, beforeLaunch: async () => { order.push('hook'); return true; } }, spawn), 'DRS Review opened');
    assert.deepEqual(order, ['hook', 'spawn'], 'a hook resolving true is followed by the launch');
    order.length = 0;
    assert.equal(await runDrs(paths, { ...request, beforeLaunch: async () => { order.push('hook'); return false; } }, spawn), undefined);
    assert.deepEqual(order, ['hook'], 'a hook resolving false never spawns the station');
    assert.deepEqual(await readdir(capture), ['capture.json'], 'a declined launch leaves the run as it was');
    await writeFile(entry, 'changed');
    await assert.rejects(() => runDrs(paths, { ...request, beforeLaunch: async () => { order.push('early'); return true; } }, noProcess),
      /does not match the pinned archive/);
    await writeFile(entry, originalEntry);
    assert(!order.includes('early'), 'the hook runs only after the package is verified');
    order.length = 0;
    assert.equal(await runDrs(paths, request, spawn), 'DRS Review opened');
    assert.deepEqual(order, ['spawn'], 'without the hook the launch is unchanged');
    // #205: the validated station root is reported only after the station confirms the review opened.
    const reported = [];
    await runDrs(paths, { ...request, reviewed: async (stationRoot) => { reported.push(stationRoot); } }, spawn);
    assert.deepEqual(reported, [await validateDrsStationRoot(request.stationRoot, [capture])], 'a confirmed review reports its validated root');
    await assert.rejects(() => runDrs(paths, { ...request, reviewed: async (stationRoot) => { reported.push(stationRoot); } },
      async () => ({ stdout: 'unexpected', stderr: '' })), /open confirmation/);
    assert.equal(reported.length, 1, 'an unconfirmed review records no station root');
  }
  const failure = drsFailureMessage(Object.assign(new Error('process failed'), { stderr: 'Policy refused\nContact the administrator' }));
  assert.match(failure, /Policy refused Contact the administrator/);
  assert.doesNotMatch(failure, /[\r\n]/);
  // #194: the one-command entry cannot pass --utc-offset, so a missing DETT pair gets the DETT export step instead.
  const exportStep = /File > Export \(Ctrl\+E\).*\.txt.*NITraces|NITraces.*File > Export \(Ctrl\+E\)/;
  const noOffset = 'The run was not converted: Capture.xml holds local times of day and the run has no UTC offset: add the DETT '
    + '.det and .txt pair to <NITraces>, or pass --utc-offset <+hh:mm> (ADR-0005). Select a finished LBA run folder and check '
    + 'the station root; DIAdem was not contacted.';
  const missingPair = drsFailureMessage(Object.assign(new Error('process failed'), { stderr: `${noOffset}\r\n` }));
  assert.equal(missingPair, 'The run was not converted: Capture.xml holds local times of day and the run has no UTC offset. '
    + `DIAdem was not contacted. ${DETT_EXPORT_HINT}`);
  assert.match(missingPair, exportStep);
  assert.match(missingPair, /HH:mm:ss\.fffffff/);
  assert.doesNotMatch(missingPair, /utc-offset|station settings|station root/i);
  const relative = drsFailureMessage(new Error('the first row of Main Application Instance.txt is at 00:00:00, as an export in '
    + 'relative time is, so the DETT pair\'s offset (+01:00) may be only the time of the first event; export it again with '
    + 'DETT\'s absolute time format, or confirm the run\'s offset with --utc-offset (ADR-0005)'));
  assert.equal(relative, 'the first row of Main Application Instance.txt is at 00:00:00, as an export in relative time is, so '
    + `the DETT pair's offset (+01:00) may be only the time of the first event. ${DETT_EXPORT_HINT}`);
  assert.match(drsFailureMessage(new Error('The run was not converted: the capture has no frames.')), /Check the station settings/,
    'other refusals keep the generic hint');

  // T-120: LBA checks the schema identifier; the full schema remains DRS's boundary.
  const snapshot = Buffer.from(JSON.stringify({ schema: 'ecosystem-requirements@1' }));
  const local = path.join(root, 'local snapshot.json');
  await writeFile(local, snapshot);
  const noNetwork = async () => { throw new Error('No network read may occur for a local snapshot'); };
  assert.equal(await resolveDrsSnapshot(local, storageDirectory, noNetwork), local);
  if (process.platform === 'win32') {
    for (const ambiguous of [local.slice(2), local.slice(2).replaceAll('\\', '/')]) {
      await assert.rejects(() => resolveDrsSnapshot(ambiguous, storageDirectory, noNetwork), /absolute file path/);
    }
  }
  assert.equal(await runDrs(paths, { ...request, kind: 'requirements', snapshot: local }, async (command, argv) => {
    assert.equal(command, 'powershell.exe');
    assert.equal(argv[argv.indexOf('-Snapshot') + 1], local);
    return { stdout: 'DRS Requirements opened\n', stderr: '' };
  }, noNetwork), 'DRS Requirements opened');
  assert.deepEqual(await readFile(local), snapshot);
  await writeFile(local, '{"schema":"unsupported"}');
  await assert.rejects(() => runDrs(paths, { ...request, kind: 'requirements', snapshot: local }, noProcess, noNetwork), /ecosystem-requirements@1/);

  const snapshotHash = hash(snapshot);
  const release = Buffer.from('{"tag_name":"v1.2.3"}');
  const sums = Buffer.from(`${snapshotHash}  ecosystem-requirements.json\n`);
  const publicBytes = (url) => url.endsWith('/latest') ? release : url.endsWith('/SHA256SUMS') ? sums : snapshot;
  const downloads = [];
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      downloads.push(url);
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(new Headers(options.headers).get('Authorization'), null);
      return new Response(publicBytes(url));
    };
    const downloaded = await resolveDrsSnapshot('', storageDirectory);
    assert.deepEqual(await readFile(downloaded), snapshot);
    assert.deepEqual(downloads, [
      'https://api.github.com/repos/svelderrainruiz/ecosystem/releases/latest',
      'https://github.com/svelderrainruiz/ecosystem/releases/download/v1.2.3/SHA256SUMS',
      'https://github.com/svelderrainruiz/ecosystem/releases/download/v1.2.3/ecosystem-requirements.json',
    ]);
    const concurrentStorage = path.join(root, 'parallel snapshots');
    const concurrent = await Promise.all([
      resolveDrsSnapshot('', concurrentStorage), resolveDrsSnapshot('', concurrentStorage),
    ]);
    assert.equal(concurrent[0], concurrent[1]);
    assert.deepEqual(await readFile(concurrent[0]), snapshot);
    assert.deepEqual(await readdir(path.dirname(concurrent[0])), [`${snapshotHash}.json`]);
    globalThis.fetch = async () => new Response(Buffer.alloc(16 * 1024 * 1024 + 1));
    await assert.rejects(() => resolveDrsSnapshot('', storageDirectory), /exceeds 16 MiB/);
  } finally {
    globalThis.fetch = savedFetch;
  }
  const requirementsEntry = path.join(installation.installationRoot, 'tools', 'open-requirements.ps1');
  const originalRequirementsEntry = await readFile(requirementsEntry);
  try {
    await assert.rejects(() => runDrs(paths, { ...request, kind: 'requirements', snapshot: '' }, noProcess,
      async (url) => {
        if (url.endsWith('/ecosystem-requirements.json')) await writeFile(requirementsEntry, 'changed during download');
        return publicBytes(url);
      }), /does not match the pinned archive/);
  } finally {
    await writeFile(requirementsEntry, originalRequirementsEntry);
  }
  const badStorage = path.join(root, 'unverified download');
  await assert.rejects(() => resolveDrsSnapshot('', badStorage, async (url) =>
    url.endsWith('/ecosystem-requirements.json') ? Buffer.from('changed') : publicBytes(url)), /does not match its release SHA-256/);
  await assert.rejects(stat(badStorage), { code: 'ENOENT' });
  await assert.rejects(() => resolveDrsSnapshot('', badStorage, async (url) =>
    url.endsWith('/SHA256SUMS') ? Buffer.from(`${snapshotHash}  ECOSYSTEM-REQUIREMENTS.JSON\n`) : publicBytes(url)), /no unique snapshot/);
  await assert.rejects(() => resolveDrsSnapshot('', badStorage, async (url) =>
    url.endsWith('/SHA256SUMS') ? Buffer.concat([sums, sums]) : publicBytes(url)), /no unique snapshot/);
  const cached = path.join(storageDirectory, 'requirements-snapshots', `${snapshotHash}.json`);
  await writeFile(cached, 'changed cache');
  await assert.rejects(() => resolveDrsSnapshot('', storageDirectory, async (url) => publicBytes(url)), /cached requirements snapshot has changed/);
  assert.equal(await readFile(cached, 'utf8'), 'changed cache');
  const racingStorage = path.join(root, 'competing snapshot');
  const competingFile = path.join(racingStorage, 'requirements-snapshots', `${snapshotHash}.json`);
  const originalWrite = fsPromises.writeFile;
  try {
    fsPromises.writeFile = async (file, ...args) => {
      await originalWrite(file, ...args);
      if (path.basename(file) === 'snapshot.json'
        && path.dirname(path.dirname(file)) === path.dirname(competingFile)) {
        await originalWrite(competingFile, 'changed after the cache-miss check', { flag: 'wx' });
      }
    };
    await assert.rejects(() => resolveDrsSnapshot('', racingStorage, async (url) => publicBytes(url)),
      /cached requirements snapshot has changed/);
    assert.equal(await readFile(competingFile, 'utf8'), 'changed after the cache-miss check',
      'publishing must never replace a competing cache entry');
    assert.deepEqual(await readdir(path.dirname(competingFile)), [`${snapshotHash}.json`]);
  } finally {
    fsPromises.writeFile = originalWrite;
  }

  // T-129 (LBA-REQ-129): the trace check's result, gate, text, expected UTC offset, folder watcher and station call.
  const finding = (id, level, extra = {}) => ({ id, level, reason: null, message: `${id} message.`, fix: `${id} fix.`, ...extra });
  const allInputs = { dettDet: true, dettTxt: true, ioTraceCapture: true, ioTraceExport: true };
  const noInputs = { dettDet: false, dettTxt: false, ioTraceCapture: false, ioTraceExport: false };
  const stationResult = (check) => `${JSON.stringify({ code: 0, check: {
    schema: 'drs-trace-check@1', verdict: 'pass', inputs: allInputs, utcOffset: { minutes: -300, source: 'dett-pair' },
    capture: { spanS: 12.5 }, dett: { events: 40, firstS: 0.25, lastS: 11 }, ioTrace: { calls: 9, firstS: 1, lastS: 10.04 },
    findings: [], ...check,
  } })}\r\n`;
  const pass = parseTraceCheck(stationResult({}));
  assert.deepEqual(pass, {
    schema: 'drs-trace-check@1', verdict: 'pass', inputs: allInputs, utcOffset: { minutes: -300, source: 'dett-pair' },
    captureSpanS: 12.5, dett: { count: 40, firstS: 0.25, lastS: 11 }, ioTrace: { count: 9, firstS: 1, lastS: 10.04 }, findings: [],
  });
  const bare = parseTraceCheck(stationResult({ utcOffset: undefined, capture: null, dett: null, ioTrace: undefined,
    verdict: 'warn', findings: [finding('dett-txt-missing', 'warn', { reason: undefined })] }));
  assert.deepEqual([bare.utcOffset, bare.captureSpanS, bare.dett, bare.ioTrace, bare.findings[0].reason],
    [{ minutes: null, source: 'none' }, null, { count: null, firstS: null, lastS: null }, { count: null, firstS: null, lastS: null }, null]);
  for (const invalid of [
    '', '\n', `${stationResult({})}${stationResult({})}`, 'not json', '[]', JSON.stringify({ code: 1, check: {} }),
    JSON.stringify({ code: 0 }), stationResult({ schema: 'drs-trace-check@2' }), stationResult({ inputs: { ...allInputs, dettTxt: 'yes' } }),
    stationResult({ inputs: null }), stationResult({ findings: {} }), stationResult({ verdict: 'warn' }),
    stationResult({ verdict: 'warn', findings: [finding('x', 'fail')] }), stationResult({ verdict: 'warn', findings: [finding('x', 'info')] }),
    stationResult({ verdict: 'warn', findings: [finding('', 'warn')] }), stationResult({ verdict: 'warn', findings: [finding('x', 'warn', { fix: 1 })] }),
    stationResult({ verdict: 'warn', findings: [finding('x', 'warn', { reason: 3 })] }), stationResult({ verdict: 'warn', findings: ['x'] }),
    stationResult({ dett: { events: '40' } }), stationResult({ ioTrace: { calls: 1, firstS: 7777 } }).replace('7777', '1e999'),
    stationResult({ dett: [] }), stationResult({ utcOffset: 'dett-pair' }), stationResult({ utcOffset: { source: 1 } }), stationResult({ capture: 12 }),
  ]) {
    assert.throws(() => parseTraceCheck(invalid), /invalid trace check result/, `refuses ${JSON.stringify(invalid)}`);
  }
  const lone = parseTraceCheck(stationResult({ verdict: 'warn', inputs: noInputs, findings: [finding('no-traces', 'warn')] }));
  const historyDepth = parseTraceCheck(stationResult({ verdict: 'warn', findings: [finding('iotrace-history-depth', 'warn')] }));
  const noTracesAndMore = parseTraceCheck(stationResult({ verdict: 'warn', inputs: noInputs, findings: [finding('no-traces', 'warn'), finding('capture-span', 'warn')] }));
  const failing = parseTraceCheck(stationResult({ verdict: 'fail', findings: [finding('dett-txt', 'fail', { reason: 'relative-time' }), finding('dett-before-start', 'warn')] }));
  assert.deepEqual([pass, lone, historyDepth, noTracesAndMore, failing].map(traceGate), ['open', 'open', 'confirm', 'confirm', 'block']);
  assert.deepEqual([pass, lone, historyDepth, noTracesAndMore, failing].map(hasNoTraces), [false, true, false, false, false]);

  assert.deepEqual([60, -300, 330, 0, -570, 840].map(utcOffsetText), ['+01:00', '-05:00', '+05:30', '+00:00', '-09:30', '+14:00']);
  const offsetRun = path.join(root, 'run-offset');
  await mkdir(offsetRun);
  assert.equal(captureUtcOffset(offsetRun), undefined);
  for (const body of ['not json', '[]', '{}', '{"startMs":"1"}']) {
    await writeFile(path.join(offsetRun, 'capture.json'), body);
    assert.equal(captureUtcOffset(offsetRun), undefined);
  }
  const startMs = Date.UTC(2025, 6, 1, 12);
  await writeFile(path.join(offsetRun, 'capture.json'), JSON.stringify({ startMs }));
  assert.equal(captureUtcOffset(offsetRun), undefined, 'historical captures never inherit the review host timezone');
  for (const minutes of [-840, -345, 0, 330, 840]) {
    await writeFile(path.join(offsetRun, 'capture.json'), JSON.stringify({ startMs, meta: { utcOffsetMinutes: minutes, stopUtcOffsetMinutes: minutes } }));
    assert.equal(captureUtcOffset(offsetRun), utcOffsetText(minutes));
  }
  for (const meta of [
    { utcOffsetMinutes: 60 }, { stopUtcOffsetMinutes: 60 }, { utcOffsetMinutes: null, stopUtcOffsetMinutes: null },
    { utcOffsetMinutes: '60', stopUtcOffsetMinutes: 60 }, { utcOffsetMinutes: 0.5, stopUtcOffsetMinutes: 0.5 },
    { utcOffsetMinutes: 841, stopUtcOffsetMinutes: 841 }, { utcOffsetMinutes: -841, stopUtcOffsetMinutes: -841 },
    { utcOffsetMinutes: 60, stopUtcOffsetMinutes: 120 },
  ]) {
    await writeFile(path.join(offsetRun, 'capture.json'), JSON.stringify({ meta }));
    assert.throws(() => captureUtcOffset(offsetRun), /UTC offset/);
  }

  assert.deepEqual(traceCheckLines(failing), [
    'verdict fail: DETT .det and .txt, NI I/O Trace .nitrace and export; DETT 40 event(s) from 0.3 s to 11 s; '
      + 'NI I/O Trace 9 call(s) from 1 s to 10 s; capture 12.5 s; UTC offset -05:00 (dett-pair)',
    'fail dett-txt: dett-txt message. Fix: dett-txt fix.',
    'warn dett-before-start: dett-before-start message. Fix: dett-before-start fix.',
  ]);
  assert.deepEqual(traceCheckLines(bare), ['verdict warn: DETT .det and .txt, NI I/O Trace .nitrace and export',
    'warn dett-txt-missing: dett-txt-missing message. Fix: dett-txt-missing fix.']);
  assert.equal(traceInputsText(lone), 'no trace files in NITraces (traces are optional)');
  assert.equal(traceInputsText(parseTraceCheck(stationResult({ inputs: { ...noInputs, dettDet: true } }))), 'DETT .det');
  assert.equal(traceInputsText(parseTraceCheck(stationResult({ inputs: { ...noInputs, ioTraceExport: true } }))), 'NI I/O Trace export');
  assert.equal(traceCheckLines(parseTraceCheck(stationResult({ inputs: { ...noInputs, dettDet: true }, dett: { events: 3 },
    ioTrace: null, capture: {}, utcOffset: null })))[0], 'verdict pass: DETT .det; DETT 3 event(s)', 'a series without its span');
  assert.equal(traceFindingsText(failing, 'fail'), 'dett-txt message. dett-txt fix.');
  assert.equal(traceFindingsText(failing), 'dett-txt message. dett-txt fix.\ndett-before-start message. dett-before-start fix.');
  assert.deepEqual(traceStatusText({ status: 'unsupported' }), { text: '$(info) Traces: not checked', tooltip: TRACE_CHECK_UNSUPPORTED });
  assert.match(TRACE_CHECK_UNSUPPORTED, /^The pinned station cannot check traces/);
  assert.deepEqual(traceStatusText({ status: 'error', message: 'cause.' }), { text: '$(warning) Traces: check failed', tooltip: 'cause.' });
  assert.equal(traceStatusText({ status: 'checked', check: lone }).text, '$(info) Traces: none');
  assert.equal(traceStatusText({ status: 'checked', check: pass }).text, '$(pass) Traces: pass');
  assert.equal(traceStatusText({ status: 'checked', check: historyDepth }).text, '$(warning) Traces: warn (1)');
  assert.deepEqual(traceStatusText({ status: 'checked', check: failing }), { text: '$(error) Traces: fail (2)', tooltip: traceCheckLines(failing).join('\n') });
  assert.match(TRACE_GUIDE_STEPS, /Before each capture[^]*Call history depth[^]*"Capture Options"[^]*\.det[^]*File > Export \(Ctrl\+E\)[^]*\.nitrace[^]*\.csv/);

  const runFolder = path.join(root, 'run-00000000-0000-4000-8000-000000000129');
  const station = path.join(root, 'station root');
  const redacted = (error) => traceCheckFailure(error, { runFolder, others: [station, ''] });
  const stderrFailure = redacted(Object.assign(new Error(`Command failed: powershell.exe -File ${station}\\tools\\check-traces.ps1`), {
    code: 4, stderr: `The folder ${runFolder} is not a finished run;\r\nsee ${station} or C:\\Other\\x.log or \\\\host\\share\\y Select a run.\r\n`,
  }));
  assert.equal(stderrFailure, 'The folder <run folder> is not a finished run; see <path> or <path>',
    'an unquoted path is redacted to the end of its clause');
  assert.match(redacted(Object.assign(new Error('timed out'), { killed: true, stderr: '' })), /did not finish in time/);
  assert.match(redacted(Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' })), /powershell\.exe\) was not found/);
  assert.match(redacted(Object.assign(new Error('Command failed'), { code: 1, stderr: ' ' })), /exited with code 1 and gave no cause/);
  assert.equal(redacted(new Error(`Cannot read ${runFolder}\nnow`)), 'Cannot read <run folder> now');
  assert.equal(redacted('D:\\elsewhere refused'), '<path>');
  // Synthetic paths with spaces: no segment of any of them may reach a notification or tooltip.
  const spaced = [
    ['Cannot open "C:\\Trace Files\\Private Session.log" now.', 'Cannot open <path> now.'],
    ["Cannot open 'C:\\Trace Files\\Private Session.log' now.", 'Cannot open <path> now.'],
    ['Cannot open C:\\Trace Files\\Private Session.log', 'Cannot open <path>'],
    ['Cannot open "\\\\trace host\\Shared Traces\\Private Session.log"; retry.', 'Cannot open <path>; retry.'],
    ['Cannot open \\\\trace host\\Shared Traces\\Private Session.log; retry.', 'Cannot open <path>; retry.'],
    ['Cannot open C:/Trace Files/Private Session.log | retry.', 'Cannot open <path> | retry.'],
  ];
  for (const [message, expected] of spaced) {
    const text = redacted(new Error(message));
    assert.equal(text, expected, `redacts ${message}`);
    for (const segment of ['Trace Files', 'Private', 'Session', 'trace host', 'Shared Traces', '.log']) {
      assert(!text.includes(segment), `${JSON.stringify(text)} holds no path segment ${segment}`);
    }
  }
  assert.equal(redacted(new Error('The station refused: exit code 3; see its README.')), 'The station refused: exit code 3; see its README.',
    'a message without a path is unchanged');
  // Synthetic known paths: what follows a known path after a separator is part of it, and //host/share is a UNC path.
  const known = (message) => traceCheckFailure(new Error(message), { runFolder: 'C:\\Users\\me\\captures\\run-1', others: ['C:\\Users\\me\\pkg'] });
  const continued = [
    ["ENOENT: no such file or directory, open 'C:\\Users\\me\\captures\\run-1\\NITraces\\Private Session.det'",
      'ENOENT: no such file or directory, open <run folder>'],
    ['Cannot read C:\\Users\\me\\captures\\run-1\\NITraces\\Private Session.det; retry', 'Cannot read <run folder>; retry'],
    ['Bad file at C:\\Users\\me\\pkg\\tools\\check traces.ps1', 'Bad file at <path>'],
    ['Cannot read c:\\users\\me\\captures\\RUN-1/NITraces/Private Session.det', 'Cannot read <run folder>'],
    ['Cannot open //trace host/share/Private Name/x.det', 'Cannot open <path>'],
    ['Cannot open "//trace host/share/Private Name/x.det" now.', 'Cannot open <path> now.'],
  ];
  for (const [message, expected] of continued) {
    const text = known(message);
    assert.equal(text, expected, `redacts ${message}`);
    for (const segment of ['NITraces', 'Private Session', 'tools', 'check traces', 'Private Name', 'x.det', 'Users', 'trace host']) {
      assert(!text.includes(segment), `${JSON.stringify(text)} holds no path segment ${segment}`);
    }
  }
  assert.equal(known('Run folder C:\\Users\\me\\captures\\run-1 is not finished.'), 'Run folder <run folder> is not finished.',
    'a known path alone is still replaced by its token');
  const url = 'See https://www.ni.com/docs/en-US/bundle/save-traces.html for the steps.';
  assert.equal(known(url), url, 'a URL is not a host path and stays as it is');
  // A quote inside a quoted path does not close it; only a quote followed by whitespace, punctuation or the end does.
  const obrien = known("ENOENT: no such file or directory, open 'C:\\Users\\me\\captures\\run-1\\NITraces\\O'Brien Trace.det'");
  assert.equal(obrien, 'ENOENT: no such file or directory, open <run folder>');
  for (const segment of ['Brien', 'Trace.det', 'NITraces']) assert(!obrien.includes(segment), `${JSON.stringify(obrien)} holds no ${segment}`);
  assert.equal(known("Cannot open 'D:\\O'Brien\\x.det': denied"), 'Cannot open <path>: denied', 'a quote followed by a colon closes the path');
  // The redaction is linear and bounded: long causes finish at once and are cut, marked, at MAX_CAUSE_LENGTH.
  for (const unit of ['/', '"//a', "'C:\\", '\\\\a ']) {
    const started = performance.now();
    const text = known(unit.repeat(100000));
    const elapsed = performance.now() - started;
    assert(elapsed < 250, `${JSON.stringify(unit)} x 100000 is redacted in ${elapsed.toFixed(1)} ms`);
    assert(text.length <= MAX_CAUSE_LENGTH + TRUNCATED_MARKER.length && text.endsWith('(truncated)'), 'a long cause is cut and marked');
  }
  assert.equal(known('x'.repeat(MAX_CAUSE_LENGTH)), 'x'.repeat(MAX_CAUSE_LENGTH), 'a cause of exactly the maximum is not cut');

  const tracesFolder = path.join(root, 'NITraces');
  assert.deepEqual(listTraceFiles(tracesFolder), []);
  await mkdir(path.join(tracesFolder, 'folder.csv'), { recursive: true });
  await writeFile(path.join(tracesFolder, 'Main Application Instance.det'), 'four');
  await writeFile(path.join(tracesFolder, 'Main Application Instance.TXT'), 'tx');
  await writeFile(path.join(tracesFolder, 'notes.log'), 'ignored');
  const listed = listTraceFiles(tracesFolder).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(listed.map(({ name, size }) => ({ name, size })),
    [{ name: 'Main Application Instance.det', size: 4 }, { name: 'Main Application Instance.TXT', size: 2 }]);
  assert(listed.every((file) => Number.isFinite(file.mtimeMs) && file.mtimeMs > 0), 'each listed trace file has its write time');
  assert.deepEqual([[], ['a.det'], ['a.det', 'a.txt'], ['a.txt'], ['b.nitrace'], ['b.nitrace', 'b.csv'], ['b.nitrace', 'b.xml'],
    ['b.csv'], ['notes.log']].map(traceSetComplete), [false, false, true, false, false, true, true, true, false]);

  let now = 0;
  let files = [];
  let checks = 0;
  let finish;
  const watcher = new TraceFolderWatcher({ list: () => files, now: () => now, check: () => { checks += 1; return new Promise((resolve) => { finish = resolve; }); } });
  const at = (ms) => { now = ms; watcher.tick(); };
  at(0); at(5000);
  assert.equal(checks, 0, 'an empty folder is never checked');
  files = [{ name: 'a.det', size: 4 }, { name: 'a.txt', size: 2 }];
  at(6000); at(7000);
  assert.equal(checks, 0, 'a new set waits until its files stop changing');
  at(8000);
  assert.equal(checks, 1, 'a stable complete set is checked');
  files = [{ name: 'a.det', size: 4 }, { name: 'a.txt', size: 3 }];
  at(9000); at(20000);
  assert.equal(checks, 1, 'no check overlaps a running one');
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  at(21000);
  assert.equal(checks, 1, 'the set that changed during a check starts its wait again');
  at(23000);
  assert.equal(checks, 2, 'the set that changed during a check is checked once it has been stable');
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  at(30000);
  assert.equal(checks, 2, 'an unchanged set is checked once');
  files = [...files, { name: 'b.nitrace', size: 1 }];
  at(31000); at(40000);
  assert.equal(checks, 2, 'a .nitrace without its export waits longer');
  at(61000);
  assert.equal(checks, 3, 'an incomplete set is checked after the longer wait');
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  const failingWatcher = new TraceFolderWatcher({ list: () => files, now: () => now, incompleteStableMs: 20, check: async () => { checks += 1; throw new Error('check failed'); } });
  failingWatcher.tick(); now += 20; failingWatcher.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 4, 'a failed check does not escape the watcher');
  const clockWatcher = new TraceFolderWatcher({ list: () => [{ name: 'd.csv', size: 1 }], stableMs: 0, check: async () => { checks += 1; } });
  clockWatcher.tick(); clockWatcher.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 5, 'the watcher keeps the real clock by default');
  {
    // A set that changes and comes back, or a file saved again in place, is due for a check again.
    let clock = 0;
    let set = [];
    let rechecks = 0;
    const setA = [{ name: 'e.det', size: 4, mtimeMs: 1000 }, { name: 'e.txt', size: 2, mtimeMs: 1000 }];
    const again = new TraceFolderWatcher({ list: () => set, now: () => clock, check: async () => { rechecks += 1; } });
    const tickAt = async (ms) => { clock = ms; again.tick(); await new Promise((resolve) => setImmediate(resolve)); };
    set = setA;
    await tickAt(0); await tickAt(3000);
    assert.equal(rechecks, 1, 'set A is checked once stable');
    await tickAt(6000); await tickAt(9000);
    assert.equal(rechecks, 1, 'an unchanged set is still checked only once');
    set = [];
    await tickAt(10000); await tickAt(13000);
    set = setA;
    await tickAt(14000); await tickAt(15000);
    assert.equal(rechecks, 1, 'set A back again waits until it settles');
    await tickAt(17000);
    assert.equal(rechecks, 2, 'A, then no files, then A again is checked again');
    set = [{ ...setA[0], mtimeMs: 20000 }, setA[1]];
    await tickAt(20000); await tickAt(23000);
    assert.equal(rechecks, 3, 'a file saved again with the same name and size is checked again');
    await tickAt(30000);
    assert.equal(rechecks, 3, 'the re-saved set is checked only once');
    again.dispose();
  }
  {
    // The identity of a run's trace files: sorted relative names under NITraces, subfolders included, with size and write time.
    const run = await mkdtemp(path.join(tmpdir(), 'lba-trace-identity-'));
    try {
      assert.equal(traceSetIdentity(run), '', 'a run without NITraces has the empty identity');
      await mkdir(path.join(run, 'NITraces', 'DETT'), { recursive: true });
      await writeFile(path.join(run, 'NITraces', 'b.csv'), 'csv');
      await writeFile(path.join(run, 'NITraces', 'DETT', 'a.det'), 'det');
      const first = traceSetIdentity(run);
      assert.deepEqual(first.split('\n').map((line) => line.split('\u0000')[0]), ['DETT/a.det', 'b.csv'], 'names are relative, sorted and include subfolders');
      assert.equal(traceSetIdentity(run), first, 'an unchanged set keeps its identity');
      await utimes(path.join(run, 'NITraces', 'DETT', 'a.det'), 1, 1);
      const touched = traceSetIdentity(run);
      assert.notEqual(touched, first, 'a new write time changes the identity');
      const csv = path.join(run, 'NITraces', 'b.csv');
      const before = await stat(csv);
      await writeFile(csv, 'csv, longer');
      await utimes(csv, before.atime, before.mtime);
      assert.notEqual(traceSetIdentity(run), touched, 'a new size changes the identity');
    } finally {
      await rm(run, { recursive: true, force: true });
    }
  }
  {
    // A run's queue key is its real path, through a junction and lower-cased on Windows; an unresolvable folder falls back.
    const real = await realpath(await mkdtemp(path.join(tmpdir(), 'lba-trace-key-')));
    try {
      await mkdir(path.join(real, 'run-1'));
      let junction = true;
      try {
        await symlink(real, `${real}-alias`, 'junction');
      } catch (error) {
        junction = false;
        console.log(`  skip  the junction key case: ${error.code ?? error.message}`);
      }
      const key = traceRunKey(path.join(real, 'run-1'));
      if (junction) assert.equal(traceRunKey(path.join(`${real}-alias`, 'run-1')), key, 'a run reached through a junction has its real key');
      if (process.platform === 'win32') {
        assert.equal(traceRunKey(path.join(real.toUpperCase(), 'RUN-1')), key, 'a case-different spelling has the same key');
        assert.equal(key, key.toLowerCase(), 'the key is lower-cased on Windows');
      }
      const missing = path.join(real, 'missing', '..', 'gone');
      const expected = path.resolve(missing);
      assert.equal(traceRunKey(missing), process.platform === 'win32' ? expected.toLowerCase() : expected, 'an unresolvable folder falls back to its absolute path');
    } finally {
      await rm(`${real}-alias`, { force: true });
      await rm(real, { recursive: true, force: true });
    }
  }
  {
    // F1: every check of a run goes through one queue; Status and Output take only the newest started check's result.
    const applied = [];
    const queue = new TraceCheckQueue((result) => applied.push(result));
    const pending = [];
    const stationCheck = (label) => () => new Promise((resolve, reject) => { pending.push({ label, resolve, reject }); });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    let clock = 0;
    const auto = new TraceFolderWatcher({ list: () => [{ name: 'f.csv', size: 1, mtimeMs: 1 }], now: () => clock, stableMs: 0,
      check: async () => { await queue.request('run-f', stationCheck('automatic')); } });
    auto.tick(); auto.tick();
    await settle();
    assert.deepEqual(pending.map((p) => p.label), ['automatic'], 'the watcher\'s automatic check goes through the queue');
    const onDemand = queue.request('run-f', stationCheck('on demand'));
    const preOpen = queue.request('run-f', stationCheck('pre-open'));
    await settle();
    assert.equal(pending.length, 1, 'a request while a check of the run is in flight waits for it');
    pending[0].resolve('old files');
    await settle();
    assert.deepEqual(pending.map((p) => p.label), ['automatic', 'on demand'], 'then exactly one fresh check runs');
    pending[1].resolve('current files');
    assert.deepEqual([await onDemand, await preOpen], ['current files', 'current files'],
      'requests that waited together share the fresh check, which started after them');
    assert.deepEqual(applied, ['old files', 'current files'], 'the newer result is the one left applied');
    await settle();
    const later = queue.request('run-f', stationCheck('later'));
    await settle();
    assert.equal(pending.length, 3, 'an idle run starts its check at once');
    pending[2].resolve('later files');
    assert.equal(await later, 'later files');

    const slow = queue.request('run-g', stationCheck('run g'));
    const fast = queue.request('run-h', stationCheck('run h'));
    await settle();
    pending[4].resolve('run h result');
    await fast;
    pending[3].resolve('run g result');
    assert.equal(await slow, 'run g result', 'a stale check still answers its caller');
    assert.equal(applied.at(-1), 'run h result', 'a stale result that ends last is dropped, so the newer status stays');

    const failed = queue.request('run-i', stationCheck('failing'));
    const afterFailure = queue.request('run-i', stationCheck('after failure'));
    await settle();
    pending[5].reject(new Error('station gone'));
    await assert.rejects(failed, /station gone/);
    await settle();
    pending[6].resolve('recovered');
    assert.equal(await afterFailure, 'recovered', 'a waiting request still gets its fresh check after a failed one');
    auto.dispose();
  }
  watcher.dispose();
  files = [];
  at(70000); files = [{ name: 'c.det', size: 1 }, { name: 'c.txt', size: 1 }]; at(71000); at(90000);
  assert.equal(checks, 5, 'a disposed watcher never checks');

  assert.deepEqual(await checkDrsTraces(paths, { runFolder: capture }, noProcess), { status: 'unsupported' },
    'the pinned v0.1.0 station has no trace check');
  await assert.rejects(() => checkDrsTraces(paths, { runFolder: capture, expectUtcOffset: '5:00' }, noProcess), /UTC offset/);
  const tracePackage = path.join(root, 'trace package');
  await mkdir(tracePackage);
  const traceZip = new yazl.ZipFile();
  for (const name of [
    'diadem-support.json', 'diadem-support.schema.json', 'diadem/launch.vbs', 'diadem/review.vbs',
    'diadem/requirements.vbs', 'tools/diadem-registration.ps1', 'tools/drs-entry.mjs', 'tools/drs-entry.ps1',
    'tools/open-review.ps1', 'tools/open-requirements.ps1', 'src/diadem-support.mjs', 'tools/check-traces.ps1',
  ]) {
    traceZip.addBuffer(Buffer.from('Package-only fixture; no DIAdem, capture or trace data.'), name);
  }
  traceZip.end();
  const traceBytes = await buffer(traceZip.outputStream);
  await writeFile(path.join(tracePackage, 'diadem-reviewer-station-v0.2.0.zip'), traceBytes);
  await writeFile(path.join(tracePackage, 'drs-pin.json'), JSON.stringify({
    repository: 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station',
    version: 'v0.2.0', archive: 'diadem-reviewer-station-v0.2.0.zip', sha256: hash(traceBytes),
  }));
  const tracePaths = { packageDirectory: tracePackage, storageDirectory: path.join(root, 'trace storage') };
  const traceCalls = [];
  const checked = await checkDrsTraces(tracePaths, { runFolder, expectUtcOffset: '-05:00' }, async (command, argv) => {
    traceCalls.push({ command, argv });
    return { stdout: stationResult({ verdict: 'fail', findings: [finding('dett-txt', 'fail')] }), stderr: '' };
  });
  assert.equal(checked.status, 'checked');
  assert.equal(checked.check.verdict, 'fail');
  assert.equal(traceCalls[0].command, 'powershell.exe');
  assert.deepEqual(traceCalls[0].argv.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File']);
  assert.match(traceCalls[0].argv[6], /[\\/]tools[\\/]check-traces\.ps1$/);
  assert.deepEqual(traceCalls[0].argv.slice(7), ['-RunFolder', runFolder, '-ExpectUtcOffset:-05:00'],
    'the run folder and the offset go as whole arguments');
  await checkDrsTraces(tracePaths, { runFolder }, async (command, argv) => {
    assert.deepEqual(argv.slice(7), ['-RunFolder', runFolder]);
    return { stdout: stationResult({}), stderr: '' };
  });
  await assert.rejects(() => checkDrsTraces(tracePaths, { runFolder }, async () => ({ stdout: stationResult({}), stderr: 'warning\n' })), /beside its result/);
  await assert.rejects(() => checkDrsTraces(tracePaths, { runFolder }, async () => ({ stdout: 'DRS Review opened\n', stderr: '' })), /invalid trace check result/);
  const stationFailure = await checkDrsTraces(tracePaths, { runFolder }, async (command, argv) => {
    throw Object.assign(new Error(`Command failed: ${command} ${argv.join(' ')}`), {
      code: 4, stderr: `The folder ${runFolder} under ${tracePaths.storageDirectory} is not a finished LBA run. Select a finished run.\r\n`,
    });
  }).then(() => 'resolved', (error) => error.message);
  assert.equal(stationFailure, 'The folder <run folder> under <path> is not a finished LBA run. Select a finished run.');

  // T-134 (LBA-REQ-134): the pinned station's findings draft entry.
  await mkdir(runFolder, { recursive: true });
  const findingRequest = {
    stationRoot: path.join(root, 'review output'), captureDirectories: [], captureRoots: [], runFolder,
  };
  assert.deepEqual(await draftDrsFindings(tracePaths, findingRequest, noProcess), { status: 'unsupported' },
    'a pinned station without tools/draft-findings.ps1 cannot draft findings');
  const findingPackage = path.join(root, 'finding package');
  await mkdir(findingPackage);
  const findingZip = new yazl.ZipFile();
  for (const name of [
    'diadem-support.json', 'diadem-support.schema.json', 'diadem/launch.vbs', 'diadem/review.vbs',
    'diadem/requirements.vbs', 'tools/diadem-registration.ps1', 'tools/drs-entry.mjs', 'tools/drs-entry.ps1',
    'tools/open-review.ps1', 'tools/open-requirements.ps1', 'src/diadem-support.mjs', 'tools/check-traces.ps1',
    'tools/draft-findings.ps1',
  ]) {
    findingZip.addBuffer(Buffer.from('Package-only fixture; no DIAdem, capture or trace data.'), name);
  }
  findingZip.end();
  const findingBytes = await buffer(findingZip.outputStream);
  await writeFile(path.join(findingPackage, 'diadem-reviewer-station-v0.3.0.zip'), findingBytes);
  await writeFile(path.join(findingPackage, 'drs-pin.json'), JSON.stringify({
    repository: 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station',
    version: 'v0.3.0', archive: 'diadem-reviewer-station-v0.3.0.zip', sha256: hash(findingBytes),
  }));
  const findingPaths = { packageDirectory: findingPackage, storageDirectory: path.join(root, 'finding storage') };
  await mkdir(findingRequest.stationRoot, { recursive: true });
  for (const stationRoot of ['relative', path.join(root, 'unplugged station'), undefined]) {
    await assert.rejects(() => draftDrsFindings(findingPaths, { ...findingRequest, stationRoot }, noProcess), /used to review this run is unavailable/,
      'a missing review root is refused before the station runs');
  }
  await assert.rejects(() => draftDrsFindings(findingPaths, { ...findingRequest, stationRoot: root }, noProcess), /overlap/,
    'the review root is validated again before the station runs');
  // #205: the review root is remembered per run folder, by its real path.
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder), undefined, 'a run never reviewed has no root');
  const begin = (folder) => forgetReviewedStationRoot(findingPaths.storageDirectory, folder);
  const rr = (folder, stationRoot, review) => recordReviewedStationRoot(findingPaths.storageDirectory, folder, stationRoot, review);
  await rr(runFolder, findingRequest.stationRoot, await begin(runFolder));
  await rr(capture, path.join(root, 'other station'), await begin(capture));
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder), findingRequest.stationRoot);
  if (process.platform === 'win32') {
    assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder.toUpperCase()), findingRequest.stationRoot,
      'a differently cased path to the same run finds its root');
  }
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, capture), path.join(root, 'other station'),
    'one run\'s record leaves another run\'s record alone');
  const [reviewA, reviewB] = await Promise.all([begin(runFolder), begin(capture)]);
  await Promise.all([rr(runFolder, path.join(root, 'concurrent a'), reviewA), rr(capture, path.join(root, 'concurrent b'), reviewB)]);
  assert.deepEqual([await reviewedStationRoot(findingPaths.storageDirectory, runFolder), await reviewedStationRoot(findingPaths.storageDirectory, capture)],
    [path.join(root, 'concurrent a'), path.join(root, 'concurrent b')], 'reviews of different runs at the same time keep both records');
  const started = await begin(runFolder);
  assert.notEqual(started, reviewA, 'every review gets a new identity');
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder), undefined, 'a started review has no root yet');
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, capture), path.join(root, 'concurrent b'));
  // Copilot rounds 4-5: review A finishing after review B started must not replace B's record, whatever the clock says.
  const later = await begin(runFolder);
  await rr(runFolder, path.join(root, 'review a'), started);
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder), undefined, 'an older review cannot record once a newer one started');
  await rr(runFolder, path.join(root, 'review b'), later);
  await rr(runFolder, path.join(root, 'review a'), started);
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, runFolder), path.join(root, 'review b'), 'the newest review keeps its root');
  const records = path.join(findingPaths.storageDirectory, 'drs-reviewed-station-roots');
  const recordNames = await readdir(records);
  let recordName;
  for (const name of recordNames) if (JSON.parse(await readFile(path.join(records, name), 'utf8')).stationRoot === path.join(root, 'concurrent b')) recordName = name;
  const recordKey = JSON.parse(await readFile(path.join(records, recordName), 'utf8')).runFolder;
  for (const body of [{ runFolder: recordKey, review: 'r', stationRoot: '' }, { runFolder: recordKey, review: 'r', stationRoot: 1 },
    { runFolder: recordKey, stationRoot: root }, { runFolder: recordKey, review: '', stationRoot: root }, { runFolder: recordKey, review: 2, stationRoot: root },
    { runFolder: recordKey, review: 'r', stationRoot: root, extra: 1 }, [recordKey, root]]) {
    await writeFile(path.join(records, recordName), JSON.stringify(body));
    assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, capture), undefined, `a malformed record means not reviewed: ${JSON.stringify(body)}`);
  }
  const sameRun = await begin(capture);
  await Promise.all([1, 2, 3, 4].map((n) => rr(capture, path.join(root, `same run ${n}`), sameRun)));
  assert.match(await reviewedStationRoot(findingPaths.storageDirectory, capture) ?? '', /same run [1-4]$/, 'overlapping writes for one run leave one whole record');
  assert.deepEqual((await readdir(records)).filter((name) => name.endsWith('.tmp')), [], 'no temporary record file is left behind');
  for (const name of await readdir(records)) await writeFile(path.join(records, name), 'not json');
  assert.equal(await reviewedStationRoot(findingPaths.storageDirectory, capture), undefined, 'an unreadable record means not reviewed');
  await assert.rejects(() => draftDrsFindings(findingPaths, { ...findingRequest, expectUtcOffset: '5:00' }, noProcess), /UTC offset/);
  let findingArgs;
  const drafted = await draftDrsFindings(findingPaths, { ...findingRequest, expectUtcOffset: '-05:00' }, async (command, argv) => {
    findingArgs = { command, argv };
    return { stdout: '{"code":0,"drafts":[]}\r\n', stderr: '' };
  });
  assert.deepEqual(drafted, { status: 'drafted', drafts: [], drsVersion: 'v0.3.0' });
  assert.equal(findingArgs.command, 'powershell.exe');
  assert.match(findingArgs.argv[6], /[\\/]tools[\\/]draft-findings\.ps1$/);
  assert.deepEqual(findingArgs.argv.slice(7), ['-RunFolder', runFolder, '-StationRoot', findingRequest.stationRoot, '-ExpectUtcOffset:-05:00'],
    'the run folder, the validated station root and the whole offset are passed');
  await assert.rejects(() => draftDrsFindings(findingPaths, findingRequest, async () => ({ stdout: '{"code":0,"drafts":[]}', stderr: 'x' })), /beside its result/);
  await assert.rejects(() => draftDrsFindings(findingPaths, findingRequest, async () => ({ stdout: '{"code":0,"drafts":[{}]}', stderr: '' })),
    /outside drs-findings-draft@1/);
  const draftFailure = await draftDrsFindings(findingPaths, findingRequest, async () => {
    throw Object.assign(new Error('Command failed'), { code: 4, stderr: `The run ${runFolder} was not converted. Open it in DIAdem first.\r\n` });
  }).then(() => 'resolved', (error) => error.message);
  assert.equal(draftFailure, 'The run <run folder> was not converted. Open it in DIAdem first.', 'a refusal gives the station\'s cause without paths');
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('T-118/T-119/T-120/T-129/T-134 DRS runtime: PASS');
