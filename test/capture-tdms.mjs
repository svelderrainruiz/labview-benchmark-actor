#!/usr/bin/env node
// LBA-REQ-110 (#3 slice 3): capture frames as image-only TDMS splits in the wei05 layout, for human review in
// Measurement Data Viewer. Offline and host-free: a PNG encoder written here feeds the decoder, a TDMS reader written
// here checks the splits, and the split bytes are compared with what wei05 `build` wrote for the same frames
// (vendored in fixtures/tdms/wei05-golden, because wei05 is a private repository).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'out');
const tdmsMod = require(join(out, 'tdms.js'));
const workerMod = require(join(out, 'tdmsWorker.js'));
const sinkMod = require(join(out, 'captureTdms.js'));
const ringMod = require(join(out, 'captureRing.js'));

const sha = (data) => createHash('sha256').update(data).digest('hex').toUpperCase();
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const root = mkdtempSync(join(tmpdir(), 'lba-tdms-test-'));
let scratch = 0;
const freshDir = () => join(root, `case-${(scratch += 1)}`);

// ---- A PNG encoder written for this test: every row filter, every 8-bit colour type the decoder accepts. ----
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
const chunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'latin1');
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
};
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = (width, height, { depth = 8, colour = 6, compression = 0, filter = 0, interlace = 0 } = {}) => {
  const h = Buffer.alloc(13);
  h.writeUInt32BE(width, 0);
  h.writeUInt32BE(height, 4);
  h[8] = depth;
  h[9] = colour;
  h[10] = compression;
  h[11] = filter;
  h[12] = interlace;
  return chunk('IHDR', h);
};
const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
// Raw rows (one filter byte + stride bytes each), filtered forward as the PNG specification defines.
const filteredRows = (rows, bpp, filterOf) => {
  const stride = rows[0].length;
  const outRows = [];
  rows.forEach((cur, y) => {
    const prev = y > 0 ? rows[y - 1] : Buffer.alloc(stride);
    const filter = filterOf(y);
    const row = Buffer.alloc(stride + 1);
    row[0] = filter;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
      row[1 + i] = (cur[i] - predictor) & 0xff;
    }
    outRows.push(row);
  });
  return Buffer.concat(outRows);
};
// sample(x, y) returns the pixel's channels in PNG order (gray, gray+alpha, RGB or RGBA).
const encodePng = (width, height, colour, sample, { filterOf = () => 0, idatPieces = 1, before = [], after = [] } = {}) => {
  const bpp = CHANNELS[colour];
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(width * bpp);
    for (let x = 0; x < width; x += 1) sample(x, y).forEach((v, c) => { row[x * bpp + c] = v; });
    rows.push(row);
  }
  const z = deflateSync(filteredRows(rows, bpp, filterOf));
  const step = Math.ceil(z.length / idatPieces);
  const idats = [];
  for (let o = 0; o < z.length; o += step) idats.push(chunk('IDAT', z.subarray(o, o + step)));
  return Buffer.concat([SIGNATURE, ihdr(width, height, { colour }), ...before, ...idats, ...after, chunk('IEND', Buffer.alloc(0))]);
};
// The expected XRGB words (little-endian [B, G, R, 0]) for a sample function.
const expectedXrgb = (width, height, colour, sample) => {
  const b = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = sample(x, y);
      const [r, g, bl] = CHANNELS[colour] < 3 ? [p[0], p[0], p[0]] : [p[0], p[1], p[2]];
      b.writeUInt32LE(((r << 16) | (g << 8) | bl) >>> 0, (y * width + x) * 4);
    }
  }
  return b;
};
const busy = (x, y) => (x * 73 + y * 151 + ((x * y) % 7) * 37) & 0xff;
const samplers = {
  0: (x, y) => [busy(x, y)],
  2: (x, y) => [busy(x, y), busy(y + 3, x), (x * 200 + y * 90) & 0xff],
  4: (x, y) => [busy(x, y), (x + y * 40) & 0xff],
  6: (x, y) => [busy(x, y), busy(x + 1, y + 2), (x * 200 + y * 90) & 0xff, (x * y * 17) & 0xff],
};

// The golden frames: RGBA 5x3 PNGs whose pixels follow this formula. wei05 `build` (svelderrainruiz/wei05, private,
// commit 8ed336f0) indexed the frames below as one split with these SHA-256 values; the TDMS bytes depend only on the
// pixels and the capture times, so they do not change with the zlib that encodes the PNGs. The input PNGs and the
// split `build` wrote are vendored in fixtures/tdms/wei05-golden (see its README.md); these pins guard those files.
const goldenRgba = (seed) => (x, y) => [(seed * 37 + x * 11 + y * 29) & 255, (seed * 53 + x * 3 + y * 7 + 101) & 255, (seed * 19 + x * 23 + y * 5 + 7) & 255, (x * y * 17 + seed) & 255];
const goldenPng = (seed) => encodePng(5, 3, 6, goldenRgba(seed));
const GOLDEN = {
  frames: [[1, 1700000000017], [3, 1700000001017], [4, 1700000002999]],
  splitSha: 'EB79D94580EFF092149DF2418DDD7BF94E6BEED1A9F12FCE74B678314256C1F2',
  indexSha: 'FDEE165EAFBE6D9BCEDC662D9B5FD94148A913B40A36FC196EAF020263DB28E3',
  pixelSha: [
    'C353945CBB797EA630D7338761E66C89EDCC9AD28B0BD5C895DC9D57843B1256',
    'B8CD5BD7C99179B5ECF49A3E6B8F07B62A0C7F8F9B0BECC5E4BA7838B84948AC',
    '8FFB31D9D50A092D4C727A11A6873CCA7737C0811B72CFAC7B32AC17B0495F76',
  ],
  offsets: [170, 400, 630],
};
const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tdms', 'wei05-golden');
const goldenJson = JSON.parse(readFileSync(join(GOLDEN_DIR, 'golden.json'), 'utf8'));
const goldenFile = (file) => readFileSync(join(GOLDEN_DIR, file));
const goldenInputs = goldenJson.inputs.map((input) => ({ ...input, png: goldenFile(input.file) }));
const goldenSelectedPngs = goldenInputs.filter((input) => input.selected).map((input) => input.png);
const goldenSplit = goldenFile(goldenJson.outputs.split.file);
const goldenIndex = goldenFile(goldenJson.outputs.index.file);
const firstDifference = (actual, expected) => {
  for (let i = 0; i < Math.min(actual.length, expected.length); i += 1) {
    if (actual[i] !== expected[i]) return `byte ${i} is 0x${actual[i].toString(16)}, wei05 wrote 0x${expected[i].toString(16)}`;
  }
  return actual.length === expected.length ? 'no byte differs' : `${actual.length} bytes, wei05 wrote ${expected.length}`;
};
const assertSameBytes = (actual, expected, message) => assert.ok(actual.equals(expected), `${message} (${firstDifference(actual, expected)})`);
const SEGMENT_5x3 = 28 + 142 + 60;
// The frame's .tdms_index entry: the same lead-in and metadata, without the pixels.
const INDEX_5x3 = 28 + 142;
// LBA-REQ-111: a stream header segment for an 8-bit RGBA stream (a lead-in and 176 bytes of metadata, no raw data).
const STREAM_HEADER_RGBA = 28 + 176;
const RGBA_5x3 = { stream: 2, width: 5, height: 3, bitDepth: 8, colourType: 6 };
// Real capture times have 13 digits, which is what makes the metadata 142 bytes.
const T = (second) => 1_700_000_000_000 + second * 1000;
// The index.journal.jsonl line each of these frames adds in `dir`, measured by writing them there once and removing
// what that wrote (a line names its split by path, so its length depends on the folder).
const journalLineBytes = (dir, seconds, stream) => {
  const probe = new tdmsMod.TdmsSeriesWriter(dir, { stream });
  const sizes = seconds.map((second) => {
    probe.append(T(second), goldenPng(second));
    return statSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)).size;
  });
  probe.finish();
  for (const name of readdirSync(dir)) rmSync(join(dir, name));
  return sizes.map((size, i) => size - (i > 0 ? sizes[i - 1] : 0));
};

// ---- A TDMS reader written for this test (lead-in, object list, properties, raw data). ----
const readTdms = (file, { index = false } = {}) => {
  const b = readFileSync(file);
  const segments = [];
  for (let o = 0; o < b.length;) {
    const tag = b.toString('latin1', o, o + 4);
    const toc = b.readUInt32LE(o + 4);
    const version = b.readUInt32LE(o + 8);
    const next = Number(b.readBigUInt64LE(o + 12));
    const rawOffset = Number(b.readBigUInt64LE(o + 20));
    let p = o + 28;
    const str = () => { const n = b.readUInt32LE(p); const s = b.toString('utf8', p + 4, p + 4 + n); p += 4 + n; return s; };
    const u32 = () => { const v = b.readUInt32LE(p); p += 4; return v; };
    const objects = [];
    for (let count = u32(), i = 0; i < count; i += 1) {
      const object = { path: str(), rawIndex: u32(), props: {} };
      if (object.rawIndex === 20) {
        object.type = u32();
        object.dimension = u32();
        object.count = Number(b.readBigUInt64LE(p));
        p += 8;
      }
      for (let props = u32(), j = 0; j < props; j += 1) {
        const name = str();
        const type = u32();
        if (type === 0x07) {
          object.props[name] = u32();
        } else {
          assert.equal(type, 0x20, 'every property is a string or a U32');
          object.props[name] = str();
        }
      }
      objects.push(object);
    }
    assert.equal(p, o + 28 + rawOffset, 'the metadata ends where the lead-in says the raw data starts');
    const raw = index ? Buffer.alloc(0) : b.subarray(p, o + 28 + next);
    segments.push({ tag, toc, version, next, rawOffset, objects, raw });
    o += 28 + (index ? rawOffset : next);
  }
  return segments;
};

