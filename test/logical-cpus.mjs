#!/usr/bin/env node
// Host-free tests for the logical-CPU strip of the Launch Frame Correlator (operator report of 20 December 2026:
// "Logical CPUs did not show on the LabVIEW Launch Frame Correlator"). The resource samplers emit one load per
// logical processor (cpus[]) and the count (cpuCount); buildLaunchCapture carries them per frame; the extension's
// correlator model carries cpuCount and the frames' cpus; the correlator draws one row per logical processor, or,
// for a capture taken before the sampler recorded them, says the capture did not sample logical CPUs.
// No capture, sampler process or VS Code is needed. Run after `npm run compile`.
import { JSDOM, VirtualConsole } from 'jsdom';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Module, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const platform = require(join(root, 'out', 'capturePlatform.js'));
// out/extension.js binds `vscode` at load; outside the editor the module gets the same minimal stand-in the other
// host-free tests give it. Only the two pure model builders are called.
const vscodeStandIn = {
  window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }), showErrorMessage() {}, showWarningMessage() {}, showInformationMessage() {} },
  ViewColumn: { Active: -1, Beside: -2 },
  Uri: { joinPath: (b, ...p) => ({ path: [b && b.path ? b.path : '', ...p].join('/') }), parse: (s) => ({ toString: () => s, path: s, scheme: String(s).split(':')[0] }) },
  commands: { registerCommand: () => ({ dispose() {} }), registerTextEditorCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }), workspaceFolders: [], getConfiguration: () => ({ get: (_k, d) => d, update: async () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) },
  languages: { setTextDocumentLanguage: async (d) => d },
  extensions: { getExtension: () => undefined, all: [] },
  env: { appName: 'test', languageName: 'en', uriScheme: 'test', openExternal: async () => undefined },
};
const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  return request === 'vscode' ? vscodeStandIn : originalLoad.call(this, request, parent, isMain);
};
const extension = require(join(root, 'out', 'extension.js'));
Module._load = originalLoad;
const { buildFrameCorrelatorHtml } = await import(pathToFileURL(join(root, 'media', 'frame-correlator.mjs')).href);
const { buildLaunchCapture } = await import(pathToFileURL(join(root, 'media', 'launch-capture.mjs')).href);

let checks = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
  checks += 1;
}

// 1. the samplers: one Processor counter per logical processor instance ("0".."N-1"), written as cpus[] + cpuCount.
const win = platform.resourceSamplerCommand('win32', 'C:\\c\\resources.jsonl');
const winScript = win.args.at(-1);
assert(win.command === 'powershell' && win.windowsHide, 'Windows sampler is still the hidden PowerShell script');
assert(winScript.includes("New-Object System.Diagnostics.PerformanceCounterCategory 'Processor').GetInstanceNames()"), 'Windows sampler lists the Processor category instances');
assert(winScript.includes("NewPC 'Processor' '% Processor Time' $i") && winScript.includes("$cc.Count"), 'Windows sampler reads % Processor Time per logical processor and counts them');
assert(winScript.includes('""cpus"":[') && winScript.includes('""cpuCount"":'), 'Windows sampler writes cpus[] and cpuCount on every line');
assert(winScript.includes('$x.NextValue() }catch{} } }') && winScript.includes('$cc){ if($x)'), 'every per-processor counter is primed before the first reading, like the total');
assert(winScript.indexOf('$cs+=[math]::Round($x.NextValue(),1) }') < winScript.indexOf('Add-Content -Path $out'), 'the per-processor readings are taken before the line is written');
const linux = platform.resourceSamplerCommand('linux', '/c/resources.jsonl');
assert(linux.args.at(-1).includes('/^cpu[0-9]+ /') && linux.args.at(-1).includes('"cpus":[%s],"cpuCount":%s'), 'Linux sampler reads every cpu<N> line of /proc/stat and writes cpus[] + cpuCount');

