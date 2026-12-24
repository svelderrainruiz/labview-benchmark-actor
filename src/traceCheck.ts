/**
 * LBA-REQ-129: the manual DETT and NI I/O Trace route. At Stop, LBA guides the developer to save the traces into the
 * run's `NITraces` folder, checks them with the pinned station's read-only trace check (`drs-trace-check@1`,
 * DRS-REQ-024) and gates Open Capture in DIAdem Reviewer Station on its verdict. This module holds the host-free
 * parts: the result's validation, the gate, the aggregate-only text, the expected UTC offset and the folder watcher.
 */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readCaptureOffsets } from './captureOffsets';

export const NITRACES_DIR = 'NITraces';
export const TRACE_CHECK_SCHEMA = 'drs-trace-check@1';
export const TRACE_CHECK_SCRIPT = 'check-traces.ps1';
/** The station's only finding for a run without traces (a warn), which opens without asking. */
export const NO_TRACES_FINDING = 'no-traces';
export const NI_TRACE_SAVE_URL = 'https://www.ni.com/docs/en-US/bundle/labview-desktop-execution-trace-toolkit/page/saving-or-exporting-trace-data.html';
/** The trace kinds the station reads from `NITraces`, at most one file each (DRS ADR-0014). */
export const TRACE_KINDS = ['.det', '.txt', '.nitrace', '.xml', '.csv'] as const;
/** How long the trace files must keep their names, sizes and write times before the watcher checks them. */
export const TRACE_STABLE_MS = 2000;
/** The longer wait for a set that lacks a file the steps make (a `.det` without its `.txt`, a `.nitrace` without its export). */
export const TRACE_INCOMPLETE_STABLE_MS = 30000;
export const TRACE_WATCH_POLL_MS = 1000;

export const TRACE_GUIDE_MESSAGE = 'Save your traces: stop DETT and NI I/O Trace, then save their files into this run\'s '
  + 'NITraces folder. LBA checks them when the files stop changing. Traces are optional. Show steps also says what to '
  + 'set in NI I/O Trace before the next capture.';
/** What LBA says when the pinned station predates the trace check (DRS v0.1.0 has no tools/check-traces.ps1). */
export const TRACE_CHECK_UNSUPPORTED = 'The pinned station cannot check traces: its release has no trace check '
  + '(tools/check-traces.ps1), so the traces were not checked. Save them with the guide; DIAdem opens the capture as before.';
export const TRACE_GUIDE_STEPS = [
  'Before each capture, in NI I/O Trace:',
  '1. With capture stopped, open Tools » Options and raise Call history depth above the number of calls the capture '
    + 'will make, or turn on logging to a file. NI I/O Trace keeps only its most recent calls (1000 by default), so a '
    + 'longer capture loses its first calls. See "Capture Options" in the NI I/O Trace help.',
  'After Stop, in DETT (Desktop Execution Trace Toolkit):',
  '2. Stop the trace, then save the .det into the run\'s NITraces folder, keeping its default name.',
  '3. Choose File > Export (Ctrl+E) and save the .txt into the same NITraces folder, with an absolute time of day '
    + '(DETT\'s default HH:mm:ss.fffffff) and the Tab delimiter.',
  'After Stop, in NI I/O Trace:',
  '4. Stop the trace, then save the .nitrace into the same NITraces folder.',
  '5. Choose File > Export and save the comma-delimited export (.csv) into the same NITraces folder.',
  'Traces are optional: a capture without them opens in DIAdem as before. LBA checks the traces when their files stop '
    + 'changing, and again before it opens the capture in DIAdem.',
].join('\n');

export type TraceLevel = 'warn' | 'fail';
export type TraceVerdict = 'pass' | TraceLevel;
export interface TraceFinding {
  id: string;
  level: TraceLevel;
  reason: string | null;
  message: string;
  fix: string;
}
export interface TraceSeries {
  count: number | null;
  firstS: number | null;
  lastS: number | null;
}
export interface TraceCheck {
  schema: typeof TRACE_CHECK_SCHEMA;
  verdict: TraceVerdict;
  inputs: { dettDet: boolean; dettTxt: boolean; ioTraceCapture: boolean; ioTraceExport: boolean };
  utcOffset: { minutes: number | null; source: string };
  captureSpanS: number | null;
  dett: TraceSeries;
  ioTrace: TraceSeries;
  findings: TraceFinding[];
}
/** What a check of a run's traces gave: the station's result, a station that cannot check, or why it did not run. */
export type TraceCheckOutcome =
  | { status: 'checked'; check: TraceCheck }
  | { status: 'unsupported' }
  | { status: 'error'; message: string };
