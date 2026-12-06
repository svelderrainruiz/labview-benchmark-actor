#!/usr/bin/env node
// windows-sandbox-driver.selftest.mjs -- proves the offline Windows Sandbox reviewer station (ADR-0096) without a
// Sandbox. Static cases check the templates and the tooling-compare list. The pwsh cases run every driver with -WhatIf
// and the module against a fake wsb client (LBA_WSB names a PowerShell recorder; a wsb.cmd shim would re-parse the
// .wsb XML through cmd.exe). They need pwsh on Windows and are reported as skipped elsewhere.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix as pathPosix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedAssetNames } from '../../scripts/lbabus-pin.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const isWindows = process.platform === 'win32';
const havePwsh = isWindows && spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
const attestationPath = join(root, 'experiments', 'acg-quorum', 'cross-plane-attestation-receipt.json');
const commit = JSON.parse(readFileSync(attestationPath, 'utf8')).provenance.commit;
const compareList = JSON.parse(readFileSync(join(here, 'tooling-compare.json'), 'utf8'));
const COMPARED = compareList.compared;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const DRIVERS = ['probe-loopback', 'win-plane-validate', 'release-stage-win', 'generate-keys', 'sign-release', 'render-verdict', 'render-quorum', 'exercise', 'measure-stage6'];

const work = mkdtempSync(join(tmpdir(), 'lba-wsb-'));
const components = JSON.parse(readFileSync(join(root, 'release-components.json'), 'utf8'));
const version = components.extension;
const lbabusAsset = expectedAssetNames(components.lbabus)['win-x64'];
components.lbabusRelease = { ...(components.lbabusRelease ?? {}), assets: { ...(components.lbabusRelease?.assets ?? {}), [lbabusAsset]: sha('fake lbabus') } };

// The fixture: a candidate checkout whose compared files equal this tree, a stand-in node folder, kit files and inputs.
const candidate = join(work, 'candidate repo'); // a space in the path, as a real checkout may have
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
copyFileSync(join(root, 'package.json'), (mkdirSync(candidate, { recursive: true }), join(candidate, 'package.json')));
put(join(candidate, '.nvmrc'), `${process.version}\n`);
put(join(candidate, 'release-components.json'), JSON.stringify(components));
for (const f of COMPARED) { mkdirSync(dirname(join(candidate, f)), { recursive: true }); copyFileSync(join(root, f), join(candidate, f)); }
for (const f of ['reviewer-workstation/await-agent-reply.mjs', 'reviewer-workstation/enroll-reviewer.mjs', 'reviewer-workstation/win-plane-validate.ps1', 'experiments/dett-timing/crosscheck.mjs',
  'experiments/mprr-capture-ring/frame-clock/Invoke-FrameClockProbe.ps1', 'node_modules/typescript/package.json']) put(join(candidate, f), '// fixture stand-in\n');
// The stand-in node folder holds this node (a hard link, else a copy), whose ProductVersion equals the .nvmrc above.
const node = join(work, 'node');
mkdirSync(node, { recursive: true });
if (isWindows) { try { linkSync(process.execPath, join(node, 'node.exe')); } catch { copyFileSync(process.execPath, join(node, 'node.exe')); } } else put(join(node, 'node.exe'), '');
const badNode = join(work, 'node-unversioned');
put(join(badNode, 'node.exe'), ''); // not a PE file: it carries no ProductVersion
const kit = join(work, 'kit');
put(join(kit, 'ffmpeg', 'bin', 'ffmpeg.exe'), 'fake ffmpeg');
put(join(kit, 'wovalab.tdms-viewer-0.6.0.vsix'), 'fake mdv');
const inputs = join(work, 'inputs');
const lbabus = join(inputs, lbabusAsset);
put(lbabus, 'fake lbabus');
const lbabusSource = join(inputs, `lbabus-${components.lbabus}-src.bundle`);
put(lbabusSource, 'fake lbabus source bundle');
put(join(inputs, 'VSCode-win32-x64-1.0.0.zip'), 'fake zip');
put(join(inputs, 'candidate.vsix'), 'fake vsix');
put(join(inputs, 'scratch-allowlist.json'), '{}');
put(join(work, 'run', 'capture.json'), '{}');
put(join(work, 'run', 'trace.det'), 'x');
const keys = join(work, 'keys');
put(join(keys, 'reviewer-visual.pem'), 'fake');
put(join(keys, 'reviewer-quorum.pem'), 'fake');
put(join(keys, 'signoff.json'), '{}');
mkdirSync(join(work, 'droot'), { recursive: true });
const fakeDir = join(work, 'fake-wsb');
const calls = join(fakeDir, 'calls.log');

// The recorder: start saves the configuration and returns an id, exec answers the readiness probe and runs no step but
// writes its log and exit file into the results folder the configuration maps at C:\results.
put(join(fakeDir, 'wsb.ps1'), String.raw`$d = $env:FAKE_WSB_DIR
$verb = [string]$args[0]
$rest = @($args | Select-Object -Skip 1)
Add-Content -LiteralPath (Join-Path $d 'calls.log') -Value ((Get-Date).ToString('o') + ' ' + $verb + ' ' + (($rest | Where-Object { $_ -notlike '<Configuration>*' }) -join ' '))
function Map([string]$p) {
  [xml]$x = Get-Content -Raw -LiteralPath (Join-Path $d 'config.xml')
  foreach ($m in $x.Configuration.MappedFolders.MappedFolder) { if ($p.StartsWith($m.SandboxFolder + '\')) { return $m.HostFolder + $p.Substring($m.SandboxFolder.Length) } }
  throw "unmapped $p"
}
switch ($verb) {
  'start' { Set-Content -LiteralPath (Join-Path $d 'config.xml') -Value $rest[1]; '{"Id":"fake-sbx"}'; exit 0 }
  'exec' {
    $c = $rest[[array]::IndexOf($rest, '-c') + 1]
    if ($c -match 'echo ready > (\S+)') { Set-Content -LiteralPath (Map $Matches[1]) -Value ready; exit 0 }
    if ($c -match 'step\.cmd (\S+)') {
      $base = $Matches[1]
      $results = Map 'C:\results\x'
      $results = $results.Substring(0, $results.Length - 2)
      if ($env:FAKE_WSB_PLANT) { Set-Content -LiteralPath (Join-Path $results 'planted.txt') -Value ('-----BEGIN ' + 'PRIVATE KEY-----') }
      if ($env:FAKE_WSB_HANG -and $base -match $env:FAKE_WSB_HANG) { Start-Sleep -Seconds 60; exit 0 }
      if ($env:FAKE_WSB_SLOW -and $base -match $env:FAKE_WSB_SLOW) { Start-Sleep -Seconds 3 }
      $code = 0
      if ($env:FAKE_WSB_FAIL -and $base -match $env:FAKE_WSB_FAIL) { $code = 7 }
      Set-Content -LiteralPath (Join-Path $results "steps\$base.log") -Value "fake step $base"
      Set-Content -LiteralPath (Join-Path $results "steps\$base.exit") -Value $code
    }
    exit 0
  }
  default { exit 0 }
}
`);

