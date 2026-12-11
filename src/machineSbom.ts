import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * LBA-REQ-142 (#242, operator 10 Dec): the machine SBOM that issue filing needs. One combined CycloneDX 1.5 document
 * per machine, built at every capture Start from each plugins copy's runner_dependencies.vipc with the VIPM CLI
 * (VIPM Pro required). It stays on this machine; only its SHA-256 is ever public. No vscode import: host-free.
 * #247: when the copies setting is empty, the copies come from the ecosystem installer's filing.json; the installer's
 * inventory SBOM (subjects 2-4) is merged in when present; the running LBA and pinned DRS are added as subject 5.
 */
export const MACHINE_SBOM_DISPLAY_PATH = String.raw`%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json`;
export const MACHINE_SBOM_MAX_BYTES = 64 * 1024 * 1024;
export const MACHINE_SBOM_SPEC_VERSION = '1.5';
/** Where each plugins copy keeps its CI runner VI package configuration (icon editor, then Actor Framework). */
export const RUNNER_VIPC_CANDIDATES: readonly string[] = Object.freeze([
  path.join('.github', 'actions', 'apply-vipc', 'runner_dependencies.vipc'),
  path.join('Tooling', 'deployment', 'runner_dependencies.vipc'),
  'runner_dependencies.vipc',
]);
export const VIPM_TIMEOUT_SECONDS = 120;
const LOCK_POLL_MS = 200;
const MACHINE_REF = 'lba-machine';

/** `%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json`, or undefined when LOCALAPPDATA is not an absolute path. */
export function machineSbomPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = env.LOCALAPPDATA;
  if (typeof base !== 'string' || base === '' || !path.isAbsolute(base)) return undefined;
  return path.join(base, 'VITechnologies', 'ecosystem', 'sbom', 'machine.cdx.json');
}

export const ECOSYSTEM_FILING_DISPLAY_PATH = String.raw`%ProgramData%\VITechnologies\ecosystem\filing.json`;
export const ECOSYSTEM_INVENTORY_DISPLAY_PATH = String.raw`%ProgramData%\VITechnologies\ecosystem\sbom\inventory.cdx.json`;
export const ECOSYSTEM_RECEIPT_DISPLAY_PATH = String.raw`%ProgramData%\VITechnologies\ecosystem\receipts\detection.json`;
export const ECOSYSTEM_FILING_SCHEMA = 'ecosystem-filing@1';
export const ECOSYSTEM_RECEIPT_SCHEMA = 'ecosystem-filing-detection@1';
/** The refusal reasons the filing kit's receipt can record (ecosystem D-F4); only these are named in an LBA reason. */
export const ECOSYSTEM_REFUSAL_REASONS: readonly string[] = Object.freeze(['vipm-absent', 'vipm-not-pro', 'labview-absent', 'labview-activation-not-proven']);
/** Why the kit's receipt can say it did not write filing.json (#263); only these are named in an LBA reason. */
export const ECOSYSTEM_FILING_NOT_WRITTEN_REASONS: readonly string[] = Object.freeze(['no-plugins-copy-ready']);
const ECOSYSTEM_FILE_MAX_BYTES = 1024 * 1024;

export interface EcosystemInstallerFiles {
  readonly filing: string;
  readonly inventory: string;
  /** The kit's detection receipt, which says whether VIPM Pro and an activated LabVIEW 2025 Q3 64-bit were found (#259). */
  readonly receipt: string;
}

/**
 * What the ecosystem installer (svelderrainruiz/ecosystem#106) writes under %ProgramData%: filing.json, the inventory
 * SBOM and the detection receipt. Undefined when ProgramData is not an absolute path.
 */
export function ecosystemInstallerFiles(env: NodeJS.ProcessEnv = process.env): EcosystemInstallerFiles | undefined {
  const base = env.ProgramData ?? env.PROGRAMDATA;
  if (typeof base !== 'string' || base === '' || !path.isAbsolute(base)) return undefined;
  const root = path.join(base, 'VITechnologies', 'ecosystem');
  return {
    filing: path.join(root, 'filing.json'), inventory: path.join(root, 'sbom', 'inventory.cdx.json'),
    receipt: path.join(root, 'receipts', 'detection.json'),
  };
}

