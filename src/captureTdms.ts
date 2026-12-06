/**
 * LBA-REQ-110: the capture's TDMS sink on the extension host's main thread. The RAM ring hands it every frame it has
 * written; the sink keeps the first frame of each second of each stream (wei05 FrameSelector, per LBA-REQ-111 stream)
 * and passes a copy to the TDMS worker.
 * TDMS gives way to the PNG capture (LBA-SYS-REQ-005): a frame is skipped while the worker is busy
 * (TDMS_MAX_IN_FLIGHT), while PNG frames fill a quarter of the ring or more (TDMS_BACKLOG_LIMIT; the worker also waits
 * between write chunks then), or when it would take the frames in flight past the RAM kept for TDMS
 * (TDMS_RAM_RESERVE_BYTES, LBA-SYS-REQ-004). The first TDMS failure stops TDMS; the capture goes on.
 * LBA-REQ-128: status() says whether TDMS writes, has stalled (frames arrive, none committed for TDMS_STALL_MS) or has
 * stopped (with its code), for capture-status.json.
 */
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import type { CaptureShortPacket, CaptureStreamHeader } from './captureRing';
import { checkOwnFolder, readTdmsManifest, recoverTdmsSeries, TdmsNotOwnedError, tdmsCloseFailureReason, tdmsFrameRamBytes, tdmsSeriesOwnedBy, tdmsStreamDirName, tdmsStreamResult, type TdmsStreamInfo } from './tdms';
import type { TdmsCloseFailure, TdmsRequest, TdmsResponse, TdmsStreamResult, TdmsUnpublished, TdmsWorkerData } from './tdmsWorker';

export const CAPTURE_TDMS_SETTING = 'labviewBenchmarkActor.captureTdms';
export const CAPTURE_TDMS_SCHEMA = 'labview-benchmark-actor/capture-tdms@1';
export const CAPTURE_TDMS_DIR = 'tdms';
export const CAPTURE_TDMS_FILE = 'tdms.json';
export const TDMS_MAX_IN_FLIGHT = 2;
/**
 * RAM kept free for TDMS: the frames in flight never need more (tdmsFrameRamBytes: the PNG copies, the decode and one
 * read-back chunk each). Two 3840x2160 frames fit; a single frame that does not fit stops TDMS.
 */
export const TDMS_RAM_RESERVE_BYTES = 256 * 1024 * 1024;
/** The share of the ring holding PNG frames that wait for the drive at which TDMS backs off. */
export const TDMS_BACKLOG_LIMIT = 0.25;
/**
 * LBA-REQ-128: frames that keep arriving while TDMS commits none for longer than this mark TDMS stalled. TDMS keeps one
 * frame per second of each stream, so this is 20 of its frame periods, twice the ten a frame source gets
 * (FRAME_SOURCE_STALL_PERIODS): TDMS gives way on purpose (PNG backlog, a busy worker, its RAM) and a large frame takes
 * a while to decode and write, so a short gap is not a stall; tens of seconds without a commit are.
 */
export const TDMS_STALL_MS = 20000;
const FINISH_TIMEOUT_MS = 120000;
/** Stop's deadlines run on a monotonic clock: a wall clock set back while Stop waits does not extend them. */
const monotonicMs = (): number => performance.now();

export interface TdmsBackend {
  post(message: TdmsRequest, transfer?: ArrayBuffer[]): void;
  close(): Promise<void>;
}

export type TdmsBackendFactory = (data: TdmsWorkerData, onMessage: (message: TdmsResponse) => void, onError: (error: Error) => void) => TdmsBackend;

export const workerTdmsBackend: TdmsBackendFactory = (data, onMessage, onError) => {
  const worker = new Worker(path.join(__dirname, 'tdmsWorker.js'), { workerData: data });
  let closing = false;
  worker.on('message', onMessage);
  worker.on('error', onError);
  worker.on('exit', (code) => {
    if (!closing) onError(new Error(`the TDMS worker exited (code ${code})`));
  });
  return {
    post: (message, transfer) => worker.postMessage(message, transfer),
    close: async () => {
      closing = true;
      await worker.terminate();
    },
  };
};

