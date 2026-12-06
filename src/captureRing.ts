/**
 * LBA-REQ-109 (#3 slice 2): a capture streams through RAM before it reaches the drive.
 *
 * ffmpeg writes PNG frames to its stdout. Each frame is copied once into one preallocated ring (the mprr long-packet
 * ring, see experiments/mprr-ring and ADR-0005) and gets a short packet with its index, its time (when ffmpeg grabbed
 * it, LBA-REQ-117, or else its arrival) and its arrival tick. A drain
 * writes the oldest frame to its file while later frames keep arriving, so a slow or stalled drive uses ring space
 * instead of losing frames. A frame that does not fit in the ring is deferred: its short packet is kept and its PNG
 * is not written (mprr policy: short-packet continuity before long-packet completeness).
 *
 * LBA-REQ-111: frames that share one PNG format (IHDR width, height, bit depth, colour type, interlace) form a
 * stream. Each stream gets a short header, written before its first packet, so a consumer knows every resolution
 * before the first frame of that resolution arrives.
 */
import { promises as fsp, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

export const CAPTURE_RING_SETTING = 'labviewBenchmarkActor.captureRingMiB';
export const DEFAULT_CAPTURE_RING_MIB = 256;
export const MIN_CAPTURE_RING_MIB = 16;
export const MAX_CAPTURE_RING_MIB = 8192;
export const CAPTURE_RING_SCHEMA = 'labview-benchmark-actor/capture-ring@1';
export const CAPTURE_FRAMES_FILE = 'frames.jsonl';
export const CAPTURE_RING_FILE = 'ring.json';

const MiB = 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff;

/** The ring size in bytes for a captureRingMiB setting value. */
export function captureRingBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_CAPTURE_RING_MIB || value > MAX_CAPTURE_RING_MIB) {
    throw new Error(`${CAPTURE_RING_SETTING} must be a whole number of MiB from ${MIN_CAPTURE_RING_MIB} through ${MAX_CAPTURE_RING_MIB} (got ${JSON.stringify(value)})`);
  }
  return value * MiB;
}

/**
 * Admission (fail closed before launch): free RAM must hold the ring plus the same again as headroom, plus
 * `tdmsReserveBytes` for the TDMS worker's decoded frame (LBA-REQ-110) when TDMS is on.
 */
export function admitCaptureRing(ringBytes: number, freeRamBytes: number, tdmsReserveBytes = 0): void {
  if (freeRamBytes < 2 * ringBytes + tdmsReserveBytes) {
    const tdms = tdmsReserveBytes > 0 ? ` and ${(tdmsReserveBytes / MiB).toFixed(0)} MiB for TDMS` : '';
    throw new Error(
      `The capture ring needs ${(ringBytes / MiB).toFixed(0)} MiB of RAM plus the same again as headroom${tdms}, but only ${(freeRamBytes / MiB).toFixed(0)} MiB is free. `
      + `Lower ${CAPTURE_RING_SETTING}${tdms ? ', turn off labviewBenchmarkActor.captureTdms' : ''} or close other programs.`,
    );
  }
}

/** The IHDR fields that put a frame in a stream (LBA-REQ-111). */
export interface PngFrameFormat {
  width: number;
  height: number;
  bitDepth: number;
  colourType: number;
  interlace: number;
}

export interface PngPiece {
  bytes: Buffer;
  /** This piece holds the last byte of a frame (the end of its IEND chunk). */
  end: boolean;
  /** Set on the last piece of a frame: the frame's IHDR fields. */
  format?: PngFrameFormat;
}

const IHDR_LENGTH = 13;

/** The stream is not PNG from some byte on. `pieces` holds the frames the same read completed before that byte. */
export class PngStreamError extends Error {
  constructor(message: string, readonly pieces: PngPiece[]) {
    super(message);
    this.name = 'PngStreamError';
  }
}

/**
 * Splits a byte stream of concatenated PNG files into frames by walking the chunk lengths, so the letters "IEND"
 * inside compressed image data never end a frame. Pieces are views of the input chunk, not copies. The first chunk
 * of every frame must be a 13-byte IHDR; its fields are returned with the frame's last piece. A malformed byte
 * throws a PngStreamError that still returns the frames completed before it, so what is kept does not depend on
 * where the reads were cut.
 */
