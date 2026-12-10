/**
 * LBA-REQ-141 (ADR-0103): the Windows post-Stop trace collection transaction. One Windows PowerShell 5.1 helper
 * (`traceCollectHelper.ts`) holds every handle; this module chooses the set with the planner in `traceInbox.ts` and
 * reports success only after the helper has published the verified copy and its receipt. It never reads the profile
 * by itself: the inbox and run folder are explicit. There is no UI, command, setting or Stop-flow integration here.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import {
  planTraceInbox, sameTraceInboxManifest, TRACE_INBOX_CANDIDATE_SUFFIXES, traceInboxManifest, TraceInboxDigest, TraceInboxError, TraceInboxMember,
} from './traceInbox';
import { TRACE_COLLECT_HELPER_SOURCE, TRACE_COLLECT_HELPER_TYPE } from './traceCollectHelper';

export const TRACE_COLLECTION_DESTINATION = 'NITraces';
export const TRACE_COLLECTION_RECEIPT = 'trace-collection.json';
export const TRACE_COLLECTION_SCHEMA = 'lba-trace-collection@1';
const GENERATION = /^[0-9a-f]{32}$/;
// Names this collector creates in a run folder. An earlier attempt's are leftovers: reported, never opened or deleted.
const OWNED = [/^\.lba-trace-staging-[0-9a-f]{32}$/, /^\.lba-trace-collection-[0-9a-f]{32}\.tmp$/];
/**
 * With this many leftovers, an attempt that would create staging or a receipt is refused, so copies cannot pile up. The
 * helper admits one collection attempt per run folder at a time within one Windows session (the same session ID: console
 * or RDP session) before the run is listed, so this is a bound for the run (never more than this many of the collector's
 * own entries at once), not only for one listing.
 */
export const TRACE_COLLECTION_LEFTOVER_LIMIT = 4;
const stagingName = (generation: string) => `.lba-trace-staging-${generation}`;
const receiptTempName = (generation: string) => `.lba-trace-collection-${generation}.tmp`;

export type TraceCollectionRefusal = 'busy' | 'missing' | 'gap' | 'competing-set' | 'invalid-name' | 'changed' | 'conflict'
  | 'unsafe-path' | 'io-error' | 'unsupported-platform';

export interface TraceCollectionReceipt {
  schema: typeof TRACE_COLLECTION_SCHEMA;
  status: 'collected';
  generation: string;
  startedUtc: string;
  /**
   * When the collector requested publication (after the final inbox recheck; the no-replace rename follows at once),
   * or, for a recovered receipt, when recovery requested the receipt commit. Never the time the copy was staged.
   */
  publishedUtc: string;
  /** True when a retry found the published folder without its receipt and verified it against the inbox. */
  recovered: boolean;
  members: TraceInboxDigest[];
}

/**
 * `leftovers`: present exactly when Node received a valid `opened` reply, the helper's listing of the run folder, and
 * then possibly empty. The names (never paths) of staging folders and temporary receipts that earlier, interrupted
 * attempts left in the run folder; every exact match is listed, never truncated. Nothing proves that the collector still
 * owns them, so they are never opened, emptied or deleted; each attempt uses a fresh generation, so its own names never
 * collide with them. They lie beside `NITraces`, never in it, so they take no part in `already-collected` or any
 * membership check. The operator may remove them once no collection is running. Omitted when the attempt ended before
 * a valid `opened` (for example a refusal while the folders, the destination or the receipt were inspected, a run
 * folder already being collected, or a helper that could not start): omission is not proof that the run folder is clear.
 */
export type TraceCollectionResult =
  | { status: 'collected' | 'already-collected'; receipt: TraceCollectionReceipt; leftovers?: string[] }
  | {
    status: TraceCollectionRefusal;
    message: string;
    leftovers?: string[];
    /**
     * Present only with `io-error`. `unconfirmed`: a helper process was created and could not be confirmed to have
     * exited; it may still hold the sources, staging or the published folder, so the caller must not retry until it
     * has gone. `not-started`: the helper process could not be created at all, so nothing was opened or changed.
     */
    cleanup?: 'unconfirmed' | 'not-started';
    /** With `cleanup: 'unconfirmed'` after an unexpected exception (for example from `onReady`): that original error. */
    cause?: unknown;
  };

/** The subset of a child process the protocol needs; tests replace it with a scripted fake. */
export interface TraceCollectorProcess {
  /** Undefined when the process could not be created (Node then emits `error` from `spawn`, and never `exit`). */
  readonly pid?: number;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  kill(): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: () => void): unknown;
}

/** Node's failed-spawn path: no process exists (no PID) and the error comes from `spawn`, never from a later kill. */
function launchFailed(child: TraceCollectorProcess, error: unknown): boolean {
  const syscall = (error as { syscall?: unknown } | null)?.syscall;
  return child.pid === undefined && typeof syscall === 'string' && syscall.startsWith('spawn');
}