export type TraceGate = 'open' | 'confirm' | 'block';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): Error {
  return new Error('The station returned an invalid trace check result. Reinstall the pinned station release.');
}

function numberOrNull(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value;
}

function series(value: unknown, countKey: string): TraceSeries {
  if (value === undefined || value === null) return { count: null, firstS: null, lastS: null };
  if (!object(value)) throw invalid();
  return { count: numberOrNull(value[countKey]), firstS: numberOrNull(value.firstS), lastS: numberOrNull(value.lastS) };
}

/** Reads the station's one stdout line, `{"code":0,"check":{...}}`, refusing anything else. */
export function parseTraceCheck(stdout: string): TraceCheck {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length !== 1) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    throw invalid();
  }
  if (!object(parsed) || parsed.code !== 0 || !object(parsed.check)) throw invalid();
  const check = parsed.check;
  if (check.schema !== TRACE_CHECK_SCHEMA || !object(check.inputs) || !Array.isArray(check.findings)) throw invalid();
  const inputs = check.inputs;
  const keys = ['dettDet', 'dettTxt', 'ioTraceCapture', 'ioTraceExport'] as const;
  if (keys.some((key) => typeof inputs[key] !== 'boolean')) throw invalid();
  const findings = check.findings.map((finding): TraceFinding => {
    if (!object(finding) || typeof finding.id !== 'string' || !finding.id || (finding.level !== 'warn' && finding.level !== 'fail')
      || typeof finding.message !== 'string' || typeof finding.fix !== 'string'
      || !(finding.reason === null || finding.reason === undefined || typeof finding.reason === 'string')) throw invalid();
    return { id: finding.id, level: finding.level, reason: finding.reason ?? null, message: finding.message, fix: finding.fix };
  });
  const verdict = findings.some((finding) => finding.level === 'fail') ? 'fail' : findings.length > 0 ? 'warn' : 'pass';
  if (check.verdict !== verdict) throw invalid();
  const offset = check.utcOffset === undefined || check.utcOffset === null ? {} : check.utcOffset;
  if (!object(offset) || !(offset.source === undefined || typeof offset.source === 'string')) throw invalid();
  if (check.capture !== undefined && check.capture !== null && !object(check.capture)) throw invalid();
  return {
    schema: TRACE_CHECK_SCHEMA,
    verdict,
    inputs: { dettDet: inputs.dettDet as boolean, dettTxt: inputs.dettTxt as boolean, ioTraceCapture: inputs.ioTraceCapture as boolean, ioTraceExport: inputs.ioTraceExport as boolean },
    utcOffset: { minutes: numberOrNull(offset.minutes), source: typeof offset.source === 'string' ? offset.source : 'none' },
    captureSpanS: object(check.capture) ? numberOrNull(check.capture.spanS) : null,
    dett: series(check.dett, 'events'),
    ioTrace: series(check.ioTrace, 'calls'),
    findings,
  };
}

/**
 * True for the station's no-traces result: a warn whose only finding is `no-traces`. Traces are optional, so that
 * capture opens as before without asking.
 */
export function hasNoTraces(check: TraceCheck): boolean {
  return check.verdict === 'warn' && check.findings.length === 1 && check.findings[0].id === NO_TRACES_FINDING;
}

/** The operator's policy for Open Capture in DIAdem: block on fail, confirm on warn, open on pass or with no traces. */
export function traceGate(check: TraceCheck): TraceGate {
  if (check.verdict === 'fail') return 'block';
  if (check.verdict === 'pass' || hasNoTraces(check)) return 'open';
  return 'confirm';
}

