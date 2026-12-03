// LBA-REQ-116 (#17): watch a capture's frame source. A recorder that exits during the capture (not at Stop) marks it
// stopped; no frame for longer than a threshold derived from the maximum frame rate marks it stalled, and a frame that
// arrives later marks it running again. The watch only keeps counts: the caller reports each change and writes it to
// capture-status.json. Frames are counted on every stdout read; changes are looked for on a timer, so the status is
// rewritten at the timer's pace, never once per frame. Nothing here restarts the recorder.
import type { RecorderExit } from './captureRing';

/** No frame for longer than the larger of this and FRAME_SOURCE_STALL_PERIODS frame periods marks the source stalled. */
export const FRAME_SOURCE_STALL_FLOOR_MS = 5000;
export const FRAME_SOURCE_STALL_PERIODS = 10;
/** How often the watch looks at the frame count, which is how often the status may be rewritten. */
export const FRAME_SOURCE_TICK_MS = 1000;
/** The lines at the end of the recorder's stderr that the status and the Output keep when it exits. */
export const FRAME_SOURCE_STDERR_LINES = 10;

export type FrameSourceState = 'running' | 'stalled' | 'stopped';
export type FrameSourceEvent = 'progress' | 'stalled' | 'resumed' | 'stopped';

/** The `frameSource` object of capture-status.json. */
export interface FrameSourceStatus {
  state: FrameSourceState;
  /** Frames taken so far; null for a recorder whose frames are only seen at Stop (the GNOME Shell recorder). */
  frames: number | null;
  lastFrameAt: string | null;
  stallThresholdMs: number | null;
  /** How many times the source has been marked stalled. */
  stalls: number;
  /** Why the source is stalled or stopped; null while it runs. */
  reason: string | null;
  exitCode: number | null;
  signal: string | null;
  stderrTail: string | null;
  updatedAt: string;
}

/** The stall threshold for frames that may arrive one per `framePeriodSeconds` (1 / the maximum frame rate). */
export function frameSourceStallMs(framePeriodSeconds: number): number {
  return Math.max(FRAME_SOURCE_STALL_FLOOR_MS, Math.ceil(FRAME_SOURCE_STALL_PERIODS * framePeriodSeconds * 1000));
}

/** The last FRAME_SOURCE_STDERR_LINES lines of a recorder's stderr that say something, or null when none does. */
export function stderrTailLines(stderr: string | undefined): string | null {
  const lines = (stderr ?? '').split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.length > 0 ? lines.slice(-FRAME_SOURCE_STDERR_LINES).join('\n') : null;
}

const seconds = (ms: number): string => String(Math.round(ms) / 1000);

export interface FrameSourceWatchOptions {
  /** Null when the frames are only seen at Stop: then only an exit is reported, and nothing is timed. */
  stallMs: number | null;
  /** Names the recorder in the reason, such as 'ffmpeg'. */
  recorder: string;
  onChange: (status: FrameSourceStatus, event: FrameSourceEvent) => void;
  tickMs?: number;
  now?: () => number;
  setInterval?: (tick: () => void, ms: number) => unknown;
  clearInterval?: (timer: unknown) => void;
}

export class FrameSourceWatch {
  private readonly stallMs: number | null;
  private readonly recorder: string;
  private readonly onChange: FrameSourceWatchOptions['onChange'];
  private readonly tickMs: number;
  private readonly now: () => number;
  private readonly startTimer: (tick: () => void, ms: number) => unknown;
  private readonly stopTimer: (timer: unknown) => void;
  private current: FrameSourceState = 'running';
  private frameCount = 0;
  private lastFrameMs: number | undefined;
  private startedMs: number;
  private stallCount = 0;
  private framesAtStall = 0;
  private reportedFrames = 0;
  private reason: string | null = null;
  private exit: RecorderExit | undefined;
  private timer: unknown;
  private ended = false;

  constructor(options: FrameSourceWatchOptions) {
    this.stallMs = options.stallMs;
    this.recorder = options.recorder;
    this.onChange = options.onChange;
    this.tickMs = options.tickMs ?? FRAME_SOURCE_TICK_MS;
    this.now = options.now ?? Date.now;
    this.startTimer = options.setInterval ?? ((tick, ms) => {
      const timer = setInterval(tick, ms);
      timer.unref();
      return timer;
    });
    this.stopTimer = options.clearInterval ?? ((timer) => clearInterval(timer as NodeJS.Timeout));
    this.startedMs = this.now();
  }