export type TraceCollectorSpawn = (command: string, args: readonly string[]) => TraceCollectorProcess;

export interface TraceCollectionRequest {
  /** The capture account's trace inbox, e.g. `%USERPROFILE%\NITraces`; never derived here. */
  inbox: string;
  /** The stopped run's folder; `NITraces` and the receipt are created inside it. */
  runFolder: string;
  platform?: NodeJS.Platform;
  spawn?: TraceCollectorSpawn;
  generation?: string;
  now?: () => Date;
  timeoutMs?: number;
  /**
   * Called after every member is staged and verified, before the final inbox recheck and publication. It receives its
   * own copy of the staged manifest: changing it never changes what is published, sealed or returned. Like
   * `beforePublish`, it is bounded by `timeoutMs` and the helper's life: if either ends first the collection fails
   * (io-error) without waiting for the callback.
   */
  onReady?: (staged: readonly TraceInboxDigest[]) => void | Promise<void>;
  /** Called after the recheck approved the inbox, immediately before publication is requested (a test seam). */
  beforePublish?: () => void | Promise<void>;
  /**
   * How long to wait for the helper to exit after stdin closes, and again after it is killed (default 5000 ms); also
   * how long a read waits for the rest of an exited helper's output before the collection fails.
   */
  exitGraceMs?: number;
}

const MESSAGES: Record<TraceCollectionRefusal, string> = {
  busy: 'A trace is still open in DETT or NI I/O Trace. Finish saving and close the export, then retry.',
  missing: 'The trace inbox is missing or incomplete.',
  gap: 'The NI I/O Trace XML family has a gap.',
  'competing-set': 'The trace inbox holds more than one candidate set.',
  'invalid-name': 'The trace inbox holds a name that is not a plain Windows file name.',
  changed: 'The trace inbox changed during collection (for example a late split part); nothing was published. Retry when both writers have finished.',
  conflict: 'The run already holds different traces or collection files; they were left untouched.',
  'unsafe-path': 'The inbox or run folder is not a plain local folder (junction, link, network or unsupported volume); nothing was collected.',
  'io-error': 'Trace collection failed; nothing was reported as collected.',
  'unsupported-platform': 'Trace collection from the capture account inbox is available on Windows only.',
};
const HELPER_CODES = new Set<string>(['busy', 'missing', 'changed', 'conflict', 'unsafe-path', 'invalid-name', 'io-error']);
/** `busy` before `opened`: the helper's admission found another attempt on the same run folder (see `Admit`). */
const RUN_BUSY = 'Another trace collection of this run folder is in progress in this Windows session; nothing was listed, created or changed. Retry when it has finished.';

class Refusal extends Error {
  /** `reason`: the helper's own sentence, when it sent a safe one (see `helperText`). */
  constructor(readonly code: TraceCollectionRefusal, message?: string, readonly reason?: string) {
    super(message ?? MESSAGES[code]);
  }
}

class ProtocolError extends Error {}

const BOOTSTRAP = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  '$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))',
  'Add-Type -TypeDefinition $s -Language CSharp -ReferencedAssemblies System.Web.Extensions | Out-Null',
  `exit [${TRACE_COLLECT_HELPER_TYPE}]::Run()`,
].join(';');

/** Windows PowerShell 5.1 from System32 (not a PATH lookup), without profile, with the bootstrap that reads the source. */
export function traceCollectorCommand(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  const root = env.SystemRoot || env.SYSTEMROOT;
  return {
    command: root ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', BOOTSTRAP],
  };
}