/** `+hh:mm` or `-hh:mm` for a UTC offset in minutes east of UTC. */
export function utcOffsetText(minutes: number): string {
  const whole = Math.round(minutes);
  const abs = Math.abs(whole);
  return `${whole < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * Capture-account observations only. Historical captures without offsets rely on the station's legacy DETT pair;
 * the review machine's timezone and file timestamps cannot supply missing capture evidence.
 */
export function captureUtcOffset(runFolder: string): string | undefined {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(join(runFolder, 'capture.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (!object(record)) return undefined;
  const offsets = readCaptureOffsets(record.meta);
  if (!offsets) return undefined;
  if (offsets.utcOffsetMinutes !== offsets.stopUtcOffsetMinutes) {
    throw new Error('The capture UTC offset changed between Start and Stop; one offset cannot date its local-time traces.');
  }
  return utcOffsetText(offsets.utcOffsetMinutes);
}

function seconds(value: number): string {
  return `${Math.round(value * 10) / 10} s`;
}

function seriesText(name: string, items: string, value: TraceSeries): string | undefined {
  if (value.count === null) return undefined;
  const span = value.firstS !== null && value.lastS !== null ? ` from ${seconds(value.firstS)} to ${seconds(value.lastS)}` : '';
  return `${name} ${value.count} ${items}${span}`;
}

/** Which trace files the check found, by kind only. */
export function traceInputsText(check: TraceCheck): string {
  const { dettDet, dettTxt, ioTraceCapture, ioTraceExport } = check.inputs;
  if (!dettDet && !dettTxt && !ioTraceCapture && !ioTraceExport) return 'no trace files in NITraces (traces are optional)';
  const dett = [check.inputs.dettDet ? '.det' : '', check.inputs.dettTxt ? '.txt' : ''].filter(Boolean);
  const io = [check.inputs.ioTraceCapture ? '.nitrace' : '', check.inputs.ioTraceExport ? 'export' : ''].filter(Boolean);
  return [dett.length ? `DETT ${dett.join(' and ')}` : '', io.length ? `NI I/O Trace ${io.join(' and ')}` : '']
    .filter(Boolean).join(', ');
}

/** The Output lines of a check: the verdict and its aggregates, then each finding with its fix. No path or trace content. */
export function traceCheckLines(check: TraceCheck): string[] {
  const parts = [
    seriesText('DETT', 'event(s)', check.dett),
    seriesText('NI I/O Trace', 'call(s)', check.ioTrace),
    check.captureSpanS === null ? undefined : `capture ${seconds(check.captureSpanS)}`,
    check.utcOffset.minutes === null ? undefined : `UTC offset ${utcOffsetText(check.utcOffset.minutes)} (${check.utcOffset.source})`,
  ].filter((part): part is string => part !== undefined);
  return [
    `verdict ${check.verdict}: ${[traceInputsText(check), ...parts].join('; ')}`,
    ...check.findings.map((finding) => `${finding.level} ${finding.id}: ${finding.message} Fix: ${finding.fix}`),
  ];
}

/** The findings of one level, each followed by its fix, as one paragraph each. */
export function traceFindingsText(check: TraceCheck, level?: TraceLevel): string {
  return check.findings.filter((finding) => level === undefined || finding.level === level)
    .map((finding) => `${finding.message} ${finding.fix}`).join('\n');
}

/** The status bar text and tooltip for a check outcome. */
export function traceStatusText(outcome: TraceCheckOutcome): { text: string; tooltip: string } {
  if (outcome.status === 'unsupported') return { text: '$(info) Traces: not checked', tooltip: TRACE_CHECK_UNSUPPORTED };
  if (outcome.status === 'error') return { text: '$(warning) Traces: check failed', tooltip: outcome.message };
  const { check } = outcome;
  if (check.verdict !== 'fail' && hasNoTraces(check)) {
    return { text: '$(info) Traces: none', tooltip: 'No trace files in NITraces yet. Traces are optional.' };
  }
  const icon = check.verdict === 'pass' ? '$(pass)' : check.verdict === 'warn' ? '$(warning)' : '$(error)';
  const count = check.findings.length ? ` (${check.findings.length})` : '';
  return { text: `${icon} Traces: ${check.verdict}${count}`, tooltip: traceCheckLines(check).join('\n') };
}

/** One line of what made a check fail to run, without the run folder or any other path. */
export function traceCheckFailure(error: unknown, knownPaths: { runFolder: string; others: readonly string[] }): string {
  const stderr = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  let line: string;
  if (stderr) line = stderr;
  else if (error instanceof Error && 'killed' in error && error.killed) line = 'The station trace check did not finish in time. Retry, and check Node.js 24 on PATH.';
  else if (code === 'ENOENT') line = 'Windows PowerShell (powershell.exe) was not found, so the traces were not checked.';
  else if (typeof code === 'number') line = `The station trace check exited with code ${code} and gave no cause. Reinstall the pinned station release and check Node.js 24 on PATH.`;
  else line = error instanceof Error ? error.message : String(error);
  return redactPaths(line, knownPaths).replace(/[\r\n]+/g, ' ').trim();
}

/** The longest cause that is redacted and shown; a longer one is cut there and marked `(truncated)`. */
export const MAX_CAUSE_LENGTH = 2000;
export const TRUNCATED_MARKER = ' (truncated)';

const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
const isWord = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z0-9_]$/.test(ch);
const isSeparator = (ch: string | undefined): boolean => ch === '\\' || ch === '/';
const isLineEnd = (ch: string | undefined): boolean => ch === '\r' || ch === '\n';
/** The characters that end an unquoted path's clause (besides the line end). */
const isClauseEnd = (ch: string | undefined): boolean => ch === '"' || ch === "'" || ch === ';' || ch === '|' || isLineEnd(ch);
/** The dashes of a separator between two spaces (` — `, ` – `, ` - `): after it, `keepTailAfterDash` keeps the words of a clause. */
const isDash = (ch: string | undefined): boolean => ch === '\u2014' || ch === '\u2013' || ch === '-';
/** A quote closes a quoted path only when whitespace, `,` `;` `:` `.` `)` `|` or the end of the text follows it. */
const closesQuote = (next: string | undefined): boolean => next === undefined || isSpace(next) || ',;:.)|'.includes(next);

function trimSeparators(path: string): string {
  let end = path.length;
  while (end > 0 && isSeparator(path[end - 1])) end -= 1;
  return path.slice(0, end);
}

/**
 * Replaces every path in a check's cause, in one left-to-right pass (linear in the text, which is first cut to
 * `MAX_CAUSE_LENGTH` characters and then marked `(truncated)`).
 *
 * A path starts at a known path (the run folder, `<run folder>`, or one of the other known paths, `<path>`; matched
 * without regard to case), a drive (`C:\` or `C:/`), or a UNC path (`\\host\share`, or `//host/share` at the start
 * of the text or after whitespace, a quote, `(`, `=` or `,`, so `https://host/page` is not a path and stays). Any
 * other path is `<path>`.
 * - Quoted (`"` or `'` just before it), the path and its quotes become the token, up to the first matching quote on
 *   the same line that whitespace, `,` `;` `:` `.` `)` `|` or the end of the text follows; with no such quote, up to
 *   the line end.
 * - Unquoted, a known path followed by `\` or `/`, and every other path, runs to the end of its clause: the next
 *   quote, `;`, `|` or line end. A known path followed by anything else is replaced alone.
 * Some words after an unquoted path may go with it; no part of a path stays.
 *
 * `maxLength` is the longest text that is redacted whole (`MAX_CAUSE_LENGTH`); a longer one is cut there. A caller
 * that redacts a whole answer passes a larger limit, or `Infinity` for none.
 *
 * With `keepTailAfterDash` (an answer of a program on the host, whose words after a path are data and not part of
 * it), an unquoted path ends before the first dash between two spaces (` — `, ` – `, ` - `) when the rest of its
 * clause holds no `\`, `/` or `~`: the words after the dash stay. Otherwise the clause rule above holds.
 */
export function redactPaths(text: string, knownPaths: { runFolder: string; others: readonly string[] }, options: { maxLength?: number; keepTailAfterDash?: boolean } = {}): string {
  const limit = options.maxLength ?? MAX_CAUSE_LENGTH;
  const truncated = text.length > limit;
  const input = truncated ? text.slice(0, limit) : text;
  const lower = input.toLowerCase();
  const n = input.length;
  const known = [
    { path: knownPaths.runFolder, token: '<run folder>' },
    ...knownPaths.others.map((path) => ({ path, token: '<path>' })),
  ].map(({ path, token }) => ({ path: trimSeparators(path).toLowerCase(), token }))
    .filter(({ path }) => path !== '')
    .sort((a, b) => b.path.length - a.path.length);

  // For each position, the next quote of each kind that closes a quoted path, and the next end of a clause; -1 for none.
  const nextClose: Record<'"' | "'", Int32Array> = { '"': new Int32Array(n + 1), "'": new Int32Array(n + 1) };
  const nextClauseEnd = new Int32Array(n + 1);
  nextClose['"'][n] = -1;
  nextClose["'"][n] = -1;
  nextClauseEnd[n] = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    const ch = input[i];
    for (const quote of ['"', "'"] as const) {
      nextClose[quote][i] = isLineEnd(ch) ? -1 : ch === quote && closesQuote(input[i + 1]) ? i : nextClose[quote][i + 1];
    }
    nextClauseEnd[i] = isClauseEnd(ch) ? i : nextClauseEnd[i + 1];
  }
  const lineEnd = (from: number): number => {
    let i = from;
    while (i < n && !isLineEnd(input[i])) i += 1;
    return i;
  };

  /** The path that starts at `i`: its token and whether it runs on (to its clause end or closing quote). */
  const pathAt = (i: number): { token: string; length: number; runsOn: boolean } | undefined => {
    for (const { path, token } of known) {
      if (!lower.startsWith(path, i)) continue;
      const next = input[i + path.length];
      if (isSeparator(next)) return { token, length: path.length, runsOn: true };
      if (!isWord(next) && next !== '-') return { token, length: path.length, runsOn: false };
    }
    const ch = input[i];
    if (/^[A-Za-z]$/.test(ch) && input[i + 1] === ':' && isSeparator(input[i + 2]) && !isWord(input[i - 1])) {
      return { token: '<path>', length: 3, runsOn: true };
    }
    const third = input[i + 2];
    if (ch === '\\' && input[i + 1] === '\\' && third !== undefined && third !== '\\' && !isSpace(third)) {
      return { token: '<path>', length: 2, runsOn: true };
    }
    const before = input[i - 1];
    if (ch === '/' && input[i + 1] === '/' && third !== undefined && third !== '/' && !isSpace(third) && !isClauseEnd(third)
      && (before === undefined || isSpace(before) || `"'(=,`.includes(before))) {
      return { token: '<path>', length: 2, runsOn: true };
    }
    return undefined;
  };

  /** Where an unquoted path that runs on ends: before the first dash between spaces when the rest of the clause holds no path
   *  separator (`keepTailAfterDash`), else at the end of its clause. */
  const runsOnEnd = (from: number): number => {
    const end = Math.max(nextClauseEnd[from], from);
    if (!options.keepTailAfterDash) return end;
    for (let p = from; p + 2 < end; p += 1) {
      if (input[p] === ' ' && isDash(input[p + 1]) && input[p + 2] === ' ') {
        return /[\\/~]/.test(input.slice(p + 3, end)) ? end : p;
      }
    }
    return end;
  };

  let out = '';
  let i = 0;
  while (i < n) {
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const quoted = pathAt(i + 1);
      if (quoted) {
        const close = nextClose[ch][i + 1];
        out += quoted.token;
        i = close >= 0 ? close + 1 : lineEnd(i + 1);
        continue;
      }
    }
    const path = pathAt(i);
    if (!path) {
      out += ch;
      i += 1;
      continue;
    }
    out += path.token;
    if (!path.runsOn) {
      i += path.length;
      continue;
    }
    const end = runsOnEnd(i + path.length);
    if (isSpace(input[end - 1]) && end - 1 >= i + path.length) out += ' ';
    i = end;
  }
  return truncated ? `${out}${TRUNCATED_MARKER}` : out;
}

