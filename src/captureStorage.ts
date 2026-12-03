// LBA-REQ-108 (#3 slice 1): where captures are written, and the guard that runs before any capture process starts.
import { mkdirSync, openSync, closeSync, unlinkSync, statSync, statfsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

export const CAPTURE_STORAGE_ROOT_SETTING = 'labviewBenchmarkActor.captureStorageRoot';
export const CAPTURE_MIN_FREE_SETTING = 'labviewBenchmarkActor.captureMinFreeGiB';
export const DEFAULT_CAPTURE_MIN_FREE_GIB = 50;
const GIB = 1024 ** 3;

export interface CaptureStorage {
  /** The directory the guard checks: the configured root, or the extension's global storage when unset. */
  root: string;
  /** `<root>/captures`, which holds every `run-<uuid>` folder. */
  capturesDir: string;
  configured: boolean;
}

export interface CaptureStorageCheck {
  /** null when the minimum is 0 and the drive cannot report its free space. */
  freeBytes: number | null;
  minFreeBytes: number;
}

export interface CaptureStorageProbe {
  /** 'missing' only when the path does not exist; any other failure (such as EACCES) is thrown. */
  kind(dir: string): 'dir' | 'missing' | 'other';
  ensureDir(dir: string): void;
  /** Creates and removes one file in `dir`; throws when the directory cannot be written. */
  probeWrite(dir: string): void;
  freeBytes(dir: string): number;
}

export const nodeCaptureStorageProbe: CaptureStorageProbe = {
  kind(dir) {
    try {
      return statSync(dir).isDirectory() ? 'dir' : 'other';
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
      throw error;
    }
  },
  ensureDir(dir) {
    mkdirSync(dir, { recursive: true });
  },
  probeWrite(dir) {
    // fs.access(W_OK) ignores Windows ACLs, so the only honest test is to create a file.
    const file = path.join(dir, `.lba-write-probe-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
    closeSync(openSync(file, 'wx'));
    unlinkSync(file);
  },
  freeBytes(dir) {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  },
};

/** Empty (or unset) means today's location (`<globalStorage>/captures`); otherwise an absolute path. `paths` is the
 *  host's path rules (Node picks them from the real OS). On Windows a bare drive such as `D:` is read as that drive's
 *  root, and a rooted path without a drive (`\lba-captures`) is refused because it would follow the current drive. Any
 *  other type is refused, so a malformed setting never sends captures to the system drive. */
export function resolveCaptureStorage(configured: unknown, globalStorageDir: string, paths: path.PlatformPath = path): CaptureStorage {
  if (configured !== undefined && typeof configured !== 'string') {
    throw new Error(`${CAPTURE_STORAGE_ROOT_SETTING} must be a path in quotes, or empty for the extension's global storage (got ${JSON.stringify(configured)}).`);
  }
  let text = (configured ?? '').trim();
  if (!text) {
    return { root: globalStorageDir, capturesDir: paths.join(globalStorageDir, 'captures'), configured: false };
  }
  const windows = paths.sep === '\\';
  if (windows && /^[A-Za-z]:$/.test(text)) text += '\\';
  if (!paths.isAbsolute(text)) {
    throw new Error(`${CAPTURE_STORAGE_ROOT_SETTING} must be an absolute path such as D:\\lba-captures (got "${text}").`);
  }
  if (windows && !/^[A-Za-z]:[\\/]/.test(text) && !/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(text)) {
    throw new Error(`${CAPTURE_STORAGE_ROOT_SETTING} must name its drive, such as D:\\lba-captures, or a share, such as \\\\server\\share\\lba-captures; "${text}" would follow the current drive.`);
  }
  return { root: text, capturesDir: paths.join(text, 'captures'), configured: true };
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error));
}

export function captureMinFreeBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${CAPTURE_MIN_FREE_SETTING} must be a number of GiB, 0 or more (got ${JSON.stringify(value)}).`);
  }
  return value * GIB;
}

function gib(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

/** Refuses (throws) when the root is missing, not a directory, not writable, or has less free space than the minimum.
 *  A configured root is never created, so an unplugged drive is reported instead of being replaced by a new folder. */
export function preflightCaptureStorage(
  storage: CaptureStorage,
  minFreeGiB: unknown,
  probe: CaptureStorageProbe = nodeCaptureStorageProbe,
): CaptureStorageCheck {
  const minFreeBytes = captureMinFreeBytes(minFreeGiB);
  const where = storage.configured ? `Capture storage root ${storage.root}` : `The extension's capture storage ${storage.root}`;
  if (!storage.configured) probe.ensureDir(storage.root);
  let kind: ReturnType<CaptureStorageProbe['kind']>;
  try {
    kind = probe.kind(storage.root);
  } catch (error) {
    throw new Error(`${where} cannot be checked (${errorCode(error)}). Make sure you can open that folder, or choose another in ${CAPTURE_STORAGE_ROOT_SETTING}.`);
  }
  if (kind === 'missing') {
    throw new Error(`${where} does not exist. Create it, reconnect its drive, or clear ${CAPTURE_STORAGE_ROOT_SETTING} to use the extension's global storage.`);
  }
  if (kind === 'other') {
    throw new Error(`${where} is not a directory. Set ${CAPTURE_STORAGE_ROOT_SETTING} to a folder.`);
  }
  try {
    probe.probeWrite(storage.root);
  } catch (error) {
    throw new Error(`${where} is not writable (${errorCode(error)}). Choose a folder you can write to in ${CAPTURE_STORAGE_ROOT_SETTING}.`);
  }
  if (minFreeBytes === 0) {
    // The space check is off, so a drive that cannot report its free space is still usable.
    let freeBytes: number | null = null;
    try {
      freeBytes = probe.freeBytes(storage.root);
    } catch {
      freeBytes = null;
    }
    return { freeBytes, minFreeBytes };
  }
  const freeBytes = probe.freeBytes(storage.root);
  if (freeBytes < minFreeBytes) {
    throw new Error(
      `${where} has ${gib(freeBytes)} GiB free, less than ${CAPTURE_MIN_FREE_SETTING} (${gib(minFreeBytes)} GiB). Free space on that drive, choose another root, or lower the setting.`,
    );
  }
  return { freeBytes, minFreeBytes };
}