export class PngStreamSplitter {
  private phase: 'signature' | 'header' | 'body' = 'signature';
  private filled = 0;
  private readonly header = Buffer.alloc(8);
  private remaining = 0;
  private lastChunk = false;
  private offset = 0;
  private chunksInFrame = 0;
  private readonly ihdr = Buffer.alloc(IHDR_LENGTH);
  private ihdrFilled = 0;
  private format: PngFrameFormat | undefined;

  push(chunk: Buffer): PngPiece[] {
    const pieces: PngPiece[] = [];
    let start = 0;
    let i = 0;
    while (i < chunk.length) {
      if (this.phase === 'signature') {
        const take = Math.min(8 - this.filled, chunk.length - i);
        for (let k = 0; k < take; k += 1) {
          if (chunk[i + k] !== PNG_SIGNATURE[this.filled + k]) {
            throw new PngStreamError(`ffmpeg output is not a PNG stream (bad signature at byte ${this.offset + i + k})`, pieces);
          }
        }
        this.filled += take;
        i += take;
        if (this.filled === 8) {
          this.phase = 'header';
          this.filled = 0;
        }
      } else if (this.phase === 'header') {
        const take = Math.min(8 - this.filled, chunk.length - i);
        chunk.copy(this.header, this.filled, i, i + take);
        this.filled += take;
        i += take;
        if (this.filled === 8) {
          const length = this.header.readUInt32BE(0);
          if (length > PNG_MAX_CHUNK_LENGTH) {
            throw new PngStreamError(`ffmpeg output is not a PNG stream (chunk length ${length} at byte ${this.offset + i - 8})`, pieces);
          }
          const type = this.header.toString('latin1', 4, 8);
          if (this.chunksInFrame === 0 && (type !== 'IHDR' || length !== IHDR_LENGTH)) {
            throw new PngStreamError(`ffmpeg output is not a PNG stream (the first chunk is ${JSON.stringify(type)} of ${length} bytes, not a 13-byte IHDR, at byte ${this.offset + i - 8})`, pieces);
          }
          this.chunksInFrame += 1;
          this.remaining = length + 4;
          this.lastChunk = type === 'IEND';
          this.phase = 'body';
          this.filled = 0;
        }
      } else {
        const take = Math.min(this.remaining, chunk.length - i);
        if (this.chunksInFrame === 1 && this.ihdrFilled < IHDR_LENGTH) {
          const copied = Math.min(take, IHDR_LENGTH - this.ihdrFilled);
          chunk.copy(this.ihdr, this.ihdrFilled, i, i + copied);
          this.ihdrFilled += copied;
        }
        this.remaining -= take;
        i += take;
        if (this.remaining === 0) {
          if (this.lastChunk) {
            pieces.push({ bytes: chunk.subarray(start, i), end: true, format: this.format });
            start = i;
            this.phase = 'signature';
            this.chunksInFrame = 0;
            this.ihdrFilled = 0;
          } else {
            if (this.chunksInFrame === 1) {
              this.format = {
                width: this.ihdr.readUInt32BE(0),
                height: this.ihdr.readUInt32BE(4),
                bitDepth: this.ihdr[8],
                colourType: this.ihdr[9],
                interlace: this.ihdr[12],
              };
            }
            this.phase = 'header';
          }
        }
      }
    }
    if (start < chunk.length) pieces.push({ bytes: chunk.subarray(start), end: false });
    this.offset += chunk.length;
    return pieces;
  }
}

export interface CaptureClock {
  now(): { ticks: bigint; epochMs: number };
}

/** 100 ns monotonic ticks since the capture started, plus the wall-clock time they correspond to. */
export function monotonicCaptureClock(): CaptureClock {
  const anchorNs = process.hrtime.bigint();
  const anchorMs = Date.now();
  return {
    now: () => {
      const ns = process.hrtime.bigint() - anchorNs;
      return { ticks: ns / 100n, epochMs: anchorMs + Number(ns) / 1e6 };
    },
  };
}

export interface FrameFileWriter {
  write(file: string, data: Uint8Array, epochMs: number): Promise<void>;
}