export interface TraceFile {
  name: string;
  size: number;
  /** The last write time, so a file saved again with the same size still counts as changed. */
  mtimeMs: number;
}

function traceKindOf(name: string): string | undefined {
  const lower = name.toLowerCase();
  return TRACE_KINDS.find((kind) => lower.endsWith(kind));
}

/** The trace files of a `NITraces` folder with their sizes and write times; a folder that is gone has none. */
export function listTraceFiles(folder: string): TraceFile[] {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: TraceFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !traceKindOf(entry.name)) continue;
    try {
      const stats = statSync(join(folder, entry.name));
      files.push({ name: entry.name, size: stats.size, mtimeMs: stats.mtimeMs });
    } catch {
      /* removed while listed */
    }
  }
  return files;
}

const TRACE_IDENTITY_DEPTH = 8;

/**
 * The identity of the files a check of a run reads: every file under the run's `NITraces` folder, its subfolders
 * included, by sorted relative name with its size and write time. A verdict holds only while this is unchanged;
 * a folder that is gone has the empty identity.
 */
export function traceSetIdentity(runFolder: string): string {
  const files: string[] = [];
  const walk = (folder: string, prefix: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (depth < TRACE_IDENTITY_DEPTH) walk(full, relative, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stats = statSync(full);
          files.push(`${relative}\u0000${stats.size}\u0000${stats.mtimeMs}`);
        } catch {
          /* removed while listed */
        }
      }
    }
  };
  walk(join(runFolder, NITRACES_DIR), '', 0);
  return files.sort().join('\n');
}

