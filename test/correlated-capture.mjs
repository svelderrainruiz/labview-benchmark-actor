#!/usr/bin/env node
// Host-free tests for the correlated capture (#134 slices 1-3): the clip between two markers (src/captureClip.ts),
// the nvidia-smi GPU samples + automatic GPU cues (src/gpuSamples.ts), the agent-cue markers that share the
// user-click nearest-frame grab (src/captureMarkers.ts + media/markerImageGrab.mjs), their MCP tools
// (export_capture_clip, add_capture_marker, remove_capture_marker, get_benchmark_series runId), the correlator's GPU
// curves, and the correlator's marker button, list, removal and Undo (LBA-REQ-114, LBA-REQ-115).
// No real nvidia-smi or ffmpeg is needed: both are injected runners. Run after `npm run compile`.
import { JSDOM } from 'jsdom';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const fsModule = require('node:fs');
const out = (file) => require(join(root, 'out', file));
const gpu = out('gpuSamples.js');
const markersMod = out('captureMarkers.js');
const clip = out('captureClip.js');
const core = out('mcp/benchmarkActorMcpServer.js');
const runner = out('mcp/runBenchmarkActorMcpServer.js');
const { resolveMarkerImageGrab, DEFAULT_MARKER_TOLERANCE_MS } = await import(pathToFileURL(join(root, 'media', 'markerImageGrab.mjs')).href);
const frameMarkers = await import(pathToFileURL(join(root, 'experiments', 'resource-usage-correlation', 'frameMarkers.mjs')).href);
const { buildFrameCorrelatorHtml } = await import(pathToFileURL(join(root, 'media', 'frame-correlator.mjs')).href);

let checks = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
  checks += 1;
}
async function rejects(fn, pattern, msg) {
  try {
    await fn();
  } catch (error) {
    assert(pattern.test(String(error && error.message)), `${msg} (got: ${error && error.message})`);
    return error;
  }
  assert(false, `${msg} (no error thrown)`);
}
const work = mkdtempSync(join(tmpdir(), 'lba-correlated-'));
const stamp = (y, mo, d, h, mi, s, ms) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();

// ---- 1. nvidia-smi parsing (timestamp column, [N/A], multi-GPU, garbage) -----------------------------------
{
  const t = gpu.parseNvidiaSmiTimestamp('2026/11/25 01:53:24.915');
  assert(t === stamp(2026, 11, 25, 1, 53, 24, 915), 'timestamp column parses as local time to epoch ms');
  assert(gpu.parseNvidiaSmiTimestamp(' 2026/11/25 01:53:24 ') === stamp(2026, 11, 25, 1, 53, 24, 0), 'timestamp without milliseconds parses');
  assert(gpu.parseNvidiaSmiTimestamp('2026/11/25 01:53:24.5') === stamp(2026, 11, 25, 1, 53, 24, 500), 'a 1-digit fraction is tenths of a second');
  for (const bad of ['2026/02/31 10:00:00.000', '2026/13/01 10:00:00', '2026/01/30 24:00:00', '2026/01/30 10:60:00', '2026/01/30 10:59:60', 'Tue Nov 25 01:53:24 2026', '', '[N/A]']) {
    assert(gpu.parseNvidiaSmiTimestamp(bad) === undefined, `an impossible or garbage timestamp is rejected: "${bad}"`);
  }
  assert(gpu.parseNvidiaSmiField(' 45 ') === 45 && gpu.parseNvidiaSmiField('4.50') === 4.5 && gpu.parseNvidiaSmiField('-1') === -1, 'numeric fields parse');
  for (const na of ['[N/A]', 'N/A', '[Not Supported]', '[Unknown Error]']) assert(gpu.parseNvidiaSmiField(na) === null, `${na} is null, never 0`);
  for (const junk of ['abc', '4.5W', '', '1e3']) assert(gpu.parseNvidiaSmiField(junk) === undefined, `garbage field "${junk}" is undefined`);

  const identity = gpu.parseNvidiaSmiIdentity('0, NVIDIA RTX PRO 1000 Blackwell Generation Laptop GPU\r\n1, NVIDIA L4\n');
  assert(identity.ok && identity.value.length === 2 && identity.value[1].index === 1 && identity.value[1].name === 'NVIDIA L4', 'identity parses every GPU (CRLF tolerant)');
  assert(!gpu.parseNvidiaSmiIdentity('\n').ok && /no GPUs/.test(gpu.parseNvidiaSmiIdentity('').reason), 'empty identity output fails with a reason');
  assert(/unexpected nvidia-smi GPU line/.test(gpu.parseNvidiaSmiIdentity('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver').reason), 'a driver error line fails identity');

  const one = gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 0, 45, 4.50, 41, 8151\n');
  assert(one.ok && one.value.ms === t && one.value.gpus.length === 1, 'one GPU row parses with its nvidia-smi timestamp as the sample time');
  assert(JSON.stringify(one.value.gpus[0]) === JSON.stringify({ index: 0, utilizationPct: 0, memoryUsedMb: 45, powerW: 4.5, temperatureC: 41, memoryTotalMb: 8151 }), 'a 0% reading stays a real 0; the temperature and the dedicated memory total follow power');
  const base = gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 0, 45, 4.50\n', undefined, gpu.NVIDIA_SMI_BASE_QUERY_FIELDS);
  assert(base.ok && JSON.stringify(base.value.gpus[0]) === JSON.stringify({ index: 0, utilizationPct: 0, memoryUsedMb: 45, powerW: 4.5 }), 'the base query parses to the pre-LBA-REQ-113 reading, with no temperature or total');
  const multi = gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 37, 4120, [N/A], 66, 16376\r\n2026/11/25 01:53:24.917, [N/A], 512, 61.20, [N/A], [N/A]\r\n', [{ index: 3, name: 'a' }, { index: 7, name: 'b' }]);
  assert(multi.ok && multi.value.ms === t, 'multi-GPU sample time is the first row timestamp');
  assert(multi.value.gpus[0].index === 3 && multi.value.gpus[0].powerW === null && multi.value.gpus[1].index === 7 && multi.value.gpus[1].utilizationPct === null, 'multi-GPU rows take the identity indices, [N/A] is null');
  assert(multi.value.gpus[0].temperatureC === 66 && multi.value.gpus[0].memoryTotalMb === 16376 && multi.value.gpus[1].temperatureC === null && multi.value.gpus[1].memoryTotalMb === null, 'an [N/A] temperature or total is null, never 0');
  const noIdentity = gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 1, 2, 3, 4, 5\n2026/11/25 01:53:24.915, 4, 5, 6, 7, 8');
  assert(noIdentity.ok && noIdentity.value.gpus[1].index === 1, 'without identity rows are indexed in order');
  assert(/no GPU rows/.test(gpu.parseNvidiaSmiQuery('').reason), 'empty query output fails');
  assert(/2 GPU rows, expected 1/.test(gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 1, 2, 3, 4, 5\n2026/11/25 01:53:24.915, 1, 2, 3, 4, 5', [{ index: 0, name: 'x' }]).reason), 'a GPU count mismatch fails the sample');
  for (const garbage of ['0, 45, 4.50, 41, 8151', '2026/11/25 01:53:24.915, 45, 4.50, 41, 8151', '2026/11/25 01:53:24.915, abc, 45, 4.50, 41, 8151', 'garbage', '2026/11/25 01:53:24.915, 1, 2, 3', '2026/11/25 01:53:24.915, 1, 2, 3, 4, 5, 6']) {
    const parsed = gpu.parseNvidiaSmiQuery(garbage);
    assert(!parsed.ok && /unexpected nvidia-smi row/.test(parsed.reason), `garbage row fails: "${garbage}"`);
  }
  assert(!gpu.parseNvidiaSmiQuery('2026/11/25 01:53:24.915, 1, 2, 3, 4', undefined, gpu.NVIDIA_SMI_BASE_QUERY_FIELDS).ok, 'the base query rejects a row with more columns than it asked for');
  const longLine = `x${'y'.repeat(100)}`;
  assert(/\.\.\."$/.test(gpu.parseNvidiaSmiQuery(longLine).reason), 'a long garbage row is excerpted');
  assert(gpu.NVIDIA_SMI_QUERY_ARGS[0] === '--query-gpu=timestamp,utilization.gpu,memory.used,power.draw,temperature.gpu,memory.total' && gpu.NVIDIA_SMI_QUERY_ARGS[1] === '--format=csv,noheader,nounits', 'the one-shot query asks for the timestamp column first, then temperature.gpu and memory.total');
  assert(gpu.NVIDIA_SMI_BASE_QUERY_ARGS[0] === '--query-gpu=timestamp,utilization.gpu,memory.used,power.draw' && gpu.NVIDIA_SMI_BASE_QUERY_ARGS[1] === '--format=csv,noheader,nounits', 'the fallback query is the pre-LBA-REQ-113 one');
  assert(!gpu.NVIDIA_SMI_QUERY_ARGS[0].includes('temperature.memory'), 'the memory temperature is never sampled');
  assert(gpu.DEFAULT_GPU_CUE_UTIL_THRESHOLD_PCT === 10 && gpu.DEFAULT_GPU_CUE_MEMORY_RISE_MB === 100, 'cue defaults follow the #134 measurements (10%, 100 MiB)');

  // The operator's laptop (2026-12-02): the real probe line, reordered into the sampler's columns by the fixture.
  const real = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'gpu-indicators', 'rtx-pro-1000-laptop.json'), 'utf8'));
  const realIdentity = gpu.parseNvidiaSmiIdentity(real.identity);
  const realSample = gpu.parseNvidiaSmiQuery(real.queryOutput, realIdentity.value);
  assert(realIdentity.ok && realSample.ok && realSample.value.ms === stamp(2026, 12, 2, 18, 29, 58, 813), 'the real laptop reading parses at its own timestamp');
  assert(JSON.stringify(realSample.value.gpus[0]) === JSON.stringify(real.expectedReading), `the real laptop reading is ${JSON.stringify(realSample.value.gpus[0])}`);
  assert(real.queryArgs.join(' ') === gpu.NVIDIA_SMI_QUERY_ARGS.join(' '), 'the fixture records the query the sampler runs');
}