/** Write to `<file>.tmp`, stamp the frame's time (LBA-REQ-117) as its mtime, then rename: a frame file is whole or absent. */
export const nodeFrameFileWriter: FrameFileWriter = {
  async write(file, data, epochMs) {
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, data);
    const seconds = epochMs / 1000;
    await fsp.utimes(tmp, seconds, seconds);
    await fsp.rename(tmp, file);
  },
};

export interface CaptureShortPacket {
  frameIndex: number;
  /** LBA-REQ-111: the frame's stream (its PNG format), numbered from 0 in order of first appearance. */
  stream: number;
  file: string | null;
  /** The frame's arrival, in 100 ns ticks of the ring's monotonic clock: for ordering and drain diagnostics. */
  timingTicks64: string;
  /** LBA-REQ-117: the frame's time in epoch ms, from the frameTime option (when ffmpeg grabbed it), else its arrival. */
  epochMs: number;
  bytes: number;
  written: boolean;
  deferred?: 'ring-full' | 'drain-failed';
}

/** LBA-REQ-111: a stream's short header. frames.jsonl holds it just before the stream's first packet. */
export interface CaptureStreamHeader extends PngFrameFormat {
  record: 'stream';
  stream: number;
  firstFrameIndex: number;
  firstEpochMs: number;
}

export interface CaptureStreamSummary extends Omit<CaptureStreamHeader, 'record'> {
  framesReceived: number;
  framesWritten: number;
}

export interface CaptureRingStats {
  ringBytes: number;
  usedBytes: number;
  peakUsedBytes: number;
  framesReceived: number;
  framesWritten: number;
  framesDeferred: number;
  framesPending: number;
  bytesWritten: number;
  /** Short packets held in RAM until frames.jsonl receives them, bounded by the metadata budget. */
  packetsWaiting: number;
}

export interface CaptureRingSummary extends Omit<CaptureRingStats, 'usedBytes' | 'framesPending' | 'packetsWaiting'> {
  schema: typeof CAPTURE_RING_SCHEMA;
  framesLost: number;
  truncatedTailBytes: number;
  drainBusyMs: number;
  drainMBps: number | null;
  maxFrameWriteMs: number;
  firstFrameEpochMs: number | null;
  lastFrameEpochMs: number | null;
  streams: CaptureStreamSummary[];
}

/** The fewest short packets that may wait in RAM for frames.jsonl: about 23 minutes of a stalled drive at 12 fps, proportionally less at a higher maximum (LBA-REQ-112). */
export const MIN_CAPTURE_METADATA_BUDGET = 16384;

/**
 * The default metadata budget: one short packet per 4 KiB of ring, and at least MIN_CAPTURE_METADATA_BUDGET. A
 * waiting packet takes about 350 bytes, so the budget stays inside the headroom admitted with the ring, and a ring
 * full of frames never reaches it on its own.
 */
export function captureMetadataBudget(ringBytes: number): number {
  return Math.max(MIN_CAPTURE_METADATA_BUDGET, Math.floor(ringBytes / 4096));
}

/**
 * The most picture formats (streams) one capture takes. Each stream's header and summary stay in RAM until Stop, for
 * ring.json, so a capture whose format keeps changing stops taking frames at the first frame of one more, as at a
 * used-up metadata budget, instead of growing RAM for the rest of the capture.
 */
export const CAPTURE_MAX_STREAMS = 1024;

/** The open frames.jsonl: appends and a close (a node FileHandle by default). */
export interface CaptureLogFile {
  appendFile(text: string): Promise<void>;
  close(): Promise<void>;
}

