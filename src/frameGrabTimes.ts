/**
 * LBA-REQ-117: a piped capture times each frame by when ffmpeg grabbed it from the screen, not by when its PNG
 * reached the extension. ffmpeg holds several frames in its encoder, so a PNG arrives 0.35-0.9 s after its grab at a
 * 12 fps maximum, and a whole interval after it in a desktop capture.
 *
 * ffmpeg lists each frame in FRAME_GRAB_TIMES_FILE (ffmpegPipeCaptureArgsForPlatform) before it encodes the frame:
 * `frame:N    pts:P    pts_time:T`, then `lba_frame=1`. N counts from 0, so the ring's frame k (from 1) is listed as
 * frame k-1, and P is the grab time in microseconds of the wall clock (FRAME_GRAB_TIME_BASE). The reader follows the
 * file as it grows. The stamper checks each grab time; from the first it cannot trust, it times that frame and every
 * later one by its arrival, so a capture never goes back and forth between the two clocks.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { FRAME_GRAB_TIME_BASE, FRAME_GRAB_TIMES_FILE } from './capturePlatform';

/** One frame listed in FRAME_GRAB_TIMES_FILE. */
export interface FrameGrabTime {
  /** ffmpeg's frame number, from 0. */
  frame: number;
  /** The grab time in FRAME_GRAB_TIME_BASE ticks, or NaN when ffmpeg listed the frame with no time (`NOPTS`). */
  pts: number;
}

/** A frame's number and grab time from one line of FRAME_GRAB_TIMES_FILE, or null for any other line. */
export function parseFrameGrabTimeLine(line: string): FrameGrabTime | null {
  const match = /^frame:\s*(\d+)\s+pts:\s*(\S+)/.exec(line);
  if (match === null) return null;
  return { frame: Number(match[1]), pts: /^-?\d+$/.test(match[2]) ? Number(match[2]) : Number.NaN };
}

/** ffmpeg formats each line of FRAME_GRAB_TIMES_FILE in 128 bytes; a longer line is not one of its lines and is skipped. */
export const FRAME_GRAB_MAX_LINE_BYTES = 1024;

/** Where a stamper finds each frame's grab time. */
export interface FrameGrabTimeSource {
  /**
   * The grab time ffmpeg listed for `frame` (from 0), in FRAME_GRAB_TIME_BASE ticks, or undefined when it has not
   * listed it. Frames are asked for in increasing order; throws when the list cannot be read.
   */
  ptsOf(frame: number): number | undefined;
  close?(): void;
}

/**
 * Reads FRAME_GRAB_TIMES_FILE while ffmpeg appends to it: the file is opened at the first frame, each read starts
 * where the last one ended, and a line ffmpeg has not finished waits for the next read. Lines are forgotten once
 * their frame has been asked for, so RAM holds about one read of lines however long the capture runs.
 */
export class FrameGrabTimesReader implements FrameGrabTimeSource {
  private readonly chunk: Buffer;
  private fd: number | undefined;
  private offset = 0;
  private partial = '';
  private overlong = false;
  private entries: FrameGrabTime[] = [];
  private head = 0;
  private closed = false;

  constructor(readonly file: string, chunkBytes = 64 * 1024) {
    this.chunk = Buffer.alloc(chunkBytes);
  }

  /** How many listed frames are held in RAM, read but not yet asked for. */
  get held(): number {
    return this.entries.length - this.head;
  }