export interface CaptureTdmsSummary {
  schema: typeof CAPTURE_TDMS_SCHEMA;
  dir: string;
  framesOffered: number;
  framesSelected: number;
  framesWritten: number;
  framesSkippedBusy: number;
  /** Skipped because PNG frames filled TDMS_BACKLOG_LIMIT of the ring or more. */
  framesSkippedBacklog: number;
  /** Skipped because the frames in flight would have needed more than TDMS_RAM_RESERVE_BYTES. */
  framesSkippedRam: number;
  framesNotWritten: number;
  splits: number;
  bytesWritten: number;
  /** The first and last capture time in the streams' index.json files, or null when they hold no frame. */
  firstCaptureMs: number | null;
  lastCaptureMs: number | null;
  maxDecodeMs: number;
  maxWriteMs: number;
  /**
   * LBA-REQ-111: one series per stream, in order of stream number, as its index.json holds it. The frame, split and
   * byte counts above are the totals of these series.
   */
  streams: TdmsStreamResult[];
  /** The series whose index.json could not be written, or whose recovery failed, with why: their journals stay for recovery. */
  unpublished: TdmsUnpublished[];
  /** The series whose last split failed to close at Stop, with why, whatever else stopped TDMS; each split stays in its index.json. */
  closeFailures: TdmsCloseFailure[];
  /** Why TDMS stopped before the capture ended, or null. */
  stopped: string | null;
  stoppedCode: string | null;
}

export type CaptureTdmsState = 'writing' | 'stalled' | 'stopped';

/** LBA-REQ-128: the `tdms` object of capture-status.json. */
export interface CaptureTdmsStatus {
  state: CaptureTdmsState;
  /** Why TDMS stopped, as a code (TDMS_LOW_SPACE, TDMS_START, ...); null unless it stopped. */
  code: string | null;
  /** Why TDMS stopped or stalled; null while it writes. */
  reason: string | null;
  framesWritten: number;
  /**
   * The capture time of the last frame TDMS committed, or null before its first: while capturing, of the last frame
   * the worker acknowledged; once Stop has finished TDMS, of the last frame its series hold (tdms.json lastCaptureMs),
   * so a frame recovered from a journal counts.
   */
  lastFrameAt: string | null;
  stallThresholdMs: number;
  updatedAt: string;
}

const seconds = (ms: number): string => String(Math.round(ms) / 1000);

/** LBA-REQ-128: the `tdms` status of a capture whose TDMS sink could not start. */
export function tdmsStartFailureStatus(reason: string, now: number = Date.now()): CaptureTdmsStatus {
  return {
    state: 'stopped',
    code: 'TDMS_START',
    reason,
    framesWritten: 0,
    lastFrameAt: null,
    stallThresholdMs: TDMS_STALL_MS,
    updatedAt: new Date(now).toISOString(),
  };
}

/** LBA-REQ-128: the Output line for a stall, or for a commit after one (onStateChange). */
export function tdmsStateLine(status: CaptureTdmsStatus): string {
  if (status.state !== 'stalled') return `TDMS: writing again: ${status.framesWritten} frame(s), the last at ${status.lastFrameAt}`;
  const last = status.lastFrameAt === null ? '' : `, the last at ${status.lastFrameAt}`;
  return `TDMS: stalled: ${status.reason}, after ${status.framesWritten} frame(s)${last}; the PNG capture goes on`;
}

export interface CaptureTdmsOptions {
  minFreeBytes?: number;
  capBytes?: number;
  backend?: TdmsBackendFactory;
  /** Called once, when TDMS stops before the capture ends, with why and its code (TDMS_LOW_SPACE, TDMS_WORKER, ...). */
  onStop?: (error: Error, code: string) => void;
  /**
   * LBA-REQ-128: called when TDMS stalls (frames keep arriving, none committed for more than `stallMs`) and when it
   * commits a frame again, until finish is called. The extension tells none once Stop has started: the stop beacon
   * reads the status as TDMS ends.
   */
  onStateChange?: (status: CaptureTdmsStatus) => void;
  /** LBA-REQ-128: defaults to TDMS_STALL_MS. */
  stallMs?: number;
  /** The clock the stall is timed on and the status is stamped with; defaults to Date.now. */
  now?: () => number;
  finishTimeoutMs?: number;
  /** LBA-SYS-REQ-005: the share of the ring holding frames that wait for the drive (CaptureRing.backlogFraction). */
  backlog?: () => number;
}