export interface CaptureRingOptions {
  clock?: CaptureClock;
  writer?: FrameFileWriter;
  /** Opens frames.jsonl for writing (default: a new file through node:fs/promises). */
  openLog?: (file: string) => Promise<CaptureLogFile>;
  /**
   * Called once, for the first problem: a frame or frames.jsonl cannot be written, the stream is not PNG, or the
   * metadata budget is used up.
   */
  onError?: (error: Error) => void;
  /**
   * How many short packets may wait in RAM for frames.jsonl (default captureMetadataBudget of the ring). A packet
   * waits while an earlier frame is still being written; at the budget the ring stops taking frames, so a drive
   * that stalls cannot grow RAM use for the rest of the capture.
   */
  metadataBudget?: number;
  /** How many picture formats (streams) the capture takes (default CAPTURE_MAX_STREAMS); tests make it small. */
  maxStreams?: number;
  /**
   * Called after each frame's file is written, before its ring bytes are released (LBA-REQ-110 TDMS), with the
   * header of the frame's stream (LBA-REQ-111). `bytes` is a view of the ring and is only valid during the call; an
   * exception thrown here is ignored.
   */
  onFrameWritten?: (packet: CaptureShortPacket, bytes: Uint8Array, stream: CaptureStreamHeader) => void;
  /**
   * LBA-REQ-128: called as each frame is taken, before its file is written (a frame deferred because the ring is
   * full included), so a consumer sees frames arrive even while a write never completes; an exception thrown here is
   * ignored.
   */
  onFrameArrived?: (packet: CaptureShortPacket) => void;
  /**
   * LBA-SYS-REQ-005: called whenever backlogFraction may have changed, after bytes arrive from the recorder and after
   * a frame has reached the drive and left the ring; an exception thrown here is ignored.
   */
  onBacklogChange?: () => void;
  /**
   * LBA-REQ-117: the time of frame `frameIndex` (from 1), which arrived at `arrivalEpochMs`, in epoch ms: its packet's
   * epochMs, its stream header's firstEpochMs and its file's mtime. Called once per frame taken, in frame order.
   * Without it, or when it throws or gives no finite time, the frame keeps its arrival time.
   */
  frameTime?: (frameIndex: number, arrivalEpochMs: number) => number;
}

/** A stop ask (ffmpeg `q`, or SIGINT) gets this long before the recorder is killed. */
export const RECORDER_STOP_GRACE_MS = 4000;

export interface StoppableRecorder {
  kill(signal?: NodeJS.Signals): boolean;
}

/**
 * Waits until a recorder that was asked to quit has closed, so every byte it wrote to its stdout has reached the
 * ring before the ring is finished. A recorder still open after `graceMs` is killed, then killed with SIGKILL; if it
 * is still open after that, this throws, because the last frames it wrote may not have arrived. `closed` must come
 * from the recorder's 'close' event, listened to from the moment it was spawned.
 */
export async function stopRecorder(recorder: StoppableRecorder, closed: Promise<unknown>, graceMs = RECORDER_STOP_GRACE_MS): Promise<'quit' | 'killed'> {
  const closesWithin = (ms: number): Promise<boolean> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    closed.then(done, done);
  });
  if (await closesWithin(graceMs)) return 'quit';
  for (const signal of [undefined, 'SIGKILL'] as const) {
    try {
      recorder.kill(signal);
    } catch {
      /* it may be exiting already */
    }
    if (await closesWithin(graceMs)) return 'killed';
  }
  throw new Error(`the screen recorder did not close within ${(3 * graceMs) / 1000} s of Stop, even when killed, so the last frames it wrote may be missing`);
}

/** How a recorder process ended: the exit code and signal of its 'close' event, and the end of its stderr. */
export interface RecorderExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail?: string;
}

/**
 * Why a recorder's end fails Stop, or undefined when it quit as Stop asked. A recorder that Stop had to kill fails
 * it, because the frames it had not sent yet are missing. With `checkExit` (ffmpeg), so does any other end than
 * exit code 0: a nonzero code or a signal after the ask. (A recorder that exited before Stop was reported then, by
 * the frame source watch of LBA-REQ-116, and Stop does not ask this.) The GNOME Shell recorder's exit
 * code says nothing about its video, so it passes `checkExit` false.
 */
export function recorderExitFailure(name: string, exit: RecorderExit, outcome: 'quit' | 'killed', checkExit = true): Error | undefined {
  const said = (exit.stderrTail ?? '').trim().split(/\r?\n/).slice(-3).join(' | ');
  const saidNote = said ? ` (${name} said: ${said})` : '';
  if (outcome === 'killed') {
    return new Error(`${name} did not quit within ${RECORDER_STOP_GRACE_MS / 1000} s of Stop and was killed, so the frames it had not sent yet are missing${saidNote}`);
  }
  if (!checkExit || (exit.code === 0 && !exit.signal)) return undefined;
  const how = exit.code !== null ? `exit code ${exit.code}` : `signal ${exit.signal}`;
  return new Error(`${name} ended with ${how} instead of quitting when Stop asked, so the recording is incomplete${saidNote}`);
}
interface PendingFrame {
  packet: CaptureShortPacket;
  /** The drain writes this name; `packet.file` is null for a frame that never reaches the drive. */
  file: string;
  start: number;
  end: number;
}