let outNo = 0;
const freshOut = () => join(work, `out-${++outNo}`);
const common = { CandidateRepo: candidate, NodeDir: node };
const stage = { Version: version, Commit: commit, Vsix: join(inputs, 'candidate.vsix'), Attestation: attestationPath, LbabusExe: lbabus, VsCodeZip: join(inputs, 'VSCode-win32-x64-1.0.0.zip') };
const ARGS = {
  'probe-loopback': () => ({ ...common, LbabusExe: lbabus }),
  'win-plane-validate': () => ({ ...common, Branch: 'release/2.0.0', ExpectCommit: commit, Bundle: join(work, 'run', 'trace.det'), GitDir: join(work, 'git'), NpmCache: join(work, 'npm-cache'),
    PwshDir: join(work, 'pwsh'), PythonDir: join(work, 'python'), LbabusSource: lbabusSource }),
  'release-stage-win': () => ({ ...common, ...stage }),
  'generate-keys': () => ({ ...common, Version: version, KeyDir: join(work, `keys-new-${outNo}`) }),
  'sign-release': () => ({ ...common, ...stage, KeyDir: keys, Allowlist: join(inputs, 'scratch-allowlist.json') }),
  'render-verdict': () => ({ Action: 'render', SandboxId: 'fake-sbx', Version: version }),
  'render-quorum': () => ({ ...common, Action: 'sign', Version: version, Attestation: attestationPath, KeyDir: keys }),
  exercise: () => ({ ...common, Suite: 'tc', Vsix: join(inputs, 'candidate.vsix'), LbabusExe: lbabus, VsCodeZip: join(inputs, 'VSCode-win32-x64-1.0.0.zip') }),
  'measure-stage6': () => ({ ...common, RunFolder: join(work, 'run') }),
};
put(join(work, 'git', 'cmd', 'git.exe'), '');
put(join(work, 'git', 'bin', 'bash.exe'), '');
put(join(work, 'pwsh', 'pwsh.exe'), '');
put(join(work, 'python', 'python.exe'), '');
mkdirSync(join(work, 'npm-cache', '_cacache'), { recursive: true });

function ps(script, params, { env = {}, flags = ['-WhatIf'] } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-File', join(here, `${script}.ps1`)];
  for (const [k, v] of Object.entries({ Out: freshOut(), ...params })) args.push(`-${k}`, String(v));
  args.push(...flags);
  const r = spawnSync('pwsh', args, { encoding: 'utf8', env: { ...process.env, LBA_WSB: join(fakeDir, 'wsb.ps1'), FAKE_WSB_DIR: fakeDir, ...env } });
  const line = (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('LBA_PLAN_JSON='));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, plan: line ? JSON.parse(line.slice('LBA_PLAN_JSON='.length)) : null };
}
const step = (plan, op, target) => plan.findIndex((s) => s.op === op && (target === undefined || (target instanceof RegExp ? target.test(s.target) : s.target === target)));
const keyMap = (plan) => (plan.find((s) => s.op === 'wsb-config').detail.match(/C:\\keys=[^;]*\((ro|rw)\)/) ?? [])[1] ?? 'none';

// A module-level live run against the fake: one station, two steps (the second one per -env), then the finally block.
function live(name, env = {}, body = '') {
  const out = join(work, `live-${name}`);
  const extra = typeof body === 'function' ? body(out) : body;
  rmSync(calls, { force: true });
  rmSync(join(fakeDir, 'config.xml'), { force: true });
  const script = `Import-Module '${join(here, 'LbaSandbox.psm1')}' -Force
Start-LbaPlan
Invoke-LbaMain {
  Invoke-LbaStation -Title 'selftest' -Out '${out}' -Maps @([pscustomobject]@{ Host = '${candidate}'; Sandbox = 'C:\\src' }) -LockMinutes 2 -Body {
    [void](Invoke-LbaSandbox -Name 'first' -Script 'Write-Output one')
    [void](Invoke-LbaSandbox -Name 'second step' -TimeoutSec 4 -Script 'Write-Output two')
    ${extra}
  }
}`;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, LBA_WSB: join(fakeDir, 'wsb.ps1'), FAKE_WSB_DIR: fakeDir, ...env } });
  const log = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split(/\r?\n/) : [];
  const config = existsSync(join(fakeDir, 'config.xml')) ? readFileSync(join(fakeDir, 'config.xml'), 'utf8') : '';
  return { ...r, out, log, verbs: log.map((l) => l.split(' ')[1]), config };
}

const cases = [];
const test = (id, name, fn, { needsPwsh = false } = {}) => cases.push({ id, name, fn, needsPwsh });

