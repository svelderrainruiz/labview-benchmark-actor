#!/usr/bin/env node
// LBA-REQ-117 (#19): each frame is timed by when ffmpeg grabbed it. The reader follows frame-grab-times.txt while ffmpeg
// appends to it (a line split across reads, other lines, gaps, NOPTS, an overlong line, the RAM it holds, a missing
// file), and the stamper refuses each kind of grab time it cannot trust, then times that frame and every later one by
// its arrival.

import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'out');
const {
  FRAME_GRAB_MAX_AGE_MS,
  FRAME_GRAB_MAX_AHEAD_MS,
  FRAME_GRAB_MAX_LINE_BYTES,
  FrameGrabStamper,
  FrameGrabTimesReader,
  frameGrabMaxAgeMs,
  parseFrameGrabTimeLine,
} = require(join(out, 'frameGrabTimes.js'));
const { FRAME_GRAB_TIMES_FILE } = require(join(out, 'capturePlatform.js'));

// ffmpeg's metadata filter prints each frame as `frame:%-4d pts:%-7s pts_time:%s`, then the key it marks frames with.
const listed = (frame, pts) => `frame:${String(frame).padEnd(4)} pts:${String(pts).padEnd(7)} pts_time:${Number(pts) / 1e6}\nlba_frame=1\n`;

// The lines ffmpeg writes, and the ones the reader must pass over.
assert.deepEqual(parseFrameGrabTimeLine('frame:0    pts:1796291644849214 pts_time:1796291644.849214'), { frame: 0, pts: 1796291644849214 });
assert.deepEqual(parseFrameGrabTimeLine('frame:120001 pts:-5      pts_time:-5e-06'), { frame: 120001, pts: -5 });
assert.deepEqual(parseFrameGrabTimeLine('frame:2    pts:7       pts_time:7e-06\r'), { frame: 2, pts: 7 });
assert.ok(Number.isNaN(parseFrameGrabTimeLine('frame:3    pts:NOPTS   pts_time:NOPTS').pts), 'a frame listed with no time has a NaN time');
assert.ok(Number.isNaN(parseFrameGrabTimeLine('frame:4    pts:0.5     pts_time:5e-07').pts), 'a time that is not a whole number of ticks is NaN');
for (const other of ['lba_frame=1', '', 'frame:x    pts:1', ' frame:1    pts:2', 'pts:2', 'frame:5']) assert.equal(parseFrameGrabTimeLine(other), null, other);

