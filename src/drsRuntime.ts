import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileRunner, type ClipRunner } from './captureClip';
import { frameFilesInSequence } from './captureAssemble';
import { captureIdOf } from './captureMarkers';
import { installPinnedDrs } from './drsPin';
import { FINDINGS_SCRIPT, parseFindingDrafts, type DraftedFindings } from './findingDrafts';
import { TDMS_OWNER_FILE } from './tdms';
import { NITRACES_DIR, parseTraceCheck, TRACE_CHECK_SCRIPT, traceCheckFailure, type TraceCheck } from './traceCheck';

export interface DrsPaths {
  packageDirectory: string;
  storageDirectory: string;
}

type DrsRequest = {
  stationRoot: unknown;
  captureDirectories: readonly string[];
  captureRoots: readonly string[];
  /**
   * LBA-REQ-129: called after the station root is validated and the pinned package verified, immediately before the
   * station starts; nothing is awaited between it resolving true and the launch. False means: do not launch.
   */
  beforeLaunch?: () => Promise<boolean>;
} & (
  {
    kind: 'capture';
    runFolder: string;
    /** #205: called with the validated station root once the station confirms the review opened. */
    reviewed?: (stationRoot: string) => Promise<void>;
  }
  | { kind: 'requirements'; snapshot: unknown }
);

type PublicReader = (url: string) => Promise<Buffer>;
const snapshotSchema = 'ecosystem-requirements@1';
const releaseBase = 'https://github.com/svelderrainruiz/ecosystem/releases/download/';
const latestRelease = 'https://api.github.com/repos/svelderrainruiz/ecosystem/releases/latest';
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const captureMarkerNames = [
  'capture.json', 'capture-meta.json', 'capture-status.json', 'active-capture-session.json',
  'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.jsonl', 'gpu.json', 'tdms.json', TDMS_OWNER_FILE,
];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function fullyQualifiedPath(value: string): boolean {
  return isAbsolute(value) && (sep !== '\\' || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(value));
}

async function canonicalDirectory(folder: string): Promise<string> {
  try {
    const canonical = await realpath(folder);
    if (!(await stat(canonical)).isDirectory()) throw new Error('The station root must name a directory. Choose another drsStationRoot.');
    return canonical;
  } catch (error) {
    if (!hasCode(error, 'ENOENT') || dirname(folder) === folder) throw error;
    try {
      await lstat(folder);
    } catch (missing) {
      if (!hasCode(missing, 'ENOENT')) throw missing;
      return join(await canonicalDirectory(dirname(folder)), basename(folder));
    }
    throw new Error('The station root contains an unresolved path. Choose another drsStationRoot.');
  }
}

function contains(parent: string, child: string): boolean {
  const within = relative(parent, child);
  return within === '' || (!isAbsolute(within) && within !== '..' && !within.startsWith(`..${sep}`));
}

async function hasCaptureTdms(directory: string): Promise<boolean> {
  const tdms = join(directory, 'tdms');
  let entries;
  try {
    entries = await readdir(tdms, { withFileTypes: true });
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return false;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (/^stream-\d+-\d+x\d+$/.test(entry.name)) return true;
    try {
      await lstat(join(tdms, entry.name, TDMS_OWNER_FILE));
      return true;
    } catch (error) {
      if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTDIR')) throw error;
    }
  }
  return false;
}

/**
 * A sibling trace directory is not capture-origin evidence for an entire ancestor. Keep the trace directory's
 * parent as a station root excluded, and reject routes through traces even when a junction leads back outside.
 * These are the station guard's existing path-boundary checks, not the collector's pending safe-handle guarantee.
 */
async function traceDirectoryBoundary(requested: string, root: string): Promise<void> {
  const directories = new Set<string>();
  const addAncestors = (route: string): void => {
    for (let directory = route; ; directory = dirname(directory)) {
      if (basename(directory).toLowerCase() === NITRACES_DIR.toLowerCase()) {
        throw new Error('The station root would overlap or traverse NITraces. Choose a separate drsStationRoot.');
      }
      directories.add(directory);
      if (dirname(directory) === directory) break;
    }
  };
  for (const route of [resolve(requested), root]) addAncestors(route);
  const resolvedRoute = await Promise.all([...directories].map(canonicalDirectory));
  // An inbound alias can enter historical traces before an outbound junction hides them from the final root.
  for (const prefix of resolvedRoute) addAncestors(prefix);
  // The account inbox may itself be a junction whose target is outside either route's ancestors.
  if (process.platform === 'win32' && process.env.USERPROFILE) directories.add(await canonicalDirectory(process.env.USERPROFILE));
  for (const directory of directories) {
    const traces = join(directory, NITRACES_DIR);
    let entry;
    try {
      entry = await lstat(traces);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue;
      throw error;
    }
    if (relative(directory, root) === '' || captureIdOf(directory) !== basename(directory)
      || (!entry.isDirectory() && !entry.isSymbolicLink())) {
      throw new Error('The station root would overlap NITraces or its capture. Choose a separate drsStationRoot.');
    }
    const target = await canonicalDirectory(traces);
    if (resolvedRoute.some((part) => contains(target, part))) {
      throw new Error('The station root would overlap or traverse NITraces. Choose a separate drsStationRoot.');
    }
  }
}