const frameFileName = (index: number): string => `frame-${String(index).padStart(5, '0')}.png`;

/**
 * Single-producer single-consumer frame ring over one preallocated buffer. Offsets are absolute byte counts:
 * `head` is where the next byte goes, `tail` is the first byte the drain has not released. A frame's bytes are
 * released only after its file is written, so the drain reads them in place (a view; one copy if they wrap).
 *
 * Short packets go to frames.jsonl in frame order as soon as each frame's fate is known (written or deferred), so
 * RAM holds only the packets behind a frame that is still being written. A drive failure stops the drain; a stream
 * that is not PNG, or a used-up metadata budget, stops only the intake, and the frames already in RAM still reach
 * the drive.
 */
export class CaptureRing {
  readonly capacity: number;
  private readonly buf: Buffer;
  private readonly splitter = new PngStreamSplitter();
  private readonly clock: CaptureClock;
  private readonly writer: FrameFileWriter;
  private readonly openLog: (file: string) => Promise<CaptureLogFile>;
  private readonly onError?: (error: Error) => void;
  private readonly metadataBudget: number;
  private readonly maxStreams: number;
  private readonly onFrameWritten?: (packet: CaptureShortPacket, bytes: Uint8Array, stream: CaptureStreamHeader) => void;
  private readonly onFrameArrived?: (packet: CaptureShortPacket) => void;
  private readonly onBacklogChange?: () => void;
  private readonly frameTime?: (frameIndex: number, arrivalEpochMs: number) => number;
  private head = 0;
  private tail = 0;
  private frameStart = 0;
  private frameBytes = 0;
  private dropping = false;
  private nextIndex = 1;
  private readonly pending: PendingFrame[] = [];
  // Packets in frame order that frames.jsonl has not received; entries before waitingHead are already gone.
  private waiting: (CaptureShortPacket | undefined)[] = [];
  private waitingHead = 0;
  private logLines: string[] = [];
  // Packets in the append that is under way: still in RAM until it completes.
  private logInFlight = 0;
  private logHandle: CaptureLogFile | undefined;
  private logging = false;
  private logIdle: Promise<void> = Promise.resolve();
  private logBroken = false;
  private readonly streams: CaptureStreamHeader[] = [];
  private readonly streamSummaries: CaptureStreamSummary[] = [];
  private readonly streamOfFormat = new Map<string, number>();
  // Streams whose header frames.jsonl has received; the next one due is always this number.
  private streamsAnnounced = 0;
  private running = false;
  private idle: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private intakeFailure: Error | undefined;
  private reported = false;
  private closed = false;
  private peakUsedBytes = 0;
  private framesWritten = 0;
  private framesDeferred = 0;
  private bytesWritten = 0;
  private drainBusyMs = 0;
  private maxFrameWriteMs = 0;
  private firstWrittenEpochMs: number | null = null;
  private lastWrittenEpochMs: number | null = null;

  constructor(readonly dir: string, capacityBytes: number, options: CaptureRingOptions = {}) {
    if (!Number.isInteger(capacityBytes) || capacityBytes < 1) throw new Error('capture ring capacity must be a positive whole number of bytes');
    this.capacity = capacityBytes;
    // Buffer.alloc zero-fills, so every page of the ring is committed before the first frame arrives.
    this.buf = Buffer.alloc(capacityBytes);
    this.clock = options.clock ?? monotonicCaptureClock();
    this.writer = options.writer ?? nodeFrameFileWriter;
    this.openLog = options.openLog ?? ((file) => fsp.open(file, 'w'));
    this.onError = options.onError;
    this.metadataBudget = options.metadataBudget ?? captureMetadataBudget(capacityBytes);
    this.maxStreams = options.maxStreams ?? CAPTURE_MAX_STREAMS;
    this.onFrameWritten = options.onFrameWritten;
    this.onFrameArrived = options.onFrameArrived;
    this.onBacklogChange = options.onBacklogChange;
    this.frameTime = options.frameTime;
  }