/** True when the set holds a trace and every file the steps make with it: a `.det` with its `.txt`, a `.nitrace` with its export. */
export function traceSetComplete(names: readonly string[]): boolean {
  const kinds = new Set(names.map(traceKindOf).filter((kind) => kind !== undefined));
  if (kinds.size === 0) return false;
  if (kinds.has('.det') !== kinds.has('.txt')) return false;
  return !kinds.has('.nitrace') || kinds.has('.xml') || kinds.has('.csv');
}

export interface TraceWatcherOptions {
  list: () => TraceFile[];
  check: () => Promise<void>;
  now?: () => number;
  stableMs?: number;
  incompleteStableMs?: number;
}

/**
 * Checks a `NITraces` folder once per stable set of trace files. Each tick lists the files; a set whose names, sizes
 * and write times have not changed for `stableMs` (or `incompleteStableMs` while a file the steps make is missing) is
 * checked once. Any change starts the wait again and makes the set due for a check again, even when it returns to a
 * set already checked. A check never overlaps another.
 */
export class TraceFolderWatcher {
  private signature: string | undefined;
  private since = 0;
  private checked: string | undefined;
  private running = false;
  private disposed = false;

  constructor(private readonly options: TraceWatcherOptions) {}

  tick(): void {
    if (this.disposed || this.running) return;
    const now = (this.options.now ?? Date.now)();
    const files = this.options.list();
    const signature = files.map((file) => `${file.name}\u0000${file.size}\u0000${file.mtimeMs}`).sort().join('\n');
    if (signature !== this.signature) {
      this.signature = signature;
      this.since = now;
      this.checked = undefined;
      return;
    }
    if (files.length === 0 || signature === this.checked) return;
    const wait = traceSetComplete(files.map((file) => file.name))
      ? this.options.stableMs ?? TRACE_STABLE_MS
      : this.options.incompleteStableMs ?? TRACE_INCOMPLETE_STABLE_MS;
    if (now - this.since < wait) return;
    this.checked = signature;
    this.running = true;
    void this.options.check().catch(() => undefined).finally(() => { this.running = false; });
  }

