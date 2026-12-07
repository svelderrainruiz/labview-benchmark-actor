import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';

const require = createRequire(import.meta.url);
const fsPromises = require('node:fs/promises');
const { DETT_EXPORT_HINT, detectDrs, drsFailureMessage, resolveDrsSnapshot, runDrs, validateDrsStationRoot } = require('../out/drsRuntime.js');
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
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('T-118/T-119/T-120 DRS runtime: PASS');