  /** Feed bytes from ffmpeg's stdout. */
  write(chunk: Buffer): void {
    if (this.closed) return;
    let pieces: PngPiece[];
    let malformed: unknown;
    try {
      pieces = this.splitter.push(chunk);
    } catch (error) {
      // Frames this read completed before the bad byte are kept, as they would be from separate reads.
      pieces = error instanceof PngStreamError ? error.pieces : [];
      malformed = error;
    }
    for (const piece of pieces) {
      if (this.closed) break;
      this.append(piece.bytes);
      if (piece.end) this.publish(piece.format as PngFrameFormat);
    }
    if (malformed !== undefined) this.stopIntake(malformed);
    this.backlogChanged();
  }

  stats(): CaptureRingStats {
    return {
      ringBytes: this.capacity,
      usedBytes: this.head - this.tail,
      peakUsedBytes: this.peakUsedBytes,
      framesReceived: this.nextIndex - 1,
      framesWritten: this.framesWritten,
      framesDeferred: this.framesDeferred,
      framesPending: this.pending.length,
      bytesWritten: this.bytesWritten,
      packetsWaiting: this.packetsWaiting(),
    };
  }

  /**
   * The share of the ring holding bytes that still wait for the drive; during onFrameWritten the frame just written
   * does not count. LBA-SYS-REQ-005: TDMS backs off while it is high.
   */
  backlogFraction(): number {
    const first = this.pending[0];
    const waitingFrom = first?.packet.written ? first.end : this.tail;
    return (this.head - waitingFrom) / this.capacity;
  }

  /**
   * Call after ffmpeg has closed: waits until every frame in the ring is on the drive, finishes frames.jsonl (one
   * short packet per frame, each stream's header just before its first packet) and writes ring.json (this
   * summary). Throws if a frame or frames.jsonl could not be written, the stream was not PNG or ended inside a frame,
   * or the metadata budget was used up.
   */
  async finish(): Promise<CaptureRingSummary> {
    this.closed = true;
    const truncatedTailBytes = this.frameBytes;
    this.head = this.frameStart;
    this.frameBytes = 0;
    while (this.running) await this.idle;
    let framesLost = 0;
    for (const frame of this.pending.splice(0)) {
      frame.packet.deferred = 'drain-failed';
      frame.packet.file = null;
      framesLost += 1;
    }
    this.settle();
    await this.closeLog();
    const summary: CaptureRingSummary = {
      schema: CAPTURE_RING_SCHEMA,
      ringBytes: this.capacity,
      peakUsedBytes: this.peakUsedBytes,
      framesReceived: this.nextIndex - 1,
      framesWritten: this.framesWritten,
      framesDeferred: this.framesDeferred,
      framesLost,
      bytesWritten: this.bytesWritten,
      truncatedTailBytes,
      drainBusyMs: Math.round(this.drainBusyMs * 1000) / 1000,
      drainMBps: this.drainBusyMs > 0 ? Math.round((this.bytesWritten / 1e6 / (this.drainBusyMs / 1000)) * 100) / 100 : null,
      maxFrameWriteMs: Math.round(this.maxFrameWriteMs * 1000) / 1000,
      firstFrameEpochMs: this.firstWrittenEpochMs,
      lastFrameEpochMs: this.lastWrittenEpochMs,
      streams: this.streamSummaries.map((stream) => ({ ...stream })),
    };
    try {
      writeFileSync(path.join(this.dir, CAPTURE_RING_FILE), `${JSON.stringify(summary, null, 2)}\n`);
    } catch (error) {
      if (!this.failure) throw error;
    }
    const problems: string[] = [];
    if (this.failure) {
      problems.push(
        `Writing frames to ${this.dir} failed after ${this.framesWritten} frame(s): ${this.failure.message}`
        + (framesLost ? `; ${framesLost} frame(s) held in RAM were not written` : ''),
      );
    }
    if (this.intakeFailure) problems.push(`The capture stopped taking frames after ${this.nextIndex - 1} frame(s): ${this.intakeFailure.message}`);
    // A stream refused mid-frame already explains its tail; otherwise a tail means the recorder's last frame is missing.
    else if (truncatedTailBytes > 0) problems.push(`ffmpeg output ended ${truncatedTailBytes} byte(s) into frame ${this.nextIndex}, so that frame is missing`);
    if (problems.length > 0) throw new Error(problems.join('; '));
    return summary;
  }