test('S1', 'no template, driver or helper can enable networking; the configuration writer hard-codes Disable', () => {
  const files = [...readdirSync(here).map((f) => join(here, f)), ...readdirSync(join(here, 'in-sandbox')).map((f) => join(here, 'in-sandbox', f))].filter((f) => /\.(ps1|psm1|cmd|wsb|mjs|json)$/.test(f));
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /Networking>\s*(Enable|Default)/i, f);
  const mod = readFileSync(join(here, 'LbaSandbox.psm1'), 'utf8');
  assert.equal(mod.split(/\r?\n/).filter((l) => !/^\s*#/.test(l) && l.includes('<Networking>')).length, 1, 'one configuration writer');
  assert.match(mod, /'  <Networking>Disable<\/Networking>'/);
  for (const d of DRIVERS) assert.match(readFileSync(join(here, `${d}.ps1`), 'utf8'), /Assert-LbaNoNetwork \(\[bool\]\$Network\)/, `${d} refuses -Network`);
});

// The static import graph (relative import/from specifiers and readJson('<file>') literals) of the evidence builders.
function importClosure(base, roots) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.m?js$/.test(f)) continue;
    const src = readFileSync(join(base, f), 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) queue.push(pathPosix.normalize(pathPosix.join(pathPosix.dirname(f), m[1])));
    for (const m of src.matchAll(/readJson\(\s*'([^']+)'\s*\)/g)) queue.push(m[1]);
  }
  return [...seen].sort();
}

test('S2', 'the compared tooling set covers the import closure and every in-sandbox helper; each exclusion has a reason', () => {
  const excluded = Object.keys(compareList.excluded);
  for (const f of excluded) assert.ok(String(compareList.excluded[f]).length > 20, `${f} needs a reason`);
  assert.deepEqual(COMPARED.filter((f) => excluded.includes(f)), [], 'a file is either compared or excluded');
  const missing = importClosure(root, compareList.roots).filter((f) => !COMPARED.includes(f) && !excluded.includes(f));
  assert.deepEqual(missing, [], `in the closure but neither compared nor excluded: ${missing.join(', ')}`);
  for (const f of readdirSync(join(here, 'in-sandbox'))) assert.ok(COMPARED.includes(`reviewer-workstation/windows-sandbox/in-sandbox/${f}`), `in-sandbox/${f} is not compared`);
  for (const f of COMPARED) assert.ok(existsSync(join(root, f)), `${f} is listed but does not exist`);
});

test('S3', 'every driver -WhatIf prints the ordered plan with networking disabled and makes no wsb call; -Network exits 2', () => {
  rmSync(calls, { force: true });
  for (const d of DRIVERS) {
    const r = ps(d, ARGS[d]());
    assert.equal(r.status, 0, `${d}: ${r.stderr}${r.stdout}`);
    assert.ok(r.plan?.length > 0, `${d} printed no plan`);
    assert.deepEqual(r.plan.map((s) => s.step), r.plan.map((_, i) => i + 1), `${d} plan is not ordered`);
    const cfg = r.plan.find((s) => s.op === 'wsb-config');
    if (cfg) assert.match(cfg.detail, /^Networking Disable; /, d);
    const net = ps(d, ARGS[d](), { flags: ['-WhatIf', '-Network'] });
    assert.equal(net.status, 2, `${d} -Network: ${net.stderr}`);
    assert.match(net.stderr + net.stdout, /-Network is refused/);
  }
  assert.ok(!existsSync(calls), `-WhatIf called wsb: ${existsSync(calls) ? readFileSync(calls, 'utf8') : ''}`);
}, { needsPwsh: true });

test('S4', 'the key map is read-write only in generate-keys, read-only for signing, and absent everywhere else', () => {
  const want = { 'generate-keys': 'rw', 'sign-release': 'ro', 'render-quorum': 'ro' };
  for (const d of DRIVERS.filter((x) => x !== 'render-verdict')) {
    const r = ps(d, ARGS[d]());
    assert.equal(r.status, 0, `${d}: ${r.stderr}`);
    if (step(r.plan, 'wsb-config') < 0) continue;
    assert.equal(keyMap(r.plan), want[d] ?? 'none', d);
  }
  const verify = ps('render-quorum', { ...ARGS['render-quorum'](), Action: 'verify', KeyDir: '', Signoff: join(inputs, 'scratch-allowlist.json') });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(keyMap(verify.plan), 'none');
  // The key folder may not overlap any other mapped folder.
  const nested = ps('sign-release', { ...ARGS['sign-release'](), KeyDir: join(candidate, 'keys') });
  assert.equal(nested.status, 2, nested.stdout);
}, { needsPwsh: true });

test('S5', 'no key path appears in any copy list: key files and files in the key folder are refused as inputs', () => {
  for (const d of DRIVERS) {
    const r = ps(d, ARGS[d]());
    for (const s of r.plan.filter((x) => x.op === 'copy-in')) {
      assert.doesNotMatch(s.target, /\.(pem|key|p8|pfx|p12)$/i, `${d} copies ${s.target}`);
      assert.ok(!s.target.toLowerCase().startsWith(keys.toLowerCase()), `${d} copies ${s.target} from the key folder`);
    }
  }
  const inKeyDir = ps('sign-release', { ...ARGS['sign-release'](), Allowlist: join(keys, 'signoff.json') });
  assert.equal(inKeyDir.status, 2);
  assert.match(inKeyDir.stderr + inKeyDir.stdout, /from the key folder/);
  const pem = ps('render-quorum', { ...ARGS['render-quorum'](), Action: 'verify', KeyDir: '', Signoff: join(keys, 'reviewer-quorum.pem') });
  assert.equal(pem.status, 2);
  assert.match(pem.stderr + pem.stdout, /key files reach it only through the C:\\keys map/);
}, { needsPwsh: true });

