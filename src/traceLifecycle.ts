/**
 * LBA-REQ-141 (ADR-0104): the Windows trace inbox lifecycle around one capture. LBA arms the capture account's fixed
 * `%USERPROFILE%\NITraces` inbox for the run at Start, records `pending` at Stop, and collects only when the operator
 * selects Traces saved (or Retry collection), through the ADR-0103 collector it is given. A refusal leaves the run
 * pending with the collector's remedy; an explicit abandon needs a reason. The reservation lives in the extension's
 * global storage, outside the inbox and every run, so every window of this VS Code sees it and a reload resumes it; the
 * run's own state is `trace-attachment.json` beside, never inside, its `NITraces`. Nothing here deletes, truncates or
 * moves a trace, and nothing here reads a profile on Linux. No vscode import: the extension supplies the UI.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, linkSync, lstatSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type {
  TraceCollectionReceipt, TraceCollectionRequest, TraceCollectionResult, TraceCollectorSpawn, TracePathCheckResult,
} from './traceCollect';
import { assertTraceInboxEmpty, TraceInboxError } from './traceInbox';

/** The inbox folder in the capture account's profile; fixed (operator decision on #224), never a setting. */
export const TRACE_INBOX_FOLDER = 'NITraces';
export const TRACE_ATTACHMENT_FILE = 'trace-attachment.json';
export const TRACE_ATTACHMENT_SCHEMA = 'lba-trace-attachment@1';
export const TRACE_RESERVATION_SCHEMA = 'lba-trace-inbox-reservation@4';
export const TRACE_OUTCOME_SCHEMA = 'lba-trace-outcome@1';
const RESERVATION_FILE = 'reservation.json';
const LOCK_FILE = 'reservation.lock';
/** Abandonments whose run folder could not take the record, kept in the state folder until resume writes them there. */
const OUTCOMES_FOLDER = 'outcomes';
/** The most stored outcomes one resume reads; the rest wait for a later resume. */
const OUTCOME_RECONCILE_LIMIT = 64;
/**
 * The owner's recorded creation time and the one Windows reports for its PID now come from the same query, so they
 * agree exactly for the same process; this only absorbs rounding. Any larger difference is another process.
 */
export const TRACE_OWNER_START_TOLERANCE_MS = 1000;
/** The Windows creation-time query; past it the owner counts as unverified (fail closed). */
const OWNER_QUERY_TIMEOUT_MS = 5000;
/** A live or unverified verdict is reused this long, so one operator action queries a foreign owner at most once. */
const OWNER_VERDICT_TTL_MS = 3000;

/** Shown at Start, after the reservation: the operator starts the NI writers only now. */
export const TRACE_INBOX_ARMED_MESSAGE = 'The trace inbox is armed for this capture.';
export const TRACE_INBOX_ARMED_DETAIL = 'LBA reserved %USERPROFILE%\\NITraces for this run and found no earlier traces in it. '
  + 'Start NI I/O Trace logging and DETT now, saving into that folder, then select Start capture.';
export const TRACE_INBOX_STALE_MESSAGE = 'Archive the previous traces, then recheck.';
export const TRACE_INBOX_STALE_DETAIL = '%USERPROFILE%\\NITraces still holds an earlier trace set (a .txt, .xml, .det, .nitrace or .csv file). '
  + 'Move it to an archive folder yourself; LBA never deletes, truncates or moves traces. Start the NI writers only after LBA has armed the inbox.';

/**
 * The post-Stop guide: the operator's stop order exactly (#215, #224). LBA Stop is already done; NI I/O Trace logging
 * stops next, then DETT stops and finishes its File » Export, and only then does the operator select Traces saved.
 */
export const TRACE_COLLECTION_STEPS = [
  'LBA Stop (already done)',
  'stop NI I/O Trace logging',
  'stop DETT and finish its File » Export',
  'select Traces saved',
] as const;
export const TRACE_COLLECTION_GUIDE = `Traces pending. Stop order: ${TRACE_COLLECTION_STEPS[0]}, then ${TRACE_COLLECTION_STEPS[1]}, `
  + `then ${TRACE_COLLECTION_STEPS[2]}, then ${TRACE_COLLECTION_STEPS[3]}. LBA then copies them from %USERPROFILE%\\NITraces into the run; `
  + 'do not move or copy them yourself.';
export const TRACES_SAVED = 'Traces saved';
export const RETRY_COLLECTION = 'Retry collection';
export const ABANDON_TRACES = 'Abandon traces';

export type TraceReservationState = 'armed' | 'pending';
export type TraceAttachmentState = 'pending' | 'copied' | 'abandoned';

/** The durable claim on the inbox, in global storage. Released (deleted) once the run is copied or abandoned. */
export interface TraceReservation {
  schema: typeof TRACE_RESERVATION_SCHEMA;
  runId: string;
  runFolder: string;
  inbox: string;
  /**
   * The extension host that owns the run: its PID, its Windows process creation time (null when it could not be read)
   * and that host's random token. The token tells the owner window its own reservation. Another window takes the run
   * over only once no process has the PID, or the process that has it was created at another time (Windows reused it).
   */
  ownerPid: number;
  ownerStartedUtc: string | null;
  ownerToken: string;
  state: TraceReservationState;
  armedUtc: string;
  updatedUtc: string;
  attempts: number;
  remedy?: string;
  /**
   * The collection helper, recorded as soon as it is created and kept until its exit is confirmed (ADR-0103: every
   * result except `cleanup: 'unconfirmed'`): its PID and Windows creation time (null when it could not be read). It is
   * judged by the owner rule, so a reused PID is gone and a helper whose creation time is unknown is protected.
   */
  helperPid?: number;
  helperStartedUtc?: string | null;
}

/** The run's own attachment state, beside its NITraces; no path, payload or digest. */
export interface TraceAttachmentRecord {
  schema: typeof TRACE_ATTACHMENT_SCHEMA;
  runId: string;
  state: TraceAttachmentState;
  updatedUtc: string;
  attempts: number;
  remedy?: string;
  reason?: string;
  files?: { dett: number; iotrace: number };
}

export type TraceArmResult =
  | { status: 'armed'; reservation: TraceReservation }
  | { status: 'stale' | 'reserved' | 'error'; message: string; detail?: string; reservation?: TraceReservation };

export type TraceCollectOutcome =
  | { status: 'copied'; record: TraceAttachmentRecord; receipt: TraceCollectionReceipt; leftovers?: string[] }
  /**
   * Still pending: the collector refused (retryable), a retry is not safe yet, or the run's outcome cannot be read.
   * Nothing was published, except when the outcome became unreadable after the collector published; the remedy says so.
   */
  | { status: 'pending'; remedy: string; result?: TraceCollectionResult }
  /** This run no longer holds the reservation, so nothing is collected for it. */
  | { status: 'lost'; message: string }
  /** A collection of this run is already running in this window; nothing new was started. */
  | { status: 'in-progress' }
  /**
   * The run's record was already `copied` or `abandoned` by a transition that ended before it released the inbox; the
   * inbox is released now, nothing is collected, and a copied run gets the one check that transition never queued.
   */
  | { status: 'settled'; record: TraceAttachmentRecord };

export interface TraceLifecycleDeps {
  /** A folder in the extension's global storage, outside the inbox and every run. */
  stateDir: string;
  /** The ADR-0103 collector (`collectTraces`); called exactly once per Traces saved or Retry collection. */
  collect: (request: TraceCollectionRequest) => Promise<TraceCollectionResult>;
  /** The collector's real spawn, wrapped to learn the helper's PID. */
  spawn?: TraceCollectorSpawn;
  /** Queues the one normal trace check of the published run copy. */
  queueCheck: (runFolder: string, runId: string) => void;
  pid?: number;
  /**
   * This extension host's Windows process creation time (ms since the epoch), or undefined when it cannot be read.
   * Called at most once per store, by arm or collect only (default: one CIM query per process on Windows, none elsewhere).
   */
  hostCreated?: () => number | undefined;
  /** This extension host's token (default: one random token per process). */
  token?: string;
  /** Whether a foreign owner or a recorded collection helper is still running (default `traceOwnerState`). */
  ownerState?: (pid: number, startedUtc: string | null) => TraceOwnerState;
  /**
   * A collection helper's Windows creation time, read once right after it is created (default: the CIM query on
   * Windows, unknown elsewhere).
   */
  helperCreated?: (pid: number) => number | 'exited' | undefined;
  /** Whether a PID runs: the transition lock's holder (or a recovery claim's), named by its PID and host token. */
  alive?: (pid: number) => boolean;
  now?: () => Date;
  listInbox?: (inbox: string) => string[];
}