  private append(bytes: Buffer): void {
    this.frameBytes += bytes.length;
    if (this.dropping) return;
    if (this.head - this.tail + bytes.length > this.capacity) {
      // Defer this frame: forget the part already copied so the frames behind it stay contiguous.
      this.dropping = true;
      this.head = this.frameStart;
      return;
    }
    const physical = this.head % this.capacity;
    const first = Math.min(bytes.length, this.capacity - physical);
    bytes.copy(this.buf, physical, 0, first);
    if (first < bytes.length) bytes.copy(this.buf, 0, first);
    this.head += bytes.length;
    this.peakUsedBytes = Math.max(this.peakUsedBytes, this.head - this.tail);
  }

  private publish(format: PngFrameFormat): void {
    const { ticks, epochMs } = this.clock.now();
    const key = `${format.width}x${format.height}/${format.bitDepth}/${format.colourType}/${format.interlace}`;
    let stream = this.streamOfFormat.get(key);
    if (stream === undefined && this.streams.length >= this.maxStreams) {
      // Not taken: its bytes leave the ring, as a deferred frame's do, and the frames before it still reach the drive.
      this.head = this.frameStart;
      this.frameBytes = 0;
      this.dropping = false;
      this.stopIntake(new Error(`frame ${this.nextIndex} is ${format.width}x${format.height} in a new picture format, and a capture takes at most ${this.maxStreams} formats, each kept in RAM until Stop`));
      return;
    }
    const frameIndex = this.nextIndex;
    this.nextIndex += 1;
    const frameEpochMs = this.frameTimeOf(frameIndex, epochMs);
    if (stream === undefined) {
      stream = this.streams.length;
      this.streamOfFormat.set(key, stream);
      const header: CaptureStreamHeader = { record: 'stream', stream, ...format, firstFrameIndex: frameIndex, firstEpochMs: frameEpochMs };
      this.streams.push(header);
      const { record: _record, ...summary } = header;
      this.streamSummaries.push({ ...summary, framesReceived: 0, framesWritten: 0 });
    }
    this.streamSummaries[stream].framesReceived += 1;
    const packet: CaptureShortPacket = {
      frameIndex,
      stream,
      file: this.dropping ? null : frameFileName(frameIndex),
      timingTicks64: ticks.toString(),
      epochMs: frameEpochMs,
      bytes: this.frameBytes,
      written: false,
    };
    if (this.dropping) {
      packet.deferred = 'ring-full';
      this.framesDeferred += 1;
    } else {
      this.pending.push({ packet, file: frameFileName(frameIndex), start: this.frameStart, end: this.head });
    }
    this.waiting.push(packet);
    this.frameStart = this.head;
    this.frameBytes = 0;
    this.dropping = false;
    try {
      this.onFrameArrived?.(packet);
    } catch {
      /* a consumer of arriving frames must never stop intake */
    }
    this.settle();
    this.kick();
    const waiting = this.packetsWaiting();
    if (waiting >= this.metadataBudget) {
      this.stopIntake(new Error(`${waiting} short packets are waiting in RAM for ${CAPTURE_FRAMES_FILE} (budget ${this.metadataBudget}) because the drive has stopped keeping up`));
    }
  }

  private packetsWaiting(): number {
    return this.waiting.length - this.waitingHead + this.logLines.length + this.logInFlight;
  }

  /** LBA-REQ-117: the frame's time from the frameTime option, or its arrival time. */
  private frameTimeOf(frameIndex: number, arrivalEpochMs: number): number {
    if (this.frameTime === undefined) return arrivalEpochMs;
    try {
      const epochMs = this.frameTime(frameIndex, arrivalEpochMs);
      return Number.isFinite(epochMs) ? epochMs : arrivalEpochMs;
    } catch {
      return arrivalEpochMs;
    }
  }