test('S6', 'release-stage-win runs the shared steps in the hyperv order: verify, stage, install, listen, send, record; then stop', () => {
  const r = ps('release-stage-win', ARGS['release-stage-win']());
  assert.equal(r.status, 0, r.stderr);
  const p = r.plan;
  const order = [step(p, 'compare-tooling'), step(p, 'host-check', /lbabus/), step(p, 'host-hash'), step(p, 'lock'), step(p, 'sbx-start'),
    step(p, 'sbx-run', 'plan'), step(p, 'sbx-run', 'stage the VSIX'), step(p, 'sbx-run', 'install the extension'), step(p, 'sbx-run', 'awaiter'),
    step(p, 'sbx-wait', 'awaiter'), step(p, 'sbx-run', 'send the DONE frame'), step(p, 'sbx-run', 'record-release-stage'),
    step(p, 'host-check', `staged-frame-WIN-${version}.json`), step(p, 'sbx-stop'), step(p, 'unlock'), step(p, 'key-scan')];
  assert.ok(order.every((i) => i >= 0), `missing step: ${p.map((s) => `${s.op}:${s.target}`).join(', ')}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), p.map((s) => `${s.op}:${s.target}`).join(', '));
  assert.match(p[step(p, 'sbx-run', 'send the DONE frame')].detail, /--hosts 127\.0\.0\.1, sender WIN/);
  const differs = join(work, 'candidate-byte');
  rmSync(differs, { recursive: true, force: true });
  cpSync(candidate, differs, { recursive: true });
  const f = COMPARED.find((x) => x.includes('in-sandbox/ui-verdict'));
  writeFileSync(join(differs, f), `${readFileSync(join(candidate, f), 'utf8')} `);
  const bad = ps('release-stage-win', { ...ARGS['release-stage-win'](), CandidateRepo: differs });
  assert.equal(bad.status, 2);
  assert.ok((bad.stderr + bad.stdout).includes(`${f} differs between the tooling tree and -CandidateRepo`), bad.stderr + bad.stdout);
}, { needsPwsh: true });

test('S7', 'a live station takes the shared mutex, starts with the disabled-network config, runs each step, stops and cleans up', () => {
  // Another run (as Invoke-SandboxTests.ps1 would) holds the mutex for 4 s; the station must wait for it.
  const holder = join(work, 'holder.txt');
  spawn('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `$m = New-Object System.Threading.Mutex($false, 'Local\\ecosystem-wsb-test'); [void]$m.WaitOne(); Set-Content -LiteralPath '${holder}' held; Start-Sleep -Seconds 4; Set-Content -LiteralPath '${holder}' ((Get-Date).ToUniversalTime().ToString('o')); $m.ReleaseMutex()`], { stdio: 'ignore' });
  const until = Date.now() + 30000;
  while (!existsSync(holder) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  assert.ok(existsSync(holder), 'the holder took the mutex');
  const r = live('ok');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const released = Date.parse(readFileSync(holder, 'utf8').trim());
  assert.ok(Number.isFinite(released), 'the holder released the mutex');
  assert.ok(Date.parse(r.log[0].split(' ')[0]) >= released, `wsb start ran while another run held the mutex: ${r.log[0]}`);
  assert.deepEqual(r.verbs.filter((v, i) => i === 0 || v !== r.verbs[i - 1]), ['start', 'exec', 'stop'], r.log.join('\n'));
  assert.equal(r.log.filter((l) => /step\.cmd/.test(l)).length, 2);
  assert.match(r.config, /<Networking>Disable<\/Networking>/);
  const folders = [...r.config.matchAll(/<SandboxFolder>([^<]+)<\/SandboxFolder><ReadOnly>(true|false)<\/ReadOnly>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(folders.filter(([, ro]) => ro === 'false').map(([f]) => f), ['C:\\results']);
  assert.ok(folders.some(([f]) => f === 'C:\\src'));
  assert.ok(existsSync(join(r.out, 'sandbox.wsb')) && existsSync(join(r.out, 'station.json')));
  const control = JSON.parse(readFileSync(join(r.out, 'station.json'), 'utf8')).control;
  assert.ok(!existsSync(control), 'the control folder is removed');
}, { needsPwsh: true });

test('S8', 'a planted private key in the results makes the scan exit 5, after the Sandbox is stopped', () => {
  const r = live('plant', { FAKE_WSB_PLANT: '1' });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /LBA_GATE: private-key material in the results: .*planted\.txt/);
  assert.equal(r.verbs.at(-1), 'stop');
}, { needsPwsh: true });

test('S9', 'a failing step exits 4 and a step past its bound exits 3, each naming the step; the Sandbox is still stopped', () => {
  const failed = live('fail', { FAKE_WSB_FAIL: 'second-step' });
  assert.equal(failed.status, 4, failed.stdout + failed.stderr);
  assert.match(failed.stderr + failed.stdout, /Sandbox step 'second step' exited 7/);
  assert.equal(failed.verbs.at(-1), 'stop');
  const slow = live('hang', { FAKE_WSB_HANG: 'second-step' });
  assert.equal(slow.status, 3, slow.stdout + slow.stderr);
  assert.match(slow.stderr + slow.stdout, /Sandbox step 'second step' did not finish within 4 s/);
  assert.equal(slow.verbs.at(-1), 'stop');
  const again = live('fail');
  assert.equal(again.status, 2, 'an existing -Out is refused');
  assert.deepEqual(again.log, [], 'and nothing reached wsb');
}, { needsPwsh: true });

// A signed verdict in the results folder, as a route step leaves it, and the candidate values the host checks it against.
const verdictVars = (decision) => `@{ version = '${version}'; component = 'extension'; commit = '${commit}'; vsixSha = '${'a'.repeat(64)}'; verdict = '${decision}'; allowlist = 'C:\\in\\allow.json' }`;
const plantVerdict = (decision) => (out) => `[IO.File]::WriteAllText((Join-Path '${out}' 'visual-verdict-${version}.json'), (ConvertTo-Json -Depth 5 -InputObject @{ verdict = @{ verdict = '${decision}'; station = 'WINDOWS_VM'
      target = @{ component = 'extension'; version = '${version}'; commit = '${commit}'; vsixSha256 = '${'a'.repeat(64)}' } } }))`;

test('S10', 'a signed decision other than -Verdict is refused (exit 5, no verification); a signed fail stops with exit 5; a pass is verified', () => {
  const swapped = live('decision-swap', {}, (out) => `${plantVerdict('pass')(out)}
    [void](Test-LbaSandboxVerdict -Vars ${verdictVars('fail')})`);
  assert.equal(swapped.status, 5, swapped.stdout + swapped.stderr);
  assert.match(swapped.stderr, /LBA_FAIL=LBA_GATE: the signed verdict's decision is 'pass', not the requested 'fail'/);
  assert.ok(!swapped.log.some((l) => /verify-the-verdict/.test(l)), 'the mismatched verdict was not verified');
  const failed = live('decision-fail', {}, (out) => `${plantVerdict('fail')(out)}
    [void](Test-LbaSandboxVerdict -Vars ${verdictVars('fail')})
    Write-Output 'QUORUM_REACHED'`);
  assert.equal(failed.status, 5, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /LBA_FAIL=LBA_GATE: VERDICT_FAIL: the reviewer signed 'fail'/);
  assert.doesNotMatch(failed.stdout, /QUORUM_REACHED/);
  const pass = live('decision-pass', {}, (out) => `${plantVerdict('pass')(out)}
    if (Test-LbaSandboxVerdict -Vars ${verdictVars('pass')}) { Write-Output 'VERIFIED' }`);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /VERIFIED/);
  assert.equal(pass.log.filter((l) => /step\.cmd \S*-verify-the-verdict/.test(l)).length, 1, pass.log.join('\n'));
  // The sign-release plan stops after the verdict for -Verdict fail: no quorum step.
  const plan = ps('sign-release', { ...ARGS['sign-release'](), Verdict: 'fail' }).plan;
  assert.ok(step(plan, 'stop') > 0 && step(plan, 'sbx-run', 'sign the quorum') < 0, plan.map((x) => `${x.op}:${x.target}`).join(', '));
}, { needsPwsh: true });

test('S11', 'the UI route deletes a record of another decision and fails; the requested decision is kept', () => {
  const dir = join(work, 'ui-confirm');
  const run = (signed, label) => {
    rmSync(dir, { recursive: true, force: true });
    put(join(dir, 'handoff.json'), JSON.stringify({ verdict: { verdict: signed } }));
    put(join(dir, 'out.json'), 'stale copy');
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; $ShotDir = '${dir}'; . '${join(here, 'in-sandbox', 'ui-lib.ps1')}'; Confirm-UiVerdict -VerdictFile '${join(dir, 'handoff.json')}' -Out '${join(dir, 'out.json')}' -Label '${label}'`], { encoding: 'utf8' });
    return { ...r, left: ['handoff.json', 'out.json'].filter((f) => existsSync(join(dir, f))) };
  };
  for (const [signed, label] of [['pass', 'Fail'], ['pass', 'Request changes'], ['fail', 'Pass']]) {
    const r = run(signed, label);
    assert.notEqual(r.status, 0, `${signed} signed for ${label}`);
    assert.match(r.stderr + r.stdout, /UI_VERDICT_MISMATCH: the extension signed/);
    assert.deepEqual(r.left, [], `no verdict file is left for ${signed} signed as ${label}`);
  }
  const ok = run('changes', 'Request changes');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.left, ['handoff.json', 'out.json']);
  assert.match(readFileSync(join(here, 'in-sandbox', 'ui-verdict.ps1'), 'utf8'), /\nConfirm-UiVerdict -VerdictFile \$verdictFile -Out \$Out -Label \$Verdict\r?\nCopy-Item -LiteralPath \$verdictFile -Destination \$Out/);
}, { needsPwsh: true });

