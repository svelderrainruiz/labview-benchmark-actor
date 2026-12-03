// LBA-REQ-112 (PR #11): runs the extension's exact GNOME-recording extraction arguments through a real ffmpeg on
// synthetic recordings (testsrc2, no desktop) and checks what it keeps against the slot rule computed from
// ffprobe's frame times. Writes wayland-probe.json beside this file, or to the path given as the first argument.
//   npm run compile && node test/fixtures/capture-fps/wayland-probe.mjs [out.json]
// FFMPEG_BIN names a folder holding ffmpeg and ffprobe; without it, on Windows, the gyan.dev release build is
// downloaded into LBA_PROBE_DIR (default: <tmp>/lba-wayland-probe). Relative paths are taken from the working directory
// the probe starts in.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const platform = require(join(here, '..', '..', '..', 'out', 'capturePlatform.js'));
const host = require(join(here, '..', '..', '..', 'out', 'captureHost.js'));
// Extraction runs in each case's folder, so every path the probe hands ffmpeg is made absolute against where it started.
const root = resolve(process.env.LBA_PROBE_DIR ?? join(tmpdir(), 'lba-wayland-probe'));
const outFile = resolve(process.argv[2] ?? join(here, 'wayland-probe.json'));
mkdirSync(root, { recursive: true });

let bin = process.env.FFMPEG_BIN ? resolve(process.env.FFMPEG_BIN) : undefined;
if (!bin) {
  if (process.platform !== 'win32') throw new Error('set FFMPEG_BIN to a folder holding ffmpeg and ffprobe');
  const zip = join(root, 'ffmpeg.zip');
  // A fresh Windows Sandbox can take a while before its DNS answers, so the download is tried for up to a minute.
  for (let attempt = 1; !existsSync(zip); attempt += 1) {
    try {
      const response = await fetch('https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip');
      if (!response.ok) throw new Error(`download ${response.status}`);
      writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (attempt === 6) throw error;
      console.log(`ffmpeg download attempt ${attempt} failed (${error.cause?.code ?? error.message}); retrying in 10 s`);
      await new Promise((resolve) => setTimeout(resolve, 10000));
    }
  }
  execFileSync('tar', ['-xf', zip, '-C', root]);
  bin = join(root, readdirSync(root).find((name) => name.startsWith('ffmpeg-') && !name.endsWith('.zip')), 'bin');
}
const exe = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = join(bin, `ffmpeg${exe}`);
const ffprobe = join(bin, `ffprobe${exe}`);
const versionText = host.ffmpegVersionText(ffmpeg);
const passthrough = platform.ffmpegPassthroughArgs(versionText);
console.log(versionText.split(/\r?\n/)[0]);
console.log('passthrough', passthrough.join(' '));