/**
 * A reservation owner: `live` (its process runs), `gone` (no process has the PID, or the process that has it was
 * created at another time, so Windows reused the PID) or `unknown` (a creation time, recorded or current, could not be
 * read). Only `gone` permits a takeover; `unknown` is treated as live.
 */
export type TraceOwnerState = 'live' | 'gone' | 'unknown';

export interface TraceOwnerProbe {
  exists: (pid: number) => boolean;
  /** The process's creation time (ms since the epoch), `exited` when no process has the PID, or undefined when unreadable. */
  created: (pid: number) => number | 'exited' | undefined;
}

/** The Windows capture account's inbox; undefined elsewhere, so Linux never resolves a Windows profile. */
export function traceInboxPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform !== 'win32') return undefined;
  const profile = env.USERPROFILE;
  if (!profile || !/^[A-Za-z]:[\\/]/.test(profile)) return undefined;
  return path.win32.join(profile, TRACE_INBOX_FOLDER);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One random token per extension host process: how a window knows its own reservation, whatever its start. */
const hostToken = randomUUID();

/** This process's Windows creation time, queried once per process and only on demand; undefined when unreadable. */
let hostCreation: { value: number | undefined } | undefined;
function processCreated(): number | undefined {
  if (!hostCreation) {
    const created = process.platform === 'win32' ? windowsProcessCreated(process.pid) : undefined;
    hostCreation = { value: typeof created === 'number' ? created : undefined };
  }
  return hostCreation.value;
}

/**
 * One bounded Windows PowerShell 5.1 (from System32, no profile) reads the process's creation time through CIM. The
 * PID is an integer, so the command holds no untrusted text. Any failure or timeout leaves the time unknown.
 */
export function windowsProcessCreated(pid: number, env: NodeJS.ProcessEnv = process.env): number | 'exited' | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const root = env.SystemRoot || env.SYSTEMROOT;
  const command = root ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const script = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';"
    + `$p=Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}';`
    + "if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { 'exited' }";
  const result = spawnSync(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', timeout: OWNER_QUERY_TIMEOUT_MS, windowsHide: true,
  });
  if (result.error || result.status !== 0) return undefined;
  const text = result.stdout.trim();
  if (text === 'exited') return 'exited';
  return /^\d{1,15}$/.test(text) ? Number(text) : undefined;
}

const hostProbe: TraceOwnerProbe = {
  exists: processAlive,
  created: (pid) => (process.platform === 'win32' ? windowsProcessCreated(pid) : undefined),
};

/**
 * Whether the owner identity {pid, Windows creation time} still runs. Both times come from the same Windows query, so a
 * wall-clock change moves neither. A PID that no process has is gone. A PID whose process was created at another time,
 * earlier or later, is gone: after a backward clock change a reused PID can carry an earlier time. An owner whose
 * creation time was never recorded (or is not a canonical instant), or whose PID's time cannot be read now, is unknown
 * and is not queried needlessly.
 */
export function traceOwnerState(pid: number, startedUtc: string | null, probe: TraceOwnerProbe = hostProbe): TraceOwnerState {
  if (!probe.exists(pid)) return 'gone';
  const started = canonicalUtc(startedUtc);
  if (!Number.isFinite(started)) return 'unknown';
  const created = probe.created(pid);
  if (created === 'exited') return 'gone';
  if (created === undefined) return 'unknown';
  return Math.abs(created - started) <= TRACE_OWNER_START_TOLERANCE_MS ? 'live' : 'gone';
}

/** Single-line, non-empty, at most 200 characters; returns the problem, or undefined when the reason is usable. */
export function validateAbandonReason(text: string): string | undefined {
  const reason = text.trim();
  if (!reason) return 'Give a reason: an abandoned trace attachment is incomplete evidence.';
  if (/[\x00-\x1f\x7f]/.test(reason)) return 'Keep the reason on one line.';
  if (reason.length > 200) return 'Keep the reason to 200 characters.';
  return undefined;
}

/**
 * Why the collector (which needs absolute local-drive folders that do not nest) could not collect a run folder from
 * this inbox, checked before arming so the capture never starts armed for a collection that cannot run. No folder on
 * either path may be a junction or symbolic link, as far as Node can tell cheaply (`plainFolderProblem`); the collection
 * helper then checks the rest (`traceStartProblem`).
 */
export function traceInboxPathsProblem(runFolder: string, inbox: string, probe: TraceFolderProbe = hostFolderProbe): string | undefined {
  const local = /^[A-Za-z]:[\\/]/;
  const run = trimTrailingBackslashes(path.win32.normalize(runFolder));
  const box = trimTrailingBackslashes(path.win32.normalize(inbox));
  const x = run.toLowerCase();
  const y = box.toLowerCase();
  if (!local.test(runFolder) || !local.test(inbox) || x === y || x.startsWith(`${y}\\`) || y.startsWith(`${x}\\`)) {
    return 'Trace collection needs the capture folder on a local drive, outside %USERPROFILE%\\NITraces. Set '
      + 'labviewBenchmarkActor.captureStorageRoot to such a folder, or rename the NITraces folder to capture without collecting traces.';
  }
  return plainFolderProblem(run, probe) ?? plainFolderProblem(box, probe);
}

/** The file system call Start's folder check makes; tests inject their own. */
export interface TraceFolderProbe {
  lstat(folder: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
}

const hostFolderProbe: TraceFolderProbe = { lstat: lstatSync };

const TRACE_FOLDER_REMEDY = 'Set labviewBenchmarkActor.captureStorageRoot to a plain local folder on an NTFS or ReFS volume (not exFAT or '
  + 'FAT, the format of many new USB drives) and keep %USERPROFILE%\\NITraces a plain local folder, with no junction, symbolic link, '
  + 'SUBST drive or mapped network drive on either path, or rename the NITraces folder to capture without collecting traces.';

/**
 * A junction or symbolic link on a folder's path, which the collector would refuse, named early: no folder on it may be
 * one (on Windows, lstat reports both as links). Each folder is checked on its own, never by comparing the whole path
 * with its realpath, which differs for a valid folder reached through an 8.3 short name. A folder that cannot be checked
 * is refused. The collection helper decides everything else (`traceStartProblem`).
 */
function plainFolderProblem(folder: string, probe: TraceFolderProbe): string | undefined {
  const [drive, ...names] = folder.split('\\');
  let current = `${drive}\\`;
  try {
    for (const name of names) {
      current = path.win32.join(current, name);
      const stat = probe.lstat(current);
      if (stat.isSymbolicLink()) return `Trace collection cannot use ${current}: it is a junction or symbolic link. ${TRACE_FOLDER_REMEDY}`;
      if (!stat.isDirectory()) return `Trace collection cannot use ${current}: it is not a folder. ${TRACE_FOLDER_REMEDY}`;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error));
    return `Trace collection could not check ${current} (${code}). ${TRACE_FOLDER_REMEDY}`;
  }
  return undefined;
}

/**
 * LBA-REQ-141 (ADR-0104): why Start must not arm the inbox for this run folder, or undefined. After the path checks
 * above, the collection helper itself opens both folders as a collection would (`checkTracePaths`), so Start refuses
 * exactly what every Retry would: a SUBST, network or other non-local drive, a volume that is not NTFS or ReFS (exFAT
 * or FAT, for example), or a reparse point on any component. A helper that cannot give an answer also refuses Start.
 */
export async function traceStartProblem(
  runFolder: string, inbox: string, check: (request: { inbox: string; runFolder: string }) => Promise<TracePathCheckResult>, probe?: TraceFolderProbe,
): Promise<string | undefined> {
  const problem = traceInboxPathsProblem(runFolder, inbox, probe);
  if (problem) return problem;
  const checked = await check({ inbox, runFolder });
  if (checked.status === 'ok') return undefined;
  if (checked.status === 'refused') {
    return `Trace collection cannot use this capture folder or %USERPROFILE%\\NITraces. ${checked.reason} ${TRACE_FOLDER_REMEDY}`;
  }
  return `Trace collection could not check this capture folder and %USERPROFILE%\\NITraces, so the capture did not start. ${checked.reason} `
    + 'Start the capture again, or rename the NITraces folder to capture without collecting traces.';
}