export type MachineSbomCheck = { readonly ok: true; readonly sha256: string } | { readonly ok: false; readonly refusal: string };

export class MachineSbomRefusal extends Error {
  // Issue filing recognizes it by name, without importing this module.
  override readonly name = 'MachineSbomRefusal';
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The CycloneDX 1.5 component type enumeration. */
const COMPONENT_TYPES: ReadonlySet<string> = new Set([
  'application', 'framework', 'library', 'container', 'platform', 'operating-system', 'device', 'device-driver', 'firmware',
  'file', 'machine-learning-model', 'data',
]);

const validComponent = (c: unknown): boolean => isObject(c) && typeof c.type === 'string' && COMPONENT_TYPES.has(c.type) && typeof c.name === 'string' && c.name !== '';

/** The minimal CycloneDX 1.5 structure LBA accepts, or the one-line reason it does not. */
export function cycloneDxProblem(document: unknown, requireComponents = true): string | undefined {
  if (!isObject(document)) return 'it is not a JSON object';
  if (document.bomFormat !== 'CycloneDX') return 'bomFormat is not CycloneDX';
  if (document.specVersion !== MACHINE_SBOM_SPEC_VERSION) return `specVersion is not ${MACHINE_SBOM_SPEC_VERSION}`;
  if (!isObject(document.metadata)) return 'it has no metadata object';
  if (document.serialNumber !== undefined && (typeof document.serialNumber !== 'string' || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(document.serialNumber))) {
    return 'serialNumber is not a urn:uuid';
  }
  if (document.components === undefined && !requireComponents) return undefined;
  if (!Array.isArray(document.components)) return 'it has no components array';
  const bad = document.components.findIndex((c) => !validComponent(c));
  if (bad >= 0) return `component ${bad} has no valid type or no name`;
  return undefined;
}

/**
 * Reads the machine SBOM now and returns its lowercase SHA-256, computed over the same bytes that were validated,
 * or a one-line refusal that names no local path or user name.
 */
export function checkMachineSbom(file: string | undefined): MachineSbomCheck {
  const refuse = (reason: string): MachineSbomCheck => ({ ok: false, refusal: `No valid machine SBOM: ${reason}.` });
  if (file === undefined) return refuse('%LOCALAPPDATA% is not set');
  let bytes: Buffer;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return refuse(`${MACHINE_SBOM_DISPLAY_PATH} is not a regular file`);
    if (stat.size > MACHINE_SBOM_MAX_BYTES) return refuse(`${MACHINE_SBOM_DISPLAY_PATH} is larger than 64 MiB`);
    bytes = readFileSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return refuse(code === 'ENOENT'
      ? `${MACHINE_SBOM_DISPLAY_PATH} does not exist; a capture Start with VIPM Pro writes it`
      : `${MACHINE_SBOM_DISPLAY_PATH} could not be read (${code ?? 'error'})`);
  }
  let document: unknown;
  try {
    document = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return refuse(`${MACHINE_SBOM_DISPLAY_PATH} is not JSON`);
  }
  const problem = cycloneDxProblem(document);
  if (problem) return refuse(`${MACHINE_SBOM_DISPLAY_PATH} is not a CycloneDX ${MACHINE_SBOM_SPEC_VERSION} document (${problem})`);
  return { ok: true, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The `machineSbom` dependency of fileWithConfirmation for one run. `record` is the `machineSbom` record that run's
 * capture Start wrote to capture-meta.json (carried into capture.json). At every call it refuses when the record is
 * missing, absent or malformed, when the file does not validate, and when the file's SHA-256 is not the recorded one
 * (a later Start rebuilt it, so the record is stale). Without a file argument it reads
 * %LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json; an explicit undefined refuses.
 */
export function machineSbomProvider(record: unknown, ...file: [] | [string | undefined]): () => Promise<{ readonly sha256: string }> {
  return async () => {
    const refuse = (reason: string): never => { throw new MachineSbomRefusal(`No valid machine SBOM: ${reason}.`); };
    if (!isObject(record)) return refuse('this run recorded no machine SBOM; start a new capture');
    if (record.status !== 'present') return refuse('this run\'s capture Start recorded the machine SBOM as absent');
    if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) return refuse('this run\'s machine SBOM record has no valid digest');
    const result = checkMachineSbom(file.length === 0 ? machineSbomPath() : file[0]);
    if (!result.ok) throw new MachineSbomRefusal(result.refusal);
    if (result.sha256 !== record.sha256) return refuse('the machine SBOM changed after this run\'s capture Start, so the run\'s record is stale; start a new capture');
    return { sha256: result.sha256 };
  };
}

/** The `machineSbom` record a finished run's capture Start wrote (`capture.json` `meta.machineSbom`), or undefined. */
export function readRecordedMachineSbom(runFolder: string): unknown {
  try {
    const record: unknown = JSON.parse(readFileSync(path.join(runFolder, 'capture.json'), 'utf8'));
    const meta = isObject(record) ? record.meta : undefined;
    return isObject(meta) ? meta.machineSbom : undefined;
  } catch {
    return undefined;
  }
}

export interface VipmRun {
  /** Exit code, or null when the process did not exit by itself (killed at the timeout, or could not start). */
  readonly code: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
}
export type VipmRunner = (args: readonly string[], timeoutMs: number) => Promise<VipmRun>;

/** Runs `command` without a shell, non-interactively, killed at the timeout (VIPM can hang after GUI use). */
export const vipmRunner = (command: string): VipmRunner => (args, timeoutMs) => new Promise((resolve) => {
  execFile(command, [...args], {
    // SIGKILL cannot be caught, so a CLI that handles SIGTERM and exits 0 is still reported as timed out.
    timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
    env: { ...process.env, VIPM_NONINTERACTIVE: '1' },
  }, (error, stdout) => {
    const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string }) | null;
    const timedOut = Boolean(failure && failure.killed && failure.signal);
    const code = !failure ? 0 : typeof failure.code === 'number' && !timedOut ? failure.code : null;
    resolve({ code, stdout, timedOut });
  });
});