const round3 = (ms: number): number => Math.round(ms * 1000) / 1000;

/**
 * LBA-REQ-110: the Output lines for what Stop could not finish, after the summary line (which holds `stopped`): each
 * series left unpublished, each close failure other than the reason TDMS stopped, and a tdms.json that could not be
 * written after TDMS had stopped for another reason.
 */
export function tdmsFailureLines(tdms: CaptureTdmsSummary, summaryError: string | undefined): string[] {
  const lines: string[] = [];
  for (const failure of tdms.unpublished) {
    // The writer may have failed before it created a journal: only one that exists is left there.
    lines.push(`TDMS: index.json could not be written in ${failure.dir} (${failure.error}); any index.journal.jsonl there is left in place for recovery.`);
  }
  // Listed whatever stopped TDMS: a close failure behind another reason is not in `stopped`. Its error says whether the
  // split stays in index.json or is left out. Only the failure that is the reason, with its folder, is in the summary
  // line already: another stream's close can fail with the same text.
  for (const failure of tdms.closeFailures.filter((f) => tdmsCloseFailureReason(f) !== tdms.stopped)) {
    lines.push(`TDMS: ${tdmsCloseFailureReason(failure)}.`);
  }
  if (summaryError !== undefined && tdms.stopped !== summaryError) lines.push(`TDMS: ${summaryError}`);
  return lines;
}

/**
 * Writes `text` as the whole of `file`, never through what is at its name: to a file created exclusively next to it
 * (so not through a link), synced, then renamed over `file`, so a hard or symbolic link at the name is replaced and the
 * file it names is not written. A failure leaves `file` as it was and removes the new file.
 */