test('S12', 'a stale .exit from an earlier step of the same name is removed before the launch and never read as the result', () => {
  const r = live('stale', { FAKE_WSB_FAIL: 'third', FAKE_WSB_SLOW: 'third' }, (out) => `$tag = & (Get-Module LbaSandbox) { $script:RunTag }
    Set-Content -LiteralPath (Join-Path '${out}' "steps\\03-$tag-third.exit") -Value 0
    Set-Content -LiteralPath (Join-Path '${out}' "steps\\03-$tag-third.log") -Value 'stale log'
    [void](Invoke-LbaSandbox -Name 'third' -TimeoutSec 20 -Script 'Write-Output three')`);
  assert.equal(r.status, 4, `the stale exit 0 was read as the result: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /Sandbox step 'third' exited 7: fake step 03-\w+-third/);
  const cmd = readFileSync(join(here, 'in-sandbox', 'step.cmd'), 'utf8');
  assert.ok(cmd.indexOf('del /f /q "C:\\results\\steps\\%S%.exit"') > 0 && cmd.indexOf('del /f /q') < cmd.indexOf('powershell.exe'), 'step.cmd deletes its .exit before running');
  // Two invocations never share a step name, so an attached run cannot meet an earlier run's files.
  const a = live('tag-a').log.filter((l) => /step\.cmd/.test(l)).map((l) => l.match(/step\.cmd (\S+)/)[1]);
  const b = live('tag-b').log.filter((l) => /step\.cmd/.test(l)).map((l) => l.match(/step\.cmd (\S+)/)[1]);
  assert.equal(a.length, 2);
  assert.deepEqual(a.filter((x) => b.includes(x)), [], `${a} vs ${b}`);
}, { needsPwsh: true });

test('S13', 'a node.exe without the .nvmrc ProductVersion (empty, non-PE) is refused with exit 2', () => {
  for (const d of ['probe-loopback', 'sign-release']) {
    const r = ps(d, { ...ARGS[d](), NodeDir: badNode });
    assert.equal(r.status, 2, `${d}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /node\.exe is node '' \(its ProductVersion\), not the candidate's \.nvmrc/);
  }
  const plan = ps('probe-loopback', ARGS['probe-loopback']()).plan;
  assert.match(plan[step(plan, 'sbx-run', 'bootstrap')].detail, new RegExp(`node --version must be v${process.version.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
}, { needsPwsh: true });

// The candidate's painted-clock harness (exercise.ps1 -Suite painted-clock) runs under Windows PowerShell. Its PATH
// leads to a wsb.cmd that only records that it was called and answers no sandbox id, so the harness stops there.
// With a culture, the harness runs in a session whose thread culture is set to it.
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const probeScript = join(root, 'experiments', 'mprr-capture-ring', 'frame-clock', 'Invoke-FrameClockProbe.ps1');
function frameClockProbe(params, culture) {
  const bin = join(work, 'fc-bin');
  put(join(bin, 'wsb.cmd'), '@echo called> "%~dp0called.txt"\r\n@echo not-json\r\n@exit /b 1\r\n');
  rmSync(join(bin, 'called.txt'), { force: true });
  const repo = join(work, 'fc-repo');
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  const named = { FfmpegDir: join(kit, 'ffmpeg', 'bin'), Repo: repo, NodeDir: node, TimeoutMinutes: 1, ...params };
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (culture) {
    const quoted = Object.entries(named).map(([k, v]) => `-${k} '${String(v)}'`).join(' ');
    args.push('-Command', `[Threading.Thread]::CurrentThread.CurrentCulture = '${culture}'; Write-Output ('CULTURE_SAMPLE=' + (12.5).ToString()); & '${probeScript}' ${quoted}`);
  } else {
    args.push('-File', probeScript);
    for (const [k, v] of Object.entries(named)) args.push(`-${k}`, String(v));
  }
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8', env: { ...process.env, [pathKey]: `${bin};${process.env[pathKey]}` } });
  return { ...r, text: `${r.stdout}${r.stderr}`.replace(/\s+/g, ''), wsbCalled: existsSync(join(bin, 'called.txt')) };
}

test('S14', 'the painted-clock harness refuses an existing -Results folder before anything runs and leaves its files untouched', () => {
  const results = join(work, 'fc-existing');
  put(join(results, 'keep.txt'), 'keep');
  put(join(results, 'sub', 'nested.txt'), 'nested');
  const r = frameClockProbe({ Results: results });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.text, /LBA_USAGE:-Results.*alreadyexists;everyrunwritesanewresultsfolder/, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(results).sort(), ['keep.txt', 'sub']);
  assert.equal(readFileSync(join(results, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(results, 'sub', 'nested.txt'), 'utf8'), 'nested');
  assert.ok(!r.wsbCalled, 'the harness called wsb');
}, { needsPwsh: true });

// The key folder's ACL, read back as JSON: protected flag, owner SID and every access rule.
const aclJson = String.raw`$a = Get-Acl -LiteralPath $d; $t = [Security.Principal.SecurityIdentifier]
[pscustomobject]@{ protected = $a.AreAccessRulesProtected; owner = $a.GetOwner($t).Value; rules = @($a.GetAccessRules($true, $true, $t) | ForEach-Object { '{0} {1} {2} {3} {4} {5}' -f $_.AccessControlType, $_.IdentityReference.Value, $_.FileSystemRights, $_.InheritanceFlags, $_.PropagationFlags, $_.IsInherited }) } | ConvertTo-Json -Compress`;
function aclScript(body) {
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'\nImport-Module '${join(here, 'LbaSandbox.psm1')}' -Force\n${body}`], { encoding: 'utf8' });
  const lines = (r.stdout || '').trim().split(/\r?\n/).filter((l) => l.startsWith('{'));
  return { ...r, json: lines.map((l) => JSON.parse(l)) };
}
const fullRule = (sid) => `Allow ${sid} FullControl ContainerInherit, ObjectInherit None False`;

test('S15', 'an existing empty -KeyDir with an explicit Users rule ends protected, owned by the user, with exactly the user and SYSTEM rules', () => {
  const dir = join(work, 'acl-existing');
  mkdirSync(dir, { recursive: true });
  const r = aclScript(`$d = '${dir}'
& icacls.exe $d /grant '*S-1-5-32-545:(OI)(CI)(RX)' | Out-Null
${aclJson}
Protect-LbaKeyDir -Path $d -UserSid 'S-1-5-32-544'
${aclJson}`);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const [before, after] = r.json;
  assert.ok(before.rules.some((x) => x.includes('S-1-5-32-545')), 'the fixture has the Users rule');
  assert.equal(after.protected, true);
  assert.equal(after.owner, 'S-1-5-32-544');
  assert.deepEqual(after.rules.sort(), [fullRule('S-1-5-18'), fullRule('S-1-5-32-544')].sort());
  // generate-keys itself, on an existing empty -KeyDir with the same Users rule, leaves only the user's and SYSTEM's rules.
  const keyDir = join(work, 'acl-generate');
  mkdirSync(keyDir, { recursive: true });
  assert.equal(spawnSync('icacls.exe', [keyDir, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { encoding: 'utf8' }).status, 0);
  const g = ps('generate-keys', { ...ARGS['generate-keys'](), KeyDir: keyDir }, { flags: [] });
  assert.notEqual(g.status, 6, g.stderr + g.stdout);
  const k = aclScript(`$d = '${keyDir}'\n${aclJson}\n[pscustomobject]@{ me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } | ConvertTo-Json -Compress`);
  const [acl, { me }] = k.json;
  assert.equal(acl.protected, true);
  assert.equal(acl.owner, me);
  assert.deepEqual(acl.rules.sort(), [...new Set([me, 'S-1-5-18'])].map(fullRule).sort());
}, { needsPwsh: true });

test('S16', 'the key-folder ACL check refuses an extra rule, a deny rule, inherited rules and another owner (LBA_HOST, exit 6)', () => {
  const dir = join(work, 'acl-check');
  mkdirSync(dir, { recursive: true });
  const r = aclScript(`$d = '${dir}'
function Check([string]$name, [string]$sid = 'S-1-5-32-544') {
  try { Assert-LbaKeyDirAcl -Path $d -UserSid $sid; [pscustomobject]@{ case = $name; error = '' } | ConvertTo-Json -Compress }
  catch { [pscustomobject]@{ case = $name; error = $_.Exception.Message } | ConvertTo-Json -Compress }
}
Protect-LbaKeyDir -Path $d -UserSid 'S-1-5-32-544'
Check 'owner-only'
Check 'other owner' 'S-1-5-32-545'
& icacls.exe $d /grant '*S-1-5-32-545:(OI)(CI)(RX)' | Out-Null
Check 'extra rule'
Protect-LbaKeyDir -Path $d -UserSid 'S-1-5-32-544'
& icacls.exe $d /deny '*S-1-5-32-545:(W)' | Out-Null
Check 'deny rule'
Protect-LbaKeyDir -Path $d -UserSid 'S-1-5-32-544'
& icacls.exe $d /inheritance:e | Out-Null
Check 'inherited'`);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const got = Object.fromEntries(r.json.map((x) => [x.case, x.error]));
  assert.equal(got['owner-only'], '');
  assert.match(got['other owner'], /^LBA_HOST: the ACL of the key folder .* is not owner-only: .*the owner is S-1-5-32-544, not S-1-5-32-545/);
  assert.match(got['extra rule'], /^LBA_HOST: .*unexpected rule: Allow S-1-5-32-545/);
  assert.match(got['deny rule'], /^LBA_HOST: .*unexpected rule: Deny S-1-5-32-545/);
  assert.match(got['inherited'], /^LBA_HOST: .*inheritance is not disabled/);
  const exitCode = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `Import-Module '${join(here, 'LbaSandbox.psm1')}' -Force\nStart-LbaPlan\nInvoke-LbaMain { Assert-LbaKeyDirAcl -Path '${dir}' -UserSid 'S-1-5-32-544' }`], { encoding: 'utf8' }).status;
  assert.equal(exitCode, 6);
}, { needsPwsh: true });