export const spawnTraceCollector: TraceCollectorSpawn = (command, args) => {
  const child = spawn(command, [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  return child as unknown as TraceCollectorProcess;
};

type Json = Record<string, unknown>;

/** The helper reads receipts up to 1 MiB; a larger one is refused before anything is published. */
const RECEIPT_LIMIT = 1048576;

function receiptText(value: TraceCollectionReceipt): string {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > RECEIPT_LIMIT) {
    throw new Refusal('io-error', 'The trace set is too large for one collection receipt; nothing was published.');
  }
  return text;
}

/** JSON-lines reader over the helper's stdout with an overall deadline. */
class HelperSession {
  private buffer = '';
  private readonly queue: Json[] = [];
  private waiter?: { resolve: (value: Json) => void; reject: (error: Error) => void };
  private failure?: Error;
  private corrupt = false;
  private readonly timer: NodeJS.Timeout;
  private exitTimer?: NodeJS.Timeout;
  private exited = false;
  private closing = false;
  private readonly ended: Promise<'exited' | 'not-started'>;
  private readonly outputEnded: Promise<true>;
  private terminate!: (error: Error) => void;
  /** Rejects with the first session failure: the deadline, the helper's death or broken output. */
  private readonly terminated = new Promise<never>((_resolve, reject) => {
    this.terminate = reject;
  });

  constructor(private readonly child: TraceCollectorProcess, timeoutMs: number, graceMs: number) {
    this.terminated.catch(() => undefined);
    this.ended = new Promise((resolve) => {
      // Only a real exit counts: an 'error' can be a failed kill while the helper still holds handles. A failed spawn
      // is different: no process was created, so there is nothing to wait for (Node never emits 'exit' for it).
      child.once('exit', () => resolve('exited'));
      child.on('error', (error) => {
        if (launchFailed(child, error)) resolve('not-started');
      });
    });
    this.outputEnded = new Promise((resolve) => child.stdout.once('end', () => resolve(true)));
    // The helper's death ends a pending callback wait at once. Reads still drain what it wrote before it exited, but
    // Node reports 'exit' apart from stdout closing, so they wait for that output at most `graceMs` (never until the
    // deadline): an exited helper cannot answer anything sent after it exited. Once the session is closing nothing reads
    // any more, so no timer is armed that could outlive the result.
    child.once('exit', () => {
      this.exited = true;
      this.terminate(new ProtocolError('The trace collection helper exited before it finished.'));
      if (this.closing) return;
      this.exitTimer = setTimeout(() => this.fail(new ProtocolError('The trace collection helper exited before it finished.')), graceMs);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.receive(chunk));
    child.stdout.on('end', () => this.fail(new ProtocolError('The trace collection helper exited before it finished.')));
    child.stderr.on('data', () => undefined);
    child.stdin.on('error', () => this.fail(new ProtocolError('The trace collection helper stopped reading.')));
    child.on('error', () => this.fail(new ProtocolError('The trace collection helper could not start.')));
    this.timer = setTimeout(() => {
      this.fail(new ProtocolError('The trace collection helper timed out.'));
      this.child.kill();
    }, timeoutMs);
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.corrupt = true;
        this.fail(new ProtocolError('The trace collection helper returned an invalid response.'));
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || typeof (message as Json).event !== 'string') {
        this.corrupt = true;
        this.fail(new ProtocolError('The trace collection helper returned an invalid response.'));
        return;
      }
      this.queue.push(message as Json);
    }
    this.deliver();
  }

  private fail(error: Error): void {
    if (!this.failure) {
      this.failure = error;
      this.terminate(error);
    }
    this.deliver();
  }

  private deliver(): void {
    if (!this.waiter) return;
    const waiter = this.waiter;
    if (this.queue.length) {
      this.waiter = undefined;
      waiter.resolve(this.queue.shift()!);
    } else if (this.failure) {
      this.waiter = undefined;
      waiter.reject(this.failure);
    }
  }

  next(): Promise<Json> {
    if (this.waiter) throw new Error('One protocol read at a time.');
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.deliver();
    });
  }

  send(message: Json): void {
    if (this.failure) throw this.failure;
    // An exited helper reads nothing: a buffered nonterminal reply drained after its exit is never answered.
    if (this.exited) throw new ProtocolError('The trace collection helper exited before it finished.');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async expect(event: string): Promise<Json> {
    const message = await this.next();
    if (message.event === 'error') {
      const code = message.code;
      if (typeof code !== 'string' || !HELPER_CODES.has(code)) {
        throw new ProtocolError('The trace collection helper returned an unknown refusal.');
      }
      throw new Refusal(code as TraceCollectionRefusal, helperMessage(code as TraceCollectionRefusal, message.message), helperText(message.message));
    }
    if (message.event !== event) throw new ProtocolError('The trace collection helper answered out of order.');
    return message;
  }

  /**
   * Best effort: lets the helper remove (or, if it is not provably its own, keep) its staging before the process ends,
   * and returns its answer, if any. A helper already known to have exited is not asked: it cannot answer.
   */
  async abort(): Promise<Json | undefined> {
    if (this.exited) return undefined;
    try {
      this.send({ op: 'abort' });
      return await this.next();
    } catch {
      // The helper removes its own staging on any failure; an earlier attempt's leftovers are never touched.
      return undefined;
    }
  }

  /**
   * Runs a caller callback while the helper waits, but never longer than the session lives: the deadline, the helper's
   * death or broken output rejects at once (an abandoned callback cannot hold the result), and its own error is kept.
   */
  async during(work: () => void | Promise<void>): Promise<void> {
    if (this.failure) throw this.failure;
    const pending = Promise.resolve().then(work);
    pending.catch(() => undefined);
    await Promise.race([pending, this.terminated]);
  }

  /**
   * After the helper exited: true only if its stdout then closed with nothing after the last message the transaction
   * read (no further message, no malformed line and no unterminated text), so trailing output never passes as success.
   */
  async closedCleanly(graceMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    });
    const ended = await Promise.race([this.outputEnded, late]).finally(() => clearTimeout(timer));
    return ended && !this.corrupt && this.queue.length === 0 && this.buffer.length === 0;
  }

  /**
   * Resolves `exited` once the helper has exited, so none of its handles outlive the collection result; `not-started`
   * when its process was never created; `unconfirmed` when it did not exit after stdin closed and a kill.
   */
  async close(graceMs: number): Promise<'exited' | 'not-started' | 'unconfirmed'> {
    this.closing = true;
    clearTimeout(this.timer);
    clearTimeout(this.exitTimer);
    if (!this.failure) this.failure = new ProtocolError('The trace collection session is closed.');
    try {
      this.child.stdin.end();
    } catch {
      // Already closed.
    }
    try {
      // A helper that does not exit after its stdin closes is not left running.
      const closed = await this.endedWithin(graceMs);
      if (closed) return closed;
      this.child.kill();
      return (await this.endedWithin(graceMs)) ?? 'unconfirmed';
    } finally {
      clearTimeout(this.exitTimer);
    }
  }

  private endedWithin(ms: number): Promise<'exited' | 'not-started' | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    });
    return Promise.race([this.ended, late]).finally(() => clearTimeout(timer));
  }
}