  get state(): FrameSourceState {
    return this.current;
  }

  /** True while the watchdog timer runs. */
  get watching(): boolean {
    return this.timer !== undefined;
  }

  /** The recorder has sent `count` frames so far. Only counts: changes are reported at the next tick. */
  frames(count: number, atMs: number = this.now()): void {
    if (count > this.frameCount) {
      this.frameCount = count;
      this.lastFrameMs = atMs;
    }
  }

  /** The capture is running: report the source, then look at it every tick until it exits or Stop. */
  start(): void {
    if (this.ended || this.current === 'stopped' || this.timer !== undefined) return;
    this.startedMs = this.now();
    this.report('progress');
    if (this.stallMs !== null) this.timer = this.startTimer(() => this.tick(), this.tickMs);
  }

  tick(): void {
    if (this.ended || this.current === 'stopped' || this.stallMs === null) return;
    if (this.current === 'stalled') {
      if (this.frameCount > this.framesAtStall) {
        this.current = 'running';
        this.reason = null;
        this.report('resumed');
      }
      return;
    }
    if (this.now() - (this.lastFrameMs ?? this.startedMs) > this.stallMs) {
      this.current = 'stalled';
      this.stallCount += 1;
      this.framesAtStall = this.frameCount;
      this.reason = `no frame for more than ${seconds(this.stallMs)} s`;
      this.report('stalled');
      return;
    }
    if (this.frameCount !== this.reportedFrames) this.report('progress');
  }

  /** The recorder closed. Before Stop that stops the source, once; at or after Stop it is what Stop asked for. */
  recorderExited(exit: RecorderExit): void {
    if (this.ended || this.current === 'stopped') return;
    this.clearTimer();
    this.current = 'stopped';
    this.exit = exit;
    const how = exit.code !== null ? `exit code ${exit.code}` : `signal ${exit.signal}`;
    this.reason = `${this.recorder} exited with ${how} during the capture`;
    this.report('stopped');
  }

  /** Stop (or a failed start): no more changes are reported, and the timer is cleared. Frames are still counted. */
  stop(): void {
    this.ended = true;
    this.clearTimer();
  }

  status(): FrameSourceStatus {
    return {
      state: this.current,
      frames: this.stallMs === null ? null : this.frameCount,
      lastFrameAt: this.lastFrameMs === undefined ? null : new Date(this.lastFrameMs).toISOString(),
      stallThresholdMs: this.stallMs,
      stalls: this.stallCount,
      reason: this.reason,
      exitCode: this.exit ? this.exit.code : null,
      signal: this.exit ? this.exit.signal : null,
      stderrTail: this.exit ? stderrTailLines(this.exit.stderrTail) : null,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  private report(event: FrameSourceEvent): void {
    this.reportedFrames = this.frameCount;
    this.onChange(this.status(), event);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.stopTimer(this.timer);
    this.timer = undefined;
  }
}

/** What the Output channel and the user are told about a change; a progress report tells neither. */
export function frameSourceReport(status: FrameSourceStatus, event: FrameSourceEvent): { line?: string; warning?: string } {
  const taken = status.frames === null ? '' : status.lastFrameAt === null ? ', before any frame' : `, after ${status.frames} frame(s), the last at ${status.lastFrameAt}`;
  if (event === 'stalled') {
    return {
      line: `capture frame source stalled: ${status.reason}${taken}`,
      warning: `The capture has had ${status.reason}${taken}. It goes on, and the Output says when frames come back; Stop it to keep the frames taken so far.`,
    };
  }
  if (event === 'resumed') {
    return { line: `capture frame source running again: ${status.frames} frame(s), the last at ${status.lastFrameAt}` };
  }
  if (event === 'stopped') {
    return {
      line: `capture frame source stopped: ${status.reason}${taken}; it is not restarted.${status.stderrTail === null ? '' : ` It said:\n${status.stderrTail}`}`,
      warning: `The capture's frame source stopped: ${status.reason}${taken}. It is not restarted; Stop the capture to keep the frames taken so far.`,
    };
  }
  return {};
}