test('S17', 'a fractional fps survives under a de-DE culture: -Fps 12.5 reaches crosscheck as --fps 12.5, -MaxFps 12.5 reaches the harness and --max-fps; a comma decimal (12,5) is refused', () => {
  const deDE = (script, params) => {
    const named = Object.entries({ Out: freshOut(), ...params }).map(([k, v]) => `-${k} '${String(v)}'`).join(' ');
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `[cultureinfo]::CurrentCulture = 'de-DE'; Write-Output ('CULTURE_SAMPLE=' + (12.5).ToString()); & '${join(here, `${script}.ps1`)}' ${named} -WhatIf; exit $LASTEXITCODE`],
      { encoding: 'utf8', env: { ...process.env, LBA_WSB: join(fakeDir, 'wsb.ps1'), FAKE_WSB_DIR: fakeDir } });
    const line = (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('LBA_PLAN_JSON='));
    return { ...r, plan: line ? JSON.parse(line.slice('LBA_PLAN_JSON='.length)) : null };
  };
  const m = deDE('measure-stage6', { ...ARGS['measure-stage6'](), Fps: '12.5' });
  assert.equal(m.status, 0, m.stderr + m.stdout);
  assert.match(m.stdout, /CULTURE_SAMPLE=12,5/, 'the session formats numbers the de-DE way');
  assert.match(m.plan[step(m.plan, 'sbx-run', 'crosscheck')].detail, / --fps 12\.5 /);
  for (const bad of ['0', 'NaN', 'Infinity']) assert.equal(ps('measure-stage6', { ...ARGS['measure-stage6'](), Fps: bad }).status, 2, `-Fps ${bad}`);
  // A comma is never a decimal (or thousands) separator: 12,5 is refused instead of read as 125, as crosscheck refuses it.
  for (const bad of ['12,5', '1,000']) {
    const c = ps('measure-stage6', { ...ARGS['measure-stage6'](), Fps: bad });
    assert.equal(c.status, 2, `-Fps ${bad}: ${c.stdout}${c.stderr}`);
    assert.match((c.stdout + c.stderr).replace(/\s+/g, ' '), /-Fps needs a positive number with a dot as the decimal separator, such as 12, 12\.5 or 1\.3/);
  }
  const e = deDE('exercise', { ...common, Suite: 'painted-clock', Kit: kit, MaxFps: '12.5' });
  assert.equal(e.status, 0, e.stderr + e.stdout);
  assert.match(e.plan[step(e.plan, 'sbx-harness')].detail, / -MaxFps 12\.5 /);
  assert.equal(ps('exercise', { ...common, Suite: 'painted-clock', Kit: kit, MaxFps: '0.5' }).status, 2, '-MaxFps 0.5');
  const comma = ps('exercise', { ...common, Suite: 'painted-clock', Kit: kit, MaxFps: '12,5' });
  assert.equal(comma.status, 2, `-MaxFps 12,5: ${comma.stdout}${comma.stderr}`);
  assert.match((comma.stdout + comma.stderr).replace(/\s+/g, ' '), /-MaxFps must be a number of frames per second of at least 1 with a dot as the decimal separator/);
  // The harness itself writes --max-fps 12.5 into the sandbox's logon script, and refuses a rate below 1.
  const results = join(work, 'fc-fps');
  const p = frameClockProbe({ Results: results, MaxFps: '12.5' }, 'de-DE');
  assert.match(p.stdout, /CULTURE_SAMPLE=12,5/, p.stdout + p.stderr);
  assert.ok(p.wsbCalled, 'the harness reached wsb');
  assert.match(readFileSync(join(results, 'logon.ps1'), 'utf8'), / --max-fps 12\.5 /);
  const low = frameClockProbe({ Results: join(work, 'fc-fps-low'), MaxFps: '0.5' });
  assert.notEqual(low.status, 0);
  assert.match(low.text, /LBA_USAGE:-MaxFpsmustbeanumberofframespersecondofatleast1/, low.stdout + low.stderr);
  assert.ok(!low.wsbCalled && !existsSync(join(work, 'fc-fps-low')), 'a refused rate runs nothing');
  const commaRun = frameClockProbe({ Results: join(work, 'fc-fps-comma'), MaxFps: '12,5' });
  assert.notEqual(commaRun.status, 0);
  assert.match(commaRun.text, /LBA_USAGE:-MaxFpsmustbeanumberofframespersecondofatleast1withadotasthedecimalseparator/, commaRun.stdout + commaRun.stderr);
  assert.ok(!commaRun.wsbCalled, 'the harness called wsb for -MaxFps 12,5');
  assert.ok(!existsSync(join(work, 'fc-fps-comma')), 'the harness created a results folder for -MaxFps 12,5');
}, { needsPwsh: true });