/** The VIPM CLI from PATH. */
export const runVipm: VipmRunner = vipmRunner('vipm');

/** What capture Start records about the machine SBOM in capture-meta.json; never a path or user name. */
export interface MachineSbomRecord {
  readonly status: 'present' | 'absent';
  readonly generatedAt: string;
  readonly sha256?: string;
  readonly vipmEdition?: string;
  /** The exit code of the VIPM CLI call that failed; null when it was killed at the timeout or could not start. */
  readonly vipmExitCode?: number | null;
  readonly reason?: string;
}

export interface RegenerateMachineSbomOptions {
  readonly file: string | undefined;
  /** labviewBenchmarkActor.machineSbomCopies: absolute folders of the icon editor and Actor Framework copies. */
  readonly copies: unknown;
  /** The installer's filing.json, inventory SBOM and receipt (ecosystemInstallerFiles); undefined when %ProgramData% is not set. */
  readonly installer?: EcosystemInstallerFiles;
  /** Subject 5: the running LBA and the pinned DRS, or why they could not be read (the SBOM is then absent). */
  readonly subjects: readonly MachineSubject[] | string;
  readonly run?: VipmRunner;
  readonly now?: () => Date;
  readonly timeoutSeconds?: number;
  /** How long to wait for another window's rebuild; default the per-call VIPM timeout plus 30 s. */
  readonly lockWaitMs?: number;
}

const vipmFailure = (command: string, result: VipmRun): string => {
  if (result.timedOut || result.code === 124) return `${command} timed out`;
  if (result.code === 6) return `${command} refused: VIPM Pro is required (exit 6, entitlement error)`;
  if (result.code === null) return `${command} could not run (is the VIPM CLI on PATH?)`;
  return `${command} failed with exit code ${result.code}`;
};

/** A component the machine itself depends on, beside the plugins copies: the running LBA and the pinned DRS. */
export interface MachineSubject {
  readonly name: string;
  readonly version: string;
  readonly sha256?: string;
}

