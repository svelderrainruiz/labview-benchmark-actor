#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sourceUrl = new URL('../src/capturePlatform.ts', import.meta.url);
let capturePlatform;
try {
  capturePlatform = await import(sourceUrl.href);
} catch (error) {
  if (error?.code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw error;
  const { default: ts } = await import('typescript');
  const source = readFileSync(sourceUrl, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
    fileName: 'capturePlatform.ts',
  }).outputText;
  capturePlatform = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
}
const {
  achievedFramesPerSecond,
  captureFpsOf,
  captureMaxFps,
  captureMetadataForPlatform,
  ffmpegCaptureArgsForPlatform,
  ffmpegFrameGrabTimesSupported,
  ffmpegPassthroughArgs,
  ffmpegPipeCaptureArgsForPlatform,
  gnomeScreencastScript,
  labviewCandidatesForPlatform,
  linuxSamplerScript,
  parseX11DisplaySize,
  waylandFrameExtractionArgs,
  waylandFrameTimes,
  x11DisplayForCapture,
} = capturePlatform;

assert.equal(
  labviewCandidatesForPlatform('linux')[0],
  '/usr/local/natinst/LabVIEW-2026-64/labview',
);
assert.match(labviewCandidatesForPlatform('win32')[0], /Program Files/);
assert.equal(x11DisplayForCapture({ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }), ':0');
assert.throws(() => x11DisplayForCapture({ XDG_SESSION_TYPE: 'x11' }), /requires DISPLAY/);
assert.throws(() => x11DisplayForCapture({ DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }), /requires an Xorg session/);
assert.deepEqual(
  ffmpegCaptureArgsForPlatform('linux', '/tmp/frame-%05d.png', { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, '1920x1080'),
  ['-y', '-f', 'x11grab', '-framerate', '12', '-video_size', '1920x1080', '-draw_mouse', '0', '-i', ':0', '/tmp/frame-%05d.png'],
);
assert.throws(
  () => ffmpegCaptureArgsForPlatform('linux', '/tmp/frame.png', { XDG_SESSION_TYPE: 'x11' }),
  /requires DISPLAY/,
);
assert.throws(
  () => ffmpegCaptureArgsForPlatform('linux', '/tmp/frame.png', { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }),
  /requires an Xorg session/,
);
assert.throws(
  () => ffmpegCaptureArgsForPlatform('linux', '/tmp/frame.png', { DISPLAY: ':0' }),
  /requires an Xorg session/,
);
assert.throws(
  () => ffmpegCaptureArgsForPlatform('linux', '/tmp/frame.png', { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }),
  /desktop dimensions/,
);
assert.equal(parseX11DisplaySize('screen #0:\n  dimensions:    1920x1080 pixels (508x285 millimeters)'), '1920x1080');
assert.throws(() => parseX11DisplaySize('dimensions unavailable'), /did not report/);
assert.deepEqual(
  captureMetadataForPlatform('linux'),
  { workload: 'labview-launch', plane: 'LINUX', source: 'ffmpeg-x11grab' },
);
assert.deepEqual(
  captureMetadataForPlatform('linux', 'wayland'),
  { workload: 'labview-launch', plane: 'LINUX', source: 'gnome-shell-screencast' },
);
assert.match(gnomeScreencastScript(), /org\.gnome\.Shell\.Screencast/);
assert.match(gnomeScreencastScript(), /framerate.*12/);
assert.match(gnomeScreencastScript(), /StopScreencast/);
assert.match(gnomeScreencastScript(), /GLibUnix\.signal_add/);
const sampler = linuxSamplerScript('/tmp/resources.jsonl');
assert.match(sampler, /epoch_ms\(\)/);
assert.match(sampler, /date \+%s%N/);
assert.match(sampler, /\$\{ns:0:\$\{#ns\}-6\}/);
assert.doesNotMatch(sampler, /date \+%s%3N/);
assert.match(sampler, /\/proc\/stat/);
assert.match(sampler, /MemAvailable/);
assert.match(sampler, /"cpuPct"/);
assert.match(sampler, /"ramMb"/);
assert.match(sampler, /\/proc\/diskstats/);
assert.match(sampler, /writeMBs/);
assert.match(sampler, /\/1000000/);
assert.doesNotMatch(sampler, /\/1048576/);
assert.doesNotMatch(sampler, /"diskPct":0/);

// LBA-REQ-112 (#8): a maximum frame rate of at least 1 with no upper limit, fractions allowed; passthrough so no copies are added.
for (const fps of [1, 1.3, 12, 12.5, 30, 30.01, 60, 240]) assert.equal(captureMaxFps(fps), fps);
for (const bad of [0.99, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '12', null, undefined]) {
  assert.throws(() => captureMaxFps(bad), /^Error: labviewBenchmarkActor\.captureMaxFps must be a number of frames per second of at least 1, such as 12, 12\.5 or 1\.3$/);
}
for (const [version, mode] of [
  ['ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers', '-vsync'],
  ['ffmpeg version 5.0.3 Copyright (c) 2000-2022', '-vsync'],
  ['ffmpeg version 5.1 Copyright (c) 2000-2022', '-fps_mode'],
  ['ffmpeg version n7.1.1 Copyright (c) 2000-2025', '-fps_mode'],
  ['ffmpeg version 8.1.2-full_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers', '-fps_mode'],
  ['ffmpeg version 10.0 Copyright', '-fps_mode'],
  ['ffmpeg version N-112345-gabcdef Copyright (c) 2000-2025', '-vsync'],
  ['some banner\nffmpeg version 6.0 Copyright', '-fps_mode'],
  ['', '-vsync'],
]) {
  assert.deepEqual(ffmpegPassthroughArgs(version), [mode, 'passthrough'], version);
}
assert.deepEqual(
  ffmpegPipeCaptureArgsForPlatform('win32', {}, undefined, undefined, 12.5, ['-fps_mode', 'passthrough']),
  ['-y', '-f', 'gdigrab', '-framerate', '12.5', '-i', 'desktop', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
);
assert.deepEqual(ffmpegCaptureArgsForPlatform('win32', 'f-%05d.png', {}, undefined, undefined, 1.3).slice(0, 5), ['-y', '-f', 'gdigrab', '-framerate', '1.3']);
// LBA-REQ-117 (#19): an ffmpeg whose metadata filter has the direct option (4.3 and later) lists each frame's grab time,
// as an integer pts in microseconds of the wall clock, in frame-grab-times.txt in the folder it runs in, before it
// writes the frame; without the option the arguments are exactly as before.
const listsGrabTimes = ['-copyts', '-vf', 'settb=1/1000000,metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:direct=1:file=frame-grab-times.txt', '-enc_time_base', '1/1000000'];
assert.deepEqual(
  ffmpegPipeCaptureArgsForPlatform('win32', {}, undefined, undefined, 12, ['-fps_mode', 'passthrough'], true),
  ['-y', '-f', 'gdigrab', '-framerate', '12', '-i', 'desktop', '-fps_mode', 'passthrough', ...listsGrabTimes, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
);
assert.deepEqual(
  ffmpegPipeCaptureArgsForPlatform('linux', { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11' }, '1920x1080', 60, undefined, ['-vsync', 'passthrough'], true),
  ['-y', '-f', 'x11grab', '-framerate', '1/60', '-video_size', '1920x1080', '-draw_mouse', '0', '-i', ':1', '-vsync', 'passthrough', ...listsGrabTimes, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
);
assert.deepEqual(
  ffmpegPipeCaptureArgsForPlatform('win32', {}, undefined, undefined, 12.5, ['-fps_mode', 'passthrough'], false),
  ['-y', '-f', 'gdigrab', '-framerate', '12.5', '-i', 'desktop', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
);
// The times are listed before ffmpeg's rate conversion: only passthrough keeps one listed time per frame written.
assert.throws(() => ffmpegPipeCaptureArgsForPlatform('win32', {}, undefined, undefined, 12, [], true), /^Error: ffmpeg can list each frame's grab time only with its passthrough option/);
const metadataHelp = (indent, options) => [
  'Filter metadata',
  '  Manipulate video frame metadata.',
  'metadata AVOptions:',
  ...options.map(([name, type, help]) => `${indent}${name.padEnd(18)}${type.padEnd(13)}..FV....... ${help}`),
  '',
  "This filter has support for timeline through the 'enable' option.",
].join('\n');
const fileOption = ['file', '<string>', 'set file where to print metadata information'];
const directOption = ['direct', '<boolean>', 'reduce buffering when printing to user-set file or pipe (default false)'];
assert.equal(ffmpegFrameGrabTimesSupported(metadataHelp('   ', [fileOption, directOption])), true, 'ffmpeg 8 indents its options by three spaces');
assert.equal(ffmpegFrameGrabTimesSupported(metadataHelp('  ', [fileOption, directOption])), true, 'ffmpeg 4.4 indents them by two');
assert.equal(ffmpegFrameGrabTimesSupported(metadataHelp('  ', [fileOption])), false, 'ffmpeg 4.2 and earlier have no direct option');
assert.equal(ffmpegFrameGrabTimesSupported(metadataHelp('   ', [fileOption, ['directory', '<string>', 'not the direct option']])), false);
assert.equal(ffmpegFrameGrabTimesSupported(metadataHelp('   ', [['file', '<string>', 'set file, direct to disk']])), false);
assert.equal(ffmpegFrameGrabTimesSupported("Unknown filter 'metadata'.\n"), false);
assert.equal(ffmpegFrameGrabTimesSupported(''), false, 'an ffmpeg that cannot say lists no grab times');
assert.deepEqual(ffmpegCaptureArgsForPlatform('win32', 'f-%05d.png', {}, undefined, undefined, 240).slice(0, 5), ['-y', '-f', 'gdigrab', '-framerate', '240']);
assert.throws(() => ffmpegCaptureArgsForPlatform('win32', 'f-%05d.png', {}, undefined, undefined, 0.5), /captureMaxFps/);
assert.match(gnomeScreencastScript(12.5), /framerate: new GLib\.Variant\("i", 13\)/);
assert.match(gnomeScreencastScript(1.3), /framerate: new GLib\.Variant\("i", 2\)/);
assert.match(gnomeScreencastScript(60.5), /framerate: new GLib\.Variant\("i", 61\)/);
assert.match(gnomeScreencastScript(), /framerate: new GLib\.Variant\("i", 12\)/);
assert.throws(() => gnomeScreencastScript(0.5), /captureMaxFps/);
// The recorder's framerate is a signed 32-bit integer: a maximum past it asks for its top, never a value GJS refuses.
assert.match(gnomeScreencastScript(2147483647), /framerate: new GLib\.Variant\("i", 2147483647\)/);
assert.match(gnomeScreencastScript(2147483646.5), /framerate: new GLib\.Variant\("i", 2147483647\)/);
assert.match(gnomeScreencastScript(2147483647.5), /framerate: new GLib\.Variant\("i", 2147483647\)/);
assert.match(gnomeScreencastScript(1e300), /framerate: new GLib\.Variant\("i", 2147483647\)/);
// The GNOME recording's frames are selected, never resampled: the first in each 1/maximum slot, written with passthrough.
assert.deepEqual(waylandFrameExtractionArgs('/run/visible-desktop.mp4', '/run/frame-%05d.png', 12.5, ['-fps_mode', 'passthrough']), [
  '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', '/run/visible-desktop.mp4',
  '-vf', "select='isnan(prev_selected_t)+gt(round(t*12.5),round(prev_selected_t*12.5))',settb=1/1000000,metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:file=wayland-frame-times.txt",
  '-fps_mode', 'passthrough', '/run/frame-%05d.png',
]);
assert.deepEqual(waylandFrameExtractionArgs('v.mp4', 'f-%05d.png', 60, ['-vsync', 'passthrough']).slice(-3), ['-vsync', 'passthrough', 'f-%05d.png']);
assert.throws(() => waylandFrameExtractionArgs('v.mp4', 'f-%05d.png', 0.5, ['-vsync', 'passthrough']), /captureMaxFps/);
// Past the recorder's top (2,147,483,647) every recorded frame is kept: no slot selection, whose t*maximum overflows at 1e308.
const timedOnly = 'settb=1/1000000,metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:file=wayland-frame-times.txt';
assert.equal(waylandFrameExtractionArgs('v.mp4', 'f-%05d.png', 1e308, ['-vsync', 'passthrough'])[7], timedOnly);
assert.equal(waylandFrameExtractionArgs('v.mp4', 'f-%05d.png', 2147483647.5, ['-vsync', 'passthrough'])[7], timedOnly);
assert.equal(waylandFrameExtractionArgs('v.mp4', 'f-%05d.png', 2147483647, ['-vsync', 'passthrough'])[7],
  `select='isnan(prev_selected_t)+gt(round(t*2147483647),round(prev_selected_t*2147483647))',${timedOnly}`);
// Each time comes from the integer pts in microseconds: ffmpeg 4.4 prints pts_time to six significant digits, 10000.2 for
// both of the frames 83 ms apart at 10,000.17 and 10,000.25 s.
assert.deepEqual(waylandFrameTimes('frame:0    pts:0       pts_time:0\nlba_frame=1\nframe:1    pts:200000  pts_time:0.2\r\nlba_frame=1\r\nframe:12   pts:10240000 pts_time:10.24\nlba_frame=1\n'), [0, 0.2, 10.24]);
assert.deepEqual(waylandFrameTimes('frame:120001 pts:10000083333 pts_time:10000.1\nlba_frame=1\nframe:120002 pts:10000166667 pts_time:10000.2\nlba_frame=1\nframe:120003 pts:10000250000 pts_time:10000.2\nlba_frame=1\n'), [10000.083333, 10000.166667, 10000.25]);
assert.deepEqual(waylandFrameTimes(''), []);
assert.throws(() => waylandFrameTimes('frame:0    pts:NOPTS   pts_time:NOPTS\nlba_frame=1\n'), /^Error: ffmpeg listed a frame of the GNOME recording with no time \(NOPTS\)$/);
assert.throws(() => waylandFrameTimes('frame:0    pts:0.5     pts_time:0.5\nlba_frame=1\n'), /no time \(0\.5\)$/);
assert.equal(captureFpsOf({ workload: 'labview-launch', framesPerSecond: 12.5 }), 12.5);
assert.equal(captureFpsOf({ workload: 'labview-launch', framesPerSecond: 240 }), 240);
assert.throws(() => captureFpsOf({ workload: 'labview-launch', framesPerSecond: 0.5 }), /captureMaxFps/);
// #134: the local-model loop's desktop rate keeps its own ceiling of 30.
assert.throws(() => captureFpsOf({ workload: 'desktop-capture', framesPerSecond: 31 }), /at most 30 frames per second/);
assert.equal(captureFpsOf({ workload: 'labview-launch' }), 12);
assert.equal(achievedFramesPerSecond([]), null);
assert.equal(achievedFramesPerSecond([5]), null);
assert.equal(achievedFramesPerSecond([5, 5]), null);
assert.equal(achievedFramesPerSecond([0, 80, 160]), 12.5);

// The real Windows Sandbox measurement: each case's achieved rate comes back from its arrivals, and only the
// constant-rate default at a maximum the host cannot reach writes copies (300 frames from 147 grabbed).
const probe = JSON.parse(readFileSync(new URL('./fixtures/capture-fps/sandbox-fps-probe.json', import.meta.url), 'utf8'));
assert.equal(probe.schema, 'lba-sandbox-fps-probe@1');
assert.equal(probe.cases.length, 7);
for (const sample of probe.cases) {
  const achieved = achievedFramesPerSecond(sample.arrivalsS.map((seconds) => seconds * 1000));
  assert.ok(Math.abs(achieved - sample.achievedFps) < 0.001, `${sample.case}: ${achieved} vs ${sample.achievedFps}`);
  const maximum = Number(/^r([\d.]+)-/.exec(sample.case)[1]);
  assert.ok(achieved <= maximum + 0.01, `${sample.case}: never faster than its maximum`);
  const passthrough = sample.args.includes('passthrough');
  assert.equal(sample.written > sample.captured, !passthrough && achieved < maximum - 1, `${sample.case}: only CFR below the maximum pads with copies`);
}

console.log('capture-platform: PASS');