/** The helper's own text, only when it is a short plain sentence without any path. */
function helperText(text: unknown): string | undefined {
  return typeof text === 'string' && /^[ -~]{1,200}$/.test(text) && !/[\\/]/.test(text) ? text : undefined;
}

/** The helper's own text is shown only when it is a short plain sentence without any path. */
function helperMessage(code: TraceCollectionRefusal, text: unknown): string {
  const own = helperText(text);
  return own ? `${own} ${MESSAGES[code]}` : MESSAGES[code];
}

interface Listed {
  name: string;
  directory: boolean;
  reparse: boolean;
}

interface Opened {
  inbox: Listed[];
  run: Listed[];
  destination: null | { directory: boolean; reparse: boolean; members: (Listed & { bytes?: number; sha256?: string })[] };
  receipt: string | null;
}

const invalid = () => new ProtocolError('The trace collection helper returned an invalid response.');

function listing(value: unknown): Listed[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || typeof item.directory !== 'boolean'
      || typeof item.reparse !== 'boolean') throw invalid();
    return { name: item.name, directory: item.directory, reparse: item.reparse };
  });
}

function digests(value: unknown): { name: string; bytes: number; sha256: string }[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !Number.isSafeInteger(item.bytes) || item.bytes < 0
      || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) throw invalid();
    return { name: item.name, bytes: item.bytes, sha256: item.sha256 };
  });
}

function destinationOf(destination: unknown): Opened['destination'] {
  if (destination === null) return null;
  if (!destination || typeof destination !== 'object') throw invalid();
  const value = destination as Json;
  if (typeof value.directory !== 'boolean' || typeof value.reparse !== 'boolean' || !Array.isArray(value.members)) throw invalid();
  const members = listing(value.members).map((entry, index) => {
    const raw = (value.members as Json[])[index];
    if (entry.directory || entry.reparse) return entry;
    const [digest] = digests([{ name: entry.name, bytes: raw.bytes, sha256: raw.sha256 }]);
    return { ...entry, bytes: digest.bytes, sha256: digest.sha256 };
  });
  return { directory: value.directory, reparse: value.reparse, members };
}

function opened(message: Json): Opened {
  const parsed = destinationOf(message.destination);
  if (message.receipt !== null && typeof message.receipt !== 'string') throw invalid();
  return { inbox: listing(message.inbox), run: listing(message.run), destination: parsed, receipt: message.receipt as string | null };
}

function planned(names: readonly string[]): TraceInboxMember[] {
  try {
    return planTraceInbox(names);
  } catch (error) {
    if (!(error instanceof TraceInboxError)) throw error;
    const code: TraceCollectionRefusal = error.code === 'invalid-name' ? 'invalid-name'
      : error.code === 'missing' ? 'missing' : error.code === 'gap' ? 'gap'
        : error.code === 'invalid-digest' ? 'io-error' : 'competing-set';
    throw new Refusal(code, error.message);
  }
}

/** Plan members must be plain regular files in the enumeration, never folders, junctions or links. */
function requirePlainMembers(plan: readonly TraceInboxMember[], entries: readonly Listed[]): void {
  for (const member of plan) {
    const entry = entries.find((item) => item.name === member.name);
    if (!entry || entry.directory || entry.reparse) {
      throw new Refusal('unsafe-path', `"${member.name}" is a folder, junction or link, not a saved trace. Nothing was collected.`);
    }
  }
}

function manifestOf(plan: readonly TraceInboxMember[], value: unknown): TraceInboxDigest[] {
  const list = digests(value);
  if (list.length !== plan.length || list.some((item, index) => item.name !== plan[index].name)) throw invalid();
  const empty = list.find((item) => item.bytes === 0);
  if (empty) throw new Refusal('missing', `"${empty.name}" is empty. Save the export again, then retry.`);
  return traceInboxManifest(list.map((item, index) => ({ ...plan[index], bytes: item.bytes, sha256: item.sha256 })));
}

/** A private, deep-frozen copy of a manifest: the transaction serializes and seals only this. */
function frozen(members: readonly TraceInboxDigest[]): readonly TraceInboxDigest[] {
  return Object.freeze(members.map((member) => Object.freeze({ ...member })));
}