const emptyList = (value: unknown): boolean => value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/** The copies setting (or the installer's pluginsCopies, named by `source`) as unique absolute folders, or why it cannot be used. */
export function machineSbomCopies(value: unknown, source = 'labviewBenchmarkActor.machineSbomCopies'): readonly string[] | string {
  if (emptyList(value)) return `${source} lists no plugins copies`;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry))) {
    return `${source} must list absolute folders`;
  }
  const seen = new Set<string>();
  return (value as string[]).map((entry) => path.resolve(entry)).filter((entry) => {
    const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The copy's runner_dependencies.vipc: exactly one of RUNNER_VIPC_CANDIDATES must be a file. */
export function runnerVipc(copy: string): string | undefined {
  const found = runnerVipcFiles(copy);
  return found.length === 1 ? path.join(copy, found[0]) : undefined;
}

function runnerVipcFiles(copy: string): string[] {
  return RUNNER_VIPC_CANDIDATES.filter((relative) => {
    try {
      return statSync(path.join(copy, relative)).isFile();
    } catch {
      return false;
    }
  });
}

/** #250: why the copy has no usable runner_dependencies.vipc, naming only the copy's folder name; undefined when it has one. */
export function runnerVipcProblem(copy: string): string | undefined {
  const name = path.basename(copy);
  let folder = false;
  try {
    folder = statSync(copy).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) return `the copy ${name} is not an existing folder`;
  const found = runnerVipcFiles(copy);
  if (found.length === 1) return undefined;
  if (found.length > 1) return `the copy ${name} has more than one runner_dependencies.vipc (${found.join(', ')})`;
  const places = RUNNER_VIPC_CANDIDATES.map((relative) => path.dirname(relative)).filter((dir) => dir !== '.');
  return `the copy ${name} has no runner_dependencies.vipc (looked in ${places.join(', ')} and the copy root)`;
}

/**
 * Regenerates the machine SBOM, as every capture Start does. The previous file is removed first, so any failure leaves
 * the SBOM absent and filing refused; the capture itself is never held up by the result.
 */
export async function regenerateMachineSbom(options: RegenerateMachineSbomOptions): Promise<MachineSbomRecord> {
  const now = options.now ?? (() => new Date());
  const timeoutSeconds = options.timeoutSeconds ?? VIPM_TIMEOUT_SECONDS;
  const timeoutMs = (timeoutSeconds + 30) * 1000;
  const generatedAt = now().toISOString();
  const absent: Absent = (reason, extra = {}) => ({ status: 'absent', generatedAt, ...extra, reason });
  const file = options.file;
  if (file === undefined) return absent('%LOCALAPPDATA% is not set');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    return absent(`the machine SBOM folder could not be created (${(error as NodeJS.ErrnoException).code})`);
  }
  let lockName: string;
  try {
    lockName = machineSbomLockName(file);
  } catch (error) {
    return absent(`the machine SBOM folder could not be resolved (${(error as NodeJS.ErrnoException).code})`);
  }
  // Every VS Code window on this machine shares the file, so delete, generate, publish and hash run while this process
  // listens on a named pipe (Windows) or abstract socket (Linux) derived from the file. Listening is exclusive and the
  // OS releases it when the process ends, so a crash leaves no lock to recover and no process can take another's.
  const deadline = Date.now() + (options.lockWaitMs ?? timeoutMs);
  let lock: Server;
  for (;;) {
    lock = createServer();
    const code = await new Promise<string | undefined>((resolve) => {
      const failed = (error: NodeJS.ErrnoException): void => resolve(error.code);
      lock.once('error', failed);
      lock.listen(lockName, () => {
        lock.off('error', failed);
        resolve(undefined);
      });
    });
    if (code === undefined) break;
    if (code !== 'EADDRINUSE') return absent(`the machine SBOM lock could not be taken (${code})`);
    if (Date.now() >= deadline) return absent('another capture Start is still rebuilding the machine SBOM');
    await delay(LOCK_POLL_MS);
  }
  try {
    return await rebuildMachineSbom(file, options, timeoutSeconds, timeoutMs, generatedAt, absent);
  } finally {
    lock.close();
  }
}

/**
 * The cross-process lock for one machine SBOM file: a Windows named pipe, or a Linux abstract socket. It is derived from
 * the canonical path of the existing folder, so every spelling of it (case, 8.3 name, junction or symlink) shares one
 * lock. Throws when the folder cannot be resolved.
 */
export function machineSbomLockName(file: string): string {
  const canonical = path.join(realpathSync.native(path.dirname(file)), path.basename(file));
  const id = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\?\\pipe\\lba-machine-sbom-${id}` : `\0lba-machine-sbom-${id}`;
}

type Absent = (reason: string, extra?: Partial<MachineSbomRecord>) => MachineSbomRecord;

/** A small installer file as bytes, or undefined when it does not exist; throws a path-free reason otherwise. */
function readInstallerFile(file: string, display: string, maxBytes: number): Buffer | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new MachineSbomRefusal(`${display} is not a regular file`);
    if (stat.size > maxBytes) throw new MachineSbomRefusal(`${display} is larger than ${maxBytes / (1024 * 1024)} MiB`);
    return readFileSync(file);
  } catch (error) {
    if (error instanceof MachineSbomRefusal) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw new MachineSbomRefusal(`${display} could not be read (${code ?? 'error'})`);
  }
}

const parseJson = (bytes: Buffer, display: string): unknown => {
  try {
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new MachineSbomRefusal(`${display} is not JSON`);
  }
};

/** The plugins copies: the setting when it lists any, otherwise the installer's filing.json pluginsCopies. */
function resolveCopies(setting: unknown, installer: RegenerateMachineSbomOptions['installer']): readonly string[] | string {
  if (!emptyList(setting)) return machineSbomCopies(setting);
  const none = `labviewBenchmarkActor.machineSbomCopies lists no plugins copies and ${ECOSYSTEM_FILING_DISPLAY_PATH}`;
  if (installer === undefined) return `${none} cannot be found (%ProgramData% is not set)`;
  try {
    const bytes = readInstallerFile(installer.filing, ECOSYSTEM_FILING_DISPLAY_PATH, ECOSYSTEM_FILE_MAX_BYTES);
    if (bytes === undefined) return `${none} does not exist`;
    const filing = parseJson(bytes, ECOSYSTEM_FILING_DISPLAY_PATH);
    if (!isObject(filing) || filing.schema !== ECOSYSTEM_FILING_SCHEMA) {
      return `${ECOSYSTEM_FILING_DISPLAY_PATH} is not an ${ECOSYSTEM_FILING_SCHEMA} document`;
    }
    return machineSbomCopies(filing.pluginsCopies, `${ECOSYSTEM_FILING_DISPLAY_PATH} pluginsCopies`);
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * The installer inventory (subjects 2-4), or a path-free reason the SBOM is absent. A missing inventory is that reason
 * when `required` (the copies came from filing.json) and undefined otherwise. An inventory that exists but cannot be
 * read or does not validate is always a reason.
 */
function readInventory(installer: RegenerateMachineSbomOptions['installer'], required: boolean): Record<string, unknown> | undefined | string {
  if (installer === undefined) return undefined;
  try {
    const bytes = readInstallerFile(installer.inventory, ECOSYSTEM_INVENTORY_DISPLAY_PATH, MACHINE_SBOM_MAX_BYTES);
    if (bytes === undefined) {
      return required ? `${ECOSYSTEM_INVENTORY_DISPLAY_PATH} does not exist; install the ecosystem kit` : undefined;
    }
    const bom = parseJson(bytes, ECOSYSTEM_INVENTORY_DISPLAY_PATH);
    const problem = cycloneDxProblem(bom);
    if (problem) return `${ECOSYSTEM_INVENTORY_DISPLAY_PATH} is not a CycloneDX ${MACHINE_SBOM_SPEC_VERSION} document (${problem})`;
    const product = (bom as { metadata: Record<string, unknown> }).metadata.component;
    if (product !== undefined && !validComponent(product)) {
      return `${ECOSYSTEM_INVENTORY_DISPLAY_PATH} is not a CycloneDX ${MACHINE_SBOM_SPEC_VERSION} document (metadata.component has no valid type or no name)`;
    }
    return bom as Record<string, unknown>;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * #259: whenever the SBOM uses the installer's files, the kit's receipt must say that it found every prerequisite (VIPM
 * Pro, activated; LabVIEW 2025 Q3 64-bit, its activation proven). Undefined when it does; otherwise a path-free reason
 * naming the kit's known refusal reasons. The kit still writes filing.json and the inventory when it refuses (D-F4).
 * #263: when the copies came from filing.json, the receipt must also record `filingJson.state` `current`. With no plugins
 * copy ready, the kit keeps the previous filing.json and records `not-written`, so those copies are not the ones it checked.
 */
function receiptRefusal(installer: EcosystemInstallerFiles, copiesFromFiling: boolean): string | undefined {
  try {
    const bytes = readInstallerFile(installer.receipt, ECOSYSTEM_RECEIPT_DISPLAY_PATH, ECOSYSTEM_FILE_MAX_BYTES);
    if (bytes === undefined) return `${ECOSYSTEM_RECEIPT_DISPLAY_PATH} does not exist; install the ecosystem kit`;
    const receipt = parseJson(bytes, ECOSYSTEM_RECEIPT_DISPLAY_PATH);
    if (!isObject(receipt) || receipt.schema !== ECOSYSTEM_RECEIPT_SCHEMA) {
      return `${ECOSYSTEM_RECEIPT_DISPLAY_PATH} is not an ${ECOSYSTEM_RECEIPT_SCHEMA} document`;
    }
    const capabilities = isObject(receipt.capabilities) ? receipt.capabilities : {};
    const recorded = Array.isArray(capabilities.refusalReasons) ? capabilities.refusalReasons : undefined;
    // The kit writes prerequisitesMet = not refusalReasons, so a met receipt always has an empty list; anything else refuses.
    if (capabilities.prerequisitesMet !== true || recorded?.length !== 0) {
      const named = ECOSYSTEM_REFUSAL_REASONS.filter((reason) => recorded?.includes(reason));
      return named.length > 0 ? `the filing kit found: ${named.join(', ')}`
        : `${ECOSYSTEM_RECEIPT_DISPLAY_PATH} does not record that the filing kit's prerequisites are met`;
    }
    if (!copiesFromFiling) return undefined;
    const filingJson = isObject(receipt.filingJson) ? receipt.filingJson : {};
    if (filingJson.state === 'current') return undefined;
    if (filingJson.state !== 'not-written') return `${ECOSYSTEM_RECEIPT_DISPLAY_PATH} does not record that the filing kit wrote filing.json`;
    const why = ECOSYSTEM_FILING_NOT_WRITTEN_REASONS.find((reason) => reason === filingJson.reason);
    return `${ECOSYSTEM_RECEIPT_DISPLAY_PATH} records that the filing kit did not write filing.json${why ? ` (${why})` : ''}`;
  } catch (error) {
    return (error as Error).message;
  }
}