// A linear scan instead of /\\+$/, which backtracks polynomially on long runs of backslashes.
function trimTrailingBackslashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x5c) end--;
  return value.slice(0, end);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(file: string): Record<string, unknown> | undefined {
  try {
    return parseObject(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * A timestamp in the writer's only form, `Date#toISOString()`, as ms since the epoch; NaN for anything else. `Date.parse`
 * alone also accepts "1", offsets, missing milliseconds and impossible dates (30 February becomes 2 March), so the
 * string must round-trip exactly.
 */
function canonicalUtc(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : Number.NaN;
}

/**
 * A reservation in the @4 form the writer produces, or undefined (unreadable: kept as it is and never taken over). The
 * owner's creation time is null or a canonical instant; a recorded helper has a positive integer PID and a creation
 * time that is null or a canonical instant, and no helper means neither field. armedUtc and updatedUtc decide nothing,
 * so only their type is checked.
 */
function parseReservation(value: Record<string, unknown> | undefined): TraceReservation | undefined {
  if (!value || value.schema !== TRACE_RESERVATION_SCHEMA || typeof value.runId !== 'string' || typeof value.runFolder !== 'string'
    || typeof value.inbox !== 'string' || !Number.isInteger(value.ownerPid) || typeof value.ownerToken !== 'string' || !value.ownerToken
    || (value.ownerStartedUtc !== null && !Number.isFinite(canonicalUtc(value.ownerStartedUtc)))
    || (value.state !== 'armed' && value.state !== 'pending')
    || typeof value.armedUtc !== 'string' || typeof value.updatedUtc !== 'string' || !Number.isInteger(value.attempts)) return undefined;
  if (value.helperPid === undefined ? value.helperStartedUtc !== undefined
    : !Number.isSafeInteger(value.helperPid) || (value.helperPid as number) <= 0
      || (value.helperStartedUtc !== null && !Number.isFinite(canonicalUtc(value.helperStartedUtc)))) return undefined;
  return value as unknown as TraceReservation;
}

/**
 * The run's attachment record, or undefined for a run that never used the inbox (legacy manual saves and no-trace
 * captures, ADR-0100). A record that exists but cannot be read counts as pending, so it never opens a gate.
 */
export function readTraceAttachment(runFolder: string): TraceAttachmentRecord | undefined {
  const file = path.join(runFolder, TRACE_ATTACHMENT_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { schema: TRACE_ATTACHMENT_SCHEMA, runId: '', state: 'pending', updatedUtc: '', attempts: 0, remedy: 'The trace attachment record could not be read.' };
  }
  return parseAttachment(text)
    ?? { schema: TRACE_ATTACHMENT_SCHEMA, runId: '', state: 'pending', updatedUtc: '', attempts: 0, remedy: 'The trace attachment record is not valid.' };
}

function parseAttachment(text: string): TraceAttachmentRecord | undefined {
  try {
    const value = JSON.parse(text) as Partial<TraceAttachmentRecord>;
    if (value.schema === TRACE_ATTACHMENT_SCHEMA && typeof value.runId === 'string'
      && (value.state === 'pending' || value.state === 'copied' || value.state === 'abandoned')) return value as TraceAttachmentRecord;
  } catch {
    /* not a record */
  }
  return undefined;
}

/**
 * A run's outcome as read at a mutation (abandon, collection, settle, reconcile). `none` only when no outcome exists:
 * the run folder's record is verifiably absent (ENOENT) or is this run's `pending` record, and no abandonment is stored
 * for the run. `terminal`: this run's `copied` or `abandoned` record, or its stored abandonment. `unreadable`: a record
 * or stored outcome that exists but cannot be read, is not valid, or names another run. Unreadable is never absent: a
 * mutation that finds it changes nothing and says which file to fix.
 */
type TraceDecision =
  | { kind: 'none'; record?: TraceAttachmentRecord }
  | { kind: 'terminal'; record: TraceAttachmentRecord }
  | { kind: 'unreadable'; file: string; problem: string };

/** A terminal outcome whose reservation is kept: its recorded collection helper may still hold the inbox or run folder. */
type HeldDecision = { kind: 'held'; record: TraceAttachmentRecord; helper: 'live' | 'unknown'; reservation: TraceReservation };

/** A decision file's text; `none` when the read fails with one of the codes of verified absence, else `unreadable` with its errno. */
function readDecisionFile(file: string, absentCodes: readonly string[]): string | TraceDecision {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return absentCodes.includes(code as string) ? { kind: 'none' } : { kind: 'unreadable', file, problem: String(code ?? error) };
  }
}

/** The run folder's part of a run's decision: only ENOENT is absence; a record of another run is unreadable, never absent. */
function folderDecision(runFolder: string, runId: string): TraceDecision {
  const file = path.join(runFolder, TRACE_ATTACHMENT_FILE);
  const text = readDecisionFile(file, ['ENOENT']);
  if (typeof text !== 'string') return text;
  const record = parseAttachment(text);
  if (!record) return { kind: 'unreadable', file, problem: 'invalid contents' };
  if (record.runId !== runId) return { kind: 'unreadable', file, problem: `it names run ${JSON.stringify(record.runId)}` };
  return record.state === 'pending' ? { kind: 'none', record } : { kind: 'terminal', record };
}

/** Why a mutation refused a run whose outcome cannot be read: the file, its errno or problem, and the retry. */
function unreadableMessage(runId: string, decision: { file: string; problem: string }): string {
  return `LBA cannot read the trace outcome of run ${runId} in ${decision.file} (${decision.problem}), so it records no other outcome `
    + 'and keeps the run\'s trace inbox reservation. Try again once that file can be read.';
}

/**
 * What a run's attachment state permits. While pending: no trace check, no review launch and no manual-report seal.
 * Abandoned: incomplete evidence, never a successful Windows manual-test report; a review opens only after the operator
 * confirms. Copied: the bytes are attached (not a trace pass; Open in DIAdem still rechecks the launch set). No record:
 * the ADR-0100 behavior, traces optional.
 */
export function traceAttachmentPolicy(record: Pick<TraceAttachmentRecord, 'state'> | undefined): {
  check: boolean;
  launch: 'open' | 'confirm' | 'refuse';
  report: 'not-required' | 'blocked' | 'incomplete' | 'attached';
} {
  if (!record) return { check: true, launch: 'open', report: 'not-required' };
  if (record.state === 'copied') return { check: true, launch: 'open', report: 'attached' };
  if (record.state === 'abandoned') return { check: true, launch: 'confirm', report: 'incomplete' };
  return { check: false, launch: 'refuse', report: 'blocked' };
}

function atomicWrite(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  // Windows refuses a replace for a moment while a scanner or another process holds the target open; retry briefly.
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 40 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        rmSync(temp, { force: true });
        throw error;
      }
      sleep(25);
    }
  }
}

/**
 * Exclusive creation with complete content: the hard link fails if the file exists, across windows. On Windows, a file
 * that loses one of two links can refuse every later replace (EPERM, seen for minutes with no process holding it), so
 * the claim link is never removed from the reservation's file: the reservation is first replaced by a single-link copy,
 * and the claim name, then the old file's only link, is removed. If that fails, the claim is released.
 */
function createExclusive(file: string, value: unknown): boolean {
  const claim = `${file}.${process.pid}.new`;
  writeFileSync(claim, `${JSON.stringify(value, null, 2)}\n`);
  try {
    linkSync(claim, file);
  } catch (error) {
    rmSync(claim, { force: true });
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    atomicWrite(file, value);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  } finally {
    rmSync(claim, { force: true });
  }
  return true;
}

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

const LOCK_NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Link errors while a lock or claim name is taken, or still being deleted: the caller waits and tries again. */
const LOCK_NAME_TAKEN = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
/** The deepest chain of recovery claims one pass follows; a longer one is refused with `traceLockChainMessage`. */
const LOCK_RECOVERY_DEPTH = 64;

/**
 * The holder named by a transition lock or a recovery claim: `{pid, token, nonce}`, or a bare PID (earlier builds of
 * this release, no token). Undefined for any other content. Locks and claims are published complete (`take`), so only
 * an interrupted earlier test build, or a damaged file, can hold such content; its holder cannot be verified.
 */