export async function validateDrsStationRoot(
  value: unknown,
  captureDirectories: readonly string[],
  captureRoots: readonly string[] = [],
): Promise<string> {
  if (typeof value !== 'string' || !value.trim() || !fullyQualifiedPath(value.trim())) {
    throw new Error('Set labviewBenchmarkActor.drsStationRoot to an absolute folder outside the captures.');
  }
  const root = await canonicalDirectory(value.trim());
  await traceDirectoryBoundary(value.trim(), root);
  for (const directory of captureRoots) {
    if (contains(await canonicalDirectory(directory), root)) {
      throw new Error('The station root would overlap capture storage. Choose a separate drsStationRoot.');
    }
  }
  for (const directory of captureDirectories) {
    const capture = await realpath(directory);
    if (contains(capture, root) || relative(dirname(capture), root) === '') {
      throw new Error('The station root or its run output would overlap a capture. Choose a separate drsStationRoot.');
    }
  }
  for (let directory = root; ; directory = dirname(directory)) {
    for (const marker of captureMarkerNames) {
      try {
        await lstat(join(directory, marker));
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue;
        throw error;
      }
      throw new Error('The station root would overlap a capture identified by its files. Choose a separate drsStationRoot.');
    }
    if (await hasCaptureTdms(directory)) {
      throw new Error('The station root would overlap a capture identified by its TDMS series. Choose a separate drsStationRoot.');
    }
    try {
      if (frameFilesInSequence(await readdir(directory)).length > 0) {
        throw new Error('The station root would overlap a capture identified by its frames. Choose a separate drsStationRoot.');
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    if (dirname(directory) === directory) break;
  }
  return root;
}

async function installed(paths: DrsPaths): Promise<string> {
  return (await installPinnedDrs(paths.packageDirectory, join(paths.storageDirectory, 'drs-packages'))).installationRoot;
}

export async function detectDrs(
  paths: DrsPaths,
  platform: NodeJS.Platform = process.platform,
  run: ClipRunner = execFileRunner,
): Promise<boolean> {
  if (platform !== 'win32') return false;
  const root = await installed(paths);
  const code = 'if (Number(process.versions.node.split(".")[0]) < 24) { '
    + 'process.stderr.write("DRS requires Node.js 24 or newer on PATH.\\n"); process.exit(1); } '
    + 'const { detectDIAdem } = await import(process.argv[1]); '
    + 'console.log(JSON.stringify(await detectDIAdem()));';
  const result = await run('node', ['--input-type=module', '--eval', code, pathToFileURL(join(root, 'src', 'diadem-support.mjs')).href]);
  const detection: unknown = JSON.parse(result.stdout);
  if (result.stderr.trim() || !object(detection) || typeof detection.available !== 'boolean') {
    throw new Error('The DIAdem metadata probe returned an invalid result. Reinstall the pinned station and check Node.js 24 on PATH.');
  }
  return detection.available;
}

async function readPublicFile(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'labview-benchmark-actor' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Public requirements download returned HTTP ${response.status}. Retry or configure a local requirementsSnapshot.`);
  }
  if (!response.body) throw new Error('Public requirements download has no body. Retry or configure a local requirementsSnapshot.');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Public requirements download exceeds 16 MiB. Configure a local requirementsSnapshot.');
      }
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function validateSnapshot(bytes: Buffer): void {
  const snapshot: unknown = JSON.parse(bytes.toString('utf8'));
  if (!object(snapshot) || snapshot.schema !== snapshotSchema) {
    throw new Error('The snapshot must use ecosystem-requirements@1. Choose a compatible requirementsSnapshot.');
  }
}

async function verifiedSnapshotCache(file: string, hash: string): Promise<boolean> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
  if (digest(bytes) !== hash) {
    throw new Error('The cached requirements snapshot has changed. Remove that file from the requirements-snapshots cache or configure a local snapshot.');
  }
  return true;
}

export async function resolveDrsSnapshot(
  configured: unknown,
  storageDirectory: string,
  readPublic: PublicReader = readPublicFile,
): Promise<string> {
  if (typeof configured !== 'string') {
    throw new Error('Set requirementsSnapshot to a local file path, or an empty string for the public release.');
  }
  const local = configured.trim();
  if (local) {
    if (!fullyQualifiedPath(local)) throw new Error('Set requirementsSnapshot to an absolute file path, or clear it for the public release.');
    validateSnapshot(await readFile(local));
    return local;
  }
  const release: unknown = JSON.parse((await readPublic(latestRelease)).toString('utf8'));
  if (!object(release) || typeof release.tag_name !== 'string' || !release.tag_name) {
    throw new Error('The public ecosystem release has no valid tag. Retry or configure a local requirementsSnapshot.');
  }
  const url = `${releaseBase}${encodeURIComponent(release.tag_name)}/`;
  const sums = (await readPublic(`${url}SHA256SUMS`)).toString('utf8');
  const matches = [...sums.matchAll(/^([a-fA-F0-9]{64}) [ *]ecosystem-requirements\.json\r?$/gm)];
  if (matches.length !== 1) throw new Error('The release has no unique snapshot SHA-256. Retry or configure a local requirementsSnapshot.');
  const hash = matches[0][1].toLowerCase();
  const bytes = await readPublic(`${url}ecosystem-requirements.json`);
  if (digest(bytes) !== hash) throw new Error('The public snapshot does not match its release SHA-256. Retry or configure a local requirementsSnapshot.');
  validateSnapshot(bytes);
  const cache = join(storageDirectory, 'requirements-snapshots');
  await mkdir(cache, { recursive: true });
  const file = join(cache, `${hash}.json`);
  if (await verifiedSnapshotCache(file, hash)) return file;
  const temporary = await mkdtemp(join(cache, '.snapshot-'));
  try {
    const download = join(temporary, 'snapshot.json');
    await writeFile(download, bytes, { flag: 'wx' });
    try {
      await link(download, file);
    } catch (error) {
      if (!(hasCode(error, 'EEXIST') || hasCode(error, 'EPERM'))
        || !await verifiedSnapshotCache(file, hash)) throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  if (!await verifiedSnapshotCache(file, hash)) {
    throw new Error('The downloaded requirements snapshot disappeared from its cache. Retry or configure a local requirementsSnapshot.');
  }
  return file;
}

/** Opens the station's review or requirements entry; its confirmation, or undefined when `beforeLaunch` declined. */
export async function runDrs(
  paths: DrsPaths,
  request: DrsRequest,
  run: ClipRunner = execFileRunner,
  readPublic: PublicReader = readPublicFile,
): Promise<string | undefined> {
  const captures = request.kind === 'capture'
    ? [...new Set([...request.captureDirectories, request.runFolder])] : request.captureDirectories;
  const stationRoot = await validateDrsStationRoot(request.stationRoot, captures, request.captureRoots);
  const capture = request.kind === 'capture';
  const input = capture ? request.runFolder : await resolveDrsSnapshot(request.snapshot, paths.storageDirectory, readPublic);
  const root = await installed(paths);
  const script = join(root, 'tools', capture ? 'open-review.ps1' : 'open-requirements.ps1');
  const args = [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
    '-File', script, capture ? '-RunFolder' : '-Snapshot', input, '-StationRoot', stationRoot,
  ];
  if (request.beforeLaunch && !await request.beforeLaunch()) return undefined;
  const result = await run('powershell.exe', args);
  const expected = capture ? 'DRS Review opened' : 'DRS Requirements opened';
  if (![expected, `${expected}\n`, `${expected}\r\n`].includes(result.stdout) || result.stderr.trim()) {
    throw new Error('The station did not return its one-line open confirmation. Check the DRS entrypoint and its local diagnostics.');
  }
  if (request.kind === 'capture') await request.reviewed?.(stationRoot);
  return expected;
}

/**
 * LBA-REQ-129: runs the pinned station's read-only trace check (DRS-REQ-024) on a finished run, passing the host's UTC
 * offset at the capture start when it is known. A pinned station without `tools/check-traces.ps1` (DRS v0.1.0) cannot
 * check traces, and the result says so instead of failing. A check that cannot run gives a cause without paths.
 */
export async function checkDrsTraces(
  paths: DrsPaths,
  request: { runFolder: string; expectUtcOffset?: string },
  run: ClipRunner = execFileRunner,
): Promise<{ status: 'unsupported' } | { status: 'checked'; check: TraceCheck }> {
  if (request.expectUtcOffset !== undefined && !/^[+-]\d{2}:\d{2}$/.test(request.expectUtcOffset)) {
    throw new Error('The expected UTC offset must be +hh:mm or -hh:mm.');
  }
  const root = await installed(paths);
  const script = join(root, 'tools', TRACE_CHECK_SCRIPT);
  // The installation matches the pinned archive, so the script is a regular file whenever the release has one.
  if (!await stat(script).then(() => true, () => false)) return { status: 'unsupported' };
  // PowerShell -File splits -05:00 into two arguments; the station takes -ExpectUtcOffset:-05:00 whole.
  const offset = request.expectUtcOffset === undefined ? [] : [`-ExpectUtcOffset:${request.expectUtcOffset}`];
  let result: { stdout: string; stderr: string };
  try {
    result = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
      '-File', script, '-RunFolder', request.runFolder, ...offset,
    ]);
  } catch (error) {
    throw new Error(traceCheckFailure(error, { runFolder: request.runFolder, others: [root, paths.storageDirectory, paths.packageDirectory] }));
  }
  if (result.stderr.trim()) {
    throw new Error('The station trace check wrote a cause beside its result. Reinstall the pinned station release.');
  }
  return { status: 'checked', check: parseTraceCheck(result.stdout) };
}

/**
 * LBA-REQ-134: asks the pinned station for the finished run's finding drafts (DRS-REQ-027). It only reads the run and
 * its converted artifacts under the validated station root. A pinned station without `tools/draft-findings.ps1`
 * cannot draft findings, and the result says so; a refusal gives the station's cause without paths. DRS names a run by its
 * folder's name (`run-<uuid>`), so every draft must belong to that name. #205: it runs only against the station
 * root recorded when this run was reviewed, and refuses when that root is unavailable or now resolves elsewhere.
 */
export async function draftDrsFindings(
  paths: DrsPaths,
  request: { stationRoot: unknown; captureDirectories: readonly string[]; captureRoots: readonly string[]; runFolder: string; expectUtcOffset?: string },
  run: ClipRunner = execFileRunner,
): Promise<DraftedFindings> {
  if (request.expectUtcOffset !== undefined && !/^[+-]\d{2}:\d{2}$/.test(request.expectUtcOffset)) {
    throw new Error('The expected UTC offset must be +hh:mm or -hh:mm.');
  }
  const { pin, installationRoot: root } = await installPinnedDrs(paths.packageDirectory, join(paths.storageDirectory, 'drs-packages'));
  const script = join(root, 'tools', FINDINGS_SCRIPT);
  if (!await stat(script).then((info) => info.isFile(), () => false)) return { status: 'unsupported' };
  if (typeof request.stationRoot !== 'string' || !await stat(request.stationRoot).then((info) => info.isDirectory(), () => false)) {
    throw new Error(REVIEW_ROOT_UNAVAILABLE);
  }
  const stationRoot = await validateDrsStationRoot(request.stationRoot, [...new Set([...request.captureDirectories, request.runFolder])], request.captureRoots);
  if (sameFolderName(stationRoot) !== sameFolderName(request.stationRoot)) throw new Error(REVIEW_ROOT_UNAVAILABLE);
  const offset = request.expectUtcOffset === undefined ? [] : [`-ExpectUtcOffset:${request.expectUtcOffset}`];
  let result: { stdout: string; stderr: string };
  try {
    result = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
      '-File', script, '-RunFolder', request.runFolder, '-StationRoot', stationRoot, ...offset,
    ]);
  } catch (error) {
    const known = { runFolder: request.runFolder, others: [stationRoot, root, paths.storageDirectory, paths.packageDirectory] };
    throw new Error(traceCheckFailure(error, known).replace(/\bstation trace check\b/g, 'station findings draft'));
  }
  if (result.stderr.trim()) throw new Error('The station findings draft wrote a cause beside its result. Reinstall the pinned station release.');
  return { status: 'drafted', drafts: parseFindingDrafts(result.stdout, basename(request.runFolder)), drsVersion: pin.version };
}

const REVIEWED_ROOTS_DIR = 'drs-reviewed-station-roots';
const REVIEW_ROOT_UNAVAILABLE = 'The station root used to review this run is unavailable or now resolves to another folder. '
  + 'Reconnect it, or open the run in DIAdem Reviewer Station again, then file its findings.';
const sameFolderName = (folder: string): string => (process.platform === 'win32' ? folder.toLowerCase() : folder);
const reviewedRunKey = async (runFolder: string): Promise<string> => sameFolderName(await realpath(runFolder));

/** One record per run, so reviews of different runs from several windows never overwrite each other. */
async function reviewRecord(storageDirectory: string, runFolder: string): Promise<{ key: string; file: string }> {
  const key = await reviewedRunKey(runFolder);
  return { key, file: join(storageDirectory, REVIEWED_ROOTS_DIR, `${digest(Buffer.from(key, 'utf8'))}.json`) };
}

type ReviewRecord = { runFolder: string; startedAt: number; stationRoot?: string };

async function readReviewRecord(file: string, key: string): Promise<ReviewRecord | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const keys = Object.keys(value).sort().join();
    if (keys !== 'runFolder,startedAt' && keys !== 'runFolder,startedAt,stationRoot') return undefined;
    const record = value as { runFolder: unknown; startedAt: unknown; stationRoot?: unknown };
    if (record.runFolder !== key || typeof record.startedAt !== 'number' || !Number.isFinite(record.startedAt)) return undefined;
    if (record.stationRoot !== undefined && (typeof record.stationRoot !== 'string' || record.stationRoot === '')) return undefined;
    return record as ReviewRecord;
  } catch {
    return undefined;
  }
}

/** Writes the run's record unless a review that started later has already written one. */
async function writeReviewRecord(storageDirectory: string, runFolder: string, startedAt: number, stationRoot?: string): Promise<void> {
  const { key, file } = await reviewRecord(storageDirectory, runFolder);
  if (((await readReviewRecord(file, key))?.startedAt ?? -Infinity) > startedAt) return;
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ runFolder: key, startedAt, ...(stationRoot === undefined ? {} : { stationRoot }) })}\n`, 'utf8');
    // Windows refuses a rename onto a file another writer is replacing at the same moment; retry briefly.
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 10 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw error;
        await new Promise((settle) => setTimeout(settle, 10 * attempt));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * #205: marks a review of the run as started at `startedAt` (ms) with no root yet, so neither a review whose record
 * then fails nor an earlier review that finishes later can leave its root usable. Throws when it cannot be written.
 */
export async function forgetReviewedStationRoot(storageDirectory: string, runFolder: string, startedAt: number): Promise<void> {
  await writeReviewRecord(storageDirectory, runFolder, startedAt);
}

/**
 * #205: remembers the validated station root of the review that started at `startedAt`, keyed by the run folder's
 * real path. A review that started later than `startedAt` keeps its own record.
 */
export async function recordReviewedStationRoot(storageDirectory: string, runFolder: string, stationRoot: string, startedAt: number): Promise<void> {
  await writeReviewRecord(storageDirectory, runFolder, startedAt, stationRoot);
}

/** #205: the station root recorded by the run's latest review, or undefined when that review recorded none. */
export async function reviewedStationRoot(storageDirectory: string, runFolder: string): Promise<string | undefined> {
  const { key, file } = await reviewRecord(storageDirectory, runFolder);
  return (await readReviewRecord(file, key))?.stationRoot;
}

export const DETT_EXPORT_HINT = 'Save the DETT trace as a .det and .txt pair in the run\'s NITraces folder: after saving the .det, '
  + 'choose File > Export (Ctrl+E) in DETT and save the .txt next to it, keeping DETT\'s default time format HH:mm:ss.fffffff '
  + '(a 24-hour time of day); then open the capture again.';

// The station dates a capture's local times from the DETT .det and .txt pair, or from an --utc-offset that its
// one-command entry cannot take (DRS ADR-0005). A cause that names a missing offset, or a .txt exported in relative
// time, keeps its first clause and gets the DETT export step instead of the station's remedies (#194).
const DETT_PAIR_CAUSES = [/\bthe run has no UTC offset\b/i, /\bas an export in relative time is\b/i];

function dettPairFailure(line: string): string | undefined {
  const match = DETT_PAIR_CAUSES.map((cause) => cause.exec(line)).find((found) => found !== null);
  if (!match) return undefined;
  const end = match.index + match[0].length;
  const rest = line.slice(end);
  const stop = rest.search(/[;:]\s|\.\s|\.?$/);
  const contacted = /\bDIAdem was not contacted\b/i.test(line) ? ' DIAdem was not contacted.' : '';
  return `${line.slice(0, end + stop)}.${contacted} ${DETT_EXPORT_HINT}`;
}

export function drsFailureMessage(error: unknown): string {
  const cause = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()
    ? error.stderr : error instanceof Error ? error.message : String(error);
  const line = cause.replace(/[\r\n]+/g, ' ').trim();
  return dettPairFailure(line) ?? `${line} Check the station settings, Node.js 24 on PATH, and the supported DIAdem installation.`;
}