// ---- 2. nvidia-smi runner (argument array, ENOENT reason) -----------------------------------------------------
{
  const ok = await gpu.nvidiaSmiRunner(process.execPath, 5000)(['-e', 'process.stdout.write("2026/11/25 01:53:24.915, 1, 2, 3")']);
  assert(/01:53:24\.915/.test(ok), 'nvidiaSmiRunner runs the command with an argument array and returns stdout');
  const missing = gpu.nvidiaSmiRunner(join(work, 'no-such-nvidia-smi'));
  const error = await rejects(() => missing(['-L']), /ENOENT|no-such-nvidia-smi/, 'a missing nvidia-smi rejects');
  assert(error.code === 'ENOENT', 'a missing nvidia-smi rejects with ENOENT');
  assert(typeof gpu.nvidiaSmiRunner() === 'function', 'the default runner targets nvidia-smi on PATH');
  // LBA-REQ-113: nvidia-smi refusing a field (exit 2, its line on stdout) stays on the error for the fallback.
  const refusal = 'Field "temperature.gpu" is not a valid field to query.';
  const refused = await rejects(() => gpu.nvidiaSmiRunner(process.execPath, 5000)(['-e', `process.stdout.write(${JSON.stringify(`${refusal}\n\n`)}); process.exit(2)`]), /Command failed/, 'an nvidia-smi that refuses a field rejects');
  assert(refused.code === 2 && refused.stdout.includes(refusal) && refused.stderr === '', `the rejection keeps nvidia-smi's exit code and output (code ${refused.code}, stdout ${JSON.stringify(refused.stdout)})`);
  assert(gpu.nvidiaSmiFieldRejection(refused) === refusal, `a refused field is a rejection in nvidia-smi's words (got ${gpu.nvidiaSmiFieldRejection(refused)})`);
  const slow = await rejects(() => gpu.nvidiaSmiRunner(process.execPath, 100)(['-e', 'setTimeout(() => {}, 5000)']), /Command failed/, 'a slow nvidia-smi times out');
  assert(slow.killed && gpu.nvidiaSmiFieldRejection(slow) === undefined, 'a timeout is not a rejected field');
  const failure = (code, stderr = '', stdout = '') => Object.assign(new Error(`Command failed: nvidia-smi --query-gpu=x\n${stderr}`), { code, stdout, stderr });
  assert(gpu.nvidiaSmiFieldRejection(failure(2)) === 'nvidia-smi exited with code 2 (A supplied argument or flag is invalid)', 'exit code 2 with no output is a rejection with nvidia-smi\'s meaning of the code');
  assert(gpu.nvidiaSmiFieldRejection(failure(2, 'Invalid combination of input arguments.\n')) === 'Invalid combination of input arguments.', 'exit code 2 is a rejection in nvidia-smi\'s own words when it gave any');
  assert(gpu.nvidiaSmiFieldRejection(new Error(refusal)) === refusal, 'the refusal in the message alone is a rejection');
  for (const [name, error] of [
    ['driver not loaded (exit 9)', failure(9, '', "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.\n")],
    ['ENOENT', Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' })],
    ['plain error', new Error('nvidia-smi timed out')],
    ['null', null],
    ['string', refusal]
  ]) {
    assert(gpu.nvidiaSmiFieldRejection(error) === undefined, `${name} is not a rejected field`);
  }
}

// ---- 3. GPU sampler: identity once, timestamped samples, unavailable never zeros -----------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function smiFake({ identity = '0, NVIDIA Test GPU', rows, delayMs = 0 } = {}) {
  let n = 0;
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === '--query-gpu=index,name') {
      if (identity instanceof Error || identity === null) throw identity;
      return identity;
    }
    if (delayMs) await sleep(delayMs);
    const row = rows(n++, args);
    if (row instanceof Error) throw row;
    return row;
  };
  return { run, calls };
}
const smiStampOf = (i) => {
  const d = new Date(2026, 10, 25, 1, 53, 24, 0);
  d.setMilliseconds(i * 100);
  const p = (v, w = 2) => String(v).padStart(w, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};
// A full-query row by default (temperature 50 °C, 8151 MiB dedicated); tail '' gives a base-query row.
const smiRow = (i, util, mem, tail = ', 50, 8151') => `${smiStampOf(i)}, ${util}, ${mem}, 5.00${tail}\n`;
const FULL_QUERY = '--query-gpu=timestamp,utilization.gpu,memory.used,power.draw,temperature.gpu,memory.total';
const BASE_QUERY = '--query-gpu=timestamp,utilization.gpu,memory.used,power.draw';
{
  const dir = join(work, 'sampler-ok');
  mkdirSync(dir);
  const fake = smiFake({ rows: (i) => (i === 1 ? 'garbage\n' : smiRow(i, i * 10, 45 + i)) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 2 });
  const ready = await sampler.ready;
  assert(ready.available && ready.gpus[0].name === 'NVIDIA Test GPU', 'the sampler records the GPU identity once');
  assert(JSON.parse(readFileSync(join(dir, 'gpu.json'), 'utf8')).available === true, 'gpu.json is written once the identity probe finished');
  while (fake.calls.length < 6) await sleep(2);
  const header = await sampler.stop();
  assert(fake.calls.filter((a) => a[0] === '--query-gpu=index,name').length === 1, 'the identity is queried once per capture');
  assert(fake.calls.slice(1).every((a) => a[0] === FULL_QUERY && a[1] === '--format=csv,noheader,nounits'), 'every sample is a one-shot timestamped query with the temperature and the dedicated memory total');
  const lines = readFileSync(join(dir, 'gpu.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(lines.length === header.sampleCount && header.failedSamples === 1 && /unexpected nvidia-smi row/.test(header.lastError), 'a garbage sample is counted as failed, not written');
  assert(lines[0].ms === stamp(2026, 11, 25, 1, 53, 24, 0) && lines[1].ms === stamp(2026, 11, 25, 1, 53, 24, 200), 'samples are stamped with the nvidia-smi timestamp, not the arrival time');
  assert(lines.every((l) => l.gpus[0].temperatureC === 50 && l.gpus[0].memoryTotalMb === 8151), 'every sample carries the temperature and the dedicated memory total');
  assert(header.queryFallback === undefined && header.gpus[0].neverReported === undefined, 'a GPU that reported every field needs no fallback and lists nothing as never reported');
  assert(JSON.parse(readFileSync(join(dir, 'gpu.json'), 'utf8')).sampleCount === header.sampleCount, 'stop() rewrites gpu.json with the final counts');
}
{
  const dir = join(work, 'sampler-inflight');
  mkdirSync(dir);
  const fake = smiFake({ rows: (i) => smiRow(i, 5, 45), delayMs: 25 });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, now: Date.now });
  await sampler.ready;
  const header = await sampler.stop();
  assert(header.sampleCount === 1 && !header.failedSamples && header.lastError === undefined, 'stop() waits for the in-flight sample and schedules no more');
  await sleep(40);
  assert(fake.calls.length === 2, 'no sample runs after stop()');
}
{
  const dir = join(work, 'sampler-all-fail');
  mkdirSync(dir);
  const fake = smiFake({ rows: () => new Error('nvidia-smi timed out') });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 3) await sleep(2);
  const header = await sampler.stop();
  assert(!header.available && header.reason === 'no GPU sample succeeded (nvidia-smi timed out)' && header.sampleCount === 0, 'zero successful samples marks the series unavailable with the reason');
  assert(!existsSync(join(dir, 'gpu.jsonl')), 'a failing sampler writes no zero rows');
  assert(header.gpus[0].neverReported === undefined && header.queryFallback === undefined, 'an unavailable series lists no never-reported fields and no fallback');
}
{
  // LBA-REQ-113: an nvidia-smi that rejects temperature.gpu/memory.total falls back to the base query once.
  const dir = join(work, 'sampler-fallback');
  mkdirSync(dir);
  const rejected = new Error('Field "temperature.gpu" is not a valid field to query.');
  const fake = smiFake({ rows: (i, args) => (args[0] === FULL_QUERY ? rejected : smiRow(i, 7, 45, '')) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 5) await sleep(2);
  const header = await sampler.stop();
  const queries = fake.calls.slice(1).map((a) => a[0]);
  assert(queries[0] === FULL_QUERY && queries.length >= 4 && queries.slice(1).every((q) => q === BASE_QUERY), `the full query is asked once; every later sample asks the base query (${queries.length} queries)`);
  assert(JSON.stringify(header.queryFallback) === JSON.stringify({ fields: ['temperature.gpu', 'memory.total'], reason: 'Field "temperature.gpu" is not a valid field to query.' }), 'the header names the fields nvidia-smi rejected and why');
  assert(header.available && header.failedSamples === 0 && header.sampleCount === queries.length - 1, 'the fallback is not a failed sample');
  assert(JSON.stringify(JSON.parse(readFileSync(join(dir, 'gpu.json'), 'utf8')).queryFallback) === JSON.stringify(header.queryFallback), 'gpu.json records the fallback');
  const lines = readFileSync(join(dir, 'gpu.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(lines.every((l) => !('temperatureC' in l.gpus[0]) && !('memoryTotalMb' in l.gpus[0]) && l.gpus[0].utilizationPct === 7), 'base samples carry no temperature or total, never zeros');
  assert(header.gpus[0].neverReported === undefined, 'a field that was not asked for is not listed as never reported');
}
{
  // A first full query that times out or does not parse is one failed sample, never a fallback: no base query is
  // asked, and the next sample asks the full query again (Copilot on PR #12).
  const dir = join(work, 'sampler-retry-full');
  mkdirSync(dir);
  const fake = smiFake({ rows: (i) => (i === 0 ? new Error('nvidia-smi timed out') : i === 1 ? 'garbage\n' : smiRow(i, 1, 45)) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 5) await sleep(2);
  const header = await sampler.stop();
  const queries = fake.calls.slice(1).map((a) => a[0]);
  assert(queries.every((q) => q === FULL_QUERY), `a transient failure never asks the base query; every sample asks the full query (${queries})`);
  assert(header.failedSamples === 2 && /unexpected nvidia-smi row/.test(header.lastError) && header.queryFallback === undefined && header.sampleCount === queries.length - 2, 'each transient failure is one failed sample, not a fallback');
  const lines = readFileSync(join(dir, 'gpu.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(lines.every((l) => l.gpus[0].temperatureC === 50 && l.gpus[0].memoryTotalMb === 8151), 'after a transient failure the samples keep the temperature and the total');
}
{
  // nvidia-smi rejects the full query but the base query fails this time: one failed sample, and the next sample
  // asks the full query again before it falls back.
  const dir = join(work, 'sampler-rejected-base-failed');
  mkdirSync(dir);
  const rejected = new Error('Field "temperature.gpu" is not a valid field to query.');
  const fake = smiFake({ rows: (i, args) => (args[0] === FULL_QUERY ? rejected : i === 1 ? new Error('nvidia-smi timed out') : smiRow(i, 7, 45, '')) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 6) await sleep(2);
  const header = await sampler.stop();
  const queries = fake.calls.slice(1).map((a) => a[0]);
  assert(queries[0] === FULL_QUERY && queries[1] === BASE_QUERY && queries[2] === FULL_QUERY && queries.slice(3).every((q) => q === BASE_QUERY), `a failed base query does not settle the fallback (${queries})`);
  assert(header.failedSamples === 1 && header.lastError === 'nvidia-smi timed out' && header.queryFallback.reason === rejected.message && header.sampleCount === queries.length - 3, 'the sample whose base query failed is one failed sample; the next one falls back');
}
{
  // nvidia-smi's exit code 2 ("A supplied argument or flag is invalid") is a rejection even without its text.
  const dir = join(work, 'sampler-fallback-exit-2');
  mkdirSync(dir);
  const exit2 = Object.assign(new Error('Command failed: nvidia-smi --query-gpu=timestamp,utilization.gpu,memory.used,power.draw,temperature.gpu,memory.total --format=csv,noheader,nounits\n'), { code: 2, stdout: '', stderr: '' });
  const fake = smiFake({ rows: (i, args) => (args[0] === FULL_QUERY ? exit2 : smiRow(i, 7, 45, '')) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 4) await sleep(2);
  const header = await sampler.stop();
  const queries = fake.calls.slice(1).map((a) => a[0]);
  assert(queries[0] === FULL_QUERY && queries.slice(1).every((q) => q === BASE_QUERY), `exit code 2 falls back to the base query (${queries})`);
  assert(JSON.stringify(header.queryFallback) === JSON.stringify({ fields: ['temperature.gpu', 'memory.total'], reason: 'nvidia-smi exited with code 2 (A supplied argument or flag is invalid)' }) && header.failedSamples === 0, `the header gives nvidia-smi's meaning of exit code 2 (got ${JSON.stringify(header.queryFallback)})`);
}
{
  // LBA-REQ-113: each GPU lists the sampled fields it never reported a number for.
  const dir = join(work, 'sampler-never-reported');
  mkdirSync(dir);
  const twoRows = (i) => `${smiStampOf(i)}, 10, 45, ${i === 0 ? '[N/A]' : '5.00'}, [N/A], 8151\n${smiStampOf(i)}, [N/A], 512, 7.00, 60, [N/A]\n`;
  const fake = smiFake({ identity: '0, NVIDIA A\n1, NVIDIA B\n', rows: twoRows });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run, intervalMs: 1 });
  await sampler.ready;
  while (fake.calls.length < 4) await sleep(2);
  const header = await sampler.stop();
  assert(JSON.stringify(header.gpus) === JSON.stringify([{ index: 0, name: 'NVIDIA A', neverReported: ['temperatureC'] }, { index: 1, name: 'NVIDIA B', neverReported: ['utilizationPct', 'memoryTotalMb'] }]), `each GPU lists the fields it never reported, a field reported once is not listed: ${JSON.stringify(header.gpus)}`);
  assert(JSON.stringify(JSON.parse(readFileSync(join(dir, 'gpu.json'), 'utf8')).gpus) === JSON.stringify(header.gpus), 'gpu.json records the never-reported fields');
}
for (const [name, identity, reason] of [
  ['enoent', Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' }), /^nvidia-smi not found on PATH$/],
  ['garbage', 'No devices were found', /unexpected nvidia-smi GPU line/],
  ['non-error', null, /^null$/]
]) {
  const dir = join(work, `sampler-${name}`);
  mkdirSync(dir);
  const fake = smiFake({ identity, rows: () => smiRow(0, 1, 1) });
  const sampler = gpu.startGpuSampler({ dir, run: fake.run });
  const ready = await sampler.ready;
  const header = await sampler.stop();
  assert(!ready.available && reason.test(ready.reason) && !header.available && header.sampleCount === undefined, `identity ${name}: series unavailable with the reason`);
  assert(fake.calls.length === 1 && !existsSync(join(dir, 'gpu.jsonl')), `identity ${name}: no sampling, no zeros`);
}

// ---- 4. reading + attaching the series (additive, old captures unchanged) -----------------------------------
{
  const empty = join(work, 'series-none');
  mkdirSync(empty);
  assert(gpu.readGpuSeries(empty) === null, 'a capture without gpu.json has no GPU series (old capture)');
  const record = { startMs: 1000, frames: [{ index: 0, tMs: 0 }] };
  const before = JSON.stringify(record);
  gpu.attachGpuSeries(record, null);
  assert(JSON.stringify(record) === before, 'attaching no series leaves an old capture byte-identical');

  const broken = join(work, 'series-broken');
  mkdirSync(broken);
  writeFileSync(join(broken, 'gpu.json'), '{not json');
  const brokenSeries = gpu.readGpuSeries(broken);
  assert(!brokenSeries.header.available && /gpu\.json unreadable/.test(brokenSeries.header.reason), 'an unreadable gpu.json is an unavailable series with the reason');

  const unavailable = join(work, 'series-unavailable');
  mkdirSync(unavailable);
  writeFileSync(join(unavailable, 'gpu.json'), JSON.stringify({ schema: gpu.GPU_SERIES_SCHEMA, source: 'nvidia-smi', available: false, reason: 'nvidia-smi not found on PATH', gpus: [] }));
  writeFileSync(join(unavailable, 'gpu.jsonl'), '{"ms":1,"gpus":[]}\n');
  const unavailableSeries = gpu.readGpuSeries(unavailable);
  assert(unavailableSeries.samples.length === 0, 'an unavailable series reads no samples');
  const record2 = { startMs: 'x', frames: [{ index: 0, tMs: 0 }] };
  gpu.attachGpuSeries(record2, unavailableSeries);
  assert(record2.gpu.available === false && record2.gpu.reason === 'nvidia-smi not found on PATH' && record2.gpu.samples.length === 0, 'an unavailable series is persisted with its reason, no samples');
  assert(record2.frames[0].gpus === undefined && !('failedSamples' in record2.gpu), 'an unavailable series adds nothing to frames');

  const noLines = join(work, 'series-nolines');
  mkdirSync(noLines);
  writeFileSync(join(noLines, 'gpu.json'), JSON.stringify({ schema: gpu.GPU_SERIES_SCHEMA, source: 'nvidia-smi', available: true, gpus: [{ index: 0, name: 'g' }] }));
  const noLineSeries = gpu.readGpuSeries(noLines);
  assert(noLineSeries.header.available && noLineSeries.samples.length === 0, 'an available header without gpu.jsonl yields no samples');
  const record3 = { frames: [{ index: 0, tMs: 0 }] };
  gpu.attachGpuSeries(record3, noLineSeries);
  assert(record3.gpu.sampleCount === 0 && record3.frames[0].gpus === undefined, 'an empty available series leaves frames untouched');

  const ok = join(work, 'series-ok');
  mkdirSync(ok);
  writeFileSync(join(ok, 'gpu.json'), JSON.stringify({ schema: gpu.GPU_SERIES_SCHEMA, source: 'nvidia-smi', available: true, gpus: [{ index: 0, name: 'g' }], sampleCount: 3, failedSamples: 2 }));
  const reading = (u) => [{ index: 0, utilizationPct: u, memoryUsedMb: 50, powerW: 5, temperatureC: 40 + u, memoryTotalMb: 8151 }];
  writeFileSync(join(ok, 'gpu.jsonl'), [
    JSON.stringify({ ms: 1000, gpus: reading(1) }),
    JSON.stringify({ ms: 1090, gpus: reading(2) }),
    JSON.stringify({ ms: 'bad', gpus: reading(9) }),
    JSON.stringify({ ms: 1200, gpus: reading(3) }),
    '{"ms":13'
  ].join('\n'));
  const series = gpu.readGpuSeries(ok);
  assert(series.samples.length === 3, 'readGpuSeries skips a non-numeric sample and a partial last line');
  const record4 = { startMs: 1000, frames: [{ index: 0, tMs: 0 }, { index: 1, tMs: 83 }, { index: 2, tMs: 'x' }, { index: 3, tMs: 250 }] };
  gpu.attachGpuSeries(record4, series);
  assert(record4.gpu.available && record4.gpu.failedSamples === 2 && record4.gpu.samples[1].tMs === 90 && record4.gpu.samples[1].ms === 1090, 'the gpu block carries samples on both the epoch and frame axes');
  assert(record4.frames[0].gpus[0].utilizationPct === 1 && record4.frames[1].gpus[0].utilizationPct === 2 && record4.frames[3].gpus[0].utilizationPct === 3, 'each frame takes the nearest GPU sample');
  assert(record4.frames[2].gpus === undefined, 'a frame without a finite instant gets no GPU reading');
  assert(record4.frames[3].gpus[0].temperatureC === 43 && record4.frames[3].gpus[0].memoryTotalMb === 8151, 'each frame carries the nearest sample\'s temperature and dedicated memory total');
  assert(!('queryFallback' in record4.gpu), 'a series that needed no fallback records none in capture.json');

  const fellBack = join(work, 'series-fallback');
  mkdirSync(fellBack);
  writeFileSync(join(fellBack, 'gpu.json'), JSON.stringify({ schema: gpu.GPU_SERIES_SCHEMA, source: 'nvidia-smi', available: true, gpus: [{ index: 0, name: 'g', neverReported: ['powerW'] }], queryFallback: { fields: ['temperature.gpu', 'memory.total'], reason: 'rejected' } }));
  writeFileSync(join(fellBack, 'gpu.jsonl'), `${JSON.stringify({ ms: 1000, gpus: [{ index: 0, utilizationPct: 1, memoryUsedMb: 2, powerW: null }] })}\n`);
  const record5 = { startMs: 1000, frames: [{ index: 0, tMs: 0 }] };
  gpu.attachGpuSeries(record5, gpu.readGpuSeries(fellBack));
  assert(JSON.stringify(record5.gpu.queryFallback) === JSON.stringify({ fields: ['temperature.gpu', 'memory.total'], reason: 'rejected' }) && record5.gpu.gpus[0].neverReported[0] === 'powerW', 'capture.json carries the query fallback and the fields each GPU never reported');
  assert(record5.frames[0].gpus[0].temperatureC === undefined, 'a capture that fell back gives frames no temperature');

  // LBA-REQ-113: the per-GPU report over all samples tolerates what a hand-edited capture.json may hold.
  for (const block of [undefined, null, 'x', {}, { samples: 'x' }, { samples: [] }]) {
    assert(gpu.gpuSeriesReport(block) === undefined, `a gpu block without samples has no report (${JSON.stringify(block)})`);
  }
  const odd = gpu.gpuSeriesReport({ samples: [null, { gpus: 'x' }, { gpus: [null, { index: 'a', powerW: 1 }, { index: 2, powerW: 3, memoryTotalMb: null }, { index: 0, memoryTotalMb: -1 }] }] });
  assert(JSON.stringify(odd) === JSON.stringify([{ index: 0, reported: ['memoryTotalMb'], memoryTotalMb: null }, { index: 2, reported: ['powerW'], memoryTotalMb: null }]),
    `malformed samples and readings are skipped, GPUs are in index order, and a total that is not above 0 is no total (got ${JSON.stringify(odd)})`);
  const totals = gpu.gpuSeriesReport({ samples: [{ gpus: [{ index: 0, memoryTotalMb: 2048 }] }, { gpus: [{ index: 0, memoryTotalMb: 4096 }] }, { gpus: [{ index: 0, memoryTotalMb: 3072 }] }] });
  assert(totals[0].memoryTotalMb === 4096, `the total is the largest any sample reported, not the first or the last (got ${JSON.stringify(totals)})`);
}

// ---- 5. rising edges + automatic cues (two edges, debounce, platform lag) -----------------------------------
{
  const pts = (values, step = 100) => values.map((value, i) => ({ ms: i * step, value }));
  const over = (v) => v >= 10;
  assert(gpu.risingEdges(pts([20, 0, 20]), over, 1000).length === 0, 'a signal already above at the start is not an edge, and a short dip does not re-arm');
  assert(JSON.stringify(gpu.risingEdges(pts([0, 12, 8, 12, 9, 15, 3, 14]), over, 1000)) === JSON.stringify([100]), 'a noisy signal around the threshold yields one edge');
  assert(JSON.stringify(gpu.risingEdges(pts([0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 12]), over, 1000)) === JSON.stringify([100, 1300]), 'the detector re-arms after staying below for rearmMs');
  assert(JSON.stringify(gpu.risingEdges(pts([null, NaN, 0, null, 50]), over, 1000)) === JSON.stringify([400]), 'null/NaN readings are skipped, never zeros');

  assert(gpu.gpuUtilizationLag('WIN').minMs === 450 && gpu.gpuUtilizationLag('win32').platform === 'win32', 'the Windows lag is ~0.45 s');
  assert(gpu.gpuUtilizationLag('LINUX').maxMs === 380 && gpu.gpuUtilizationLag('linux').minMs === 180, 'the Linux lag is 0.18-0.38 s');
  assert(gpu.gpuUtilizationLag('darwin') === null && gpu.gpuUtilizationLag(undefined) === null, 'an unmeasured platform has no lag');

  const sample = (ms, util, mem) => ({ ms, gpus: [{ index: 0, utilizationPct: util, memoryUsedMb: mem, powerW: 5 }] });
  const cold = [sample(0, 0, 45), sample(100, 0, 60), sample(3680, 0, 2200), sample(4800, 3, 4100), sample(5090, 22, 4100), sample(5190, 8, 4100), sample(5290, 25, 4100)];
  const cues = gpu.gpuCues(cold, { platform: 'LINUX' });
  assert(cues.length === 2 && cues[0].edge === 'model-load' && cues[0].ms === 3680 && cues[1].edge === 'compute' && cues[1].ms === 5090, 'model load (VRAM rise) leads compute (utilization) on a cold start');
  assert(cues[0].label === 'GPU memory rose >100 MiB above start (model load)' && cues[1].label === 'GPU rose above 10% (compute, util lags 0.18-0.38 s)', `cue labels name the edge and the platform lag: ${cues.map((c) => c.label)}`);
  assert(cues.every((c) => c.utilizationLag && c.utilizationLag.platform === 'linux' && c.label.length <= 80), 'every automatic cue carries the measured lag and fits 80 characters');
  const win = gpu.gpuCues(cold, { platform: 'WIN', utilThresholdPct: 20, memoryRiseMb: 3000, rearmMs: 0 });
  assert(win.map((c) => c.ms).join() === '4800,5090,5290' && win[1].label === 'GPU rose above 20% (compute, util lags ~0.45 s)', 'settings move both thresholds; a short rearm admits a second compute edge');
  const unmeasured = gpu.gpuCues(cold);
  assert(unmeasured[1].label === 'GPU rose above 10% (compute)' && unmeasured[1].utilizationLag === null, 'an unmeasured platform keeps the plain compute label');
  const twoGpus = gpu.gpuCues([
    { ms: 0, gpus: [{ index: 1, utilizationPct: 0, memoryUsedMb: null, powerW: null }, { index: 0, utilizationPct: 0, memoryUsedMb: 10, powerW: 1 }] },
    { ms: 100, gpus: [{ index: 1, utilizationPct: 50, memoryUsedMb: null, powerW: null }] },
    { ms: 200, gpus: [{ index: 0, utilizationPct: 0, memoryUsedMb: 500, powerW: 1 }] }
  ]);
  assert(twoGpus.length === 2 && twoGpus[0].label === 'GPU 1 rose above 10% (compute)' && twoGpus[1].label === 'GPU 0 memory rose >100 MiB above start (model load)', 'several GPUs prefix the label with the GPU index; no memory baseline means no model-load edge');
  const sameInstant = gpu.gpuCues([
    { ms: 0, gpus: [{ index: 1, utilizationPct: 0, memoryUsedMb: null, powerW: null }, { index: 0, utilizationPct: 0, memoryUsedMb: null, powerW: null }] },
    { ms: 100, gpus: [{ index: 1, utilizationPct: 90, memoryUsedMb: null, powerW: null }, { index: 0, utilizationPct: 90, memoryUsedMb: null, powerW: null }] }
  ]);
  assert(sameInstant.map((c) => c.gpuIndex).join() === '0,1', 'simultaneous cues are ordered by GPU index');
  assert(gpu.gpuCues([]).length === 0, 'no samples, no cues');
}

// ---- 6. the shared nearest-frame grab (every branch of media/markerImageGrab.mjs) ----------------------------
{
  const frames = [{ index: 0, captureEpochMs: 0, image: 'frame-00001.png' }, { index: 1, captureEpochMs: 1000 }, null, { index: 2, captureEpochMs: NaN }];
  assert(frameMarkers.resolveMarkerImageGrab.toString() === resolveMarkerImageGrab.toString() && readFileSync(join(root, 'media', 'markerImageGrab.mjs'), 'utf8') === readFileSync(join(root, 'experiments', 'resource-usage-correlation', 'markerImageGrab.mjs'), 'utf8') && frameMarkers.DEFAULT_MARKER_TOLERANCE_MS === DEFAULT_MARKER_TOLERANCE_MS && DEFAULT_MARKER_TOLERANCE_MS === 200, 'frameMarkers.mjs re-exports the one shared grab unchanged');
  let threw = false;
  try { resolveMarkerImageGrab(0, frames, -1); } catch { threw = true; }
  assert(threw, 'a negative tolerance throws');
  const miss = JSON.stringify({ nearestFrameIndex: null, nearestCaptureEpochMs: null, deltaMs: null, admitted: false, imageRef: null });
  assert(JSON.stringify(resolveMarkerImageGrab(NaN, frames)) === miss && JSON.stringify(resolveMarkerImageGrab(0, 'x')) === miss && JSON.stringify(resolveMarkerImageGrab(0, [])) === miss, 'a non-finite instant or no frames is a miss');
  assert(JSON.stringify(resolveMarkerImageGrab(0, [null, { index: 0, captureEpochMs: Infinity }])) === miss, 'only unusable frames is a miss');
  const hit = resolveMarkerImageGrab(150, frames);
  assert(hit.nearestFrameIndex === 0 && hit.deltaMs === 150 && hit.admitted && hit.imageRef === 'frame-00001.png', 'within tolerance the grab is admitted with the image');
  const noImage = resolveMarkerImageGrab(1100, frames);
  assert(noImage.admitted && noImage.imageRef === null, 'an admitted frame without an image has a null imageRef');
  const far = resolveMarkerImageGrab(500, frames);
  assert(far.nearestFrameIndex === 0 && far.deltaMs === 500 && !far.admitted && far.imageRef === null, 'outside tolerance the grab is not admitted and has no image');
  const tie = resolveMarkerImageGrab(500, [{ index: 1, captureEpochMs: 1000 }, { index: 0, captureEpochMs: 0 }, { index: 2, captureEpochMs: 1000 }], 600);
  assert(tie.nearestFrameIndex === 0, 'an exact tie keeps the earlier frame');
  assert(resolveMarkerImageGrab(0, [{ index: 1.5, captureEpochMs: 0 }]).nearestFrameIndex === null, 'a non-integer frame index is reported as null');
}

// ---- 7. agent-cue markers (same grab as a user click) ---------------------------------------------------------
const grab = await markersMod.loadMarkerImageGrab(root);
{
  assert(grab === resolveMarkerImageGrab, 'loadMarkerImageGrab loads the staged media grab');
  const fakeRoot = join(work, 'fake-ext');
  mkdirSync(join(fakeRoot, 'media'), { recursive: true });
  writeFileSync(join(fakeRoot, 'media', 'markerImageGrab.mjs'), 'export const nothing = 1;\n');
  await rejects(() => markersMod.loadMarkerImageGrab(fakeRoot), /does not export resolveMarkerImageGrab/, 'a media module without the grab is rejected');

  assert(markersMod.validateMarkerLabel('  model ready  ') === 'model ready', 'labels are trimmed');
  for (const bad of [undefined, 3, '   ', 'x'.repeat(81)]) {
    await rejects(() => markersMod.validateMarkerLabel(bad), /label must be/, `label ${JSON.stringify(bad)} is rejected`);
  }
  const record = { startMs: 10000, frames: [{ index: 0, tMs: 0, image: 'frame-00001.png' }, { index: 1, tMs: 83, image: 'frame-00002.png' }, { index: 2, tMs: 1000 }], markers: [{ kind: 'user-click' }] };
  const byInstant = markersMod.buildAgentCueMarker(record, { instantMs: 90, label: 'tokens streaming', createdAt: '2026-11-25T00:00:00.000Z' }, grab);
  const userClick = grab(90, record.frames.map((f) => ({ index: f.index, captureEpochMs: f.tMs, image: f.image })), 200);
  assert(JSON.stringify(byInstant.imageGrab) === JSON.stringify({ toleranceMs: 200, ...userClick }), 'an agent cue grabs exactly what a user click at the same instant grabs');
  assert(byInstant.kind === 'agent-cue' && byInstant.id === 'cue-90-2' && byInstant.frameIndex === 1 && byInstant.label === 'tokens streaming' && byInstant.imageGrab.imageRef === 'frame-00002.png', 'the cue carries kind agent-cue, the nearest frame and the image');
  const byFrame = markersMod.buildAgentCueMarker({ frames: record.frames }, { frameIndex: 2, label: 'done', toleranceMs: 0 }, grab);
  assert(byFrame.instantMs === 1000 && byFrame.frameIndex === 2 && byFrame.id === 'cue-1000-1' && byFrame.imageGrab.toleranceMs === 0 && byFrame.imageGrab.imageRef === null && typeof byFrame.createdAt === 'string', 'a frame index cue lands on that frame instant');
  const farCue = markersMod.buildAgentCueMarker(record, { instantMs: 600, label: 'gap' }, grab);
  assert(!farCue.imageGrab.admitted && farCue.imageGrab.nearestFrameIndex === 2 && farCue.imageGrab.deltaMs === 400, 'a cue outside tolerance is recorded but not admitted');
  const oddFrames = { frames: [{ index: 'a', tMs: 0 }] };
  assert(markersMod.buildAgentCueMarker(oddFrames, { frameIndex: 0, label: 'x' }, grab).frameIndex === 0, 'a frame cue keeps its frame index when the grab has none');
  assert(markersMod.buildAgentCueMarker(oddFrames, { instantMs: 0, label: 'x' }, grab).frameIndex === null, 'an instant cue without a grab index has no frame index');
  await rejects(() => markersMod.buildAgentCueMarker({ frames: 'none' }, { instantMs: 0, label: 'x' }, grab), /no frames/, 'a capture without frames rejects a cue');
  await rejects(() => markersMod.buildAgentCueMarker(record, { label: 'x' }, grab), /exactly one/, 'a cue needs an instant or a frame');
  await rejects(() => markersMod.buildAgentCueMarker(record, { instantMs: 1, frameIndex: 1, label: 'x' }, grab), /exactly one/, 'a cue takes an instant or a frame, not both');
  await rejects(() => markersMod.buildAgentCueMarker(record, { frameIndex: 3, label: 'x' }, grab), /between 0 and 2/, 'a frame index outside the capture is rejected');
  await rejects(() => markersMod.buildAgentCueMarker(record, { instantMs: Infinity, label: 'x' }, grab), /finite/, 'a non-finite instant is rejected');

  const lag = gpu.gpuUtilizationLag('WIN');
  const cueMarkers = markersMod.gpuCueMarkers(record, [
    { ms: 10083, edge: 'model-load', gpuIndex: 0, label: 'GPU memory rose >100 MiB above start (model load)', utilizationLag: lag },
    { ms: 11000, edge: 'compute', gpuIndex: 0, label: 'GPU rose above 10% (compute, util lags ~0.45 s)', utilizationLag: lag }
  ], grab, '2026-11-25T00:00:00.000Z');
  assert(cueMarkers.length === 2 && cueMarkers[0].instantMs === 83 && cueMarkers[0].frameIndex === 1 && cueMarkers[1].frameIndex === 2, 'GPU cues map their epoch instant onto the frame axis');
  assert(cueMarkers[0].id === 'cue-83-2' && cueMarkers[1].id === 'cue-1000-3', 'GPU cue ids continue the marker sequence');
  assert(cueMarkers[1].source.kind === 'gpu-edge' && cueMarkers[1].source.edge === 'compute' && cueMarkers[1].source.sampleMs === 11000 && cueMarkers[1].source.utilizationLag.minMs === 450, 'each GPU cue records its edge, sample and the platform lag');
  const noStart = markersMod.gpuCueMarkers({ frames: record.frames }, [{ ms: 83, edge: 'compute', gpuIndex: 0, label: 'c', utilizationLag: null }], grab);
  assert(noStart[0].instantMs === 83 && noStart[0].id === 'cue-83-1', 'a record without startMs maps cues from 0');

  const capDir = join(work, 'append');
  mkdirSync(capDir);
  const capturePath = join(capDir, 'capture.json');
  writeFileSync(capturePath, JSON.stringify({ frames: [] }));
  assert(markersMod.appendCaptureMarker(capturePath, { id: 'a' }) === 1 && markersMod.appendCaptureMarker(capturePath, { id: 'b' }) === 2, 'appendCaptureMarker creates markers[] and appends');
  const text = readFileSync(capturePath, 'utf8');
  assert(text.endsWith('}\n') && text.includes('\n  "markers": [') && JSON.parse(text).markers[1].id === 'b', 'capture.json keeps the 2-space format with a trailing newline');

  // #138: the operator's twins (m-10188-1 / m-10188-2: same kind, instantMs and frameIndex) are stored once.
  const twinA = { id: 'm-10188-1', instantMs: 10187.682409099365, frameIndex: 10, kind: 'user-click', imageGrab: { nearestFrameIndex: 10, deltaMs: 255.68, admitted: false, imageSrc: null } };
  const twinB = { ...twinA, id: 'm-10188-2' };
  assert(markersMod.isTwinMarker(twinA, twinB) && !markersMod.isTwinMarker(twinA, { ...twinB, frameIndex: 11 }) && !markersMod.isTwinMarker(twinA, { ...twinB, instantMs: 10187.7 }) && !markersMod.isTwinMarker(twinA, { ...twinB, kind: 'agent-cue' }), 'isTwinMarker compares kind, instantMs and frameIndex');
  assert(!markersMod.isTwinMarker({ id: 'a' }, { id: 'b' }) && !markersMod.isTwinMarker(null, twinA) && !markersMod.isTwinMarker({ ...twinA, label: 'x' }, { ...twinB, label: 'y' }), 'markers without an instant, or with different labels, are never twins');
  assert(markersMod.appendCaptureMarker(capturePath, twinA) === 3, 'a new user-click marker is appended');
  const beforeTwin = readFileSync(capturePath, 'utf8');
  assert(markersMod.appendCaptureMarker(capturePath, twinB) === 3, 'an exact twin is not appended; the unchanged count is returned');
  assert(readFileSync(capturePath, 'utf8') === beforeTwin, 'capture.json is unchanged by a rejected twin');
  assert(markersMod.appendCaptureMarker(capturePath, { ...twinB, id: 'm-10188-3', frameIndex: 11 }) === 4, 'a marker differing in frameIndex is still appended');
  const stored = JSON.parse(readFileSync(capturePath, 'utf8')).markers[2];
  assert(JSON.stringify(stored) === JSON.stringify(twinA), 'the stored user-click marker keeps its id, fields and imageGrab shape');
}

// ---- 7b. LBA-REQ-115: remove, restore and remove-by-reference --------------------------------------------------
{
  const dir = join(work, 'remove');
  mkdirSync(dir);
  const capturePath = join(dir, 'capture.json');
  const one = { id: 'm-500-1', instantMs: 500, frameIndex: 6, kind: 'user-marker', label: 'dialog shown', imageGrab: { nearestFrameIndex: 6, deltaMs: 0, admitted: true, imageSrc: 'f6.png' } };
  const twin = { ...one, id: 'm-500-2' };
  const legacy = { id: 'm-900-1', instantMs: 900, frameIndex: 11, kind: 'user-click', imageGrab: { nearestFrameIndex: 11, deltaMs: 12, admitted: true, imageSrc: null } };
  const cue = { id: 'cue-90-4', instantMs: 90, frameIndex: 1, kind: 'agent-cue', label: 'tokens' };
  const reset = (markers) => writeFileSync(capturePath, `${JSON.stringify({ fps: 12, frames: [{ index: 0, tMs: 0 }], markers }, null, 2)}\n`);
  const storedMarkers = () => JSON.parse(readFileSync(capturePath, 'utf8')).markers;

  assert(markersMod.sameStoredMarker(one, { ...one, label: 'other', imageGrab: null }) && !markersMod.sameStoredMarker(one, twin), 'the same stored marker is its id, kind, instant and frame');
  assert(!markersMod.sameStoredMarker(one, { ...one, kind: 'user-click' }) && !markersMod.sameStoredMarker(one, { ...one, instantMs: 501 }) && !markersMod.sameStoredMarker(one, { ...one, frameIndex: 7 }) && !markersMod.sameStoredMarker(null, one), 'a different kind, instant or frame is another marker');

  reset([one, twin, legacy]);
  const removed = markersMod.removeCaptureMarker(capturePath, twin);
  assert(removed && removed.index === 1 && JSON.stringify(removed.marker) === JSON.stringify(twin), 'removeCaptureMarker removes one of two twins and returns it with its index');
  const afterRemove = JSON.parse(readFileSync(capturePath, 'utf8'));
  assert(JSON.stringify(afterRemove.markers) === JSON.stringify([one, legacy]) && afterRemove.fps === 12 && afterRemove.frames.length === 1, 'the other twin, the user-click marker and the other fields stay');
  const before = readFileSync(capturePath, 'utf8');
  assert(markersMod.removeCaptureMarker(capturePath, { ...legacy, frameIndex: 12 }) === null && readFileSync(capturePath, 'utf8') === before, 'no match leaves capture.json byte-identical');

  assert(markersMod.restoreCaptureMarker(capturePath, twin, 1) === 1 && JSON.stringify(storedMarkers()) === JSON.stringify([one, twin, legacy]), 'restoreCaptureMarker puts the marker back at its index');
  const restoredText = readFileSync(capturePath, 'utf8');
  assert(markersMod.restoreCaptureMarker(capturePath, twin, 0) === null && readFileSync(capturePath, 'utf8') === restoredText, 'a marker already stored is not restored twice');
  for (const bad of [null, 'm', ['x']]) assert(markersMod.restoreCaptureMarker(capturePath, bad, 0) === null && readFileSync(capturePath, 'utf8') === restoredText, `a non-marker ${JSON.stringify(bad)} is not restored`);
  reset([one]);
  assert(markersMod.restoreCaptureMarker(capturePath, legacy, 9) === 1 && markersMod.restoreCaptureMarker(capturePath, cue, -1) === 2 && markersMod.restoreCaptureMarker(capturePath, twin, 0.5) === 3, 'an index past the end, negative or fractional appends');
  assert(JSON.stringify(storedMarkers()) === JSON.stringify([one, legacy, cue, twin]), 'the appended markers keep their order');
  reset([one, legacy]);
  assert(markersMod.restoreCaptureMarker(capturePath, cue, 0) === 0 && storedMarkers()[0].id === 'cue-90-4', 'index 0 restores at the front');

  reset([one, twin, legacy, cue]);
  const many = markersMod.removeCaptureMarkersAt(capturePath, [3, 1, 1, 7, -1, 0.5]);
  assert(JSON.stringify(many.map((r) => r.index)) === '[1,3]' && many[0].marker.id === 'm-500-2' && many[1].marker.id === 'cue-90-4', 'removeCaptureMarkersAt removes each valid index once, in stored order');
  assert(JSON.stringify(storedMarkers()) === JSON.stringify([one, legacy]), 'the markers that were not chosen stay');
  const keep = readFileSync(capturePath, 'utf8');
  assert(markersMod.removeCaptureMarkersAt(capturePath, [5, -2]).length === 0 && readFileSync(capturePath, 'utf8') === keep, 'no valid index writes nothing');
  // indexes chosen from a list that is no longer the stored one may name other markers: nothing is removed
  let stale;
  try { markersMod.removeCaptureMarkersAt(capturePath, [1], [legacy, one]); } catch (err) { stale = err; }
  assert(/changed after they were listed, so none was removed/.test(String(stale?.message)) && readFileSync(capturePath, 'utf8') === keep, `a stale list removes nothing and is refused (got ${String(stale?.message)})`);
  assert(markersMod.removeCaptureMarkersAt(capturePath, [1], [one, legacy]).map((r) => r.marker.id).join() === legacy.id && JSON.stringify(storedMarkers()) === JSON.stringify([one]), 'the list still stored is removed from');

  reset([one, twin, legacy]);
  const byIndex = markersMod.removeCaptureMarkerByRef(capturePath, { markerIndex: 2 });
  assert(byIndex.index === 2 && byIndex.marker.id === 'm-900-1' && byIndex.remaining === 2 && storedMarkers().length === 2, 'removeCaptureMarkerByRef removes by index and reports the count left');
  const byId = markersMod.removeCaptureMarkerByRef(capturePath, { id: 'm-500-2' });
  assert(byId.index === 1 && byId.marker.id === 'm-500-2' && byId.remaining === 1 && JSON.stringify(storedMarkers()) === JSON.stringify([one]), 'removeCaptureMarkerByRef removes by a unique id');
  reset([one, { ...legacy, id: 'm-500-1' }]);
  const shared = readFileSync(capturePath, 'utf8');
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, { id: 'm-500-1' }), /id "m-500-1" is held by markers 0, 1; give markerIndex instead/, 'an id two markers share is refused');
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, { id: 'nope' }), /no marker has id "nope"; the capture has 2 marker\(s\): index 0 id "/, 'an unknown id is refused with the ids the capture holds');
  reset([]);
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, { id: 'nope' }), /no marker has id "nope"; the capture has 0 marker\(s\)\. Add a marker first/, 'an unknown id on a capture without markers names the empty list');
  reset([one, { ...legacy, id: 'm-500-1' }]);
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, { markerIndex: 2 }), /markerIndex 2 is out of range: the capture has 2 marker\(s\)/, 'an index past the end is refused');
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, { markerIndex: -1 }), /out of range/, 'a negative index is refused');
  await rejects(() => markersMod.removeCaptureMarkerByRef(capturePath, {}), /give a marker id or a markerIndex/, 'no reference is refused');
  assert(readFileSync(capturePath, 'utf8') === shared, 'a refused removal writes nothing');
}

