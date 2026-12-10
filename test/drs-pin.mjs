import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import yazl from 'yazl';
import { readZipEntries } from '../scripts/verify-vsix-links.mjs';

const { installPinnedDrs, readDrsPinIdentity, verifyDrsInstallation } = createRequire(import.meta.url)('../out/drsPin.js');
const dir = await mkdtemp(path.join(os.tmpdir(), 'lba-drs-pin-'));
try {
  const root = path.join(dir, 'station');
  const archiveName = 'diadem-reviewer-station-v0.1.0.zip';
  const archivePath = path.join(dir, archiveName);
  const pinPath = path.join(dir, 'drs-pin.json');
  const review = 'tools/open-review.ps1';
  const detector = 'src/diadem-support.mjs';
  const converter = 'lib/convert.mjs';
  const files = new Map([
    ['diadem-support.json', Buffer.from('{}')],
    ['diadem-support.schema.json', Buffer.from('{}')],
    ['diadem/launch.vbs', Buffer.from("' Package test only")],
    ['diadem/review.vbs', Buffer.from("' Package test only")],
    ['diadem/requirements.vbs', Buffer.from("' Package test only")],
    ['tools/diadem-registration.ps1', Buffer.from('# Package test only')],
    ['tools/drs-entry.mjs', Buffer.from('// Package test only')],
    ['tools/drs-entry.ps1', Buffer.from('# Package test only')],
    [review, Buffer.from('# Package test only')],
    ['tools/open-requirements.ps1', Buffer.from('# Package test only')],
    [detector, Buffer.from('export const fixture = true;')],
    [converter, Buffer.from('export const fixture = true;')],
  ]);
  const zip = new yazl.ZipFile();
  for (const [file, bytes] of files) {
    zip.addBuffer(bytes, file);
    const installed = path.join(root, file);
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(installed, bytes);
  }
  zip.end();
  const archive = await buffer(zip.outputStream);
  const pin = {
    repository: 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station',
    version: 'v0.1.0',
    archive: archiveName,
    sha256: createHash('sha256').update(archive).digest('hex'),
  };
  const writePin = (value = pin) => writeFile(pinPath, JSON.stringify(value));
  let reads = 0;
  const verify = () => verifyDrsInstallation(pinPath, archivePath, root, (bytes) => {
    reads += 1;
    return readZipEntries(bytes);
  });
  await writeFile(archivePath, archive);
  await writePin();
  assert.deepEqual(await verify(), { pin, installationRoot: await realpath(root) });
  assert.deepEqual(await verifyDrsInstallation(pinPath, archivePath, root), { pin, installationRoot: await realpath(root) });
  for (const missing of [detector, 'diadem/launch.vbs', 'diadem/requirements.vbs', 'tools/drs-entry.ps1']) {
    const incompleteZip = new yazl.ZipFile();
    for (const [file, bytes] of files) {
      if (file !== missing) incompleteZip.addBuffer(bytes, file);
    }
    incompleteZip.end();
    const incompleteArchive = await buffer(incompleteZip.outputStream);
    await writeFile(archivePath, incompleteArchive);
    await writePin({ ...pin, sha256: createHash('sha256').update(incompleteArchive).digest('hex') });
    await assert.rejects(() => verifyDrsInstallation(pinPath, archivePath, root), /missing a required station file/,
      `a pin whose archive omits ${missing} must be refused`);
  }
  await writeFile(archivePath, archive);
  await writePin();

  const cache = path.join(dir, 'cache');
  const installed = await installPinnedDrs(dir, cache);
  assert.deepEqual(await readFile(path.join(installed.installationRoot, converter)), files.get(converter));
  await writeFile(path.join(installed.installationRoot, converter), 'changed');
  await assert.rejects(() => installPinnedDrs(dir, cache), /does not match the pinned archive/);
  assert.equal(await readFile(path.join(installed.installationRoot, converter), 'utf8'), 'changed', 'never repair a changed installation silently');
  await writeFile(path.join(installed.installationRoot, converter), files.get(converter));
  for (const kind of ['file', 'directory', 'link']) {
    const extra = path.join(installed.installationRoot, 'tools', 'unpinned');
    if (kind === 'file') await writeFile(extra, 'not from the archive');
    else if (kind === 'directory') await mkdir(extra);
    else await symlink(root, extra, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(() => installPinnedDrs(dir, cache), /unpinned/,
      `an extra ${kind} must not be accepted in the installed tree`);
    await rm(extra, { recursive: true });
  }
  const concurrentCache = path.join(dir, 'concurrent-cache');
  const concurrent = await Promise.all([
    installPinnedDrs(dir, concurrentCache), installPinnedDrs(dir, concurrentCache),
  ]);
  assert.deepEqual(concurrent[0], concurrent[1]);
  assert.deepEqual(await readdir(concurrentCache), [path.basename(concurrent[0].installationRoot)], 'only the complete verified installation remains');
  for (const name of ['../outside.txt', 'NUL.txt', 'DIAdem-support.json']) {
    await assert.rejects(
      () => verifyDrsInstallation(pinPath, archivePath, root, () => new Map([...files, [name, Buffer.from('refuse')]])),
      /nonportable|case-colliding/,
    );
  }

  for (const version of ['v01.1.0', 'v0.00.0', 'v0.0.0']) {
    await writePin({ ...pin, version });
    await assert.rejects(verify, /invalid release metadata/);
    // #247: the machine SBOM's DRS subject comes only from a valid pin.
    await assert.rejects(() => readDrsPinIdentity(dir), /The DRS pin is invalid/);
  }
  await writePin({ ...pin, version: 'v0.2.0' });
  await assert.rejects(verify, /archive name does not match the pinned release version/);
  await assert.rejects(() => readDrsPinIdentity(dir), /archive name does not match the pinned release version/);
  await writePin();

  const changedArchive = Buffer.from(archive);
  changedArchive[0] ^= 1;
  await writeFile(archivePath, changedArchive);
  await assert.rejects(verify, /archive does not match its SHA-256 pin/);
  assert.equal(reads, 1, 'refuse unpinned bytes before attempting to read the archive');
  await writeFile(archivePath, archive);

  await writePin({ ...pin, archive: 'another.zip' });
  await assert.rejects(verify, /pin names a different archive/);
  assert.equal(reads, 1, 'refuse the wrong archive name before attempting to read it');
  await writePin();

  const changedConverter = Buffer.from(files.get(converter));
  changedConverter[0] ^= 1;
  await writeFile(path.join(root, converter), changedConverter);
  await assert.rejects(verify, /installed DRS file lib\/convert\.mjs does not match/i);
  await writeFile(path.join(root, converter), files.get(converter));

  await rm(path.join(root, review));
  await assert.rejects(verify, /cannot find the installed DRS file tools\/open-review\.ps1/i);

  const linkedArchive = Buffer.from(archive);
  const central = linkedArchive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.notEqual(central, -1);
  linkedArchive.writeUInt32LE(0xa1ff0000, central + 38);
  await writeFile(archivePath, linkedArchive);
  await writePin({ ...pin, sha256: createHash('sha256').update(linkedArchive).digest('hex') });
  await assert.rejects(() => verifyDrsInstallation(pinPath, archivePath, root), /Cannot read the pinned DRS archive/);
} finally {
  await rm(dir, { recursive: true, force: true });
}

// The shipped pin: drs/ holds the published DRS release archive and its drs-pin.json.
const shippedCache = await mkdtemp(path.join(os.tmpdir(), 'lba-drs-shipped-'));
try {
  const shipped = fileURLToPath(new URL('../drs/', import.meta.url));
  const { pin, installationRoot } = await installPinnedDrs(shipped, shippedCache);
  assert.equal(pin.version, 'v0.3.0');
  assert.equal(pin.archive, 'diadem-reviewer-station-v0.3.0.zip');
  assert.equal(pin.sha256, '7c341b42b758ec2970bb9f5c9483ca0f6704eed4b6b08ddd520520ad42e3e2e3');
  assert.deepEqual(await readDrsPinIdentity(shipped), { version: 'v0.3.0', sha256: pin.sha256 });
  // The pinned release carries the read-only trace check (LBA-REQ-129), first pinned with DRS v0.2.0.
  await readFile(path.join(installationRoot, 'tools', 'check-traces.ps1'));
  await verifyDrsInstallation(path.join(shipped, 'drs-pin.json'), path.join(shipped, pin.archive), installationRoot);
  assert.deepEqual((await readdir(shipped)).sort(), ['diadem-reviewer-station-v0.3.0.zip', 'drs-pin.json']);
} finally {
  await rm(shippedCache, { recursive: true, force: true });
}
console.log('T-121 pin verifier: PASS');