  dispose(): void {
    this.disposed = true;
  }
}

/**
 * Serializes the trace checks of each run. A request while a check of the same run is in flight waits for it, then
 * runs one fresh check, which every request that waited with it shares; so a caller always gets a result from a
 * check that started after its request. `apply` gets a result only when its check is the most recently started one
 * of any run, so an older result that ends late never replaces a newer one.
 */
/**
 * The key a run's checks are queued under: the run folder's real path, through junctions and symbolic links, and
 * lower-cased on Windows, so every spelling of one run shares one queue. A folder that cannot be resolved falls back
 * to its absolute path; its check then reports the error, redacted.
 */
export function traceRunKey(runFolder: string, realpath: (folder: string) => string = realpathSync.native): string {
  let key: string;
  try {
    key = realpath(runFolder);
  } catch {
    key = resolve(runFolder);
  }
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

interface QueuedCheck<T> {
  check: () => Promise<T>;
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export class TraceCheckQueue<T> {
  private readonly runs = new Map<string, { queued?: QueuedCheck<T> }>();
  private started = 0;

  constructor(private readonly apply: (result: T) => void) {}

  request(key: string, check: () => Promise<T>): Promise<T> {
    const run = this.runs.get(key);
    if (!run) return this.start(key, check);
    if (!run.queued) {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
      run.queued = { check, promise, resolve, reject };
    }
    return run.queued.promise;
  }

  private start(key: string, check: () => Promise<T>): Promise<T> {
    const sequence = ++this.started;
    const run: { queued?: QueuedCheck<T> } = {};
    this.runs.set(key, run);
    const result = Promise.resolve().then(check).then((value) => {
      if (sequence === this.started) this.apply(value);
      return value;
    });
    // The next check starts in the same step that ends this one, so no request can slip in between.
    const settle = (): void => {
      const { queued } = run;
      if (!queued) this.runs.delete(key);
      else this.start(key, queued.check).then(queued.resolve, queued.reject);
    };
    result.then(settle, settle);
    return result;
  }
}