// ---- 8. capture directory resolution -------------------------------------------------------------------------
function makeCapture(rootDir, record, { meta = true, uuid = randomUUID() } = {}) {
  const dir = join(rootDir, `run-${uuid}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'capture.json'), `${JSON.stringify(record, null, 2)}\n`);
  if (meta) writeFileSync(join(dir, 'capture-meta.json'), '{}');
  return { dir, uuid };
}
{
  const capRoot = join(work, 'captures');
  mkdirSync(capRoot);
  await rejects(() => markersMod.resolveCaptureDir(''), /no capture root/, 'an unset capture root is rejected');
  await rejects(() => markersMod.resolveCaptureDir(join(work, 'nope')), /no capture root/, 'a missing capture root is rejected');
  await rejects(() => markersMod.resolveCaptureDir(capRoot), /no assembled capture/, 'an empty capture root has no latest capture');
  const older = makeCapture(capRoot, { frames: [] }, { uuid: '00000000-0000-4000-8000-000000000001' });
  const newer = makeCapture(capRoot, { frames: [] }, { meta: false, uuid: '00000000-0000-4000-8000-000000000002' });
  utimesSync(join(older.dir, 'capture-meta.json'), 1000, 1000);
  utimesSync(join(newer.dir, 'capture.json'), 2000, 2000);
  mkdirSync(join(capRoot, `run-${randomUUID()}`));
  mkdirSync(join(capRoot, 'not-a-run'));
  symlinkSync(older.dir, join(capRoot, `run-${randomUUID()}`));
  assert(markersMod.resolveCaptureDir(capRoot).runId === newer.uuid && markersMod.resolveCaptureDir(capRoot, 'latest').runId === newer.uuid, 'latest picks the newest capture (capture.json time when there is no meta)');
  utimesSync(join(older.dir, 'capture-meta.json'), 2000, 2000);
  assert(markersMod.resolveCaptureDir(capRoot).runId === newer.uuid, 'a time tie picks the later run name deterministically');
  const explicit = markersMod.resolveCaptureDir(capRoot, older.uuid.toUpperCase());
  assert(explicit.runId === older.uuid && explicit.dir.endsWith(`run-${older.uuid}`), 'an explicit run id resolves case-insensitively');
  await rejects(() => markersMod.resolveCaptureDir(capRoot, randomUUID()), /not found/, 'an unknown run id is rejected');
  assert(markersMod.captureIdOf(older.dir) === older.uuid && markersMod.captureIdOf(join(work, 'plain-dir')) === 'plain-dir', 'captureIdOf is the run uuid, else the directory name');
  const listed = markersMod.listCaptureDirs(capRoot);
  assert(listed.length === 2 && listed[0].runId === newer.uuid && listed[1].runId === older.uuid && listed[1].dir.endsWith(`run-${older.uuid}`), 'listCaptureDirs lists the real captures, latest first');
  assert(markersMod.listCaptureDirs(join(work, 'nope')).length === 0 && markersMod.listCaptureDirs('').length === 0, 'listCaptureDirs of a missing root is empty');
}

// ---- 9. clip planning + export (slice 1) ---------------------------------------------------------------------
function png(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}
function clipCapture(rootDir, { frames = 5, tMs = (i) => i * 1000, fps = 1, markers, screen = null, width = 65, height = 49 } = {}) {
  const record = {
    fps,
    startMs: 50000,
    screen,
    frames: Array.from({ length: frames }, (_, i) => ({ index: i, tMs: tMs(i), image: `frame-${String(i + 1).padStart(5, '0')}.png` })),
    markers: markers ?? []
  };
  const cap = makeCapture(rootDir, record);
  record.frames.forEach((f) => writeFileSync(join(cap.dir, f.image), png(width, height)));
  return { ...cap, record };
}
const click = (frameIndex, admitted = true, extra = {}) => ({ id: `m-${frameIndex}`, kind: 'user-click', instantMs: frameIndex * 1000 + 20, frameIndex, imageGrab: { nearestFrameIndex: frameIndex, deltaMs: 20, admitted, imageSrc: 'data:' }, ...extra });
{
  const clipRoot = join(work, 'clip-captures');
  mkdirSync(clipRoot);
  const cap = clipCapture(clipRoot, {
    markers: [click(0), { ...click(3), id: 'late', kind: 'agent-cue', label: 'end', imageGrab: { toleranceMs: 150, nearestFrameIndex: 3, deltaMs: 20, admitted: true } }, click(1)]
  });
  assert(JSON.stringify(clip.readPngSize(join(cap.dir, 'frame-00001.png'))) === JSON.stringify({ width: 65, height: 49 }), 'readPngSize reads the IHDR size');
  writeFileSync(join(cap.dir, 'not-png.png'), Buffer.alloc(40));
  await rejects(() => clip.readPngSize(join(cap.dir, 'not-png.png')), /not a PNG frame/, 'a non-PNG frame is rejected');

  const latest = clip.planClip(cap.record, cap.dir);
  assert(latest.selection === 'latest-markers' && latest.from === 1 && latest.to === 3, 'the default clip spans the latest two markers, in frame order');
  assert(latest.markers[0].role === 'start' && latest.markers[0].markerIndex === 2 && latest.markers[1].markerIndex === 1 && latest.markers[1].label === 'end', 'latest markers out of order are swapped into start/end');
  assert(latest.markers[1].imageGrab.toleranceMs === 150 && latest.markers[0].imageGrab.toleranceMs === 200 && latest.markers[0].imageGrab.deltaMs === 20 && latest.markers[0].imageGrab.admitted === true, 'the receipt reports each marker tolerance (click default 200 ms), deltaMs and admitted');
  assert(latest.markers[0].frameSource === 'imageGrab.nearestFrameIndex' && latest.captureId === cap.uuid, 'an admitted marker uses imageGrab.nearestFrameIndex');
  assert(latest.crop.width === 64 && latest.crop.height === 48 && latest.crop.mode === 'full' && latest.crop.frameWidth === 65, 'odd frame dimensions are trimmed to even');
  assert(JSON.stringify(latest.durationsMs) === '[1000,1000,1000]' && latest.realDurationMs === 3000 && latest.outputFps === 1, 'slow desktop frames are held for their real interval; the last for 1/fps');

  // #138: the operator's capture stored every click twice; the default clip skips the exact twins.
  const twin = (frameIndex, seq, instantMs) => ({ id: `m-${Math.round(instantMs)}-${seq}`, kind: 'user-click', instantMs, frameIndex, imageGrab: { nearestFrameIndex: frameIndex, deltaMs: 255.68, admitted: false, imageSrc: null } });
  const doubled = { ...cap.record, markers: [twin(1, 1, 1255.68), twin(1, 2, 1255.68), twin(3, 3, 3141.18), twin(3, 4, 3141.18)] };
  const dedup = clip.planClip(doubled, cap.dir);
  assert(dedup.selection === 'latest-markers' && dedup.from === 1 && dedup.to === 3, `the default clip skips exact twins (got ${dedup.from}-${dedup.to})`);
  assert(dedup.markers[0].markerIndex === 0 && dedup.markers[0].id === 'm-1256-1' && dedup.markers[1].markerIndex === 2 && dedup.markers[1].id === 'm-3141-3', 'the first of each twin pair is used');
  const doubledTail = { ...cap.record, markers: [click(0), click(2), twin(4, 3, 4020), twin(4, 4, 4020)] };
  const tail = clip.planClip(doubledTail, cap.dir);
  assert(tail.from === 2 && tail.to === 4 && tail.markers[1].markerIndex === 2, 'a twin pair at the end pairs with the previous distinct marker');
  assert(clip.planClip(doubled, cap.dir, { fromMarker: 0, toMarker: 1 }).from === 1, 'explicit marker indices are honoured as given');
  await rejects(() => clip.planClip({ ...cap.record, markers: [twin(1, 1, 1255.68), twin(1, 2, 1255.68)] }, cap.dir), /has 1 marker\(s\) \(plus 1 exact twin\(s\)\)/, 'a twin pair alone is one marker, not a clip');

  const byIndex = clip.planClip(cap.record, cap.dir, { fromMarker: 0, toMarker: 'late', crop: { x: 1, y: 2, w: 31, h: 20 } });
  assert(byIndex.selection === 'markers' && byIndex.from === 0 && byIndex.to === 3 && byIndex.markers[1].id === 'late', 'markers can be given by index or id');
  assert(byIndex.crop.mode === 'rect' && byIndex.crop.width === 30 && byIndex.crop.x === 1, 'a crop rectangle is validated and trimmed to even');
  const byFrames = clip.planClip(cap.record, cap.dir, { fromFrame: 2, toFrame: 2 });
  assert(byFrames.selection === 'frames' && byFrames.markers === null && byFrames.images.length === 1 && byFrames.realDurationMs === 1000, 'a single frame is a valid 1-frame clip');

  const rejectsPlan = (record, options, pattern, msg, dir = cap.dir) => rejects(() => clip.planClip(record, dir, options), pattern, msg);
  await rejectsPlan({ ...cap.record, frames: 'x' }, {}, /no frames/, 'a capture without frames has no clip');
  await rejectsPlan({ ...cap.record, markers: undefined }, {}, /0 marker\(s\)/, 'the default needs two markers');
  await rejectsPlan(cap.record, { fromMarker: 0, toFrame: 1 }, /not both/, 'markers and frames are exclusive');
  await rejectsPlan(cap.record, { monitor: 0, crop: { x: 0, y: 0, w: 2, h: 2 } }, /monitor or a crop/, 'monitor and crop are exclusive');
  await rejectsPlan(cap.record, { fromFrame: 1 }, /both a start and an end frame/, 'a frame range needs both ends');
  await rejectsPlan(cap.record, { toMarker: 1 }, /both a start and an end marker/, 'a marker range needs both ends');
  await rejectsPlan(cap.record, { fromMarker: 0, toMarker: 9 }, /not in capture/, 'a marker index outside the capture is rejected');
  await rejectsPlan(cap.record, { fromMarker: 'nope', toMarker: 0 }, /not in capture/, 'an unknown marker id is rejected');
  const foreign = { ...cap.record, markers: [click(0, true, { captureId: 'other-capture' }), click(1, true, { runId: cap.uuid })] };
  await rejectsPlan(foreign, { fromMarker: 0, toMarker: 1 }, /belongs to capture other-capture/, 'a marker from another capture is rejected');
  assert(clip.planClip(foreign, cap.dir, { fromMarker: 1, toMarker: 1 }).from === 1, 'a marker stamped with this capture id is accepted');
  await rejectsPlan(cap.record, { fromMarker: 1, toMarker: 0 }, /end \(frame 0\) is before the start \(frame 3\)/, 'an end before the start is rejected');
  await rejectsPlan(cap.record, { fromFrame: 3, toFrame: 1 }, /before the start/, 'an end frame before the start frame is rejected');
  await rejectsPlan(cap.record, { fromFrame: 0, toFrame: 5 }, /end frame 5 is not a frame/, 'a frame outside the capture is rejected');
  const notAdmitted = { ...cap.record, markers: [click(0, false, { frameIndex: 2 }), { kind: 7, id: 3, label: 4, instantMs: 'x', frameIndex: 4, imageGrab: null }] };
  const fallback = clip.planClip(notAdmitted, cap.dir);
  assert(fallback.from === 2 && fallback.markers[0].frameSource === 'frameIndex' && fallback.markers[0].imageGrab.admitted === false && fallback.markers[0].imageGrab.nearestFrameIndex === 0, 'a marker not admitted falls back to its frameIndex and reports admitted false');
  assert(fallback.markers[1].id === null && fallback.markers[1].kind === null && !('label' in fallback.markers[1]) && fallback.markers[1].instantMs === null && fallback.markers[1].imageGrab.deltaMs === null && fallback.markers[1].imageGrab.nearestFrameIndex === null, 'malformed marker fields are reported as null');
  await rejectsPlan({ ...cap.record, markers: [click(0), { kind: 'user-click', imageGrab: { admitted: false } }] }, {}, /marker 1 has no frame index/, 'a marker without any frame index is rejected');
  await rejectsPlan({ ...cap.record, frames: [{ index: 0, tMs: 0 }] }, { fromFrame: 0, toFrame: 0 }, /frame 0 image is missing/, 'a frame without an image is rejected');
  await rejectsPlan({ ...cap.record, frames: [{ index: 0, tMs: 0, image: '../frame-00001.png' }] }, { fromFrame: 0, toFrame: 0 }, /image is missing/, 'a frame image outside the capture is rejected');
  await rejectsPlan({ ...cap.record, frames: [{ index: 0, tMs: 0, image: 'gone.png' }] }, { fromFrame: 0, toFrame: 0 }, /image is missing/, 'a deleted frame image is rejected');
  await rejectsPlan(cap.record, { fromFrame: 0, toFrame: 0, crop: { x: 40, y: 0, w: 30, h: 10 } }, /outside the 65x49 frame/, 'a crop outside the frame is rejected');
  await rejectsPlan(cap.record, { fromFrame: 0, toFrame: 0, crop: { x: 0, y: 0, w: 1.5, h: 10 } }, /outside/, 'a non-integer crop is rejected');
  await rejectsPlan(cap.record, { fromFrame: 0, toFrame: 0, crop: { x: 0, y: 0, w: 1, h: 10 } }, /too small/, 'a crop under 2x2 is rejected');
  await rejectsPlan(cap.record, { fromFrame: 0, toFrame: 0, monitor: 0 }, /records no monitor 0/, 'a monitor crop needs a recorded screen layout');
  await rejectsPlan({ ...cap.record, screen: { width: 65, height: 49, monitors: 'x' } }, { fromFrame: 0, toFrame: 0, monitor: 0 }, /no monitor 0/, 'a malformed monitor layout is rejected');
  const monitorPlan = clip.planClip({ ...cap.record, screen: { monitors: [{ x: 0, y: 0, width: 32, height: 49 }, { x: 32, y: 0, width: 33, height: 49 }] } }, cap.dir, { fromFrame: 0, toFrame: 0, monitor: 1 });
  assert(monitorPlan.crop.mode === 'monitor' && monitorPlan.crop.monitor === 1 && monitorPlan.crop.x === 32 && monitorPlan.crop.width === 32 && monitorPlan.crop.height === 48, 'a recorded monitor crops to that monitor');

  const fast = { ...cap.record, fps: 'x', frames: [{ index: 0, tMs: 0, image: 'frame-00001.png' }, { index: 1, tMs: 'bad', image: 'frame-00002.png' }, { index: 2, tMs: 50, image: 'frame-00003.png' }, { index: 3, tMs: 40, image: 'frame-00004.png' }] };
  const fastPlan = clip.planClip(fast, cap.dir, { fromFrame: 0, toFrame: 3 });
  assert(fastPlan.captureFps === 12 && fastPlan.outputFps === 12 && fastPlan.durationsMs[0] === 1000 / 12 && fastPlan.durationsMs[2] === 0, 'a missing fps defaults to 12; unusable gaps fall back to one frame, negative gaps to 0');
  const slow = clip.planClip({ ...cap.record, fps: 0.5 }, cap.dir, { fromFrame: 4, toFrame: 4 });
  assert(slow.outputFps === 1 && slow.realDurationMs === 2000, 'a sub-1 fps capture encodes at 1 fps and holds the last frame for its interval');

  const list = clip.concatList({ images: ["it's.png", 'b.png'], durationsMs: [1000, 83.3333333] });
  assert(list === "ffconcat version 1.0\nfile '../it'\\''s.png'\nduration 1.000000\nfile '../b.png'\nduration 0.083333\nfile '../b.png'\n", `concatList quotes names, keeps real durations and repeats the last file: ${list}`);
  const args = clip.clipFfmpegArgs(latest, 'list.ffconcat', 'out.mp4');
  assert(args.join(' ') === '-nostdin -hide_banner -loglevel error -y -f concat -safe 0 -i list.ffconcat -vf crop=64:48:0:0,fps=1 -c:v libx264 -pix_fmt yuv420p -movflags +faststart -t 3.000 out.mp4', `ffmpeg argv is H.264 yuv420p capped at the real duration: ${args.join(' ')}`);

  // export with an injected ffmpeg runner
  const ran = [];
  let listText = '';
  const fakeFfmpeg = async (command, argv) => {
    ran.push([command, ...argv]);
    if (argv.includes('-version')) return { stdout: 'ffmpeg version 8', stderr: '' };
    listText = readFileSync(argv[argv.indexOf('-i') + 1], 'utf8');
    writeFileSync(argv.at(-1), Buffer.from('fake-mp4-bytes'));
    return { stdout: '', stderr: '' };
  };
  const receipt = await clip.exportCaptureClip(cap.dir, {}, { ffmpeg: '/opt/ffmpeg', run: fakeFfmpeg, now: () => new Date('2026-11-25T09:00:00Z') });
  assert(receipt.schema === 'labview-benchmark-actor/capture-clip@v1' && receipt.captureId === cap.uuid && receipt.clip.file === 'clips/clip-1-3.mp4', 'the clip is written inside the capture directory');
  assert(receipt.clip.sha256 === createHash('sha256').update('fake-mp4-bytes').digest('hex') && receipt.clip.sizeBytes === 14, 'the receipt carries the clip SHA-256 and byte size');
  assert(receipt.frameRange.from === 1 && receipt.frameRange.to === 3 && receipt.frameRange.count === 3 && receipt.timing.mode === 'real-interval' && receipt.clip.durationMs === 3000 && receipt.createdAt === '2026-11-25T09:00:00.000Z', 'the receipt carries the inclusive frame range, real-time timing and duration');
  assert(receipt.markers.length === 2 && receipt.markers.every((m) => 'toleranceMs' in m.imageGrab && 'deltaMs' in m.imageGrab && 'admitted' in m.imageGrab) && typeof receipt.markers[0].instantMs === 'number', 'the receipt carries both marker instants, toleranceMs, deltaMs and admitted');
  assert(!JSON.stringify(receipt).includes('data:') && !('pixels' in receipt), 'the receipt holds metadata only, never pixels');
  assert(ran[0].join(' ') === '/opt/ffmpeg -hide_banner -version' && ran[1].includes('libx264'), 'ffmpeg is probed, then run with an argument array');
  assert(listText.split('\n').filter((l) => l.startsWith('file ')).length === 4 && listText.includes("file '../frame-00002.png'"), 'the concat list references the capture frames in place');
  assert(!existsSync(join(cap.dir, 'clips', 'clip-1-3.ffconcat')), 'the concat list is removed after encoding');
  assert(JSON.stringify(JSON.parse(readFileSync(join(cap.dir, 'clips', 'clip-1-3.json'), 'utf8'))) === JSON.stringify(receipt), 'the receipt JSON is written next to the clip');
  const defaultNow = await clip.exportCaptureClip(cap.dir, { fromFrame: 0, toFrame: 0 }, { ffmpeg: 'ffmpeg', run: fakeFfmpeg });
  assert(Number.isFinite(Date.parse(defaultNow.createdAt)) && defaultNow.clip.file === 'clips/clip-0-0.mp4', 'createdAt defaults to now');

  const enoent = async () => { throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }); };
  await rejects(() => clip.exportCaptureClip(cap.dir, {}, { ffmpeg: null }), /labviewBenchmarkActor\.ffmpegPath/, 'no ffmpeg names the setting');
  const missing = await rejects(() => clip.exportCaptureClip(cap.dir, {}, { ffmpeg: 'ffmpeg', run: enoent }), /ffmpeg was not found.*labviewBenchmarkActor\.ffmpegPath/, 'a missing ffmpeg names the setting');
  assert(missing instanceof clip.ClipError, 'a missing ffmpeg is a ClipError');
  await rejects(() => clip.exportCaptureClip(cap.dir, {}, { ffmpeg: 'ffmpeg', run: async () => { throw new Error('EACCES'); } }), /not runnable: EACCES/, 'an unrunnable ffmpeg is reported');
  const encodeFail = (stderr) => async (command, argv) => {
    if (argv.includes('-version')) return { stdout: '', stderr: '' };
    throw Object.assign(new Error('exit 1'), stderr === undefined ? {} : { stderr });
  };
  await rejects(() => clip.exportCaptureClip(cap.dir, {}, { ffmpeg: 'ffmpeg', run: encodeFail('frame=1\nUnknown encoder libx264\n') }), /failed to encode the clip: Unknown encoder libx264$/, 'an encode failure reports ffmpeg stderr last line');
  await rejects(() => clip.exportCaptureClip(cap.dir, {}, { ffmpeg: 'ffmpeg', run: encodeFail(undefined) }), /failed to encode the clip: exit 1$/, 'an encode failure without stderr reports the error');
  assert(!existsSync(join(cap.dir, 'clips', 'clip-1-3.ffconcat')), 'the concat list is removed after a failed encode');
  await rejects(() => clip.exportCaptureClip(join(work, 'nope'), {}, { ffmpeg: 'ffmpeg' }), /holds no capture\.json/, 'a directory without capture.json is rejected');

  // real execFile runner (node stands in for ffmpeg)
  const okRun = await clip.execFileRunner(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert(okRun.stdout === 'ok', 'execFileRunner runs an argument array');
  const failed = await rejects(() => clip.execFileRunner(process.execPath, ['-e', 'process.stderr.write("bad frame");process.exit(3)']), /Command failed/, 'execFileRunner rejects a failing command');
  assert(failed.stderr === 'bad frame', 'execFileRunner keeps the stderr of a failure');
  assert(clip.clipFfmpegCommand(' /x/ffmpeg ', {}) === '/x/ffmpeg' && clip.clipFfmpegCommand('  ', { LBA_FFMPEG_PATH: '/env/ffmpeg' }) === '/env/ffmpeg' && clip.clipFfmpegCommand(undefined, {}) === 'ffmpeg', 'ffmpeg resolution: explicit, LBA_FFMPEG_PATH, then PATH');
  assert(typeof clip.clipFfmpegCommand() === 'string', 'clipFfmpegCommand reads process.env by default');

  // CLI
  const parsed = clip.parseClipArgs(['--dir', cap.dir, '--ffmpeg', 'ff', '--from-marker', '0', '--to-marker', 'late', '--crop', '0, 0, 8, 8']);
  assert(parsed.dir === cap.dir && parsed.ffmpeg === 'ff' && parsed.options.fromMarker === 0 && parsed.options.toMarker === 'late' && parsed.options.crop.w === 8, 'parseClipArgs reads markers, crop, dir and ffmpeg');
  const framesParsed = clip.parseClipArgs(['--from-frame', '1', '--to-frame', '2', '--monitor', '0']);
  assert(framesParsed.options.fromFrame === 1 && framesParsed.options.toFrame === 2 && framesParsed.options.monitor === 0, 'parseClipArgs reads frames and monitor');
  for (const [argv, pattern] of [[['--dir'], /--dir needs a value/], [['--ffmpeg'], /--ffmpeg needs/], [['--from-marker'], /marker index or id/], [['--to-frame', '-1'], /non-negative integer/], [['--monitor'], /non-negative integer/], [['--crop', '1,2,3'], /x,y,w,h/], [['--crop'], /x,y,w,h/], [['--bogus'], /unknown option/]]) {
    await rejects(() => clip.parseClipArgs(argv), pattern, `parseClipArgs rejects ${argv.join(' ')}`);
  }
  const io = () => { const o = { out: [], err: [] }; return { o, io: { out: (t) => o.out.push(t), err: (t) => o.err.push(t) } }; };
  let r = io();
  assert(await clip.runClipCli(['--help'], r.io) === 0 && /usage: node out\/captureClip\.js/.test(r.o.out[0]), 'the CLI prints usage');
  r = io();
  assert(await clip.runClipCli(['-h'], r.io) === 0, 'the CLI accepts -h');
  r = io();
  assert(await clip.runClipCli([], r.io) === 2 && /--dir <captureDir> is required/.test(r.o.err[0]), 'the CLI requires --dir');
  r = io();
  assert(await clip.runClipCli(['--dir', cap.dir, '--from-frame', '0', '--to-frame', '1'], r.io, { run: fakeFfmpeg }) === 0 && JSON.parse(r.o.out[0]).clip.file === 'clips/clip-0-1.mp4', 'the CLI prints the receipt JSON');
  const brokenDir = join(clipRoot, 'broken');
  mkdirSync(brokenDir);
  writeFileSync(join(brokenDir, 'capture.json'), '{');
  r = io();
  assert(await clip.runClipCli(['--dir', brokenDir], r.io) === 1 && /^export-clip: /.test(r.o.err[0]), 'an unexpected failure exits 1');
  const child = spawn(process.execPath, [join(root, 'out', 'captureClip.js'), '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let childOut = '';
  child.stdout.on('data', (d) => { childOut += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert(code === 0 && /usage:/.test(childOut), 'node out/captureClip.js --help runs as a CLI');
  const badChild = spawn(process.execPath, [join(root, 'out', 'captureClip.js'), '--dir', join(work, 'nope')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const badCode = await new Promise((resolve) => badChild.on('close', resolve));
  assert(badCode === 2, 'the CLI exits 2 for a rejected clip');
}

// ---- 10. MCP tools (opt-in, metadata only) --------------------------------------------------------------------
{
  const fake = (text) => async () => ({ content: [{ type: 'text', text }] });
  const seen = [];
  const deps = {
    serverVersion: '1',
    getHostCapabilities: fake('caps'),
    getBenchmarkSeries: async (args) => { seen.push(args); return { content: [{ type: 'text', text: 'series' }] }; },
    pollCoordinationBus: fake('poll'),
    postCoordinationNote: fake('note'),
    exportCaptureClip: async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
    addCaptureMarker: async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
    removeCaptureMarker: async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] })
  };
  const call = (name, args, d = deps) => core.handleBenchmarkActorMcpMessage({ id: 1, method: 'tools/call', params: { name, arguments: args } }, d);
  const list = await core.handleBenchmarkActorMcpMessage({ id: 1, method: 'tools/list' }, deps);
  const tools = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  assert(tools.export_capture_clip && tools.add_capture_marker, 'tools/list publishes export_capture_clip and add_capture_marker');
  assert(!core.OLLAMA_DEFAULT_TOOLS.has('export_capture_clip') && !core.OLLAMA_DEFAULT_TOOLS.has('add_capture_marker'), 'the new capture tools are opt-in (not in OLLAMA_DEFAULT_TOOLS)');
  assert(tools.add_capture_marker.inputSchema.properties.label.maxLength === 80 && tools.get_benchmark_series.inputSchema.properties.runId, 'schemas carry the label limit and the series runId');
  const removeSchema = tools.remove_capture_marker && tools.remove_capture_marker.inputSchema;
  assert(removeSchema && removeSchema.additionalProperties === false && removeSchema.properties.id.minLength === 1 && removeSchema.properties.markerIndex.minimum === 0 && removeSchema.properties.markerIndex.type === 'integer' && !core.OLLAMA_DEFAULT_TOOLS.has('remove_capture_marker'), 'LBA-REQ-115: remove_capture_marker is listed, opt-in, with id and markerIndex');

  await call('get_benchmark_series', undefined);
  await call('get_benchmark_series', { runId: 'latest' });
  assert(seen[0] === undefined && seen[1].runId === 'latest', 'get_benchmark_series passes a runId only when given');
  const clipCall = await call('export_capture_clip', { runId: '00000000-0000-4000-8000-000000000001', fromMarker: 0, toMarker: 1, crop: { x: 0, y: 0, w: 2, h: 2 } });
  assert(JSON.parse(clipCall.result.content[0].text).crop.w === 2, 'export_capture_clip forwards validated arguments');
  const frameCall = await call('export_capture_clip', { fromFrame: 0, toFrame: 3, monitor: 1 });
  assert(JSON.parse(frameCall.result.content[0].text).monitor === 1, 'export_capture_clip forwards frames and monitor');
  const markerCall = await call('add_capture_marker', { runId: 'latest', instantMs: 12.5, label: ' model ready ' });
  assert(JSON.stringify(JSON.parse(markerCall.result.content[0].text)) === JSON.stringify({ label: 'model ready', runId: 'latest', instantMs: 12.5 }), 'add_capture_marker forwards a trimmed label and the instant');
  const frameMarker = await call('add_capture_marker', { frameIndex: 2, label: 'x' });
  assert(JSON.parse(frameMarker.result.content[0].text).frameIndex === 2, 'add_capture_marker forwards a frame index');
  const removeById = await call('remove_capture_marker', { runId: 'latest', id: 'm-500-2' });
  assert(JSON.stringify(JSON.parse(removeById.result.content[0].text)) === JSON.stringify({ runId: 'latest', id: 'm-500-2' }), 'remove_capture_marker forwards the run and the id');
  const removeByIndex = await call('remove_capture_marker', { markerIndex: 0 });
  assert(JSON.stringify(JSON.parse(removeByIndex.result.content[0].text)) === JSON.stringify({ markerIndex: 0 }), 'remove_capture_marker forwards an index (0 included)');
  for (const [name, args, pattern] of [
    ['get_benchmark_series', { runId: '../etc' }, /runId/],
    ['get_benchmark_series', [], /arguments must be an object/],
    ['export_capture_clip', 'x', /arguments must be an object/],
    ['export_capture_clip', { path: '/etc' }, /unknown argument "path"/],
    ['export_capture_clip', { fromFrame: -1 }, /fromFrame/],
    ['export_capture_clip', { toMarker: 1.5 }, /toMarker/],
    ['export_capture_clip', { crop: { x: 0, y: 0, w: 0, h: 2 } }, /"w" must be an integer >= 1/],
    ['export_capture_clip', { crop: { x: 0, y: 0, w: 2 } }, /crop" needs integer/],
    ['export_capture_clip', { crop: { x: 0, y: 0, w: 2, h: 2, z: 1 } }, /unknown argument "z"/],
    ['add_capture_marker', { instantMs: 1 }, /label/],
    ['add_capture_marker', { instantMs: 1, label: '  ' }, /label/],
    ['add_capture_marker', { instantMs: 1, label: 'x'.repeat(81) }, /label/],
    ['add_capture_marker', { instantMs: '1', label: 'x' }, /instantMs/],
    ['add_capture_marker', { label: 'x' }, /exactly one/],
    ['add_capture_marker', { instantMs: 1, frameIndex: 1, label: 'x' }, /exactly one/],
    ['add_capture_marker', { instantMs: -5, label: 'x' }, /"instantMs" must be 0 or greater \(ms since frame 0\): -5 lies before frame 0/],
    ['add_capture_marker', { kind: 'user-click', instantMs: 1, label: 'x' }, /unknown argument "kind"/],
    ['remove_capture_marker', undefined, /exactly one of "id" or "markerIndex"/],
    ['remove_capture_marker', {}, /exactly one of "id" or "markerIndex"/],
    ['remove_capture_marker', { id: 'a', markerIndex: 0 }, /exactly one of "id" or "markerIndex"/],
    ['remove_capture_marker', { id: '' }, /"id" must be a non-empty string/],
    ['remove_capture_marker', { id: 7 }, /"id" must be a non-empty string/],
    ['remove_capture_marker', { markerIndex: -1 }, /"markerIndex" must be an integer >= 0/],
    ['remove_capture_marker', { markerIndex: 1.5 }, /"markerIndex" must be an integer >= 0/],
    ['remove_capture_marker', { markerIndex: '0' }, /"markerIndex" must be an integer >= 0/],
    ['remove_capture_marker', { runId: '../etc', id: 'a' }, /runId/],
    ['remove_capture_marker', { id: 'a', label: 'x' }, /unknown argument "label"/],
    ['remove_capture_marker', ['a'], /arguments must be an object/]
  ]) {
    const res = await call(name, args);
    assert(!res.error && res.result && res.result.isError === true && pattern.test(res.result.content[0].text), `${name} ${JSON.stringify(args)} -> an isError tool result: ${res.result && res.result.content[0].text}`);
  }
  const bare = { ...deps, exportCaptureClip: undefined, addCaptureMarker: undefined, removeCaptureMarker: undefined };
  const unavailable = await call('export_capture_clip', {}, bare);
  const unavailableMarker = await call('add_capture_marker', { instantMs: 0, label: 'x' }, bare);
  assert(unavailable.result.isError && /capture tools are not available/.test(unavailable.result.content[0].text) && unavailableMarker.result.isError, 'servers without capture deps answer with a tool error');
  const unavailableRemove = await call('remove_capture_marker', { id: 'a' }, bare);
  assert(unavailableRemove.result.isError && /capture tools are not available/.test(unavailableRemove.result.content[0].text), 'remove_capture_marker without the capture deps is a tool error');
}

// ---- 11. MCP runner deps over a capture root -----------------------------------------------------------------
{
  const capRoot = join(work, 'mcp-captures');
  mkdirSync(capRoot);
  const old = makeCapture(capRoot, { startMs: 1, frames: [{ index: 0, tMs: 0, image: 'frame-00001.png' }] });
  const series = runner.captureGpuSeries(capRoot, old.uuid);
  assert(series.runId === old.uuid && series.gpu.available === false && /predates GPU sampling/.test(series.gpu.reason), 'a capture without GPU samples reports why (no zeros)');
  const samples = Array.from({ length: 2500 }, (_, i) => ({ tMs: i, ms: 1000 + i, gpus: [] }));
  const withGpu = makeCapture(capRoot, { startMs: 1000, frames: [], gpu: { available: true, gpus: [{ index: 0, name: 'g' }], samples } });
  const strided = runner.captureGpuSeries(capRoot, withGpu.uuid);
  assert(strided.gpu.sampleStride === 3 && strided.gpu.samples.length === 834 && strided.gpu.samples[1].tMs === 3 && strided.startMs === 1000, 'get_benchmark_series strides a long GPU series to at most 1000 samples');
  const odd = makeCapture(capRoot, { frames: [], gpu: { available: false, reason: 'nvidia-smi not found on PATH' } });
  assert(runner.captureGpuSeries(capRoot, odd.uuid).gpu.samples.length === 0, 'a gpu block without samples projects to none');

  const env = await runner.getBenchmarkSeries(undefined, { runId: withGpu.uuid }, capRoot);
  const envelope = JSON.parse(env.content[0].text);
  assert(!env.isError && envelope.points > 0 && envelope.capture.gpu.available === true, 'get_benchmark_series returns the capture GPU series next to the bundled series');
  const plain = JSON.parse((await runner.getBenchmarkSeries()).content[0].text);
  assert(!('capture' in plain), 'get_benchmark_series without runId is unchanged');
  const missing = await runner.getBenchmarkSeries(undefined, { runId: randomUUID() }, capRoot);
  assert(missing.isError && /unavailable: capture .* not found under the capture root; call list_captures to see the run ids it holds/.test(missing.content[0].text), 'an unknown capture is a tool error that names the tool listing the ids');
  // Found through Nigel (3.5.2): a capture the server's user cannot read answered "capture latest unavailable:
  // EPERM." (no capture named, no cause, no way on). Every capture tool names the capture by its run id and the
  // cause, and the list says which captures the server can read. The fixture is denied read access for this user;
  // where a process may still read it (elevated), the case is skipped.
  const denied = makeCapture(capRoot, { frames: [] });
  const deniedFile = join(denied.dir, 'capture.json');
  // "latest" is the capture whose record time is newest. Two records written within one step of the file clock
  // share a time (measured on Windows: most pairs written back to back do), and the order then falls to the
  // name; the denied capture is made the latest by a wide margin.
  utimesSync(join(denied.dir, 'capture-meta.json'), 4102444800, 4102444800);
  // Found through Nigel (3.5.3): the error also names the newest capture the server's user can read, when there is
  // one; `odd` is made the newest readable capture by a wide margin.
  utimesSync(join(odd.dir, 'capture-meta.json'), 4102444700, 4102444700);
  const deniedText = new RegExp(
    `^Tool error: capture ${denied.uuid} unavailable: the server's user cannot read it \\((EPERM|EACCES)\\)\\. ` +
      'Ask for read access to that capture, or name a run id whose list_captures entry says readable true\\. ' +
      `The newest capture that is readable now is ${odd.uuid}\\.$`
  );
  if (process.platform === 'win32') execFileSync('icacls', [deniedFile, '/deny', `${process.env.USERNAME}:R`], { stdio: 'ignore' });
  else chmodSync(deniedFile, 0o000);
  const deniedOk = !runner.captureIsReadable(denied.dir);
  try {
    if (deniedOk) {
      const listed = JSON.parse(runner.listCaptures(capRoot).content[0].text);
      assert(
        listed.captures.find((capture) => capture.runId === denied.uuid)?.readable === false &&
          listed.captures.filter((capture) => capture.runId !== denied.uuid).every((capture) => capture.readable === true),
        'list_captures marks the one capture the server cannot read and no other'
      );
      assert(runner.newestReadableCaptureRunId(capRoot) === odd.uuid, 'the newest readable capture is named from the list order');
      const deniedDeps = runner.createCaptureToolDeps(capRoot);
      const deniedAnswers = [
        ['get_benchmark_series by id', await runner.getBenchmarkSeries(undefined, { runId: denied.uuid }, capRoot)],
        ['get_benchmark_series latest', await runner.getBenchmarkSeries(undefined, { runId: 'latest' }, capRoot)],
        ['export_capture_clip', await deniedDeps.exportCaptureClip({ runId: denied.uuid })],
        ['add_capture_marker', await deniedDeps.addCaptureMarker({ runId: denied.uuid, instantMs: 0, label: 'x' })],
        ['remove_capture_marker', await deniedDeps.removeCaptureMarker({ runId: denied.uuid, id: 'a' })]
      ];
      for (const [tool, answer] of deniedAnswers) {
        assert(answer.isError === true && deniedText.test(answer.content[0].text), `${tool} of an unreadable capture names the capture, the cause and the remedy, got: ${answer.content[0].text}`);
      }
    }
  } finally {
    if (process.platform === 'win32') execFileSync('icacls', [deniedFile, '/remove:d', process.env.USERNAME], { stdio: 'ignore' });
    else chmodSync(deniedFile, 0o644);
  }
  assert(runner.captureIsReadable(denied.dir), 'the record is readable again once its access is restored');
  const savedRoot = process.env.LBA_CAPTURE_ROOT;
  delete process.env.LBA_CAPTURE_ROOT;
  const noRoot = await runner.getBenchmarkSeries(undefined, { runId: 'latest' });
  assert(noRoot.isError && /no capture root/.test(noRoot.content[0].text), 'without LBA_CAPTURE_ROOT the capture series is unavailable');
  process.env.LBA_CAPTURE_ROOT = capRoot;
  const viaEnv = await runner.getBenchmarkSeries(undefined, { runId: withGpu.uuid });
  assert(!viaEnv.isError, 'get_benchmark_series reads LBA_CAPTURE_ROOT by default');
  if (savedRoot === undefined) delete process.env.LBA_CAPTURE_ROOT; else process.env.LBA_CAPTURE_ROOT = savedRoot;

  const clipRoot = join(work, 'mcp-clips');
  mkdirSync(clipRoot);
  const cap = clipCapture(clipRoot, { markers: [click(0), click(2)] });
  const fakeFfmpeg = async (command, argv) => {
    if (!argv.includes('-version')) writeFileSync(argv.at(-1), 'mp4');
    return { stdout: '', stderr: '' };
  };
  const tools = runner.createCaptureToolDeps(clipRoot, root, { run: fakeFfmpeg, ffmpeg: 'ffmpeg' });
  const clipResult = await tools.exportCaptureClip({ runId: cap.uuid });
  const clipReceipt = JSON.parse(clipResult.content[0].text);
  assert(!clipResult.isError && clipReceipt.clip.file === 'clips/clip-0-2.mp4' && clipReceipt.frameRange.count === 3 && existsSync(join(cap.dir, 'clips', 'clip-0-2.mp4')), 'export_capture_clip writes the clip inside the capture and returns the receipt');
  const badClip = await tools.exportCaptureClip({ fromFrame: 2, toFrame: 0 });
  assert(badClip.isError && /before the start/.test(badClip.content[0].text), 'a rejected clip is a tool error');
  const envFfmpeg = runner.createCaptureToolDeps(clipRoot, root, { run: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
  const noFfmpeg = await envFfmpeg.exportCaptureClip({ fromFrame: 0, toFrame: 0 });
  assert(noFfmpeg.isError && /labviewBenchmarkActor\.ffmpegPath/.test(noFfmpeg.content[0].text), 'a missing ffmpeg names the setting through MCP');
  const added = await runner.createCaptureToolDeps(clipRoot).addCaptureMarker({ runId: cap.uuid, frameIndex: 1, label: 'agent saw the dialog' });
  const addedBody = JSON.parse(added.content[0].text);
  assert(!added.isError && addedBody.markerIndex === 2 && addedBody.marker.kind === 'agent-cue' && addedBody.marker.imageGrab.admitted === true && addedBody.marker.imageGrab.nearestFrameIndex === 1, 'add_capture_marker appends an agent cue with the shared grab');
  assert(JSON.parse(readFileSync(join(cap.dir, 'capture.json'), 'utf8')).markers.length === 3, 'the cue is persisted in capture.json');
  const again = JSON.parse((await runner.createCaptureToolDeps(clipRoot).addCaptureMarker({ runId: cap.uuid, frameIndex: 1, label: 'agent saw the dialog' })).content[0].text);
  assert(again.markerIndex === 2 && again.marker.id === addedBody.marker.id && JSON.parse(readFileSync(join(cap.dir, 'capture.json'), 'utf8')).markers.length === 3, 'an identical cue is not stored twice; the stored one is reported (#138)');
  const addFail = await tools.addCaptureMarker({ runId: randomUUID(), instantMs: 0, label: 'x' });
  assert(addFail.isError && /not found/.test(addFail.content[0].text), 'a cue for an unknown capture is a tool error');
  const capLastMs = Math.max(...JSON.parse(readFileSync(join(cap.dir, 'capture.json'), 'utf8')).frames.map((f) => f.tMs));
  const addPast = await tools.addCaptureMarker({ runId: cap.uuid, instantMs: capLastMs + 1, label: 'x' });
  assert(
    addPast.isError &&
      new RegExp(`"instantMs" must be at most ${capLastMs} \\(ms since frame 0\\): ${capLastMs + 1} lies past the capture's last frame; give an instant from 0 to ${capLastMs}, or a frame index`).test(addPast.content[0].text) &&
      JSON.parse(readFileSync(join(cap.dir, 'capture.json'), 'utf8')).markers.length === 3,
    'an instant past the capture\'s last frame is refused with the bound and stored nowhere (E12)'
  );

  // LBA-REQ-115: remove_capture_marker over the capture root.
  const capFile = join(cap.dir, 'capture.json');
  const storedIds = () => JSON.parse(readFileSync(capFile, 'utf8')).markers.map((m) => m.id);
  assert(JSON.stringify(storedIds()) === JSON.stringify(['m-0', 'm-2', addedBody.marker.id]), 'the capture holds two clicks and the cue');
  const rmCue = await tools.removeCaptureMarker({ runId: cap.uuid, id: addedBody.marker.id });
  const rmCueBody = JSON.parse(rmCue.content[0].text);
  assert(!rmCue.isError && rmCueBody.runId === cap.uuid && rmCueBody.markerIndex === 2 && rmCueBody.marker.id === addedBody.marker.id && rmCueBody.markers === 2 && JSON.stringify(storedIds()) === '["m-0","m-2"]', 'remove_capture_marker removes a marker by id and reports it and the count left');
  const rmFirst = JSON.parse((await tools.removeCaptureMarker({ runId: cap.uuid, markerIndex: 0 })).content[0].text);
  assert(rmFirst.markerIndex === 0 && rmFirst.marker.id === 'm-0' && rmFirst.markers === 1 && JSON.stringify(storedIds()) === '["m-2"]', 'remove_capture_marker removes a marker by index');
  const keepText = readFileSync(capFile, 'utf8');
  const rmOut = await tools.removeCaptureMarker({ runId: cap.uuid, markerIndex: 1 });
  const rmUnknown = await tools.removeCaptureMarker({ runId: cap.uuid, id: 'm-9' });
  const rmNoCapture = await tools.removeCaptureMarker({ runId: randomUUID(), id: 'm-2' });
  assert(rmOut.isError && /out of range: the capture has 1 marker/.test(rmOut.content[0].text) && rmUnknown.isError && /no marker has id "m-9"; the capture has 1 marker\(s\): index 0 id "m-2"/.test(rmUnknown.content[0].text) && rmNoCapture.isError && /not found/.test(rmNoCapture.content[0].text), 'a bad index, an unknown id or an unknown capture is a tool error');
  assert(readFileSync(capFile, 'utf8') === keepText, 'a refused removal leaves capture.json unchanged');
  writeFileSync(capFile, `${JSON.stringify({ ...JSON.parse(keepText), markers: [click(0), click(0, true, { frameIndex: 3 })] }, null, 2)}\n`);
  const rmShared = await tools.removeCaptureMarker({ runId: cap.uuid, id: 'm-0' });
  assert(rmShared.isError && /held by markers 0, 1; give markerIndex instead/.test(rmShared.content[0].text) && storedIds().length === 2, 'an id two markers share is refused through MCP');
}

// ---- 12. correlator: GPU indicators and labelled agent cues ---------------------------------------------------
{
  const px = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const frames = [0, 1, 2].map((i) => ({ index: i, tMs: i * 83, cpuPct: 10, ramMb: 100, diskPct: 1, imageSrc: px, gpus: [{ index: 0, utilizationPct: i === 1 ? null : i * 20, memoryUsedMb: 400 + i, powerW: 5, temperatureC: 43 + i, memoryTotalMb: 8151 }] }));
  frames[2].gpus.push({ index: 1, utilizationPct: 3, memoryUsedMb: 10, powerW: null, temperatureC: null, memoryTotalMb: null });
  const markers = [{ id: 'cue-166-1', kind: 'agent-cue', label: 'GPU rose above 10% (compute)', instantMs: 166, frameIndex: 2, imageGrab: { toleranceMs: 200, nearestFrameIndex: 2, deltaMs: 0, admitted: true } }];
  const html = buildFrameCorrelatorHtml({ title: 'gpu', fps: 12, selectedIndex: 2, frames, markers }, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render');
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
  const doc = dom.window.document;
  const polylines = [...doc.getElementById('fc-graph').querySelectorAll('polyline')];
  // GPU 1 has one reading (frame 3 only), so its curves have a single point and draw no polyline: 3 base + 4 GPU 0.
  assert(polylines.length === 7, `the correlator plots CPU/RAM/disk plus util/memory/power/temperature per GPU (got ${polylines.length})`);
  assert(polylines[3].getAttribute('points').split(' ').length === 2, 'an [N/A] utilization reading is a gap in the GPU curve, never zero');
  assert(polylines[6].getAttribute('points').split(' ').length === 3, 'the GPU temperature is its own curve');
  const legendLines = doc.getElementById('fc-legend').innerHTML.split('<br>').map((l) => l.replace(/<[^>]+>/g, ''));
  const legendLine = (name) => legendLines.find((l) => l.startsWith(`${name}:`));
  assert(legendLine('GPU 0 util %') === 'GPU 0 util %: 40' && legendLine('GPU 0 power W') === 'GPU 0 power W: 5', `utilization and power are unchanged: ${legendLines}`);
  assert(legendLine('GPU 0 dedicated memory MiB of 8151') === 'GPU 0 dedicated memory MiB of 8151: 402 (4.9%)', `dedicated memory shows the total in the label and the percentage: ${legendLines}`);
  assert(legendLine('GPU 0 temperature \u00b0C') === 'GPU 0 temperature \u00b0C: 45', `the driver-reported temperature is a separate indicator: ${legendLines}`);
  assert(legendLine('GPU 1 temperature \u00b0C') === 'GPU 1 temperature \u00b0C: not reported by this GPU' && legendLine('GPU 1 power W') === 'GPU 1 power W: not reported by this GPU', `a field the GPU never reported says so: ${legendLines}`);
  assert(legendLine('GPU 1 dedicated memory MiB (total not reported by this GPU)') === 'GPU 1 dedicated memory MiB (total not reported by this GPU): 10', `an unreported total says so in the label: ${legendLines}`);
  assert(legendLine('GPU 1 util %') === 'GPU 1 util %: 3', 'a reported field shows its value');
  assert(!/temperature\.memory|memory temperature/i.test(doc.getElementById('fc-legend').textContent), 'no memory-temperature indicator');
  assert(/agent-cue: GPU rose above 10% \(compute\)/.test(doc.getElementById('fc-markreadout').textContent), 'the marker readout shows the agent-cue label');

  // gpu-series@v1 frames (no temperature or total): the same curves as before, no temperature indicator.
  const v1Frames = frames.map((f) => ({ ...f, gpus: f.gpus.map(({ temperatureC, memoryTotalMb, ...g }) => g) }));
  const v1Doc = new JSDOM(buildFrameCorrelatorHtml({ title: 'v1', fps: 12, selectedIndex: 0, frames: v1Frames }, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render'), { runScripts: 'dangerously', pretendToBeVisual: true }).window.document;
  const v1Legend = v1Doc.getElementById('fc-legend').textContent;
  assert(v1Doc.getElementById('fc-graph').querySelectorAll('polyline').length === 6 && !/temperature|of \d+|total/.test(v1Legend) && /GPU 0 dedicated memory MiB: 400/.test(v1Legend), `an old capture charts util/memory/power as before: ${v1Legend}`);
  // a capture whose nvidia-smi rejected temperature.gpu and memory.total says they were not sampled
  const fbDoc = new JSDOM(buildFrameCorrelatorHtml({ title: 'fb', fps: 12, selectedIndex: 0, frames: v1Frames, gpuQueryFallback: { fields: ['temperature.gpu', 'memory.total'], reason: 'rejected' } }, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render'), { runScripts: 'dangerously', pretendToBeVisual: true }).window.document;
  const fbLegend = fbDoc.getElementById('fc-legend').textContent;
  assert(/GPU 0 temperature \u00b0C: not sampled \(nvidia-smi rejected temperature\.gpu\)/.test(fbLegend) && /GPU 0 dedicated memory MiB \(total not sampled\): 400/.test(fbLegend), `a fallback capture says what was not sampled: ${fbLegend}`);
  assert(fbDoc.getElementById('fc-graph').querySelectorAll('polyline').length === 6, 'a not-sampled temperature draws no curve');
  // a total of 0 is not a total: no "of 0" and no division by it
  const zeroFrames = v1Frames.map((f) => ({ ...f, gpus: [{ ...f.gpus[0], memoryTotalMb: 0 }] }));
  const zeroLegend = new JSDOM(buildFrameCorrelatorHtml({ title: 'zero', fps: 12, selectedIndex: 0, frames: zeroFrames }, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render'), { runScripts: 'dangerously', pretendToBeVisual: true }).window.document.getElementById('fc-legend').textContent;
  assert(/GPU 0 dedicated memory MiB \(total not reported by this GPU\): 400(?! \()/.test(zeroLegend) && !/of 0|Infinity/.test(zeroLegend), `a zero total is treated as not reported: ${zeroLegend}`);
  const plainHtml = buildFrameCorrelatorHtml({ title: 'old', fps: 12, selectedIndex: 0, frames: frames.map(({ gpus, ...f }) => f) }, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render');
  const plainDoc = new JSDOM(plainHtml, { runScripts: 'dangerously', pretendToBeVisual: true }).window.document;
  assert(plainDoc.getElementById('fc-graph').querySelectorAll('polyline').length === 3 && !/GPU/.test(plainDoc.getElementById('fc-legend').textContent), 'a capture without GPU samples charts exactly as before');

  // LBA-REQ-113 (Copilot on PR #12): a temperature and a larger total reported only BETWEEN two frames. The frames
  // carry the nearest samples only; the model's gpuSeries, from all the samples, decides "not reported" and the total.
  const between = { startMs: 1000, frames: [{ index: 0, tMs: 0 }, { index: 1, tMs: 200 }] };
  const betweenReading = (temperatureC, memoryTotalMb) => [
    { index: 0, utilizationPct: 1, memoryUsedMb: 400, powerW: null, temperatureC, memoryTotalMb },
    { index: 1, utilizationPct: 2, memoryUsedMb: 3, powerW: null, temperatureC: null, memoryTotalMb: null }
  ];
  gpu.attachGpuSeries(between, {
    header: { schema: gpu.GPU_SERIES_SCHEMA, source: 'nvidia-smi', available: true, gpus: [{ index: 0, name: 'a' }, { index: 1, name: 'b' }] },
    samples: [{ ms: 1000, gpus: betweenReading(null, 0) }, { ms: 1100, gpus: betweenReading(61, 4096) }, { ms: 1200, gpus: betweenReading(null, 2048) }]
  });
  assert(between.frames.every((f) => f.gpus[0].temperatureC === null), 'no frame carries the temperature reported between them');
  const betweenSeries = gpu.gpuSeriesReport(between.gpu);
  assert(JSON.stringify(betweenSeries) === JSON.stringify([{ index: 0, reported: ['utilizationPct', 'memoryUsedMb', 'temperatureC', 'memoryTotalMb'], memoryTotalMb: 4096 }, { index: 1, reported: ['utilizationPct', 'memoryUsedMb'], memoryTotalMb: null }]),
    `the report covers every sample, not only the frames (got ${JSON.stringify(betweenSeries)})`);
  const betweenFrames = between.frames.map((f) => ({ ...f, cpuPct: 10, ramMb: 100, diskPct: 1, imageSrc: px }));
  const betweenLegend = (model) => {
    const lines = new JSDOM(buildFrameCorrelatorHtml(model, 'gpu-nonce-000000000000000000000000', 'vscode-webview://render'), { runScripts: 'dangerously', pretendToBeVisual: true }).window.document.getElementById('fc-legend').innerHTML.split('<br>').map((l) => l.replace(/<[^>]+>/g, ''));
    return (name) => lines.find((l) => l.startsWith(`${name}:`)) ?? `missing ${name} in ${lines}`;
  };
  const withSeries = betweenLegend({ title: 'between', fps: 12, selectedIndex: 0, frames: betweenFrames, gpuSeries: betweenSeries });
  assert(withSeries('GPU 0 temperature \u00b0C') === 'GPU 0 temperature \u00b0C: --', `a temperature the GPU reported between frames is "--" at a frame without one, not "not reported" (${withSeries('GPU 0 temperature \u00b0C')})`);
  assert(withSeries('GPU 0 dedicated memory MiB of 4096') === 'GPU 0 dedicated memory MiB of 4096: 400 (9.8%)', `the total comes from every sample (${withSeries('GPU 0 dedicated memory MiB of 4096')})`);
  assert(withSeries('GPU 0 power W') === 'GPU 0 power W: not reported by this GPU' && withSeries('GPU 1 temperature \u00b0C') === 'GPU 1 temperature \u00b0C: not reported by this GPU', 'a field no sample reported still says so');
  assert(withSeries('GPU 1 dedicated memory MiB (total not reported by this GPU)') === 'GPU 1 dedicated memory MiB (total not reported by this GPU): 3', 'a GPU that never reported a total still says so');
  const framesOnly = betweenLegend({ title: 'between', fps: 12, selectedIndex: 0, frames: betweenFrames });
  assert(framesOnly('GPU 0 temperature \u00b0C') === 'GPU 0 temperature \u00b0C: not reported by this GPU' && framesOnly('GPU 0 dedicated memory MiB of 2048') === 'GPU 0 dedicated memory MiB of 2048: 400 (19.5%)',
    'a model without gpuSeries (an older host) still decides from the frames');
  const strayIndex = betweenLegend({ title: 'between', fps: 12, selectedIndex: 0, frames: betweenFrames, gpuSeries: [{ index: 0, reported: 'x' }, null, { index: 5, reported: [] }] });
  assert(strayIndex('GPU 0 temperature \u00b0C') === 'GPU 0 temperature \u00b0C: not reported by this GPU' && strayIndex('GPU 0 dedicated memory MiB of 2048') === 'GPU 0 dedicated memory MiB of 2048: 400 (19.5%)',
    'a gpuSeries entry without a reported list, or for another GPU, falls back to the frames');
  const badTotals = betweenLegend({ title: 'between', fps: 12, selectedIndex: 0, frames: betweenFrames, gpuSeries: [{ ...betweenSeries[0], memoryTotalMb: 0 }, { ...betweenSeries[1], memoryTotalMb: '8 GB' }] });
  assert(badTotals('GPU 0 dedicated memory MiB (total not reported by this GPU)') === 'GPU 0 dedicated memory MiB (total not reported by this GPU): 400' && badTotals('GPU 1 dedicated memory MiB (total not reported by this GPU)') === 'GPU 1 dedicated memory MiB (total not reported by this GPU): 3',
    'a gpuSeries total that is not a number above 0 is no total');
}

// ---- 13. correlator: markers on purpose (LBA-REQ-114), removal with Undo (LBA-REQ-115) ----------------------------
// The host is a capture.json the correlator's messages edit with the extension's own functions, as the extension
// does (a label it refuses, or an exact twin of a stored marker, is not stored). It answers each add, removal and Undo
// that carries a request number, at once or, with hold, when release() or releaseOne() is called. blockWrites() makes
// every write fail (a directory where the atomic write stages its file) while reads still work, breakFile() makes
// capture.json unreadable, and failRemovals(reason) makes every later removal fail with that reason.
function openCorrelator(model, { hold = false } = {}) {
  const posted = [];
  const capturePath = join(mkdtempSync(join(work, 'correlator-')), 'capture.json');
  writeFileSync(capturePath, JSON.stringify({ markers: model.markers || [] }));
  const staging = `${capturePath}.${process.pid}.tmp`;
  const held = [];
  // one line per answer: the request, then done or why it failed (refused, twin, read, write), and unstored for a
  // removal of a marker capture.json never held
  const log = [];
  const everStored = new Set();
  let hostWindow = null;
  let failure = null;
  let blocked = false;
  let broken = null;
  const storedNow = () => JSON.parse(broken === null ? readFileSync(capturePath, 'utf8') : broken).markers;
  const noteStored = () => storedNow().forEach((m) => { if (m && typeof m === 'object') everStored.add(m.id); });
  noteStored();
  const answer = (data) => hostWindow.dispatchEvent(new hostWindow.MessageEvent('message', { data }));
  const apply = (m) => {
    if (m.type === 'frame-marker-removed') {
      if (failure !== null) return { index: null, failed: failure };
      const removed = markersMod.removeCaptureMarker(capturePath, m.marker);
      return { index: removed ? removed.index : null };
    }
    if (m.type === 'frame-marker-restored') return { index: markersMod.restoreCaptureMarker(capturePath, m.marker, m.index) };
    const marker = m.marker.label === undefined ? m.marker : { ...m.marker, label: markersMod.validateMarkerLabel(m.marker.label) };
    if (JSON.parse(readFileSync(capturePath, 'utf8')).markers.some((x) => markersMod.isTwinMarker(x, marker))) {
      return { index: null, failed: 'capture.json already holds an exact twin of it' };
    }
    markersMod.appendCaptureMarker(capturePath, marker);
    return { index: null };
  };
  const host = (m) => {
    const unstored = m.type === 'frame-marker-removed' && !everStored.has(m.marker.id);
    let outcome;
    try {
      outcome = apply(m);
    } catch (error) {
      outcome = { index: null, failed: error.message };
    }
    if (broken === null) noteStored();
    const failed = outcome.failed === undefined ? {} : { failed: outcome.failed };
    const reply = m.type === 'frame-marker-removed' && typeof m.removal === 'number' ? { type: 'frame-marker-removal', removal: m.removal, index: outcome.index, ...failed }
      : m.type === 'frame-marker-restored' && typeof m.restore === 'number' ? { type: 'frame-marker-restore', restore: m.restore, index: outcome.index, ...failed }
      : m.type === 'frame-marker' && typeof m.add === 'number' ? { type: 'frame-marker-add', add: m.add, ...failed }
      : null;
    if (reply === null) return;
    const why = outcome.failed === undefined ? 'done'
      : /^label must/.test(outcome.failed) ? 'refused'
      : /twin/.test(outcome.failed) ? 'twin'
      : broken !== null ? 'read'
      : blocked || failure !== null ? 'write'
      : 'other';
    log.push(`${m.type} ${why}${unstored ? ' unstored' : ''}`);
    if (hold) held.push(reply);
    else answer(reply);
  };
  const dom = new JSDOM(buildFrameCorrelatorHtml(model, 'mk-nonce-00000000000000000000000000', 'vscode-webview://render'), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      hostWindow = window;
      window.acquireVsCodeApi = () => ({ postMessage: (m) => { posted.push(m); host(m); } });
      window.SVGElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 300, right: 1000, bottom: 300, x: 0, y: 0 });
    }
  });
  const { window } = dom;
  const doc = window.document;
  const rootEl = doc.getElementById('fc-root');
  const svg = doc.getElementById('fc-graph');
  const label = doc.getElementById('fc-label');
  const ui = {
    window,
    doc,
    posted,
    label,
    capturePath,
    stored: storedNow,
    everStored: () => [...everStored],
    log: () => log,
    held: () => held.length,
    reply: (data) => answer(data),
    release: () => { while (held.length) answer(held.shift()); },
    releaseOne: () => { if (held.length) answer(held.shift()); },
    failRemovals: (reason) => { failure = reason; },
    blockWrites: () => { if (!blocked) { mkdirSync(staging); blocked = true; } },
    unblockWrites: () => { if (blocked) { rmSync(staging, { recursive: true, force: true }); blocked = false; } },
    blocked: () => blocked,
    breakFile: () => { if (broken === null) { broken = readFileSync(capturePath, 'utf8'); writeFileSync(capturePath, 'not json{'); } },
    mendFile: () => { if (broken !== null) { writeFileSync(capturePath, broken); broken = null; } },
    broken: () => broken !== null,
    last: () => posted[posted.length - 1],
    attr: (name) => rootEl.getAttribute(name),
    pointer: (type, clientX, target = svg) => target.dispatchEvent(new window.MouseEvent(type, { clientX, clientY: 100, bubbles: true, cancelable: true })),
    key: (key, init = {}, target = doc.body) => target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })),
    type: (text) => {
      label.value = text;
      label.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    add: () => doc.getElementById('fc-add').click(),
    undo: () => doc.getElementById('fc-undo').click(),
    undoButton: () => doc.getElementById('fc-undo'),
    left: () => doc.getElementById('fc-label-left'),
    toast: () => doc.getElementById('fc-toast'),
    toastText: () => doc.getElementById('fc-toast-text').textContent,
    rowIds: () => [...doc.querySelectorAll('#fc-markerlist li')].map((li) => li.getAttribute('data-marker-id')),
    row: (id) => doc.querySelector(`#fc-markerlist li[data-marker-id="${id}"]`),
    rowText: (id) => [...ui.row(id).querySelectorAll('span')].map((s) => s.textContent).join('|'),
    pin: (id) => svg.querySelector(`polygon[data-marker-id="${id}"]`),
    goTo: (frame) => {
      ui.key('Home');
      for (let i = 0; i < frame; i += 1) ui.key('ArrowRight');
    }
  };
  return ui;
}
{
  const frames = Array.from({ length: 55 }, (_, i) => ({ index: i, tMs: i * 1000 + 0.68, cpuPct: 10, ramMb: 100, diskPct: 1, imageSrc: `img-${i}.png` }));
  // capture.json order: an agent cue, then a 1.6.7 double-click twin pair (kind user-click, still read)
  const cue = { id: 'cue-20001-3', instantMs: 20000.68, frameIndex: 20, kind: 'agent-cue', label: 'tokens streaming', imageGrab: { toleranceMs: 200, nearestFrameIndex: 20, deltaMs: 0, admitted: true, imageRef: 'frame-00021.png' } };
  const legacyA = { id: 'm-3001-1', instantMs: 3000.68, frameIndex: 3, kind: 'user-click', imageGrab: { nearestFrameIndex: 3, deltaMs: 0, admitted: true, imageSrc: null }, createdAt: '2026-11-25T00:00:00.000Z' };
  const legacyB = { ...legacyA, id: 'm-3001-2' };
  const ui = openCorrelator({ title: 'markers', fps: 1, selectedIndex: 0, frames, markers: [cue, legacyA, legacyB], maxMarkerLabelLength: 80 });
  const { doc, posted, label } = ui;
  assert(!/CLICK a spot to drop a marker/i.test(doc.getElementById('fc-hint').textContent) && /Add marker/.test(doc.getElementById('fc-hint').textContent), 'the hint describes the Add marker button, not a click');
  assert(ui.attr('data-marker-count') === '3' && JSON.stringify(ui.rowIds()) === '["m-3001-1","m-3001-2","cue-20001-3"]', 'the list shows every marker in time order; the twins are two rows');
  assert(ui.rowText('m-3001-2') === 'frame 4|t=3001ms|user-click|' && ui.rowText('cue-20001-3') === 'frame 21|t=20001ms|agent-cue|tokens streaming', 'a row shows the frame, the time, the kind and the label');
  assert(ui.left().textContent === '80 characters left' && ui.attr('data-selected-marker') === '', 'the label field starts empty, with 80 characters left');

  // LBA-REQ-114: a click, a double-click or a drag on the timeline only moves the reference line
  for (const type of ['pointerdown', 'pointerup', 'click', 'pointerdown', 'pointerup', 'click', 'dblclick']) ui.pointer(type, 185);
  assert(posted.length === 0 && ui.attr('data-marker-count') === '3' && ui.attr('data-selected-index') === '10', 'a double-click moves the line to frame 11 and adds no marker');
  ui.pointer('pointerdown', 185);
  ui.pointer('pointermove', 540);
  assert(ui.attr('data-selected-index') === '29', 'a drag scrubs');
  ui.pointer('pointerup', 540);
  ui.pointer('pointermove', 700);
  assert(ui.attr('data-selected-index') === '29' && posted.length === 0, 'the drag ends on pointerup and adds no marker');
  for (const end of ['pointercancel', 'lostpointercapture']) {
    ui.pointer('pointerdown', 185);
    ui.pointer(end, 185);
    ui.pointer('pointermove', 540);
    assert(ui.attr('data-selected-index') === '10', `the drag ends on ${end}`);
  }
  label.focus();
  ui.pointer('pointerdown', 185);
  ui.pointer('pointerup', 185);
  assert(doc.activeElement !== label, 'pressing on the timeline leaves the label field, so the keys scrub again');

  // LBA-REQ-114: Add marker puts one user-marker at the reference line, with the trimmed label
  ui.goTo(12);
  ui.type('  dialog shown  ');
  assert(ui.left().textContent === '68 characters left', 'the counter counts the trimmed label');
  ui.add();
  const added = ui.last();
  assert(posted.length === 1 && added.type === 'frame-marker' && /^m-12001-\d+$/.test(added.marker.id) && ![cue, legacyA, legacyB].some((m) => m.id === added.marker.id), 'Add marker posts one frame-marker with a new id');
  assert(JSON.stringify(added.marker) === JSON.stringify({ id: added.marker.id, instantMs: 12000.68, frameIndex: 12, kind: 'user-marker', label: 'dialog shown', imageGrab: { nearestFrameIndex: 12, deltaMs: 0, admitted: true, imageSrc: 'img-12.png' } }),
    `the marker is at the reference-line frame, its instant and image, kind user-marker, with the trimmed label (got ${JSON.stringify(added.marker)})`);
  const firstId = added.marker.id;
  assert(label.value === '' && ui.left().textContent === '80 characters left' && ui.attr('data-marker-count') === '4' && ui.attr('data-last-marker-frame') === '12', 'the field is cleared and the marker is drawn');
  assert(ui.attr('data-selected-marker') === firstId && ui.row(firstId).className === 'sel' && ui.pin(firstId).getAttribute('class') === 'fc-marker sel' && ui.rowText(firstId) === 'frame 13|t=12001ms|user-marker|dialog shown', 'the new marker is selected in the list and on the timeline');
  assert(/user-marker: dialog shown/.test(doc.getElementById('fc-markreadout').textContent), 'the readout shows the new label');
  ui.type('dialog shown');
  ui.add();
  assert(posted.length === 1 && ui.attr('data-marker-count') === '4' && ui.attr('data-selected-marker') === firstId && label.value === '', 'the same marker again is not added twice; the one there is selected (#138)');
  ui.key('ArrowRight');
  assert(ui.attr('data-selected-marker') === '', 'moving the line off a marker clears the selection');
  ui.add();
  assert(posted.length === 2 && ui.last().marker.frameIndex === 13 && ui.last().marker.id !== firstId && JSON.stringify(Object.keys(ui.last().marker)) === '["id","instantMs","frameIndex","kind","imageGrab"]', 'an empty label adds a marker without a label');

  // the 80-character limit
  ui.key('ArrowRight');
  ui.type('x'.repeat(81));
  assert(ui.left().textContent === '1 characters over the limit of 80' && ui.left().className === 'over', 'the counter shows a label over the limit');
  ui.add();
  assert(posted.length === 2 && ui.left().textContent === 'Label refused: 81 characters; the limit is 80.' && label.value === 'x'.repeat(81), 'an 81-character label is refused and kept in the field');
  ui.type(` ${'y'.repeat(80)} `);
  assert(ui.left().textContent === '0 characters left' && ui.left().className === '', 'exactly 80 characters fit');
  ui.key('Enter', {}, label);
  assert(posted.length === 3 && ui.last().marker.label === 'y'.repeat(80) && ui.last().marker.frameIndex === 14, 'Enter in the label field adds the marker with an 80-character label');

  // the focused label field keeps every key; only Enter adds
  label.focus();
  ui.type('m');
  for (const key of ['m', 'M', 'Delete', 'Backspace', '[', ']', 'ArrowLeft', 'ArrowRight', 'Home', 'End']) ui.key(key, {}, label);
  ui.key('z', { ctrlKey: true }, label);
  ui.key('Enter', { isComposing: true }, label);
  assert(posted.length === 3 && ui.attr('data-selected-index') === '14' && ui.attr('data-marker-count') === '6' && ui.attr('data-selected-marker') === ui.last().marker.id, 'keys typed in the label field do not add, remove, scrub or navigate; Enter while composing does not add');
  label.blur();
  ui.type('');

  // M adds at the line; with Ctrl, Cmd or Alt it does not
  ui.key('ArrowRight');
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) ui.key('m', { [mod]: true });
  assert(posted.length === 3, 'Ctrl, Cmd or Alt with M adds nothing');
  ui.key('m');
  ui.key('ArrowRight');
  ui.key('M');
  assert(posted.length === 5 && posted[3].marker.frameIndex === 15 && posted[4].marker.frameIndex === 16 && posted[4].marker.kind === 'user-marker', 'M adds a marker at the line');

  // [ and ] step through the markers in time order
  ui.key('Home');
  ui.key(']');
  assert(ui.attr('data-selected-marker') === 'm-3001-1' && ui.attr('data-selected-index') === '3', '] from the line selects the next marker and moves the line to it');
  ui.key(']');
  assert(ui.attr('data-selected-marker') === 'm-3001-2', '] steps to the twin at the same instant');
  ui.key(']');
  assert(ui.attr('data-selected-marker') === firstId && ui.attr('data-selected-index') === '12', '] steps to the next marker in time');
  ui.key('[');
  ui.key('[');
  ui.key('[');
  assert(ui.attr('data-selected-marker') === 'm-3001-1', '[ steps back and stops at the first marker');
  ui.key('End');
  ui.key('[');
  assert(ui.attr('data-selected-marker') === 'cue-20001-3' && ui.attr('data-selected-index') === '20', '[ from the line selects the previous marker');
  ui.key(']');
  assert(ui.attr('data-selected-marker') === 'cue-20001-3', '] stops at the last marker');
  ui.goTo(17);
  ui.key(']');
  assert(ui.attr('data-selected-marker') === 'cue-20001-3', '] from a line between markers selects the next one');

  // LBA-REQ-115: x removes at once and posts the marker as stored; Undo restores it at its index
  ui.row('m-3001-2').querySelector('button.x').click();
  assert(ui.last().type === 'frame-marker-removed' && JSON.stringify(ui.last().marker) === JSON.stringify(legacyB), 'x posts the removal of that twin as stored');
  assert(ui.attr('data-marker-count') === '7' && !ui.row('m-3001-2') && !ui.pin('m-3001-2') && ui.row('m-3001-1') && ui.pin('m-3001-1'), 'the twin leaves the list and the timeline; the other twin stays');
  assert(ui.toast().className === 'on' && doc.getElementById('fc-toast-text').textContent === 'Removed marker at frame 4: ', 'the removal offers Undo');
  ui.undo();
  assert(ui.last().type === 'frame-marker-restored' && JSON.stringify(ui.last().marker) === JSON.stringify(legacyB) && ui.last().index === 2, 'Undo posts the marker back at its stored index');
  assert(ui.attr('data-marker-count') === '8' && ui.row('m-3001-2') && ui.pin('m-3001-2') && ui.attr('data-selected-marker') === 'm-3001-2' && ui.toast().className === '', 'Undo puts the marker back in the list and selects it');
  const beforeDelete = posted.length;
  ui.key('Delete');
  assert(posted.length === beforeDelete + 1 && ui.last().type === 'frame-marker-removed' && ui.last().marker.id === 'm-3001-2' && ui.attr('data-selected-marker') === '', 'Delete removes the selected marker');
  ui.key('Delete');
  ui.key('Backspace');
  assert(posted.length === beforeDelete + 1, 'Delete or Backspace with no marker selected removes nothing');
  ui.row('cue-20001-3').click();
  assert(ui.attr('data-selected-marker') === 'cue-20001-3' && ui.attr('data-selected-index') === '20', 'a click on a row selects that marker');
  ui.key('Backspace');
  assert(ui.last().type === 'frame-marker-removed' && JSON.stringify(ui.last().marker) === JSON.stringify(cue) && ui.attr('data-marker-count') === '6', 'Backspace removes the selected marker, the first one stored included');
  ui.key('z', { ctrlKey: true, shiftKey: true });
  ui.key('z', { ctrlKey: true, altKey: true });
  assert(ui.last().type === 'frame-marker-removed', 'Ctrl+Shift+Z and Ctrl+Alt+Z do not undo');
  ui.key('z', { ctrlKey: true });
  assert(ui.last().type === 'frame-marker-restored' && ui.last().marker.id === 'cue-20001-3' && ui.last().index === 0, 'Ctrl+Z restores the latest removal first, at index 0');
  ui.key('Z', { metaKey: true });
  assert(ui.last().type === 'frame-marker-restored' && ui.last().marker.id === 'm-3001-2' && ui.last().index === 2 && ui.attr('data-marker-count') === '8', 'Cmd+Z restores the earlier removal next');
  const afterUndo = posted.length;
  ui.key('z', { ctrlKey: true });
  ui.undo();
  assert(posted.length === afterUndo, 'with nothing removed, Undo does nothing');

  // a pin selects its marker without scrubbing
  ui.pointer('pointerdown', 0, ui.pin(firstId));
  ui.pointer('pointerup', 0);
  assert(ui.attr('data-selected-marker') === firstId && ui.attr('data-selected-index') === '12' && posted.length === afterUndo, 'pressing a pin selects its marker, does not scrub and adds nothing');
  // Undo puts a twin back in its place: the twin stored first is listed first again
  ui.row('m-3001-1').querySelector('button.x').click();
  ui.undo();
  assert(JSON.stringify(ui.rowIds().slice(0, 2)) === '["m-3001-1","m-3001-2"]' && ui.last().index === 1, 'Undo puts the first twin back ahead of the second, at its stored index');
  ui.window.close();

  // LBA-REQ-115: Undo restores a marker at the index capture.json had it at, which an agent's removal through MCP
  // shifted after the correlator opened ([A,B,C], A removed elsewhere, B removed here: Undo gives [B,C], not [C,B]).
  const abc = ['a', 'b', 'c'].map((id, i) => ({ id, instantMs: (i + 1) * 1000 + 0.68, frameIndex: i + 1, kind: 'agent-cue', label: id }));
  const shifted = openCorrelator({ title: 'elsewhere', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: abc });
  markersMod.removeCaptureMarkerByRef(shifted.capturePath, { id: 'a' });
  shifted.row('b').querySelector('button.x').click();
  assert(shifted.last().type === 'frame-marker-removed' && shifted.last().removal === 1 && JSON.stringify(shifted.stored().map((m) => m.id)) === '["c"]', 'the removal names its request, which the host answers with the index');
  shifted.undo();
  assert(shifted.last().type === 'frame-marker-restored' && shifted.last().marker.id === 'b' && shifted.last().index === 0, `Undo posts the index capture.json gave the marker (got ${shifted.last().index})`);
  assert(JSON.stringify(shifted.stored().map((m) => m.id)) === '["b","c"]' && JSON.stringify(shifted.rowIds()) === '["a","b","c"]', 'capture.json keeps its order; the list shows B back');
  // a marker capture.json no longer holds is removed from the list, with nothing to put back
  const beforeGone = shifted.posted.length;
  shifted.row('a').querySelector('button.x').click();
  assert(shifted.posted.length === beforeGone + 1 && JSON.stringify(shifted.rowIds()) === '["b","c"]' && shifted.toast().className === '', 'a removal capture.json had nothing for offers no Undo');
  shifted.undo();
  shifted.key('z', { ctrlKey: true });
  assert(shifted.posted.length === beforeGone + 1 && JSON.stringify(shifted.stored().map((m) => m.id)) === '["b","c"]', 'Undo does not bring back a marker capture.json no longer had');
  shifted.window.close();

  // Undo waits for the host's answer; until then the toast says the marker is being removed and Undo is disabled.
  // An id waiting for the answer, or in the Undo history, is never given to a new marker (m-1-3 here: two markers
  // were seeded, so the next id at frame 1 would be m-1-3).
  const old = { id: 'm-1-3', instantMs: 0.68, frameIndex: 0, kind: 'user-marker', label: 'old' };
  const cue2 = { id: 'cue-2', instantMs: 2000.68, frameIndex: 2, kind: 'agent-cue', label: 'cue' };
  const waiting = openCorrelator({ title: 'waiting', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [cue2, old] }, { hold: true });
  waiting.row('cue-2').querySelector('button.x').click();
  waiting.release();
  waiting.row('m-1-3').querySelector('button.x').click();
  const undoBtn = waiting.doc.getElementById('fc-undo');
  assert(waiting.toast().className === 'on' && waiting.doc.getElementById('fc-toast-text').textContent === 'Removing marker at frame 1: ' && undoBtn.disabled === true, 'until the host answers, the toast says Removing and Undo is disabled');
  const beforeWait = waiting.posted.length;
  waiting.key('z', { ctrlKey: true });
  assert(waiting.posted.length === beforeWait && waiting.attr('data-marker-count') === '0', 'Ctrl+Z before the answer restores nothing, not even the earlier removal');
  waiting.key('Home');
  waiting.type('new');
  waiting.add();
  assert(waiting.last().type === 'frame-marker' && waiting.last().marker.id === 'm-1-4', `a new marker does not take the id of one waiting for the host (got ${waiting.last().marker.id})`);
  waiting.release();
  assert(waiting.toastText() === 'Removed marker at frame 1: ' && undoBtn.disabled === false, 'the answer offers Undo');
  // LBA-REQ-115: Undo waits for the host too; the marker is shown again only once capture.json holds it again
  waiting.key('z', { ctrlKey: true });
  const restoring = waiting.last();
  assert(restoring.type === 'frame-marker-restored' && restoring.marker.id === 'm-1-3' && restoring.index === 0 && restoring.restore === 1, 'Ctrl+Z posts the latest answered removal with its index and a request number');
  assert(!waiting.row('m-1-3') && !waiting.pin('m-1-3') && waiting.attr('data-marker-count') === '1' && JSON.stringify(waiting.stored().map((m) => m.id)) === '["m-1-3","m-1-4"]',
    'the marker is not shown again before the host answers, even though capture.json already holds it');
  assert(waiting.toast().className === 'on' && waiting.toastText() === 'Restoring marker at frame 1\u2026 ' && undoBtn.disabled === true, 'until the host answers, the toast says Restoring and Undo is disabled');
  waiting.reply({ type: 'frame-marker-restore', restore: 2, index: 0 });
  assert(!waiting.row('m-1-3') && waiting.toastText() === 'Restoring marker at frame 1\u2026 ', 'an answer to another restore request is ignored');
  const beforeRestored = waiting.posted.length;
  waiting.key('z', { ctrlKey: true });
  waiting.undo();
  assert(waiting.posted.length === beforeRestored, 'Ctrl+Z and Undo while a restore waits for the host restore nothing more');
  waiting.release();
  assert(waiting.row('m-1-3') && waiting.pin('m-1-3') && waiting.attr('data-selected-marker') === 'm-1-3' && waiting.toastText() === 'Removed marker at frame 3: ' && undoBtn.disabled === false,
    'the answer shows the marker again, selected, and Undo offers the earlier removal');
  waiting.key('z', { ctrlKey: true });
  waiting.release();
  const restored = waiting.posted.filter((m) => m.type === 'frame-marker-restored');
  assert(restored.map((m) => `${m.marker.id}:${m.index}:${m.restore}`).join() === 'm-1-3:0:1,cue-2:0:2', 'Ctrl+Z restores the latest answered removal first, then the earlier one, at their indexes');
  assert(JSON.stringify(waiting.stored().map((m) => m.id)) === '["cue-2","m-1-3","m-1-4"]' && waiting.attr('data-marker-count') === '3', 'both come back beside the new marker, each id once');
  waiting.window.close();

  // without the host's answer pending, an id in the Undo history is still never reused (one seed: the next id is m-1-2)
  const reused = openCorrelator({ title: 'reuse', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [{ ...old, id: 'm-1-2' }] });
  reused.row('m-1-2').querySelector('button.x').click();
  reused.key('Home');
  reused.add();
  assert(reused.last().marker.id === 'm-1-3', `a new marker does not take the id of a removed one Undo can bring back (got ${reused.last().marker.id})`);
  reused.undo();
  assert(JSON.stringify(reused.rowIds()) === '["m-1-2","m-1-3"]' && JSON.stringify(reused.stored().map((m) => m.id)) === '["m-1-2","m-1-3"]', 'Undo brings the removed marker back beside the new one, with its own id');
  reused.window.close();
  // nor is the id of a marker waiting to be restored
  const reviving = openCorrelator({ title: 'reviving', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [{ ...old, id: 'm-1-2' }] }, { hold: true });
  reviving.row('m-1-2').querySelector('button.x').click();
  reviving.release();
  reviving.key('z', { ctrlKey: true });
  reviving.key('Home');
  reviving.add();
  assert(reviving.last().type === 'frame-marker' && reviving.last().marker.id === 'm-1-3', `a new marker does not take the id of one waiting to be restored (got ${reviving.last().marker.id})`);
  reviving.release();
  assert(JSON.stringify(reviving.rowIds().sort()) === '["m-1-2","m-1-3"]' && JSON.stringify(reviving.stored().map((m) => m.id).sort()) === '["m-1-2","m-1-3"]', 'the restored marker and the new one each keep their own id');
  reviving.window.close();

  // a removal the host could not write (capture.json open elsewhere) puts the marker back and says why; it is no
  // removal, so Undo has nothing to bring back for it, and an earlier removal can still be undone
  const failing = openCorrelator({ title: 'failing', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: abc });
  failing.row('a').querySelector('button.x').click();
  failing.failRemovals('EPERM: operation not permitted');
  failing.row('b').querySelector('button.x').click();
  const failUndo = failing.doc.getElementById('fc-undo');
  assert(JSON.stringify(failing.rowIds()) === '["b","c"]' && failing.pin('b') !== null && JSON.stringify(failing.stored().map((m) => m.id)) === '["b","c"]',
    'the marker the host could not remove is back in the list and on the timeline, as capture.json still holds it');
  assert(failing.toast().className === 'on' && failing.doc.getElementById('fc-toast-text').textContent === 'Could not remove marker at frame 3 (EPERM: operation not permitted); it is still stored. ' && failUndo.disabled === true,
    `the toast says the removal failed and why, with Undo disabled (got ${JSON.stringify(failing.doc.getElementById('fc-toast-text').textContent)})`);
  const beforeFailUndo = failing.posted.length;
  failing.undo();
  assert(failing.posted.length === beforeFailUndo, 'Undo does nothing for a removal that failed');
  failing.key('z', { ctrlKey: true });
  assert(failing.last().type === 'frame-marker-restored' && failing.last().marker.id === 'a' && JSON.stringify(failing.rowIds()) === '["a","b","c"]' && failing.doc.getElementById('fc-toast-text').textContent === '',
    'Ctrl+Z still undoes the earlier removal, which clears the failure');
  failing.window.close();

  // the review's case: A is removed; then capture.json cannot be written, so removing B fails and B comes back. Ctrl+Z
  // asks the host to restore A, which fails too: A is not shown, as capture.json does not hold it, and its removal
  // stays on top of the Undo history, so Undo restores it once capture.json can be written again.
  const review = openCorrelator({ title: 'review', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [abc[0], abc[1]] });
  const reviewUndo = review.undoButton();
  review.row('a').querySelector('button.x').click();
  assert(JSON.stringify(review.stored().map((m) => m.id)) === '["b"]' && review.toastText() === 'Removed marker at frame 2: ', 'A is removed from capture.json, with Undo');
  review.blockWrites();
  review.row('b').querySelector('button.x').click();
  assert(JSON.stringify(review.rowIds()) === '["b"]' && /^Could not remove marker at frame 3 \(.+\); it is still stored\. $/.test(review.toastText()) && reviewUndo.disabled === true,
    `capture.json cannot be written: removing B fails and B comes back (got ${JSON.stringify(review.toastText())})`);
  review.key('z', { ctrlKey: true });
  assert(review.last().type === 'frame-marker-restored' && review.last().marker.id === 'a' && review.last().index === 0 && review.last().restore === 1, 'Ctrl+Z asks the host to restore A at its index');
  assert(JSON.stringify(review.rowIds()) === '["b"]' && !review.pin('a') && JSON.stringify(review.stored().map((m) => m.id)) === '["b"]', 'the restore fails: A is not shown, as capture.json does not hold it');
  const restoreFailure = review.toastText();
  assert(/^Could not restore marker at frame 2 \(.+\); it is still removed\. $/.test(restoreFailure) && review.toast().className === 'on' && reviewUndo.disabled === false,
    `the toast says the restore failed and why, with Undo enabled to try again (got ${JSON.stringify(restoreFailure)})`);
  review.undo();
  assert(review.last().restore === 2 && JSON.stringify(review.rowIds()) === '["b"]' && review.toastText() === restoreFailure && reviewUndo.disabled === false, 'Undo tries again; while capture.json cannot be written A stays removed');
  review.unblockWrites();
  review.key('z', { ctrlKey: true });
  assert(JSON.stringify(review.rowIds()) === '["a","b"]' && review.pin('a') && review.attr('data-selected-marker') === 'a' && review.toast().className === '' && JSON.stringify(review.stored().map((m) => m.id)) === '["a","b"]',
    'once capture.json can be written, Ctrl+Z restores A: it is stored, shown and selected again, and nothing is lost');
  review.window.close();

  // a restore that fails while a later removal waits for the host: once that removal is answered it is on top of the
  // Undo history, so the toast still says the restore failed but Undo is disabled, as it would bring back the other
  // marker; Ctrl+Z restores that one, and then Undo the one whose restore failed
  const crossing = openCorrelator({ title: 'crossing', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: abc }, { hold: true });
  crossing.row('a').querySelector('button.x').click();
  crossing.release();
  crossing.blockWrites();
  crossing.key('z', { ctrlKey: true });
  crossing.unblockWrites();
  crossing.row('b').querySelector('button.x').click();
  crossing.releaseOne();
  assert(crossing.toastText() === 'Removing marker at frame 3: ' && crossing.undoButton().disabled === true && JSON.stringify(crossing.rowIds()) === '["c"]', 'the failed restore is answered while the removal still waits');
  crossing.releaseOne();
  assert(/^Could not restore marker at frame 2 \(.+\); it is still removed\. $/.test(crossing.toastText()) && crossing.undoButton().disabled === true,
    `once the removal is answered the failure is still shown, with Undo disabled (got ${JSON.stringify(crossing.toastText())})`);
  crossing.key('z', { ctrlKey: true });
  crossing.release();
  assert(JSON.stringify(crossing.rowIds()) === '["b","c"]' && crossing.toastText() === 'Removed marker at frame 2: ' && crossing.undoButton().disabled === false, 'Ctrl+Z restores the later removal first');
  crossing.undo();
  crossing.release();
  assert(JSON.stringify(crossing.rowIds()) === '["a","b","c"]' && JSON.stringify(crossing.stored().map((m) => m.id)) === '["a","b","c"]', 'then Undo restores the marker whose restore failed: nothing is lost');
  crossing.window.close();

  // a restore while capture.json cannot be read fails the same way; Undo restores the marker once it can
  const unreadable = openCorrelator({ title: 'unreadable', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: abc });
  unreadable.row('c').querySelector('button.x').click();
  unreadable.breakFile();
  unreadable.undo();
  assert(JSON.stringify(unreadable.rowIds()) === '["a","b"]' && !unreadable.pin('c') && /^Could not restore marker at frame 4 \(.+\); it is still removed\. $/.test(unreadable.toastText()) && unreadable.undoButton().disabled === false,
    `a restore capture.json cannot be read for leaves the marker removed, with Undo enabled (got ${JSON.stringify(unreadable.toastText())})`);
  unreadable.mendFile();
  unreadable.undo();
  assert(JSON.stringify(unreadable.rowIds()) === '["a","b","c"]' && JSON.stringify(unreadable.stored().map((m) => m.id)) === '["a","b","c"]' && unreadable.attr('data-selected-marker') === 'c' && unreadable.toast().className === '',
    'Undo once capture.json can be read restores the marker at its index');
  // a restore capture.json already holds (put back elsewhere meanwhile) is answered with no index; the marker is shown once
  unreadable.row('b').querySelector('button.x').click();
  markersMod.restoreCaptureMarker(unreadable.capturePath, abc[1], 1);
  unreadable.undo();
  assert(JSON.stringify(unreadable.rowIds()) === '["a","b","c"]' && JSON.stringify(unreadable.stored().map((m) => m.id)) === '["a","b","c"]' && unreadable.attr('data-selected-marker') === 'b',
    'a restore of a marker capture.json already holds shows it again, once');
  unreadable.window.close();

  // LBA-REQ-114: an added marker is shown at once; when capture.json does not store it, it leaves the page again, its
  // label goes back into the label field when the field is empty, and the toast says why
  const adding = openCorrelator({ title: 'adding', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [abc[0]] }, { hold: true });
  adding.blockWrites();
  adding.goTo(2);
  adding.type('  dialog  ');
  adding.add();
  const addPost = adding.last();
  const addId = addPost.marker.id;
  assert(addPost.type === 'frame-marker' && addPost.add === 1 && adding.row(addId) && adding.pin(addId) && adding.attr('data-selected-marker') === addId && adding.label.value === '',
    'Add marker posts the marker with a request number, and shows and selects it at once');
  adding.release();
  assert(!adding.row(addId) && !adding.pin(addId) && adding.attr('data-selected-marker') === '' && adding.attr('data-marker-count') === '1' && JSON.stringify(adding.stored().map((m) => m.id)) === '["a"]',
    'a marker capture.json could not store leaves the list, the timeline and the selection');
  assert(adding.label.value === 'dialog' && adding.left().textContent === '74 characters left', 'its label goes back into the empty label field');
  assert(adding.toast().className === 'on' && /^Could not add marker at frame 3 \(.+\); it is not stored\. $/.test(adding.toastText()) && adding.undoButton().disabled === true,
    `the toast says the marker is not stored and why (got ${JSON.stringify(adding.toastText())})`);
  adding.add();
  adding.type('typed meanwhile');
  adding.release();
  assert(adding.label.value === 'typed meanwhile' && adding.attr('data-marker-count') === '1', 'a label typed while the host answered stays in the field');
  adding.unblockWrites();
  adding.add();
  adding.release();
  assert(adding.attr('data-marker-count') === '2' && adding.stored().length === 2 && adding.stored()[1].label === 'typed meanwhile' && adding.toast().className === '',
    'an add capture.json stores stays, and clears the message');
  adding.window.close();

  // a label the host refuses (a page limit above MAX_MARKER_LABEL_LENGTH) is not stored either
  const refusing = openCorrelator({ title: 'refusing', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), maxMarkerLabelLength: 90 });
  refusing.type('r'.repeat(85));
  refusing.add();
  assert(refusing.last().type === 'frame-marker' && refusing.last().marker.label === 'r'.repeat(85) && refusing.attr('data-marker-count') === '0' && JSON.stringify(refusing.stored()) === '[]',
    'the host refuses an 85-character label: the marker leaves the page and capture.json is unchanged');
  assert(refusing.label.value === 'r'.repeat(85) && refusing.toastText() === 'Could not add marker at frame 1 (label must be at most 80 characters); it is not stored. ',
    `the label goes back into the field and the toast names the refusal (got ${JSON.stringify(refusing.toastText())})`);
  refusing.window.close();

  // a marker removed while its add waits for the host, whose add then fails, does not come back with the removal's
  // answer, even when that answer is a failure too (capture.json unreadable), and Undo has nothing to bring back
  const racing = openCorrelator({ title: 'racing', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [abc[0]] }, { hold: true });
  racing.breakFile();
  racing.goTo(3);
  racing.type('gone');
  racing.add();
  const racingId = racing.last().marker.id;
  racing.key('Delete');
  assert(racing.last().type === 'frame-marker-removed' && racing.last().marker.id === racingId && !racing.row(racingId) && racing.held() === 2, 'the new marker is removed while its add waits for the host');
  racing.releaseOne();
  assert(!racing.row(racingId) && racing.label.value === 'gone' && racing.toastText() === 'Removing marker at frame 4: ', 'its add fails: the label is back, and the removal still waits');
  racing.releaseOne();
  assert(!racing.row(racingId) && !racing.pin(racingId) && JSON.stringify(racing.rowIds()) === '["a"]' && /^Could not add marker at frame 4 \(.+\); it is not stored\. $/.test(racing.toastText()),
    `the removal's failed answer does not bring back a marker capture.json never held (got ${JSON.stringify(racing.toastText())})`);
  racing.mendFile();
  const beforeRacingUndo = racing.posted.length;
  racing.key('z', { ctrlKey: true });
  racing.undo();
  assert(racing.posted.length === beforeRacingUndo && JSON.stringify(racing.stored().map((m) => m.id)) === '["a"]', 'Undo has nothing to bring back for it');
  racing.row('a').querySelector('button.x').click();
  racing.release();
  assert(racing.toastText() === 'Removed marker at frame 2: ' && racing.undoButton().disabled === false, 'a later removal replaces the message, with Undo');
  racing.window.close();

  // an exact twin added while the marker it twins waits to be restored: capture.json holds the restored one again, so
  // the twin is not stored and leaves the page (#138)
  const twinOf = { id: 'u-1', instantMs: 2000.68, frameIndex: 2, kind: 'user-marker', label: 'twin' };
  const twinning = openCorrelator({ title: 'twinning', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [twinOf] }, { hold: true });
  twinning.row('u-1').querySelector('button.x').click();
  twinning.release();
  twinning.key('z', { ctrlKey: true });
  twinning.goTo(2);
  twinning.type('twin');
  twinning.add();
  const twinId = twinning.last().marker.id;
  assert(twinning.last().type === 'frame-marker' && JSON.stringify(twinning.rowIds()) === JSON.stringify([twinId]), 'the twin is added while the marker it twins is not shown');
  twinning.release();
  assert(JSON.stringify(twinning.rowIds()) === '["u-1"]' && JSON.stringify(twinning.stored().map((m) => m.id)) === '["u-1"]'
    && twinning.toastText() === 'Could not add marker at frame 3 (capture.json already holds an exact twin of it); it is not stored. ',
    `the restored marker comes back and the twin leaves the page, as capture.json does not store it (got ${JSON.stringify(twinning.toastText())})`);
  twinning.window.close();

  // the invariant over 200 seeded sequences of adds (a label the host refuses and exact twins included), removals (x
  // or Delete), Undos (the button or Ctrl+Z) and answers released one by one or all at once, while capture.json now
  // and then cannot be written or read: whenever every request is answered, the page lists exactly the markers
  // capture.json holds, each once; at the end, Undo brings back every marker capture.json ever held, each once (a
  // failed Undo loses nothing, and a marker capture.json never held is never offered).
  {
    const mulberry32 = (seed) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const sorted = (ids) => JSON.stringify([...ids].sort());
    const once = (ids) => new Set(ids).size === ids.length;
    const seeded = [{ id: 's-1', instantMs: 1000.68, frameIndex: 1, kind: 'agent-cue', label: 'a' }, { id: 's-2', instantMs: 2000.68, frameIndex: 2, kind: 'user-marker', label: 'a' }];
    const seen = new Set();
    for (let seed = 1; seed <= 200; seed += 1) {
      const rnd = mulberry32(seed);
      const pick = (list) => list[Math.floor(rnd() * list.length)];
      const r = openCorrelator({ title: `seed ${seed}`, fps: 1, selectedIndex: 0, frames: frames.slice(0, 4), markers: seeded, maxMarkerLabelLength: 90 }, { hold: true });
      const problems = [];
      const agree = (when) => {
        const page = r.rowIds();
        const stored = r.stored().map((m) => m.id);
        if (!once(page) || !once(stored) || sorted(page) !== sorted(stored)) problems.push(`${when}: the page lists ${JSON.stringify(page)}, capture.json holds ${JSON.stringify(stored)}`);
      };
      for (let step = 0; step < 40; step += 1) {
        const op = rnd();
        if (op < 0.25) {
          r.goTo(Math.floor(rnd() * 4));
          r.type(pick(['', 'a', 'b', 'x'.repeat(85)]));
          r.add();
        } else if (op < 0.42) {
          const ids = r.rowIds();
          if (ids.length) {
            const id = pick(ids);
            if (rnd() < 0.5) r.row(id).querySelector('button.x').click();
            else {
              r.row(id).click();
              r.key('Delete');
            }
          }
        } else if (op < 0.58) {
          if (rnd() < 0.5) r.undo();
          else r.key('z', { ctrlKey: true });
        } else if (op < 0.74) r.releaseOne();
        else if (op < 0.84) r.release();
        else if (op < 0.93) {
          if (r.blocked()) r.unblockWrites();
          else r.blockWrites();
        } else if (r.broken()) r.mendFile();
        else r.breakFile();
        if (r.held() === 0) agree(`step ${step}`);
      }
      r.unblockWrites();
      r.mendFile();
      r.release();
      agree('at the end');
      for (let more = true; more;) {
        const before = r.posted.length;
        r.key('z', { ctrlKey: true });
        r.release();
        more = r.posted.length > before;
      }
      const page = r.rowIds();
      const stored = r.stored().map((m) => m.id);
      if (!once(page) || sorted(page) !== sorted(stored) || sorted(stored) !== sorted(r.everStored())) {
        problems.push(`after every Undo: the page lists ${JSON.stringify(page)}, capture.json holds ${JSON.stringify(stored)} and held ${JSON.stringify(r.everStored())}`);
      }
      r.log().forEach((line) => seen.add(line));
      assert(problems.length === 0, `seed ${seed}: once every request is answered the page lists what capture.json holds (${problems.join('; ')})`);
      r.window.close();
    }
    const answers = ['frame-marker done', 'frame-marker write', 'frame-marker read', 'frame-marker refused', 'frame-marker twin', 'frame-marker-removed done', 'frame-marker-removed write',
      'frame-marker-removed read', 'frame-marker-removed read unstored', 'frame-marker-restored done', 'frame-marker-restored write', 'frame-marker-restored read'];
    assert(answers.every((line) => seen.has(line)) && [...seen].every((line) => !/ other/.test(line)),
      `the sequences cover every answer, failed or not (missing ${JSON.stringify(answers.filter((line) => !seen.has(line)))}, seen ${JSON.stringify([...seen].sort())})`);
  }

  // an entry of capture.json that is not an object is not a marker: it is not listed, so a removal never waits on it
  const nulls = openCorrelator({ title: 'nulls', fps: 1, selectedIndex: 0, frames: frames.slice(0, 5), markers: [null, abc[1]] });
  assert(JSON.stringify(nulls.rowIds()) === '["b"]' && nulls.attr('data-marker-count') === '1', 'a null entry is not listed');
  nulls.row('b').querySelector('button.x').click();
  nulls.undo();
  assert(nulls.last().type === 'frame-marker-restored' && nulls.last().index === 1 && JSON.stringify(nulls.stored()) === JSON.stringify([null, abc[1]]),
    'the marker beside it is removed and restored at its index');
  nulls.window.close();

  // the label limit comes from the host model (MAX_MARKER_LABEL_LENGTH); anything but a positive integer is 80
  const small = openCorrelator({ title: 'limit', fps: 1, selectedIndex: 0, frames: frames.slice(0, 3), maxMarkerLabelLength: 5 });
  small.type('abcdef');
  small.add();
  assert(small.left().textContent === 'Label refused: 6 characters; the limit is 5.' && small.posted.length === 0, 'the label limit is the model limit');
  small.window.close();
  for (const limit of [undefined, 0, -3, 2.5, '80']) {
    const other = openCorrelator({ title: 'limit', fps: 1, selectedIndex: 0, frames: frames.slice(0, 3), maxMarkerLabelLength: limit });
    assert(other.left().textContent === '80 characters left', `a model limit of ${JSON.stringify(limit)} falls back to 80`);
    other.window.close();
  }
}

// writeCaptureRecord: a rename that Windows refuses for a moment (EPERM, a scanner or a reader holding capture.json)
// is retried, so a marker write does not fail on a passing scan; a refusal that lasts throws and leaves no staging file.
{
  const refusals = join(work, 'refusals');
  mkdirSync(refusals, { recursive: true });
  const file = join(refusals, 'capture.json');
  const realRename = fsModule.renameSync;
  let refused = 0;
  fsModule.renameSync = (from, to) => {
    if (refused < 2) {
      refused += 1;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    return realRename(from, to);
  };
  markersMod.writeCaptureRecord(file, { markers: [{ id: 'a' }] });
  assert(refused === 2 && readFileSync(file, 'utf8') === '{\n  "markers": [\n    {\n      "id": "a"\n    }\n  ]\n}\n', 'a rename refused twice is retried and the record lands');
  fsModule.renameSync = () => {
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  };
  let thrown = null;
  try {
    markersMod.writeCaptureRecord(file, { markers: [{ id: 'b' }] });
  } catch (error) {
    thrown = error;
  }
  fsModule.renameSync = realRename;
  assert(thrown !== null && thrown.code === 'EPERM', 'a rename refused for the whole retry window throws the refusal');
  assert(JSON.parse(readFileSync(file, 'utf8')).markers[0].id === 'a' && readdirSync(refusals).length === 1, 'the refused write leaves capture.json as it was and no staging file behind');
}

// ---- ADR-0107 operator-triggers.jsonl, ring milestone 5/6 & active-capture-pointer.json --------------------
{
  const sessMod = out('captureSession.js');
  const asmMod = out('captureAssemble.js');
  const launchMod = await import(pathToFileURL(join(root, 'media', 'launch-capture.mjs')).href);

  const ptrRoot = mkdtempSync(join(tmpdir(), 'lba-optrig-ptr-'));
  const runSub = join(ptrRoot, 'run-' + randomUUID());
  mkdirSync(runSub, { recursive: true });
  const runUuid = randomUUID();
  const capturingSess = sessMod.buildActiveCaptureSession({
    runId: runUuid,
    state: 'capturing',
    plane: 'WIN',
    source: 'ffmpeg-ddagrab',
    startedAt: '2026-12-30T13:08:00.000Z',
  });
  sessMod.writeActiveCaptureSession(runSub, capturingSess, ptrRoot);
  const ptrFile = join(ptrRoot, sessMod.ACTIVE_CAPTURE_POINTER_FILE);
  assert(existsSync(ptrFile) && JSON.parse(readFileSync(ptrFile, 'utf8')).runId === runUuid, 'active-capture-pointer.json written while capturing');
  const stoppedSess = sessMod.buildActiveCaptureSession({
    runId: runUuid,
    state: 'stopped',
    plane: 'WIN',
    source: 'ffmpeg-ddagrab',
    startedAt: '2026-12-30T13:08:00.000Z',
    stoppedAt: '2026-12-30T13:08:05.000Z',
  });
  sessMod.writeActiveCaptureSession(runSub, stoppedSess, ptrRoot);
  assert(!existsSync(ptrFile), 'active-capture-pointer.json removed once stopped');
  sessMod.syncActiveCapturePointer(ptrRoot, runSub, stoppedSess);

  const badCases = [
    [null, /JSON object/],
    [{ schema: 'wrong' }, /unsupported schema/],
    [{ schema: 'mprr/operator-trigger@1', id: 'bad id!' }, /invalid trigger id/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'WRONG' }, /milestone mismatch/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'wrong' }, /invalid trigger kind/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: '' }, /invalid sourceKind/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: 'wei', epochMs: 'x' }, /invalid epochMs/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: 'wei', epochMs: 1, emittedAtUtc: 'nope' }, /invalid emittedAtUtc/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: 'wei', epochMs: 1, emittedAtUtc: '2026-12-30T13:08:00.000Z', label: 'Start 🚀' }, /Basic Multilingual Plane/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: 'wei', epochMs: 1, emittedAtUtc: '2026-12-30T13:08:00.000Z', label: 'Start', timingTicks64: {} }, /invalid timingTicks64/],
    [{ schema: 'mprr/operator-trigger@1', id: 'op-1', milestoneId: 11, milestoneName: 'OPERATOR-START', kind: 'operator-trigger', sourceKind: 'wei', epochMs: 1, emittedAtUtc: '2026-12-30T13:08:00.000Z', label: 'Start', timingTicks64: null, testId: 42 }, /invalid testId/],
  ];
  for (const [payload, pat] of badCases) {
    await rejects(async () => markersMod.validateOperatorTriggerRecord(payload), pat, 'rejects malformed operator trigger');
  }

  const t0 = 1798636080;
  for (let i = 1; i <= 2; i += 1) {
    const fp = join(runSub, `frame-0000${i}.png`);
    writeFileSync(fp, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    utimesSync(fp, t0 + (i - 1), t0 + (i - 1));
  }
  const trigStart = {
    schema: 'labview-benchmark-actor/operator-trigger@1',
    id: 'op-start-TE-001',
    milestoneId: 11,
    milestoneName: 'OPERATOR-START',
    kind: 'operator-trigger',
    sourceKind: 'wei-ui-start',
    epochMs: (t0 + 0.1) * 1000,
    timingTicks64: '1000000',
    testId: 'TE-001',
    emittedAtUtc: '2026-12-30T13:08:00.100Z',
    label: 'Operator Start (TE-001)',
    controlId: 'Start',
  };
  writeFileSync(
    join(runSub, 'operator-triggers.jsonl'),
    `${JSON.stringify(trigStart)}\n${JSON.stringify(trigStart)}\n{"truncated":`,
  );
  writeFileSync(
    join(runSub, 'frames.jsonl'),
    [
      'not-json',
      JSON.stringify({ frameIndex: 1, file: 'frame-00001.png', epochMs: t0 * 1000 }),
      JSON.stringify({ milestoneId: 12, epochMs: (t0 + 0.9) * 1000, timingTicks64: 9000000 }),
      JSON.stringify({ triggerId: 'op-start-TE-001', milestoneId: 11, epochMs: (t0 + 0.1) * 1000 }),
      JSON.stringify({ triggerId: 'op-custom-stop', milestoneId: 12, epochMs: (t0 + 0.95) * 1000, sourceKind: 'ring-stop', label: 'Ring Stop', testId: 'TE-001' }),
    ].join('\n') + '\n',
  );
  const noGrabMarkers = markersMod.operatorTriggerMarkers({ frames: [] }, markersMod.readOperatorTriggers(runSub));
  assert(noGrabMarkers.length === 3 && noGrabMarkers[0].imageGrab.admitted === false, 'operatorTriggerMarkers handles missing grab');

  const assembled = asmMod.assembleCaptureFromDir(runSub, launchMod, { grab: resolveMarkerImageGrab });
  assert(Array.isArray(assembled.markers) && assembled.markers.length === 3, 'promotes sidecar + ring triggers into capture.json markers[]');
  assert(assembled.markers[0].id === 'op-start-TE-001' && assembled.markers[0].imageGrab.admitted === true, 'nearest frame admitted on operator start');

  writeFileSync(join(runSub, 'operator-triggers.jsonl'), '{bad-complete-line}\n');
  await rejects(async () => markersMod.readOperatorTriggers(runSub), /invalid JSON/, 'complete corrupt JSONL line fails closed');
  rmSync(ptrRoot, { recursive: true, force: true });
}

rmSync(work, { recursive: true, force: true });
console.log(`correlated-capture: ${checks} checks passed`);
