import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { readZipEntries } from './zip.cjs';

const repository = 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station';
const requiredFiles = [
  'diadem-support.json',
  'diadem-support.schema.json',
  'diadem/launch.vbs',
  'diadem/review.vbs',
  'diadem/requirements.vbs',
  'tools/diadem-registration.ps1',
  'tools/drs-entry.mjs',
  'tools/drs-entry.ps1',
  'tools/open-review.ps1',
  'tools/open-requirements.ps1',
  'src/diadem-support.mjs',
];
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
type ArchiveReader = (bytes: Buffer) => ReadonlyMap<string, Buffer>;
const readDrsArchive: ArchiveReader = (bytes) => readZipEntries(bytes, { regularFilesOnly: true });

interface DrsPin {
  repository: string;
  version: string;
  archive: string;
  sha256: string;
}

function refuse(reason: string, cause?: Error): Error {
  return new Error(`${reason} Reinstall LabVIEW Benchmark Actor from its published VSIX; for a changed cached station, remove only its package from the drs-packages cache before retrying.`, { cause });
}

function portableName(name: string): boolean {
  return name.length > 0 && !/[^\w.-]/.test(name) && !name.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isPin(pin: unknown): pin is DrsPin {
  return !!pin && typeof pin === 'object'
    && 'repository' in pin && pin.repository === repository
    && 'version' in pin && typeof pin.version === 'string' && pin.version !== 'v0.0.0'
    && /^v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}$/.test(pin.version)
    && 'archive' in pin && typeof pin.archive === 'string' && portableName(pin.archive)
    && 'sha256' in pin && typeof pin.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(pin.sha256);
}

/** The pinned DRS version and archive SHA-256 from drs-pin.json, without opening the archive; throws when the pin is invalid. */
export async function readDrsPinIdentity(packageDirectory: string): Promise<{ readonly version: string; readonly sha256: string }> {
  const pin: unknown = JSON.parse((await readPackageFile(join(packageDirectory, 'drs-pin.json'), 'DRS pin')).toString('utf8'));
  if (!isPin(pin)) throw refuse('The DRS pin is invalid.');
  if (pin.archive !== `diadem-reviewer-station-${pin.version}.zip`) {
    throw refuse('The DRS archive name does not match the pinned release version.');
  }
  return { version: pin.version, sha256: pin.sha256.toLowerCase() };
}

async function readPackageFile(path: string, label: string): Promise<Buffer> {
  try {
    if ((await lstat(path)).isFile()) return await readFile(path);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    throw refuse(`Cannot read the ${label}.`, error);
  }
  throw refuse(`The ${label} is not a regular file.`);
}

async function resolvePackagePath(path: string, label: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    throw refuse(`Cannot find the ${label}.`, error);
  }
}

// Decode only after the archive digest matches; the DRS release contract permits regular files only.
async function readPinnedArchive(
  pinPath: string,
  archivePath?: string,
  readArchive: ArchiveReader = readDrsArchive,
): Promise<{ pin: DrsPin; entries: ReadonlyMap<string, Buffer> }> {
  const pinBytes = await readPackageFile(pinPath, 'DRS pin');
  let pin: unknown;
  try {
    pin = JSON.parse(pinBytes.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw refuse('The DRS pin is not valid JSON.', error);
  }
  if (!isPin(pin)) throw refuse('The DRS pin has invalid release metadata.');
  archivePath ??= join(dirname(pinPath), pin.archive);
  if (basename(archivePath) !== pin.archive) throw refuse('The DRS pin names a different archive.');
  if (pin.archive !== `diadem-reviewer-station-${pin.version}.zip`) {
    throw refuse('The DRS archive name does not match the pinned release version.');
  }

  const archive = await readPackageFile(archivePath, 'DRS archive');
  if (sha256(archive) !== pin.sha256.toLowerCase()) throw refuse('The DRS archive does not match its SHA-256 pin.');

  let entries: ReadonlyMap<string, Buffer>;
  try {
    entries = readArchive(archive);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw refuse('Cannot read the pinned DRS archive.', error);
  }
  if (requiredFiles.some((file) => !entries.has(file))) {
    throw refuse('The pinned DRS archive is missing a required station file.');
  }
  const names = new Set<string>();
  for (const file of entries.keys()) {
    if (!file.split('/').every(portableName)) throw refuse('The pinned DRS archive has a nonportable station file name.');
    const folded = file.toLowerCase();
    if (names.has(folded)) throw refuse('The pinned DRS archive has case-colliding station file names.');
    names.add(folded);
  }
  return { pin, entries };
}

async function verifyInstalledFiles(entries: ReadonlyMap<string, Buffer>, installationRoot: string): Promise<string> {
  const root = await resolvePackagePath(installationRoot, 'installed DRS package');
  const directories = new Set<string>();
  for (const file of entries.keys()) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'));
  }
  async function verifyTree(directory: string, prefix = ''): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory() && directories.has(file)) {
        await verifyTree(join(directory, entry.name), file);
      } else if (!entry.isFile() || !entries.has(file)) {
        throw refuse('The installed DRS package contains an unpinned entry.');
      }
    }
  }
  await verifyTree(root);
  for (const [file, content] of entries) {
    const expected = join(root, ...file.split('/'));
    const actual = await resolvePackagePath(expected, `installed DRS file ${file}`);
    if (relative(expected, actual)) throw refuse(`Installed DRS file ${file} resolves to a different path.`);
    if (!(await readPackageFile(actual, `installed DRS file ${file}`)).equals(content)) {
      throw refuse(`Installed DRS file ${file} does not match the pinned archive.`);
    }
  }
  return root;
}

export async function verifyDrsInstallation(
  pinPath: string,
  archivePath: string,
  installationRoot: string,
  readArchive: ArchiveReader = readDrsArchive,
): Promise<{ pin: DrsPin; installationRoot: string }> {
  const { pin, entries } = await readPinnedArchive(pinPath, archivePath, readArchive);
  const root = await verifyInstalledFiles(entries, installationRoot);
  return { pin, installationRoot: root };
}

async function installationExists(root: string): Promise<boolean> {
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw refuse('The installed DRS package is not a regular directory.');
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function installPinnedDrs(
  packageDirectory: string,
  cacheDirectory: string,
): Promise<{ pin: DrsPin; installationRoot: string }> {
  const { pin, entries } = await readPinnedArchive(join(packageDirectory, 'drs-pin.json'));
  const target = join(cacheDirectory, `${pin.version}-${pin.sha256.toLowerCase()}`);
  if (!await installationExists(target)) {
    await mkdir(cacheDirectory, { recursive: true });
    const temporary = await mkdtemp(join(cacheDirectory, '.drs-install-'));
    try {
      for (const [file, bytes] of entries) {
        const destination = join(temporary, ...file.split('/'));
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes, { flag: 'wx' });
      }
      await verifyInstalledFiles(entries, temporary);
      try {
        await rename(temporary, target);
      } catch (error) {
        if (!(hasCode(error, 'EEXIST') || hasCode(error, 'ENOTEMPTY') || hasCode(error, 'EPERM'))
          || !await installationExists(target)) throw error;
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  return { pin, installationRoot: await verifyInstalledFiles(entries, target) };
}
