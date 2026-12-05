import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { readZipEntries } from './zip.cjs';

const repository = 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station';
const requiredFiles = ['diadem-support.json', 'tools/open-review.ps1', 'tools/open-requirements.ps1'];
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface DrsPin {
  repository: string;
  version: string;
  archive: string;
  sha256: string;
}

function refuse(reason: string, cause?: Error): Error {
  return new Error(`${reason} Reinstall LabVIEW Benchmark Actor from its published VSIX.`, { cause });
}

function portableName(name: string): boolean {
  return name.length > 0 && !/[^\w.-]/.test(name) && !name.endsWith('.');
}

function isPin(pin: unknown): pin is DrsPin {
  return !!pin && typeof pin === 'object'
    && 'repository' in pin && pin.repository === repository
    && 'version' in pin && typeof pin.version === 'string' && pin.version !== 'v0.0.0'
    && /^v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}$/.test(pin.version)
    && 'archive' in pin && typeof pin.archive === 'string' && portableName(pin.archive)
    && 'sha256' in pin && typeof pin.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(pin.sha256);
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
export async function verifyDrsInstallation(
  pinPath: string,
  archivePath: string,
  installationRoot: string,
  readArchive: (bytes: Buffer) => ReadonlyMap<string, Buffer> =
    (bytes) => readZipEntries(bytes, { regularFilesOnly: true }),
): Promise<{ pin: DrsPin; installationRoot: string }> {
  const pinBytes = await readPackageFile(pinPath, 'DRS pin');
  let pin: unknown;
  try {
    pin = JSON.parse(pinBytes.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw refuse('The DRS pin is not valid JSON.', error);
  }
  if (!isPin(pin)) throw refuse('The DRS pin has invalid release metadata.');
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

  const root = await resolvePackagePath(installationRoot, 'installed DRS package');
  for (const [file, content] of entries) {
    const parts = file.split('/');
    if (!parts.every(portableName)) throw refuse('The pinned DRS archive has a nonportable station file name.');
    const expected = join(root, ...parts);
    const actual = await resolvePackagePath(expected, `installed DRS file ${file}`);
    if (relative(expected, actual)) throw refuse(`Installed DRS file ${file} resolves to a different path.`);
    if (!(await readPackageFile(actual, `installed DRS file ${file}`)).equals(content)) {
      throw refuse(`Installed DRS file ${file} does not match the pinned archive.`);
    }
  }
  return { pin, installationRoot: root };
}
