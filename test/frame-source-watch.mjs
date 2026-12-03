#!/usr/bin/env node
// LBA-REQ-116 (#17): the capture's frame source watch. A fake clock and timer drive it: the stall threshold, a stall
// reported once and cleared by a later frame, the status rewritten at the tick's pace and never per frame, a recorder
// exit during the capture (code or signal, the end of stderr), and no timer left once it stops.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'out');
const {
  FRAME_SOURCE_STALL_FLOOR_MS,
  FRAME_SOURCE_TICK_MS,
  FrameSourceWatch,
  frameSourceReport,
  frameSourceStallMs,
  stderrTailLines,
} = require(join(out, 'frameSourceWatch.js'));

// A watch on a fake clock: `advance` moves the clock and runs the timer's ticks that fall due.
function harness(stallMs = 5000, recorder = 'ffmpeg') {
  const h = { clock: 1_700_000_000_000, events: [], timers: [], cleared: [] };
  h.watch = new FrameSourceWatch({
    stallMs,
    recorder,
    onChange: (status, event) => h.events.push({ event, status }),
    now: () => h.clock,
    setInterval: (tick, ms) => {
      const timer = { tick, ms };
      h.timers.push(timer);
      return timer;
    },
    clearInterval: (timer) => h.cleared.push(timer),
  });
  h.running = () => h.timers.filter((timer) => !h.cleared.includes(timer));
  h.advance = (ms) => {
    h.clock += ms;
    for (const timer of h.running()) timer.tick();
  };
  h.names = () => h.events.map((e) => e.event);
  return h;
}

// The threshold: ten frame periods, at least 5 s.
assert.equal(FRAME_SOURCE_STALL_FLOOR_MS, 5000);
assert.equal(frameSourceStallMs(1 / 12), 5000);
assert.equal(frameSourceStallMs(0.5), 5000);
assert.equal(frameSourceStallMs(1 / 1.3), 7693);
assert.equal(frameSourceStallMs(1), 10000);
assert.equal(frameSourceStallMs(60), 600000);

// start() reports the source running at once and sets the timer at the tick period.
{
  const h = harness();
  h.watch.start();
  assert.deepEqual(h.names(), ['progress']);
  assert.equal(h.events[0].status.state, 'running');
  assert.equal(h.events[0].status.frames, 0);
  assert.equal(h.events[0].status.lastFrameAt, null);
  assert.equal(h.events[0].status.stallThresholdMs, 5000);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, FRAME_SOURCE_TICK_MS);
  assert.equal(FRAME_SOURCE_TICK_MS, 1000);
  assert.equal(h.watch.watching, true);
  h.watch.start();
  assert.equal(h.timers.length, 1, 'a second start sets no second timer');
  assert.deepEqual(h.names(), ['progress']);
}

// Frames are only counted: the status is rewritten at a tick, once, however many frames came in between, and not at a
// tick with no new frame.
{
  const h = harness();
  h.watch.start();
  const frameMs = h.clock + 100;
  for (let n = 1; n <= 12; n += 1) h.watch.frames(n, frameMs);
  assert.equal(h.events.length, 1, 'no status per frame');
  h.advance(1000);
  assert.deepEqual(h.names(), ['progress', 'progress']);
  assert.equal(h.events[1].status.frames, 12);
  assert.equal(h.events[1].status.lastFrameAt, new Date(frameMs).toISOString());
  assert.equal(h.events[1].status.updatedAt, new Date(h.clock).toISOString());
  h.advance(1000);
  assert.equal(h.events.length, 2, 'nothing new, nothing written');
  h.watch.frames(12, h.clock);
  h.advance(1000);
  assert.equal(h.events.length, 2, 'the same count is not a new frame');
  assert.equal(h.watch.status().lastFrameAt, new Date(frameMs).toISOString(), 'the same count keeps the last frame time');
  h.watch.frames(13);
  assert.equal(h.watch.status().lastFrameAt, new Date(h.clock).toISOString(), 'a frame without a time is taken now');
  h.advance(1000);
  assert.equal(h.events.length, 3);
  assert.equal(h.events[2].status.frames, 13);
}