/** A separate mutable copy for a callback or a result (every member field is a primitive). */
function copied(members: readonly TraceInboxDigest[]): TraceInboxDigest[] {
  return members.map((member) => ({ ...member }));
}

/** Exactly the staged manifest: same count, order, names, lengths and SHA-256. */
function sameDigests(list: readonly { name: string; bytes: number; sha256: string }[], staged: readonly TraceInboxDigest[]): boolean {
  return list.length === staged.length && list.every((item, index) => item.name === staged[index].name
    && item.bytes === staged[index].bytes && item.sha256 === staged[index].sha256);
}

/** Exact names (case included), lengths and SHA-256 of a published folder against the source manifest. */
function sameDestination(destination: NonNullable<Opened['destination']>, manifest: readonly TraceInboxDigest[]): boolean {
  if (destination.members.length !== manifest.length) return false;
  return manifest.every((member) => destination.members.some((entry) => entry.name === member.name && !entry.directory
    && !entry.reparse && entry.bytes === member.bytes && entry.sha256 === member.sha256));
}

/** Parses a receipt this collector wrote; anything else is not trusted as evidence of a previous collection. */
export function parseTraceCollectionReceipt(text: string): TraceCollectionReceipt | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = value as Json;
  // Canonical and real: the exact toISOString() form of an actual instant, so 2026-02-30 or 24:00 is not evidence.
  const iso = (item: unknown) => typeof item === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item)
    && !Number.isNaN(Date.parse(item)) && new Date(item).toISOString() === item;
  if (receipt.schema !== TRACE_COLLECTION_SCHEMA || receipt.status !== 'collected' || typeof receipt.generation !== 'string'
    || !GENERATION.test(receipt.generation) || !iso(receipt.startedUtc) || !iso(receipt.publishedUtc)
    || typeof receipt.recovered !== 'boolean' || !Array.isArray(receipt.members)) return undefined;
  try {
    const members = traceInboxManifest(receipt.members as TraceInboxDigest[]);
    if ((receipt.members as Json[]).some((member) => Object.keys(member).sort().join() !== 'bytes,kind,name,sequence,sha256')) return undefined;
    return {
      schema: TRACE_COLLECTION_SCHEMA, status: 'collected', generation: receipt.generation, startedUtc: receipt.startedUtc as string,
      publishedUtc: receipt.publishedUtc as string, recovered: receipt.recovered, members,
    };
  } catch {
    return undefined;
  }
}

/** Absolute local drive path, normalized; UNC, device and relative paths are refused before any helper starts. */
function localPath(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value) || /[\x00-\x1f"*<>?|]/.test(value) || value.slice(2).includes(':')) {
    throw new Refusal('unsafe-path', 'The inbox and run folder must be absolute paths on a local drive.');
  }
  const normalized = path.win32.normalize(value).replace(/\\+$/, '');
  if (normalized.length < 4) throw new Refusal('unsafe-path', 'The inbox and run folder cannot be a drive root.');
  return normalized;
}

const within = (child: string, parent: string) => {
  const a = child.toLowerCase();
  const b = parent.toLowerCase();
  return a === b || a.startsWith(`${b}\\`);
};

/**
 * Collects the inbox's single DETT export and NI I/O Trace XML family into `<runFolder>\NITraces` as one verified,
 * no-overwrite transaction, then writes `<runFolder>\trace-collection.json`. Inbox files are never moved or deleted.
 * The caller must already hold the operator's "writers finished" acknowledgement; LBA Stop alone is never that signal
 * (NI I/O Trace and DETT write after Stop). A source still open, or one whose size or last-write time changes while it
 * is collected, is refused as busy (retryable); a late split part is refused as changed. Part sizes are never used.
 * One attempt per run folder runs at a time within this Windows session (the same session ID: console or RDP session;
 * other credentials or logons in it reach the same admission mutex, subject to its security descriptor): another attempt
 * on the same folder (by any spelling) is refused as busy before it lists, creates or changes anything. Every result
 * except io-error with cleanup 'unconfirmed' is returned only after the helper has exited; after that one, do not retry
 * until the helper's exit is confirmed.
 */
