// T-129 against the real station: checkDrsTraces runs tools/check-traces.ps1 from the SHIPPED DRS pin (drs/) on
// synthetic finished LBA runs. The only substitution is the PowerShell executable: powershell.exe on Windows, pwsh
// elsewhere (LBA_DRS_TRACE_CHECK_SHELL overrides it locally). No fake station, no real capture data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { installPinnedDrs } = require('../out/drsPin.js');
const { checkDrsTraces } = require('../out/drsRuntime.js');
const { execFileRunner } = require('../out/captureClip.js');

const shell = process.env.LBA_DRS_TRACE_CHECK_SHELL || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');

function missingPrerequisite() {
  const ps = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  if (ps.error || ps.status !== 0) return `${shell} is not on PATH`;
  const node = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  if (node.error || node.status !== 0) return 'Node.js is not on PATH';
  if (!(Number(String(node.stdout).trim().split('.')[0]) >= 24)) return `Node.js ${String(node.stdout).trim()} on PATH is older than 24`;
  return null;
}

const missing = missingPrerequisite();
if (missing) {
  if (process.env.CI) {
    console.error(`drs-trace-check-real: FAIL -- ${missing}; CI must run the real station trace check.`);
    process.exit(1);
  }
  console.log(`drs-trace-check-real: SKIP -- ${missing}.`);
  process.exit(0);
}

// The only substitution: the executable. Every argument goes through unchanged.
const runner = (command, argv) => execFileRunner(command === 'powershell.exe' ? shell : command, argv);

async function treeDigest(root) {
  const hash = createHash('sha256');
  const walk = async (dir) => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const info = await stat(full);
      hash.update(`${path.relative(root, full)}\0${entry.isDirectory() ? 'd' : 'f'}\0${info.size}\0${info.mtimeMs}\0`);
      if (entry.isDirectory()) await walk(full);
      else hash.update(await readFile(full));
    }
  };
  await walk(root);
  return hash.digest('hex');
}

const startMs = 1_700_000_000_000;
const captureJson = JSON.stringify({
  schema: 'labview-benchmark-actor/launch-capture@1', startMs, frameCount: 4, durationMs: 250, diskNames: ['0 C:'],
  frames: [0, 1, 2, 3].map((i) => ({ index: i, tMs: Math.round((i * 1000) / 12), ms: startMs + Math.round((i * 1000) / 12) })),
  meta: { frameClock: 'recorder' },
});

async function makeRun(captures, name, traces = {}) {
  const runFolder = path.join(captures, name);
  await mkdir(path.join(runFolder, 'NITraces'), { recursive: true });
  await writeFile(path.join(runFolder, 'capture.json'), captureJson);
  for (const [file, text] of Object.entries(traces)) await writeFile(path.join(runFolder, 'NITraces', file), text);
  return runFolder;
}

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lba-drs-trace-real-')));
let cases = 0;
try {
  const packageDirectory = fileURLToPath(new URL('../drs/', import.meta.url));
  const storageDirectory = path.join(root, 'storage');
  const { pin, installationRoot } = await installPinnedDrs(packageDirectory, path.join(storageDirectory, 'drs-packages'));
  await stat(path.join(installationRoot, 'tools', 'check-traces.ps1'));
  const paths = { packageDirectory, storageDirectory };
  const captures = path.join(root, 'captures');

  const checked = async (runFolder, request = {}) => {
    const before = await treeDigest(runFolder);
    const result = await checkDrsTraces(paths, { runFolder, ...request }, runner);
    assert.equal(await treeDigest(runFolder), before, 'the check leaves the run folder unchanged');
    assert.equal(result.status, 'checked');
    assert.equal(result.check.schema, 'drs-trace-check@1');
    cases += 1;
    return result.check;
  };

  // (a) No trace saved: warn, and the only finding is no-traces.
  const empty = await makeRun(captures, 'run-11111111-1111-4111-8111-111111111111');
  const none = await checked(empty);
  assert.equal(none.verdict, 'warn');
  assert.deepEqual(none.findings.map((finding) => finding.id), ['no-traces']);

  // (b) Two DETT .det files: fail, with the station's two-traces finding.
  const twoDet = await makeRun(captures, 'run-22222222-2222-4222-8222-222222222222', {
    'first.det': 'synthetic, not a DETT trace', 'second.det': 'synthetic, not a DETT trace',
  });
  const two = await checked(twoDet);
  assert.equal(two.verdict, 'fail');
  assert.deepEqual(two.findings.map(({ id, level, reason }) => ({ id, level, reason })), [{ id: 'nitraces', level: 'fail', reason: 'two-traces' }]);

  // (c) The -ExpectUtcOffset:-05:00 form LBA passes is accepted by the real script.
  const offset = await checked(empty, { expectUtcOffset: '-05:00' });
  assert.equal(offset.verdict, 'warn');
  assert.deepEqual(offset.utcOffset, { minutes: -300, source: 'expected' });

  // (d) A folder not named run-<uuid> is refused with a cause that names no path.
  const notRun = await makeRun(captures, 'not-a-run');
  const before = await treeDigest(notRun);
  let cause;
  await assert.rejects(() => checkDrsTraces(paths, { runFolder: notRun }, runner), (error) => { cause = error.message; return true; });
  assert.match(cause, /^The traces were not checked: the folder is not an LBA run folder \(run-<uuid>\)/);
  for (const hidden of [root, notRun, 'not-a-run', installationRoot]) assert(!cause.includes(hidden), `the cause names no path: ${cause}`);
  assert.equal(await treeDigest(notRun), before, 'the refused check leaves the folder unchanged');
  cases += 1;

  console.log(`drs-trace-check-real: PASS -- ${cases} cases against the pinned DRS ${pin.version} tools/check-traces.ps1 through ${shell}`);
} finally {
  await rm(root, { recursive: true, force: true });
}