// The stall: no frame for MORE than the threshold, measured from the last frame (from start() before any frame);
// one report for the episode, however many ticks it lasts.
{
  const h = harness(5000);
  h.watch.start();
  h.advance(5000);
  assert.deepEqual(h.names(), ['progress'], 'exactly the threshold is not a stall');
  h.advance(1);
  assert.deepEqual(h.names(), ['progress', 'stalled']);
  const stalled = h.events[1].status;
  assert.equal(stalled.state, 'stalled');
  assert.equal(stalled.reason, 'no frame for more than 5 s');
  assert.equal(stalled.stalls, 1);
  assert.equal(stalled.frames, 0);
  assert.equal(h.watch.state, 'stalled');
  for (let i = 0; i < 10; i += 1) h.advance(1000);
  assert.deepEqual(h.names(), ['progress', 'stalled'], 'a stall is reported once');
  assert.equal(h.watch.watching, true, 'the watch goes on through a stall');
  h.watch.frames(1);
  h.advance(1000);
  assert.deepEqual(h.names(), ['progress', 'stalled', 'resumed']);
  const resumed = h.events[2].status;
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.reason, null);
  assert.equal(resumed.frames, 1);
  assert.equal(resumed.stalls, 1);
  // The next stall is measured from that frame, and counted as a second one.
  const lastFrame = h.clock - 1000;
  h.clock = lastFrame + 5000;
  for (const timer of h.running()) timer.tick();
  assert.equal(h.events.length, 3, 'measured from the last frame, not from start');
  h.advance(1);
  assert.deepEqual(h.names(), ['progress', 'stalled', 'resumed', 'stalled']);
  assert.equal(h.events[3].status.stalls, 2);
  assert.equal(h.events[3].status.lastFrameAt, new Date(lastFrame).toISOString());
}

// A frame counted before start() (between the recorder's spawn and the handover) times the stall from that frame.
{
  const h = harness(5000);
  h.watch.frames(3, h.clock);
  h.clock += 4000;
  h.watch.start();
  h.advance(1001);
  assert.deepEqual(h.names(), ['progress', 'stalled']);
  assert.equal(h.events[0].status.frames, 3);
}

// Before any frame, the stall is timed from the handover, not from when the watch was made.
{
  const h = harness(5000);
  h.clock += 4000;
  h.watch.start();
  h.advance(5000);
  assert.deepEqual(h.names(), ['progress'], 'timed from start()');
  h.advance(1);
  assert.deepEqual(h.names(), ['progress', 'stalled']);
}

// A recorder exit during the capture: one report with the exit code, the end of stderr, the frames and the last
// frame's time; the timer is cleared and nothing is reported after it.
{
  const h = harness(5000);
  h.watch.start();
  h.watch.frames(4, h.clock + 200);
  h.advance(1000);
  const lastFrameAt = new Date(h.clock - 800).toISOString();
  const stderr = `${Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n')}\n\n`;
  h.watch.recorderExited({ code: 1, signal: null, stderrTail: stderr });
  assert.deepEqual(h.names(), ['progress', 'progress', 'stopped']);
  const stopped = h.events[2].status;
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.reason, 'ffmpeg exited with exit code 1 during the capture');
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.signal, null);
  assert.equal(stopped.frames, 4);
  assert.equal(stopped.lastFrameAt, lastFrameAt);
  assert.equal(stopped.stderrTail, Array.from({ length: 10 }, (_, i) => `line ${i + 5}`).join('\n'));
  assert.equal(h.watch.watching, false);
  assert.equal(h.cleared.length, 1);
  assert.equal(h.cleared[0], h.timers[0]);
  h.watch.recorderExited({ code: 1, signal: null });
  h.advance(60000);
  h.watch.start();
  assert.equal(h.events.length, 3, 'an exit is reported once, and the watch stays stopped');
  assert.equal(h.timers.length, 1);
  assert.equal(h.watch.state, 'stopped');
  h.watch.stop();
  assert.equal(h.cleared.length, 1);
}

// A signal names the signal; a stalled source that exits is stopped, with the stall count kept.
{
  const h = harness(5000, 'the GNOME Shell recorder');
  h.watch.start();
  h.advance(6000);
  h.watch.recorderExited({ code: null, signal: 'SIGSEGV', stderrTail: '' });
  const stopped = h.events.at(-1).status;
  assert.equal(stopped.reason, 'the GNOME Shell recorder exited with signal SIGSEGV during the capture');
  assert.equal(stopped.signal, 'SIGSEGV');
  assert.equal(stopped.exitCode, null);
  assert.equal(stopped.stderrTail, null);
  assert.equal(stopped.stalls, 1);
}