export async function collectTraces(request: TraceCollectionRequest): Promise<TraceCollectionResult> {
  const platform = request.platform ?? process.platform;
  if (platform !== 'win32') return { status: 'unsupported-platform', message: MESSAGES['unsupported-platform'] };
  const graceMs = request.exitGraceMs ?? 5000;
  let session: HelperSession | undefined;
  let result: TraceCollectionResult | undefined;
  let unexpected: { error: unknown } | undefined;
  // Set once Node has a valid `opened`: from then on every result names the earlier attempts' leftovers (possibly none).
  const inventory: { leftovers?: string[] } = {};
  const noting = (outcome: TraceCollectionResult): TraceCollectionResult => (inventory.leftovers
    ? { ...outcome, leftovers: [...inventory.leftovers] } : outcome);
  try {
    const inbox = localPath(request.inbox);
    const run = localPath(request.runFolder);
    if (within(inbox, run) || within(run, inbox)) {
      throw new Refusal('unsafe-path', 'The run folder and the trace inbox must be separate folders.');
    }
    const generation = request.generation ?? randomBytes(16).toString('hex');
    if (!GENERATION.test(generation)) throw new Error('A collection generation is 32 lowercase hexadecimal digits.');
    const now = request.now ?? (() => new Date());
    const startedUtc = now().toISOString();
    const { command, args } = traceCollectorCommand();
    const child = (request.spawn ?? spawnTraceCollector)(command, args);
    session = new HelperSession(child, request.timeoutMs ?? 10 * 60_000, graceMs);
    child.stdin.write(`${Buffer.from(TRACE_COLLECT_HELPER_SOURCE, 'utf8').toString('base64')}\n`);
    result = await transact(session, {
      inbox, run, generation, startedUtc, now, onReady: request.onReady, beforePublish: request.beforePublish, inventory,
    });
  } catch (error) {
    if (error instanceof Refusal) {
      result = { status: error.code, message: error.message };
    } else if (error instanceof ProtocolError) {
      result = { status: 'io-error', message: `${error.message} ${MESSAGES['io-error']}` };
    } else {
      unexpected = { error };
    }
  }
  // No result is returned while the helper may still hold handles: success would outlive them, and a refusal tells the
  // caller a retry is safe. If the helper cannot be confirmed gone, the result is io-error with unconfirmed cleanup,
  // also when an unexpected error (for example from a callback) ended the collection; that error is kept as `cause`.
  const ended = session ? await session.close(graceMs) : 'exited';
  if (ended === 'unconfirmed') {
    const after = unexpected ? ' after an unexpected error' : result && !('receipt' in result) ? ` after refusing (${result.status})` : '';
    return noting({
      status: 'io-error',
      cleanup: 'unconfirmed',
      message: `The trace collection helper did not exit${after}; it may still hold the traces or its staging, so do not retry until it has exited. ${MESSAGES['io-error']}`,
      ...(unexpected ? { cause: unexpected.error } : {}),
    });
  }
  if (unexpected) throw unexpected.error;
  if (ended === 'not-started') {
    // No process was created, so nothing holds the traces and nothing was opened, copied or published.
    return {
      status: 'io-error',
      cleanup: 'not-started',
      message: `The trace collection helper (Windows PowerShell) could not be started; nothing was opened or changed. ${MESSAGES['io-error']}`,
    };
  }
  if (result && 'receipt' in result && !(await session!.closedCleanly(graceMs))) {
    return noting({
      status: 'io-error',
      message: `The trace collection helper wrote unexpected output after it finished, so its success is not trusted. ${MESSAGES['io-error']}`,
    });
  }
  return noting(result!);
}

/** How long Start waits for the helper's path check, Windows PowerShell's start and the helper's compilation included. */
export const TRACE_PATH_CHECK_TIMEOUT_MS = 30_000;

export interface TracePathCheckRequest {
  /** The capture account's trace inbox, e.g. `%USERPROFILE%\NITraces`. */
  inbox: string;
  /** The new run's folder, which Start has just created (empty). */
  runFolder: string;
  platform?: NodeJS.Platform;
  spawn?: TraceCollectorSpawn;
  timeoutMs?: number;
  exitGraceMs?: number;
}

/**
 * `refused`: a collection from these folders would be refused, for `reason` (the helper's own sentence when it sent a
 * safe one). `failed`: the folders could not be checked (the helper could not start, timed out, broke the protocol or
 * did not exit; `cleanup` as in `TraceCollectionResult`). Start refuses on both.
 */
export type TracePathCheckResult =
  | { status: 'ok' }
  | { status: 'refused'; code: TraceCollectionRefusal; reason: string }
  | { status: 'failed'; reason: string; cleanup?: 'unconfirmed' | 'not-started' };

/**
 * LBA-REQ-141 (ADR-0104): Start's check, before the inbox is reserved, that a collection could open both folders. The
 * collection helper makes it, so Start and collection apply one rule set: a local fixed or removable drive that is not
 * a SUBST drive, an NTFS or ReFS volume, no junction, link or other reparse point on any component of either path, and
 * separate folders. It runs the helper's own first operation, `open` (both folder chains opened by handle and both
 * folders listed; nothing is created, written or deleted), then `abort`, so the helper ends without a plan. The result
 * is returned only after the helper has exited, except `failed` with `cleanup: 'unconfirmed'` (it was killed and did not
 * exit in time). Bounded by `timeoutMs`; never blocks the extension host.
 */