function lockHolder(text: string): { pid: number; token?: string; nonce?: string } | undefined {
  if (/^\d{1,10}$/.test(text)) return Number(text) > 0 ? { pid: Number(text) } : undefined;
  try {
    const value = JSON.parse(text) as { pid?: unknown; token?: unknown; nonce?: unknown };
    if (Number.isSafeInteger(value.pid) && (value.pid as number) > 0 && typeof value.token === 'string') {
      const nonce = typeof value.nonce === 'string' && LOCK_NONCE.test(value.nonce) ? { nonce: value.nonce } : {};
      return { pid: value.pid as number, token: value.token, ...nonce };
    }
  } catch {
    /* no holder record */
  }
  return undefined;
}

/**
 * The recovery claim for one observed content of a lock or claim: a fixed-length name in the lock's folder, so a chain
 * of claims of any depth never grows a name.
 */
export function traceLockClaim(target: string, observed: string): string {
  const digest = createHash('sha256').update(`${path.basename(target)}\n${observed}`).digest('hex').slice(0, 24);
  return path.join(path.dirname(target), `${LOCK_FILE}.${digest}.claim`);
}

/** The temporary name a lock or claim was published from, while its holder holds it; undefined without a nonce. */
function holdTemp(file: string, content: string): string | undefined {
  const nonce = lockHolder(content)?.nonce;
  return nonce ? `${file}.${nonce}.tmp` : undefined;
}

function removeQuietly(file: string | undefined): void {
  if (file === undefined) return;
  try {
    rmSync(file, { force: true });
  } catch {
    /* a leftover temporary name is never read */
  }
}

/** The refusal while a lock or claim names no holder: LBA never removes it, the operator does. */
export function traceLockUnverifiableMessage(stateDir: string): string {
  return `The trace inbox lock in ${stateDir} names no VS Code window that LBA can verify (an interrupted earlier test build can leave one), `
    + 'so LBA leaves it in place. Close the other VS Code windows, delete the reservation.lock files in that folder (keep reservation.json), '
    + 'then try again.';
}

/** The refusal when the claims left by ended windows are nested deeper than one pass follows: the operator clears them. */
export function traceLockChainMessage(stateDir: string): string {
  return `The trace inbox lock in ${stateDir} is held through more than ${LOCK_RECOVERY_DEPTH} recovery claims left by VS Code windows `
    + 'that have ended, so LBA stops following them. Close the other VS Code windows, delete the reservation.lock files in that folder '
    + '(keep reservation.json), then try again.';
}

/** The refusal when the file system keeps refusing the lock's link while no lock exists: storage, not another window. */
export function traceLockStorageMessage(stateDir: string, code: string): string {
  return `LBA could not create the trace inbox lock in ${stateDir}: the file system refused it (${code}) while no other window held it. `
    + 'Check that this account can write to that folder and that its drive supports hard links (NTFS), then try again.';
}

/**
 * An abandonment kept in the store's state folder because its run folder could not take the record (the folder was
 * moved, another disk is mounted at its drive letter, or its drive is unplugged). It holds the run folder, so resume can
 * write it there once the folder is back.
 */
interface TraceStoredOutcome {
  schema: typeof TRACE_OUTCOME_SCHEMA;
  runId: string;
  runFolder: string;
  state: 'abandoned';
  reason: string;
  attempts: number;
  updatedUtc: string;
}

/** A stored outcome's file name: the run ID when it is a plain name (LBA's are UUIDs), else its digest. */
function outcomeName(runId: string): string {
  return /^[A-Za-z0-9_-]{1,100}$/.test(runId) ? `run-${runId}.json` : `run-${createHash('sha256').update(runId).digest('hex').slice(0, 32)}.json`;
}

function parseOutcome(value: Record<string, unknown> | undefined): TraceStoredOutcome | undefined {
  if (!value || value.schema !== TRACE_OUTCOME_SCHEMA || typeof value.runId !== 'string' || typeof value.runFolder !== 'string'
    || value.state !== 'abandoned' || typeof value.reason !== 'string' || !Number.isInteger(value.attempts)
    || typeof value.updatedUtc !== 'string') return undefined;
  return value as unknown as TraceStoredOutcome;
}

function outcomeRecord(outcome: TraceStoredOutcome): TraceAttachmentRecord {
  return {
    schema: TRACE_ATTACHMENT_SCHEMA, runId: outcome.runId, state: 'abandoned', updatedUtc: outcome.updatedUtc, attempts: outcome.attempts,
    reason: outcome.reason,
  };
}

/**
 * LBA-REQ-141 (ADR-0104): removes the run folder a start made but did not hand over, only while it is empty (never
 * recursively), so an empty leftover never becomes a run. Best effort: a folder already gone or not empty is kept
 * quietly; any other failure is logged and never fails the start.
 */
export function removeEmptyRunFolder(dir: string, log: { appendLine(line: string): void }): void {
  try {
    rmdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      log.appendLine(`[Traces] the empty run folder ${dir} of a start that did not begin could not be removed. ${(error as Error).message}`);
    }
  }
}

