#!/usr/bin/env node
// LBA-REQ-117 acceptance probe: is each frame timed by when ffmpeg grabbed it from the screen?
//
// clock.cs paints the wall clock (epoch ms) at the top left of the screen as a barcode. This probe captures the real
// desktop through the extension's own compiled capture path, wired as Capture LabVIEW Launch wires it: the support
// check and arguments of out/captureHost.js and out/capturePlatform.js, ffmpeg run in the run folder, the stamper of
// out/frameGrabTimes.js on the grab times ffmpeg lists there, and the ring of out/captureRing.js, which writes the
// PNGs, frames.jsonl and the mtimes. It then decodes the painted time in every PNG the ring wrote and compares it with
// the frame's time in frames.jsonl, the PNG's mtime and the frame's arrival on ffmpeg's stdout.
//
//   node experiments/mprr-capture-ring/frame-clock/frame-clock-probe.mjs --ffmpeg <ffmpeg> --form <form.json>
//     --run <run folder> --out <results folder> [--repo <compiled checkout, default ../../..>] [--seconds 20]
//     [--max-fps 12] [--control-seconds 0] [--video-size WxH, for x11grab]
//
// A control capture of --control-seconds repeats the capture without -enc_time_base, to count the warning that option
// removes. Writes result.json (the checks and statistics) and rows.json (one row per frame) to --out, with the run's
// frames.jsonl, ring.json and frame-grab-times.txt; the PNGs stay in --run. Exits 1 when a target is missed, 2 when
// the probe fails. Invoke-FrameClockProbe.ps1 runs it with gdigrab in an offline Windows Sandbox.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The targets of issue #19: frame time minus painted time, p50 and the p95 of its absolute value. */
const TARGET_P50_MS = 20;
const TARGET_P95_ABS_MS = 40;
/** Frames grabbed in the middle of a repaint fail the complement check; most must decode for the statistics to count. */
const MIN_DECODED_FRACTION = 0.8;
/** An mtime holds the frame time to 100 ns on NTFS and 1 ns on ext4. */
const MTIME_TOLERANCE_MS = 1;
const DTS_WARNING = /non monotonically increasing dts/;