export async function checkTracePaths(request: TracePathCheckRequest): Promise<TracePathCheckResult> {
  const platform = request.platform ?? process.platform;
  if (platform !== 'win32') return { status: 'failed', reason: MESSAGES['unsupported-platform'] };
  const graceMs = request.exitGraceMs ?? 5000;
  let session: HelperSession | undefined;
  let result: TracePathCheckResult = { status: 'ok' };
  try {
    const inbox = localPath(request.inbox);
    const run = localPath(request.runFolder);
    if (within(inbox, run) || within(run, inbox)) {
      throw new Refusal('unsafe-path', 'The run folder and the trace inbox must be separate folders.');
    }
    const { command, args } = traceCollectorCommand();
    const child = (request.spawn ?? spawnTraceCollector)(command, args);
    session = new HelperSession(child, request.timeoutMs ?? TRACE_PATH_CHECK_TIMEOUT_MS, graceMs);
    child.stdin.write(`${Buffer.from(TRACE_COLLECT_HELPER_SOURCE, 'utf8').toString('base64')}\n`);
    await session.expect('hello');
    session.send(openMessage(inbox, run, randomBytes(16).toString('hex')));
    opened(await session.expect('opened'));
    session.send({ op: 'abort' });
    await session.expect('aborted');
  } catch (error) {
    result = error instanceof Refusal ? { status: 'refused', code: error.code, reason: error.reason ?? error.message }
      : { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
  const ended = session ? await session.close(graceMs) : 'exited';
  if (ended === 'unconfirmed') {
    return { status: 'failed', cleanup: 'unconfirmed', reason: 'The trace collection helper did not exit after checking the folders.' };
  }
  if (ended === 'not-started') {
    return { status: 'failed', cleanup: 'not-started', reason: 'The trace collection helper (Windows PowerShell) could not be started.' };
  }
  return result;
}

interface Transaction {
  inbox: string;
  run: string;
  generation: string;
  startedUtc: string;
  now: () => Date;
  onReady?: TraceCollectionRequest['onReady'];
  beforePublish?: TraceCollectionRequest['beforePublish'];
  /** Given the earlier attempts' leftovers once a valid `opened` listed the run folder; untouched before that. */
  inventory: { leftovers?: string[] };
}

/** A re-enumerated inbox must plan to exactly the same plain members; anything else (a late part) is `changed`. */
function requireSamePlan(plan: readonly TraceInboxMember[], entries: readonly Listed[]): void {
  let again: TraceInboxMember[];
  try {
    again = planTraceInbox(entries.map((entry) => entry.name));
  } catch {
    throw new Refusal('changed');
  }
  if (again.length !== plan.length || again.some((member, index) => member.name !== plan[index].name)) throw new Refusal('changed');
  try {
    requirePlainMembers(again, entries);
  } catch {
    throw new Refusal('changed');
  }
}

/** The helper's first operation, which opens both folder chains and lists both folders; it creates nothing. */
function openMessage(inbox: string, run: string, generation: string): Json {
  return {
    op: 'open', inbox, run, destination: TRACE_COLLECTION_DESTINATION, receipt: TRACE_COLLECTION_RECEIPT,
    staging: stagingName(generation), receiptTemp: receiptTempName(generation), candidates: [...TRACE_INBOX_CANDIDATE_SUFFIXES],
  };
}

async function transact(session: HelperSession, tx: Transaction): Promise<TraceCollectionResult> {
  await session.expect('hello');
  session.send(openMessage(tx.inbox, tx.run, tx.generation));
  let state: Opened;
  try {
    state = opened(await session.expect('opened'));
  } catch (error) {
    // Before `opened` the helper refuses as busy only when another attempt already holds this run folder's admission.
    if (error instanceof Refusal && error.code === 'busy') throw new Refusal('busy', RUN_BUSY);
    throw error;
  }
  // Earlier attempts' staging and temporary receipts: nothing proves they are still the collector's, so they are only
  // reported (never opened, emptied or deleted) and this attempt creates its own under a fresh generation.
  const leftovers = state.run.map((entry) => entry.name).filter((name) => OWNED.some((pattern) => pattern.test(name))).sort();
  tx.inventory.leftovers = leftovers;
  let plan: TraceInboxMember[];
  try {
    plan = planned(state.inbox.map((entry) => entry.name));
    requirePlainMembers(plan, state.inbox);
    if (state.destination?.reparse) throw new Refusal('unsafe-path', `The run's ${TRACE_COLLECTION_DESTINATION} is a junction or link; it was left untouched.`);
    if (state.destination && !state.destination.directory) throw new Refusal('conflict');
    if (!state.destination && state.receipt !== null) {
      throw new Refusal('conflict', `The run has a collection receipt but no ${TRACE_COLLECTION_DESTINATION} folder; both were left untouched.`);
    }
    // A random generation is fresh; an injected one whose names a leftover already uses is refused, never reused.
    const own = [stagingName(tx.generation), receiptTempName(tx.generation)].map((name) => name.toLowerCase());
    if (state.run.some((entry) => own.includes(entry.name.toLowerCase()))) {
      throw new Refusal('conflict', 'The run folder already holds this attempt\'s staging or temporary receipt name; it was left untouched.');
    }
    // Only a matching-receipt check creates nothing; any other attempt could leave one more copy if it is interrupted.
    if (leftovers.length >= TRACE_COLLECTION_LEFTOVER_LIMIT && !(state.destination && state.receipt !== null)) {
      throw new Refusal('conflict', `The run folder holds ${leftovers.length} staging folders or temporary receipts left by interrupted collections; they were left untouched. Check and remove them, then retry.`);
    }
  } catch (error) {
    await session.abort();
    throw error;
  }
  const mode = state.destination ? 'compare' : 'stage';
  session.send({ op: 'plan', mode, members: plan.map((member) => member.name) });
  const receipt = (members: readonly TraceInboxDigest[], recovered: boolean, publishedUtc = tx.now().toISOString()): TraceCollectionReceipt => ({
    schema: TRACE_COLLECTION_SCHEMA, status: 'collected', generation: tx.generation, startedUtc: tx.startedUtc,
    publishedUtc, recovered, members: copied(members),
  });

  if (state.destination) {
    const hashed = await session.expect('hashed');
    let manifest: TraceInboxDigest[];
    try {
      manifest = manifestOf(plan, hashed.members);
      // The inbox and destination as they stood after hashing: a late part or a changed destination is never accepted.
      requireSamePlan(plan, listing(hashed.inbox));
      const current = destinationOf(hashed.destination);
      if (!current || current.reparse || !current.directory || !sameDestination(current, manifest)) throw new Refusal('conflict');
      if (!sameDestination(state.destination, manifest)) throw new Refusal('conflict');
    } catch (error) {
      await session.abort();
      throw error;
    }
    if (state.receipt !== null) {
      const previous = parseTraceCollectionReceipt(state.receipt);
      try {
        if (!previous || !sameTraceInboxManifest(previous.members, manifest)
          || previous.members.some((member, index) => member.kind !== manifest[index].kind)) {
          throw new Refusal('conflict', `The run's collection receipt does not match its ${TRACE_COLLECTION_DESTINATION}; both were left untouched.`);
        }
      } catch (error) {
        await session.abort();
        throw error;
      }
      // The helper re-checks the destination, the sources and the inbox before it confirms; only then is this a no-op.
      session.send({ op: 'confirm' });
      await session.expect('confirmed');
      return { status: 'already-collected', receipt: previous };
    }
    // Published before an interruption, receipt missing: the folder verified identical, so only the receipt is written.
    const recovered = receipt(manifest, true);
    let recoveredText: string;
    try {
      recoveredText = receiptText(recovered);
    } catch (error) {
      await session.abort();
      throw error;
    }
    session.send({ op: 'receipt', receipt: recoveredText });
    await session.expect('done');
    return { status: 'already-collected', receipt: recovered };
  }

  const ready = await session.expect('ready');
  let staged: readonly TraceInboxDigest[];
  try {
    staged = frozen(manifestOf(plan, ready.members));
    // Size check only: the receipt is rebuilt with its publication time below, and toISOString() has a fixed length.
    receiptText(receipt(staged, false, tx.startedUtc));
    // The callback gets its own copy, so nothing it changes (now or later) reaches what is sealed or returned.
    await session.during(() => tx.onReady?.(copied(staged)));
  } catch (error) {
    await session.abort();
    throw error;
  }
  session.send({ op: 'commit' });
  const recheck = await session.expect('recheck');
  let collected: TraceCollectionReceipt;
  let collectedText: string;
  try {
    requireSamePlan(plan, listing(recheck.inbox));
    await session.during(() => tx.beforePublish?.());
    // Read after the final recheck, when publication is requested, never when the copy was staged.
    collected = receipt(staged, false);
    collectedText = receiptText(collected);
  } catch (error) {
    await session.abort();
    throw error;
  }
  session.send({ op: 'publish', receipt: collectedText });
  // The helper has published and re-hashed the copy, and holds every member read-shared only until the receipt is
  // committed: the receipt is sealed only if those held bytes are exactly the private staged manifest. Any other
  // reply here (malformed, empty, reordered or different) is a protocol failure, never an inbox outcome.
  const verified = await session.expect('verified');
  try {
    if (!sameDigests(digests(verified.members), staged)) {
      throw new ProtocolError('The trace collection helper published a copy that does not match the staged traces.');
    }
  } catch (error) {
    // Withdrawing the published folder can find files this collector did not stage, or fail to establish its ownership:
    // the folder is then left in place, and that conflict takes precedence over the protocol io-error, because the
    // caller must know that an unsealed NITraces remains.
    const reply = await session.abort();
    if (reply?.event === 'error' && reply.code === 'conflict') throw new Refusal('conflict', helperMessage('conflict', reply.message));
    throw error;
  }
  session.send({ op: 'seal' });
  await session.expect('published');
  return { status: 'collected', receipt: { ...collected, members: copied(staged) } };
}
