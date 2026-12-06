// CommonJS lets standalone package checks and the compiled extension share one decoder without a build dependency.
const { inflateRawSync } = require('node:zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

function readZipEntries(buf, { regularFilesOnly = false } = {}) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('verify-vsix-links: no End-of-Central-Directory record found (not a zip?)');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < total; n += 1) {
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`verify-vsix-links: bad central-dir signature at offset ${p}`);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (regularFilesOnly) {
      const type = (buf.readUInt32LE(p + 38) >>> 16) & 0o170000;
      if (type !== 0o100000 || name.endsWith('/') || entries.has(name)) {
        throw new Error('DRS archive entries must be unique regular files.');
      }
      if (buf.readUInt16LE(p + 8) & 1) throw new Error('DRS archive entries must not be encrypted.');
    }
    if (buf.readUInt32LE(lho) !== SIG_LOCAL) throw new Error(`verify-vsix-links: bad local-header signature at offset ${lho}`);
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(start, start + compressedSize);
    if (method === 0) entries.set(name, Buffer.from(raw));
    else if (method === 8) entries.set(name, inflateRawSync(raw));
    else throw new Error(`verify-vsix-links: unsupported compression method ${method} for ${name}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

exports.readZipEntries = readZipEntries;