// The Linux script itself runs under bash (Git for Windows or any Linux) against a synthetic /proc: one awk pass per tick
// gives each processor's load since the previous pass, a processor that appeared since it reads 0, and the count follows.
{
  const bashs = ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash', '/usr/bin/bash', 'bash'];
  let bash = null;
  for (const candidate of bashs) {
    try {
      if (spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0) bash = candidate;
    } catch { /* not installed */ }
    if (bash) break;
  }
  if (!bash) {
    console.log('logical-cpus: the Linux sampler run is skipped (no bash on this host)');
  } else {
    const work = mkdtempSync(join(tmpdir(), 'lba-linux-sampler-'));
    try {
      mkdirSync(join(work, 'proc'));
      mkdirSync(join(work, 'sys', 'block'), { recursive: true });
      writeFileSync(join(work, 'proc', 'meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n');
      writeFileSync(join(work, 'proc', 'diskstats'), '');
      const stat = join(work, 'proc', 'stat');
      const writeStat = (step) => {
        // user, nice, system, idle, iowait per step: cpu0 is idle half of each step (50%), cpu1 a quarter (75%),
        // cpu2 all of it (0%), cpu3 half again once it appears (50%)
        const rows = [
          `cpu ${40 * step} 0 ${40 * step} ${70 * step} 0 0 0 0 0 0`,
          `cpu0 ${10 * step} 0 ${10 * step} ${20 * step} 0 0 0 0 0 0`,
          `cpu1 ${20 * step} 0 ${10 * step} ${10 * step} 0 0 0 0 0 0`,
          `cpu2 0 0 0 ${20 * step} 0 0 0 0 0 0`
        ];
        // the late processor has a two-digit index: the previous snapshot is read by name, never by position
        if (step >= 30) rows.push(`cpu10 ${10 * step} 0 ${10 * step} ${20 * step} 0 0 0 0 0 0`);
        writeFileSync(`${stat}.next`, `${rows.join('\n')}\n`);
        try {
          renameSync(`${stat}.next`, stat);
        } catch { /* a pass is reading the previous file: the next step replaces it */ }
      };
      writeStat(0);
      const out = join(work, 'resources.jsonl').replace(/\\/g, '/');
      const fwd = work.replace(/\\/g, '/');
      const live = platform.resourceSamplerCommand('linux', out);
      const script = live.args[1].replaceAll('/proc/', `${fwd}/proc/`).replaceAll('/sys/block', `${fwd}/sys/block`);
      let step = 0;
      const steps = setInterval(() => writeStat(step += 1), 50);
      const sampler = spawn(bash, ['-c', script], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let stderr = '';
      sampler.stderr.on('data', (chunk) => { stderr += chunk; });
      await new Promise((resolve) => setTimeout(resolve, 4000));
      clearInterval(steps);
      sampler.kill();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const lines = existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
      assert(lines.length >= 5 && stderr === '', `the Linux sampler writes lines under bash (${lines.length} lines, stderr ${JSON.stringify(stderr.slice(0, 200))})`);
      assert(lines.every((line) => line.cpus.length === line.cpuCount && (line.cpuCount === 4 || line.cpuCount === 3)), 'every line carries one load per processor and the matching count');
      const last = lines.at(-1);
      assert(last.cpus.length === 4 && lines.some((line) => line.cpus.length === 4 && line.cpus[3] === 0), `the processor that appeared after the first passes is counted, reading 0 on its first pass (cpuCount ${last.cpuCount})`);
      const near = (value, wanted, tolerance) => Math.abs(value - wanted) <= tolerance;
      assert(last.cpus[0] >= 40 && last.cpus[0] <= 60, `cpu0, idle half of each step, reads about 50 (got ${last.cpus[0]})`);
      assert(last.cpus[1] >= 70 && last.cpus[1] <= 80, `cpu1, busy three quarters of each step, reads about 75 (got ${last.cpus[1]})`);
      assert(last.cpus[2] === 0, `cpu2, idle all of each step, reads 0 (got ${last.cpus[2]})`);
      assert(last.cpus[3] >= 40 && last.cpus[3] <= 60, `cpu10, two-digit, reads about 50 once it has a previous pass (got ${last.cpus[3]})`);
      assert(lines.some((line) => line.cpuCount === 3), 'the first passes precede the fourth processor');
      assert(near(last.cpuPct, 50, 12), `the total stays the mean of the processors (got ${last.cpuPct})`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

// 2. buildLaunchCapture: the nearest sample's cpus per frame and cpuCount on the record.
const frames = [0, 1, 2, 3].map((i) => ({ ms: 100000 + i * 83, imageFile: `frame-${i}.png` }));
const record = buildLaunchCapture({
  frames,
  resourceSamples: [
    { ms: 100000, cpuPct: 40, ramMb: 600, diskPct: 1, cpus: [5, 10, 15], cpuCount: 3 },
    { ms: 100250, cpuPct: 90, ramMb: 610, diskPct: 2, cpus: [100, 0, 50], cpuCount: 3 },
  ],
  startMs: 100000,
  fps: 12,
  meta: { workload: 'labview-launch', plane: 'WIN' },
});
assert(record.cpuCount === 3 && record.frames.every((f) => Array.isArray(f.cpus) && f.cpus.length === 3), 'every frame carries one load per logical processor and the record names the count');

// 3. the extension model: buildCorrelatorFrame keeps cpus, buildCorrelatorModel derives cpuCount (record first, frames otherwise).
const frameModel = extension.buildCorrelatorFrame(record.frames[0], 'https://file+.vscode-resource/f0.png');
assert(Array.isArray(frameModel.cpus) && frameModel.cpus.join(',') === '5,10,15', 'buildCorrelatorFrame carries the per-logical-processor load');
const framesModel = record.frames.map((f, i) => extension.buildCorrelatorFrame(f, `https://file+.vscode-resource/f${i}.png`));
const withRecord = extension.buildCorrelatorModel(framesModel, 0, [], record.diskNames, record);
assert(withRecord.cpuCount === 3, 'buildCorrelatorModel takes cpuCount from the record');
const fromFrames = extension.buildCorrelatorModel(framesModel, 0, [], record.diskNames, { workload: 'labview-launch' });
assert(fromFrames.cpuCount === 3, 'buildCorrelatorModel derives cpuCount from the widest cpus[] when the record has none');
const none = extension.buildCorrelatorModel([{ index: 0, tMs: 0, cpuPct: 1 }], 0, [], undefined, { workload: 'labview-launch' });
assert(none.cpuCount === undefined, 'buildCorrelatorModel adds no cpuCount to a capture without per-processor readings');

// 4. the correlator document under a DOM: the strip title names the count, the readout reads the selected frame,
//    and a capture without readings says so (the canvas hidden, nothing drawn).
// jsdom draws no canvas (getContext answers null): the strip is sized here, its pixels are the browser's.
function open(model) {
  return new JSDOM(buildFrameCorrelatorHtml(model, 'cpu-nonce-000000000000000000000000', 'vscode-webview://render'), { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: new VirtualConsole() }).window.document;
}
const doc = open({ title: 'cpus', fps: 12, selectedIndex: 0, cpuCount: 3, frames: framesModel });
assert(doc.getElementById('fc-cputitle').textContent.startsWith('Logical CPUs (3)'), 'the strip title names the logical-processor count: ' + doc.getElementById('fc-cputitle').textContent);
assert(doc.getElementById('fc-cpus').style.display !== 'none' && !doc.getElementById('fc-cpuwrap').classList.contains('off'), 'the strip is shown when the capture sampled logical CPUs');
assert(/Frame 1: min 5\.0%  mean 10\.0%  max 15\.0%  most loaded: logical CPU 2\./.test(doc.getElementById('fc-cpureadout').textContent), 'the readout reads the selected frame: ' + doc.getElementById('fc-cpureadout').textContent);
assert(doc.getElementById('fc-cpus').height === 3, 'the strip bitmap has one pixel row per logical processor');
// a click on the strip moves the reference line like a drag on the curves (no throw, the readout stays current).
doc.getElementById('fc-cpus').dispatchEvent(new doc.defaultView.Event('pointerdown', { bubbles: true, clientX: 10 }));
assert(doc.getElementById('fc-cpureadout').textContent.startsWith('Frame 1:'), 'a click on the strip leaves the readout on the selected frame');
const legacy = open({ title: 'legacy', fps: 12, selectedIndex: 0, frames: [{ index: 0, tMs: 0, cpuPct: 100, imageSrc: 'x' }] });
assert(legacy.getElementById('fc-cpureadout').textContent.includes('Logical CPUs were not sampled by this capture'), 'a capture taken before the field says so: ' + legacy.getElementById('fc-cpureadout').textContent);
assert(legacy.getElementById('fc-cpus').style.display === 'none' && legacy.getElementById('fc-cpuwrap').classList.contains('off'), 'no strip is drawn for a capture without per-processor readings');
assert(!JSON.parse(legacy.getElementById('fc-model').textContent).hasOwnProperty('cpuCount'), 'the island carries no cpuCount for a capture without readings');

console.log(`logical-cpus: ${checks} checks passed`);