// Stop (or a failed start): the timer is cleared, an exit after it is what Stop asked for, and frames are still
// counted for the final status.
{
  const h = harness(5000);
  h.watch.start();
  h.watch.stop();
  assert.equal(h.watch.watching, false);
  assert.equal(h.cleared[0], h.timers[0]);
  h.watch.recorderExited({ code: 1, signal: null });
  h.watch.frames(2);
  h.watch.tick();
  h.watch.start();
  assert.deepEqual(h.names(), ['progress']);
  assert.equal(h.watch.state, 'running');
  assert.equal(h.watch.status().frames, 2);
  const failedStart = harness(5000);
  failedStart.watch.stop();
  failedStart.watch.start();
  assert.equal(failedStart.timers.length, 0, 'a watch stopped before start sets no timer');
  assert.equal(failedStart.events.length, 0);
}

// No frame flow to time (the GNOME recorder): no timer, no frame count, only the exit.
{
  const h = harness(null, 'the GNOME Shell recorder');
  h.watch.start();
  assert.equal(h.timers.length, 0);
  assert.equal(h.watch.watching, false);
  assert.equal(h.events[0].status.frames, null);
  assert.equal(h.events[0].status.stallThresholdMs, null);
  h.clock += 3_600_000;
  h.watch.tick();
  assert.equal(h.events.length, 1);
  h.watch.recorderExited({ code: 0, signal: null, stderrTail: 'Gst warning\n' });
  assert.equal(h.events[1].status.reason, 'the GNOME Shell recorder exited with exit code 0 during the capture');
  assert.equal(h.events[1].status.frames, null);
  assert.equal(h.events[1].status.stderrTail, 'Gst warning');
}

// The default timer does not hold the process open, and stop() clears it.
{
  const watch = new FrameSourceWatch({ stallMs: 5000, recorder: 'ffmpeg', onChange: () => undefined });
  watch.start();
  assert.equal(watch.watching, true);
  watch.stop();
  assert.equal(watch.watching, false);
}

// The end of stderr: the last ten lines that say something.
assert.equal(stderrTailLines(undefined), null);
assert.equal(stderrTailLines(' \r\n\n'), null);
assert.equal(stderrTailLines('a\r\nb\n'), 'a\nb');

// What the Output and the user are told.
{
  const base = { frames: 2, lastFrameAt: '2026-08-03T00:00:01.000Z', stallThresholdMs: 5000, stalls: 1, exitCode: null, signal: null, stderrTail: null, updatedAt: 'x' };
  const stall = frameSourceReport({ ...base, state: 'stalled', reason: 'no frame for more than 5 s' }, 'stalled');
  assert.equal(stall.line, 'capture frame source stalled: no frame for more than 5 s, after 2 frame(s), the last at 2026-08-03T00:00:01.000Z');
  assert.match(stall.warning, /^The capture has had no frame for more than 5 s, after 2 frame\(s\)/);
  assert.match(stall.warning, /Stop it to keep the frames taken so far/);
  assert.match(frameSourceReport({ ...base, frames: 0, lastFrameAt: null, state: 'stalled', reason: 'r' }, 'stalled').line, /: r, before any frame$/);
  assert.deepEqual(frameSourceReport({ ...base, state: 'running', reason: null }, 'resumed'), {
    line: 'capture frame source running again: 2 frame(s), the last at 2026-08-03T00:00:01.000Z',
  });
  const exit = frameSourceReport({ ...base, state: 'stopped', reason: 'ffmpeg exited with exit code 1 during the capture', exitCode: 1, stderrTail: 'grab failed\nbye' }, 'stopped');
  assert.equal(exit.line, 'capture frame source stopped: ffmpeg exited with exit code 1 during the capture, after 2 frame(s), the last at 2026-08-03T00:00:01.000Z; it is not restarted. It said:\ngrab failed\nbye');
  assert.match(exit.warning, /^The capture's frame source stopped: ffmpeg exited with exit code 1 during the capture, after 2 frame\(s\)/);
  assert.match(exit.warning, /It is not restarted/);
  const gnome = frameSourceReport({ ...base, frames: null, lastFrameAt: null, state: 'stopped', reason: 'the GNOME Shell recorder exited with exit code 0 during the capture' }, 'stopped');
  assert.equal(gnome.line, 'capture frame source stopped: the GNOME Shell recorder exited with exit code 0 during the capture; it is not restarted.');
  assert.deepEqual(frameSourceReport({ ...base, state: 'running', reason: null }, 'progress'), {});
}

console.log('frame-source-watch: PASS');