/** Whether nothing exists at `file` (ENOENT); any other answer, including an error, is not verified absence. */
function absent(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** One store per extension host. Every transition re-reads the reservation and never downgrades copied or abandoned. */
export class TraceAttachments {
  private readonly pid: number;
  private readonly token: string;
  private readonly hostCreated: () => number | undefined;
  private hostStart?: { utc: string | null };
  private readonly ownerState: (pid: number, startedUtc: string | null) => TraceOwnerState;
  private readonly helperCreated: (pid: number) => number | 'exited' | undefined;
  private readonly alive: (pid: number) => boolean;
  private readonly now: () => Date;
  private readonly listInbox: (inbox: string) => string[];
  private readonly collecting = new Set<string>();
  /**
   * Runs that reached Stop in this window, recorded before Stop's first fallible step and kept for the host's life: never
   * disarmed, and resume completes their pending transition. A reload needs no copy: the armed reservation outlives the
   * host, whose owner has then gone, and resume makes such a run pending.
   */
  private readonly stopped = new Set<string>();
  private readonly verdicts = new Map<string, { state: TraceOwnerState; at: number }>();
  /** The error code of the last link `take` found refused (EEXIST: the name is taken). */
  private refusal: string | undefined;

  constructor(private readonly deps: TraceLifecycleDeps) {
    this.pid = deps.pid ?? process.pid;
    this.token = deps.token ?? hostToken;
    this.hostCreated = deps.hostCreated ?? processCreated;
    this.ownerState = deps.ownerState ?? ((pid, startedUtc) => traceOwnerState(pid, startedUtc));
    this.helperCreated = deps.helperCreated ?? hostProbe.created;
    this.alive = deps.alive ?? processAlive;
    this.now = deps.now ?? (() => new Date());
    this.listInbox = deps.listInbox ?? ((inbox) => readdirSync(inbox));
  }

  /** Whether a reservation is this window's: this host's PID and token, whether or not its start could be read. */
  isMine(reservation: Pick<TraceReservation, 'ownerPid' | 'ownerToken'>): boolean {
    return reservation.ownerPid === this.pid && reservation.ownerToken === this.token;
  }

  /**
   * This host's start as recorded in a reservation: its Windows process creation time, or null when it cannot be read.
   * The query runs at most once, and only when `query` (arm and collect, both operator actions). Resume never runs it,
   * so activation never does: a takeover before the first query records null, and the first collect fills it in.
   */
  private startedUtc(query: boolean): string | null {
    if (!this.hostStart && query) {
      const created = this.hostCreated();
      this.hostStart = { utc: created !== undefined && Number.isFinite(created) ? new Date(created).toISOString() : null };
    }
    return this.hostStart?.utc ?? null;
  }

  /**
   * A reservation's owner. This PID with another token is a dead earlier host (this process holds the PID now), so it
   * needs no query; a foreign PID is queried at most once per action, and a `gone` verdict is final.
   */
  private ownerOf(reservation: TraceReservation): 'mine' | TraceOwnerState {
    if (this.isMine(reservation)) return 'mine';
    if (reservation.ownerPid === this.pid) return 'gone';
    const key = `${reservation.ownerPid}@${reservation.ownerStartedUtc ?? 'unknown'}@${reservation.ownerToken}`;
    const known = this.verdicts.get(key);
    if (known && (known.state === 'gone' || performance.now() - known.at < OWNER_VERDICT_TTL_MS)) return known.state;
    const state = this.ownerState(reservation.ownerPid, reservation.ownerStartedUtc);
    this.verdicts.set(key, { state, at: performance.now() });
    return state;
  }

  /**
   * The recorded collection helper, by the owner rule on its PID and creation time: `gone` when none is recorded, its PID
   * is free or names a process created at another time; `unknown` (treated as live) while its PID exists and its
   * creation time was or is unreadable. Only a `gone` verdict for a known creation time is kept, as final: a PID without
   * one names no single process (a later helper can reuse it), so it is checked again on every decision.
   */
  private helperOf(reservation: TraceReservation): TraceOwnerState {
    const pid = reservation.helperPid;
    if (pid === undefined) return 'gone';
    const startedUtc = reservation.helperStartedUtc ?? null;
    const key = startedUtc === null ? undefined : `helper:${pid}@${startedUtc}`;
    if (key !== undefined && this.verdicts.get(key)?.state === 'gone') return 'gone';
    const state = this.ownerState(pid, startedUtc);
    if (key !== undefined && state === 'gone') this.verdicts.set(key, { state, at: performance.now() });
    return state;
  }

  /** Why nothing is collected or released while the recorded helper may still hold the inbox or the run folder. */
  private helperRefusal(reservation: TraceReservation, state: 'live' | 'unknown', next: string): string {
    const helper = `The previous trace collection helper (Windows PowerShell, PID ${reservation.helperPid})`;
    return state === 'live'
      ? `${helper} has not exited yet. Wait for it to end, then ${next}.`
      : `${helper} could not be verified to have exited, so LBA neither collects nor releases the trace inbox. Wait for it to end, then ${next}.`;
  }

  /**
   * A reservation whose run's own record is already `copied` or `abandoned`, or whose abandonment is stored here: the
   * transition that wrote it ended before it released the reservation (the host ended, or deleting the file failed).
   * Under the lock, and only for this window's reservation or a gone owner's, it is released instead of offering the run
   * again, so no retry can overwrite that outcome. The interrupted collection never queued its check (that follows the
   * release), so the caller does. Returns the run's decision: an unreadable one releases nothing, so the run stays
   * pending until it can be read. A terminal one is released only when its recorded helper (`helper`, the caller's
   * verdict, queried before the lock) is gone; while it is live or unverified it is `held`: the reservation and its helper
   * identity are kept and no record is written, so no new run can Start into an inbox the helper may still be moving.
   */
  private settle(current: TraceReservation, helper: TraceOwnerState): TraceDecision | HeldDecision {
    const decision = this.decision(current.runId, current.runFolder);
    if (decision.kind !== 'terminal') return decision;
    if (helper !== 'gone') return { kind: 'held', record: decision.record, helper, reservation: current };
    rmSync(this.file, { force: true });
    return decision;
  }

  private settled(reservation: TraceReservation, record: TraceAttachmentRecord): void {
    if (record.state === 'copied') this.deps.queueCheck(reservation.runFolder, reservation.runId);
  }

  /** Why a new run cannot have the inbox while this reservation holds it; it says when the owner could not be verified. */
  reservedMessage(reservation: TraceReservation): string {
    const held = `The trace inbox is still reserved for run ${reservation.runId} (${reservation.state === 'pending' ? 'traces pending' : 'capturing'}).`;
    switch (this.ownerOf(reservation)) {
      case 'live':
        return `${held} It belongs to another open VS Code window: collect or abandon its traces there first.`;
      case 'unknown':
        return `${held} The VS Code window that reserved it could not be verified, so LBA neither takes it over nor releases it. `
          + 'Collect or abandon its traces in that window, or try again later.';
      case 'gone':
        return `${held} Its VS Code window has closed; try again to take its traces over in this window.`;
      default:
        return `${held} Collect or abandon its traces first.`;
    }
  }

  private get file(): string {
    return path.join(this.deps.stateDir, RESERVATION_FILE);
  }

  /** The current reservation, or undefined when the inbox is free. */
  reservation(): TraceReservation | undefined {
    return parseReservation(parseJson(this.file));
  }

  /**
   * The reservation as read now: 'free' only when its file verifiably does not exist; 'unreadable' when it exists but
   * cannot be read or is not a reservation, or cannot be checked. Lets a window tell a lost run from a read error.
   */
  holder(): TraceReservation | 'free' | 'unreadable' {
    const current = this.reservation();
    if (current) return current;
    return absent(this.file) ? 'free' : 'unreadable';
  }

  private exists(): boolean {
    try {
      statSync(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Serializes takeovers and transitions across windows; the holder only reads and writes a small file. The lock holds
   * its holder's PID, host token and a fresh nonce, so no two holds have the same content, and it is published complete
   * (`take`). A lock whose holder has ended is removed only by `recover`, and only while it still holds the content seen;
   * a hold is released only while the lock is still its own. A lock that names no holder, or a chain of claims deeper
   * than one pass follows, is never removed: the refusal tells the operator how to clear it. When the file system keeps
   * refusing the link while no lock exists, the refusal names that error instead of another window.
   */
  private locked<T>(action: () => T): T {
    mkdirSync(this.deps.stateDir, { recursive: true });
    const lock = path.join(this.deps.stateDir, LOCK_FILE);
    let mine: string | undefined;
    let blocked: 'wait' | 'unverifiable' = 'wait';
    // The lock's link refusals: whether any found the name taken, and the last other error (a pending delete, or storage).
    let taken = false;
    let refusal: string | undefined;
    for (let attempt = 0; ; attempt += 1) {
      mine = this.take(lock);
      if (mine !== undefined) break;
      if (this.refusal === 'EEXIST') taken = true;
      else refusal = this.refusal;
      if (attempt >= 40) {
        if (!taken && refusal !== undefined && absent(lock)) throw new Error(traceLockStorageMessage(this.deps.stateDir, refusal));
        throw new Error(blocked === 'unverifiable'
          ? traceLockUnverifiableMessage(this.deps.stateDir)
          : 'Another VS Code window is updating the trace inbox reservation. Try again.');
      }
      const seen = readText(lock);
      const outcome = seen === undefined ? 'wait' : this.recover(lock, seen);
      if (outcome === 'recovered') continue;
      if (outcome === 'too-deep') throw new Error(traceLockChainMessage(this.deps.stateDir));
      blocked = outcome;
      sleep(25);
    }
    try {
      return action();
    } finally {
      this.drop(lock, mine);
    }
  }

  /**
   * Publishes `file` exclusively with this host's identity and a fresh nonce; returns that content, or undefined while
   * the name is taken (or still being deleted). The content is written in full to a unique temporary name, which is
   * then linked to `file` (a link never replaces an existing name), so no reader ever sees a partial lock or claim. The
   * temporary name stays until the hold ends (`drop`, or `recover` once its holder has ended), so the file never loses a
   * link while its name is in use. An interrupted publish leaves at most that temporary name, which nothing reads. The
   * refused link's error code is kept in `refusal`, so a wait that times out can say what the file system answered.
   */
  private take(file: string): string | undefined {
    const nonce = randomUUID();
    const content = JSON.stringify({ pid: this.pid, token: this.token, nonce });
    const temp = `${file}.${nonce}.tmp`;
    try {
      writeFileSync(temp, content, { flag: 'wx' });
    } catch (error) {
      removeQuietly(temp);
      throw error;
    }
    try {
      linkSync(temp, file);
      return content;
    } catch (error) {
      removeQuietly(temp);
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (LOCK_NAME_TAKEN.has(code)) {
        this.refusal = code;
        return undefined;
      }
      throw error;
    }
  }

  /** Ends a hold this window published: removes the lock or claim while it still holds this window's content, then its temporary name. */
  private drop(file: string, mine: string): void {
    const now = readText(file);
    if (now === undefined || now === mine) rmSync(file, { force: true });
    removeQuietly(holdTemp(file, mine));
  }

  /**
   * Whether a lock or claim names a holder that has ended: no process has its PID, or the PID is this host's under
   * another token (an earlier host; this process holds the PID now). Content that names no holder is unverifiable.
   */
  private holderState(content: string): 'ended' | 'running' | 'unverifiable' {
    const holder = lockHolder(content);
    if (!holder) return 'unverifiable';
    const ended = holder.pid === this.pid ? holder.token !== this.token : !this.alive(holder.pid);
    return ended ? 'ended' : 'running';
  }

  /**
   * Removes the lock only while it still holds `observed`, which named a holder that has ended. Every observed content
   * has one claim (`traceLockClaim`), published like a lock, so of the windows that saw the same ended holder only one at
   * a time re-reads and removes it; a lock taken meanwhile holds another nonce and is left alone. A claim whose claimant
   * has ended is recovered the same way before its target is tried again, up to LOCK_RECOVERY_DEPTH claims deep; a
   * deeper chain is 'too-deep' and nothing is removed. A running claimant is waited for, and content that names no
   * holder is never removed. 'recovered': `observed` is gone, so the caller retries.
   */
  private recover(lock: string, observed: string): 'recovered' | 'wait' | 'unverifiable' | 'too-deep' {
    const chain = [{ target: lock, observed }];
    // Each step pushes or pops one level, so a chain within the bound ends well inside this; contention waits instead.
    for (let step = 0; step < 4 * LOCK_RECOVERY_DEPTH; step += 1) {
      const top = chain[chain.length - 1];
      const state = this.holderState(top.observed);
      if (state !== 'ended') return state === 'running' ? 'wait' : 'unverifiable';
      const claim = traceLockClaim(top.target, top.observed);
      const mine = this.take(claim);
      if (mine === undefined) {
        const claimant = readText(claim);
        if (claimant === undefined) return 'wait';
        if (chain.length > LOCK_RECOVERY_DEPTH) return 'too-deep';
        chain.push({ target: claim, observed: claimant });
        continue;
      }
      try {
        if (readText(top.target) === top.observed) {
          rmSync(top.target, { force: true });
          removeQuietly(holdTemp(top.target, top.observed));
        }
      } finally {
        this.drop(claim, mine);
      }
      chain.pop();
      if (chain.length === 0) return 'recovered';
    }
    return 'wait';
  }

  private writeRecord(runFolder: string, record: Omit<TraceAttachmentRecord, 'schema' | 'updatedUtc'>): TraceAttachmentRecord {
    const value: TraceAttachmentRecord = { schema: TRACE_ATTACHMENT_SCHEMA, ...record, updatedUtc: this.now().toISOString() };
    atomicWrite(path.join(runFolder, TRACE_ATTACHMENT_FILE), value);
    return value;
  }

  private get outcomes(): string {
    return path.join(this.deps.stateDir, OUTCOMES_FOLDER);
  }

  /**
   * The abandonment stored for a run whose folder could not take its record: `terminal` with it as the run's record;
   * `unreadable` when its file exists but cannot be read, is not valid or names another run (the run's gates then stay
   * closed); `none` only when the file or the outcomes folder verifiably does not exist (ENOENT, ENOTDIR).
   */
  private storedDecision(runId: string): TraceDecision {
    const file = path.join(this.outcomes, outcomeName(runId));
    const text = readDecisionFile(file, ['ENOENT', 'ENOTDIR']);
    if (typeof text !== 'string') return text;
    const outcome = parseOutcome(parseObject(text));
    if (!outcome) return { kind: 'unreadable', file, problem: 'invalid contents' };
    if (outcome.runId !== runId) return { kind: 'unreadable', file, problem: `it names run ${JSON.stringify(outcome.runId)}` };
    return { kind: 'terminal', record: outcomeRecord(outcome) };
  }

  /**
   * A run's decision under the lock: its folder's record first (a terminal or unreadable one decides), then its stored
   * abandonment. Every mutation reads it, so an outcome that cannot be read is never taken for no outcome.
   */
  private decision(runId: string, runFolder: string): TraceDecision {
    const folder = folderDecision(runFolder, runId);
    if (folder.kind !== 'none') return folder;
    const stored = this.storedDecision(runId);
    return stored.kind === 'none' ? folder : stored;
  }

  /** Stores an abandonment in the state folder, written complete (temporary name, then rename); throws when it cannot. */
  private writeOutcome(runFolder: string, value: { runId: string; attempts: number; reason: string }): TraceAttachmentRecord {
    const outcome: TraceStoredOutcome = {
      schema: TRACE_OUTCOME_SCHEMA, runId: value.runId, runFolder, state: 'abandoned', reason: value.reason, attempts: value.attempts,
      updatedUtc: this.now().toISOString(),
    };
    mkdirSync(this.outcomes, { recursive: true });
    atomicWrite(path.join(this.outcomes, outcomeName(value.runId)), outcome);
    return outcomeRecord(outcome);
  }

  /**
   * Writes each stored abandonment into its run folder once the folder takes it, while its record there is missing or
   * pending, and only then deletes the stored copy. A record already copied or abandoned for the run is its first outcome
   * and is kept; the stored copy is then deleted. Another run's record, or one that cannot be read, is never overwritten,
   * and its stored copy stays. At most OUTCOME_RECONCILE_LIMIT per call; nothing here is fatal: an outcome not written
   * yet stays and is tried again.
   */
  private reconcile(): void {
    let names: string[];
    try {
      names = readdirSync(this.outcomes).filter((name) => /^run-[A-Za-z0-9_-]+\.json$/.test(name)).sort().slice(0, OUTCOME_RECONCILE_LIMIT);
    } catch {
      return;
    }
    if (names.length === 0) return;
    try {
      this.locked(() => {
        for (const name of names) {
          try {
            const file = path.join(this.outcomes, name);
            const outcome = parseOutcome(parseJson(file));
            if (!outcome || outcomeName(outcome.runId) !== name) continue;
            const folder = folderDecision(outcome.runFolder, outcome.runId);
            // Another run's record, or one that cannot be read, is never overwritten; the stored outcome keeps the gates.
            if (folder.kind === 'unreadable') continue;
            if (folder.kind === 'none') atomicWrite(path.join(outcome.runFolder, TRACE_ATTACHMENT_FILE), outcomeRecord(outcome));
            rmSync(file, { force: true });
          } catch {
            /* the run folder is not back yet, or refused the record: the stored outcome stays */
          }
        }
      });
    } catch {
      /* the lock could not be taken: the next resume tries again */
    }
  }

  private release(runId: string): void {
    const current = this.reservation();
    if (current?.runId === runId) rmSync(this.file, { force: true });
  }

  /**
   * Arms the inbox for a run before the NI writers start: makes sure the run folder exists (Start has created it, so a
   * reservation never names a folder its capture had not made), claims the reservation exclusively, then refuses (and
   * releases) while any earlier trace set remains. Nothing in the inbox is deleted, truncated or moved.
   */
  arm(request: { runId: string; runFolder: string; inbox: string }): TraceArmResult {
    const { runId, runFolder, inbox } = request;
    const ownerStartedUtc = this.startedUtc(true);
    const at = this.now().toISOString();
    const reservation: TraceReservation = {
      schema: TRACE_RESERVATION_SCHEMA, runId, runFolder, inbox, ownerPid: this.pid, ownerStartedUtc, ownerToken: this.token, state: 'armed',
      armedUtc: at, updatedUtc: at, attempts: 0,
    };
    try {
      mkdirSync(runFolder, { recursive: true });
      mkdirSync(this.deps.stateDir, { recursive: true });
      if (!createExclusive(this.file, reservation)) {
        const holder = this.reservation();
        return {
          status: 'reserved',
          message: holder
            ? this.reservedMessage(holder)
            : 'The trace inbox reservation could not be read. Collect or abandon the earlier run\'s traces first.',
          ...(holder ? { reservation: holder } : {}),
        };
      }
    } catch (error) {
      return { status: 'error', message: `The trace inbox could not be reserved: ${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      assertTraceInboxEmpty(this.listInbox(inbox));
    } catch (error) {
      this.release(runId);
      if (error instanceof TraceInboxError && error.code === 'stale') {
        return { status: 'stale', message: TRACE_INBOX_STALE_MESSAGE, detail: TRACE_INBOX_STALE_DETAIL };
      }
      return { status: 'error', message: `The trace inbox could not be checked: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { status: 'armed', reservation };
  }

  /** Releases an armed reservation whose capture did not start. A pending one is released only by copy or abandon. */
  disarm(runId: string): void {
    this.locked(() => {
      const current = this.reservation();
      if (current?.runId === runId && current.state === 'armed' && this.isMine(current) && !this.stopped.has(runId)) rmSync(this.file, { force: true });
    });
  }

  /**
   * At Stop, before the stopped run is advertised. First, before anything that can fail, the run is recorded as stopped
   * in this window: from then on it is never disarmed here, and resume completes its pending transition, so a Stop that
   * cannot take the lock or write leaves the armed reservation (which keeps the run's gates closed through `attachment`)
   * and never a released run. Then the run's record becomes `pending`, then the reservation. The record comes first, so
   * no interruption leaves a pending reservation whose run looks trace-free. If the record cannot be written, the
   * reservation still becomes pending (resume writes the record again) and the error is rethrown. After a reload this
   * window's host has gone, so any window's resume makes the armed run pending (it has a folder at Stop).
   */
  markPending(runId: string): TraceReservation | undefined {
    this.stopped.add(runId);
    return this.locked(() => {
      const current = this.reservation();
      if (current?.runId !== runId || !this.isMine(current)) return undefined;
      let failure: { error: unknown } | undefined;
      try {
        this.writeRecord(current.runFolder, { runId, state: 'pending', attempts: current.attempts });
      } catch (error) {
        failure = { error };
      }
      const next: TraceReservation = { ...current, state: 'pending', updatedUtc: this.now().toISOString() };
      atomicWrite(this.file, next);
      if (failure) throw failure.error;
      return next;
    });
  }

  /**
   * A run's attachment state for its gates (trace check, review launch, report): its record when that is copied or
   * abandoned; else the abandonment stored here while its folder could not take it (an unreadable stored one counts as
   * pending); else its record; else `pending` while the inbox reservation names the run but its record is missing (Stop
   * was interrupted, or could not write it), so its required traces never become optional. A run the reservation does
   * not name, with no record and no stored outcome, never used the inbox.
   */
  attachment(runId: string, runFolder: string): TraceAttachmentRecord | undefined {
    const record = readTraceAttachment(runFolder);
    if (record && record.state !== 'pending') return record;
    const stored = this.storedDecision(runId);
    if (stored.kind === 'unreadable') {
      return {
        schema: TRACE_ATTACHMENT_SCHEMA, runId, state: 'pending', updatedUtc: '', attempts: 0,
        remedy: `The stored trace outcome of this run in ${this.outcomes} could not be read.`,
      };
    }
    if (stored.kind === 'terminal') return stored.record;
    if (record) return record;
    const held = this.reservation();
    if (held?.runId !== runId) return undefined;
    return {
      schema: TRACE_ATTACHMENT_SCHEMA, runId, state: 'pending', updatedUtc: held.updatedUtc, attempts: held.attempts,
      remedy: 'The run\'s trace attachment record is missing while it holds the trace inbox; reopen its pending traces to restore it.',
    };
  }

  /**
   * After a reload or in another window: the pending run this window owns, or takes over because its owner has gone
   * (its process ended, its PID now names a process created at another time, or it is this PID's earlier host). First,
   * abandonments stored while their run folders could not take them are written into the folders that are back. An
   * armed run whose owner has gone stopped without Stop, so it becomes pending; so does this window's armed run whose
   * Stop could not mark it pending. Its run folder existed when it was armed, so a folder that is not there now (moved,
   * another disk at its drive letter, an unplugged drive) never releases it. A pending run's missing record is written
   * again first, once its folder takes it, so its traces stay required. A run whose record is already copied or
   * abandoned, or whose abandonment is stored, is settled instead (released, and a copied run checked once), but only once
   * its recorded collection helper is gone: while that helper is live or unverified, the run is kept pending, its
   * reservation and helper identity kept and no record written. One whose record or stored outcome cannot be read is
   * neither settled nor released, and stays pending. A live or unverified owner's run, including this window's capture
   * in progress, is left alone.
   */
  resume(): TraceReservation | undefined {
    this.reconcile();
    if (!this.exists()) return undefined;
    const seen = this.reservation();
    if (!seen) return undefined;
    // The owner and helper queries run before the lock, so another window never waits on them. Under the lock the owner
    // verdict and a helper that may still run are reused; a gone helper is checked again (cached, or by its PID alone).
    const seenOwner = this.ownerOf(seen);
    const helper = seenOwner === 'mine' || seenOwner === 'gone' ? this.helperOf(seen) : 'gone';
    const outcome = this.locked((): { run?: TraceReservation; settled?: [TraceReservation, TraceAttachmentRecord] } => {
      const current = this.reservation();
      if (!current) return {};
      const owner = this.ownerOf(current);
      if (owner === 'live' || owner === 'unknown') return {};
      const decision = this.settle(current, helper === 'gone' ? this.helperOf(current) : helper);
      if (decision.kind === 'terminal') return { settled: [current, decision.record] };
      if (owner === 'mine' && current.state === 'armed' && !this.stopped.has(current.runId)) return {};
      if (decision.kind !== 'held' && readTraceAttachment(current.runFolder) === undefined) {
        try {
          this.writeRecord(current.runFolder, {
            runId: current.runId, state: 'pending', attempts: current.attempts, ...(current.remedy ? { remedy: current.remedy } : {}),
          });
        } catch {
          /* the folder is not there or refused it: written at a later resume; the reservation keeps the gates closed */
        }
      }
      if (owner === 'mine' && current.state === 'pending') return { run: current };
      const next: TraceReservation = {
        ...current, ...(owner === 'gone' ? { ownerPid: this.pid, ownerStartedUtc: this.startedUtc(false), ownerToken: this.token } : {}),
        state: 'pending', updatedUtc: this.now().toISOString(),
      };
      atomicWrite(this.file, next);
      return { run: next };
    });
    if (outcome.settled) this.settled(...outcome.settled);
    return outcome.run;
  }

  /** The reservation, when it is this window's pending run. */
  private owned(runId: string): TraceReservation | undefined {
    const current = this.reservation();
    return current?.runId === runId && this.isMine(current) && current.state === 'pending' ? current : undefined;
  }

  /**
   * Traces saved / Retry collection: calls the collector exactly once. Success records `copied`, releases the inbox and
   * queues exactly one normal check of the run copy; any refusal leaves the run pending with the collector's remedy. A
   * run already copied or abandoned is settled once its recorded helper is gone, and a recorded helper that may still run
   * refuses the retry (and keeps the reservation, whatever the run's outcome). A run whose
   * record or stored outcome cannot be read is not collected: it stays pending with a remedy naming that file. When the
   * collector returns, the run's outcome is read again under the lock before anything is written, whether it returned a
   * receipt (`copied`) or not (the retry record): one that appeared meanwhile is never overwritten (a terminal one is
   * settled, or held with the helper of an unconfirmed cleanup; an unreadable one keeps the run pending and writes no
   * record).
   */
  async collect(runId: string): Promise<TraceCollectOutcome> {
    if (this.collecting.has(runId)) return { status: 'in-progress' };
    const lost: TraceCollectOutcome = {
      status: 'lost',
      message: `Run ${runId} no longer holds the trace inbox reservation, so LBA does not collect into it (the inbox may hold another run's traces). Abandon its traces with a reason.`,
    };
    const held = this.owned(runId);
    if (!held) return lost;
    // Before the lock, so no other window waits on it; under the lock this verdict is reused (only this window's collect,
    // never running now, records a helper on this window's reservation).
    const earlier = this.helperOf(held);
    const found = this.locked((): TraceDecision | HeldDecision | undefined => {
      const current = this.owned(runId);
      return current ? this.settle(current, earlier) : undefined;
    });
    if (!found) return lost;
    if (found.kind === 'terminal') {
      this.settled(held, found.record);
      return { status: 'settled', record: found.record };
    }
    if (found.kind === 'unreadable') return { status: 'pending', remedy: unreadableMessage(runId, found) };
    if (held.ownerStartedUtc === null) {
      // A takeover records no start (resume never queries it); record it now, so a later crash's reused PID is told apart.
      const ownerStartedUtc = this.startedUtc(true);
      if (ownerStartedUtc !== null) {
        this.locked(() => {
          const current = this.owned(runId);
          if (current?.ownerStartedUtc === null) atomicWrite(this.file, { ...current, ownerStartedUtc, updatedUtc: this.now().toISOString() });
        });
      }
    }
    if (earlier !== 'gone') return { status: 'pending', remedy: this.helperRefusal(held, earlier, 'retry collection') };
    this.collecting.add(runId);
    let helper: { pid: number; startedUtc: string | null } | undefined;
    let unrecorded: string | undefined;
    let result: TraceCollectionResult;
    try {
      const base = this.deps.spawn;
      result = await this.deps.collect({
        inbox: held.inbox,
        runFolder: held.runFolder,
        ...(base ? {
          // The helper is recorded on the reservation before the collector sends it any work, so a window that takes the
          // run over after this host ends still knows it. One that cannot be recorded is stopped, never left running.
          spawn: (command: string, args: readonly string[]) => {
            const child = base(command, args);
            if (child.pid !== undefined) {
              helper = { pid: child.pid, startedUtc: this.helperStartedUtc(child.pid) };
              unrecorded = this.recordHelper(runId, helper);
              if (unrecorded !== undefined) child.kill();
            }
            return child;
          },
        } : {}),
      });
    } catch (error) {
      result = { status: 'io-error', message: `Trace collection failed: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      this.collecting.delete(runId);
    }
    const attempts = held.attempts + 1;
    const settled: TraceCollectionResult = result;
    if ('receipt' in settled) {
      const { receipt } = settled;
      const files = {
        dett: receipt.members.filter((member) => member.kind === 'dett').length,
        iotrace: receipt.members.filter((member) => member.kind === 'iotrace').length,
      };
      const outcome = this.locked((): Exclude<TraceDecision, { kind: 'none' }> | { copied: TraceAttachmentRecord } => {
        const now = this.decision(runId, held.runFolder);
        if (now.kind === 'terminal') this.release(runId);
        if (now.kind !== 'none') return now;
        const copied = this.writeRecord(held.runFolder, { runId, state: 'copied', attempts, files });
        this.release(runId);
        return { copied };
      });
      if ('copied' in outcome) {
        this.deps.queueCheck(held.runFolder, runId);
        return { status: 'copied', record: outcome.copied, receipt, ...(settled.leftovers ? { leftovers: settled.leftovers } : {}) };
      }
      if (outcome.kind === 'terminal') {
        this.settled(held, outcome.record);
        return { status: 'settled', record: outcome.record };
      }
      return { status: 'pending', remedy: `${unreadableMessage(runId, outcome)} The traces this collection copied are in the run folder.` };
    }
    const leftovers = settled.leftovers?.length
      ? ` Left by an interrupted collection (check and remove once no collection runs): ${settled.leftovers.join(', ')}.` : '';
    // Every result but an unconfirmed cleanup comes after the helper has exited (ADR-0103), so only that one keeps it.
    const kept = settled.status === 'io-error' && settled.cleanup === 'unconfirmed' ? helper : undefined;
    const remedy = unrecorded !== undefined && !kept
      ? `LBA could not record the trace collection helper on the inbox reservation (${unrecorded}), so it stopped the helper before it was given any work. Retry collection.${leftovers}`
      : `${settled.message}${leftovers}`;
    // The run's outcome is read again under the lock: one that appeared while the collector ran is never replaced by the
    // retry record (a terminal one is settled; an unreadable one keeps the run pending and its record as it is). After an
    // unconfirmed cleanup the helper may still run, so a terminal one is held instead: the reservation keeps that helper.
    const after = this.locked((): TraceDecision | HeldDecision | undefined => {
      const current = this.owned(runId);
      if (!current) return undefined;
      const now = this.settle(current, kept ? 'unknown' : 'gone');
      if (now.kind === 'terminal') return now;
      const next: TraceReservation = { ...current, attempts, remedy, updatedUtc: this.now().toISOString() };
      if (kept) Object.assign(next, { helperPid: kept.pid, helperStartedUtc: kept.startedUtc });
      else {
        delete next.helperPid;
        delete next.helperStartedUtc;
      }
      atomicWrite(this.file, next);
      if (now.kind === 'none') this.writeRecord(current.runFolder, { runId, state: 'pending', attempts, remedy });
      return now.kind === 'held' ? { ...now, reservation: next } : now;
    });
    if (after?.kind === 'terminal') {
      this.settled(held, after.record);
      return { status: 'settled', record: after.record };
    }
    if (after?.kind === 'held') {
      return { status: 'pending', remedy: this.helperRefusal(after.reservation, after.helper, 'retry collection'), result: settled };
    }
    if (after?.kind === 'unreadable') {
      return { status: 'pending', remedy: `${unreadableMessage(runId, after)} This collection did not complete: ${remedy}`, result: settled };
    }
    return { status: 'pending', remedy, result: settled };
  }

  /** A helper's Windows creation time, read right after it was created; null when it cannot be read. */
  private helperStartedUtc(pid: number): string | null {
    let created: number | 'exited' | undefined;
    try {
      created = this.helperCreated(pid);
    } catch {
      created = undefined;
    }
    return typeof created === 'number' && Number.isFinite(created) ? new Date(created).toISOString() : null;
  }

  /** Records the helper on this window's pending reservation; returns why it could not, or undefined once it is. */
  private recordHelper(runId: string, helper: { pid: number; startedUtc: string | null }): string | undefined {
    try {
      return this.locked(() => {
        const current = this.owned(runId);
        if (!current) return `run ${runId} no longer holds the trace inbox reservation`;
        atomicWrite(this.file, { ...current, helperPid: helper.pid, helperStartedUtc: helper.startedUtc, updatedUtc: this.now().toISOString() });
        return undefined;
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * An explicit abandon with a reason: the run's attachment is incomplete evidence, and the inbox is released. The first
   * terminal outcome wins: a run already copied or abandoned (in its folder or stored here) is refused and keeps it. A
   * record or stored outcome that cannot be read, is not valid or names another run is not taken for no outcome: abandon
   * is refused, writes nothing, keeps the reservation and names the file to retry once it can be read. While
   * a live or unverified owner holds the run's reservation, or its recorded collection helper may still run, nothing is
   * written or released. When the run folder cannot take the record (moved, another disk at its drive letter, an
   * unplugged drive), the abandonment is stored in the state folder instead, and resume writes it into the folder once it
   * is back; the reservation is released only after one of the two is written, so a failed write releases nothing.
   */
  abandon(runId: string, runFolder: string, reason: string): TraceAttachmentRecord {
    const problem = validateAbandonReason(reason);
    if (problem) throw new Error(problem);
    if (this.collecting.has(runId)) throw new Error('A collection of this run is still running. Wait for it to finish.');
    const seen = this.reservation();
    if (seen?.runId === runId) {
      // Both queries run before the lock, so another window never waits on them. Under the lock `gone` is reused, or (for
      // a helper without a creation time) rechecked by its PID alone, which needs no query.
      const owner = this.ownerOf(seen);
      const helper = owner === 'mine' || owner === 'gone' ? this.helperOf(seen) : 'gone';
      if (helper !== 'gone') throw new Error(this.helperRefusal(seen, helper, 'abandon the traces'));
    }
    return this.locked(() => {
      const decision = this.decision(runId, runFolder);
      if (decision.kind === 'unreadable') throw new Error(unreadableMessage(runId, decision));
      if (decision.kind === 'terminal') {
        const first = decision.record;
        throw new Error(first.state === 'copied'
          ? `The traces of run ${runId} are already copied.`
          : `The traces of run ${runId} are already abandoned (${first.reason ?? 'no reason recorded'}); that first reason is kept.`);
      }
      const current = this.reservation();
      const held = current?.runId === runId ? current : undefined;
      const owner = held ? this.ownerOf(held) : undefined;
      if (held && (owner === 'live' || owner === 'unknown')) throw new Error(this.reservedMessage(held));
      const helper = held ? this.helperOf(held) : 'gone';
      if (held && helper !== 'gone') throw new Error(this.helperRefusal(held, helper, 'abandon the traces'));
      const value = { runId, attempts: held ? held.attempts : decision.record?.attempts ?? 0, reason: reason.trim() };
      let record: TraceAttachmentRecord;
      try {
        record = this.writeRecord(runFolder, { ...value, state: 'abandoned' });
      } catch (folderError) {
        try {
          record = this.writeOutcome(runFolder, value);
        } catch (storeError) {
          const text = (error: unknown): string => (error instanceof Error ? error.message : String(error));
          throw new Error(`The abandonment of run ${runId} could not be recorded in its run folder (${text(folderError)}) or in ${this.outcomes} (${text(storeError)}); nothing was released.`);
        }
      }
      if (held) rmSync(this.file, { force: true });
      return record;
    });
  }
}