// Each source is what GNOME might give: a steady rate, a rate with jittered timestamps, a gap where nothing changed.
const sources = {
  steady30: { rate: 30, setpts: 'PTS' },
  gap30: { rate: 30, select: 'not(between(t,1,2))', setpts: 'PTS' },
  jitter12: { rate: 12, setpts: '(N/12+0.006*sin(N*7))/TB' },
  jitter13: { rate: 13, setpts: '(N/13+0.005*sin(N*5))/TB' },
};
const cases = [
  ['steady30', 60], ['steady30', 30], ['steady30', 12.5], ['steady30', 12],
  ['gap30', 60], ['gap30', 12.5],
  ['jitter12', 12], ['jitter13', 12.5], ['jitter13', 13],
];
const failures = [];
const report = [];
for (const [sourceName, sourceSpec] of Object.entries(sources)) {
  const filters = [...(sourceSpec.select ? [`select='${sourceSpec.select}'`] : []), 'settb=1/90000', `setpts=${sourceSpec.setpts}`].join(',');
  const video = join(root, `${sourceName}.mp4`);
  // The encoder's own time base would otherwise be 1/rate, which rounds the jitter back onto the regular grid.
  execFileSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=${sourceSpec.rate}`, '-t', '4',
    '-vf', filters, ...passthrough, '-enc_time_base', '1:90000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-video_track_timescale', '90000', video]);
  sourceSpec.video = video;
  // ffprobe before 5.0 names a frame's time pkt_pts_time, and its CSV writer can append a separator to a frame with side
  // data (x264's first), so the times are read as JSON under either name.
  const probed = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time,pkt_pts_time', '-of', 'json', video], { encoding: 'utf8' }));
  sourceSpec.times = (probed.frames ?? []).map((frame) => Number(frame.pts_time ?? frame.pkt_pts_time));
  if (sourceSpec.times.length === 0 || !sourceSpec.times.every(Number.isFinite)) throw new Error(`ffprobe gave no frame times for ${sourceName}`);
  // How far ffprobe finds the frames from the recording's regular 1/rate grid: above 1 ms only if the jitter survived.
  const [t0] = sourceSpec.times;
  sourceSpec.jitterMs = Number((Math.max(...sourceSpec.times.map((t) => Math.abs(t - t0 - Math.round((t - t0) * sourceSpec.rate) / sourceSpec.rate))) * 1000).toFixed(3));
  const jittered = sourceSpec.setpts !== 'PTS';
  if (jittered && !(sourceSpec.jitterMs > 1)) failures.push(`${sourceName}: ffprobe finds the frames at most ${sourceSpec.jitterMs} ms from the 1/${sourceSpec.rate} s grid, so the jitter did not survive encoding`);
  if (!jittered && !(sourceSpec.jitterMs < 0.02)) failures.push(`${sourceName}: a steady recording is ${sourceSpec.jitterMs} ms off its grid`);
}
for (const [sourceName, maxFps] of cases) {
  const source = sources[sourceName];
  const dir = join(root, `${sourceName}-at-${maxFps}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  const args = platform.waylandFrameExtractionArgs(source.video, join(dir, 'frame-%05d.png'), maxFps, passthrough);
  execFileSync(ffmpeg, args, { cwd: dir, timeout: 120000, windowsHide: true });
  const listed = platform.waylandFrameTimes(readFileSync(join(dir, platform.WAYLAND_FRAME_TIMES_FILE), 'utf8'));
  const frames = readdirSync(dir).filter((name) => /^frame-\d+\.png$/.test(name)).sort();
  const hashes = new Set(frames.map((name) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')));
  // The slot rule: keep a frame when its centred 1/maximum slot is later than the last kept frame's.
  const expected = [];
  for (const t of source.times) if (expected.length === 0 || Math.round(t * maxFps) > Math.round(expected.at(-1) * maxFps)) expected.push(t);
  // What uncentred slots (floor) would keep, for comparison: at the recording's own rate jitter splits them.
  const floorKept = [];
  for (const t of source.times) if (floorKept.length === 0 || Math.floor(t * maxFps) > Math.floor(floorKept.at(-1) * maxFps)) floorKept.push(t);
  const slots = listed.map((t) => Math.round(t * maxFps));
  const span = listed.at(-1) - listed[0];
  const achieved = span > 0 ? (listed.length - 1) / span : null;
  const row = {
    source: sourceName, maxFps, sourceFrames: source.times.length, sourceJitterMs: source.jitterMs, kept: frames.length, timed: listed.length, uniqueImages: hashes.size,
    expected: expected.length, floorRuleKept: floorKept.length, achievedFps: achieved === null ? null : Number(achieved.toFixed(2)),
    largestGapS: Number(Math.max(...listed.slice(1).map((t, i) => t - listed[i])).toFixed(3)),
  };
  report.push(row);
  const check = (ok, what) => { if (!ok) failures.push(`${sourceName} at ${maxFps}: ${what}`); };
  check(frames.length === listed.length, `${frames.length} PNGs but ${listed.length} times`);
  check(hashes.size === frames.length, `${frames.length - hashes.size} duplicate PNG(s)`);
  check(listed.length === expected.length && listed.every((t, i) => Math.abs(t - expected[i]) < 2e-6), `times ${listed.slice(0, 6)}... differ from the slot rule ${expected.slice(0, 6)}...`);
  check(slots.every((slot, i) => i === 0 || slot > slots[i - 1]), 'two frames in one slot');
  check(listed.every((t) => source.times.some((s) => Math.abs(s - t) < 2e-6)), 'a time not in the recording');
  if (maxFps >= source.rate) check(listed.length === source.times.length, `a maximum at or above the ${source.rate} fps recording dropped ${source.times.length - listed.length} frame(s)`);
  if (sourceName === 'gap30') check(row.largestGapS > 0.9, 'the 1 s gap was filled');
}
console.table(report);
writeFileSync(outFile, `${JSON.stringify({ ffmpeg: versionText.split(/\r?\n/)[0], passthrough, report, failures }, null, 2)}\n`);
if (failures.length > 0) {
  console.log(failures.join('\n'));
  process.exit(1);
}
console.log(`wayland-probe: PASS (${report.length} cases)`);