function parseOptions(argv) {
  const named = {};
  for (let i = 0; i < argv.length; i += 2) {
    const match = /^--([a-z-]+)$/.exec(argv[i]);
    if (match === null || i + 1 >= argv.length) throw new Error(`unexpected argument ${argv[i]}`);
    named[match[1]] = argv[i + 1];
  }
  for (const name of ['ffmpeg', 'form', 'run', 'out']) {
    if (named[name] === undefined) throw new Error(`--${name} is required`);
  }
  return named;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const options = parseOptions(process.argv.slice(2));
const repo = path.resolve(options.repo ?? path.join(here, '..', '..', '..'));
const ffmpeg = options.ffmpeg;
const runDir = path.resolve(options.run);
const outDir = path.resolve(options.out);
const seconds = Number(options.seconds ?? 20);
const maxFps = Number(options['max-fps'] ?? 12);
const controlSeconds = Number(options['control-seconds'] ?? 0);
const form = JSON.parse(readFileSync(options.form, 'utf8'));

const compiled = createRequire(import.meta.url);
const load = (name) => compiled(path.join(repo, 'out', `${name}.js`));
const capturePlatform = load('capturePlatform');
const captureHost = load('captureHost');
const captureRing = load('captureRing');
const frameGrabTimes = load('frameGrabTimes');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Captures for `secondsLong` with `args`, ffmpeg running in `dir`. With `ring`, the PNGs go through a CaptureRing that
 * times each frame by `stamper` (when given) and records each frame's arrival; without it, stdout is only counted.
 * Stops ffmpeg as Stop does: `q` on stdin, then stopRecorder.
 */
async function capture(args, dir, secondsLong, { ring, grabTimes }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const arrivals = new Map();
  const fallbacks = [];
  const ringErrors = [];
  const stamper = grabTimes
    ? new frameGrabTimes.FrameGrabStamper(new frameGrabTimes.FrameGrabTimesReader(path.join(dir, capturePlatform.FRAME_GRAB_TIMES_FILE)), {
      maxAgeMs: frameGrabTimes.frameGrabMaxAgeMs(1 / maxFps),
      onFallback: (state) => fallbacks.push(state),
    })
    : undefined;
  const frameRing = ring
    ? new captureRing.CaptureRing(dir, captureRing.DEFAULT_CAPTURE_RING_MIB * 1024 ** 2, {
      onError: (error) => ringErrors.push(error.message),
      frameTime: (frameIndex, arrivalEpochMs) => {
        arrivals.set(frameIndex, arrivalEpochMs);
        return stamper ? stamper.frameTime(frameIndex, arrivalEpochMs) : arrivalEpochMs;
      },
    })
    : undefined;
  const child = spawn(ffmpeg, args, { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  let stdoutBytes = 0;
  child.stdout.on('data', (chunk) => {
    stdoutBytes += chunk.length;
    frameRing?.write(chunk);
  });
  let stderrTail = '';
  let openLine = '';
  let dtsWarnings = 0;
  let dtsWarningSample = null;
  const countWarnings = (lines) => {
    for (const line of lines) {
      if (!DTS_WARNING.test(line)) continue;
      dtsWarnings += 1;
      dtsWarningSample ??= line.trim();
    }
  };
  child.stderr.on('data', (data) => {
    const text = data.toString();
    stderrTail = (stderrTail + text).slice(-3000);
    const lines = (openLine + text).split(/\r\n|\r|\n/);
    openLine = lines.pop();
    countWarnings(lines);
  });
  child.stdin.on('error', () => { /* stopRecorder decides */ });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const spawnedAt = Date.now();
  await sleep(secondsLong * 1000);
  child.stdin.write('q\n');
  const outcome = await captureRing.stopRecorder(child, closed);
  const exit = await closed;
  countWarnings([openLine]);
  const summary = frameRing ? await frameRing.finish() : undefined;
  stamper?.close();
  return { spawnedAt, outcome, exit, stdoutBytes, dtsWarnings, dtsWarningSample, stderrTail, summary, arrivals, fallbacks, ringErrors, clock: stamper?.state() };
}

/** The epoch ms clock.cs painted, from a gray crop of its barcode at `offset`, or null when row B is not row A's complement. */
function paintedTime(raw, offset) {
  const width = form.bits * form.cell;
  const middle = form.cell >> 1;
  let value = 0;
  for (let bit = 0; bit < form.bits; bit += 1) {
    const x = bit * form.cell + middle;
    const a = raw[offset + middle * width + x] < 128;
    const b = raw[offset + (form.cell + middle) * width + x] < 128;
    if (a === b) return null;
    value = value * 2 + (a ? 1 : 0);
  }
  return value;
}

/** Sets each written row's `painted` time: ffmpeg crops the barcode to raw gray, in one pass when frames 1..N are all on the drive. */
function decodePainted(dir, rows, passthrough) {
  const width = form.bits * form.cell;
  const height = 2 * form.cell;
  const size = width * height;
  const crop = ['-vf', `crop=${width}:${height}:${form.x}:${form.y},format=gray`];
  const written = rows.filter((row) => row.written);
  const bars = path.join(dir, 'bars.raw');
  if (written.length > 0 && written.every((row, i) => row.k === i + 1)) {
    const decode = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-start_number', '1', '-framerate', '1', '-i', 'frame-%05d.png', ...crop, ...passthrough, '-f', 'rawvideo', 'bars.raw'], { cwd: dir, encoding: 'utf8' });
    const raw = existsSync(bars) ? readFileSync(bars) : Buffer.alloc(0);
    rmSync(bars, { force: true });
    if (decode.status === 0 && raw.length === written.length * size) {
      written.forEach((row, i) => { row.painted = paintedTime(raw, i * size); });
      return 'one pass';
    }
  }
  for (const row of written) {
    const decode = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', row.file, ...crop, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'], { cwd: dir, maxBuffer: 4 * size });
    row.painted = decode.status === 0 && decode.stdout.length === size ? paintedTime(decode.stdout, 0) : null;
  }
  return 'per file';
}

/** min, p50, p95 and max to 0.1 ms, and the p95 of the absolute values. */
function stats(values) {
  const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  const round = (x) => Math.round(x * 10) / 10;
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return { n: 0 };
  const absolute = sorted.map(Math.abs).sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: round(sorted[0]),
    p50: round(quantile(sorted, 0.5)),
    p95: round(quantile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
    p95Abs: round(quantile(absolute, 0.95)),
  };
}

function readFramesLog(dir) {
  const headers = [];
  const packets = [];
  for (const line of readFileSync(path.join(dir, captureRing.CAPTURE_FRAMES_FILE), 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const record = JSON.parse(line);
    (record.record === 'stream' ? headers : packets).push(record);
  }
  return { headers, packets };
}

/** The grab time ffmpeg listed for each of its frames (from 0), in epoch ms. */
function readListedTimes(dir) {
  const listed = new Map();
  const file = path.join(dir, capturePlatform.FRAME_GRAB_TIMES_FILE);
  if (!existsSync(file)) return listed;
  for (const line of readFileSync(file, 'latin1').split('\n')) {
    const entry = frameGrabTimes.parseFrameGrabTimeLine(line);
    if (entry !== null) listed.set(entry.frame, entry.pts / (capturePlatform.FRAME_GRAB_TIME_BASE / 1000));
  }
  return listed;
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  // The extension's own probes, timed: each gives up after 5 s and then answers '' (a cold first start can).
  const timed = (probe) => {
    const startedAt = performance.now();
    const text = probe(ffmpeg);
    return { text, ms: Math.round(performance.now() - startedAt), chars: text.length };
  };
  const versionProbe = timed(captureHost.ffmpegVersionText);
  const helpProbe = timed(captureHost.ffmpegMetadataFilterHelpText);
  const versionText = versionProbe.text;
  const passthrough = capturePlatform.ffmpegPassthroughArgs(versionText);
  const supported = capturePlatform.ffmpegFrameGrabTimesSupported(helpProbe.text);
  const args = capturePlatform.ffmpegPipeCaptureArgsForPlatform(process.platform, process.env, options['video-size'], undefined, maxFps, passthrough, supported);
  const run = await capture(args, runDir, seconds, { ring: true, grabTimes: supported });

  const { headers, packets } = readFramesLog(runDir);
  const listed = readListedTimes(runDir);
  const rows = packets.map((packet) => ({
    k: packet.frameIndex,
    file: packet.file,
    written: packet.written,
    frameTime: packet.epochMs,
    grab: listed.get(packet.frameIndex - 1) ?? null,
    arrival: run.arrivals.get(packet.frameIndex) ?? null,
    mtime: packet.written ? statSync(path.join(runDir, packet.file)).mtimeMs : null,
    painted: null,
  }));
  const decodeMode = decodePainted(runDir, rows, passthrough);
  const written = rows.filter((row) => row.written);
  const decoded = rows.filter((row) => row.painted !== null);
  const frameMinusPainted = stats(decoded.map((row) => row.frameTime - row.painted));
  const checks = {
    grabTimesSupported: supported,
    recorderClock: run.clock?.clock === 'recorder',
    everyFrameTimedByItsGrab: rows.length > 0 && rows.every((row) => row.grab !== null && row.frameTime === row.grab),
    streamHeaderTimedByFirstGrab: headers.length > 0 && rows.length > 0 && headers[0].firstEpochMs === rows[0].frameTime,
    everyMtimeIsItsFrameTime: written.length > 0 && written.every((row) => Math.abs(row.mtime - row.frameTime) <= MTIME_TOLERANCE_MS),
    enoughFramesDecoded: decoded.length > 0 && decoded.length >= MIN_DECODED_FRACTION * written.length,
    p50Within20Ms: frameMinusPainted.n > 0 && Math.abs(frameMinusPainted.p50) <= TARGET_P50_MS,
    p95AbsWithin40Ms: frameMinusPainted.n > 0 && frameMinusPainted.p95Abs <= TARGET_P95_ABS_MS,
    noNonMonotonicDtsWarning: run.dtsWarnings === 0,
    ffmpegQuitOnStop: run.outcome === 'quit' && run.exit.code === 0,
    ringWithoutError: run.ringErrors.length === 0,
  };

  let control = null;
  if (controlSeconds > 0 && supported) {
    const at = args.indexOf('-enc_time_base');
    const controlArgs = [...args.slice(0, at), ...args.slice(at + 2)];
    const controlDir = `${runDir}-control`;
    const controlRun = await capture(controlArgs, controlDir, controlSeconds, { ring: false, grabTimes: false });
    control = {
      seconds: controlSeconds,
      args: controlArgs,
      framesListed: readListedTimes(controlDir).size,
      dtsWarnings: controlRun.dtsWarnings,
      dtsWarningSample: controlRun.dtsWarningSample,
      exit: controlRun.exit,
    };
    rmSync(controlDir, { recursive: true, force: true });
  }

  for (const name of [captureRing.CAPTURE_FRAMES_FILE, captureRing.CAPTURE_RING_FILE, capturePlatform.FRAME_GRAB_TIMES_FILE]) {
    if (existsSync(path.join(runDir, name))) copyFileSync(path.join(runDir, name), path.join(outDir, name));
  }
  const sample = written[Math.min(9, written.length - 1)];
  if (sample) {
    spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', sample.file, '-vf', `crop=${form.bits * form.cell}:${2 * form.cell}:${form.x}:${form.y}`, path.join(outDir, `bar-${sample.file}`)], { cwd: runDir });
  }
  const { summary } = run;
  const result = {
    schema: 'labview-benchmark-actor/frame-clock-probe@1',
    requirement: 'LBA-REQ-117',
    pass: Object.values(checks).every(Boolean),
    checks,
    targets: { frameMinusPaintedP50AbsMs: TARGET_P50_MS, frameMinusPaintedP95AbsMs: TARGET_P95_ABS_MS, minDecodedFraction: MIN_DECODED_FRACTION, mtimeToleranceMs: MTIME_TOLERANCE_MS },
    host: {
      platform: process.platform,
      node: process.version,
      ffmpeg: versionText.split(/\r?\n/)[0],
      probes: { versionMs: versionProbe.ms, versionChars: versionProbe.chars, metadataHelpMs: helpProbe.ms, metadataHelpChars: helpProbe.chars },
      screen: `${form.screenWidth}x${form.screenHeight}`,
      barcode: { x: form.x, y: form.y, bits: form.bits, cell: form.cell },
    },
    capture: {
      seconds,
      maxFps,
      args,
      startedAt: new Date(run.spawnedAt).toISOString(),
      stop: run.outcome,
      exit: run.exit,
      dtsWarnings: run.dtsWarnings,
      dtsWarningSample: run.dtsWarningSample,
      clock: run.clock ?? null,
      fallbacks: run.fallbacks,
      ringErrors: run.ringErrors,
    },
    counts: {
      frames: rows.length,
      written: written.length,
      deferred: summary.framesDeferred,
      lost: summary.framesLost,
      listed: listed.size,
      timedByGrab: rows.filter((row) => row.grab !== null && row.frameTime === row.grab).length,
      decoded: decoded.length,
      decodeMode,
      streams: headers.length,
    },
    achievedFps: capturePlatform.achievedFramesPerSecond(rows.map((row) => row.frameTime)),
    firstGrabAfterSpawnMs: rows.length > 0 ? Math.round(rows[0].frameTime - run.spawnedAt) : null,
    frameMinusPaintedMs: frameMinusPainted,
    arrivalMinusPaintedMs: stats(decoded.filter((row) => row.arrival !== null).map((row) => row.arrival - row.painted)),
    arrivalMinusFrameMs: stats(rows.filter((row) => row.arrival !== null).map((row) => row.arrival - row.frameTime)),
    mtimeMinusFrameMs: stats(written.map((row) => row.mtime - row.frameTime)),
    ring: { framesReceived: summary.framesReceived, framesWritten: summary.framesWritten, peakUsedBytes: summary.peakUsedBytes, drainMBps: summary.drainMBps, maxFrameWriteMs: summary.maxFrameWriteMs },
    control,
    stderrTail: run.stderrTail.slice(-1200),
  };
  writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(path.join(outDir, 'rows.json'), `${JSON.stringify(rows)}\n`);
  console.log(JSON.stringify({
    pass: result.pass,
    failed: Object.keys(checks).filter((name) => !checks[name]),
    counts: result.counts,
    frameMinusPaintedMs: result.frameMinusPaintedMs,
    arrivalMinusPaintedMs: result.arrivalMinusPaintedMs,
    dtsWarnings: run.dtsWarnings,
    controlDtsWarnings: control?.dtsWarnings ?? null,
  }));
  return result.pass;
}

main().then(
  (pass) => { process.exitCode = pass ? 0 : 1; },
  (error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    try {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ requirement: 'LBA-REQ-117', pass: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`);
    } catch {
      /* the error is on stderr */
    }
    process.exitCode = 2;
  },
);