const dir = mkdtempSync(join(tmpdir(), 'lba-frame-grab-'));
try {
  // A file ffmpeg has not created: the first read says so.
  const missing = new FrameGrabTimesReader(join(dir, 'missing.txt'));
  assert.throws(() => missing.ptsOf(0), /ENOENT/);
  missing.close();

  // Reads in 16-byte pieces: a line ffmpeg has not finished waits for the rest, then counts.
  const file = join(dir, FRAME_GRAB_TIMES_FILE);
  writeFileSync(file, '');
  const reader = new FrameGrabTimesReader(file, 16);
  assert.equal(reader.ptsOf(0), undefined, 'nothing is listed yet');
  appendFileSync(file, `${listed(0, 1000)}frame:1    pts:20`);
  assert.equal(reader.ptsOf(0), 1000);
  assert.equal(reader.ptsOf(1), undefined, 'a line without its end is not read yet');
  appendFileSync(file, '00    pts_time:0.002\nlba_frame=1\n');
  assert.equal(reader.ptsOf(1), 2000, 'the rest of the line completes it');
  // Other lines are passed over; a frame missing from the list is not found, and the frame after it still is.
  appendFileSync(file, `[Parsed_metadata_2 @ 0x1] something\n\n${listed(2, 3000)}${listed(4, 5000)}`);
  assert.equal(reader.ptsOf(3), undefined, 'frame 3 is missing from the list');
  assert.equal(reader.ptsOf(4), 5000, 'the frame after a gap is still found');
  appendFileSync(file, listed(5, 'NOPTS'));
  assert.ok(Number.isNaN(reader.ptsOf(5)));
  // A line far longer than any ffmpeg writes is dropped as it is read, even one that starts like a frame's.
  appendFileSync(file, `frame:6    pts:${'1'.repeat(FRAME_GRAB_MAX_LINE_BYTES + 200)}\n${listed(7, 8000)}`);
  assert.equal(reader.ptsOf(6), undefined, 'an overlong line is not read as frame 6');
  assert.equal(reader.ptsOf(7), 8000);
  reader.close();
  reader.close();
  appendFileSync(file, listed(8, 9000));
  assert.equal(reader.ptsOf(8), undefined, 'a closed reader reads nothing more');
  // An overlong line read in two parts is dropped whole, even when its end looks like a frame's line.
  const tail = join(dir, 'tail.txt');
  writeFileSync(tail, 'x'.repeat(FRAME_GRAB_MAX_LINE_BYTES + 1));
  const tailReader = new FrameGrabTimesReader(tail, 4096);
  assert.equal(tailReader.ptsOf(0), undefined);
  appendFileSync(tail, `${listed(0, 1000)}${listed(1, 2000)}`);
  assert.equal(tailReader.ptsOf(0), undefined, 'the end of an overlong line is not read as frame 0');
  assert.equal(tailReader.ptsOf(1), 2000);
  tailReader.close();

  // RAM holds about one read of lines, however long the capture: lines are forgotten once their frame is asked for.
  const longFile = join(dir, 'long.txt');
  writeFileSync(longFile, Array.from({ length: 2000 }, (_, k) => listed(k, 1_700_000_000_000_000 + k * 83_333)).join(''));
  const longReader = new FrameGrabTimesReader(longFile, 512);
  let mostHeld = 0;
  let mostKept = 0;
  for (let k = 0; k < 2000; k += 1) {
    assert.equal(longReader.ptsOf(k), 1_700_000_000_000_000 + k * 83_333);
    mostHeld = Math.max(mostHeld, longReader.held);
    mostKept = Math.max(mostKept, longReader.entries.length);
  }
  assert.ok(mostHeld <= 10 && mostKept <= 10, `the reader holds the lines of one read at most (held ${mostHeld}, kept ${mostKept})`);
  longReader.close();

  // The stamper, on a source it is given: frame k (from 1) is listed as frame k-1, in whole ticks of 1 us.
  const now = 1_700_000_100_000;
  const us = (ms) => Math.round(ms * 1000);
  const stamped = (times, options = {}) => {
    const s = { asked: [], closed: 0, fails: undefined };
    s.ptsOf = (frame) => {
      s.asked.push(frame);
      if (s.fails) throw new Error(s.fails);
      return times[frame];
    };
    s.close = () => { s.closed += 1; };
    const run = { s, fallbacks: [], wall: now };
    run.stamper = new FrameGrabStamper(s, { now: () => run.wall, onFallback: (state) => run.fallbacks.push(state), ...options });
    // Frame i+1 arrives at arrivals[i], when the wall clock reads walls[i] (now unless given).
    run.times = (arrivals, walls = []) => arrivals.map((arrival, i) => {
      run.wall = walls[i] ?? now;
      return run.stamper.frameTime(i + 1, arrival);
    });
    return run;
  };
  const arrivals = [now - 900, now - 800, now - 700, now - 600, now - 500];

  const trustedTimes = [us(now - 2000), us(now - 1916.667), us(now - 1916.667) + 1, us(now - 1000)];
  const trusted = stamped(trustedTimes);
  assert.deepEqual(trusted.times(arrivals.slice(0, 4)), trustedTimes.map((pts) => pts / 1000), 'each frame takes its grab time, one a microsecond after the previous included');
  assert.deepEqual(trusted.s.asked, [0, 1, 2, 3], 'ring frame k is listed as frame k-1');
  assert.deepEqual(trusted.stamper.state(), { clock: 'recorder' });
  assert.equal(trusted.fallbacks.length + trusted.s.closed, 0);

  // Each kind of grab time that cannot be trusted turns the capture to arrival times from that frame on, for good.
  for (const [label, third, wallAtThird, reason, options] of [
    ['not listed', undefined, now, /^ffmpeg had not listed the frame's grab time in frame-grab-times\.txt when the frame arrived$/],
    ['NOPTS', Number.NaN, now, /^ffmpeg listed the frame with no grab time$/],
    ['before the previous frame', us(now - 1500.5), now, /^the frame's grab time is 0\.5 ms before the previous frame's$/],
    ['equal to the previous frame', us(now - 1500), now, /^the frame's grab time equals the previous frame's$/],
    ['in the future', us(now + FRAME_GRAB_MAX_AHEAD_MS + 0.5), now, /^the frame's grab time is 50\.5 ms after the wall clock$/],
    ['too old', us(now - 1400), now - 1400 + FRAME_GRAB_MAX_AGE_MS + 1, /^the frame's grab time is 60001\.0 ms before the wall clock, more than the 60000 ms allowed$/],
    ['older than the age given', us(now - 1400), now - 1400 + 30_001, /^the frame's grab time is 30001\.0 ms before the wall clock, more than the 30000 ms allowed$/, { maxAgeMs: 30_000 }],
  ]) {
    const run = stamped([us(now - 2000), us(now - 1500), third, us(now - 1000), us(now - 900)], options);
    const got = run.times(arrivals, [now, now, wallAtThird, wallAtThird, wallAtThird]);
    assert.deepEqual(got, [now - 2000, now - 1500, ...arrivals.slice(2)], `${label}: the frames before keep their grab times, the rest their arrival`);
    assert.equal(run.fallbacks.length, 1, `${label}: told once`);
    assert.match(run.fallbacks[0].reason, reason, label);
    assert.deepEqual(run.stamper.state(), { clock: 'arrival', reason: run.fallbacks[0].reason, frame: 3 }, label);
    assert.deepEqual(run.fallbacks[0], run.stamper.state(), label);
    assert.deepEqual(run.s.asked, [0, 1, 2], `${label}: nothing more is read`);
    assert.equal(run.s.closed, 1, `${label}: the list is closed`);
  }
  // The limits themselves are allowed.
  const edges = stamped([us(now - FRAME_GRAB_MAX_AGE_MS), us(now + FRAME_GRAB_MAX_AHEAD_MS)]);
  assert.deepEqual(edges.times(arrivals.slice(0, 2)), [now - FRAME_GRAB_MAX_AGE_MS, now + FRAME_GRAB_MAX_AHEAD_MS]);
  assert.equal(edges.stamper.state().clock, 'recorder');
  const longer = stamped([us(now - 90_000)], { maxAgeMs: 90_000 });
  assert.deepEqual(longer.times(arrivals.slice(0, 1)), [now - 90_000], 'the age given replaces the default minute');

  // A list that cannot be read, and a fallback handler that throws, still leave the capture on arrival times.
  const unreadable = stamped([us(now - 1000)], { onFallback: () => { throw new Error('the Output is gone'); } });
  unreadable.s.fails = 'EIO: i/o error, read';
  assert.deepEqual(unreadable.times(arrivals.slice(0, 2)), arrivals.slice(0, 2));
  assert.deepEqual(unreadable.stamper.state(), { clock: 'arrival', reason: 'frame-grab-times.txt could not be read (EIO: i/o error, read)', frame: 1 });
  // A source with no close, or whose close throws, can still be closed.
  new FrameGrabStamper({ ptsOf: () => undefined }).close();
  new FrameGrabStamper({ ptsOf: () => undefined, close: () => { throw new Error('EBADF'); } }).close();

  // The wall clock is the default, not the ring's clock: a grab time 10 s ahead of it is refused.
  const wall = new FrameGrabStamper({ ptsOf: (frame) => [Date.now() * 1000, (Date.now() + 10_000) * 1000][frame] });
  const wallNow = Date.now();
  assert.ok(Math.abs(wall.frameTime(1, 0) - wallNow) < 1000, 'a grab time of now is taken');
  assert.equal(wall.frameTime(2, 42), 42);
  assert.match(wall.state().reason, /ms after the wall clock$/);

  // The file ffmpeg writes, end to end: a missing file times every frame by its arrival from frame 1.
  const absent = new FrameGrabStamper(new FrameGrabTimesReader(join(dir, 'absent', FRAME_GRAB_TIMES_FILE)), { now: () => now });
  assert.equal(absent.frameTime(1, 7), 7);
  assert.equal(absent.state().frame, 1);
  assert.match(absent.state().reason, /^frame-grab-times\.txt could not be read \(ENOENT/);
  const growing = join(dir, 'growing.txt');
  writeFileSync(growing, listed(0, (now - 3000) * 1000));
  const fromFile = new FrameGrabStamper(new FrameGrabTimesReader(growing), { now: () => now });
  assert.equal(fromFile.frameTime(1, now), now - 3000);
  appendFileSync(growing, listed(1, (now - 2900) * 1000));
  assert.equal(fromFile.frameTime(2, now), now - 2900);
  assert.equal(fromFile.frameTime(3, now - 5), now - 5, 'frame 3 is not listed yet when it arrives');
  appendFileSync(growing, listed(2, (now - 2800) * 1000));
  assert.equal(fromFile.frameTime(4, now - 4), now - 4, 'and the frames after it stay on arrival times');
  fromFile.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// How old a grab time may be: a minute, plus two frame periods for an encoder that hands a frame back a period late.
assert.equal(frameGrabMaxAgeMs(60), 180_000);
assert.ok(Math.abs(frameGrabMaxAgeMs(1 / 12) - 60_166.667) < 0.001);

console.log('frame-grab-times: PASS');