  /**
   * Hands every packet whose fate is known, in frame order, to the frames.jsonl writer and forgets it. A stream's
   * header goes just before its first packet: streams are numbered in order of first appearance and packets settle
   * in frame order, so the next header due is always stream `streamsAnnounced`.
   */
  private settle(): void {
    while (this.waitingHead < this.waiting.length) {
      const packet = this.waiting[this.waitingHead] as CaptureShortPacket;
      if (!packet.written && packet.deferred === undefined) break;
      let line = `${JSON.stringify(packet)}\n`;
      if (packet.stream === this.streamsAnnounced) {
        line = `${JSON.stringify(this.streams[packet.stream])}\n${line}`;
        this.streamsAnnounced += 1;
      }
      if (!this.logBroken) this.logLines.push(line);
      this.waiting[this.waitingHead] = undefined;
      this.waitingHead += 1;
    }
    if (this.waitingHead === this.waiting.length) {
      this.waiting = [];
      this.waitingHead = 0;
    } else if (this.waitingHead > 1024 && this.waitingHead * 2 > this.waiting.length) {
      this.waiting = this.waiting.slice(this.waitingHead);
      this.waitingHead = 0;
    }
    if (!this.logging && this.logLines.length > 0) {
      this.logging = true;
      this.logIdle = this.writeLog();
    }
  }

  private async writeLog(): Promise<void> {
    try {
      while (this.logLines.length > 0) {
        const text = this.logLines.join('');
        this.logInFlight = this.logLines.length;
        this.logLines = [];
        this.logHandle ??= await this.openLog(path.join(this.dir, CAPTURE_FRAMES_FILE));
        await this.logHandle.appendFile(text);
        this.logInFlight = 0;
      }
    } catch (error) {
      this.logBroken = true;
      this.logLines = [];
      this.fail(error);
    } finally {
      this.logInFlight = 0;
      this.logging = false;
    }
  }

  private async closeLog(): Promise<void> {
    while (this.logging) await this.logIdle;
    try {
      // A capture with no frames still gets an empty frames.jsonl.
      if (!this.logBroken) this.logHandle ??= await this.openLog(path.join(this.dir, CAPTURE_FRAMES_FILE));
      await this.logHandle?.close();
    } catch (error) {
      this.fail(error);
    }
  }

  private kick(): void {
    if (this.running || this.failure || this.pending.length === 0) return;
    this.running = true;
    this.idle = this.drain();
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0 && !this.failure) {
        const frame = this.pending[0];
        const started = performance.now();
        let bytes: Uint8Array;
        try {
          // A frame that wraps the end of the ring is copied whole; a copy that finds no RAM fails the drain like a write.
          bytes = this.view(frame.start, frame.end);
          await this.writer.write(path.join(this.dir, frame.file), bytes, frame.packet.epochMs);
        } catch (error) {
          this.fail(error);
          break;
        }
        const elapsed = performance.now() - started;
        this.drainBusyMs += elapsed;
        this.maxFrameWriteMs = Math.max(this.maxFrameWriteMs, elapsed);
        frame.packet.written = true;
        this.framesWritten += 1;
        this.bytesWritten += frame.end - frame.start;
        this.firstWrittenEpochMs ??= frame.packet.epochMs;
        this.lastWrittenEpochMs = frame.packet.epochMs;
        this.streamSummaries[frame.packet.stream].framesWritten += 1;
        try {
          this.onFrameWritten?.(frame.packet, bytes, this.streams[frame.packet.stream]);
        } catch {
          /* a consumer of written frames must never stop the drain */
        }
        this.tail = frame.end;
        this.pending.shift();
        this.backlogChanged();
        this.settle();
      }
    } finally {
      this.running = false;
    }
  }

  private backlogChanged(): void {
    try {
      this.onBacklogChange?.();
    } catch {
      /* a backlog listener must never stop intake or the drain */
    }
  }

  private view(start: number, end: number): Uint8Array {
    const physical = start % this.capacity;
    const length = end - start;
    if (physical + length <= this.capacity) return this.buf.subarray(physical, physical + length);
    const copy = Buffer.allocUnsafe(length);
    const first = this.capacity - physical;
    this.buf.copy(copy, 0, physical, this.capacity);
    this.buf.copy(copy, first, 0, length - first);
    return copy;
  }

  private stopIntake(error: unknown): void {
    this.closed = true;
    if (this.intakeFailure) return;
    this.intakeFailure = error instanceof Error ? error : new Error(String(error));
    this.report(this.intakeFailure);
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    this.failure = error instanceof Error ? error : new Error(String(error));
    this.report(this.failure);
  }

  private report(error: Error): void {
    if (this.reported) return;
    this.reported = true;
    this.onError?.(error);
  }
}