async function replaceFile(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await fsp.open(temp, 'wx');
  try {
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temp, file);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

interface FinishReply {
  streams?: TdmsStreamResult[];
  unpublished?: TdmsUnpublished[];
  closeFailures?: TdmsCloseFailure[];
  error?: string;
  code?: string;
}

export class CaptureTdmsSink {
  readonly dir: string;
  private readonly backend: TdmsBackend;
  private readonly onStop?: (error: Error, code: string) => void;
  private readonly onStateChange?: (status: CaptureTdmsStatus) => void;
  private readonly stallMs: number;
  private readonly now: () => number;
  /**
   * LBA-REQ-128: the capture time of the last frame committed (lastFrameAt); when TDMS began waiting for a commit (the
   * arrival of the first frame it could have taken since the last commit, or that commit itself when such a frame was
   * still pending); the frames it could take that have arrived but not yet been offered, in frame order, one per second
   * of each stream (the first to arrive), each with its arrival; and whether a frame it could take was not handed over
   * (skipped on offer, or deferred by the ring) since the last commit. Only frames the ring holds to write are awaited,
   * so the ring's capacity bounds them.
   */
  private lastFrameMs: number | undefined;
  private waitingSinceMs: number | undefined;
  private readonly unoffered: Array<{ frameIndex: number; stream: number; second: number; sinceMs: number }> = [];
  private missed = false;
  private stalled = false;
  private readonly finishTimeoutMs: number;
  private readonly backlog: (() => number) | undefined;
  /** Shared with the worker: 1 while PNG frames fill TDMS_BACKLOG_LIMIT of the ring or more. */
  private readonly backlogFlag = new Int32Array(new SharedArrayBuffer(4));
  private readonly lastSecond = new Map<number, number>();
  /** The streams the worker was sent frames of, so their series can be found if it dies. */
  private readonly posted = new Map<number, TdmsStreamInfo>();
  /**
   * LBA-REQ-110: this capture, as the worker names it in each series it makes (TDMS_OWNER_FILE). A frame posted shows
   * only which streams to look at; this shows which series there are this capture's.
   */
  private readonly owner = randomBytes(16).toString('hex');
  private inFlight = 0;
  /** The RAM each frame in flight needs (tdmsFrameRamBytes), in the order the worker answers them. */
  private readonly inFlightRam: number[] = [];
  private inFlightRamBytes = 0;
  private workerGone = false;
  /** The finish could not be posted: the worker never wrote its index.json files, so once it exits its journals are recovered. */
  private finishNotPosted = false;
  /** Set once the summary is final: a late reply from a worker past its deadline changes nothing. */
  private closed = false;
  private finishing: Promise<CaptureTdmsSummary> | undefined;
  private settleFinish: ((reply: FinishReply) => void) | undefined;
  private readonly summary: CaptureTdmsSummary;
  private summaryFailure: string | undefined;

  /**
   * Why tdms.json could not be written, once finish has settled; undefined when it was. Set even when TDMS had already
   * stopped for another reason, which `stopped` keeps, so Stop can report both.
   */
  get summaryError(): string | undefined {
    return this.summaryFailure;
  }

  constructor(readonly runDir: string, options: CaptureTdmsOptions = {}) {
    this.dir = path.join(runDir, CAPTURE_TDMS_DIR);
    this.onStop = options.onStop;
    this.onStateChange = options.onStateChange;
    this.stallMs = options.stallMs ?? TDMS_STALL_MS;
    this.now = options.now ?? Date.now;
    this.finishTimeoutMs = options.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
    this.backlog = options.backlog;
    this.summary = {
      schema: CAPTURE_TDMS_SCHEMA,
      dir: this.dir,
      framesOffered: 0,
      framesSelected: 0,
      framesWritten: 0,
      framesSkippedBusy: 0,
      framesSkippedBacklog: 0,
      framesSkippedRam: 0,
      framesNotWritten: 0,
      splits: 0,
      bytesWritten: 0,
      firstCaptureMs: null,
      lastCaptureMs: null,
      maxDecodeMs: 0,
      maxWriteMs: 0,
      streams: [],
      unpublished: [],
      closeFailures: [],
      stopped: null,
      stoppedCode: null,
    };
    const data: TdmsWorkerData = {
      dir: this.dir,
      minFreeBytes: options.minFreeBytes ?? 0,
      ...(options.capBytes ? { capBytes: options.capBytes } : {}),
      backlog: this.backlogFlag,
      owner: this.owner,
    };
    this.backend = (options.backend ?? workerTdmsBackend)(data, (message) => this.receive(message), (error) => this.crash(error));
  }

  /** The ring calls this after it wrote a frame; `bytes` is only valid during the call. */
  offer(packet: CaptureShortPacket, bytes: Uint8Array, stream: CaptureStreamHeader): void {
    const backedUp = this.updateBacklog();
    if (this.finishing || this.summary.stopped !== null) return;
    // LBA-REQ-128: the ring writes frames in order, so this frame and those before it are no longer awaited.
    while (this.unoffered.length > 0 && this.unoffered[0].frameIndex <= packet.frameIndex) this.unoffered.shift();
    this.summary.framesOffered += 1;
    const captureMs = Math.floor(packet.epochMs);
    const second = Math.floor(captureMs / 1000);
    if (second <= (this.lastSecond.get(stream.stream) ?? -Infinity)) {
      if (this.unoffered.length === 0 && this.inFlight === 0 && !this.missed) this.waitingSinceMs = undefined;
      return;
    }
    // LBA-REQ-128: a frame TDMS could take; one it then does not hand to the worker counts towards a stall.
    const now = this.now();
    this.waitingSinceMs ??= now;
    if (backedUp) {
      this.summary.framesSkippedBacklog += 1;
      this.missed = true;
      this.checkStall(now);
      return;
    }
    if (this.inFlight >= TDMS_MAX_IN_FLIGHT) {
      this.summary.framesSkippedBusy += 1;
      this.missed = true;
      this.checkStall(now);
      return;
    }
    const { width, height, bitDepth, colourType } = stream;
    const ram = tdmsFrameRamBytes(width, height, colourType, bytes.byteLength);
    if (ram > TDMS_RAM_RESERVE_BYTES) {
      this.stop(
        `a ${width}x${height} frame needs ${(ram / 1024 ** 2).toFixed(1)} MiB of RAM to go to TDMS, more than the ${TDMS_RAM_RESERVE_BYTES / 1024 ** 2} MiB kept for it`,
        'TDMS_RAM',
      );
      return;
    }
    if (this.inFlightRamBytes + ram > TDMS_RAM_RESERVE_BYTES) {
      this.summary.framesSkippedRam += 1;
      this.missed = true;
      this.checkStall(now);
      return;
    }
    // The ring ignores what offer throws, so a frame that cannot be handed over stops TDMS here, and frees its slot.
    this.summary.framesSelected += 1;
    let png: Uint8Array<ArrayBuffer>;
    try {
      png = new Uint8Array(bytes.byteLength);
      png.set(bytes);
    } catch (error) {
      this.notHandedOver(error);
      return;
    }
    const info: TdmsStreamInfo = { stream: stream.stream, width, height, bitDepth, colourType };
    this.lastSecond.set(stream.stream, second);
    this.dropUnoffered((entry) => entry.stream === stream.stream && entry.second <= second);
    this.inFlight += 1;
    this.inFlightRam.push(ram);
    this.inFlightRamBytes += ram;
    try {
      this.backend.post({ type: 'frame', captureMs, png, stream: info }, [png.buffer]);
      // Only a stream the worker was handed a frame of is looked at when Stop salvages, and only its series that names
      // this capture (owner) is taken: a folder of its name the worker never wrote to, or refused (one left by an earlier
      // capture, say), is not recovered as this capture's.
      this.posted.set(stream.stream, info);
    } catch (error) {
      this.inFlight -= 1;
      this.inFlightRamBytes -= this.inFlightRam.pop() ?? 0;
      this.notHandedOver(error);
    }
  }

  /** LBA-REQ-110: a selected frame that could not be copied or posted to the worker is not written, and stops TDMS. */
  private notHandedOver(error: unknown): void {
    this.summary.framesNotWritten += 1;
    this.stop(`a frame could not be handed to the TDMS worker: ${error instanceof Error ? error.message : String(error)}`, 'TDMS_OFFER');
  }

  /**
   * LBA-REQ-128: the ring calls this as each frame arrives, before its file is written
   * (CaptureRingOptions.onFrameArrived), so a PNG write that never completes cannot hide a stall. A frame TDMS could
   * take starts the wait for a commit and, the first of its second of its stream, is awaited until it (or a later frame
   * of that second) is offered or its second is taken; while the oldest awaited frame has waited longer than the
   * threshold, each later frame checks the stall, as one skipped on offer does. A frame the ring deferred (full) is
   * never offered, so it is not awaited: it is a frame not handed over, and checks the stall at once.
   */
  arrived(packet: CaptureShortPacket): void {
    if (this.finishing || this.summary.stopped !== null) return;
    const second = Math.floor(Math.floor(packet.epochMs) / 1000);
    if (second <= (this.lastSecond.get(packet.stream) ?? -Infinity)) return;
    const now = this.now();
    this.waitingSinceMs ??= now;
    if (packet.deferred !== undefined) {
      this.missed = true;
      this.checkStall(now);
      return;
    }
    const oldest = this.unoffered[0];
    if (oldest !== undefined && now - oldest.sinceMs > this.stallMs) this.checkStall(now);
    if (!this.awaits(packet.stream, second)) this.unoffered.push({ frameIndex: packet.frameIndex, stream: packet.stream, second, sinceMs: now });
  }

  /** Whether a frame of this second of the stream is already awaited (the stream's latest awaited frame is of it). */
  private awaits(stream: number, second: number): boolean {
    for (let index = this.unoffered.length - 1; index >= 0; index -= 1) {
      if (this.unoffered[index].stream === stream) return this.unoffered[index].second >= second;
    }
    return false;
  }

  private dropUnoffered(done: (entry: { stream: number; second: number }) => boolean): void {
    let kept = 0;
    for (const entry of this.unoffered) if (!done(entry)) this.unoffered[kept++] = entry;
    this.unoffered.length = kept;
  }

  /**
   * LBA-REQ-128: TDMS is stalled once a frame it could have taken has waited longer than the threshold for any
   * commit, and frames still arrive that it does not hand to the worker (skipped on offer, or arriving while an earlier
   * one it could take is still not offered). The streams share it: a commit on any of them ends the stall.
   */
  private checkStall(now: number): void {
    if (this.stalled || this.waitingSinceMs === undefined || now - this.waitingSinceMs <= this.stallMs) return;
    this.stalled = true;
    this.onStateChange?.(this.status());
  }

  /**
   * LBA-REQ-128: a commit ends the wait only when no frame TDMS could take is still pending. One that arrived but is not
   * yet offered, or another frame still in flight (receive counts this reply out first), waits on from this commit, so
   * the stall is measured from the last commit (or the oldest awaited frame's arrival, if later), not from the next
   * frame to arrive. Frames skipped before it no longer count.
   */
  private committed(captureMs: number): void {
    this.lastFrameMs = Math.max(this.lastFrameMs ?? -Infinity, captureMs);
    this.missed = false;
    this.waitingSinceMs = this.unoffered.length > 0 || this.inFlight > 0 ? this.now() : undefined;
    if (!this.stalled) return;
    this.stalled = false;
    if (this.finishing === undefined && this.summary.stopped === null) this.onStateChange?.(this.status());
  }

  /**
   * LBA-REQ-128: TDMS as capture-status.json shows it: stopped (with the code tdms.json keeps), stalled, or writing.
   * Read at Stop, once finish has settled, it is what tdms.json holds.
   */
  status(): CaptureTdmsStatus {
    const now = this.now();
    const stopped = this.summary.stopped !== null;
    return {
      state: stopped ? 'stopped' : this.stalled ? 'stalled' : 'writing',
      code: stopped ? this.summary.stoppedCode : null,
      reason: stopped ? this.summary.stopped : this.stalled ? `no TDMS frame committed for more than ${seconds(this.stallMs)} s while frames arrived` : null,
      framesWritten: this.summary.framesWritten,
      lastFrameAt: this.lastFrameMs === undefined ? null : new Date(this.lastFrameMs).toISOString(),
      stallThresholdMs: this.stallMs,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * LBA-SYS-REQ-005: reads the ring's backlog and tells the worker whether to wait. The ring calls it as frames arrive
   * and as they reach the drive (CaptureRingOptions.onBacklogChange), so the worker waits as soon as PNG frames back
   * up and resumes as soon as they catch up. Once finishing starts, the worker never waits.
   */
  updateBacklog(): boolean {
    const backedUp = this.finishing === undefined && (this.backlog?.() ?? 0) >= TDMS_BACKLOG_LIMIT;
    this.signalBacklog(backedUp);
    return backedUp;
  }

  /** Waits for the worker, writes tdms.json next to ring.json and returns the summary. Never throws. */
  finish(): Promise<CaptureTdmsSummary> {
    this.finishing ??= this.complete();
    return this.finishing;
  }

  private async complete(): Promise<CaptureTdmsSummary> {
    // Stop waits for TDMS at most twice the finish timeout: once for the worker to finish and exit, and once to read or
    // recover its series; tdms.json is written within what is left of it.
    const workerDeadline = monotonicMs() + this.finishTimeoutMs;
    const deadline = workerDeadline + this.finishTimeoutMs;
    this.signalBacklog(false);
    const reply = await new Promise<FinishReply>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ error: `the TDMS worker did not finish within ${this.finishTimeoutMs / 1000} s` });
      }, this.finishTimeoutMs);
      this.settleFinish = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      if (this.workerGone) this.settleFinish({});
      else {
        // A post that throws is a finish that failed: the worker is still shut down and tdms.json still written.
        try {
          this.backend.post({ type: 'finish' });
        } catch (error) {
          this.finishNotPosted = true;
          this.settleFinish({ error: `the TDMS worker could not be told to finish: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
    });
    this.settleFinish = undefined;
    this.closed = true;
    this.summary.framesNotWritten += this.inFlight;
    this.dropInFlight();
    if (reply.error && this.summary.stopped === null) {
      this.summary.stopped = reply.error;
      // A check that failed while finishing (a folder replaced, say) keeps its code; any other failure is TDMS_FINISH.
      this.summary.stoppedCode = reply.code === 'TDMS_VERIFY' ? 'TDMS_VERIFY' : 'TDMS_FINISH';
    }
    // A worker stuck on its drive may not end when told to: its shutdown gets what is left of the worker's time, and
    // Stop does not wait for it beyond that.
    const exited = await this.closeBackend(workerDeadline);
    // A worker that died, or was never told to finish, never wrote its index.json files: recover them from their
    // journals, once it is known to have exited. One that may still be writing has only the index.json files it has
    // published read.
    const recover = (this.workerGone || this.finishNotPosted) && exited;
    const salvaged = reply.streams === undefined ? await this.salvage(recover) : { streams: reply.streams, unpublished: [] };
    const streams = salvaged.streams;
    // Count what the series hold: a torn split's frames were written, then left out of index.json, and a frame the
    // worker wrote but could not acknowledge before it died is in its recovered series.
    const held = streams.reduce((sum, stream) => sum + stream.frames, 0);
    this.summary.framesNotWritten += this.summary.framesWritten - held;
    this.summary.framesWritten = held;
    this.summary.bytesWritten = streams.reduce((sum, stream) => sum + stream.bytes, 0);
    this.summary.splits = streams.reduce((sum, stream) => sum + stream.splits, 0);
    this.summary.streams = streams;
    this.summary.unpublished = [...(reply.unpublished ?? []), ...salvaged.unpublished];
    this.summary.closeFailures = reply.closeFailures ?? [];
    const bounded = streams.filter((stream) => stream.firstCaptureMs !== null);
    this.summary.firstCaptureMs = bounded.length > 0 ? Math.min(...bounded.map((stream) => stream.firstCaptureMs as number)) : null;
    this.summary.lastCaptureMs = bounded.length > 0 ? Math.max(...bounded.map((stream) => stream.lastCaptureMs as number)) : null;
    // LBA-REQ-128: the beacon's last frame is the last one the series hold, a frame recovered from a journal included.
    this.lastFrameMs = this.summary.lastCaptureMs ?? undefined;
    this.summary.maxDecodeMs = round3(this.summary.maxDecodeMs);
    this.summary.maxWriteMs = round3(this.summary.maxWriteMs);
    await this.writeSummary(deadline);
    return this.summary;
  }

  /**
   * Writes tdms.json without blocking the extension host, and waits for it only until `deadline`: a drive that stalls
   * leaves the summary's reason as TDMS_SUMMARY, and a write that lands later holds the summary without it. A failure
   * is kept in summaryError whether or not TDMS had stopped already. tdms.json is never written through what is at its
   * name (replaceFile): a link there is replaced, and the file it names is left as it was.
   */
  private async writeSummary(deadline: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const written = replaceFile(path.join(this.runDir, CAPTURE_TDMS_FILE), `${JSON.stringify(this.summary, null, 2)}\n`)
      .then(() => undefined, (error: Error) => error.message);
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`the drive did not finish within the ${(2 * this.finishTimeoutMs) / 1000} s Stop waits for TDMS`), Math.max(0, deadline - monotonicMs()));
    });
    const failure = await Promise.race([written, late]);
    clearTimeout(timer);
    if (failure === undefined) return;
    this.summaryFailure = `${CAPTURE_TDMS_FILE} could not be written: ${failure}`;
    if (this.summary.stopped === null) {
      this.summary.stopped = this.summaryFailure;
      this.summary.stoppedCode = 'TDMS_SUMMARY';
    }
  }

  private receive(message: TdmsResponse): void {
    if (this.closed) return;
    if (message.type === 'finished') {
      this.settleFinish?.({ streams: message.streams, unpublished: message.unpublished, closeFailures: message.closeFailures, error: message.error, code: message.code });
      return;
    }
    this.inFlight -= 1;
    this.inFlightRamBytes -= this.inFlightRam.shift() ?? 0;
    if (message.ok) {
      this.summary.framesWritten += 1;
      this.summary.bytesWritten += message.bytes;
      this.summary.maxDecodeMs = Math.max(this.summary.maxDecodeMs, message.decodeMs);
      this.summary.maxWriteMs = Math.max(this.summary.maxWriteMs, message.writeMs);
      this.committed(message.captureMs);
      return;
    }
    this.summary.framesNotWritten += 1;
    if (message.error !== undefined) this.stop(message.error, message.code ?? 'TDMS_WRITE');
  }

  /**
   * Ends the worker, waiting until `by` at most; true once it has exited. A close that fails or is still running at
   * `by` does not show that the worker stopped writing.
   */
  private async closeBackend(by: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const closed = Promise.resolve()
      .then(() => this.backend.close())
      .then(() => true, () => false);
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, by - monotonicMs()));
    });
    const exited = await Promise.race([closed, late]);
    clearTimeout(timer);
    return exited;
  }

  /**
   * The series of each stream the worker was sent frames of, in stream order: recovered from its journal when the
   * worker is gone, else only an index.json already written. Only a series whose owner file names this capture
   * (tdmsSeriesOwnedBy) is read or recovered: recovery also checks that owner against its own folder snapshot and
   * revalidates both before changes. One the worker refused, or never made, is left as it is and named nowhere.
   * Takes no longer than the finish timeout; a series that
   * cannot be read is left out, and one with no folder had no frame written. A series whose recovery fails is listed
   * in `unpublished` with its folder and why, its journal kept; one with no folder, or whose recovery the deadline
   * stopped, is not. Once the time is up no other stream is started, and recovery, or a read of index.json, stops
   * before its next read or change on the drive. Nothing is read or recovered through a tdms or stream folder that is a
   * symbolic link, a junction or a file (checkOwnFolder): when recovering, a tdms folder like that is listed in
   * `unpublished`, and a stream folder like that fails its recovery.
   */
  private async salvage(recover: boolean): Promise<{ streams: TdmsStreamResult[]; unpublished: TdmsUnpublished[] }> {
    const found: TdmsStreamResult[] = [];
    const failed: TdmsUnpublished[] = [];
    let aborted = false;
    // Once the time is up, a read of index.json in progress ends before its next step on the drive.
    const stop = (): void => {
      if (aborted) throw new Error('salvage stopped');
    };
    const work = (async () => {
      // A tdms folder that is a link or junction could lead to another run's series: none is read or recovered through it.
      try {
        await checkOwnFolder(this.dir, stop);
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
        if (recover && !missing) failed.push({ dir: this.dir, error: `recovery failed: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      for (const info of [...this.posted.values()].sort((a, b) => a.stream - b.stream)) {
        if (aborted) return;
        const dir = path.join(this.dir, tdmsStreamDirName(info));
        try {
          // A frame posted does not show that the worker made the series at its folder: it may have refused one already
          // there (an earlier capture's) and died. Recovery rechecks the owner against its own folder snapshot so a
          // replacement after this quick check is left as it is, and named nowhere.
          await checkOwnFolder(dir, stop);
          if (!(await tdmsSeriesOwnedBy(dir, this.owner, stop))) continue;
          let manifest;
          if (recover) manifest = await recoverTdmsSeries(dir, () => aborted, this.owner);
          else manifest = await readTdmsManifest(dir, stop);
          if (manifest && !aborted) found.push(tdmsStreamResult(info, dir, manifest));
        } catch (error) {
          if (error instanceof TdmsNotOwnedError) continue;
          // Left out: its frames count as not written. A recovery the deadline stopped fails after the list is returned.
          const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
          if (recover && !missing) failed.push({ dir, error: `recovery failed: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.finishTimeoutMs); })]);
    clearTimeout(timer);
    aborted = true;
    return { streams: found.slice(), unpublished: failed.slice() };
  }

  private crash(error: Error): void {
    if (this.closed) return;
    this.workerGone = true;
    this.summary.framesNotWritten += this.inFlight;
    this.dropInFlight();
    this.stop(error.message, 'TDMS_WORKER');
    this.settleFinish?.({});
  }

  private dropInFlight(): void {
    this.inFlight = 0;
    this.inFlightRam.length = 0;
    this.inFlightRamBytes = 0;
  }

  /** Tells the worker whether to wait between write chunks; it wakes as soon as the PNG frames have caught up. */
  private signalBacklog(backedUp: boolean): void {
    const was = Atomics.exchange(this.backlogFlag, 0, backedUp ? 1 : 0);
    if (was === 1 && !backedUp) Atomics.notify(this.backlogFlag, 0);
  }

  private stop(reason: string, code: string): void {
    if (this.summary.stopped !== null) return;
    this.summary.stopped = reason;
    this.summary.stoppedCode = code;
    this.onStop?.(new Error(reason), code);
  }
}