const SUBJECT_SHA256 = /^[0-9a-f]{64}$/;

/** Subject 5 as CycloneDX components the machine depends on, or why a subject is invalid. */
function subjectComponents(subjects: readonly MachineSubject[] | string, taken: ReadonlySet<string>): Record<string, unknown>[] | string {
  if (typeof subjects === 'string') return subjects;
  const used = new Set(taken);
  const components: Record<string, unknown>[] = [];
  for (const subject of subjects) {
    if (typeof subject.name !== 'string' || subject.name === '' || typeof subject.version !== 'string' || subject.version === '') {
      return 'an LBA or DRS subject has no name or version';
    }
    if (subject.sha256 !== undefined && !SUBJECT_SHA256.test(subject.sha256)) return `the ${subject.name} digest is not a lowercase SHA-256`;
    let ref = `lba-subject:${subject.name}`;
    for (let n = 2; used.has(ref); n += 1) ref = `lba-subject-${n}:${subject.name}`;
    used.add(ref);
    components.push({
      'bom-ref': ref, type: 'application', name: subject.name, version: subject.version,
      ...(subject.sha256 ? { hashes: [{ alg: 'SHA-256', content: subject.sha256 }] } : {}),
    });
  }
  return components;
}

async function rebuildMachineSbom(file: string, options: RegenerateMachineSbomOptions, timeoutSeconds: number, timeoutMs: number,
  generatedAt: string, absent: Absent): Promise<MachineSbomRecord> {
  const run = options.run ?? runVipm;
  const work = path.join(path.dirname(file), `work-${randomUUID()}`);
  try {
    rmSync(file, { force: true });
  } catch {
    try {
      writeFileSync(file, '');
    } catch {
      // Both failed: the check below still refuses any document that does not validate.
    }
    return absent('the previous machine SBOM could not be removed');
  }
  const installerCopies = emptyList(options.copies);
  const copies = resolveCopies(options.copies, options.installer);
  if (typeof copies === 'string') return absent(copies);
  const inventory = readInventory(options.installer, installerCopies);
  if (typeof inventory === 'string') return absent(inventory);
  if (options.installer !== undefined && (installerCopies || inventory !== undefined)) {
    const refused = receiptRefusal(options.installer, installerCopies);
    if (refused !== undefined) return absent(refused);
  }
  if (typeof options.subjects === 'string') return absent(options.subjects);
  const inputs: { name: string; vipc: string }[] = [];
  for (const copy of copies) {
    const vipc = runnerVipc(copy);
    if (!vipc) return absent(runnerVipcProblem(copy) ?? `the copy ${path.basename(copy)} has no single runner_dependencies.vipc`);
    // VIPM derives the product's bom-ref from --product-name, so copies in folders of the same name get -2, -3, ...
    const base = path.basename(copy);
    let name = base;
    for (let n = 2; inputs.some((input) => input.name.toLowerCase() === name.toLowerCase()); n += 1) name = `${base}-${n}`;
    inputs.push({ name, vipc });
  }

  const about = await run(['--json', 'about'], timeoutMs);
  if (about.code !== 0) return absent(vipmFailure('vipm --json about', about), { vipmExitCode: about.code });
  let edition: string | undefined;
  try {
    const parsed: unknown = JSON.parse(about.stdout);
    edition = isObject(parsed) && typeof parsed.edition === 'string' ? parsed.edition : undefined;
  } catch {
    edition = undefined;
  }
  if (edition === undefined) return absent('vipm --json about did not report an edition');
  if (!/^pro/i.test(edition)) return absent(`VIPM ${edition} edition: VIPM Pro is required`, { vipmEdition: edition });

  try {
    mkdirSync(work, { recursive: true });
    const parts: { name: string; bom: Record<string, unknown> }[] = [];
    for (const [index, input] of inputs.entries()) {
      const output = path.join(work, `copy-${index}.cdx.json`);
      const result = await run([
        'sbom', input.vipc, '--format', 'cyclonedx', '--schema-version', MACHINE_SBOM_SPEC_VERSION,
        '--product-name', input.name, '--output', output, '--timeout', String(timeoutSeconds),
      ], timeoutMs);
      if (result.code !== 0) return absent(vipmFailure(`vipm sbom for ${input.name}`, result), { vipmEdition: edition, vipmExitCode: result.code });
      let bom: unknown;
      try {
        bom = JSON.parse(readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        return absent(`vipm sbom for ${input.name} wrote no readable JSON`, { vipmEdition: edition });
      }
      const problem = cycloneDxProblem(bom, false);
      if (problem) return absent(`vipm sbom for ${input.name} wrote no CycloneDX ${MACHINE_SBOM_SPEC_VERSION} document (${problem})`, { vipmEdition: edition });
      parts.push({ name: input.name, bom: bom as Record<string, unknown> });
    }
    if (inventory !== undefined) parts.push({ name: 'ecosystem-inventory', bom: inventory });
    const combined = combineCycloneDx(parts, generatedAt, `urn:uuid:${randomUUID()}`);
    const components = combined.components as Record<string, unknown>[];
    const subjects = subjectComponents(options.subjects, new Set(components.map((c) => String(c['bom-ref']))));
    if (typeof subjects === 'string') return absent(subjects, { vipmEdition: edition });
    components.push(...subjects);
    (combined.dependencies as { dependsOn: string[] }[])[0].dependsOn.push(...subjects.map((c) => String(c['bom-ref'])));
    const staged = path.join(work, 'machine.cdx.json');
    writeFileSync(staged, `${JSON.stringify(combined, null, 2)}\n`);
    renameSync(staged, file);
  } catch (error) {
    return absent(`the machine SBOM could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`, { vipmEdition: edition });
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      // A leftover work folder holds only per-copy documents; the next Start uses a new one.
    }
  }
  const check = checkMachineSbom(file);
  if (!check.ok) return absent(check.refusal.replace(/^No valid machine SBOM: |\.$/g, ''), { vipmEdition: edition });
  return { status: 'present', generatedAt, sha256: check.sha256, vipmEdition: edition };
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (isObject(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
  : v));

/**
 * One CycloneDX 1.5 document from the per-copy documents the VIPM CLI wrote: each copy's product becomes a component
 * the machine depends on, identical packages are listed once, and a bom-ref two copies use for different content is
 * renamed in the later copy so every bom-ref stays unique.
 */
export function combineCycloneDx(parts: readonly { readonly name: string; readonly bom: Record<string, unknown> }[], timestamp: string, serialNumber: string): Record<string, unknown> {
  const components: Record<string, unknown>[] = [];
  const byRef = new Map<string, string>();
  // A renamed bom-ref per (original bom-ref, content), so a later copy with the same package reuses it.
  const renamedByContent = new Map<string, string>();
  const anonymous = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  const toolComponents: unknown[] = [];
  const legacyTools: unknown[] = [];
  const rootDependsOn: string[] = [];
  const add = (component: Record<string, unknown>, rename: Map<string, string>, prefix: string, distinct = false): string | undefined => {
    const ref = typeof component['bom-ref'] === 'string' ? component['bom-ref'] : undefined;
    if (ref === undefined) {
      const key = canonical(component);
      if (!anonymous.has(key)) {
        anonymous.add(key);
        components.push(component);
      }
      return undefined;
    }
    const content = canonical(component);
    const existing = byRef.get(ref);
    if (existing === undefined || (!distinct && existing === content)) {
      if (existing === undefined) {
        byRef.set(ref, content);
        components.push(component);
      }
      rename.set(ref, ref);
      return ref;
    }
    const key = `${ref}\0${content}`;
    const reused = distinct ? undefined : renamedByContent.get(key);
    if (reused !== undefined) {
      rename.set(ref, reused);
      return reused;
    }
    let renamed = `${prefix}:${ref}`;
    for (let n = 2; byRef.has(renamed); n += 1) renamed = `${prefix}-${n}:${ref}`;
    byRef.set(renamed, content);
    if (!distinct) renamedByContent.set(key, renamed);
    components.push({ ...component, 'bom-ref': renamed });
    rename.set(ref, renamed);
    return renamed;
  };
  for (const [index, part] of parts.entries()) {
    const rename = new Map<string, string>();
    const prefix = `copy-${index}`;
    const metadata = isObject(part.bom.metadata) ? part.bom.metadata : {};
    const product: Record<string, unknown> = isObject(metadata.component)
      ? { ...metadata.component }
      : { type: 'application', name: part.name };
    if (typeof product['bom-ref'] !== 'string') product['bom-ref'] = `${prefix}:${part.name}`;
    // Each copy's product stays its own component, so its dependency row is never merged with another copy's.
    const productRef = add(product, rename, prefix, true);
    if (productRef) rootDependsOn.push(productRef);
    for (const component of Array.isArray(part.bom.components) ? part.bom.components : []) {
      if (isObject(component)) add(component, rename, prefix);
    }
    const tools = metadata.tools;
    if (Array.isArray(tools)) legacyTools.push(...tools);
    else if (isObject(tools) && Array.isArray(tools.components)) toolComponents.push(...tools.components);
    for (const dependency of Array.isArray(part.bom.dependencies) ? part.bom.dependencies : []) {
      if (!isObject(dependency) || typeof dependency.ref !== 'string') continue;
      const ref = rename.get(dependency.ref) ?? dependency.ref;
      const set = dependencies.get(ref) ?? new Set<string>();
      for (const on of Array.isArray(dependency.dependsOn) ? dependency.dependsOn : []) {
        if (typeof on === 'string') set.add(rename.get(on) ?? on);
      }
      dependencies.set(ref, set);
    }
  }
  const unique = (items: unknown[]): unknown[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = canonical(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const tools = { components: unique([...toolComponents, ...legacyTools.map((tool) => (isObject(tool)
    ? { type: 'application', name: String(tool.name ?? 'unknown'), ...(tool.version ? { version: tool.version } : {}), ...(tool.vendor ? { publisher: tool.vendor } : {}) }
    : tool))]) };
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.5.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: MACHINE_SBOM_SPEC_VERSION,
    serialNumber,
    version: 1,
    metadata: {
      timestamp,
      tools,
      component: { 'bom-ref': MACHINE_REF, type: 'platform', name: 'LBA machine' },
    },
    components,
    dependencies: [
      { ref: MACHINE_REF, dependsOn: rootDependsOn },
      ...[...dependencies].map(([ref, on]) => ({ ref, dependsOn: [...on] })),
    ],
  };
}