try {
  // ---- Decoder ----
  for (const colour of [0, 2, 4, 6]) {
    for (let first = 0; first < 5; first += 1) {
      const png = encodePng(7, 6, colour, samplers[colour], { filterOf: (y) => (first + y) % 5 });
      const image = tdmsMod.decodePngToXrgb(png);
      assert.equal(image.width, 7);
      assert.equal(image.height, 6);
      assert.ok(image.xrgb.equals(expectedXrgb(7, 6, colour, samplers[colour])),
        `colour type ${colour} with filter ${first} on the first row (then each filter in turn) decodes to the source pixels`);
    }
  }
  {
    const tEXt = chunk('tEXt', Buffer.from('Comment\0IEND inside the text', 'latin1'));
    const png = encodePng(9, 4, 6, samplers[6], { filterOf: (y) => y % 5, idatPieces: 3, before: [tEXt], after: [chunk('zzZz', Buffer.from('later'))] });
    const framed = Buffer.concat([Buffer.from('ring bytes before '), png, Buffer.from(' and after')]);
    const view = new Uint8Array(framed.buffer, framed.byteOffset + 18, png.length);
    assert.ok(tdmsMod.decodePngToXrgb(view).xrgb.equals(expectedXrgb(9, 4, 6, samplers[6])),
      'a frame given as a view into a larger buffer, with text and unknown chunks and its image data in three IDAT chunks, decodes');
  }
  const decodeError = (bytes) => {
    try {
      tdmsMod.decodePngToXrgb(bytes);
    } catch (error) {
      return error.message;
    }
    return 'decoded';
  };
  const gray = (w, h, filter = 0) => Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([filter]), Buffer.alloc(w, 9)])));
  const withHeader = (header, raw, tail = [chunk('IEND', Buffer.alloc(0))]) => Buffer.concat([SIGNATURE, header, chunk('IDAT', deflateSync(raw)), ...tail]);
  const good = encodePng(4, 4, 0, samplers[0]);
  for (const [bytes, pattern, why] of [
    [Buffer.from('GIF89a, not a PNG'), /not a PNG \(bad signature\)/, 'another format'],
    [SIGNATURE.subarray(0, 5), /not a PNG \(bad signature\)/, 'a frame shorter than the signature'],
    [Buffer.concat([SIGNATURE, chunk('tEXt', Buffer.from('x')), good.subarray(8)]), /does not start with IHDR/, 'a first chunk that is not IHDR'],
    [Buffer.concat([SIGNATURE, chunk('IHDR', Buffer.alloc(12)), good.subarray(33)]), /does not start with IHDR/, 'an IHDR of the wrong length'],
    [good.subarray(0, 50), /chunk IDAT runs past the end of the frame/, 'a frame cut inside its image data'],
    [withHeader(ihdr(4, 4, { depth: 16, colour: 0 }), gray(8, 4)), /16-bit colour type 0/, '16-bit samples'],
    [withHeader(ihdr(4, 4, { colour: 3 }), gray(4, 4)), /colour type 3/, 'a palette image'],
    [withHeader(ihdr(4, 4, { colour: 0, interlace: 1 }), gray(4, 4)), /interlace 1/, 'an interlaced image'],
    [withHeader(ihdr(4, 4, { colour: 0, compression: 1 }), gray(4, 4)), /standard compression and filters/, 'an unknown compression method'],
    [withHeader(ihdr(4, 4, { colour: 0, filter: 1 }), gray(4, 4)), /standard compression and filters/, 'an unknown filter method'],
    [withHeader(ihdr(0, 4, { colour: 0 }), gray(0, 4)), /PNG is 0x4/, 'an empty image'],
    [good.subarray(0, good.length - 12), /has no IEND chunk/, 'a frame without IEND'],
    [withHeader(ihdr(4, 4, { colour: 0 }), gray(8, 8)), /does not inflate to 20 bytes for 4x4/, 'image data larger than the header says'],
    [withHeader(ihdr(4, 4, { colour: 0 }), gray(4, 2)), /is 10 bytes, expected 20 for 4x4/, 'image data smaller than the header says'],
    [Buffer.concat([SIGNATURE, ihdr(4, 4, { colour: 0 }), chunk('IDAT', Buffer.from('not zlib at all')), chunk('IEND', Buffer.alloc(0))]), /does not inflate to 20 bytes/, 'image data that is not zlib'],
    [withHeader(ihdr(4, 4, { colour: 0 }), gray(4, 4, 5)), /row 0 has unknown filter type 5/, 'an unknown row filter'],
  ]) {
    const message = decodeError(bytes);
    assert.match(message, pattern, `${why} is refused (got ${message})`);
  }

  // ---- The vendored wei05 golden (fixtures/tdms/wei05-golden): pinned bytes, formula pixels, 1 fps selection. ----
  assert.equal(sha(goldenSplit), GOLDEN.splitSha, 'the vendored split is the one wei05 build wrote');
  assert.equal(sha(goldenIndex), GOLDEN.indexSha, 'the vendored .tdms_index is the one wei05 build wrote');
  assert.deepEqual([goldenJson.outputs.split.sha256, goldenJson.outputs.index.sha256], [GOLDEN.splitSha, GOLDEN.indexSha]);
  assert.deepEqual(goldenInputs.map((input) => [input.seed, sha(input.png), input.png.length]), goldenJson.inputs.map((input) => [input.seed, input.sha256, input.bytes]),
    'every vendored input PNG matches golden.json');
  for (const input of goldenInputs) {
    assert.ok(tdmsMod.decodePngToXrgb(input.png).xrgb.equals(expectedXrgb(5, 3, 6, goldenRgba(input.seed))), `input frame ${input.seed} holds the goldenRgba(${input.seed}) pixels`);
  }
  assert.deepEqual(goldenInputs.filter((input) => input.selected).map((input) => [input.seed, input.captureMs]), GOLDEN.frames,
    'wei05 kept the first frame of each second and left out the frame in the same second as frame 1');
  assert.deepEqual(goldenJson.indexFrames.map((f) => [f.AbsoluteByteOffset, f.PixelSha256Hex]), GOLDEN.offsets.map((offset, i) => [offset, GOLDEN.pixelSha[i]]));

  // ---- TDMS bytes ----
  assert.equal(tdmsMod.tdmsLeadIn('TDSm', 142, 60).toString('hex'),
    '5444536d' + '0e000000' + '68120000' + 'ca00000000000000' + '8e00000000000000',
    'the lead-in is TDSm, ToC 0x0E (metadata, raw data, new object list), version 4712, then the two offsets');
  assert.equal(tdmsMod.tdmsLeadIn('TDSh', 142, 60).subarray(0, 4).toString('latin1'), 'TDSh');
  assert.equal(tdmsMod.tdmsImageMetadata('Frame_1700000000017', 15).length, 142, 'a Frame_<13-digit ms> channel has 142 bytes of metadata');

  {
    const dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir);
    assert.equal(writer.capBytes, 4294967295, 'a split may grow to 4 GiB - 1 byte (the FAT32 limit) by default');
    const pngs = goldenSelectedPngs;
    const entries = GOLDEN.frames.map(([, ms], i) => writer.append(ms, pngs[i]));
    const manifest = writer.finish();
    const split = join(dir, 'images-00001.tdms');
    assertSameBytes(readFileSync(split), goldenSplit, 'the split is byte-identical to the one wei05 build wrote for the same frames');
    assertSameBytes(readFileSync(`${split}_index`), goldenIndex, 'the .tdms_index companion is byte-identical to wei05\'s');
    assert.deepEqual(entries.map((e) => e.AbsoluteByteOffset), GOLDEN.offsets);
    assert.deepEqual(entries.map((e) => e.PixelSha256Hex), GOLDEN.pixelSha);
    assert.deepEqual(entries.map((e) => e.PngSha256Hex), pngs.map(sha), 'each entry hashes its PNG in uppercase hex');
    assert.deepEqual(manifest.Frames.map(({ SplitPath, ...entry }) => entry), goldenJson.indexFrames, 'every index.json frame entry equals wei05\'s, apart from the split\'s path');
    assert.deepEqual(Object.keys(manifest), ['NorthStarPath', 'Frames', 'Splits', 'Hits']);
    assert.deepEqual(Object.keys(manifest.Frames[0]),
      ['CaptureMs', 'SplitPath', 'AbsoluteByteOffset', 'ByteLength', 'TdmsValueOffset', 'Width', 'Height', 'PngSha256Hex', 'PixelSha256Hex'],
      'frame entries carry wei05\'s PascalCase keys');
    assert.deepEqual(manifest.Splits, [{ SplitPath: split, StartMs: 1700000000017, EndMs: 1700000002999, ByteSize: 690, Sha256Hex: GOLDEN.splitSha }]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')), manifest, 'index.json is the manifest');
    assert.equal(manifest.NorthStarPath, '');
    assert.deepEqual(manifest.Hits, []);

    const segments = readTdms(split);
    assert.equal(segments.length, 3);
    segments.forEach((segment, i) => {
      const [seed, ms] = GOLDEN.frames[i];
      assert.equal(segment.tag, 'TDSm');
      assert.equal(segment.version, 4712);
      assert.equal(segment.toc, 0x0e);
      assert.deepEqual(segment.objects.map((o) => o.path), ['/', "/'Images'", `/'Images'/'Frame_${ms}'`]);
      const channel = segment.objects[2];
      assert.deepEqual([channel.type, channel.dimension, channel.count, channel.props.NI_ChannelName], [7, 1, 15, `Frame_${ms}`],
        'the channel holds 15 U32 values and names itself');
      assert.ok(segment.raw.equals(expectedXrgb(5, 3, 6, goldenRgba(seed))), 'the raw data is one 0x00RRGGBB word per pixel, little-endian');
    });
    const index = readTdms(`${split}_index`, { index: true });
    assert.deepEqual(index.map((s) => s.tag), ['TDSh', 'TDSh', 'TDSh']);
    assert.deepEqual(index.map((s) => s.objects), segments.map((s) => s.objects), 'the index repeats each segment\'s metadata');

    assert.deepEqual(writer.finish(), manifest, 'finishing again returns the same manifest');
    assert.throws(() => writer.append(1700000009000, pngs[0]), /already finished/);
  }

  // Rollover: a segment never crosses the cap, so a frame never spans two files.
  {
    const dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { capBytes: 2 * SEGMENT_5x3 + 1 });
    const times = [1, 2, 3, 4, 5].map(T);
    const entries = times.map((ms, i) => writer.append(ms, goldenPng(i + 1)));
    const manifest = writer.finish();
    assert.deepEqual(manifest.Splits.map((s) => [basename(s.SplitPath), s.StartMs, s.EndMs, s.ByteSize]), [
      ['images-00001.tdms', T(1), T(2), 2 * SEGMENT_5x3],
      ['images-00002.tdms', T(3), T(4), 2 * SEGMENT_5x3],
      ['images-00003.tdms', T(5), T(5), SEGMENT_5x3],
    ]);
    assert.deepEqual(entries.map((e) => [basename(e.SplitPath), e.AbsoluteByteOffset]),
      [['images-00001.tdms', 170], ['images-00001.tdms', 400], ['images-00002.tdms', 170], ['images-00002.tdms', 400], ['images-00003.tdms', 170]]);
    assert.ok(manifest.Splits.every((s) => sha(readFileSync(s.SplitPath)) === s.Sha256Hex && readTdms(s.SplitPath).length === s.ByteSize / SEGMENT_5x3),
      'each split hashes to its manifest entry and holds whole segments');

    const tiny = new tdmsMod.TdmsSeriesWriter(freshDir(), { capBytes: SEGMENT_5x3 - 1 });
    assert.throws(() => tiny.append(T(1), goldenPng(1)), { message: `a 5x3 frame needs ${SEGMENT_5x3} bytes in a split of its own, more than the ${SEGMENT_5x3 - 1}-byte split cap` },
      'a frame larger than the cap is refused');
    assert.deepEqual(tiny.finish().Splits, [], 'and opens no split');
    const exact = new tdmsMod.TdmsSeriesWriter(freshDir(), { capBytes: SEGMENT_5x3 });
    exact.append(T(1), goldenPng(1));
    exact.append(T(2), goldenPng(2));
    assert.deepEqual(exact.finish().Splits.map((s) => s.ByteSize), [SEGMENT_5x3, SEGMENT_5x3], 'a frame that fills the cap exactly gets a split of its own');
  }

  // LBA-REQ-111: a stream's series starts every split with a header segment; the images after it are wei05's bytes.
  {
    assert.equal(tdmsMod.tdmsLeadIn('TDSm', 176, 0).toString('hex'),
      '5444536d' + '06000000' + '68120000' + 'b000000000000000' + 'b000000000000000',
      'a header segment has ToC 0x06 (metadata, new object list; no raw data) and both offsets at the end of its metadata');
    assert.equal(tdmsMod.tdmsStreamDirName(RGBA_5x3), 'stream-2-5x3');
    const dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
    const pngs = goldenSelectedPngs;
    const entries = GOLDEN.frames.map(([, ms], i) => writer.append(ms, pngs[i]));
    const manifest = writer.finish();
    const split = join(dir, 'images-00001.tdms');
    const bytes = readFileSync(split);
    assertSameBytes(bytes.subarray(STREAM_HEADER_RGBA), goldenSplit, 'after the stream header, the split is byte-identical to the one wei05 build wrote');
    assertSameBytes(readFileSync(`${split}_index`).subarray(STREAM_HEADER_RGBA), goldenIndex, 'and so is its .tdms_index companion');
    assert.deepEqual(entries.map((e) => e.AbsoluteByteOffset), GOLDEN.offsets.map((offset) => offset + STREAM_HEADER_RGBA), 'image offsets count the header');
    assert.deepEqual(manifest.Splits.map((s) => [s.ByteSize, s.Sha256Hex]), [[690 + STREAM_HEADER_RGBA, sha(bytes)]], 'the split entry covers the header too');
    const [header, ...images] = readTdms(split);
    assert.deepEqual([header.tag, header.toc, header.version, header.next, header.rawOffset, header.raw.length], ['TDSm', 0x06, 4712, 176, 176, 0]);
    assert.deepEqual(header.objects, [
      { path: '/', rawIndex: 0xffffffff, props: {} },
      { path: "/'Images'", rawIndex: 0xffffffff, props: { Stream: 2, Width: 5, Height: 3, PixelFormat: 'XRGB U32 LE (0x00RRGGBB)', SourceFormat: 'PNG 8-bit RGBA' } },
    ], 'the header sets the stream number, the image size and the pixel layout on group Images');
    assert.equal(images.length, 3);
    const [indexHeader] = readTdms(`${split}_index`, { index: true });
    assert.deepEqual([indexHeader.tag, indexHeader.objects], ['TDSh', header.objects], 'the index starts with the same header');
    assert.equal(tdmsMod.tdmsStreamHeaderMetadata({ stream: 0, width: 1, height: 1, bitDepth: 8, colourType: 4 }).length, 176 + 6,
      'the source format names gray+alpha');

    const other = new tdmsMod.TdmsSeriesWriter(freshDir(), { stream: RGBA_5x3 });
    assert.throws(() => other.append(T(1), encodePng(4, 3, 6, samplers[6])), /frame is 4x3, but stream 2 is 5x3/, 'a stream takes only images of its size');
    assert.throws(() => other.append(T(1), encodePng(5, 4, 6, samplers[6])), /frame is 5x4, but stream 2 is 5x3/);
    assert.deepEqual(other.finish().Splits, [], 'a refused image opens no split');

    const rolling = new tdmsMod.TdmsSeriesWriter(freshDir(), { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + 2 * SEGMENT_5x3 });
    [1, 2, 3, 4, 5].forEach((second) => rolling.append(T(second), goldenPng(second)));
    const rolled = rolling.finish();
    assert.deepEqual(rolled.Splits.map((s) => s.ByteSize), [STREAM_HEADER_RGBA + 2 * SEGMENT_5x3, STREAM_HEADER_RGBA + 2 * SEGMENT_5x3, STREAM_HEADER_RGBA + SEGMENT_5x3],
      'the cap counts the header, and every split starts with it');
    assert.ok(rolled.Splits.every((s) => readTdms(s.SplitPath)[0].toc === 0x06), 'every split is self-describing');

    // The stream header goes into both the split and its index, so a new split needs room for it twice; every frame
    // also needs room for its journal line.
    const spaciousDir = freshDir();
    const [line1, line2] = journalLineBytes(spaciousDir, [1, 2], RGBA_5x3);
    let free = 1000 + 2 * STREAM_HEADER_RGBA + SEGMENT_5x3 + INDEX_5x3 + line1 - 1;
    const spacious = new tdmsMod.TdmsSeriesWriter(spaciousDir, { stream: RGBA_5x3, minFreeBytes: 1000, freeBytes: () => free });
    assert.throws(() => spacious.append(T(1), goldenPng(1)), /TDMS_LOW_SPACE|would go below/, 'the first image of a split must leave room for the header in both files too');
    free += 1;
    spacious.append(T(1), goldenPng(1));
    free = 1000 + SEGMENT_5x3 + INDEX_5x3 + line2 - 1;
    assert.throws(() => spacious.append(T(2), goldenPng(2)), /would go below/, 'a later image needs room for its journal line too');
    free += 1;
    spacious.append(T(2), goldenPng(2));
    assert.equal(spacious.finish().Frames.length, 2, 'later images in the same split need room for their segment, index entry and journal line only');
  }

  // Free space: refuse the segment that would cross the minimum, before any file is opened. The index entry and the
  // journal line count.
  {
    const dir = freshDir();
    const [line] = journalLineBytes(dir, [1]);
    let free = 1000 + SEGMENT_5x3 + INDEX_5x3 + line - 1;
    const asked = [];
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { minFreeBytes: 1000, freeBytes: (target) => { asked.push(target); return free; } });
    assert.throws(() => writer.append(T(1), goldenPng(1)), (error) => error instanceof tdmsMod.TdmsSpaceError && error.code === 'TDMS_LOW_SPACE'
      && /would go below the 0\.0 GiB minimum/.test(error.message));
    assert.ok(!existsSync(join(dir, 'images-00001.tdms')) && asked[0] === dir, 'a refused frame opens no split');
    free += 1;
    writer.append(T(1), goldenPng(1));
    assert.equal(writer.finish().Frames.length, 1, 'a frame that leaves exactly the minimum is written');

    const unchecked = new tdmsMod.TdmsSeriesWriter(freshDir(), { freeBytes: () => { throw new Error('free space was read'); } });
    unchecked.append(T(1), goldenPng(1));
    assert.equal(unchecked.finish().Frames.length, 1, 'without a minimum the free space is never read');
  }

  // LBA-SYS-REQ-005: a frame that waited for the PNG frames, which may have used the drive meanwhile, has the free
  // space checked again against what it has left to write. One that no longer fits is cut back off both files.
  {
    const dir = freshDir();
    const [, line2] = journalLineBytes(dir, [1, 2]);
    let paces = 0;
    let waitAt = Infinity;
    let freeAfterWait = 0;
    // The drive has room until the frame waits; the PNG frames written meanwhile leave `freeAfterWait`.
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { minFreeBytes: 1000, freeBytes: () => (paces >= waitAt ? freeAfterWait : 1 << 30), ioChunkBytes: 16,
      pace: () => (paces += 1) === waitAt });
    writer.append(T(1), goldenPng(1));
    const lengths = () => ['images-00001.tdms', 'images-00001.tdms_index'].map((name) => statSync(join(dir, name)).size);
    const before = lengths();
    // Frame 2 waits before its third 16-byte write: 32 of its bytes are on the drive.
    const left = SEGMENT_5x3 + INDEX_5x3 + line2 - 32;
    waitAt = paces + 3;
    freeAfterWait = 1000 + left - 1;
    assert.throws(() => writer.append(T(2), goldenPng(2)), (error) => error instanceof tdmsMod.TdmsSpaceError && error.code === 'TDMS_LOW_SPACE'
      && error.message.includes(`free after waiting for the PNG frames; the ${(left / 1024 ** 2).toFixed(1)} MiB left of this frame would go below`));
    assert.deepEqual(lengths(), before, 'a frame that no longer fits after its wait is cut back off both files');
    waitAt = paces + 3;
    freeAfterWait = 1000 + left;
    writer.append(T(3), goldenPng(3));
    // Each frame paces before its 11 + 4 + 11 write chunks, then before each fsync: the 27th pace is before the first.
    waitAt = paces + Math.ceil(INDEX_5x3 / 16) + Math.ceil(60 / 16) + Math.ceil(INDEX_5x3 / 16) + 1;
    freeAfterWait = 1000 + 1;
    assert.throws(() => writer.append(T(4), goldenPng(4)), /after waiting for the PNG frames/, 'a wait before an fsync is checked too: the journal line is still to write');
    assert.deepEqual(lengths(), [before[0] + SEGMENT_5x3, before[1] + INDEX_5x3], 'and that frame is cut back too');
    waitAt = Infinity;
    writer.append(T(5), goldenPng(5));
    assert.deepEqual(writer.finish().Frames.map((f) => f.CaptureMs), [T(1), T(3), T(5)], 'only what a frame has left counts, and later frames are checked afresh');
  }

  // LBA-SYS-REQ-005: PNG frames may use the space a frame was checked against without the frame ever waiting, so a
  // written, read-back frame is checked once more before it is journaled, and is cut back if the drive is now below
  // the minimum with its journal line still to write.
  {
    const dir = freshDir();
    const [, line2] = journalLineBytes(dir, [1, 2]);
    let reads = 0;
    let commitFree = 1 << 30;
    // Each frame reads the free space twice without a pace: before it is written, and before it is committed.
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { minFreeBytes: 1000, freeBytes: () => ((reads += 1) % 2 === 0 ? commitFree : 1 << 30) });
    writer.append(T(1), goldenPng(1));
    const lengths = () => ['images-00001.tdms', 'images-00001.tdms_index', tdmsMod.TDMS_JOURNAL_FILE].map((name) => statSync(join(dir, name)).size);
    const before = lengths();
    commitFree = 1000 + line2 - 1;
    assert.throws(() => writer.append(T(2), goldenPng(2)), (error) => error instanceof tdmsMod.TdmsSpaceError && error.code === 'TDMS_LOW_SPACE'
      && /GiB free with this frame written, below the 0\.0 GiB minimum: PNG frames used the space it was checked against, so it is cut back$/.test(error.message));
    assert.deepEqual(lengths(), before, 'a frame that leaves the drive below the minimum once written is cut back off both files and never journaled');
    commitFree = 1000 + line2;
    writer.append(T(3), goldenPng(3));
    assert.deepEqual(writer.finish().Frames.map((f) => f.CaptureMs), [T(1), T(3)], 'a frame that still leaves room for its journal line is committed');
  }

  // Failing and short writes keep both files on whole segments.
  {
    const scripted = (plan) => {
      const calls = { writes: 0, truncates: [], opens: 0, syncs: 0, reads: 0, paces: 0, writeLengths: [] };
      const io = {
        open: (file) => { calls.opens += 1; plan.open?.(file, calls.opens); return tdmsMod.nodeTdmsFileIo.open(file); },
        write: (fd, data, offset, length, position) => {
          calls.writes += 1;
          calls.writeLengths.push(length);
          const outcome = plan.write?.(calls.writes, length);
          if (outcome instanceof Error) throw outcome;
          return tdmsMod.nodeTdmsFileIo.write(fd, data, offset, outcome ?? length, position);
        },
        read: (fd, data, offset, length, position) => {
          calls.reads += 1;
          const outcome = plan.read?.(calls.reads, length);
          if (outcome instanceof Error) throw outcome;
          const read = tdmsMod.nodeTdmsFileIo.read(fd, data, offset, outcome ?? length, position);
          plan.corrupt?.(data, offset, read);
          return read;
        },
        sync: (fd) => { calls.syncs += 1; if (plan.sync) throw plan.sync; tdmsMod.nodeTdmsFileIo.sync(fd); },
        truncate: (fd, length) => {
          calls.truncates.push(length);
          const outcome = typeof plan.truncate === 'function' ? plan.truncate(calls.truncates.length) : plan.truncate;
          if (outcome) throw outcome;
          tdmsMod.nodeTdmsFileIo.truncate(fd, length);
        },
        close: (fd) => tdmsMod.nodeTdmsFileIo.close(fd),
      };
      return { io, calls };
    };
    const eio = () => Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });

    let dir = freshDir();
    // Writes per frame: header, pixels, index entry, then its journal line. Fail frame 2's pixels.
    let { io, calls } = scripted({ write: (n) => (n === 6 ? eio() : undefined) });
    let writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    writer.append(T(1), goldenPng(1));
    assert.throws(() => writer.append(T(2), goldenPng(2)), /EIO/);
    assert.deepEqual(calls.truncates, [SEGMENT_5x3, 170], 'a failed frame is truncated off the split and the index');
    writer.append(T(3), goldenPng(3));
    let manifest = writer.finish();
    assert.deepEqual(manifest.Frames.map((f) => f.CaptureMs), [T(1), T(3)]);
    assert.equal(readFileSync(join(dir, 'images-00001.tdms')).length, 2 * SEGMENT_5x3);
    assert.deepEqual(readTdms(join(dir, 'images-00001.tdms')).map((s) => s.objects[2].props.NI_ChannelName), [`Frame_${T(1)}`, `Frame_${T(3)}`],
      'the frame after a failed one follows the last whole segment');
    assert.equal(sha(readFileSync(join(dir, 'images-00001.tdms'))), manifest.Splits[0].Sha256Hex, 'the split hash leaves the failed frame out');
    assert.equal(readTdms(join(dir, 'images-00001.tdms_index'), { index: true }).length, 2);

    ({ io, calls } = scripted({ write: (n) => (n === 3 ? eio() : undefined), truncate: new Error('EBADF: bad file descriptor') }));
    writer = new tdmsMod.TdmsSeriesWriter(freshDir(), { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /^Error: EIO: i\/o error, write; /, 'when truncating also fails, the write error is the one reported');

    // A split that cannot be cut back is torn: it and the frames it held leave index.json, its files go, and the next
    // split takes its number.
    dir = freshDir();
    ({ io, calls } = scripted({ write: (n) => (n === 7 ? eio() : undefined), truncate: (n) => (n === 1 ? new Error('EBADF: bad file descriptor') : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    writer.append(T(1), goldenPng(1));
    assert.throws(() => writer.append(T(2), goldenPng(2)), (error) => error.code === 'EIO'
      && error.message === 'EIO: i/o error, write; images-00001.tdms could not be cut back to its last whole segment, so it and its frames are left out of index.json');
    assert.deepEqual(calls.truncates, [SEGMENT_5x3, INDEX_5x3], 'the index is cut back even when cutting the split fails');
    writer.append(T(3), goldenPng(3));
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames.map((f) => [f.CaptureMs, basename(f.SplitPath)]), manifest.Splits.map((s) => [basename(s.SplitPath), s.ByteSize])],
      [[[T(3), 'images-00001.tdms']], [['images-00001.tdms', SEGMENT_5x3]]], 'the torn split and its frame are gone; the next frame starts a split of that number');
    assert.equal(sha(readFileSync(join(dir, 'images-00001.tdms'))), manifest.Splits[0].Sha256Hex);
    assert.deepEqual(readTdms(join(dir, 'images-00001.tdms')).map((s) => s.objects[2].props.NI_ChannelName), [`Frame_${T(3)}`]);

    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 2 ? eio() : undefined), truncate: (n) => (n === 2 ? new Error('EBADF: bad file descriptor') : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /could not be cut back/);
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames, manifest.Splits, readdirSync(dir)], [[], [], []],
      'a torn split open at finish is removed too, and with no frame committed no index.json is written');

    // #3: a frame counts once both files are fsynced and its pixels read back from the drive as they were written.
    dir = freshDir();
    ({ io, calls } = scripted({ corrupt: (data, offset) => { if (calls.reads === 2) data[offset] ^= 1; } }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    writer.append(T(1), goldenPng(1));
    assert.equal(calls.syncs, 2, 'the split and its index are fsynced');
    assert.throws(() => writer.append(T(2), goldenPng(2)), (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY'
      && new RegExp(`^the pixels read back at byte ${SEGMENT_5x3 + 170} have SHA-256 [0-9A-F]{64}, not the ${sha(tdmsMod.decodePngToXrgb(goldenPng(2)).xrgb)} written$`).test(error.message));
    assert.deepEqual(calls.truncates, [SEGMENT_5x3, INDEX_5x3], 'a frame that reads back wrong is cut off both files');
    writer.append(T(3), goldenPng(3));
    assert.deepEqual(writer.finish().Frames.map((f) => f.CaptureMs), [T(1), T(3)]);

    ({ io, calls } = scripted({ read: () => 0 }));
    writer = new tdmsMod.TdmsSeriesWriter(freshDir(), { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /^Error: TDMS read-back ended at byte 170 of a 60-byte image$/);
    ({ io, calls } = scripted({ sync: Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }) }));
    writer = new tdmsMod.TdmsSeriesWriter(freshDir(), { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /fsync/);
    assert.deepEqual([calls.reads, calls.truncates], [0, [0, 0]], 'a frame whose fsync fails is cut off before any read-back');

    // LBA-SYS-REQ-005: writes and read-backs go in chunks, and the writer paces itself before each write chunk, each
    // fsync and each read-back chunk, the frame's journal line included.
    dir = freshDir();
    ({ io, calls } = scripted({}));
    const events = [];
    const tracing = { ...io };
    for (const name of ['write', 'read', 'sync']) tracing[name] = (...args) => { events.push(name[0]); return io[name](...args); };
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io: tracing, ioChunkBytes: 16, pace: () => events.push('p') });
    for (const [seed, ms] of GOLDEN.frames) writer.append(ms, goldenPng(seed));
    writer.finish();
    assert.equal(sha(readFileSync(join(dir, 'images-00001.tdms'))), GOLDEN.splitSha, 'chunked writes give the same bytes');
    assert.ok(calls.writeLengths.every((length) => length <= 16), 'no write is longer than a chunk');
    // The split's closing line at finish is not paced: it belongs to no frame's space check.
    const perFrame = `(?:pw){${Math.ceil(170 / 16) + Math.ceil(60 / 16) + Math.ceil(170 / 16)}}psps(?:pr){${Math.ceil(60 / 16)}}(?:pw)+`;
    assert.match(events.join(''), new RegExp(`^(?:${perFrame}){${GOLDEN.frames.length}}w+$`),
      'each frame: paced chunked writes, a pace before each of its two fsyncs, paced chunked read-back, its paced journal line; then the unpaced closing line');

    // LBA-SYS-REQ-004: the read-back chunk is not kept between frames, so an idle stream's writer holds no RAM for it.
    writer = new tdmsMod.TdmsSeriesWriter(freshDir(), { ioChunkBytes: 1 << 20 });
    writer.append(T(1), goldenPng(1));
    assert.deepEqual(Object.entries(writer).filter(([, value]) => Buffer.isBuffer(value) || value instanceof Uint8Array).map(([key]) => key), [],
      'a writer between frames holds no buffer');
    writer.finish();
    dir = freshDir();
    ({ io } = scripted({ write: (_n, length) => Math.min(length, 7) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    for (const [seed, ms] of GOLDEN.frames) writer.append(ms, goldenPng(seed));
    writer.finish();
    assert.equal(sha(readFileSync(join(dir, 'images-00001.tdms'))), GOLDEN.splitSha, 'short writes are continued until the whole segment is on the drive');

    ({ io } = scripted({ write: () => 0 }));
    writer = new tdmsMod.TdmsSeriesWriter(freshDir(), { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /TDMS write made no progress at byte 0/);

    dir = freshDir();
    ({ io } = scripted({ open: (file, n) => { if (n === 2) throw Object.assign(new Error(`EACCES: ${basename(file)}`), { code: 'EACCES' }); } }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EACCES: images-00001\.tdms_index/);
    assert.ok(!existsSync(join(dir, 'images-00001.tdms')), 'a split whose index cannot be opened is removed');
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Splits.map((s) => basename(s.SplitPath)), ['images-00001.tdms'], 'the next split keeps the number');

    dir = freshDir();
    ({ io } = scripted({ open: (_file, n) => { if (n === 1) throw new Error('EROFS: read-only file system'); } }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EROFS/);
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Splits.map((s) => basename(s.SplitPath)), ['images-00001.tdms']);

    dir = freshDir();
    ({ io } = scripted({ write: () => eio() }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames, manifest.Splits], [[], []]);
    assert.deepEqual(readdirSync(dir), [], 'a split that holds no frame is removed at finish, and no index.json is written');

    // Writes for a stream's new split: header to the split, header to the index, then the frame's three writes.
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 2 ? eio() : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    assert.deepEqual(readdirSync(dir), [], 'a split whose stream header cannot be written is removed with its index');
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Splits.map((s) => [basename(s.SplitPath), s.ByteSize]), [['images-00001.tdms', STREAM_HEADER_RGBA + SEGMENT_5x3]],
      'the next split keeps the number and starts with the header');

    // A split that fails to open is cleaned up file by file: a close that fails does not keep the other file open or
    // either file on the drive, and the error that stopped the split is the one thrown, with the cleanup failure added.
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 2 ? eio() : undefined) }));
    const splitCloses = [];
    io.close = (fd) => {
      splitCloses.push(fd);
      tdmsMod.nodeTdmsFileIo.close(fd);
      if (splitCloses.length === 1) throw Object.assign(new Error('EBADF: bad file descriptor, close'), { code: 'EBADF' });
    };
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), (error) => error.code === 'EIO'
      && error.message === 'EIO: i/o error, write; cleaning up the split also failed (closing images-00001.tdms: EBADF: bad file descriptor, close)');
    assert.deepEqual([splitCloses.length, readdirSync(dir)], [2, []], 'the index is closed and both files are removed although closing the split failed');
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Splits.map((s) => basename(s.SplitPath)), ['images-00001.tdms'], 'and the next split keeps the number');

    // LBA-REQ-110: a split file replaced after the writer created it (another file now at its name) is not removed:
    // the cleanup removes only the file whose device and inode it kept, and reports the one it left.
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 2 ? eio() : undefined) }));
    io.identity = tdmsMod.nodeTdmsFileIo.identity;
    let closedBeforeSwap = 0;
    io.close = (fd) => {
      tdmsMod.nodeTdmsFileIo.close(fd);
      closedBeforeSwap += 1;
      if (closedBeforeSwap === 2) {
        renameSync(join(dir, 'images-00001.tdms'), join(dir, 'images-00001.tdms.old'));
        writeFileSync(join(dir, 'images-00001.tdms'), 'replacement');
      }
    };
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), (error) => error.code === 'EIO'
      && error.message === 'EIO: i/o error, write; cleaning up the split also failed (removing images-00001.tdms: images-00001.tdms is no longer the file TDMS created (it was replaced), so it is left as it is)');
    assert.deepEqual([readdirSync(dir).sort(), readFileSync(join(dir, 'images-00001.tdms'), 'utf8')],
      [['images-00001.tdms', 'images-00001.tdms.old'], 'replacement'], 'the file now at the split name is kept, and the index the writer created is removed');

    dir = freshDir();
    ({ io, calls } = scripted({ write: (n) => (n === 4 ? eio() : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    assert.deepEqual(calls.truncates, [STREAM_HEADER_RGBA, STREAM_HEADER_RGBA], 'a failed image is truncated back to the header');
    writer.finish();
    assert.deepEqual(readdirSync(dir), [], 'a split that holds only a header is removed at finish, and no index.json is written');

    // LBA-REQ-110: a split left out (torn, or holding no frame) whose close fails still reports the failure, which says
    // the split is left out; a torn split's close that fails refuses the next frame, as a rollover's does.
    const eioClosing = () => Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
    const failFirstClose = (target) => {
      let closes = 0;
      target.close = (fd) => { closes += 1; tdmsMod.nodeTdmsFileIo.close(fd); if (closes === 1) throw eioClosing(); };
    };
    const tornPlan = () => ({ write: (n) => (n === 7 ? eio() : undefined), truncate: (n) => (n === 1 ? new Error('EBADF: bad file descriptor') : undefined) });
    dir = freshDir();
    ({ io } = scripted(tornPlan()));
    failFirstClose(io);
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    writer.append(T(1), goldenPng(1));
    assert.throws(() => writer.append(T(2), goldenPng(2)), /could not be cut back/);
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames, manifest.Splits, writer.closeFailure],
      [[], [], 'closing images-00001.tdms failed: EIO: i/o error, close; images-00001.tdms is torn, so it and its frames are left out of index.json'],
      'a torn split whose close fails at finish is reported, and the report says it is left out');
    dir = freshDir();
    ({ io } = scripted(tornPlan()));
    failFirstClose(io);
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    writer.append(T(1), goldenPng(1));
    assert.throws(() => writer.append(T(2), goldenPng(2)), /could not be cut back/);
    assert.throws(() => writer.append(T(3), goldenPng(3)), (error) => error.code === 'EIO'
      && error.message === `closing images-00001.tdms failed: EIO: i/o error, close; images-00001.tdms is torn, so it and its frames are left out of index.json in ${dir}`,
      'a torn split whose close fails refuses the next frame, naming the series folder');
    writer.append(T(4), goldenPng(4));
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames.map((f) => [f.CaptureMs, basename(f.SplitPath)]), manifest.Splits.map((s) => basename(s.SplitPath)), writer.closeFailure],
      [[[T(4), 'images-00001.tdms']], ['images-00001.tdms'], undefined], 'and the frame after it starts a split of that number');
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 4 ? eio() : undefined) }));
    failFirstClose(io);
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames, manifest.Splits, writer.closeFailure, readdirSync(dir)],
      [[], [], 'closing images-00001.tdms failed: EIO: i/o error, close; images-00001.tdms holds no frame, so it is left out of index.json', []],
      'a split that holds only its header and whose close fails at finish is reported, and the report says it is left out');

    // LBA-REQ-110: a frame whose journal line fails is not committed, even when the journal was created for it: a
    // writer that committed no other frame writes no index.json and removes the journal, which holds no whole line.
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 4 ? 10 : n === 5 ? eio() : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    assert.equal(readFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), 'utf8').length, 10, 'the first frame\'s journal line is cut short');
    assert.deepEqual([writer.finish(), readdirSync(dir)], [{ NorthStarPath: '', Frames: [], Splits: [], Hits: [] }, []],
      'a writer whose only journal line failed commits nothing, writes no index.json and removes its journal');
    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 4 ? 10 : n === 5 ? eio() : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Frames.map((f) => f.CaptureMs), [T(2)], 'a later frame whose journal line is whole is committed and published');

    dir = freshDir();
    ({ io } = scripted({ write: (n) => (n === 4 ? eio() : undefined) }));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { io, stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + SEGMENT_5x3 });
    assert.throws(() => writer.append(T(1), goldenPng(1)), /EIO/);
    writer.append(T(2), goldenPng(2));
    assert.deepEqual(writer.finish().Splits.map((s) => basename(s.SplitPath)), ['images-00001.tdms'],
      'a split that holds only its header takes the next image that fits the cap with it, instead of rolling over');

    dir = freshDir();
    writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + SEGMENT_5x3 - 1 });
    assert.throws(() => writer.append(T(1), goldenPng(1)),
      { message: `a 5x3 frame needs ${STREAM_HEADER_RGBA + SEGMENT_5x3} bytes in a split of its own with the stream header, more than the ${STREAM_HEADER_RGBA + SEGMENT_5x3 - 1}-byte split cap` },
      'a frame that does not fit an empty split with the stream header is refused');
    assert.deepEqual([writer.finish().Splits, readdirSync(dir)], [[], []], 'and no split or index.json is written');
  }

  // ---- A series whose writer died before finish is recovered from its journal (LBA-REQ-110) ----
  // A split whose close fails is still recorded: each of its frames was synced and read back before it was journaled,
  // so index.json never names a frame without its split. Both of its files are closed either way.
  const eioClose = () => Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
  // LBA-REQ-110: a kept split's close failure says that the split stays in index.json.
  const keptClose = (name) => `closing ${name} failed: EIO: i/o error, close; its frames were synced and read back, so ${name} stays in index.json`;
  {
    const closing = (failAt) => {
      const closes = [];
      const io = { ...tdmsMod.nodeTdmsFileIo, close: (fd) => { closes.push(fd); tdmsMod.nodeTdmsFileIo.close(fd); if (failAt.includes(closes.length)) throw eioClose(); } };
      return { io, closes };
    };
    let dir = freshDir();
    let { io, closes } = closing([1, 2]);
    let writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + 2 * SEGMENT_5x3, io });
    writer.append(T(1), goldenPng(1));
    writer.append(T(2), goldenPng(2));
    assert.throws(() => writer.append(T(3), goldenPng(3)), (error) => error.code === 'EIO' && error.message === `${keptClose('images-00001.tdms')} in ${dir}`,
      'a rollover whose close fails refuses the frame that rolled over, naming the series folder: each stream has a split of that name');
    assert.equal(closes.length, 2, 'the index is closed even when closing the split failed');
    assert.match(readFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), 'utf8'), /\{"Split":\{"SplitPath":"[^"]*images-00001\.tdms"/, 'the split is journaled as closed');
    let manifest = writer.finish();
    assert.deepEqual([manifest.Frames.map((f) => [f.CaptureMs, basename(f.SplitPath)]), manifest.Splits.map((s) => basename(s.SplitPath)), writer.closeFailure],
      [[[T(1), 'images-00001.tdms'], [T(2), 'images-00001.tdms']], ['images-00001.tdms'], undefined], 'finish publishes the split with every frame in it');
    assert.equal(manifest.Splits[0].Sha256Hex, sha(readFileSync(join(dir, 'images-00001.tdms'))));

    dir = freshDir();
    ({ io, closes } = closing([1]));
    writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, io });
    writer.append(T(1), goldenPng(1));
    manifest = writer.finish();
    assert.deepEqual([manifest.Frames.length, manifest.Splits.length, writer.closeFailure, closes.length, existsSync(join(dir, 'index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
      [1, 1, keptClose('images-00001.tdms'), 3, true, false], 'a close that fails at finish is kept for the worker to report, and index.json is written');
  }

  // An index.json that cannot be written fails finish, and the journal stays (closed) for recovery to publish later. A
  // folder already at index.json when the writer is made holds no series, so the writer takes the folder and fails
  // the same way at finish.
  for (const before of [false, true]) {
    const dir = freshDir();
    if (before) mkdirSync(join(dir, 'index.json'), { recursive: true });
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
    writer.append(T(1), goldenPng(1));
    if (!before) mkdirSync(join(dir, 'index.json'));
    // Renaming the new index.json over a folder fails with EISDIR on Linux and EPERM on Windows.
    assert.throws(() => writer.finish(), { code: /^(EISDIR|EPERM)$/ }, 'finish throws when index.json cannot be written');
    assert.ok(existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), 'and keeps the journal');
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('index.json.')), [], 'and removes the file it wrote index.json to');
    rmSync(join(dir, 'index.json'), { recursive: true });
    const recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
      [[T(1)], ['images-00001.tdms'], false], 'recovery publishes the series from the kept journal');
  }

  // LBA-REQ-110: index.json is written to a new file and renamed into place, never through what is at its name: an
  // index.json that is a hard or symbolic link to a file outside the series is replaced, and that file is not written.
  for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
    const dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
    writer.append(T(1), goldenPng(1));
    const outside = `${dir}-outside.json`;
    writeFileSync(outside, 'not the series');
    try {
      link(outside, join(dir, 'index.json'));
    } catch (error) {
      if (kind === 'symbolic' && error.code === 'EPERM') {
        console.log('capture-tdms: symbolic links cannot be made here; the symbolic index.json case of finish is skipped');
        continue;
      }
      throw error;
    }
    writer.finish();
    assert.equal(readFileSync(outside, 'utf8'), 'not the series', `finish does not write through a ${kind} link at index.json`);
    const index = join(dir, 'index.json');
    assert.deepEqual([lstatSync(index).isFile(), statSync(index).nlink, JSON.parse(readFileSync(index, 'utf8')).Frames.length, readdirSync(dir).filter((name) => name.startsWith('index.json.')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
      [true, 1, 1, [], false], `the ${kind} link is replaced by the series' own index.json, and the journal goes`);
  }

  // LBA-REQ-110: the writer creates each split, its index and the journal itself, never through what is at their names:
  // a file, or a hard or symbolic link to a file outside the series, already at one of them fails the frame (EEXIST),
  // what it holds is not written, and only the files the writer created are removed.
  for (const [kind, put] of [['file', (target, at) => copyFileSync(target, at)], ['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
    let made = true;
    for (const name of ['images-00001.tdms', 'images-00001.tdms_index', tdmsMod.TDMS_JOURNAL_FILE]) {
      const dir = freshDir();
      mkdirSync(dir, { recursive: true });
      const outside = `${dir}-outside`;
      writeFileSync(outside, 'not the series');
      try {
        put(outside, join(dir, name));
      } catch (error) {
        if (kind === 'symbolic' && error.code === 'EPERM') {
          made = false;
          break;
        }
        throw error;
      }
      const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
      assert.throws(() => writer.append(T(1), goldenPng(1)), { code: 'EEXIST' }, `a ${kind} at ${name} fails the frame`);
      assert.throws(() => writer.finish(), { message: `index.json is not written: ${name} was already in ${dir}, so no frame of this series was committed and the folder is left as it was` },
        `a writer that found a ${kind} at ${name} before it journaled a frame does not publish`);
      assert.deepEqual([readFileSync(outside, 'utf8'), readFileSync(join(dir, name), 'utf8'), readdirSync(dir).sort()],
        ['not the series', 'not the series', [name]], `what a ${kind} at ${name} holds is not written, it stays, and the files the writer created are removed`);
    }
    if (!made) console.log('capture-tdms: symbolic links cannot be made here; the symbolic cases of the writer are skipped');
  }

  // A writer that dies keeps its files open, as a worker thread's descriptors outlive it; `release` closes them.
  const dying = (dir, { failWrite = () => false, failTruncate = () => false, ...options } = {}) => {
    const held = new Set();
    let writes = 0;
    let truncates = 0;
    const io = {
      ...tdmsMod.nodeTdmsFileIo,
      open: (file) => { const fd = tdmsMod.nodeTdmsFileIo.open(file); held.add(fd); return fd; },
      write: (fd, data, offset, length, position) => {
        writes += 1;
        if (failWrite(writes)) throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
        return tdmsMod.nodeTdmsFileIo.write(fd, data, offset, length, position);
      },
      truncate: (fd, length) => {
        truncates += 1;
        if (failTruncate(truncates)) throw new Error('EBADF: bad file descriptor');
        tdmsMod.nodeTdmsFileIo.truncate(fd, length);
      },
      close: (fd) => { held.delete(fd); tdmsMod.nodeTdmsFileIo.close(fd); },
    };
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + 2 * SEGMENT_5x3, ...options, io });
    return { writer, release: () => { for (const fd of held) closeSync(fd); held.clear(); } };
  };
  const fiveFrames = [1, 2, 3, 4, 5].map((seed) => [T(seed), goldenPng(seed)]);
  const filesOf = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, name === 'index.json' ? 'manifest' : sha(readFileSync(join(dir, name)))]));
  const splitNames = (manifest) => JSON.parse(JSON.stringify(manifest, (key, value) => (key === 'SplitPath' ? basename(value) : value)));

  // LBA-REQ-110: a folder that already holds index.json holds another series, published there: a writer refuses it
  // (TDMS_VERIFY) before it writes a frame, so that series stays as it was and is still read. A writer that finds a
  // name taken before it journaled a frame writes no index.json, so an unfinished series already in the folder is
  // still recovered. One that journaled a frame first still publishes its own frames.
  {
    let dir = freshDir();
    const first = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
    first.append(T(1), goldenPng(1));
    const published = first.finish();
    const text = readFileSync(join(dir, 'index.json'), 'utf8');
    const files = filesOf(dir);
    assert.throws(() => new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 }), (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY'
      && error.message === `${dir} already holds index.json, so another series was written there: TDMS writes no frame into it and leaves it as it is`,
      'a writer does not start in a folder that holds a published series');
    assert.deepEqual([filesOf(dir), readFileSync(join(dir, 'index.json'), 'utf8'), await tdmsMod.readTdmsManifest(dir)], [files, text, published],
      'and the finished series there is still read as it was');

    dir = freshDir();
    const died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    const second = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 });
    assert.throws(() => second.append(T(6), goldenPng(1)), { code: 'EEXIST' });
    assert.throws(() => second.finish(), { message: `index.json is not written: images-00001.tdms was already in ${dir}, so no frame of this series was committed and the folder is left as it was` },
      'a writer whose first split was already in the folder does not publish');
    assert.equal(existsSync(join(dir, 'index.json')), false, 'no index.json hides the unfinished series\' journal');
    const recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual(recovered.Frames.map((f) => f.CaptureMs), fiveFrames.map(([ms]) => ms), 'and recovery still replays it');

    dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + SEGMENT_5x3 });
    writeFileSync(join(dir, 'images-00002.tdms'), 'not the series');
    writer.append(T(1), goldenPng(1));
    assert.throws(() => writer.append(T(2), goldenPng(2)), { code: 'EEXIST' }, 'the rollover finds images-00002.tdms taken');
    const manifest = writer.finish();
    assert.deepEqual([manifest.Frames.map((f) => f.CaptureMs), manifest.Splits.map((s) => basename(s.SplitPath)), readFileSync(join(dir, 'images-00002.tdms'), 'utf8')],
      [[T(1)], ['images-00001.tdms'], 'not the series'], 'a writer that journaled a frame before a name was taken publishes its own frames, and leaves that file');
  }

  // LBA-REQ-110: a writer that committed no frame, because its first frame failed the split cap or the free-space check
  // before any file was opened, returns an empty manifest and writes no index.json: an unfinished series in the folder
  // is still recovered.
  {
    const empty = { NorthStarPath: '', Frames: [], Splits: [], Hits: [] };
    for (const [why, options, refused] of [
      ['exceeds the split cap', { capBytes: STREAM_HEADER_RGBA }, /split cap$/],
      ['fails the free-space check', { minFreeBytes: 1000, freeBytes: () => 0 }, { code: 'TDMS_LOW_SPACE' }],
    ]) {
      const dir = freshDir();
      const died = dying(dir);
      for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
      const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, ...options });
      assert.throws(() => writer.append(T(6), goldenPng(1)), refused);
      assert.deepEqual(writer.finish(), empty, `a writer whose first frame ${why} commits nothing`);
      assert.equal(existsSync(join(dir, 'index.json')), false, 'no index.json hides the unfinished series\' journal');
      const recovered = await tdmsMod.recoverTdmsSeries(dir);
      died.release();
      assert.deepEqual(recovered.Frames.map((f) => f.CaptureMs), fiveFrames.map(([ms]) => ms), 'and recovery still replays it');
    }

    const dir = freshDir();
    assert.deepEqual(new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3 }).finish(), empty);
    assert.deepEqual(readdirSync(dir), [], 'a writer given no frame leaves its folder empty');
  }
  // LBA-REQ-110: a writer names its capture in index.owner.json only once it has made the series' journal itself, so a
  // folder already holding a series, its splits or only its journal, never gets this capture's name. An owner file
  // that cannot be written is removed, and no frame is journaled without it.
  {
    const empty = { NorthStarPath: '', Frames: [], Splits: [], Hits: [] };
    let dir = freshDir();
    const died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    const files = filesOf(dir);
    const refused = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, owner: 'capture-b' });
    assert.throws(() => refused.append(T(6), goldenPng(1)), { code: 'EEXIST' });
    assert.throws(() => refused.finish(), /was already in/);
    died.release();
    assert.deepEqual([await tdmsMod.tdmsSeriesOwnedBy(dir, 'capture-b'), filesOf(dir)], [false, files], 'a writer refused by an earlier series\' split does not name its capture');

    dir = freshDir();
    mkdirSync(dir);
    writeFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), '');
    const late = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, owner: 'capture-b' });
    assert.throws(() => late.append(T(1), goldenPng(1)), { code: 'EEXIST' });
    assert.throws(() => late.finish(), /was already in/);
    assert.deepEqual([existsSync(join(dir, tdmsMod.TDMS_OWNER_FILE)), readFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), 'utf8')], [false, ''],
      'nor one refused by an earlier series\' journal');

    dir = freshDir();
    let ownerFd;
    const io = {
      ...tdmsMod.nodeTdmsFileIo,
      open: (file) => { const fd = tdmsMod.nodeTdmsFileIo.open(file); if (basename(file) === tdmsMod.TDMS_OWNER_FILE) ownerFd = fd; return fd; },
      write: (fd, ...rest) => {
        if (fd === ownerFd) throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
        return tdmsMod.nodeTdmsFileIo.write(fd, ...rest);
      },
    };
    const unclaimed = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, owner: 'capture-c', io });
    assert.throws(() => unclaimed.append(T(1), goldenPng(1)), { code: 'EIO' });
    assert.deepEqual(unclaimed.finish(), empty, 'a frame whose owner file failed is not committed');
    assert.deepEqual([existsSync(join(dir, tdmsMod.TDMS_OWNER_FILE)), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))], [false, false],
      'and the owner file that failed is removed');
  }
  // LBA-REQ-110: index.json lists only splits that are still the files the writer created: a split or its index moved,
  // removed or replaced before finish, after a rollover too, leaves the series unpublished, its journal kept for a
  // recovery, which still finds every frame in the splits as they now are.
  for (const [why, spoil] of [
    ['a closed split replaced', (dir) => { copyFileSync(join(dir, 'images-00001.tdms'), join(dir, 'copy')); rmSync(join(dir, 'images-00001.tdms')); renameSync(join(dir, 'copy'), join(dir, 'images-00001.tdms')); return 'images-00001.tdms'; }],
    ['a closed split\'s index replaced', (dir) => { copyFileSync(join(dir, 'images-00001.tdms_index'), join(dir, 'copy')); renameSync(join(dir, 'copy'), join(dir, 'images-00001.tdms_index')); return 'images-00001.tdms_index'; }],
    ['the open split moved away', (dir) => { renameSync(join(dir, 'images-00002.tdms'), `${dir}-moved.tdms`); return 'images-00002.tdms'; }],
  ]) {
    const dir = freshDir();
    const writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, capBytes: STREAM_HEADER_RGBA + SEGMENT_5x3 });
    writer.append(T(1), goldenPng(1));
    writer.append(T(2), goldenPng(2));
    const name = spoil(dir);
    assert.throws(() => writer.finish(), (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY'
      && error.message === `${name} is no longer the file TDMS wrote (it was moved, removed or replaced), so index.json is not written and the journal stays for recovery`,
    `${why} before finish is not published`);
    assert.deepEqual([readdirSync(dir).filter((n) => n.startsWith('index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))], [[], true],
      `${why}: no index.json, nor the temporary file it was written to, and the journal stays`);
    const recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.equal(recovered.Frames.length, name === 'images-00002.tdms' ? 1 : 2, `${why}: recovery publishes the frames still in the series' splits`);
  }
  {
    const finishedDir = freshDir();
    const finished = dying(finishedDir);
    for (const [ms, png] of fiveFrames) finished.writer.append(ms, png);
    assert.ok(existsSync(join(finishedDir, tdmsMod.TDMS_JOURNAL_FILE)), 'the journal is written as frames go in');
    const expected = finished.writer.finish();
    assert.deepEqual([expected.Frames.length, expected.Splits.length, existsSync(join(finishedDir, tdmsMod.TDMS_JOURNAL_FILE))], [5, 3, false], 'finish removes the journal');
    assert.deepEqual(await tdmsMod.recoverTdmsSeries(finishedDir), expected, 'a whole index.json is returned as it is');
    assert.equal(await tdmsMod.readTdmsManifest(freshDir()), undefined, 'a folder without index.json has no manifest');

    // The worker died while writing frame 6: two closed splits, an open one, a torn tail and no index.json.
    let dir = freshDir();
    let died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    appendFileSync(join(dir, 'images-00003.tdms'), Buffer.alloc(99, 7));
    appendFileSync(join(dir, 'images-00003.tdms_index'), Buffer.alloc(33, 7));
    writeFileSync(join(dir, 'images-00004.tdms'), Buffer.alloc(STREAM_HEADER_RGBA, 1));
    writeFileSync(join(dir, 'images-00004.tdms_index'), Buffer.alloc(STREAM_HEADER_RGBA, 1));
    let recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual(splitNames(recovered), splitNames(expected), 'the recovered manifest is the one finish would have written');
    // images-00004 holds no journaled frame: nothing proves the writer made it, so recovery leaves it.
    const withoutStray = (files) => Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith('images-00004.')));
    assert.deepEqual(withoutStray(filesOf(dir)), filesOf(finishedDir),
      'the torn tail is cut off both files, and the journal goes once index.json is written');
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('images-00004.')).sort(), ['images-00004.tdms', 'images-00004.tdms_index'],
      'a split the journal does not name is not proven the writer\'s, so it is not removed');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')), recovered);

    // A closed split whose size is not the one journaled is left out with its frames.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    appendFileSync(join(dir, 'images-00001.tdms'), Buffer.alloc(1));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath))], [[T(3), T(4), T(5)], ['images-00002.tdms', 'images-00003.tdms']]);
    assert.ok(!existsSync(join(dir, 'images-00001.tdms')) && !existsSync(join(dir, 'images-00001.tdms_index')), 'and its files are removed');
    assert.equal(tdmsMod.tdmsStreamResult(RGBA_5x3, dir, recovered).firstSplitPath, join(dir, 'images-00002.tdms'),
      'the split to open in Measurement Data Viewer is the first one kept');

    // A closed split that is missing is left out with its frames.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    died.release();
    rmSync(join(dir, 'images-00002.tdms'));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath))], [[T(1), T(2), T(5)], ['images-00001.tdms', 'images-00003.tdms']]);

    // A closed split whose index is not the size journaled for its last frame, or is missing, is left out with its
    // frames: Measurement Data Viewer reads a split through its index.
    for (const [why, spoil] of [['a short', (f) => truncateSync(f, STREAM_HEADER_RGBA)], ['a longer', (f) => appendFileSync(f, Buffer.alloc(1))], ['a missing', (f) => rmSync(f)]]) {
      dir = freshDir();
      died = dying(dir);
      for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
      died.release();
      spoil(join(dir, 'images-00002.tdms_index'));
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), existsSync(join(dir, 'images-00002.tdms'))],
        [[T(1), T(2), T(5)], ['images-00001.tdms', 'images-00003.tdms'], false], `${why} index of a closed split`);
    }
    // A Split record with no frame journaled for its split before it has no index length to check: it is left out.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    died.release();
    const lines = readFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), 'utf8').split('\n');
    writeFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), lines.filter((line) => !(line.startsWith('{"Frame"') && line.includes('images-00001.tdms"'))).join('\n'));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual(recovered.Splits.map((s) => basename(s.SplitPath)), ['images-00002.tdms', 'images-00003.tdms'], 'a closed split without journaled frames');

    // LBA-REQ-110: a closed split whose journaled size ends before a frame journaled in it (its file cut to that size,
    // so the size check passes) is left out with its frames, so the index.json published is one a reader takes.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    died.release();
    const shortSize = statSync(join(dir, 'images-00001.tdms')).size - 1;
    const shortLines = readFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), 'utf8').split('\n').map((line) => {
      if (!(line.startsWith('{"Split"') && line.includes('images-00001.tdms"'))) return line;
      const record = JSON.parse(line);
      record.Split.ByteSize = shortSize;
      return JSON.stringify(record);
    });
    writeFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), shortLines.join('\n'));
    truncateSync(join(dir, 'images-00001.tdms'), shortSize);
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), existsSync(join(dir, 'images-00001.tdms')), await tdmsMod.readTdmsManifest(dir)],
      [[T(3), T(4), T(5)], ['images-00002.tdms', 'images-00003.tdms'], false, JSON.parse(JSON.stringify(recovered))],
      'a closed split shorter than a frame journaled in it is left out with its frames, and the index.json written is taken');

    // A file recovery cannot read or change for another reason than being missing (EIO, EACCES; here an index.json or
    // journal that is a folder, and an lstat, open or cut through the open handle that fails with EIO) is not taken for
    // a missing or invalid one: recovery fails before it changes any file, so a later one still has every frame.
    const splitFilesOf = (d) => Object.fromEntries(readdirSync(d).filter((name) => name.startsWith('images-')).sort().map((name) => [name, sha(readFileSync(join(d, name)))]));
    const unfinished = () => {
      const d = freshDir();
      const w = dying(d);
      for (const [ms, png] of fiveFrames) w.writer.append(ms, png);
      w.release();
      appendFileSync(join(d, 'images-00003.tdms'), Buffer.alloc(99, 7));
      writeFileSync(join(d, 'images-00004.tdms'), Buffer.alloc(STREAM_HEADER_RGBA, 1));
      return d;
    };
    // An unfinished series whose first split lost its index: recovery leaves that split out and removes images-00001.tdms.
    const leftOut = () => {
      const d = unfinished();
      rmSync(join(d, 'images-00001.tdms_index'));
      return d;
    };
    // `ftruncate` fails the cut through the handle opened on `file`; any other method fails its call on `file`.
    const failing = async (method, file, run) => {
      const patched = method === 'ftruncate' ? 'open' : method;
      const real = fsp[patched];
      const eio = (call, target) => Promise.reject(Object.assign(new Error(`EIO: i/o error, ${call} '${target}'`), { code: 'EIO' }));
      fsp[patched] = method === 'ftruncate'
        ? async (target, ...rest) => {
          const handle = await real.call(fsp, target, ...rest);
          if (String(target) === file) handle.truncate = () => eio('ftruncate', target);
          return handle;
        }
        : (target, ...rest) => (String(target) === file ? eio(method, target) : real.call(fsp, target, ...rest));
      try {
        return await run();
      } finally {
        fsp[patched] = real;
      }
    };
    for (const [why, unreadable, code] of [['an index.json', 'index.json', 'EISDIR'], ['a journal', tdmsMod.TDMS_JOURNAL_FILE, 'EISDIR']]) {
      dir = unfinished();
      rmSync(join(dir, unreadable), { force: true });
      mkdirSync(join(dir, unreadable));
      const kept = splitFilesOf(dir);
      // A folder at index.json could not be replaced by the rebuilt one, so recovery fails before the replay cuts the
      // torn split back.
      await assert.rejects(tdmsMod.recoverTdmsSeries(dir), { code }, `${why} that cannot be read or replaced fails recovery`);
      assert.deepEqual(splitFilesOf(dir), kept, `${why} that cannot be read or replaced leaves every split file as it was, the rejected and stray ones too`);
      assert.deepEqual([existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), readdirSync(dir).filter((name) => name.startsWith('index.json.'))], [true, []],
        `${why} that cannot be read or replaced keeps the journal for a later recovery, and leaves no temporary index.json`);
    }
    {
      // LBA-REQ-110: what is at index.json is looked at once the journal is replayed, not only as the folder was listed: a
      // folder made there since fails recovery with EISDIR before any split is cut.
      dir = unfinished();
      const kept = splitFilesOf(dir);
      const listed = dir;
      const realReaddir = fsp.readdir;
      fsp.readdir = async (target, ...rest) => {
        const names = await realReaddir.call(fsp, target, ...rest);
        if (String(target) === listed) {
          fsp.readdir = realReaddir;
          mkdirSync(join(listed, 'index.json'));
        }
        return names;
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(dir), { code: 'EISDIR' }, 'a folder made at index.json after the series folder was listed fails recovery');
      } finally {
        fsp.readdir = realReaddir;
      }
      assert.deepEqual([splitFilesOf(dir), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))], [kept, true], 'and no split is cut, and the journal stays');
    }
    {
      // LBA-REQ-110: with no journal, whether index.json is missing or not taken is what its read finds, not the listing:
      // an invalid index.json made after the folder was listed is not replaced, and recovery fails with TDMS_VERIFY.
      const d = freshDir();
      mkdirSync(d);
      const realReaddir = fsp.readdir;
      fsp.readdir = async (target, ...rest) => {
        const names = await realReaddir.call(fsp, target, ...rest);
        if (String(target) === d) {
          fsp.readdir = realReaddir;
          writeFileSync(join(d, 'index.json'), 'not a manifest');
        }
        return names;
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(d), { code: 'TDMS_VERIFY' }, 'an invalid index.json made after the folder was listed fails recovery');
      } finally {
        fsp.readdir = realReaddir;
      }
      assert.deepEqual([readdirSync(d), readFileSync(join(d, 'index.json'), 'utf8')], [['index.json'], 'not a manifest'], 'and is left as it was');
      // With neither a journal nor an index.json, no frame was committed: recovery returns an empty series and writes nothing.
      const empty = freshDir();
      mkdirSync(empty);
      writeFileSync(join(empty, 'stray.txt'), 'not the series');
      assert.deepEqual([await tdmsMod.recoverTdmsSeries(empty), readdirSync(empty)], [{ NorthStarPath: '', Frames: [], Splits: [], Hits: [] }, ['stray.txt']],
        'a folder with neither file recovers an empty series, and no index.json is published');
    }
    {
      // LBA-REQ-110: a read that returns fewer bytes than asked is not the end of a split or its index: recovery reads
      // on until the bytes asked for are in, so a drive that hands back a few bytes a read recovers the same series.
      const expected = splitNames(JSON.parse(JSON.stringify(await tdmsMod.recoverTdmsSeries(unfinished()))));
      const d = unfinished();
      const realOpen = fsp.open;
      fsp.open = async (target, ...rest) => {
        const handle = await realOpen.call(fsp, target, ...rest);
        if (basename(String(target)).startsWith('images-')) {
          const read = handle.read.bind(handle);
          handle.read = (buffer, offset, length, position) => read(buffer, offset, Math.min(length, 7), position);
        }
        return handle;
      };
      let short;
      try {
        short = await tdmsMod.recoverTdmsSeries(d);
      } finally {
        fsp.open = realOpen;
      }
      assert.deepEqual([splitNames(JSON.parse(JSON.stringify(short))), existsSync(join(d, 'images-00003.tdms'))], [expected, true],
        'short reads of a split and its index recover every split and frame a whole read does');
    }
    {
      // LBA-REQ-110: the journal goes only while its name still leads to the journal replayed: one put at its name since
      // (here once index.json is in place) is left as it is, and recovery fails with TDMS_VERIFY.
      dir = unfinished();
      const journalFile = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
      const realRename = fsp.rename;
      fsp.rename = async (from, to, ...rest) => {
        await realRename.call(fsp, from, to, ...rest);
        if (String(to) === join(dir, 'index.json')) {
          renameSync(journalFile, `${journalFile}.replayed`);
          writeFileSync(journalFile, 'another journal\n');
        }
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(dir), {
          code: 'TDMS_VERIFY',
          message: `${tdmsMod.TDMS_JOURNAL_FILE} is no longer the journal recovery replayed (it was replaced), so it is left as it is`,
        }, 'a journal replaced once index.json is in place fails recovery');
      } finally {
        fsp.rename = realRename;
      }
      assert.deepEqual([readFileSync(journalFile, 'utf8'), existsSync(join(dir, 'index.json'))], ['another journal\n', true], 'and the journal now at its name is kept');
    }
    {
      // LBA-REQ-110: recovery keeps the owner file identity from its snapshot through cleanup; replacing it after
      // publication stops recovery before the journal is removed, even if the replacement repeats the same token.
      dir = unfinished();
      const ownerFile = join(dir, tdmsMod.TDMS_OWNER_FILE);
      const ownerText = `${JSON.stringify({ Capture: 'capture-a' })}\n`;
      writeFileSync(ownerFile, ownerText);
      const journalFile = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
      const realRename = fsp.rename;
      fsp.rename = async (from, to, ...rest) => {
        await realRename.call(fsp, from, to, ...rest);
        if (String(to) === join(dir, 'index.json')) {
          renameSync(ownerFile, `${ownerFile}.replaced`);
          writeFileSync(ownerFile, ownerText);
        }
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(dir, () => false, 'capture-a'), { code: 'TDMS_NOT_OWNED' },
          'recovery stops when its owner file identity changes after publication');
      } finally {
        fsp.rename = realRename;
      }
      assert.deepEqual([existsSync(join(dir, 'index.json')), existsSync(journalFile), existsSync(`${ownerFile}.replaced`), readFileSync(ownerFile, 'utf8')],
        [true, true, true, ownerText], 'the journal and replacement owner are left untouched');
    }
    {
      // LBA-REQ-110: a published manifest without a journal is returned only if the owner token and its snapshot
      // identity still match after the manifest read.
      const d = freshDir();
      const writer = new tdmsMod.TdmsSeriesWriter(d, { stream: RGBA_5x3, owner: 'capture-a' });
      writer.append(T(1), goldenPng(1));
      writer.finish();
      const ownerFile = join(d, tdmsMod.TDMS_OWNER_FILE);
      const ownerText = readFileSync(ownerFile, 'utf8');
      const realOpen = fsp.open;
      fsp.open = async (target, ...rest) => {
        const handle = await realOpen.call(fsp, target, ...rest);
        if (String(target) === join(d, 'index.json')) {
          renameSync(ownerFile, `${ownerFile}.replaced`);
          writeFileSync(ownerFile, ownerText);
        }
        return handle;
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(d, () => false, 'capture-a'), { code: 'TDMS_NOT_OWNED' },
          'recovery does not return a published manifest after its owner file identity changes during the read');
      } finally {
        fsp.open = realOpen;
      }
      assert.deepEqual([existsSync(join(d, 'index.json')), existsSync(join(d, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(`${ownerFile}.replaced`), readFileSync(ownerFile, 'utf8')],
        [true, false, true, ownerText], 'the published manifest stays, and recovery changes no file');
    }
    {
      // A whole index.json that cannot be checked or opened for another reason than being missing (EIO) is not taken
      // for a missing one.
      const d = freshDir();
      const w = new tdmsMod.TdmsSeriesWriter(d, { stream: RGBA_5x3 });
      w.append(T(1), goldenPng(1));
      w.finish();
      for (const method of ['lstat', 'open']) {
        await failing(method, join(d, 'index.json'), () => assert.rejects(tdmsMod.readTdmsManifest(d), { code: 'EIO' }, `an EIO from ${method} on index.json is thrown`));
      }
      assert.equal((await tdmsMod.readTdmsManifest(d))?.Frames.length, 1, 'the same index.json, read without a failure, is published');
    }
    {
      // LBA-REQ-110: once index.json is in place the series is recovered. A removal that fails after it ends the clean-up
      // there: recovery returns the manifest published, the journal and the split left out stay, and a later recovery
      // replays the journal kept and publishes the same series, then removes them.
      dir = leftOut();
      const expected = await tdmsMod.recoverTdmsSeries(leftOut());
      recovered = await failing('rm', join(dir, 'images-00001.tdms'), () => tdmsMod.recoverTdmsSeries(dir));
      assert.deepEqual([JSON.parse(JSON.stringify(recovered)).Frames.map((f) => f.CaptureMs), existsSync(join(dir, 'index.json')), existsSync(join(dir, 'images-00001.tdms')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
        [[T(3), T(4), T(5)], true, true, true], 'a removal that fails once index.json is in place does not fail recovery');
      assert.deepEqual(expected.Frames.map((f) => f.CaptureMs), [T(3), T(4), T(5)]);
      assert.deepEqual([await tdmsMod.recoverTdmsSeries(dir), existsSync(join(dir, 'images-00001.tdms')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
        [recovered, false, false], 'and a later recovery replays the journal kept, publishes the same series and removes what is left out');
    }
    {
      // LBA-REQ-110: a journal is what the series' writer committed, so recovery replays it even beside a whole
      // index.json, which an earlier series, or this one before it journaled more frames, could have published: the
      // series recovered holds every frame journaled, not only those that index.json names.
      const d = unfinished();
      const full = JSON.parse(JSON.stringify(await tdmsMod.recoverTdmsSeries(unfinished())));
      const inD = (entry) => ({ ...entry, SplitPath: join(d, basename(entry.SplitPath)) });
      const older = { ...full, Frames: full.Frames.slice(0, 1).map(inD), Splits: full.Splits.slice(0, 1).map(inD) };
      writeFileSync(join(d, 'index.json'), JSON.stringify(older));
      assert.deepEqual((await tdmsMod.readTdmsManifest(d))?.Frames.length, 1, 'the older index.json is whole');
      recovered = await tdmsMod.recoverTdmsSeries(d);
      assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), JSON.parse(readFileSync(join(d, 'index.json'), 'utf8')).Frames.length, existsSync(join(d, tdmsMod.TDMS_JOURNAL_FILE))],
        [full.Frames.map((f) => f.CaptureMs), full.Frames.length, false], 'a whole index.json beside a journal is replaced by the series the journal holds');
    }
    for (const [method, name] of [
      ['lstat', 'images-00001.tdms'], ['lstat', 'images-00001.tdms_index'], ['lstat', 'images-00003.tdms'], ['open', 'images-00003.tdms'],
      ['lstat', 'images-00003.tdms_index'], ['open', 'images-00003.tdms_index'], ['ftruncate', 'images-00003.tdms'], ['ftruncate', 'images-00003.tdms_index'],
    ]) {
      dir = unfinished();
      const kept = splitFilesOf(dir);
      await failing(method, join(dir, name), () => assert.rejects(tdmsMod.recoverTdmsSeries(dir), { code: 'EIO' }, `an EIO from ${method} on ${name} fails recovery`));
      assert.ok(existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)) && !existsSync(join(dir, 'index.json')), `an EIO from ${method} on ${name} keeps the journal and publishes nothing`);
      // Only the index's cut comes after a change: the split was cut back to its journaled length first.
      if (!(method === 'ftruncate' && name === 'images-00003.tdms_index')) assert.deepEqual(splitFilesOf(dir), kept, `an EIO from ${method} on ${name} changes no split file`);
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      assert.deepEqual(splitNames(recovered), splitNames(expected), `once ${name} can be ${method === 'lstat' ? 'read' : method === 'open' ? 'opened' : 'cut'}, a later recovery has every frame`);
    }

    // A split file that is a link, hard or symbolic, is not the series' own: a closed or open split, or an open
    // split's index, that is one is left out with its frames, nothing is read or cut through it, and only its name in
    // the folder is removed, not the file it names.
    for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
      let linked = true;
      for (const [name, frames, splits] of [
        ['images-00001.tdms', [T(3), T(4), T(5)], ['images-00002.tdms', 'images-00003.tdms']],
        ['images-00003.tdms', [T(1), T(2), T(3), T(4)], ['images-00001.tdms', 'images-00002.tdms']],
        ['images-00003.tdms_index', [T(1), T(2), T(3), T(4)], ['images-00001.tdms', 'images-00002.tdms']],
      ]) {
        dir = unfinished();
        const outside = `${dir}-${name}`;
        copyFileSync(join(dir, name), outside);
        rmSync(join(dir, name));
        try {
          link(outside, join(dir, name));
        } catch (error) {
          // Windows grants symbolic links only to administrators and Developer Mode.
          if (kind === 'symbolic' && error.code === 'EPERM') {
            linked = false;
            break;
          }
          throw error;
        }
        const outsideBytes = readFileSync(outside);
        recovered = await tdmsMod.recoverTdmsSeries(dir);
        const split = name.replace(/_index$/, '');
        assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), readdirSync(dir).filter((n) => n.startsWith(split))],
          [frames, splits, []], `a ${kind} link as ${name} is left out with its frames, and its names are removed`);
        assert.ok(readFileSync(outside).equals(outsideBytes), `the file a ${kind} link as ${name} names is neither cut nor removed`);
      }
      if (!linked) console.log(`capture-tdms: symbolic links cannot be made here; the ${kind} link cases are skipped`);
    }

    // An index.json that is not a whole manifest and is a link, hard or symbolic, to a file outside the series is
    // replaced by the index.json recovery writes (to a new file renamed over it), and the file it names is not written.
    // A temporary index.json left by a writer that died while finishing is removed.
    for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
      dir = unfinished();
      const outside = `${dir}-index.json`;
      writeFileSync(outside, 'not a manifest');
      try {
        link(outside, join(dir, 'index.json'));
      } catch (error) {
        if (kind === 'symbolic' && error.code === 'EPERM') {
          console.log('capture-tdms: symbolic links cannot be made here; the symbolic index.json case of recovery is skipped');
          continue;
        }
        throw error;
      }
      // A temporary index.json of this process is a writer's that died while finishing; one of another process is not
      // proven a writer's of this series, so it stays.
      const ownTemp = `index.json.${process.pid}.0123456789ab.tmp`;
      const otherTemp = `index.json.${process.pid + 1}.0123456789ab.tmp`;
      writeFileSync(join(dir, ownTemp), '{"Frames":');
      writeFileSync(join(dir, otherTemp), '{"Frames":');
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      assert.equal(readFileSync(outside, 'utf8'), 'not a manifest', `recovery does not write through a ${kind} link at index.json`);
      const index = join(dir, 'index.json');
      assert.deepEqual([lstatSync(index).isFile(), statSync(index).nlink, JSON.parse(readFileSync(index, 'utf8')).Frames.length, readdirSync(dir).filter((name) => name.startsWith('index.json.')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE))],
        [true, 1, recovered.Frames.length, [otherTemp], false], `the ${kind} link is replaced by the recovered index.json, this process's stale temporary file is removed and another's kept, and the journal goes`);
    }

    // LBA-REQ-110: a journal that is a link, hard or symbolic, is not the series' own (here another series' journal):
    // recovery does not replay it, as that would publish the other series' frames, and fails before it changes any
    // file; the other series still recovers its own frames.
    for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
      dir = unfinished();
      const other = unfinished();
      const journal = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
      rmSync(journal);
      try {
        link(join(other, tdmsMod.TDMS_JOURNAL_FILE), journal);
      } catch (error) {
        if (kind === 'symbolic' && error.code === 'EPERM') {
          console.log('capture-tdms: symbolic links cannot be made here; the symbolic journal case of recovery is skipped');
          continue;
        }
        throw error;
      }
      const before = splitFilesOf(dir);
      await assert.rejects(tdmsMod.recoverTdmsSeries(dir), {
        code: 'TDMS_VERIFY',
        message: `${tdmsMod.TDMS_JOURNAL_FILE} is not the series' own (a link, a file with another name, or one replaced while it was opened), so it is not replayed`,
      }, `a journal that is a ${kind} link is not replayed`);
      assert.deepEqual([splitFilesOf(dir), existsSync(join(dir, 'index.json')), lstatSync(journal).isFile() || lstatSync(journal).isSymbolicLink()], [before, false, true],
        `and recovery changes no file, writes no index.json and keeps the ${kind} link`);
      rmSync(journal);
      assert.equal((await tdmsMod.recoverTdmsSeries(other)).Frames.length, 5, `the series a ${kind} link as journal names recovers its own frames`);
    }

    // LBA-REQ-110: a whole index.json that is a link, hard or symbolic, is not the series' own (here another series'
    // index.json): readTdmsManifest takes it for none, so recovery does not return the other series. It replays the
    // journal and replaces the link, and the other series' index.json is left as it was.
    for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
      dir = unfinished();
      const other = freshDir();
      const otherWriter = new tdmsMod.TdmsSeriesWriter(other, { stream: RGBA_5x3 });
      otherWriter.append(T(9), goldenPng(1));
      otherWriter.finish();
      const otherIndex = join(other, 'index.json');
      const otherText = readFileSync(otherIndex, 'utf8');
      try {
        link(otherIndex, join(dir, 'index.json'));
      } catch (error) {
        if (kind === 'symbolic' && error.code === 'EPERM') {
          console.log('capture-tdms: symbolic links cannot be made here; the symbolic whole index.json case is skipped');
          continue;
        }
        throw error;
      }
      assert.equal(await tdmsMod.readTdmsManifest(dir), undefined, `a whole index.json that is a ${kind} link is not taken as published`);
      const expected = await tdmsMod.recoverTdmsSeries(unfinished());
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      const index = join(dir, 'index.json');
      assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), readFileSync(otherIndex, 'utf8') === otherText, lstatSync(index).isFile(), statSync(index).nlink],
        [expected.Frames.map((f) => f.CaptureMs), true, true, 1], `recovery replays the journal over a ${kind} link at index.json, and the series it names is untouched`);
    }

    // An index.json replaced between its check and its opening is not the file checked: it is taken for none.
    {
      const d = freshDir();
      const w = new tdmsMod.TdmsSeriesWriter(d, { stream: RGBA_5x3 });
      w.append(T(1), goldenPng(1));
      w.finish();
      const target = join(d, 'index.json');
      const realOpen = fsp.open;
      fsp.open = async (file, ...rest) => {
        if (String(file) === target) {
          copyFileSync(target, `${target}.copy`);
          renameSync(`${target}.copy`, target);
        }
        return realOpen.call(fsp, file, ...rest);
      };
      try {
        assert.equal(await tdmsMod.readTdmsManifest(d), undefined, 'an index.json replaced while it was opened is not taken as published');
      } finally {
        fsp.open = realOpen;
      }
    }

    // An open split replaced between its check and its opening is not the file checked: it is left out with its
    // frames, even when the file put in its place holds the same bytes.
    dir = unfinished();
    {
      const target = join(dir, 'images-00003.tdms');
      const realOpen = fsp.open;
      fsp.open = async (file, ...rest) => {
        if (String(file) === target) {
          copyFileSync(target, `${target}.copy`);
          renameSync(`${target}.copy`, target);
        }
        return realOpen.call(fsp, file, ...rest);
      };
      try {
        recovered = await tdmsMod.recoverTdmsSeries(dir);
      } finally {
        fsp.open = realOpen;
      }
      assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), existsSync(target)],
        [[T(1), T(2), T(3), T(4)], ['images-00001.tdms', 'images-00002.tdms'], false], 'an open split replaced while it was opened is left out with its frames');
    }

    // A stop that comes while an open split is being opened closes the handle the open returns, without checking the
    // file through it, and changes no file.
    dir = unfinished();
    {
      const target = join(dir, 'images-00003.tdms');
      const realOpen = fsp.open;
      const seen = { stat: 0, close: 0 };
      let stopping = false;
      fsp.open = async (file, ...rest) => {
        const handle = await realOpen.call(fsp, file, ...rest);
        if (String(file) === target) {
          stopping = true;
          const { stat, close } = { stat: handle.stat.bind(handle), close: handle.close.bind(handle) };
          handle.stat = (...args) => ((seen.stat += 1), stat(...args));
          handle.close = (...args) => ((seen.close += 1), close(...args));
        }
        return handle;
      };
      const before = filesOf(dir);
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(dir, () => stopping), /recovery stopped/);
      } finally {
        fsp.open = realOpen;
      }
      assert.deepEqual([seen, filesOf(dir)], [{ stat: 0, close: 1 }, before], 'a stop while a split was being opened closes its handle unchecked, and no file is changed');
    }

    // An open split, or its index, shorter than journaled is left out with its frames.
    for (const shorter of ['images-00003.tdms', 'images-00003.tdms_index']) {
      dir = freshDir();
      died = dying(dir);
      for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
      truncateSync(join(dir, shorter), STREAM_HEADER_RGBA);
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      died.release();
      assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.length, existsSync(join(dir, 'images-00003.tdms'))], [[T(1), T(2), T(3), T(4)], 2, false], `a short ${shorter}`);
    }

    // An open split that is missing is left out with its frames, and its index goes with it.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    died.release();
    rmSync(join(dir, 'images-00003.tdms'));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.length, existsSync(join(dir, 'images-00003.tdms_index'))], [[T(1), T(2), T(3), T(4)], 2, false],
      'a missing open split');

    // A split number taken again before the new file journaled a frame: as long as the old one, with other pixels.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    const other = dying(freshDir());
    other.writer.append(T(5), goldenPng(9));
    writeFileSync(join(dir, 'images-00003.tdms'), readFileSync(join(other.writer.dir, 'images-00001.tdms')));
    other.release();
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.length, existsSync(join(dir, 'images-00003.tdms'))], [[T(1), T(2), T(3), T(4)], 2, false],
      'a split whose frames do not read back with their journaled pixels is left out');

    // A torn split's number taken again after the new file journaled a frame: the frame's offset is below the
    // length journaled for that number, so the torn split's frames are left out. Writes: two headers, then four per
    // frame; frame 2's pixels fail and cutting the split back fails too.
    dir = freshDir();
    died = dying(dir, { failWrite: (n) => n === 8, failTruncate: (n) => n === 1 });
    died.writer.append(T(1), goldenPng(1));
    assert.throws(() => died.writer.append(T(2), goldenPng(2)), /could not be cut back/);
    died.writer.append(T(3), goldenPng(3));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual([recovered.Frames.map((f) => [f.CaptureMs, basename(f.SplitPath)]), recovered.Splits.map((s) => [basename(s.SplitPath), s.ByteSize])],
      [[[T(3), 'images-00001.tdms']], [['images-00001.tdms', STREAM_HEADER_RGBA + SEGMENT_5x3]]], 'only the frame of the new file is recovered');
    assert.equal(recovered.Splits[0].Sha256Hex, sha(readFileSync(join(dir, 'images-00001.tdms'))));

    // The journal is replayed up to its first line that is not a whole record of the writer's; a line without its
    // newline is not read.
    const oneSplit = (cut) => {
      const d = freshDir();
      const w = dying(d, { capBytes: undefined });
      for (const [ms, png] of fiveFrames) w.writer.append(ms, png);
      const journal = join(d, tdmsMod.TDMS_JOURNAL_FILE);
      writeFileSync(journal, cut(readFileSync(journal, 'utf8').split('\n')));
      return { d, w };
    };
    const reshape = (line, change) => {
      const record = JSON.parse(line);
      change(record);
      return JSON.stringify(record);
    };
    const third = (change) => (lines) => [...lines.slice(0, 2), change(lines[2]), ...lines.slice(3)].join('\n');
    const splitRecord = (r) => ({ SplitPath: r.Frame.SplitPath, StartMs: 1, EndMs: 1, ByteSize: 1, Sha256Hex: 'A' });
    // A frame line padded, with a field of its own, to `bytes` bytes before its newline.
    const padded = (line, bytes) => {
      const bare = reshape(line, (r) => { r.Padding = ''; });
      return reshape(line, (r) => { r.Padding = 'x'.repeat(bytes - Buffer.byteLength(bare)); });
    };
    for (const [cut, kept, why] of [
      [third(() => '{"Frame":'), 2, 'a line that is not JSON'],
      [third(() => '{"Other":1}'), 2, 'a record of no known kind'],
      [third(() => 'null'), 2, 'a line that is JSON null'],
      [third((line) => reshape(line, (r) => { r.Split = splitRecord(r); r.Frame = null; })), 2, 'a line with a null Frame beside a whole Split'],
      [third((line) => reshape(line, (r) => { r.Split = splitRecord(r); })), 2, 'a line that is both a whole Frame and a whole Split record'],
      [third((line) => padded(line, tdmsMod.TDMS_JOURNAL_MAX_RECORD_BYTES + 1)), 2, 'a whole frame line one byte longer than a record can be'],
      [third((line) => reshape(line, (r) => delete r.Frame.PixelSha256Hex)), 2, 'a frame line without its pixel hash'],
      [third((line) => reshape(line, (r) => { r.Frame.ByteLength = String(r.Frame.ByteLength); })), 2, 'a frame line whose byte length is text'],
      [third((line) => reshape(line, (r) => { r.Frame.ByteLength = -1; r.SplitLength = r.Frame.AbsoluteByteOffset - 1; })), 2, 'a frame line whose byte length is negative, with its split length to match'],
      [third((line) => reshape(line, (r) => delete r.IndexLength)), 2, 'a frame line without its index length'],
      [third((line) => reshape(line, (r) => { r.Frame.SplitPath = 'C:\\x\\..\\other.tdms'; })), 2, 'a frame line naming a file that is not a split'],
      [third((line) => reshape(line, (r) => { r.Frame.SplitPath = `${r.Frame.SplitPath}_index`; })), 2, 'a frame line naming a split index'],
      // LBA-REQ-110: the writer journals a frame's split as ending where its pixels end; a split length past them would
      // keep bytes no frame was committed with, and one short of them would cut its pixels.
      [(lines) => `${[...lines.slice(0, 2), reshape(lines[2], (r) => { r.SplitLength += 1; })].join('\n')}\n`, 2, 'a last frame line whose split length is past its pixels'],
      [(lines) => `${[...lines.slice(0, 2), reshape(lines[2], (r) => { r.SplitLength -= 1; })].join('\n')}\n`, 2, 'a last frame line whose split length is short of its pixels'],
      [(lines) => `${lines.slice(0, 4).join('\n')}\n${lines[4].slice(0, 40)}`, 4, 'a last line cut short'],
      [(lines) => lines.slice(0, 5).join('\n'), 4, 'a last line that is whole JSON but lost its newline'],
    ]) {
      const { d, w } = oneSplit(cut);
      recovered = await tdmsMod.recoverTdmsSeries(d);
      w.release();
      assert.deepEqual(recovered.Frames.map((f) => f.CaptureMs), fiveFrames.slice(0, kept).map(([ms]) => ms), `replay stops at ${why}`);
      assert.equal(readFileSync(join(d, 'images-00001.tdms')).length, STREAM_HEADER_RGBA + kept * SEGMENT_5x3, `and the split is cut back to its last replayed frame (${why})`);
    }
    {
      // A whole record as long as a record can be is replayed.
      const { d, w } = oneSplit(third((line) => padded(line, tdmsMod.TDMS_JOURNAL_MAX_RECORD_BYTES)));
      recovered = await tdmsMod.recoverTdmsSeries(d);
      w.release();
      assert.deepEqual(recovered.Frames.map((f) => f.CaptureMs), fiveFrames.map(([ms]) => ms), 'a frame line as long as a record can be is replayed');
    }
    {
      // LBA-REQ-110: an open split's index is cut at its journaled length only where that length ends the last of a whole
      // entry per segment kept: one that ends inside an entry or past the last, or an entry that is not its segment's,
      // leaves the split out with its frames rather than publish an index cut in two or holding bytes of no entry.
      const lastIndexLength = (by) => (lines) => `${[...lines.slice(0, 4), reshape(lines[4], (r) => { r.IndexLength += by; })].join('\n')}\n`;
      const index = (d) => join(d, 'images-00001.tdms_index');
      for (const [cut, damage, why] of [
        [lastIndexLength(-10), () => undefined, 'an index length that ends inside the last entry'],
        [lastIndexLength(10), (d) => appendFileSync(index(d), Buffer.alloc(10)), 'an index length past the last entry, over bytes of none'],
        [(lines) => lines.join('\n'), (d) => { const bytes = readFileSync(index(d)); bytes[bytes.length - 1] ^= 0xff; writeFileSync(index(d), bytes); }, 'an index entry whose metadata is not its segment\'s'],
        [(lines) => lines.join('\n'), (d) => { const bytes = readFileSync(index(d)); bytes.write('TDSm', STREAM_HEADER_RGBA, 'latin1'); writeFileSync(index(d), bytes); }, 'an index entry without its TDSh tag'],
      ]) {
        const { d, w } = oneSplit(cut);
        damage(d);
        recovered = await tdmsMod.recoverTdmsSeries(d);
        w.release();
        assert.deepEqual([recovered.Frames, recovered.Splits, existsSync(join(d, 'images-00001.tdms')), existsSync(index(d))], [[], [], false, false],
          `an open split whose index does not end its journaled length with a whole entry for each segment is left out with its frames: ${why}`);
      }
    }
    // A Split line without its hash stops replay there: its split is taken as still open, and the later splits as
    // never journaled.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    died.release();
    const shapeFile = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
    writeFileSync(shapeFile, readFileSync(shapeFile, 'utf8').split('\n')
      .map((line) => (line.startsWith('{"Split"') && line.includes('images-00001.tdms"') ? reshape(line, (r) => delete r.Split.Sha256Hex) : line)).join('\n'));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    assert.deepEqual([recovered.Frames.map((f) => f.CaptureMs), recovered.Splits.map((s) => basename(s.SplitPath)), existsSync(join(dir, 'images-00002.tdms'))],
      [[T(1), T(2)], ['images-00001.tdms'], true], 'replay stops at a Split line without its hash, and a split named only after it is not removed');

    // The manifest lists splits by number, whatever order the journal closed them in.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    const journalFile = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
    const journalLines = readFileSync(journalFile, 'utf8').split('\n');
    const closings = journalLines.flatMap((line, i) => (line.startsWith('{"Split"') ? [i] : []));
    assert.equal(closings.length, 2, 'two splits were closed');
    // Split 1 is closed after split 2, each still after its own frames.
    journalLines.splice(closings[1], 0, ...journalLines.splice(closings[0], 1));
    writeFileSync(journalFile, journalLines.join('\n'));
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual(recovered.Splits.map((s) => basename(s.SplitPath)), ['images-00001.tdms', 'images-00002.tdms', 'images-00003.tdms'],
      'splits are listed by number even when the journal closed them out of order');

    // An index.json that is not whole is replaced from the journal.
    for (const partial of ['{"Frames": [', '{"Frames": 1, "Splits": []}', '{"Frames":[null],"Splits":[]}', '{"Frames":[],"Splits":[{"SplitPath":1}]}']) {
      const { d, w } = oneSplit((lines) => lines.join('\n'));
      writeFileSync(join(d, 'index.json'), partial);
      recovered = await tdmsMod.recoverTdmsSeries(d);
      w.release();
      assert.equal(recovered.Frames.length, 5, `index.json ${partial} is not whole`);
    }
    // LBA-REQ-110: an index.json with a frame outside the splits it lists is not whole either: the frame's split is
    // not listed, or its bytes end past the split's size. One whose frame ends at its split's size is published. Nor is
    // one whose split is not a split name directly in the series folder: copied from another series' folder (whose
    // files a reader would open instead), relative, in a folder below it, or not named as the writer names a split.
    {
      const frameIn = (d, file = join(d, 'images-00001.tdms')) => ({ CaptureMs: 1, SplitPath: file, AbsoluteByteOffset: 100, ByteLength: 60, TdmsValueOffset: 0, Width: 5, Height: 3, PngSha256Hex: 'A', PixelSha256Hex: 'B' });
      const manifestOf = (frame, ...splits) => JSON.stringify({ NorthStarPath: '', Frames: [frame], Splits: splits.map(([file, size]) => ({ SplitPath: file, StartMs: 1, EndMs: 1, ByteSize: size, Sha256Hex: 'C' })), Hits: [] });
      const elsewhere = (d, file) => manifestOf(frameIn(d, file), [file, 160]);
      for (const [textOf, why] of [
        [(d) => manifestOf(frameIn(d)), 'a frame whose split is not listed'],
        [(d) => manifestOf(frameIn(d), [join(d, 'images-00002.tdms'), 160]), 'a frame whose split is not listed, beside another split'],
        [(d) => manifestOf(frameIn(d), [join(d, 'images-00001.tdms'), 159]), 'a frame that ends one byte past its split'],
        [(d) => { const frame = frameIn(d); delete frame.PixelSha256Hex; return manifestOf(frame, [join(d, 'images-00001.tdms'), 160]); }, 'a frame without its pixels\' SHA-256, in a split listed'],
        [(d) => elsewhere(d, join(`${d}-other-run`, 'images-00001.tdms')), 'a split, and its frame, in another series\' folder'],
        [(d) => elsewhere(d, 'images-00001.tdms'), 'a split named by a relative path'],
        [(d) => elsewhere(d, join(d, 'sub', 'images-00001.tdms')), 'a split in a folder below the series\''],
        [(d) => elsewhere(d, `${d}${sep}sub${sep}..${sep}images-00001.tdms`), 'a split named through a folder below and back up (..)'],
        [(d) => elsewhere(d, join(d, tdmsMod.TDMS_JOURNAL_FILE)), 'a split not named as the writer names one'],
        [(d) => { const manifest = JSON.parse(manifestOf(frameIn(d), [join(d, 'images-00001.tdms'), 160])); delete manifest.Splits[0].Sha256Hex; return JSON.stringify(manifest); }, 'a split without its SHA-256, holding its frame'],
      ]) {
        const { d, w } = oneSplit((lines) => lines.join('\n'));
        writeFileSync(join(d, 'index.json'), textOf(d));
        assert.equal(await tdmsMod.readTdmsManifest(d), undefined, `${why} is not a whole index.json`);
        recovered = await tdmsMod.recoverTdmsSeries(d);
        w.release();
        assert.deepEqual([recovered.Frames.length, recovered.Splits.map((s) => s.SplitPath)], [5, [join(d, 'images-00001.tdms')]], `${why}: the journal is replayed instead`);
      }
      const d = freshDir();
      mkdirSync(d);
      const atSize = manifestOf(frameIn(d), [join(d, 'images-00001.tdms'), 160]);
      writeFileSync(join(d, 'index.json'), atSize);
      assert.deepEqual(await tdmsMod.readTdmsManifest(d), JSON.parse(atSize), 'a frame that ends at its split\'s size is published');
      // With no journal to replay, an index.json not taken is not the series' to replace: recovery leaves it.
      const copied = elsewhere(d, join(`${d}-other-run`, 'images-00001.tdms'));
      writeFileSync(join(d, 'index.json'), copied);
      await assert.rejects(tdmsMod.recoverTdmsSeries(d), {
        code: 'TDMS_VERIFY',
        message: `index.json is not one this series published (not whole, not its own, or naming files outside its folder) and there is no ${tdmsMod.TDMS_JOURNAL_FILE} to recover the series from, so it is left as it is`,
      }, 'an index.json not taken, with no journal, fails recovery');
      assert.deepEqual([readdirSync(d), readFileSync(join(d, 'index.json'), 'utf8')], [['index.json'], copied], 'and is left as it was');
    }

    // Stopped before any change on the drive: everything stays for a later recovery.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    appendFileSync(join(dir, 'images-00003.tdms'), Buffer.alloc(99, 7));
    const before = filesOf(dir);
    await assert.rejects(tdmsMod.recoverTdmsSeries(dir, () => true), /recovery stopped/);
    died.release();
    assert.deepEqual(filesOf(dir), before, 'a stopped recovery changes no file and keeps the journal');

    // Stop is checked again before every read and every change, not only before the first one: the series folder and
    // the tdms folder it is in, the folder listing, the journal and index.json, each lstat, open and read-back chunk, and
    // each cut, removal and write is preceded by its own check, each change after both folders are checked again to be
    // still the ones recovery began in, and a stop at the last check keeps the journal next to the index.json written.
    const traced = async (d, stopAt = Infinity) => {
      const log = [];
      const real = { readdir: fsp.readdir, readFile: fsp.readFile, lstat: fsp.lstat, open: fsp.open, rm: fsp.rm, writeFile: fsp.writeFile, rename: fsp.rename };
      for (const method of Object.keys(real)) {
        fsp[method] = (target, ...rest) => {
          // index.json is written to a file of a new name each time.
          const name = String(target) === d ? '.' : String(target) === dirname(d) ? '..' : basename(String(target)).replace(/^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/, 'index.json.tmp');
          const ours = String(target).startsWith(d) || name === '..';
          if (ours) log.push(`${method} ${name}`);
          const result = real[method].call(fsp, target, ...rest);
          // A cut, and the temporary index.json's write and sync, go through the handle opened on the file.
          return method === 'open' && ours
            ? result.then((handle) => {
              for (const [call, label] of [['truncate', 'truncate'], ['stat', 'stat'], ['read', 'read'], ['writeFile', 'write'], ['sync', 'sync']]) {
                const own = handle[call].bind(handle);
                handle[call] = (...args) => (log.push(`${label} ${name}`), own(...args));
              }
              return handle;
            })
            : result;
        };
      }
      try {
        let checks = 0;
        const result = await tdmsMod.recoverTdmsSeries(d, () => (log.push('check'), (checks += 1) >= stopAt)).catch((error) => error);
        return { log, result };
      } finally {
        Object.assign(fsp, real);
      }
    };
    const whole = await traced(leftOut());
    // Before each change on the drive, both folders are checked again, each after a stop check, then a last stop check.
    const recheck = ['check', 'lstat .', 'check', 'lstat ..', 'check'];
    assert.deepEqual(whole.log, [
      'check', 'lstat .', 'check', 'lstat ..', 'check', 'readdir .',
      'check', `lstat ${tdmsMod.TDMS_JOURNAL_FILE}`, 'check', `open ${tdmsMod.TDMS_JOURNAL_FILE}`, 'check', `stat ${tdmsMod.TDMS_JOURNAL_FILE}`, 'check', `read ${tdmsMod.TDMS_JOURNAL_FILE}`, 'check', `read ${tdmsMod.TDMS_JOURNAL_FILE}`,
      'check', 'lstat index.json',
      'check', 'lstat images-00001.tdms', 'check', 'lstat images-00001.tdms_index', 'check', 'lstat images-00002.tdms', 'check', 'lstat images-00002.tdms_index',
      'check', 'lstat images-00003.tdms', 'check', 'open images-00003.tdms', 'check', 'stat images-00003.tdms',
      'check', 'lstat images-00003.tdms_index', 'check', 'open images-00003.tdms_index', 'check', 'stat images-00003.tdms_index',
      'check', 'read images-00003.tdms', 'check', 'read images-00003.tdms', 'check', 'read images-00003.tdms_index',
      ...recheck, 'truncate images-00003.tdms', ...recheck, 'truncate images-00003.tdms_index',
      ...recheck, 'open index.json.tmp', ...recheck, 'write index.json.tmp', 'check', 'sync index.json.tmp', ...recheck, 'rename index.json.tmp',
      ...recheck, 'rm images-00001.tdms', ...recheck, `lstat ${tdmsMod.TDMS_JOURNAL_FILE}`, 'check', `rm ${tdmsMod.TDMS_JOURNAL_FILE}`,
    ], 'every read and change on the drive is preceded by its own stop check: the series folder\'s and the tdms folder\'s checks, the journal\'s check, open, check through the handle and each read of a chunk (the last finds its end), what is at index.json once the journal is replayed, the one read-back chunk, the one block of the open split\'s segment heads and of its index\'s entries, and the temporary index.json\'s write and sync too; with a journal, index.json is not read; each cut, the temporary index.json, its write once it is open, its rename and each removal wait until both folders are checked again; index.json is written to a new file and renamed into place before a split file left out is removed, and before the journal goes, once what is at its name is checked to be the journal replayed; images-00004.tdms, never journaled, is not removed');
    // An open split whose index is shorter than journaled is left out by its size, before its split is read back.
    dir = unfinished();
    truncateSync(join(dir, 'images-00003.tdms_index'), STREAM_HEADER_RGBA);
    const shortIndex = await traced(dir);
    assert.deepEqual([shortIndex.log.includes('read images-00003.tdms'), shortIndex.result.Splits.map((s) => basename(s.SplitPath)).includes('images-00003.tdms')],
      [false, false], 'an open split whose index is shorter than journaled is left out without reading the split back');
    // A stop at each of the first four checks ends recovery before the series folder or the tdms folder is checked, the
    // folder is listed or the journal is read.
    for (const stopAt of [1, 2, 3, 4]) {
      dir = unfinished();
      const untouched = filesOf(dir);
      const early = await traced(dir, stopAt);
      assert.deepEqual([early.result.message, early.log, filesOf(dir)], ['recovery stopped', whole.log.slice(0, 2 * stopAt - 1), untouched],
        `a stop at check ${stopAt} ends recovery before its read, and no file is changed`);
    }
    {
      // LBA-REQ-110: a published series with no journal is returned as it is: its index.json is checked, opened, checked
      // again through the handle and read through it a chunk at a time, each after its own stop check, and a stop at any
      // of them, between two chunks too, ends recovery there.
      const d = freshDir();
      const w = new tdmsMod.TdmsSeriesWriter(d, { stream: RGBA_5x3 });
      w.append(T(1), goldenPng(1));
      const manifest = w.finish();
      const untouched = filesOf(d);
      const published = await traced(d);
      assert.deepEqual([published.log, published.result], [
        ['check', 'lstat .', 'check', 'lstat ..', 'check', 'readdir .', 'check', `lstat ${tdmsMod.TDMS_JOURNAL_FILE}`,
          'check', 'lstat index.json', 'check', 'open index.json', 'check', 'stat index.json', 'check', 'read index.json', 'check', 'read index.json'],
        JSON.parse(JSON.stringify(manifest)),
      ], 'a published index.json is read, once no journal is found, through a handle checked to be the file checked, each step after a stop check');
      for (let stopAt = 2; stopAt <= 9; stopAt += 1) {
        const stopped = await traced(d, stopAt);
        assert.deepEqual([stopped.result.message, stopped.log, filesOf(d)], ['recovery stopped', published.log.slice(0, 2 * stopAt - 1), untouched],
          `a stop at check ${stopAt} ends the reading of a published index.json there, and no file is changed`);
      }
    }
    dir = leftOut();
    const lastStop = await traced(dir, whole.log.filter((entry) => entry === 'check').length);
    assert.deepEqual([lastStop.result.Frames?.length, existsSync(join(dir, 'index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(join(dir, 'images-00001.tdms'))],
      [whole.result.Frames.length, true, true, false], 'a stop once index.json is in place ends the clean-up before the journal goes; the manifest published is returned');
    dir = leftOut();
    const pruneStop = await traced(dir, whole.log.slice(0, whole.log.indexOf('rm images-00001.tdms')).filter((entry) => entry === 'check').length);
    assert.deepEqual([pruneStop.result.Frames?.length, existsSync(join(dir, 'index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(join(dir, 'images-00001.tdms'))],
      [whole.result.Frames.length, true, true, true], 'a stop before a split file left out is removed ends the clean-up there, and the manifest published is returned');
    // A stop before index.json is renamed into place removes the file it was written to, once both folders are checked
    // to be still the ones recovery began in: no index.json, the journal stays, and no split file is removed.
    dir = unfinished();
    const renameStop = await traced(dir, whole.log.slice(0, whole.log.indexOf('rename index.json.tmp')).filter((entry) => entry === 'check').length);
    assert.deepEqual([renameStop.result.message, renameStop.log.slice(-4), readdirSync(dir).filter((name) => name.startsWith('index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(join(dir, 'images-00004.tdms'))],
      ['recovery stopped', ['check', 'lstat .', 'lstat ..', 'rm index.json.tmp'], [], true, true], 'a stop before index.json is renamed into place removes the file it was written to, leaves no index.json, keeps the journal and removes no split file');
    // LBA-REQ-110: a deadline that passes while the temporary index.json is being opened, or written, stops recovery
    // before it writes the manifest, or syncs it: the file is removed and the journal stays. Once it is open, both
    // folders are checked again before the stop check that ends it.
    for (const [step, next, tail] of [
      ['open', 'write index.json.tmp', ['open index.json.tmp', ...recheck]],
      ['write', 'sync index.json.tmp', ['write index.json.tmp', 'check']],
    ]) {
      dir = unfinished();
      const stopped = await traced(dir, whole.log.slice(0, whole.log.indexOf(next)).filter((entry) => entry === 'check').length);
      const expected = [...tail, 'lstat .', 'lstat ..', 'rm index.json.tmp'];
      assert.deepEqual([stopped.result.message, stopped.log.slice(-expected.length), readdirSync(dir).filter((name) => name.startsWith('index.json')), existsSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(join(dir, 'images-00004.tdms'))],
        ['recovery stopped', expected, [], true, true], `a stop while the temporary index.json was being ${step === 'open' ? 'opened writes nothing to it' : 'written does not sync it'}; it is removed and the journal stays`);
    }
    dir = unfinished();
    const kept = filesOf(dir);
    const chunkStop = await traced(dir, whole.log.slice(0, whole.log.indexOf('stat images-00003.tdms_index') + 2).filter((entry) => entry === 'check').length);
    assert.deepEqual([chunkStop.result.message, chunkStop.log.at(-2), filesOf(dir)], ['recovery stopped', 'stat images-00003.tdms_index', kept],
      'a stop before a read-back chunk ends recovery there, and no file is changed');
    // LBA-REQ-110: a journal longer than one chunk (TDMS_TEXT_CHUNK_BYTES; here a torn tail, which replay ignores, makes
    // it so) is read a chunk at a time, each after its own stop check: a stop after the first chunk ends recovery
    // before the next read.
    const journalRead = `read ${tdmsMod.TDMS_JOURNAL_FILE}`;
    const firstChunk = whole.log.indexOf(journalRead);
    const expectedFrames = (await tdmsMod.recoverTdmsSeries(unfinished())).Frames.map((f) => f.CaptureMs);
    dir = unfinished();
    appendFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), Buffer.alloc(tdmsMod.TDMS_TEXT_CHUNK_BYTES, 0x20));
    const longJournal = filesOf(dir);
    const longStop = await traced(dir, whole.log.slice(0, firstChunk + 2).filter((entry) => entry === 'check').length);
    assert.deepEqual([longStop.result.message, longStop.log.slice(firstChunk - 1), filesOf(dir)], ['recovery stopped', ['check', journalRead, 'check'], longJournal],
      'a stop after the first chunk of a long journal ends recovery before its next read, and no file is changed');
    const longWhole = await traced(dir);
    assert.deepEqual([longWhole.log.filter((entry) => entry === journalRead).length, longWhole.result.Frames.map((f) => f.CaptureMs)], [3, expectedFrames],
      'the long journal is read in two chunks and a read that finds its end, and replayed as the short one');

    // LBA-REQ-110: a journal of many records is replayed TDMS_REPLAY_BATCH records at a time; between batches the
    // timers run (the deadline's among them) and the stop is checked, so a day-long series neither blocks the
    // extension host nor outlives its deadline.
    const batchJournal = (d, records) => {
      mkdirSync(d);
      const split = join(d, 'images-00001.tdms');
      const lines = Array.from({ length: records }, (_, i) => JSON.stringify({
        Frame: { CaptureMs: i, SplitPath: split, AbsoluteByteOffset: 230 * i + 170, ByteLength: 60, TdmsValueOffset: 0, Width: 5, Height: 3, PngSha256Hex: 'A', PixelSha256Hex: 'B' },
        SplitLength: 230 * (i + 1),
        IndexLength: 170 * (i + 1),
      }));
      writeFileSync(join(d, tdmsMod.TDMS_JOURNAL_FILE), `${lines.join('\n')}\n`);
    };
    dir = freshDir();
    batchJournal(dir, 2 * tdmsMod.TDMS_REPLAY_BATCH);
    const batched = await traced(dir);
    // Lines are replayed as each chunk is read, so the check between the two batches falls between two reads.
    const journalPart = batched.log.slice(batched.log.indexOf(journalRead), batched.log.indexOf('lstat index.json'));
    const journalReads = journalPart.filter((entry) => entry === journalRead).length;
    assert.deepEqual([journalReads > 2, journalPart.filter((entry) => entry === 'check').length - journalReads, journalPart.slice(-2), batched.result.Frames],
      [true, 1, [journalRead, 'check'], []],
      'two batches of records, read in several chunks: one stop check between the batches, besides the one before each later read, then index.json\'s own check');
    // Replay, and the reading of the journal, end at its first line that is not a record: the chunks after the one
    // that holds it are not read, so no record after it is replayed.
    dir = freshDir();
    batchJournal(dir, 2 * tdmsMod.TDMS_REPLAY_BATCH);
    const badJournal = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
    writeFileSync(badJournal, readFileSync(badJournal, 'utf8').split('\n').map((line, i) => (i === 2 ? '{"Frame":' : line)).join('\n'));
    const badLine = await traced(dir);
    assert.deepEqual([badLine.log.filter((entry) => entry === journalRead).length, badLine.result.Frames], [1, []],
      'a journal of many chunks whose third line is not a record is read no further than its first chunk');
    // LBA-REQ-110: a torn tail longer than a record can be (TDMS_JOURNAL_MAX_RECORD_BYTES) is not held in RAM: the
    // journal is read no further than the chunk that takes it past that length, and the records before it are replayed.
    dir = unfinished();
    appendFileSync(join(dir, tdmsMod.TDMS_JOURNAL_FILE), Buffer.alloc(3 * tdmsMod.TDMS_JOURNAL_MAX_RECORD_BYTES, 0x20));
    const longTail = await traced(dir);
    assert.deepEqual([longTail.log.filter((entry) => entry === journalRead).length, longTail.result.Frames.map((f) => f.CaptureMs)],
      [tdmsMod.TDMS_JOURNAL_MAX_RECORD_BYTES / tdmsMod.TDMS_TEXT_CHUNK_BYTES + 1, expectedFrames],
      'a torn tail three records long is read only until it is longer than one');
    {
      dir = freshDir();
      batchJournal(dir, tdmsMod.TDMS_REPLAY_BATCH + 1);
      const untouched = filesOf(dir);
      // The deadline's timer is set as the read that returns the end of record TDMS_REPLAY_BATCH + 1 returns, the last
      // line: replay reaches that record's batch check without awaiting, so no further read or lstat follows.
      let fired = false;
      let armed = false;
      let newlines = 0;
      const late = [];
      const real = { open: fsp.open, lstat: fsp.lstat };
      fsp.lstat = (target, ...rest) => {
        if (armed) late.push(`lstat ${basename(String(target))}`);
        return real.lstat.call(fsp, target, ...rest);
      };
      fsp.open = async (target, ...rest) => {
        const handle = await real.open.call(fsp, target, ...rest);
        if (basename(String(target)) === tdmsMod.TDMS_JOURNAL_FILE) {
          const read = handle.read.bind(handle);
          handle.read = async (buffer, ...more) => {
            if (armed) late.push(journalRead);
            const result = await read(buffer, ...more);
            for (const byte of buffer.subarray(0, result.bytesRead)) if (byte === 0x0a) newlines += 1;
            if (!armed && newlines > tdmsMod.TDMS_REPLAY_BATCH) {
              setTimeout(() => { fired = true; }, 0);
              armed = true;
            }
            return result;
          };
        }
        return handle;
      };
      try {
        await assert.rejects(tdmsMod.recoverTdmsSeries(dir, () => fired), /recovery stopped/);
      } finally {
        Object.assign(fsp, real);
      }
      assert.deepEqual([armed, late, filesOf(dir)], [true, [], untouched], 'a deadline whose timer is due when replay ends a batch stops recovery there, before the journal is read again or any split is checked');
    }

    // A series moved to another folder (a run copied off the capture drive) is recovered where it is now; the folder
    // that its journal names is not touched.
    dir = freshDir();
    died = dying(dir);
    for (const [ms, png] of fiveFrames) died.writer.append(ms, png);
    appendFileSync(join(dir, 'images-00003.tdms'), Buffer.alloc(99, 7));
    died.release();
    const moved = `${dir}-moved`;
    renameSync(dir, moved);
    mkdirSync(dir);
    writeFileSync(join(dir, 'images-00004.tdms'), 'not this one');
    recovered = await tdmsMod.recoverTdmsSeries(moved);
    assert.deepEqual([recovered.Frames.length, recovered.Splits.length, statSync(join(moved, 'images-00003.tdms')).size], [5, 3, STREAM_HEADER_RGBA + SEGMENT_5x3]);
    assert.deepEqual(readdirSync(dir), ['images-00004.tdms'], 'the journaled folder keeps its files');
    assert.deepEqual([...new Set([...recovered.Frames, ...recovered.Splits].map((entry) => dirname(entry.SplitPath)))], [moved],
      'the recovered index.json names the files where the series is now, not where its journal says');
    assert.deepEqual(JSON.parse(readFileSync(join(moved, 'index.json'), 'utf8')), recovered);

    // A journal written on the other platform names its splits with that platform's separators: recovery takes each
    // split's name from either, so a series journaled on Windows is recovered whole on Linux and the other way round.
    for (const [platform, folder] of [['Windows', 'D:\\captures\\run-1\\tdms\\stream-0-5x3\\'], ['POSIX', '/media/captures/run-1/tdms/stream-0-5x3/']]) {
      dir = unfinished();
      const journal = join(dir, tdmsMod.TDMS_JOURNAL_FILE);
      writeFileSync(journal, readFileSync(journal, 'utf8').split('\n').map((line) => (line === '' ? line : reshape(line, (r) => {
        const entry = r.Frame ?? r.Split;
        entry.SplitPath = `${folder}${basename(entry.SplitPath)}`;
      }))).join('\n'));
      recovered = await tdmsMod.recoverTdmsSeries(dir);
      assert.deepEqual(splitNames(recovered), splitNames(expected), `a journal naming its splits with ${platform} separators is recovered whole`);
      assert.deepEqual(withoutStray(filesOf(dir)), filesOf(finishedDir), `and its torn tail is cut (${platform})`);
      assert.ok(existsSync(join(dir, 'images-00004.tdms')), `and the split never journaled is not removed (${platform})`);
    }

    // A writer that died before any frame read back leaves a split with only its header, and no journal: nothing
    // proves the split is the writer's, so it stays, and with no frame committed no index.json is published.
    dir = freshDir();
    died = dying(dir, { failWrite: (n) => n === 4 });
    assert.throws(() => died.writer.append(T(1), goldenPng(1)), /EIO/);
    recovered = await tdmsMod.recoverTdmsSeries(dir);
    died.release();
    assert.deepEqual([recovered.Frames, recovered.Splits, readdirSync(dir).sort()], [[], [], ['images-00001.tdms', 'images-00001.tdms_index']]);
    await assert.rejects(tdmsMod.recoverTdmsSeries(join(root, 'no-such-series')), { code: 'ENOENT' }, 'a series that never opened has nothing to recover');
  }

  // LBA-REQ-110: mkdir accepts a symbolic link or junction to a folder already at the name, through which a series
  // would be written, or recovered, outside the run. The writer, the worker and recovery refuse one, and a file there.
  {
    const notOwn = (dir) => `${dir} is not a folder of its own (a symbolic link, a junction or a file), so TDMS neither writes nor recovers a series there`;
    const isNotOwn = (dir) => (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY' && error.message === notOwn(dir);
    const elsewhere = freshDir();
    const died = dying(elsewhere);
    for (const [ms, png] of fiveFrames.slice(0, 2)) died.writer.append(ms, png);
    died.release();
    const before = filesOf(elsewhere);
    const linked = freshDir();
    // A junction on Windows, a symbolic link elsewhere: neither needs a privilege.
    symlinkSync(elsewhere, linked, 'junction');
    assert.throws(() => new tdmsMod.TdmsSeriesWriter(linked, { stream: RGBA_5x3 }), isNotOwn(linked), 'a writer does not write through a linked folder');
    await assert.rejects(tdmsMod.recoverTdmsSeries(linked), isNotOwn(linked), 'recovery does not read or change a series through a linked folder');
    let stops = 0;
    await assert.rejects(tdmsMod.recoverTdmsSeries(linked, () => (stops += 1) > 1), isNotOwn(linked));
    assert.equal(stops, 1, 'recovery checks the time once before it checks the folder');
    // Stop reads each published index.json only after checkOwnFolder found its tdms and series folders to be their own;
    // the time is checked first, so a stop ends the read before the folder is looked at.
    await assert.rejects(tdmsMod.checkOwnFolder(linked), isNotOwn(linked), 'Stop\'s folder check refuses a linked folder');
    await tdmsMod.checkOwnFolder(elsewhere);
    await assert.rejects(tdmsMod.checkOwnFolder(linked, () => { throw new Error('read stopped'); }), { message: 'read stopped' }, 'Stop\'s folder check checks the time before the folder');
    // The series folder found through a tdms folder that is a junction is a folder of its own: the tdms folder's check
    // refuses it, after a stop check of its own, before anything is read.
    const realParent = freshDir();
    const inParent = dying(join(realParent, 'stream-0-5x3'));
    inParent.writer.append(...fiveFrames[0]);
    inParent.release();
    const parentBefore = filesOf(join(realParent, 'stream-0-5x3'));
    const linkedParent = freshDir();
    symlinkSync(realParent, linkedParent, 'junction');
    const throughParent = join(linkedParent, 'stream-0-5x3');
    stops = 0;
    await assert.rejects(tdmsMod.recoverTdmsSeries(throughParent, () => (stops += 1) > 2), isNotOwn(linkedParent), 'recovery does not read or change a series in a linked tdms folder');
    assert.deepEqual([stops, filesOf(join(realParent, 'stream-0-5x3'))], [2, parentBefore], 'recovery checks the time before each folder\'s check, and changes no file behind the link');
    const file = freshDir();
    writeFileSync(file, '');
    await assert.rejects(tdmsMod.recoverTdmsSeries(file), isNotOwn(file), 'nor recovers a file');
    assert.throws(() => new tdmsMod.TdmsSeriesWriter(file, { stream: RGBA_5x3 }), isNotOwn(file), 'nor writes a series where a file is: mkdir\'s EEXIST is the same refusal');
    assert.deepEqual(filesOf(elsewhere), before, 'the series the link leads to is left as it was');
    {
      // A file at the tdms folder's name, or at a stream folder's, stops TDMS with TDMS_VERIFY, not mkdir's EEXIST.
      const filePosts = [];
      workerMod.createTdmsWorkerHandler({ dir: file }, (message) => filePosts.push(message))({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
      const tdmsRoot = freshDir();
      mkdirSync(tdmsRoot);
      writeFileSync(join(tdmsRoot, 'stream-0-5x3'), '');
      workerMod.createTdmsWorkerHandler({ dir: tdmsRoot }, (message) => filePosts.push(message))({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
      assert.deepEqual(filePosts.map((p) => [p.ok, p.code, p.error]), [[false, 'TDMS_VERIFY', notOwn(file)], [false, 'TDMS_VERIFY', notOwn(join(tdmsRoot, 'stream-0-5x3'))]],
        'a file where the tdms folder, or a stream folder, goes stops TDMS as a link there does');
    }

    const posts = [];
    const emptyElsewhere = freshDir();
    mkdirSync(emptyElsewhere);
    const linkedTdms = freshDir();
    symlinkSync(emptyElsewhere, linkedTdms, 'junction');
    const handle = workerMod.createTdmsWorkerHandler({ dir: linkedTdms }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
    handle({ type: 'finish' });
    assert.deepEqual([posts[0].ok, posts[0].code, posts[0].error, posts[1].error, readdirSync(emptyElsewhere)], [false, 'TDMS_VERIFY', notOwn(linkedTdms), notOwn(linkedTdms), []],
      'a worker whose tdms folder is a link stops TDMS at its first frame and writes nothing through it');
  }

  // LBA-REQ-110: a folder TDMS made and checked can be moved away, and another folder, a link or a junction put at its
  // name, before a file is made in it. The tdms folder is checked before and after each stream folder is made in it, and
  // a series folder before and after each file is created in it, before index.json is published and before a file is
  // removed: through the folder at the name, nothing is written, published or removed, and at most an empty file or
  // folder is made. The writers here keep their files in RAM, as on Windows a folder holding open files cannot be moved.
  {
    const fsCjs = require('node:fs');
    const swappedMessage = (dir) => `${dir} is no longer the folder TDMS made (it was moved, or another folder, a link or a junction is at its name or a parent's), so TDMS creates, publishes and removes nothing more there`;
    const isSwapped = (dir) => (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY' && error.message === swappedMessage(dir);
    const swap = (dir) => {
      renameSync(dir, `${dir}-moved`);
      mkdirSync(dir);
    };
    const inRam = (onOpen = () => undefined) => {
      const files = new Map();
      const fds = new Map();
      const opened = [];
      let next = 1000;
      const io = {
        open: (file) => {
          onOpen(file);
          if (files.has(file)) throw Object.assign(new Error(`EEXIST: file already exists, open '${file}'`), { code: 'EEXIST' });
          files.set(file, Buffer.alloc(0));
          opened.push(basename(file));
          fds.set(next, file);
          return next++;
        },
        write: (fd, data, offset, length, position) => {
          const file = fds.get(fd);
          const grown = Buffer.alloc(Math.max(files.get(file).length, position + length));
          files.get(file).copy(grown);
          Buffer.from(data.buffer, data.byteOffset + offset, length).copy(grown, position);
          files.set(file, grown);
          return length;
        },
        read: (fd, data, offset, length, position) => files.get(fds.get(fd)).subarray(position, position + length).copy(data, offset),
        sync: () => undefined,
        truncate: (fd, length) => { files.set(fds.get(fd), Buffer.from(files.get(fds.get(fd)).subarray(0, length))); },
        close: (fd) => { fds.delete(fd); },
      };
      return { io, files, fds, opened };
    };
    const noSeries = { NorthStarPath: '', Frames: [], Splits: [], Hits: [] };

    // The tdms folder replaced before a stream's folder is made in it: the worker stops TDMS and makes nothing there.
    const tdmsDir = freshDir();
    const posts = [];
    const handle = workerMod.createTdmsWorkerHandler({ dir: tdmsDir }, (message) => posts.push(message));
    swap(tdmsDir);
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
    handle({ type: 'finish' });
    assert.deepEqual([posts[0].ok, posts[0].code, posts[0].error, posts[1].error, readdirSync(tdmsDir), readdirSync(`${tdmsDir}-moved`)],
      [false, 'TDMS_VERIFY', swappedMessage(tdmsDir), swappedMessage(tdmsDir), [], []],
      'a worker whose tdms folder was replaced since it was made stops TDMS at the next stream and makes no folder in it');
    // A series folder found replaced when the worker publishes it is a check that failed: the finish reply keeps its
    // TDMS_VERIFY code. Its journal is still open there, and Windows moves no folder holding an open file, so lstat
    // finds another folder at its name instead.
    {
      const finishDir = freshDir();
      const finishPosts = [];
      const finishHandle = workerMod.createTdmsWorkerHandler({ dir: finishDir }, (message) => finishPosts.push(message));
      finishHandle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
      const seriesDir = join(finishDir, 'stream-0-5x3');
      const elsewhere = freshDir();
      mkdirSync(elsewhere);
      const realLstat = fsCjs.lstatSync;
      fsCjs.lstatSync = (target, ...rest) => realLstat(target === seriesDir ? elsewhere : target, ...rest);
      try {
        finishHandle({ type: 'finish' });
      } finally {
        fsCjs.lstatSync = realLstat;
      }
      const finished = finishPosts[1];
      assert.deepEqual([finished.error, finished.code, finished.unpublished, readdirSync(seriesDir).includes('index.json')],
        [swappedMessage(seriesDir), 'TDMS_VERIFY', [{ dir: seriesDir, error: swappedMessage(seriesDir) }], false],
        'a series folder found replaced at finish is not published, and the reply keeps the check\'s TDMS_VERIFY code');
    }
    // LBA-REQ-110: a split whose close fails at finish, in a series folder then found replaced: the close failed first,
    // so it is the reason TDMS stopped (with its folder), and the series is still listed unpublished.
    {
      const finishDir = freshDir();
      const finishPosts = [];
      const realClose = tdmsMod.nodeTdmsFileIo.close;
      let closes = 0;
      const finishHandle = workerMod.createTdmsWorkerHandler({ dir: finishDir }, (message) => finishPosts.push(message));
      finishHandle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: { ...RGBA_5x3, stream: 0 } });
      const seriesDir = join(finishDir, 'stream-0-5x3');
      const elsewhere = freshDir();
      mkdirSync(elsewhere);
      const realLstat = fsCjs.lstatSync;
      fsCjs.lstatSync = (target, ...rest) => realLstat(target === seriesDir ? elsewhere : target, ...rest);
      tdmsMod.nodeTdmsFileIo.close = (fd) => { realClose(fd); if ((closes += 1) === 1) throw eioClose(); };
      try {
        finishHandle({ type: 'finish' });
      } finally {
        fsCjs.lstatSync = realLstat;
        tdmsMod.nodeTdmsFileIo.close = realClose;
      }
      const finished = finishPosts[1];
      assert.deepEqual([finished.error, finished.code, finished.closeFailures, finished.unpublished],
        [`${keptClose('images-00001.tdms')} in ${seriesDir}`, undefined, [{ dir: seriesDir, error: keptClose('images-00001.tdms') }], [{ dir: seriesDir, error: swappedMessage(seriesDir) }]],
        'a close that failed before the series folder was found replaced is the reason TDMS stopped, and the series is listed unpublished');
    }
    // Replaced while the stream's folder is made: the writer refuses the folder it made there, which stays empty.
    const racedDir = freshDir();
    const raced = tdmsMod.makeOwnFolderSync(racedDir);
    const realMkdir = fsCjs.mkdirSync;
    fsCjs.mkdirSync = (...args) => {
      fsCjs.mkdirSync = realMkdir;
      swap(racedDir);
      return realMkdir(...args);
    };
    try {
      assert.throws(() => new tdmsMod.TdmsSeriesWriter(join(racedDir, 'stream-0-5x3'), { stream: RGBA_5x3, parent: raced }), isSwapped(racedDir),
        'a series folder made in a tdms folder replaced meanwhile is refused');
    } finally {
      fsCjs.mkdirSync = realMkdir;
    }
    assert.deepEqual([readdirSync(racedDir), readdirSync(join(racedDir, 'stream-0-5x3'))], [['stream-0-5x3'], []], 'and it holds nothing');

    // A series folder replaced before its first file is created: nothing is opened, and nothing published.
    let dir = freshDir();
    let ram = inRam();
    let writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, io: ram.io });
    swap(dir);
    assert.throws(() => writer.append(T(1), goldenPng(1)), isSwapped(dir));
    assert.deepEqual([ram.opened, writer.finish(), readdirSync(dir)], [[], noSeries, []], 'no file is created through a series folder replaced since it was made');
    // Replaced while the journal is opened: the journal opened there is closed with nothing written, and the frame is
    // not committed.
    dir = freshDir();
    const journalDir = dir;
    ram = inRam((file) => { if (basename(file) === tdmsMod.TDMS_JOURNAL_FILE) swap(journalDir); });
    writer = new tdmsMod.TdmsSeriesWriter(dir, { stream: RGBA_5x3, io: ram.io });
    assert.throws(() => writer.append(T(1), goldenPng(1)), isSwapped(dir));
    assert.deepEqual([ram.opened, [...ram.fds.values()].map((file) => basename(file)), ram.files.get(join(dir, tdmsMod.TDMS_JOURNAL_FILE)).length],
      [['images-00001.tdms', 'images-00001.tdms_index', tdmsMod.TDMS_JOURNAL_FILE], ['images-00001.tdms', 'images-00001.tdms_index'], 0],
      'a journal created through a series folder replaced meanwhile is closed, and its frame\'s line is not written');
    assert.deepEqual([writer.finish(), readdirSync(dir)], [noSeries, []], 'and no frame is published');

    // index.json goes only to the series folder made: replaced before the temporary file is created, while it is,
    // after it is written and closed, or after it is renamed into place (when the journal is removed).
    const journaledWriter = () => {
      const d = freshDir();
      const w = new tdmsMod.TdmsSeriesWriter(d, { stream: RGBA_5x3, io: inRam().io });
      w.append(T(1), goldenPng(1));
      return { d, w };
    };
    let series = journaledWriter();
    swap(series.d);
    assert.throws(() => series.w.finish(), isSwapped(series.d));
    assert.deepEqual([readdirSync(series.d), readdirSync(`${series.d}-moved`)], [[], []], 'replaced before index.json is written: no file is made for it');
    for (const [call, after, why] of [['openSync', false, 'while its temporary file is created'], ['closeSync', true, 'after its temporary file is written']]) {
      series = journaledWriter();
      const real = fsCjs[call];
      const { d } = series;
      fsCjs[call] = (...args) => {
        fsCjs[call] = real;
        if (!after) swap(d);
        const result = real(...args);
        if (after) swap(d);
        return result;
      };
      try {
        assert.throws(() => series.w.finish(), isSwapped(d), `replaced ${why}`);
      } finally {
        fsCjs[call] = real;
      }
      const atName = readdirSync(d);
      const moved = readdirSync(`${d}-moved`);
      assert.deepEqual([atName.map((name) => name.replace(/^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/, 'index.json.tmp')), atName.map((name) => statSync(join(d, name)).size), moved.length],
        after ? [[], [], 1] : [['index.json.tmp'], [0], 0],
        `replaced ${why}: nothing is written, renamed or removed through the folder at its name, and no index.json is there`);
    }
    series = journaledWriter();
    const realRename = fsCjs.renameSync;
    fsCjs.renameSync = (...args) => {
      fsCjs.renameSync = realRename;
      realRename(...args);
      swap(series.d);
      writeFileSync(join(series.d, tdmsMod.TDMS_JOURNAL_FILE), 'another journal');
    };
    try {
      assert.throws(() => series.w.finish(), isSwapped(series.d), 'replaced once index.json is in place: no series is at its name, so it is not reported published');
    } finally {
      fsCjs.renameSync = realRename;
    }
    assert.deepEqual([readdirSync(`${series.d}-moved`), readFileSync(join(series.d, tdmsMod.TDMS_JOURNAL_FILE), 'utf8')],
      [['index.json'], 'another journal'], 'replaced once index.json is in place: index.json stays in the folder moved, and the journal at the name is not removed');

    // LBA-REQ-110: a tdms folder moved away and replaced by a junction to it still leads to the series folder made,
    // which lstat finds unchanged through it: the tdms folder's own check refuses it, before the first file and before
    // index.json, so nothing is created or published through the junction.
    const relink = (d) => {
      renameSync(d, `${d}-moved`);
      symlinkSync(`${d}-moved`, d, 'junction');
    };
    for (const before of [true, false]) {
      const tdmsRoot = freshDir();
      const parent = tdmsMod.makeOwnFolderSync(tdmsRoot);
      const seriesDir = join(tdmsRoot, 'stream-0-5x3');
      ram = inRam();
      writer = new tdmsMod.TdmsSeriesWriter(seriesDir, { stream: RGBA_5x3, io: ram.io, parent });
      if (before) {
        relink(tdmsRoot);
        assert.throws(() => writer.append(T(1), goldenPng(1)), isSwapped(tdmsRoot));
        assert.deepEqual([ram.opened, writer.finish()], [[], noSeries], 'no file is created in a series folder whose tdms folder is now a junction to it');
      } else {
        writer.append(T(1), goldenPng(1));
        relink(tdmsRoot);
        assert.throws(() => writer.finish(), isSwapped(tdmsRoot));
        assert.deepEqual(readdirSync(join(`${tdmsRoot}-moved`, 'stream-0-5x3')), [], 'no index.json is published through a tdms folder that is now a junction to it');
      }
    }

    // LBA-REQ-110: recovery keeps the series folder and the tdms folder it is in as it found them, and checks both again
    // before each change: one moved away and replaced by a junction to it since gets no index.json, no removal and no
    // clean-up of the temporary index.json through it (TDMS_VERIFY), even once index.json is in place.
    const recoverySwapped = (d) => `${d} is no longer the folder recovery began in (it was moved, or another folder, a link or a junction is at its name), so recovery changes, publishes and removes nothing more there`;
    const isRecoverySwapped = (d) => (error) => error instanceof tdmsMod.TdmsVerifyError && error.code === 'TDMS_VERIFY' && error.message === recoverySwapped(d);
    const journaledSeries = (d) => {
      const died = dying(d);
      for (const [ms, png] of fiveFrames.slice(0, 2)) died.writer.append(ms, png);
      died.release();
      return d;
    };
    // A real folder at the name: lstat finds a folder, so only its identity tells it from the one recovery began in.
    const replace = (d) => {
      renameSync(d, `${d}-moved`);
      mkdirSync(d);
    };
    // Swaps `moved` (relink by default) as the temporary index.json is opened, once it is written and closed, or once
    // index.json is renamed into place.
    const relinkAfter = async (step, moved, run, swap = relink) => {
      const real = { open: fsp.open, rename: fsp.rename };
      if (step === 'open') {
        fsp.open = async (target, ...rest) => {
          if (/^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/.test(basename(String(target)))) {
            fsp.open = real.open;
            swap(moved);
          }
          return real.open.call(fsp, target, ...rest);
        };
      } else if (step === 'temp') {
        fsp.open = async (target, ...rest) => {
          const handle = await real.open.call(fsp, target, ...rest);
          if (!/^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/.test(basename(String(target)))) return handle;
          fsp.open = real.open;
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            swap(moved);
          };
          return handle;
        };
      } else {
        fsp.rename = async (...args) => {
          fsp.rename = real.rename;
          await real.rename.call(fsp, ...args);
          swap(moved);
        };
      }
      try {
        return await run();
      } finally {
        Object.assign(fsp, real);
      }
    };
    const indexNames = (d) => readdirSync(d).filter((name) => name.startsWith('index.json')).map((name) => name.replace(/^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/, 'index.json.tmp'));
    for (const [which, step, swap] of [['series', 'temp', relink], ['tdms', 'temp', relink], ['series', 'rename', relink], ['series', 'temp', replace]]) {
      const tdmsRoot = freshDir();
      const seriesDir = journaledSeries(join(tdmsRoot, 'stream-0-5x3'));
      const moved = which === 'series' ? seriesDir : tdmsRoot;
      const by = swap === relink ? 'a junction' : 'another folder';
      await relinkAfter(step, moved, () => assert.rejects(tdmsMod.recoverTdmsSeries(seriesDir), isRecoverySwapped(moved),
        `a ${which} folder replaced by ${by} ${step === 'temp' ? 'before index.json is renamed into place' : 'once index.json is in place'} stops recovery`), swap);
      const at = which === 'series' ? `${seriesDir}-moved` : join(`${tdmsRoot}-moved`, 'stream-0-5x3');
      assert.deepEqual([indexNames(at), existsSync(join(at, tdmsMod.TDMS_JOURNAL_FILE))], [step === 'temp' ? ['index.json.tmp'] : ['index.json'], true],
        step === 'temp'
          ? `with the ${which} folder replaced by ${by}, index.json is not renamed into place and its temporary file is not removed`
          : `with the series folder replaced by ${by}, the journal is not removed once index.json is in place`);
      if (swap === replace) assert.deepEqual(readdirSync(seriesDir), [], 'nothing is written into the folder now at the series folder\'s name');
    }
    // A series folder replaced while the temporary index.json is being opened: the file opened (through the junction,
    // or in the folder now at the name) gets no manifest written, stays empty and is left where it is.
    for (const swap of [relink, replace]) {
      const tdmsRoot = freshDir();
      const seriesDir = journaledSeries(join(tdmsRoot, 'stream-0-5x3'));
      const by = swap === relink ? 'a junction' : 'another folder';
      await relinkAfter('open', seriesDir, () => assert.rejects(tdmsMod.recoverTdmsSeries(seriesDir), isRecoverySwapped(seriesDir),
        `a series folder replaced by ${by} while the temporary index.json is opened stops recovery`), swap);
      const opened = swap === relink ? `${seriesDir}-moved` : seriesDir;
      const temps = readdirSync(opened).filter((name) => /^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/.test(name));
      assert.deepEqual([temps.map((name) => statSync(join(opened, name)).size), indexNames(`${seriesDir}-moved`).includes('index.json'), existsSync(join(`${seriesDir}-moved`, tdmsMod.TDMS_JOURNAL_FILE))],
        [[0], false, true], `with the series folder replaced by ${by} as the temporary index.json is opened, nothing is written to it, and the journal stays`);
    }
  }

  // ---- Worker message handler: one series per stream (LBA-REQ-111) ----
  const GRAY_4x4 = { stream: 1, width: 4, height: 4, bitDepth: 8, colourType: 0 };
  const grayPng = encodePng(4, 4, 0, samplers[0]);
  {
    const posts = [];
    const dir = freshDir();
    const rgba = { ...RGBA_5x3, stream: 0 };
    let handle = workerMod.createTdmsWorkerHandler({ dir }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    assert.deepEqual([posts[0].type, posts[0].ok, posts[0].bytes], ['frame', true, 60]);
    assert.ok(posts[0].decodeMs >= 0 && posts[0].writeMs >= 0, 'a written frame reports its decode and write times');
    handle({ type: 'frame', captureMs: 1500, png: grayPng, stream: GRAY_4x4 });
    handle({ type: 'frame', captureMs: 2000, png: goldenPng(2), stream: rgba });
    assert.deepEqual(posts.slice(1).map((p) => [p.ok, p.bytes]), [[true, 64], [true, 60]]);
    handle({ type: 'frame', captureMs: 2500, png: Buffer.from('not a png'), stream: { ...GRAY_4x4, stream: 2 } });
    assert.deepEqual(posts[3], { type: 'frame', captureMs: 2500, ok: false, error: 'frame is not a PNG (bad signature)' });
    handle({ type: 'frame', captureMs: 3000, png: goldenPng(3), stream: rgba });
    assert.deepEqual(posts[4], { type: 'frame', captureMs: 3000, ok: false }, 'after the first failure each frame is answered without repeating the error');
    handle({ type: 'finish' });
    assert.deepEqual(posts[5], {
      type: 'finished', frames: 3, splits: 2, bytes: 184,
      streams: [
        { stream: 0, width: 5, height: 3, dir: join(dir, 'stream-0-5x3'), frames: 2, splits: 1, bytes: 120, firstCaptureMs: 1000, lastCaptureMs: 2000, firstSplitPath: join(dir, 'stream-0-5x3', 'images-00001.tdms') },
        { stream: 1, width: 4, height: 4, dir: join(dir, 'stream-1-4x4'), frames: 1, splits: 1, bytes: 64, firstCaptureMs: 1500, lastCaptureMs: 1500, firstSplitPath: join(dir, 'stream-1-4x4', 'images-00001.tdms') },
      ],
      unpublished: [],
      closeFailures: [],
      error: 'frame is not a PNG (bad signature)',
    }, 'each stream has its own series; a frame that cannot be decoded opens none');
    assert.deepEqual(readdirSync(dir).sort(), ['stream-0-5x3', 'stream-1-4x4']);
    const grayHeader = readTdms(join(dir, 'stream-1-4x4', 'images-00001.tdms'))[0];
    assert.deepEqual(grayHeader.objects[1].props, { Stream: 1, Width: 4, Height: 4, PixelFormat: 'XRGB U32 LE (0x00RRGGBB)', SourceFormat: 'PNG 8-bit gray' },
      'each series announces its own stream');

    posts.length = 0;
    handle = workerMod.createTdmsWorkerHandler({ dir: freshDir(), minFreeBytes: Number.MAX_SAFE_INTEGER }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    assert.equal(posts[0].code, 'TDMS_LOW_SPACE', 'the low-space refusal keeps its code');
    assert.match(posts[0].error, /GiB free; another 0\.0 MiB frame would go below/);

    posts.length = 0;
    const file = join(root, 'a-file');
    writeFileSync(file, '');
    handle = workerMod.createTdmsWorkerHandler({ dir: join(file, 'tdms') }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    handle({ type: 'finish' });
    assert.ok(posts[0].ok === false && typeof posts[0].code === 'string' && posts[0].error.length > 0, `a folder that cannot be created fails the first frame (got ${JSON.stringify(posts[0])})`);
    assert.deepEqual(posts[1], { type: 'finished', frames: 0, splits: 0, bytes: 0, streams: [], unpublished: [], closeFailures: [], error: posts[0].error });

    posts.length = 0;
    const gone = freshDir();
    handle = workerMod.createTdmsWorkerHandler({ dir: gone }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    handle({ type: 'frame', captureMs: 1500, png: grayPng, stream: GRAY_4x4 });
    rmSync(join(gone, 'stream-0-5x3'), { recursive: true });
    handle({ type: 'finish' });
    assert.ok(posts[2].type === 'finished' && /ENOENT/.test(posts[2].error) && posts[2].streams.map((s) => s.stream).join() === '1',
      `a manifest that cannot be written is reported at finish, and the other streams still finish (got ${JSON.stringify(posts[2])})`);
    assert.deepEqual(posts[2].unpublished.map((u) => [u.dir, /ENOENT/.test(u.error)]), [[join(gone, 'stream-0-5x3'), true]],
      'the series whose index.json could not be written is named, with why');

    // A series that cannot be published is named even when TDMS had already stopped for another reason.
    posts.length = 0;
    const stoppedFirst = freshDir();
    handle = workerMod.createTdmsWorkerHandler({ dir: stoppedFirst }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    handle({ type: 'frame', captureMs: 1500, png: Buffer.from('not a png'), stream: GRAY_4x4 });
    rmSync(join(stoppedFirst, 'stream-0-5x3'), { recursive: true });
    handle({ type: 'finish' });
    assert.deepEqual([posts[2].error, posts[2].unpublished.map((u) => [u.dir, /ENOENT/.test(u.error)])],
      ['frame is not a PNG (bad signature)', [[join(stoppedFirst, 'stream-0-5x3'), true]]], 'the first reason TDMS stopped is kept, and the unpublished series is still named');

    posts.length = 0;
    handle = workerMod.createTdmsWorkerHandler({ dir: freshDir() }, (message) => posts.push(message));
    handle({ type: 'finish' });
    assert.deepEqual(posts[0], { type: 'finished', frames: 0, splits: 0, bytes: 0, streams: [], unpublished: [], closeFailures: [] }, 'a clean finish carries no error');

    // LBA-REQ-110: each series the worker makes names the capture it is written for, so Stop can tell it from one
    // already in the folder.
    posts.length = 0;
    const ownedRoot = freshDir();
    handle = workerMod.createTdmsWorkerHandler({ dir: ownedRoot, owner: 'capture-a' }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    const ownedSeries = join(ownedRoot, 'stream-0-5x3');
    assert.deepEqual([posts[0].ok, await tdmsMod.tdmsSeriesOwnedBy(ownedSeries, 'capture-a'), await tdmsMod.tdmsSeriesOwnedBy(ownedSeries, 'capture-b')], [true, true, false],
      'the worker\'s series names its capture, and no other');
    handle({ type: 'finish' });
    assert.deepEqual([posts[1].streams.length, await tdmsMod.tdmsSeriesOwnedBy(ownedSeries, 'capture-a')], [1, true], 'and still does once published, so Stop can read its index.json');

    // A split whose close fails at finish is still published, and the failure is reported.
    posts.length = 0;
    const realClose = tdmsMod.nodeTdmsFileIo.close;
    let closes = 0;
    tdmsMod.nodeTdmsFileIo.close = (fd) => { realClose(fd); if ((closes += 1) === 1) throw eioClose(); };
    const closeDir = freshDir();
    try {
      handle = workerMod.createTdmsWorkerHandler({ dir: closeDir }, (message) => posts.push(message));
      handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
      handle({ type: 'finish' });
    } finally {
      tdmsMod.nodeTdmsFileIo.close = realClose;
    }
    const closeFailed = keptClose('images-00001.tdms');
    assert.deepEqual([posts[1].frames, posts[1].splits, posts[1].error], [1, 1, `${closeFailed} in ${join(closeDir, 'stream-0-5x3')}`],
      'a close failure that stops TDMS is the reason with its folder');
    assert.deepEqual(posts[1].closeFailures, [{ dir: join(closeDir, 'stream-0-5x3'), error: closeFailed }], 'the close failure is listed with its series');

    // LBA-REQ-110: a close failure behind an earlier stop is still listed, and the reason TDMS stopped is kept.
    posts.length = 0;
    closes = 0;
    tdmsMod.nodeTdmsFileIo.close = (fd) => { realClose(fd); if ((closes += 1) === 1) throw eioClose(); };
    const behindDir = freshDir();
    try {
      handle = workerMod.createTdmsWorkerHandler({ dir: behindDir }, (message) => posts.push(message));
      handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
      handle({ type: 'frame', captureMs: 1500, png: Buffer.from('not a png'), stream: GRAY_4x4 });
      handle({ type: 'finish' });
    } finally {
      tdmsMod.nodeTdmsFileIo.close = realClose;
    }
    assert.deepEqual([posts[2].error, posts[2].closeFailures, posts[2].streams.map((s) => s.frames)],
      ['frame is not a PNG (bad signature)', [{ dir: join(behindDir, 'stream-0-5x3'), error: closeFailed }], [1]],
      'a close failure after TDMS stopped for another reason is listed, and that reason is kept');

    // A stream whose series opens later (its first frames were deferred) is still reported in stream order.
    posts.length = 0;
    handle = workerMod.createTdmsWorkerHandler({ dir: freshDir() }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: grayPng, stream: GRAY_4x4 });
    handle({ type: 'frame', captureMs: 1500, png: goldenPng(1), stream: rgba });
    handle({ type: 'finish' });
    assert.deepEqual(posts[2].streams.map((s) => s.stream), [0, 1], 'streams are reported by number, not by the order their series opened');

    // LBA-REQ-110: TDMS writes at most TDMS_MAX_STREAMS streams, each holding three files open until Stop; a frame of
    // one more stops TDMS, and the series already written are still published.
    posts.length = 0;
    const manyDir = freshDir();
    handle = workerMod.createTdmsWorkerHandler({ dir: manyDir }, (message) => posts.push(message));
    for (let stream = 0; stream <= workerMod.TDMS_MAX_STREAMS; stream += 1) {
      handle({ type: 'frame', captureMs: 1000 + stream, png: goldenPng(1), stream: { ...rgba, stream } });
    }
    const beyond = posts[workerMod.TDMS_MAX_STREAMS];
    assert.deepEqual([workerMod.TDMS_MAX_STREAMS, posts.slice(0, -1).every((p) => p.ok), beyond.ok, beyond.code], [32, true, false, 'TDMS_STREAMS'],
      'the 32 first streams are written and a frame of a 33rd stops TDMS');
    assert.match(beyond.error, /^TDMS writes at most 32 streams in a capture, each with three files open, so stream 32 \(5x3\) is not started and TDMS stops$/);
    assert.equal(existsSync(join(manyDir, 'stream-32-5x3')), false, 'the stream beyond the limit gets no folder');
    handle({ type: 'finish' });
    assert.deepEqual([posts.at(-1).streams.length, posts.at(-1).frames, posts.at(-1).error], [32, 32, beyond.error], 'every stream within the limit is published');

    // LBA-SYS-REQ-005: while the sink says PNG frames wait, the worker waits before each chunk; another thread clears it.
    posts.length = 0;
    const backlog = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(backlog, 0, 1);
    const clearer = new Worker(
      `const { workerData } = require('node:worker_threads');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
       Atomics.store(workerData, 0, 0);
       Atomics.notify(workerData, 0);`,
      { eval: true, workerData: backlog },
    );
    handle = workerMod.createTdmsWorkerHandler({ dir: freshDir(), backlog }, (message) => posts.push(message));
    handle({ type: 'frame', captureMs: 1000, png: goldenPng(1), stream: rgba });
    await clearer.terminate();
    assert.ok(posts[0].ok && posts[0].writeMs >= 150, `the write waited for the PNG backlog to clear (got ${JSON.stringify(posts[0])})`);
    let started = performance.now();
    const noWait = workerMod.waitWhilePngBacklog(backlog, 5000);
    assert.ok(performance.now() - started < 100 && noWait === false, 'without a backlog the worker does not wait, and says it did not');
    // A backlog lasts as long as the ring says so, not one wait: here it clears after 250 ms with no wake-up, and the
    // worker, checking every 20 ms, waits until it has.
    Atomics.store(backlog, 0, 1);
    const silentClearer = new Worker(
      `const { workerData } = require('node:worker_threads');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
       Atomics.store(workerData, 0, 0);`,
      { eval: true, workerData: backlog },
    );
    // The worker sleeps between checks instead of spinning, so a backlog leaves the CPU to the PNG writer.
    const realWait = Atomics.wait;
    let sleeps = 0;
    Atomics.wait = (...args) => { sleeps += 1; return realWait(...args); };
    started = performance.now();
    let didWait;
    try {
      didWait = workerMod.waitWhilePngBacklog(backlog, 20);
    } finally {
      Atomics.wait = realWait;
    }
    const waited = performance.now() - started;
    await silentClearer.terminate();
    assert.ok(waited >= 200 && Atomics.load(backlog, 0) === 0 && didWait === true, `the worker waits until the backlog clears, through many re-checks, and says it waited (waited ${waited.toFixed(0)} ms)`);
    assert.ok(sleeps >= 2 && sleeps <= 50, `the worker sleeps about once per 20 ms re-check, not spinning (slept ${sleeps} times in ${waited.toFixed(0)} ms)`);
    assert.equal(workerMod.TDMS_BACKLOG_WAIT_MS, 1000);
  }
  // ---- Main-thread sink, with a fake worker ----
  const fakeBackend = () => {
    const state = { posts: [], closed: 0, closeError: null, closeHangs: false, postError: null, finishPostError: null };
    const factory = (data, onMessage, onError) => {
      Object.assign(state, { data, reply: onMessage, crash: onError });
      return {
        post: (message, transfer) => {
          if (state.postError && message.type === 'frame') throw state.postError;
          if (state.finishPostError && message.type === 'finish') throw state.finishPostError;
          state.posts.push({ message, transfer });
        },
        close: async () => {
          state.closed += 1;
          if (state.closeHangs) await new Promise(() => {});
          if (state.closeError) throw state.closeError;
        },
      };
    };
    return { state, factory };
  };
  // The sink shares a backlog word with the worker (LBA-SYS-REQ-005), and names this capture as each series' owner
  // (LBA-REQ-110); the rest of its data is plain.
  const plainData = (state) => {
    const { backlog, owner, ...rest } = state.data;
    assert.ok(backlog instanceof Int32Array && backlog.buffer instanceof SharedArrayBuffer && backlog.length === 1, 'the worker gets a shared backlog word');
    assert.match(owner, /^[0-9a-f]{32}$/, 'the worker gets the capture its series are written for');
    return rest;
  };
  // A series this capture's worker wrote: its owner file names the capture.
  const owned = (state, options = {}) => ({ ...options, owner: state.data.owner });
  const packet = (epochMs, stream = 0) => ({ frameIndex: 1, stream, file: 'frame-00001.png', timingTicks64: '0', epochMs, bytes: 3, written: true });
  const streamHeader = (stream, width, height, colourType = 6) => ({ record: 'stream', stream, width, height, bitDepth: 8, colourType, interlace: 0, firstFrameIndex: 1, firstEpochMs: 0 });
  const H0 = streamHeader(0, 5, 3);
  const H1 = streamHeader(1, 4, 4, 0);
  const framePosts = (state) => state.posts.filter((p) => p.message.type === 'frame').map((p) => p.message.captureMs);
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, capBytes: 1000, onStop: (error) => stops.push(error.message) });
    assert.deepEqual(plainData(state), { dir: join(runDir, 'tdms'), minFreeBytes: 0, capBytes: 1000 });
    const source = Buffer.from([1, 2, 3]);
    sink.offer(packet(1000.7), source, H0);
    source[0] = 9;
    assert.deepEqual([...state.posts[0].message.png], [1, 2, 3], 'the worker gets a copy, not a view of the ring');
    assert.equal(state.posts[0].transfer[0], state.posts[0].message.png.buffer, 'the copy is transferred, not cloned');
    assert.deepEqual(state.posts[0].message.stream, { stream: 0, width: 5, height: 3, bitDepth: 8, colourType: 6 }, 'the worker gets the stream of the frame');
    sink.offer(packet(1999.9), source, H0);
    sink.offer(packet(2000), source, H0);
    sink.offer(packet(3000), source, H0);
    assert.deepEqual(framePosts(state), [1000, 2000], 'the first frame of each second is selected; a third waits for none');
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 1.23456, writeMs: 0.5 });
    sink.offer(packet(3500), source, H0);
    assert.deepEqual(framePosts(state), [1000, 2000, 3500], 'a second skipped while the worker was busy stays open for its next frame');
    state.reply({ type: 'frame', captureMs: 2000, ok: true, bytes: 60, decodeMs: 0.1, writeMs: 2.718281 });
    state.reply({ type: 'frame', captureMs: 3500, ok: false, error: 'EIO: i/o error, write', code: 'EIO' });
    sink.offer(packet(5000), source, H0);
    assert.deepEqual(stops, ['EIO: i/o error, write'], 'the first failure stops TDMS once');
    state.reply({ type: 'finished', splits: 9 });
    const finishing = sink.finish();
    assert.equal(sink.finish(), finishing, 'finish is idempotent');
    sink.offer(packet(6000), source, H0);
    assert.deepEqual(state.posts.at(-1).message, { type: 'finish' });
    const streams = [{ stream: 0, width: 5, height: 3, dir: join(runDir, 'tdms', 'stream-0-5x3'), frames: 2, splits: 1, bytes: 120, firstCaptureMs: 1000, lastCaptureMs: 2000 }];
    state.reply({ type: 'finished', splits: 1, streams, error: 'later error' });
    const summary = await finishing;
    assert.deepEqual(summary, {
      schema: 'labview-benchmark-actor/capture-tdms@1', dir: join(runDir, 'tdms'),
      framesOffered: 5, framesSelected: 3, framesWritten: 2, framesSkippedBusy: 1, framesSkippedBacklog: 0, framesSkippedRam: 0, framesNotWritten: 1, splits: 1, bytesWritten: 120,
      firstCaptureMs: 1000, lastCaptureMs: 2000, maxDecodeMs: 1.235, maxWriteMs: 2.718, streams, unpublished: [], closeFailures: [], stopped: 'EIO: i/o error, write', stoppedCode: 'EIO',
    }, 'the summary counts what happened, lists the series of each stream and keeps the first reason TDMS stopped');
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')), summary, 'tdms.json is written next to ring.json');
    assert.equal(state.closed, 1, 'the worker is closed once');
  }
  {
    // LBA-REQ-111: each stream keeps the first frame of each of its own seconds.
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    sink.offer(packet(1500, 1), Buffer.alloc(1), H1);
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    state.reply({ type: 'frame', captureMs: 1500, ok: true, bytes: 64, decodeMs: 0, writeMs: 0 });
    sink.offer(packet(1900, 1), Buffer.alloc(1), H1);
    sink.offer(packet(2100), Buffer.alloc(1), H0);
    sink.offer(packet(2200, 1), Buffer.alloc(1), H1);
    assert.deepEqual(state.posts.map((p) => [p.message.captureMs, p.message.stream.stream]), [[1000, 0], [1500, 1], [2100, 0], [2200, 1]],
      'a second taken by one stream is still open for the others');
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    assert.deepEqual(plainData(state), { dir: join(runDir, 'tdms'), minFreeBytes: 0 });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    sink.offer(packet(2000), Buffer.alloc(1), H0);
    state.reply({ type: 'frame', captureMs: 1000, ok: false, error: 'PNG is 4x4, 8-bit colour type 3' });
    state.reply({ type: 'frame', captureMs: 2000, ok: false });
    state.closeError = new Error('terminate failed');
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, error: 'not reported' });
    const summary = await finishing;
    assert.deepEqual([summary.stoppedCode, summary.framesNotWritten, summary.stopped, summary.streams], ['TDMS_WRITE', 2, 'PNG is 4x4, 8-bit colour type 3', []],
      'a failure without a code is a TDMS write failure; a close that fails is ignored');
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, onStop: (error) => stops.push(error.message) });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, unpublished: [{ dir: 'x', error: 'EACCES: index.json' }], error: 'EACCES: index.json' });
    const summary = await finishing;
    assert.deepEqual([summary.stopped, summary.stoppedCode, stops.length], ['EACCES: index.json', 'TDMS_FINISH', 0],
      'a failure at finish is recorded without the during-capture warning');
    assert.deepEqual(summary.unpublished, [{ dir: 'x', error: 'EACCES: index.json' }], 'the series left unpublished are in the summary');
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')).unpublished, summary.unpublished, 'and in tdms.json');
  }
  // LBA-REQ-110: a check that failed while finishing (a folder replaced since it was made) keeps its code; a reply with
  // any other code is a finish failure.
  for (const [code, expected] of [['TDMS_VERIFY', 'TDMS_VERIFY'], ['EACCES', 'TDMS_FINISH']]) {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, unpublished: [{ dir: 'x', error: 'swapped' }], error: 'swapped', code });
    const summary = await finishing;
    assert.deepEqual([summary.stopped, summary.stoppedCode, JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')).stoppedCode], ['swapped', expected, expected],
      `a finish that failed with ${code} is ${expected} in the summary and in tdms.json`);
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, onStop: (error, code) => stops.push(error.message, code) });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    sink.offer(packet(2000), Buffer.alloc(1), H0);
    state.crash(new Error('the TDMS worker exited (code 1)'));
    state.crash(new Error('second report'));
    assert.deepEqual([sink.status().state, sink.status().code, sink.status().reason], ['stopped', 'TDMS_WORKER', 'the TDMS worker exited (code 1)'],
      'LBA-REQ-128: a worker that dies is a stop, with its code, in the status');
    const summary = await sink.finish();
    assert.deepEqual([summary.stoppedCode, summary.framesNotWritten, stops], ['TDMS_WORKER', 2, ['the TDMS worker exited (code 1)', 'TDMS_WORKER']],
      'a worker that dies stops TDMS once and counts its queued frames as not written');
    assert.ok(!state.posts.some((p) => p.message.type === 'finish'), 'a dead worker is not asked to finish');
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    const finishing = sink.finish();
    state.crash(new Error('died while finishing'));
    const summary = await finishing;
    assert.deepEqual([summary.stoppedCode, summary.framesNotWritten, summary.splits], ['TDMS_WORKER', 1, 0], 'a worker that dies while finishing ends the finish');
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 20 });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    const summary = await sink.finish();
    assert.deepEqual([summary.stopped, summary.stoppedCode, summary.framesNotWritten], ['the TDMS worker did not finish within 0.02 s', 'TDMS_FINISH', 1],
      'a worker that never finishes is given up on, and Stop does not wait for a close that never ends');
    await tick();
    assert.equal(state.closed, 1, 'the late worker is still told to close');
    // tdms.json has only the 20 ms left after the worker's: its synced write may land after Stop returned.
    for (let waited = 0; !existsSync(join(runDir, 'tdms.json')) && waited < 10000; waited += 10) await tick(10);
    const written = readFileSync(join(runDir, 'tdms.json'), 'utf8');
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    state.reply({ type: 'finished', splits: 1, streams: [] });
    state.crash(new Error('the TDMS worker exited (code 1)'));
    assert.deepEqual([summary.framesWritten, summary.framesNotWritten, summary.stoppedCode, summary.splits], [0, 1, 'TDMS_FINISH', 0],
      'replies after the deadline change nothing');
    assert.equal(readFileSync(join(runDir, 'tdms.json'), 'utf8'), written);
  }
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, onStop: (error) => stops.push(error.message) });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [] });
    const summary = await finishing;
    state.crash(new Error('the TDMS worker exited (code 1)'));
    assert.deepEqual([summary.stopped, summary.stoppedCode, stops], [null, null, []], 'a worker exit reported after a clean finish is not a TDMS failure');
  }
  {
    // LBA-SYS-REQ-004: the frames in flight never need more RAM than TDMS keeps.
    const { state, factory } = fakeBackend();
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory, onStop: (error) => stops.push(error.message) });
    const H8K = streamHeader(2, 7680, 4320, 2);
    const ram8K = tdmsMod.tdmsFrameRamBytes(7680, 4320, 2, 1);
    assert.ok(ram8K <= sinkMod.TDMS_RAM_RESERVE_BYTES && 2 * ram8K > sinkMod.TDMS_RAM_RESERVE_BYTES, 'one 8K RGB frame fits, two do not');
    sink.offer(packet(1000, 2), Buffer.alloc(1), H8K);
    sink.offer(packet(2000, 2), Buffer.alloc(1), H8K);
    sink.offer(packet(2500, 2), Buffer.alloc(1), H8K);
    sink.offer(packet(1100), Buffer.alloc(1), H0);
    assert.deepEqual(framePosts(state), [1000, 1100], 'a second 8K frame waits for RAM; a small frame still goes');
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 132710400, decodeMs: 0, writeMs: 0 });
    sink.offer(packet(2600, 2), Buffer.alloc(1), H8K);
    assert.deepEqual(framePosts(state), [1000, 1100, 2600], 'the RAM of an answered frame is free again, and its second is still open');
    state.reply({ type: 'frame', captureMs: 1100, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    assert.deepEqual(stops, []);
    const huge = streamHeader(3, 8192, 8192);
    sink.offer(packet(3000, 3), Buffer.alloc(1), huge);
    const mib = (tdmsMod.tdmsFrameRamBytes(8192, 8192, 6, 1) / 1024 ** 2).toFixed(1);
    assert.deepEqual(stops, [`a 8192x8192 frame needs ${mib} MiB of RAM to go to TDMS, more than the 256 MiB kept for it`], 'a frame that can never fit stops TDMS');
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0 });
    const summary = await finishing;
    assert.deepEqual([summary.framesSkippedRam, summary.framesSelected, summary.stoppedCode], [2, 3, 'TDMS_RAM']);
  }
  {
    // LBA-REQ-128: onStop is told the code TDMS stopped with, and status() says TDMS stopped with it, at Stop too.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const stops = [];
    let clock = Date.parse('2026-08-03T00:00:00.000Z');
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, onStop: (error, code) => stops.push([error.message, code]) });
    assert.deepEqual(sink.status(), {
      state: 'writing', code: null, reason: null, framesWritten: 0, lastFrameAt: null, stallThresholdMs: 20000, updatedAt: '2026-08-03T00:00:00.000Z',
    }, 'TDMS writes before its first frame');
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    clock += 500;
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    sink.offer(packet(2000), Buffer.alloc(1), H0);
    clock += 500;
    state.reply({ type: 'frame', captureMs: 2000, ok: false, error: 'the drive has less free space than TDMS keeps free', code: 'TDMS_LOW_SPACE' });
    assert.deepEqual(stops, [['the drive has less free space than TDMS keeps free', 'TDMS_LOW_SPACE']], 'onStop gets the code the worker stopped with');
    assert.deepEqual(sink.status(), {
      state: 'stopped', code: 'TDMS_LOW_SPACE', reason: 'the drive has less free space than TDMS keeps free', framesWritten: 1,
      lastFrameAt: new Date(1000).toISOString(), stallThresholdMs: 20000, updatedAt: '2026-08-03T00:00:01.000Z',
    }, 'the status names the stop, its code and the capture time of the last frame TDMS committed');
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, error: 'later error' });
    await finishing;
    assert.deepEqual([sink.status().state, sink.status().code], ['stopped', 'TDMS_LOW_SPACE'], 'Stop reads the first reason TDMS stopped');
  }
  {
    // LBA-REQ-128: frames that keep coming while TDMS commits none for longer than TDMS_STALL_MS stall it, once however
    // long it lasts; its next commit makes it write again.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    let backlog = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, backlog: () => backlog, onStateChange: (status) => changes.push(status) });
    const at = (ms) => {
      clock = ms;
      sink.offer(packet(ms), Buffer.alloc(1), H0);
    };
    const ok = (captureMs) => state.reply({ type: 'frame', captureMs, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    at(1000);
    ok(1000);
    // The worker takes two frames and hangs: every later second is skipped while it is busy.
    for (let ms = 2000; ms <= 22000; ms += 1000) at(ms);
    assert.deepEqual([changes, sink.status().state], [[], 'writing'], 'frames waiting no longer than the threshold are no stall');
    at(23000);
    const stalled = {
      state: 'stalled', code: null, reason: 'no TDMS frame committed for more than 20 s while frames arrived', framesWritten: 1,
      lastFrameAt: new Date(1000).toISOString(), stallThresholdMs: 20000, updatedAt: new Date(23000).toISOString(),
    };
    assert.deepEqual(changes, [stalled], 'a frame that has waited longer than the threshold stalls TDMS');
    assert.equal(sinkMod.tdmsStateLine(stalled),
      'TDMS: stalled: no TDMS frame committed for more than 20 s while frames arrived, after 1 frame(s), the last at 1970-01-01T00:00:01.000Z; the PNG capture goes on',
      'the Output line of a stall names the frames written and when the last was');
    at(24000);
    at(40000);
    assert.equal(changes.length, 1, 'a stall is told once, however long it lasts');
    assert.deepEqual(sink.status(), { ...stalled, updatedAt: new Date(40000).toISOString() }, 'the status says TDMS is stalled');
    clock = 40500;
    ok(2000);
    assert.deepEqual(changes[1], {
      state: 'writing', code: null, reason: null, framesWritten: 2, lastFrameAt: new Date(2000).toISOString(), stallThresholdMs: 20000, updatedAt: new Date(40500).toISOString(),
    }, 'a commit after a stall makes TDMS write again');
    assert.equal(sinkMod.tdmsStateLine(changes[1]), 'TDMS: writing again: 2 frame(s), the last at 1970-01-01T00:00:02.000Z');
    ok(3000);
    // Frames that stop coming (the frame source's own stall) do not stall TDMS, and a slow capture whose one frame was
    // skipped for the PNG backlog is not stalled when its next frame is handed over.
    clock = 100000;
    assert.equal(sink.status().state, 'writing');
    backlog = 0.5;
    at(100000);
    backlog = 0;
    at(160000);
    assert.deepEqual([changes.length, framePosts(state).at(-1), sink.status().state], [2, 160000, 'writing'], 'a frame handed over is not a stall');
    // TDMS that stalls again and commits once Stop has started ends the stall without telling it.
    for (let ms = 161000; ms <= 200000; ms += 1000) at(ms);
    assert.equal(changes.length, 3);
    const finishing = sink.finish();
    ok(160000);
    state.reply({ type: 'finished', splits: 0 });
    await finishing;
    assert.deepEqual([changes.length, sink.status().state], [3, 'writing'], 'a commit while finishing is not told as a change');
  }
  {
    // LBA-REQ-128: a stall that is not over at Stop stays in the status Stop reads.
    const { state, factory } = fakeBackend();
    let clock = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, stallMs: 5000 });
    for (let ms = 1000; ms <= 8000; ms += 1000) {
      clock = ms;
      sink.offer(packet(ms), Buffer.alloc(1), H0);
    }
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0 });
    await finishing;
    assert.deepEqual([sink.status().state, sink.status().reason, sink.status().stallThresholdMs], ['stalled', 'no TDMS frame committed for more than 5 s while frames arrived', 5000],
      'TDMS that ends stalled is stalled at Stop');
  }
  {
    // LBA-REQ-128: frames are seen as they arrive, before their PNG is written, so a PNG write that never completes (no
    // frame offered at all) still stalls TDMS once a frame it could take has waited longer than the threshold.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    let backlog = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, backlog: () => backlog, onStateChange: (status) => changes.push(status) });
    const frame = (frameIndex, ms) => ({ ...packet(ms), frameIndex });
    const arrive = (frameIndex, ms) => {
      clock = ms;
      sink.arrived(frame(frameIndex, ms));
    };
    const offer = (frameIndex, ms, at = ms) => {
      clock = at;
      sink.offer(frame(frameIndex, ms), Buffer.alloc(1), H0);
    };
    const ok = (captureMs) => state.reply({ type: 'frame', captureMs, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    arrive(1, 1000);
    offer(1, 1000);
    ok(1000);
    // Frame 2's PNG write hangs; frames 3 to 23 keep arriving and none is offered.
    for (let index = 2, ms = 2000; ms <= 22000; index += 1, ms += 1000) arrive(index, ms);
    assert.deepEqual([changes, sink.status().state], [[], 'writing'], 'a frame not offered for no longer than the threshold is no stall');
    arrive(23, 23000);
    assert.deepEqual([framePosts(state), changes.map((change) => [change.state, change.framesWritten, change.lastFrameAt, change.updatedAt])],
      [[1000], [['stalled', 1, new Date(1000).toISOString(), new Date(23000).toISOString()]]],
      'frames that keep arriving while an earlier one is never offered stall TDMS');
    offer(2, 2000, 24000);
    ok(2000);
    assert.deepEqual(changes.slice(1).map((change) => [change.state, change.framesWritten, change.lastFrameAt]), [['writing', 2, new Date(2000).toISOString()]],
      'the frame whose write completes is handed over and its commit ends the stall');
    // The ring writes frames in order: the drain catches up, and each frame that arrived meanwhile is offered and committed.
    for (let index = 3; index <= 23; index += 1) {
      offer(index, index * 1000, 24000);
      ok(index * 1000);
    }
    assert.deepEqual([changes.length, sink.status().framesWritten, sink.status().state], [2, 23, 'writing'], 'frames written in turn after a stall are no stall');
    // A slow capture whose frame was skipped for the PNG backlog is not stalled by the next frame, a minute later, being
    // followed by another before its own write completes.
    backlog = 0.5;
    arrive(30, 100000);
    offer(30, 100000);
    backlog = 0;
    arrive(31, 160000);
    arrive(32, 160080);
    offer(31, 160000, 160100);
    offer(32, 160080, 160180);
    assert.deepEqual([changes.length, framePosts(state).at(-1), sink.status().state], [2, 160000, 'writing'], 'a frame offered as soon as it is written is not a stall');
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0 });
    await finishing;
    arrive(40, 400000);
    arrive(41, 401000);
    assert.equal(changes.length, 2, 'frames that arrive once Stop has started are not looked at');
  }
  {
    // LBA-REQ-128: a frame the ring deferred (full) is never offered, so it is not awaited as one: once the frames before
    // it are written, a pause longer than the threshold does not stall TDMS when the next frame arrives and is handed
    // over. Frames deferred while TDMS commits none still stall it.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, onStateChange: (status) => changes.push(status) });
    const frame = (frameIndex, ms, deferred) => ({ ...packet(ms), frameIndex, ...(deferred ? { deferred } : {}) });
    const arrive = (frameIndex, ms, deferred) => {
      clock = ms;
      sink.arrived(frame(frameIndex, ms, deferred));
    };
    const offer = (frameIndex, ms, at = ms) => {
      clock = at;
      sink.offer(frame(frameIndex, ms), Buffer.alloc(1), H0);
    };
    const ok = (captureMs) => state.reply({ type: 'frame', captureMs, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    arrive(1, 1000);
    offer(1, 1000);
    ok(1000);
    // Frame 2, of a second TDMS already took, is still being written when frame 3 finds the ring full and is deferred.
    arrive(2, 1500);
    arrive(3, 2000, 'ring-full');
    offer(2, 1500, 2100);
    arrive(4, 25000);
    offer(4, 25000, 25100);
    ok(25000);
    assert.deepEqual([changes, framePosts(state), sink.status().state], [[], [1000, 25000], 'writing'],
      'a deferred frame is not awaited as an offer: the next frame after a pause, promptly handed over, is no stall');
    for (let index = 5, ms = 26000; ms <= 46000; index += 1, ms += 1000) arrive(index, ms, 'ring-full');
    assert.equal(changes.length, 0, 'frames deferred for no longer than the threshold are no stall');
    arrive(26, 47000, 'ring-full');
    assert.deepEqual(changes.map((change) => [change.state, change.framesWritten, change.updatedAt]), [['stalled', 2, new Date(47000).toISOString()]],
      'frames the ring keeps deferring while TDMS commits none stall it');
  }
  for (const pending of ['not offered (its PNG write hangs)', 'in flight (never answered)', 'not offered, having arrived before the frame committed was offered']) {
    // LBA-REQ-128: a commit while a later frame TDMS could take is still pending does not end the wait: it waits on from
    // that commit, so frames that keep arriving stall TDMS once the threshold has passed since the commit, not since the
    // next frame arrived. A frame that arrived while an earlier one was still to be offered is pending once that one is.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, onStateChange: (status) => changes.push(status) });
    const handOver = pending.startsWith('in flight');
    const offeredLate = pending.includes('arrived before');
    const frame = (frameIndex, ms) => ({ ...packet(ms), frameIndex });
    const arrive = (frameIndex, ms, offered = handOver) => {
      clock = ms;
      sink.arrived(frame(frameIndex, ms));
      if (offered) sink.offer(frame(frameIndex, ms), Buffer.alloc(1), H0);
    };
    arrive(1, 1000, !offeredLate);
    arrive(2, 2000);
    if (offeredLate) {
      clock = 2100;
      sink.offer(frame(1, 1000), Buffer.alloc(1), H0);
    }
    clock = 2500;
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    for (let index = 3, ms = 3000; ms <= 22500; index += 1, ms += 500) arrive(index, ms);
    assert.deepEqual([changes, sink.status().framesWritten], [[], 1], `with a frame ${pending}, no stall until the threshold has passed since the last commit`);
    arrive(100, 22600);
    assert.deepEqual(changes.map((change) => [change.state, change.framesWritten, change.lastFrameAt, change.updatedAt]),
      [['stalled', 1, new Date(1000).toISOString(), new Date(22600).toISOString()]],
      `with a frame ${pending}, TDMS stalls once the threshold has passed since the last commit`);
  }
  {
    // LBA-REQ-128: only the first frame of each second of a stream is awaited, with its own arrival, so a frame of a
    // second TDMS has already taken keeps no wait alive once the frame before it commits: after a source pause longer
    // than the threshold, the next frame skipped for the backlog is no stall.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    let backlog = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, backlog: () => backlog, onStateChange: (status) => changes.push(status) });
    const frame = (frameIndex, ms) => ({ ...packet(ms), frameIndex });
    const arrive = (frameIndex, ms) => {
      clock = ms;
      sink.arrived(frame(frameIndex, ms));
    };
    const offer = (frameIndex, ms, at) => {
      clock = at;
      sink.offer(frame(frameIndex, ms), Buffer.alloc(1), H0);
    };
    arrive(1, 1000);
    arrive(2, 1100);
    offer(1, 1000, 1150);
    clock = 1200;
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    offer(2, 1100, 1250);
    arrive(3, 30000);
    backlog = 0.5;
    offer(3, 30000, 30050);
    assert.deepEqual([changes, sink.status().state, sink.status().framesWritten], [[], 'writing', 1],
      'a frame of a second already taken, offered after the commit, leaves no wait: a frame skipped after a pause is no stall');
  }
  {
    // LBA-REQ-128: an awaited frame keeps its own arrival while frames of a second TDMS already took are written slowly
    // ahead of it: those offers do not restart its wait, so TDMS stalls once it has waited longer than the threshold
    // with no commit, and stays stalled, told once.
    const { state, factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, onStateChange: (status) => changes.push(status) });
    const frame = (frameIndex, ms) => ({ ...packet(ms), frameIndex });
    const arrive = (frameIndex, ms) => {
      clock = ms;
      sink.arrived(frame(frameIndex, ms));
    };
    const offer = (frameIndex, ms, at) => {
      clock = at;
      sink.offer(frame(frameIndex, ms), Buffer.alloc(1), H0);
    };
    // Frames 2 to 5 share frame 1's second; frame 6, of the next second, is awaited from 2000.
    for (let index = 1; index <= 5; index += 1) arrive(index, 900 + index * 100);
    arrive(6, 2000);
    offer(1, 1000, 1500);
    clock = 1600;
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    // Each PNG write takes 10 s: frames 2 to 5 are offered at 11 s, 21 s, 31 s and 41 s, while a frame arrives each second.
    const drained = new Map([[11000, 2], [21000, 3], [31000, 4], [41000, 5]]);
    const step = (index, at) => {
      if (drained.has(at)) offer(drained.get(at), 900 + drained.get(at) * 100, at);
      arrive(index, at);
    };
    for (let index = 7, at = 3000; at <= 22000; index += 1, at += 1000) step(index, at);
    assert.deepEqual([changes, sink.status().state], [[], 'writing'], 'an awaited frame that has waited no longer than the threshold is no stall');
    step(27, 23000);
    for (let index = 28, at = 24000; at <= 45000; index += 1, at += 1000) step(index, at);
    assert.deepEqual(changes.map((change) => [change.state, change.framesWritten, change.lastFrameAt, change.updatedAt]),
      [['stalled', 1, new Date(1000).toISOString(), new Date(23000).toISOString()]],
      'slow writes of frames of a taken second do not restart the wait of the frame awaited behind them');
    assert.equal(sink.status().state, 'stalled', 'no commit for 43 s while a frame TDMS could take is awaited is a stall');
  }
  for (const [why, bytes, postError] of [
    // A copy that fails: here the bytes cannot be read, as a copy that finds no RAM throws from the same call.
    ['copying the PNG', { byteLength: 3, get length() { throw new RangeError('Array buffer allocation failed'); } }, null],
    ['posting it to the worker', Buffer.alloc(3), new Error('the TDMS worker cannot take the frame')],
  ]) {
    // LBA-REQ-110: the ring ignores what offer throws, so a frame the sink cannot copy or post stops TDMS here with
    // TDMS_OFFER, once: it was selected and is not written, and it frees its slot. offer does not throw.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.postError = postError;
    const stops = [];
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, onStop: (error) => stops.push(error.message) });
    assert.doesNotThrow(() => sink.offer(packet(1000), bytes, H0), `a failure ${why} is not thrown to the ring`);
    sink.offer(packet(2000), Buffer.alloc(3), H0);
    const reason = `a frame could not be handed to the TDMS worker: ${postError ? postError.message : 'Array buffer allocation failed'}`;
    assert.deepEqual(stops, [reason], `a failure ${why} stops TDMS once, with why`);
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [] });
    const summary = await finishing;
    assert.deepEqual([summary.stopped, summary.stoppedCode, summary.framesOffered, summary.framesSelected, summary.framesNotWritten, summary.framesWritten, framePosts(state)],
      [reason, 'TDMS_OFFER', 1, 1, 1, 0, []], `a frame not handed over ${why} is selected and not written, and holds no slot at Stop`);
  }
  {
    // LBA-REQ-110: a finish the worker cannot be told of is a finish that failed: Stop still shuts the worker down and
    // writes tdms.json, and the frame handed over counts as not written.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.finishPostError = new Error('the TDMS worker is gone');
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(1000), Buffer.alloc(3), H0);
    const summary = await sink.finish();
    assert.deepEqual([summary.stopped, summary.stoppedCode, summary.framesNotWritten, summary.framesWritten, state.closed, JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')).stopped],
      ['the TDMS worker could not be told to finish: the TDMS worker is gone', 'TDMS_FINISH', 1, 0, 1, 'the TDMS worker could not be told to finish: the TDMS worker is gone'],
      'a finish post that throws fails the finish, and Stop still closes the worker and writes tdms.json');
  }
  {
    // LBA-REQ-110: a worker never told to finish never wrote its index.json files: once its shutdown confirms that it
    // exited, the series it journaled are recovered, as for a worker that died.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.finishPostError = new Error('the TDMS worker is gone');
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(3), H0);
    const series = dying(join(runDir, 'tdms', 'stream-0-5x3'), owned(state, { stream: state.posts[0].message.stream }));
    series.writer.append(T(1), goldenPng(1));
    series.release();
    const summary = await sink.finish();
    assert.deepEqual([summary.stoppedCode, summary.streams.map((s) => [s.stream, s.frames]), summary.framesWritten, summary.framesNotWritten, existsSync(join(series.writer.dir, 'index.json'))],
      ['TDMS_FINISH', [[0, 1]], 1, 0, true], 'the journal of a series the worker wrote is recovered when it could not be told to finish');
  }
  {
    // LBA-REQ-110: only a stream the worker was handed a frame of is salvaged at Stop. Here the first frame's post fails,
    // so a journaled series already in the stream's folder (one an earlier capture left) is not recovered as this
    // capture's, though the worker is then found never told to finish.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.postError = new Error('the TDMS worker cannot take the frame');
    state.finishPostError = new Error('the TDMS worker is gone');
    const earlier = dying(join(runDir, 'tdms', 'stream-0-5x3'), { stream: { stream: 0, width: 5, height: 3, bitDepth: 8, colourType: 6 } });
    earlier.writer.append(T(1), goldenPng(1));
    earlier.release();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(2)), Buffer.alloc(3), H0);
    const summary = await sink.finish();
    assert.deepEqual([summary.stoppedCode, summary.streams, summary.unpublished, existsSync(join(earlier.writer.dir, 'index.json')), existsSync(join(earlier.writer.dir, tdmsMod.TDMS_JOURNAL_FILE))],
      ['TDMS_OFFER', [], [], false, true], 'a stream whose only frame was never handed to the worker is not salvaged: the series already in its folder is left as it is');
  }
  {
    // LBA-REQ-110: nor is the folder of such a stream looked at: here a file at its name, which a recovery of the stream
    // would name as failed.
    const runDir = freshDir();
    mkdirSync(join(runDir, 'tdms'), { recursive: true });
    writeFileSync(join(runDir, 'tdms', 'stream-0-5x3'), 'not a series');
    const { state, factory } = fakeBackend();
    state.postError = new Error('the TDMS worker cannot take the frame');
    state.finishPostError = new Error('the TDMS worker is gone');
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(2)), Buffer.alloc(3), H0);
    const summary = await sink.finish();
    assert.deepEqual([summary.stoppedCode, summary.streams, summary.unpublished], ['TDMS_OFFER', [], []], 'the folder of a stream never handed a frame is not recovered');
  }
  {
    // LBA-REQ-110: the close failures the worker lists are kept in the summary and tdms.json, whatever stopped TDMS.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    const closeFailures = [{ dir: join(runDir, 'tdms', 'stream-0-5x3'), error: 'closing images-00001.tdms failed: EIO: i/o error, close' }];
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [], unpublished: [], closeFailures, error: 'frame is not a PNG (bad signature)' });
    const summary = await finishing;
    assert.deepEqual([summary.closeFailures, JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')).closeFailures, summary.stopped],
      [closeFailures, closeFailures, 'frame is not a PNG (bad signature)'], 'a close failure behind another reason is kept in the summary and tdms.json');
  }
  {
    // LBA-SYS-REQ-005: TDMS backs off while PNG frames fill a quarter of the ring, and tells the worker to wait.
    const { state, factory } = fakeBackend();
    let fraction = sinkMod.TDMS_BACKLOG_LIMIT;
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory, backlog: () => fraction });
    const flag = state.data.backlog;
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    assert.deepEqual([framePosts(state), Atomics.load(flag, 0)], [[], 1], 'a frame offered while PNG frames wait is skipped, and the worker is told to wait');
    fraction = 0.2;
    const waiter = new Worker(
      `const { workerData, parentPort } = require('node:worker_threads');
       parentPort.postMessage(Atomics.wait(workerData, 0, 1, 5000));`,
      { eval: true, workerData: flag },
    );
    const woke = new Promise((resolve) => waiter.once('message', resolve));
    await tick(100);
    sink.offer(packet(1500), Buffer.alloc(1), H0);
    assert.deepEqual([framePosts(state), Atomics.load(flag, 0)], [[1500], 0], 'once the PNG frames catch up, the same second is taken');
    assert.notEqual(await woke, 'timed-out', 'a waiting worker is woken as soon as the backlog clears');
    await waiter.terminate();
    fraction = 0.9;
    sink.offer(packet(2000), Buffer.alloc(1), H0);
    assert.equal(Atomics.load(flag, 0), 1);
    const finishing = sink.finish();
    assert.equal(Atomics.load(flag, 0), 0, 'finishing clears the wait, so the worker drains what it has');
    state.reply({ type: 'frame', captureMs: 1500, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    state.reply({ type: 'finished', splits: 1, streams: [{ stream: 0, width: 5, height: 3, dir: 'd', frames: 1, splits: 1, bytes: 60, firstCaptureMs: 1500, lastCaptureMs: 1500 }] });
    const summary = await finishing;
    assert.deepEqual([summary.framesSkippedBacklog, summary.framesSelected, summary.framesWritten], [2, 1, 1]);
  }
  {
    // A torn split's frames were written, then left out of index.json: the summary counts what the series hold.
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory });
    sink.offer(packet(1000), Buffer.alloc(1), H0);
    sink.offer(packet(2000), Buffer.alloc(1), H0);
    state.reply({ type: 'frame', captureMs: 1000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    state.reply({ type: 'frame', captureMs: 2000, ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    sink.offer(packet(3000), Buffer.alloc(1), H0);
    state.reply({ type: 'frame', captureMs: 3000, ok: false, error: 'EIO; images-00001.tdms could not be cut back', code: 'EIO' });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [{ stream: 0, width: 5, height: 3, dir: 'd', frames: 0, splits: 0, bytes: 0, firstCaptureMs: null, lastCaptureMs: null }] });
    const summary = await finishing;
    assert.deepEqual([summary.framesWritten, summary.framesNotWritten, summary.bytesWritten], [0, 3, 0]);
    // The capture's bounds are the ones its series hold, not those of the frames the worker acknowledged.
    assert.deepEqual([summary.firstCaptureMs, summary.lastCaptureMs], [null, null], 'series that hold no frame give no bounds');
  }
  {
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory });
    const finishing = sink.finish();
    state.reply({
      type: 'finished', splits: 2,
      streams: [
        { stream: 0, width: 5, height: 3, dir: 'd', frames: 2, splits: 1, bytes: 120, firstCaptureMs: 2000, lastCaptureMs: 5000 },
        { stream: 1, width: 4, height: 4, dir: 'e', frames: 0, splits: 0, bytes: 0, firstCaptureMs: null, lastCaptureMs: null },
        { stream: 2, width: 4, height: 4, dir: 'f', frames: 2, splits: 1, bytes: 128, firstCaptureMs: 1500, lastCaptureMs: 3000 },
      ],
    });
    const summary = await finishing;
    assert.deepEqual([summary.firstCaptureMs, summary.lastCaptureMs, summary.splits], [1500, 5000, 2], 'the bounds span every stream that holds a frame');
  }
  {
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(join(root, 'no-such-run'), { backend: factory });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0 });
    const summary = await finishing;
    assert.deepEqual([summary.stoppedCode, /tdms\.json could not be written/.test(summary.stopped), sink.summaryError === summary.stopped], ['TDMS_SUMMARY', true, true]);

    const crashed = fakeBackend();
    const keeps = new sinkMod.CaptureTdmsSink(join(root, 'no-such-run'), { backend: crashed.factory });
    crashed.state.crash(new Error('gone'));
    assert.equal((await keeps.finish()).stoppedCode, 'TDMS_WORKER', 'a summary that cannot be written keeps the earlier reason');
    // LBA-REQ-110: and why tdms.json could not be written is kept beside it, for Stop to report too.
    assert.match(keeps.summaryError ?? '', /^tdms\.json could not be written: ENOENT/, 'the summary failure is kept when TDMS had already stopped');
  }
  {
    // LBA-REQ-110: tdms.json is written without blocking the extension host, and a drive that never finishes the write
    // holds Stop no longer than the TDMS wait.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    const real = fsp.open;
    let hung = 0;
    // tdms.json is written to a new file next to it, then renamed into place: hang the opening of that file.
    fsp.open = (target, ...rest) => (String(target).startsWith(join(runDir, 'tdms.json.')) ? (hung += 1, new Promise(() => {})) : real.call(fsp, target, ...rest));
    try {
      const started = Date.now();
      const finishing = sink.finish();
      state.reply({ type: 'finished', splits: 0 });
      const summary = await Promise.race([finishing, new Promise((_, reject) => setTimeout(() => reject(new Error('a hung tdms.json write held Stop')), 5000).unref())]);
      assert.deepEqual([hung, summary.stoppedCode], [1, 'TDMS_SUMMARY']);
      assert.match(summary.stopped, /^tdms\.json could not be written: the drive did not finish within the 0\.1 s Stop waits for TDMS$/);
      assert.ok(Date.now() - started < 2000, `Stop went on after ${Date.now() - started} ms`);
    } finally {
      fsp.open = real;
    }
  }
  for (const [kind, link] of [['hard', (target, at) => linkSync(target, at)], ['symbolic', (target, at) => symlinkSync(target, at, 'file')]]) {
    // LBA-REQ-110: tdms.json is never written through what is at its name: a link there, hard or symbolic, is replaced
    // by the run's own tdms.json, and the file it named is left as it was.
    const runDir = freshDir();
    mkdirSync(runDir);
    const outside = `${runDir}-outside.json`;
    writeFileSync(outside, 'not the run');
    try {
      link(outside, join(runDir, 'tdms.json'));
    } catch (error) {
      if (kind === 'symbolic' && error.code === 'EPERM') {
        console.log('capture-tdms: symbolic links cannot be made here; the symbolic tdms.json case is skipped');
        continue;
      }
      throw error;
    }
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [] });
    const summary = await finishing;
    const file = join(runDir, 'tdms.json');
    assert.deepEqual([summary.stopped, readFileSync(outside, 'utf8'), lstatSync(file).isFile(), statSync(file).nlink, JSON.parse(readFileSync(file, 'utf8')), readdirSync(runDir)],
      [null, 'not the run', true, 1, JSON.parse(JSON.stringify(summary)), ['tdms.json']], `a ${kind} link at tdms.json is replaced, and the file it named is not written`);
  }
  {
    // LBA-REQ-110: a tdms.json that cannot be replaced, here a folder at its name, is TDMS_SUMMARY with why, and the
    // new file written for it is removed.
    const runDir = freshDir();
    mkdirSync(join(runDir, 'tdms.json'), { recursive: true });
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [] });
    const summary = await finishing;
    assert.equal(summary.stoppedCode, 'TDMS_SUMMARY');
    assert.match(summary.stopped, /^tdms\.json could not be written: (EISDIR|EPERM)/, 'why the summary could not be written is kept');
    assert.deepEqual(readdirSync(runDir), ['tdms.json'], 'the new file written for tdms.json is removed');
  }
  {
    // LBA-REQ-110: a worker that dies leaves its series without index.json; the sink recovers each stream it sent frames of.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    sink.offer(packet(T(2)), Buffer.alloc(1), H0);
    // What the worker wrote before it died: both frames read back and journaled, only the first acknowledged.
    const seriesDir = join(runDir, 'tdms', 'stream-0-5x3');
    const died = dying(seriesDir, owned(state, { stream: state.posts[0].message.stream, capBytes: undefined }));
    died.writer.append(T(1), goldenPng(1));
    died.writer.append(T(2), goldenPng(2));
    state.reply({ type: 'frame', captureMs: T(1), ok: true, bytes: 60, decodeMs: 0, writeMs: 0 });
    assert.deepEqual([sink.status().framesWritten, sink.status().lastFrameAt], [1, new Date(T(1)).toISOString()], 'while capturing, the status knows the acknowledged frame only');
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    died.release();
    assert.deepEqual(summary.streams, [{ stream: 0, width: 5, height: 3, dir: seriesDir, frames: 2, splits: 1, bytes: 120, firstCaptureMs: T(1), lastCaptureMs: T(2), firstSplitPath: join(seriesDir, 'images-00001.tdms') }],
      'the series is recovered from its journal');
    assert.deepEqual([summary.framesSelected, summary.framesWritten, summary.framesNotWritten, summary.splits, summary.bytesWritten, summary.stoppedCode], [2, 2, 0, 1, 120, 'TDMS_WORKER'],
      'a frame journaled but not acknowledged counts as written, because its series holds it');
    assert.deepEqual([existsSync(join(seriesDir, 'index.json')), existsSync(join(seriesDir, tdmsMod.TDMS_JOURNAL_FILE))], [true, false]);
    const { state: stopState, code, framesWritten, lastFrameAt } = sink.status();
    assert.deepEqual([stopState, code, framesWritten, lastFrameAt], ['stopped', 'TDMS_WORKER', 2, new Date(T(2)).toISOString()],
      'LBA-REQ-128: at Stop the status describes the recovered series: its last frame is the one recovered from the journal');
  }
  {
    // LBA-REQ-110: a frame posted does not make the series in its stream's folder this capture's. Here the folder holds
    // an earlier capture's series, which the worker refused before it died: Stop neither recovers it nor removes its
    // journal, and names it nowhere.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    const seriesDir = join(runDir, 'tdms', 'stream-0-5x3');
    const earlier = dying(seriesDir, { stream: { stream: 0, width: 5, height: 3, bitDepth: 8, colourType: 6 }, owner: 'an earlier capture' });
    earlier.writer.append(T(1), goldenPng(1));
    earlier.release();
    const before = filesOf(seriesDir);
    sink.offer(packet(T(2)), Buffer.alloc(1), H0);
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    assert.deepEqual([summary.streams, summary.unpublished, summary.framesWritten, filesOf(seriesDir)], [[], [], 0, before],
      'an earlier capture\'s series in a posted stream\'s folder is not recovered, and keeps its journal');
  }
  {
    // LBA-REQ-110: recovery rechecks the owner against its own folder snapshot. A stream folder replaced after the
    // sink's quick owner check is not recovered, even when the replacement has a journal.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    const seriesDir = join(runDir, 'tdms', 'stream-0-5x3');
    const ownedDir = `${seriesDir}-owned`;
    const original = dying(seriesDir, owned(state, { stream: state.posts[0].message.stream }));
    original.writer.append(T(1), goldenPng(1));
    original.release();
    const originalFiles = filesOf(seriesDir);
    let replacementFiles;
    let replaced = false;
    const realOwnedBy = tdmsMod.tdmsSeriesOwnedBy;
    tdmsMod.tdmsSeriesOwnedBy = async (...args) => {
      const owns = await realOwnedBy(...args);
      if (owns && !replaced) {
        renameSync(seriesDir, ownedDir);
        mkdirSync(seriesDir);
        writeFileSync(join(seriesDir, tdmsMod.TDMS_OWNER_FILE), `${JSON.stringify({ Capture: 'replacement-capture' })}\n`);
        writeFileSync(join(seriesDir, tdmsMod.TDMS_JOURNAL_FILE), '{}\n');
        replacementFiles = filesOf(seriesDir);
        replaced = true;
      }
      return owns;
    };
    let summary;
    try {
      state.crash(new Error('the TDMS worker exited (code 1)'));
      summary = await sink.finish();
    } finally {
      tdmsMod.tdmsSeriesOwnedBy = realOwnedBy;
    }
    assert.ok(replaced, 'the test replaces the series after the sink owner check');
    assert.deepEqual([summary.streams, summary.unpublished, summary.framesWritten, filesOf(ownedDir), filesOf(seriesDir)],
      [[], [], 0, originalFiles, replacementFiles],
      'recovery leaves the moved original and replacement unchanged, and publishes neither');
  }
  {
    // LBA-REQ-110: the same for a worker past its deadline: an index.json another capture published in a posted
    // stream's folder is not read as this capture's.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    const earlier = new tdmsMod.TdmsSeriesWriter(join(runDir, 'tdms', 'stream-0-5x3'), { stream: state.posts[0].message.stream });
    earlier.append(T(1), goldenPng(1));
    earlier.finish();
    const summary = await sink.finish();
    assert.deepEqual([summary.streams, summary.unpublished, summary.framesWritten], [[], [], 0], 'a published series that does not name this capture is not read');
  }
  {
    // LBA-REQ-110: a series the sink cannot recover after its worker died is named in tdms.json with why, and its
    // journal stays; a stream whose folder was never made had no frame written and is not named.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    sink.offer(packet(T(2), 1), Buffer.alloc(1), H1);
    const seriesDir = join(runDir, 'tdms', 'stream-0-5x3');
    mkdirSync(join(seriesDir, tdmsMod.TDMS_JOURNAL_FILE), { recursive: true });
    writeFileSync(join(seriesDir, tdmsMod.TDMS_OWNER_FILE), `${JSON.stringify({ Capture: state.data.owner })}\n`);
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    assert.deepEqual([summary.unpublished.map((u) => u.dir), summary.streams, summary.stoppedCode], [[seriesDir], [], 'TDMS_WORKER'],
      `a series whose recovery fails is named, and only it (got ${JSON.stringify(summary.unpublished)})`);
    assert.match(summary.unpublished[0].error, /^recovery failed: EISDIR/);
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8')).unpublished, summary.unpublished, 'and in tdms.json');
    assert.ok(statSync(join(seriesDir, tdmsMod.TDMS_JOURNAL_FILE)).isDirectory() && !existsSync(join(seriesDir, 'index.json')), 'its journal stays for a later recovery');
  }
  {
    // LBA-REQ-110: nothing is recovered through a tdms folder that is a link or junction, which could lead to another
    // run's series: when recovering, the folder is named in unpublished, and the series it leads to is left as it was.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    const elsewhere = freshDir();
    const series = dying(join(elsewhere, 'stream-0-5x3'), owned(state, { stream: state.posts[0].message.stream }));
    series.writer.append(T(1), goldenPng(1));
    series.release();
    const before = filesOf(series.writer.dir);
    symlinkSync(elsewhere, join(runDir, 'tdms'), 'junction');
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    assert.deepEqual([summary.streams, summary.framesWritten, summary.unpublished.map((u) => u.dir)], [[], 0, [join(runDir, 'tdms')]],
      'a linked tdms folder is named as a failed recovery, and nothing is recovered through it');
    assert.match(summary.unpublished[0].error, /^recovery failed: .* is not a folder of its own \(a symbolic link, a junction or a file\)/);
    assert.deepEqual(filesOf(series.writer.dir), before, 'the series the link leads to keeps its journal and gets no index.json');
  }
  {
    // LBA-REQ-110: a worker past its deadline has only the index.json files it published read, never through a stream
    // folder that is a link or junction: such a series is left out, and named nowhere as no recovery ran.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    // Published at the stream folder's own path, then moved away and a junction to it put at its name: its index.json
    // names the files at that path, so only the folder's own check keeps it from being read.
    const streamDir = join(runDir, 'tdms', 'stream-0-5x3');
    const other = new tdmsMod.TdmsSeriesWriter(streamDir, owned(state, { stream: state.posts[0].message.stream }));
    other.append(T(1), goldenPng(1));
    other.finish();
    const elsewhere = freshDir();
    renameSync(streamDir, elsewhere);
    symlinkSync(elsewhere, streamDir, 'junction');
    const summary = await sink.finish();
    assert.deepEqual([summary.streams, summary.framesWritten, summary.unpublished], [[], 0, []], 'a published series behind a linked stream folder is not read');
  }
  {
    // LBA-REQ-110: the same worker past its deadline with the tdms folder itself a junction: nothing is read through it,
    // and the folder is named nowhere, as no recovery ran.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    const elsewhere = freshDir();
    const other = new tdmsMod.TdmsSeriesWriter(join(elsewhere, 'stream-0-5x3'), owned(state, { stream: state.posts[0].message.stream }));
    other.append(T(1), goldenPng(1));
    other.finish();
    symlinkSync(elsewhere, join(runDir, 'tdms'), 'junction');
    const summary = await sink.finish();
    assert.deepEqual([summary.streams, summary.framesWritten, summary.unpublished], [[], 0, []],
      'a published series behind a linked tdms folder is not read, and the folder is not named without a recovery');
  }
  {
    // LBA-REQ-110: a worker that died before it made the tdms folder wrote no frame: recovery finds no folder and names
    // nothing.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    assert.deepEqual([existsSync(join(runDir, 'tdms')), summary.streams, summary.unpublished, summary.stoppedCode], [false, [], [], 'TDMS_WORKER'],
      'a missing tdms folder is not a failed recovery');
  }
  {
    // LBA-REQ-110: the Output names what Stop could not finish: a series left unpublished, whose journal (if it has one)
    // stays; a close failure, unless it is the reason TDMS stopped, already in the summary line; and a tdms.json not
    // written after TDMS had stopped for another reason.
    const base = { unpublished: [], closeFailures: [], stopped: null };
    const closeA = { dir: '/run/tdms/stream-0-5x3', error: keptClose('images-00001.tdms') };
    const closeB = { dir: '/run/tdms/stream-1-4x4', error: 'closing images-00002.tdms failed: EIO: i/o error, close; images-00002.tdms is torn, so it and its frames are left out of index.json' };
    assert.deepEqual(sinkMod.tdmsFailureLines(base, undefined), [], 'a clean Stop adds no line');
    assert.deepEqual(sinkMod.tdmsFailureLines({ ...base, unpublished: [{ dir: '/run/tdms/stream-0-5x3', error: 'EIO: i/o error, write' }] }, undefined),
      ['TDMS: index.json could not be written in /run/tdms/stream-0-5x3 (EIO: i/o error, write); any index.journal.jsonl there is left in place for recovery.']);
    assert.deepEqual(sinkMod.tdmsFailureLines({ ...base, closeFailures: [closeA, closeB], stopped: 'frame is not a PNG (bad signature)' }, undefined), [
      `TDMS: ${closeA.error} in ${closeA.dir}.`,
      `TDMS: ${closeB.error} in ${closeB.dir}.`,
    ], 'every close failure behind another reason is named, as the writer says it: a kept split stays in index.json, a torn one is left out');
    assert.deepEqual(sinkMod.tdmsFailureLines({ ...base, closeFailures: [closeA, closeB], stopped: `${closeA.error} in ${closeA.dir}` }, undefined),
      [`TDMS: ${closeB.error} in ${closeB.dir}.`], 'the close failure that stopped TDMS is not named twice');
    // Another stream's split of the same number can fail to close with the same text: only the one in the folder the
    // reason names is in the summary line already, and a reason with the same text but no folder (a frame's) names none.
    const closeA2 = { dir: '/run/tdms/stream-1-4x4', error: closeA.error };
    assert.deepEqual([
      sinkMod.tdmsFailureLines({ ...base, closeFailures: [closeA, closeA2], stopped: `${closeA.error} in ${closeA.dir}` }, undefined),
      sinkMod.tdmsFailureLines({ ...base, closeFailures: [closeA, closeA2], stopped: closeA.error }, undefined),
    ], [[`TDMS: ${closeA.error} in ${closeA2.dir}.`], [`TDMS: ${closeA.error} in ${closeA.dir}.`, `TDMS: ${closeA.error} in ${closeA2.dir}.`]],
    'a close failure with the same text in another folder is still named');
    assert.deepEqual([sinkMod.tdmsFailureLines({ ...base, stopped: 'x' }, 'tdms.json could not be written: EIO'), sinkMod.tdmsFailureLines({ ...base, stopped: 'tdms.json could not be written: EIO' }, 'tdms.json could not be written: EIO')],
      [['TDMS: tdms.json could not be written: EIO'], []], 'a tdms.json not written is named unless it is why TDMS stopped');
  }
  {
    // LBA-REQ-110: a worker past its deadline may still be writing, so only the index.json files it has published are read.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    sink.offer(packet(T(2), 1), Buffer.alloc(1), H1);
    const published = dying(join(runDir, 'tdms', 'stream-0-5x3'), owned(state, { stream: state.posts[0].message.stream }));
    published.writer.append(T(1), goldenPng(1));
    published.writer.finish();
    const writing = dying(join(runDir, 'tdms', 'stream-1-4x4'), owned(state, { stream: GRAY_4x4 }));
    writing.writer.append(T(2), grayPng);
    // An index.json that cannot be read (here a folder) is left out and named nowhere: no recovery ran on it.
    mkdirSync(join(writing.writer.dir, 'index.json'));
    const summary = await sink.finish();
    writing.release();
    assert.deepEqual([summary.streams.map((s) => [s.stream, s.frames]), summary.framesWritten, summary.framesNotWritten, summary.stoppedCode, summary.unpublished], [[[0, 1]], 1, 1, 'TDMS_FINISH', []],
      'the published series counts; the other is not touched while its worker may still write, and is not named as a failed recovery');
    assert.deepEqual(readdirSync(writing.writer.dir).sort(), ['images-00001.tdms', 'images-00001.tdms_index', 'index.json', tdmsMod.TDMS_JOURNAL_FILE, tdmsMod.TDMS_OWNER_FILE].sort());
  }
  {
    // LBA-REQ-110: reading the published index.json files also ends at the deadline: no other stream's is read after it.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    sink.offer(packet(T(2), 1), Buffer.alloc(1), H1);
    const slowDir = join(runDir, 'tdms', 'stream-0-5x3');
    const nextDir = join(runDir, 'tdms', 'stream-1-4x4');
    for (const [dir, stream, ms, png] of [[slowDir, state.posts[0].message.stream, T(1), goldenPng(1)], [nextDir, GRAY_4x4, T(2), grayPng]]) {
      const series = dying(dir, owned(state, { stream }));
      series.writer.append(ms, png);
      series.writer.finish();
    }
    const realLstat = fsp.lstat;
    const realOpen = fsp.open;
    const read = [];
    const opened = [];
    let slowRead;
    const slowDone = new Promise((resolve) => { slowRead = resolve; });
    // Stream 0's index.json takes three times the reading time to check, the first step of reading it once its folder
    // is checked.
    fsp.lstat = (target, ...rest) => {
      read.push(String(target));
      return String(target) === join(slowDir, 'index.json')
        ? new Promise((resolve) => setTimeout(resolve, 150)).then(() => realLstat.call(fsp, target, ...rest)).finally(slowRead)
        : realLstat.call(fsp, target, ...rest);
    };
    fsp.open = (target, ...rest) => {
      opened.push(String(target));
      return realOpen.call(fsp, target, ...rest);
    };
    try {
      const summary = await sink.finish();
      await slowDone;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual([summary.streams, read.includes(join(slowDir, 'index.json')), read.includes(join(nextDir, 'index.json'))], [[], true, false],
        'a published index.json not read before the deadline is not read after it');
      assert.equal(opened.includes(join(slowDir, 'index.json')), false, 'and an index.json whose check outlasts the deadline is not opened after it');
    } finally {
      fsp.lstat = realLstat;
      fsp.open = realOpen;
    }
  }
  {
    // LBA-REQ-110: a worker that replied but does not end when told to is waited for until the finish timeout at
    // most; its series are the ones it replied with.
    const { state, factory } = fakeBackend();
    state.closeHangs = true;
    const runDir = freshDir();
    mkdirSync(runDir);
    // The worker's time is 0.3 s, and tdms.json gets the 0.3 s after it: enough for a synced write on a slow runner.
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 300 });
    const started = performance.now();
    const finishing = sink.finish();
    state.reply({ type: 'finished', splits: 0, streams: [] });
    const summary = await Promise.race([finishing, new Promise((resolve) => setTimeout(() => resolve('hung'), 4000))]);
    const took = performance.now() - started;
    assert.ok(summary !== 'hung' && took >= 290 && took < 2000, `Stop waits for a shutdown that never ends until the finish timeout, not for ever (took ${took.toFixed(0)} ms)`);
    assert.deepEqual([summary.stopped, summary.streams, state.closed], [null, [], 1]);
  }
  for (const closeHangs of [true, false]) {
    // LBA-REQ-110: Stop's deadlines run on a monotonic clock. A wall clock set back an hour while Stop waits holds it
    // neither for a shutdown that never ends nor for a tdms.json write that never ends.
    const { state, factory } = fakeBackend();
    state.closeHangs = closeHangs;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    const realOpen = fsp.open;
    const realNow = Date.now;
    fsp.open = (target, ...rest) => (String(target).startsWith(join(runDir, 'tdms.json.')) ? new Promise(() => {}) : realOpen.call(fsp, target, ...rest));
    try {
      const started = performance.now();
      const finishing = sink.finish();
      Date.now = () => realNow() - 3_600_000;
      state.reply({ type: 'finished', splits: 0, streams: [] });
      const summary = await Promise.race([finishing, new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))]);
      const took = performance.now() - started;
      assert.ok(summary !== 'hung' && took < 1000, `a wall clock set back does not hold Stop (close ${closeHangs ? 'hangs' : 'ends'}, took ${took.toFixed(0)} ms)`);
      assert.equal(summary.stoppedCode, 'TDMS_SUMMARY');
    } finally {
      fsp.open = realOpen;
      Date.now = realNow;
    }
  }
  for (const [why, spoil] of [['never ends', (state) => { state.closeHangs = true; }], ['fails', (state) => { state.closeError = new Error('terminate failed'); }]]) {
    // A worker that died, but whose shutdown never confirms that it exited, may still be writing: its journal stays.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    spoil(state);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    const seriesDir = join(runDir, 'tdms', 'stream-0-5x3');
    const died = dying(seriesDir, owned(state, { stream: state.posts[0].message.stream, capBytes: undefined }));
    died.writer.append(T(1), goldenPng(1));
    state.crash(new Error('the TDMS worker exited (code 1)'));
    const summary = await sink.finish();
    died.release();
    assert.deepEqual([summary.streams, summary.framesWritten, summary.stoppedCode], [[], 0, 'TDMS_WORKER'], `a shutdown that ${why} recovers nothing`);
    assert.deepEqual([existsSync(join(seriesDir, 'index.json')), existsSync(join(seriesDir, tdmsMod.TDMS_JOURNAL_FILE))], [false, true], `a shutdown that ${why} leaves the journal for a later recovery`);
  }
  {
    // LBA-REQ-110: once the time to recover is up, no other stream's recovery is started, not even its first read.
    const runDir = freshDir();
    mkdirSync(runDir);
    const { state, factory } = fakeBackend();
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, finishTimeoutMs: 50 });
    sink.offer(packet(T(1)), Buffer.alloc(1), H0);
    sink.offer(packet(T(2), 1), Buffer.alloc(1), H1);
    const slowDir = join(runDir, 'tdms', 'stream-0-5x3');
    const nextDir = join(runDir, 'tdms', 'stream-1-4x4');
    const slow = dying(slowDir, owned(state, { stream: state.posts[0].message.stream }));
    for (const [ms, png] of fiveFrames) slow.writer.append(ms, png);
    const next = dying(nextDir, owned(state, { stream: GRAY_4x4 }));
    next.writer.append(T(2), grayPng);
    slow.release();
    next.release();
    const real = { lstat: fsp.lstat, readdir: fsp.readdir };
    const listed = [];
    let statted;
    const slowStat = new Promise((resolve) => { statted = resolve; });
    // The first split of stream 0 takes three times the recovery time to lstat.
    fsp.lstat = (target, ...rest) => (String(target).startsWith(join(slowDir, 'images-'))
      ? new Promise((resolve) => setTimeout(resolve, 150)).then(() => real.lstat.call(fsp, target, ...rest)).finally(statted)
      : real.lstat.call(fsp, target, ...rest));
    fsp.readdir = (target, ...rest) => (listed.push(String(target)), real.readdir.call(fsp, target, ...rest));
    try {
      state.crash(new Error('the TDMS worker exited (code 1)'));
      const summary = await sink.finish();
      await slowStat;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual([summary.streams, listed.includes(slowDir), listed.includes(nextDir)], [[], true, false], 'a stream not started before the deadline is not read after it');
      assert.deepEqual(summary.unpublished, [], 'a recovery the deadline stopped is not named as failed');
      assert.deepEqual([slowDir, nextDir].map((d) => [existsSync(join(d, tdmsMod.TDMS_JOURNAL_FILE)), existsSync(join(d, 'index.json'))]), [[true, false], [true, false]],
        'both journals stay for a later recovery');
    } finally {
      Object.assign(fsp, real);
    }
  }
  {
    // LBA-REQ-110: the ring calls updateBacklog as frames arrive and reach the drive, not only when a frame is offered.
    const { state, factory } = fakeBackend();
    let fraction = 0.5;
    const sink = new sinkMod.CaptureTdmsSink(freshDir(), { backend: factory, backlog: () => fraction });
    const flag = state.data.backlog;
    assert.deepEqual([sink.updateBacklog(), Atomics.load(flag, 0)], [true, 1], 'PNG frames back up: the worker waits');
    fraction = 0.1;
    assert.deepEqual([sink.updateBacklog(), Atomics.load(flag, 0)], [false, 0], 'they catch up: the worker resumes');
    fraction = 0.9;
    sink.updateBacklog();
    const finishing = sink.finish();
    assert.deepEqual([Atomics.load(flag, 0), sink.updateBacklog(), Atomics.load(flag, 0)], [0, false, 0], 'once finishing starts the worker never waits again');
    sink.offer(packet(9000), Buffer.alloc(1), H0);
    assert.equal(Atomics.load(flag, 0), 0, 'not even for a frame offered while finishing');
    state.reply({ type: 'finished', splits: 0, streams: [] });
    await finishing;
  }

  // ---- The real worker thread ----
  {
    const runDir = freshDir();
    mkdirSync(runDir);
    // The 4x4 gray frame (one pixel more than 5x3) fits a split of its own with its header exactly; two 5x3 frames do not.
    const sink = new sinkMod.CaptureTdmsSink(runDir, { capBytes: STREAM_HEADER_RGBA + SEGMENT_5x3 + 4 });
    sink.offer(packet(1700000000017), goldenPng(1), H0);
    sink.offer(packet(1700000000517, 1), grayPng, H1);
    // Two frames are in flight at most; let the worker answer before the third.
    for (let waited = 0; sink.inFlight > 0 && waited < 10000; waited += 10) await tick(10);
    sink.offer(packet(1700000001017), goldenPng(3), H0);
    const summary = await sink.finish();
    assert.deepEqual([summary.framesWritten, summary.splits, summary.bytesWritten, summary.stopped], [3, 3, 184, null], `the worker writes all three frames (got ${JSON.stringify(summary)})`);
    assert.deepEqual(summary.streams.map((s) => [s.stream, s.width, s.height, s.frames, s.splits, basename(s.dir)]), [[0, 5, 3, 2, 2, 'stream-0-5x3'], [1, 4, 4, 1, 1, 'stream-1-4x4']]);
    const manifest = JSON.parse(readFileSync(join(runDir, 'tdms', 'stream-0-5x3', 'index.json'), 'utf8'));
    assert.deepEqual(manifest.Frames.map((f) => [basename(f.SplitPath), f.PixelSha256Hex]), [['images-00001.tdms', GOLDEN.pixelSha[0]], ['images-00002.tdms', GOLDEN.pixelSha[1]]]);
    assert.ok(existsSync(join(runDir, 'tdms.json')));

    // LBA-REQ-110: the real worker dies after writing two frames; its series is recovered with both.
    const crashRun = freshDir();
    mkdirSync(crashRun);
    const crashing = new sinkMod.CaptureTdmsSink(crashRun);
    crashing.offer(packet(T(1)), goldenPng(1), H0);
    for (let waited = 0; crashing.inFlight > 0 && waited < 10000; waited += 10) await tick(10);
    crashing.offer(packet(T(2)), goldenPng(2), H0);
    for (let waited = 0; crashing.inFlight > 0 && waited < 10000; waited += 10) await tick(10);
    crashing.backend.post(null);
    for (let waited = 0; !crashing.workerGone && waited < 10000; waited += 10) await tick(10);
    const crashSummary = await crashing.finish();
    const crashSeries = join(crashRun, 'tdms', 'stream-0-5x3');
    assert.deepEqual([crashSummary.stoppedCode, crashSummary.framesWritten, crashSummary.streams.map((s) => [s.frames, s.firstCaptureMs, s.lastCaptureMs])],
      ['TDMS_WORKER', 2, [[2, T(1), T(2)]]], `the crashed worker's series is recovered (got ${JSON.stringify(crashSummary)})`);
    assert.deepEqual(JSON.parse(readFileSync(join(crashSeries, 'index.json'), 'utf8')).Frames.map((f) => f.PixelSha256Hex), [GOLDEN.pixelSha[0], sha(tdmsMod.decodePngToXrgb(goldenPng(2)).xrgb)]);
    assert.ok(!existsSync(join(crashSeries, tdmsMod.TDMS_JOURNAL_FILE)), 'its journal is gone');
    const errors = [];
    const backend = sinkMod.workerTdmsBackend({ dir: freshDir() }, () => {}, (error) => errors.push(error.message));
    backend.post(null);
    for (let waited = 0; errors.length < 2 && waited < 10000; waited += 20) await tick(20);
    assert.ok(errors.some((m) => /the TDMS worker exited \(code 1\)/.test(m)), `a worker that dies on its own is reported (got ${JSON.stringify(errors)})`);
    await backend.close();

    const quiet = [];
    const closing = sinkMod.workerTdmsBackend({ dir: freshDir() }, () => {}, (error) => quiet.push(error.message));
    await closing.close();
    await tick(50);
    assert.deepEqual(quiet, [], 'closing the worker is not reported as an error');
  }

  // ---- The ring hands each written frame to TDMS ----
  {
    const frames = [1, 2, 3].map((seed) => encodePng(6, 6, 0, (x, y) => [(seed * 41 + x * 9 + y * 5) & 0xff]));
    const files = new Map();
    const seen = [];
    let ticks = 0n;
    const ring = new ringMod.CaptureRing(freshDir(), Math.ceil(frames[0].length * 1.5), {
      clock: { now: () => { ticks += 10_000_000n; return { ticks, epochMs: 1_700_000_000_000 + Number(ticks) / 10_000 }; } },
      writer: { async write(file, data) { files.set(basename(file), Buffer.from(data)); } },
      onFrameWritten: (p, bytes) => {
        seen.push({ index: p.frameIndex, written: p.written, onDisk: files.has(p.file), data: Buffer.from(bytes) });
        if (seen.length === 1) throw new Error('a consumer bug');
      },
    });
    mkdirSync(ring.dir, { recursive: true });
    for (const frame of frames) {
      ring.write(frame);
      await tick();
    }
    const summary = await ring.finish();
    assert.equal(summary.framesWritten, 3, 'a consumer that throws does not stop the drain');
    assert.deepEqual(seen.map((s) => [s.index, s.written, s.onDisk]), [[1, true, true], [2, true, true], [3, true, true]],
      'each frame is handed over after its file is written');
    assert.ok(seen.every((s, i) => s.data.equals(frames[i])), 'the bytes handed over are the frame, including one that wraps the end of the ring');
  }
  {
    // LBA-REQ-128: the ring tells each frame as it is taken, before its file is written, so a write that never
    // completes does not hide that frames keep arriving; a frame deferred because the ring is full is told too.
    const frames = [1, 2, 3].map((seed) => encodePng(6, 6, 0, (x, y) => [(seed * 41 + x * 9 + y * 5) & 0xff]));
    const arrived = [];
    const written = [];
    let ticks = 0n;
    const ring = new ringMod.CaptureRing(freshDir(), frames[0].length + frames[1].length + Math.floor(frames[2].length / 2), {
      clock: { now: () => { ticks += 10_000_000n; return { ticks, epochMs: 1_700_000_000_000 + Number(ticks) / 10_000 }; } },
      writer: { write: () => new Promise(() => {}) },
      onFrameWritten: (p) => written.push(p.frameIndex),
      onFrameArrived: (p) => {
        arrived.push([p.frameIndex, p.epochMs, p.deferred ?? null]);
        if (arrived.length === 1) throw new Error('a consumer bug');
      },
    });
    mkdirSync(ring.dir, { recursive: true });
    for (const frame of frames) {
      ring.write(frame);
      await tick();
    }
    assert.deepEqual(arrived, [[1, 1_700_000_001_000, null], [2, 1_700_000_002_000, null], [3, 1_700_000_003_000, 'ring-full']],
      'each frame is told as it arrives, with its time, while the first write has not completed; a consumer that throws stops nothing');
    assert.deepEqual(written, [], 'no frame was written');
  }
  {
    // LBA-REQ-128: the TDMS sink awaits only frames the ring holds to write, never one it deferred, so the ring's capacity
    // bounds what the sink keeps while a PNG write never completes and frames keep arriving, one second apart.
    const png = encodePng(6, 6, 0, (x, y) => [(x * 9 + y * 5) & 0xff]);
    const { factory } = fakeBackend();
    const changes = [];
    let clock = 0;
    const runDir = freshDir();
    mkdirSync(runDir);
    const sink = new sinkMod.CaptureTdmsSink(runDir, { backend: factory, now: () => clock, onStateChange: (status) => changes.push(status.state) });
    let ticks = 0n;
    let arrivals = 0;
    let mostAwaited = 0;
    let unbounded = false;
    const ring = new ringMod.CaptureRing(freshDir(), png.length * 2 + Math.floor(png.length / 2), {
      clock: { now: () => { ticks += 10_000_000n; return { ticks, epochMs: 1_700_000_000_000 + Number(ticks) / 10_000 }; } },
      writer: { write: () => new Promise(() => {}) },
      onFrameArrived: (p) => {
        clock = p.epochMs - 1_700_000_000_000;
        arrivals += 1;
        sink.arrived(p);
        mostAwaited = Math.max(mostAwaited, sink.unoffered.length);
        if (sink.unoffered.length > ring.stats().framesPending) unbounded = true;
      },
    });
    mkdirSync(ring.dir, { recursive: true });
    for (let index = 0; index < 40; index += 1) {
      ring.write(png);
      await tick();
    }
    assert.deepEqual([arrivals, ring.stats().framesPending, mostAwaited, unbounded], [40, 2, 2, false],
      'the sink awaits no more frames than the ring holds to write, however many arrive');
    assert.deepEqual(changes, ['stalled'], 'frames the ring defers while no TDMS frame commits still stall TDMS');
  }
  {
    // A frame that wraps the end of the ring is copied whole before it is written; a copy that finds no RAM fails the
    // drain like a failed write: it is reported once, and Stop says why instead of losing the frame unnoticed.
    const frames = [1, 2].map((seed) => encodePng(6, 6, 0, (x, y) => [(seed * 41 + x * 9 + y * 5) & 0xff]));
    const errors = [];
    let ticks = 0n;
    const ring = new ringMod.CaptureRing(freshDir(), Math.ceil(frames[0].length * 1.5), {
      clock: { now: () => { ticks += 10_000_000n; return { ticks, epochMs: 1_700_000_000_000 + Number(ticks) / 10_000 }; } },
      writer: { async write() {} },
      onError: (error) => errors.push(error.message),
    });
    mkdirSync(ring.dir, { recursive: true });
    ring.write(frames[0]);
    await tick();
    const realAlloc = Buffer.allocUnsafe;
    let refused = 0;
    Buffer.allocUnsafe = (size, ...rest) => {
      if (size === frames[1].length && refused === 0) {
        refused += 1;
        throw new RangeError('Array buffer allocation failed');
      }
      return realAlloc.call(Buffer, size, ...rest);
    };
    try {
      ring.write(frames[1]);
      await tick();
    } finally {
      Buffer.allocUnsafe = realAlloc;
    }
    assert.equal(refused, 1, 'the second frame wraps the end of the ring and is copied');
    await assert.rejects(ring.finish(), /Writing frames to .* failed after 1 frame\(s\): Array buffer allocation failed/);
    assert.deepEqual(errors, ['Array buffer allocation failed'], 'the failed copy is reported once');
  }

  // ---- LBA-SYS-REQ-005: the ring reports the share of its bytes still waiting for the drive ----
  {
    const frames = [4, 5].map((seed) => encodePng(6, 6, 0, (x, y) => [(seed * 37 + x * 7 + y * 3) & 0xff]));
    const [a, b] = frames.map((frame) => frame.length);
    const capacity = 4 * (a + b);
    const gates = [];
    const during = [];
    const changes = [];
    let now = 0;
    const ring = new ringMod.CaptureRing(freshDir(), capacity, {
      clock: { now: () => { now += 1; return { ticks: BigInt(now), epochMs: 1_700_000_000_000 + now * 1000 }; } },
      writer: { write: () => new Promise((resolve) => gates.push(resolve)) },
      onFrameWritten: () => during.push(ring.backlogFraction()),
      onBacklogChange: () => {
        changes.push(ring.backlogFraction());
        if (changes.length === 1) throw new Error('a listener bug');
      },
    });
    mkdirSync(ring.dir, { recursive: true });
    assert.equal(ring.backlogFraction(), 0, 'an empty ring has no backlog');
    ring.write(Buffer.concat(frames));
    assert.deepEqual(changes, [(a + b) / capacity], 'the backlog is reported as frames arrive, before any is written');
    for (let waited = 0; gates.length === 0 && waited < 100; waited += 1) await tick();
    assert.equal(ring.backlogFraction(), (a + b) / capacity, 'frames not yet on the drive are backlog');
    const finished = ring.finish();
    for (let released = 0; released < 2; released += 1) {
      for (let waited = 0; gates.length === 0 && waited < 100; waited += 1) await tick();
      gates.shift()();
    }
    const drained = await finished;
    assert.deepEqual(during, [b / capacity, 0], 'during onFrameWritten the frame just written is no longer backlog');
    assert.deepEqual(changes, [(a + b) / capacity, b / capacity, 0], 'and again as each frame leaves the ring for the drive');
    assert.equal(drained.framesWritten, 2, 'a listener that throws stops neither intake nor the drain');
    assert.equal(ring.backlogFraction(), 0, 'a drained ring has no backlog');
  }

  // ---- LBA-REQ-111: the ring separates frames into streams by PNG format and announces each stream once ----
  {
    const frameOf = (width, height, options) => Buffer.concat([SIGNATURE, ihdr(width, height, { colour: 0, ...options }), chunk('IDAT', Buffer.alloc(4)), chunk('IEND', Buffer.alloc(0))]);
    const base = frameOf(6, 4);
    const feed = [
      [base, 0],
      [frameOf(6, 4, { interlace: 1 }), 1],
      [base, 0],
      [frameOf(6, 4, { depth: 16 }), 2],
      [frameOf(6, 4, { colour: 2 }), 3],
      [frameOf(7, 4), 4],
      [frameOf(6, 5), 5],
      [base, 0],
    ];
    const handed = [];
    let now = 0;
    const ring = new ringMod.CaptureRing(freshDir(), 4096, {
      clock: { now: () => { now += 1; return { ticks: BigInt(now), epochMs: 1_700_000_000_000 + now * 1000 }; } },
      writer: { async write() {} },
      onFrameWritten: (p, bytes, header) => handed.push([p.frameIndex, p.stream, header.stream, header.firstFrameIndex]),
    });
    mkdirSync(ring.dir, { recursive: true });
    for (const [frame] of feed) {
      ring.write(frame);
      await tick();
    }
    const summary = await ring.finish();
    assert.deepEqual(handed.map(([index, stream]) => [index, stream]), feed.map(([, stream], i) => [i + 1, stream]),
      'a change in size, bit depth, colour type or interlace starts a new stream; a format seen before rejoins its stream');
    assert.ok(handed.every(([, stream, headerStream]) => stream === headerStream), 'each frame is handed over with its own stream header');
    const header = (stream, [width, height, bitDepth, colourType, interlace], firstFrameIndex) =>
      ({ record: 'stream', stream, width, height, bitDepth, colourType, interlace, firstFrameIndex, firstEpochMs: 1_700_000_000_000 + firstFrameIndex * 1000 });
    const formats = [[6, 4, 8, 0, 0], [6, 4, 8, 0, 1], [6, 4, 16, 0, 0], [6, 4, 8, 2, 0], [7, 4, 8, 0, 0], [6, 5, 8, 0, 0]];
    const firsts = [1, 2, 4, 5, 6, 7];
    const records = readFileSync(join(ring.dir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(records.map((r) => (r.record === 'stream' ? `h${r.stream}` : r.frameIndex)), ['h0', 1, 'h1', 2, 3, 'h2', 4, 'h3', 5, 'h4', 6, 'h5', 7, 8],
      'each stream header comes just before the first packet of its stream');
    assert.deepEqual(records.filter((r) => r.record === 'stream'), formats.map((format, stream) => header(stream, format, firsts[stream])));
    assert.deepEqual(summary.streams, formats.map((format, stream) => {
      const { record: _record, ...rest } = header(stream, format, firsts[stream]);
      return { ...rest, framesReceived: stream === 0 ? 3 : 1, framesWritten: stream === 0 ? 3 : 1 };
    }), 'ring.json counts the frames of each stream');
    assert.deepEqual(JSON.parse(readFileSync(join(ring.dir, 'ring.json'), 'utf8')).streams, summary.streams);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('capture-tdms: PASS');