  ptsOf(frame: number): number | undefined {
    for (;;) {
      while (this.head < this.entries.length) {
        const entry = this.entries[this.head];
        // A later frame first: this one is missing from the list.
        if (entry.frame > frame) return undefined;
        this.head += 1;
        if (entry.frame === frame) return entry.pts;
      }
      this.entries = [];
      this.head = 0;
      if (!this.readMore()) return undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.entries = [];
    this.head = 0;
    this.partial = '';
    const fd = this.fd;
    this.fd = undefined;
    if (fd !== undefined) closeSync(fd);
  }

  /** Reads the next part of the file; false when there is nothing more to read yet. */
  private readMore(): boolean {
    if (this.closed) return false;
    this.fd ??= openSync(this.file, 'r');
    const bytes = readSync(this.fd, this.chunk, 0, this.chunk.length, this.offset);
    if (bytes === 0) return false;
    this.offset += bytes;
    const lines = this.chunk.toString('latin1', 0, bytes).split('\n');
    const last = lines.pop() as string;
    if (lines.length > 0) {
      // The first piece ends the line the last read left open.
      lines[0] = this.overlong ? '' : this.partial + lines[0];
      this.partial = '';
      this.overlong = false;
    }
    this.partial += last;
    if (this.partial.length > FRAME_GRAB_MAX_LINE_BYTES) {
      this.partial = '';
      this.overlong = true;
    }
    for (const line of lines) {
      const entry = parseFrameGrabTimeLine(line);
      if (entry !== null) this.entries.push(entry);
    }
    return true;
  }
}

/** LBA-REQ-117: a grab time later than the wall clock by more than this is refused: no frame is grabbed in the future. */
export const FRAME_GRAB_MAX_AHEAD_MS = 50;

/** LBA-REQ-117: a grab time earlier than the wall clock by more than this, when its frame arrives, is refused. */
export const FRAME_GRAB_MAX_AGE_MS = 60_000;

/**
 * LBA-REQ-117: how old a grab time may be when its frame arrives, for frames taken one per `framePeriodSeconds`:
 * FRAME_GRAB_MAX_AGE_MS plus two frame periods. A frame-threaded PNG encoder hands a frame back when a later frame
 * reaches it, which in a desktop capture is a whole interval (60 s by default) after the grab.
 */
export function frameGrabMaxAgeMs(framePeriodSeconds: number): number {
  return FRAME_GRAB_MAX_AGE_MS + 2 * framePeriodSeconds * 1000;
}

/** LBA-REQ-117: which clock a capture's frames are timed by so far. */
export interface FrameClockState {
  /** `recorder` while every frame has its grab time; `arrival` from the first frame that could not be given one. */
  clock: 'recorder' | 'arrival';
  /** Why frames are timed by their arrival. */
  reason?: string;
  /** The first frame (from 1) timed by its arrival; the frames before it keep their grab times. */
  frame?: number;
}

export interface FrameGrabStamperOptions {
  /** The wall clock in epoch ms (default Date.now), which grab times are checked against. */
  now?: () => number;
  /** How old a grab time may be when its frame arrives (default FRAME_GRAB_MAX_AGE_MS; see frameGrabMaxAgeMs). */
  maxAgeMs?: number;
  /** Called once, when the capture changes to arrival times; an exception thrown here is ignored. */
  onFallback?: (state: FrameClockState) => void;
}

/**
 * LBA-REQ-117: gives each frame the time ffmpeg grabbed it, as long as that time can be trusted: it is listed by the
 * time the frame arrives, it is a number, it is later than the previous frame's time, it is no later than the wall
 * clock plus FRAME_GRAB_MAX_AHEAD_MS, and it is no older than `maxAgeMs`. At the first frame that fails, that frame
 * and every later one keep their arrival time, the source is closed and `onFallback` is called.
 */
export class FrameGrabStamper {
  private readonly source: FrameGrabTimeSource;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly onFallback?: (state: FrameClockState) => void;
  private lastMs = Number.NEGATIVE_INFINITY;
  private fallback: { reason: string; frame: number } | undefined;

  constructor(source: FrameGrabTimeSource, options: FrameGrabStamperOptions = {}) {
    this.source = source;
    this.now = options.now ?? Date.now;
    this.maxAgeMs = options.maxAgeMs ?? FRAME_GRAB_MAX_AGE_MS;
    this.onFallback = options.onFallback;
  }

  /** The time of the ring's frame `frameIndex` (from 1), which arrived at `arrivalEpochMs`, in epoch ms. */
  frameTime(frameIndex: number, arrivalEpochMs: number): number {
    if (this.fallback !== undefined) return arrivalEpochMs;
    const grab = this.grabTime(frameIndex);
    if (typeof grab === 'number') {
      this.lastMs = grab;
      return grab;
    }
    this.fallback = { reason: grab, frame: frameIndex };
    this.close();
    try {
      this.onFallback?.(this.state());
    } catch {
      /* the capture goes on with arrival times */
    }
    return arrivalEpochMs;
  }

  state(): FrameClockState {
    return this.fallback === undefined ? { clock: 'recorder' } : { clock: 'arrival', ...this.fallback };
  }

  close(): void {
    try {
      this.source.close?.();
    } catch {
      /* nothing more is read */
    }
  }

  /** The grab time of the ring's frame `frameIndex` in epoch ms, or why it cannot be trusted. */
  private grabTime(frameIndex: number): number | string {
    let pts: number | undefined;
    try {
      pts = this.source.ptsOf(frameIndex - 1);
    } catch (error) {
      return `${FRAME_GRAB_TIMES_FILE} could not be read (${error instanceof Error ? error.message : String(error)})`;
    }
    if (pts === undefined) return `ffmpeg had not listed the frame's grab time in ${FRAME_GRAB_TIMES_FILE} when the frame arrived`;
    const ms = pts / (FRAME_GRAB_TIME_BASE / 1000);
    if (!Number.isFinite(ms)) return 'ffmpeg listed the frame with no grab time';
    // gdigrab and x11grab read the wall clock in microseconds before each copy of the screen, so no two frames share a
    // grab time: a list that gives a frame the previous frame's time is not trusted either.
    if (ms <= this.lastMs) {
      return ms === this.lastMs
        ? "the frame's grab time equals the previous frame's"
        : `the frame's grab time is ${(this.lastMs - ms).toFixed(1)} ms before the previous frame's`;
    }
    const now = this.now();
    if (ms > now + FRAME_GRAB_MAX_AHEAD_MS) return `the frame's grab time is ${(ms - now).toFixed(1)} ms after the wall clock`;
    if (ms < now - this.maxAgeMs) return `the frame's grab time is ${(now - ms).toFixed(1)} ms before the wall clock, more than the ${Math.round(this.maxAgeMs)} ms allowed`;
    return ms;
  }
}