test('S18', "win-plane-validate brings the gates' toolchain: Git's bash, PowerShell 7, Python and the pinned lbabus source bundle, each refused with exit 2 when missing; the bundle is verified in a bare repository and the lbabus source cloned at its pin before the validator", () => {
  const args = ARGS['win-plane-validate']();
  const r = ps('win-plane-validate', args);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const maps = r.plan.find((s) => s.op === 'wsb-config').detail;
  for (const m of [`C:\\git=${join(work, 'git')} (ro)`, `C:\\Program Files\\PowerShell\\7=${join(work, 'pwsh')} (ro)`, `C:\\python=${join(work, 'python')} (ro)`]) assert.ok(maps.includes(m), `${m} in ${maps}`);
  // The driver names the input by its full path, which may spell the temp folder differently from os.tmpdir() (an 8.3
  // name such as C:\Users\RUNNER~1, or another case as SYSTEM), so compare the resolved files, case-insensitively.
  const sameFile = (a, b) => existsSync(a) && realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();
  assert.ok(r.plan.some((s) => s.op === 'copy-in' && sameFile(s.target, lbabusSource)), 'the lbabus source bundle outside a kit is copied in');
  const [bundle, source, validate] = ['bundle', 'lbabus source', 'validate'].map((n) => step(r.plan, 'sbx-run', n));
  assert.ok(bundle >= 0 && bundle < source && source < validate, `bundle ${bundle}, lbabus source ${source}, validate ${validate}`);
  assert.match(r.plan[bundle].detail, /git bundle verify in an empty bare repository/);
  const pin = components.lbabusRelease;
  for (const x of [`C:\\in\\lbabus-${components.lbabus}-src.bundle`, ` at ${pin.tag} `, `HEAD must be ${pin.commit}`, `refs/tags/${pin.tag} ${pin.tagObject}`]) assert.ok(r.plan[source].detail.includes(x), `${x} in ${r.plan[source].detail}`);
  assert.match(r.plan[validate].detail, /LBABUS_CACHE=C:\\lbabus-cache and Git's bash, PowerShell 7 and Python on PATH/);
  put(join(work, 'git-without-bash', 'cmd', 'git.exe'), '');
  mkdirSync(join(work, 'empty-tool'), { recursive: true });
  const missing = [['GitDir', join(work, 'git-without-bash'), /has no bin\\bash\.exe \(the gates need the full Git for Windows with its bash, not MinGit\)/],
    ['PwshDir', join(work, 'empty-tool'), /has no pwsh\.exe \(the kit needs PowerShell 7\)/],
    ['PythonDir', join(work, 'empty-tool'), /has no python\.exe \(the kit needs Python\)/],
    ['LbabusSource', join(inputs, 'missing-src.bundle'), /does not exist \(the kit needs the pinned lbabus source as a git bundle, lbabus\\lbabus-.*-src\.bundle\)/]];
  for (const [name, value, message] of missing) {
    const m = ps('win-plane-validate', { ...args, [name]: value });
    assert.equal(m.status, 2, `${name}: ${m.stdout}${m.stderr}`);
    assert.match(m.stderr, message, name);
  }
  // A candidate whose release-components.json does not pin the lbabus source commit is refused before anything runs.
  const unpinned = join(work, 'candidate-unpinned');
  put(join(unpinned, '.nvmrc'), `${process.version}\n`);
  put(join(unpinned, 'reviewer-workstation', 'win-plane-validate.ps1'), '// fixture stand-in\n');
  put(join(unpinned, 'release-components.json'), JSON.stringify({ ...components, lbabusRelease: { ...pin, commit: undefined } }));
  const u = ps('win-plane-validate', { ...args, CandidateRepo: unpinned });
  assert.equal(u.status, 2, u.stdout + u.stderr);
  assert.match(u.stderr, /pins no lbabus source \(lbabus, and lbabusRelease tag, commit and tagObject\)/);
}, { needsPwsh: true });

test('S19', 'measure-stage6 -Det takes a trace in a subfolder of the run folder (DETT saved into NITraces) and passes it under C:\\capture; a rooted path, an empty, . or .. segment and a missing file are refused with exit 2', () => {
  const run = join(work, 'run-nitraces');
  put(join(run, 'capture.json'), '{}');
  put(join(run, 'NITraces', 'Main Application Instance.det'), 'x');
  const args = { ...common, RunFolder: run };
  assert.equal(ps('measure-stage6', args).status, 2, 'without -Det a run folder with no .det at its top is still refused');
  for (const det of ['NITraces\\Main Application Instance.det', 'NITraces/Main Application Instance.det']) {
    const r = ps('measure-stage6', { ...args, Det: det });
    assert.equal(r.status, 0, `${det}: ${r.stdout}${r.stderr}`);
    assert.ok(r.plan[step(r.plan, 'sbx-run', 'crosscheck')].detail.includes(' --det C:\\capture\\NITraces\\Main Application Instance.det '), r.plan[step(r.plan, 'sbx-run', 'crosscheck')].detail);
  }
  for (const det of [join(run, 'NITraces', 'Main Application Instance.det'), '..\\run\\trace.det', '.\\NITraces\\Main Application Instance.det', 'NITraces//Main Application Instance.det', 'NITraces\\\\Main Application Instance.det', 'NITraces\\missing.det']) {
    const r = ps('measure-stage6', { ...args, Det: det });
    assert.equal(r.status, 2, `${det}: ${r.stdout}${r.stderr}`);
    assert.match((r.stdout + r.stderr).replace(/\s+/g, ' '), /-Det must name a \.det file in -RunFolder or one of its subfolders, relative to it/, det);
  }
}, { needsPwsh: true });

let passed = 0;
let skipped = 0;
try {
  for (const c of cases) {
    if (c.needsPwsh && !havePwsh) { skipped += 1; console.log(`skip ${c.id} ${c.name} (needs pwsh on Windows)`); continue; }
    try { c.fn(); passed += 1; console.log(`ok ${c.id} ${c.name}`); } catch (error) { console.log(`FAIL ${c.id} ${c.name}\n${error.stack}`); process.exitCode = 1; }
  }
} finally { rmSync(work, { recursive: true, force: true }); }
console.log(`windows-sandbox-driver selftest: ${passed}/${cases.length - skipped} passed${skipped ? `, ${skipped} skipped (needs pwsh on Windows)` : ''}`);
