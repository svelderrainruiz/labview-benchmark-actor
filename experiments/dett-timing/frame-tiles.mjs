// frame-tiles.mjs: which 64-px screen tiles change between consecutive capture frames, #20.
//
//   node experiments/dett-timing/frame-tiles.mjs <runDir> [--out tiles.json]
//
// Reads <runDir>/capture.json (startMs, frames[] with tMs and image) and the frame-<n>.png files it names, in
// capture order (by n, as src/captureAssemble.ts frameFilesInSequence orders them). Each frame is converted to
// gray as Pillow's convert("L") does, (19595 R + 38470 G + 7471 B + 32768) >> 16, and compared with the frame
// before it: a pixel changed when its gray level moved by more than 24, and a full 64x64 tile changed when at least
// 4 of its pixels did (partial tiles at the right and bottom edges are ignored). Only the previous frame's gray
// plane is kept, so memory does not grow with the capture.
//
// The tiles document holds startMs, the frame rate setting and, per frame, tMs and the changed [row, col] tiles:
// no pixels, file names or paths. It also holds the rate the recorder delivered (#170): deliveredFps, (frames - 1) x
// 1000 / span over every frame capture.json lists, and frameIntervalMs, the { min, p50, p95, max } of the intervals
// between consecutive frame times. With --out it is written there and stdout gets only a summary without per-frame
// data or start time; without --out the document goes to stdout. A refusal prints { error: { code, message } }
// and exits 1; a usage error exits 2.
//
// The PNG reader is strict and bounded, unlike the lenient decoder in experiments/manual-procedure-record: every
// chunk CRC is checked, the inflated size may not pass what the header allows, only 8-bit RGB or RGBA without
// interlace is read, and every refusal is a PngError with a code.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { summarize } from './stats.mjs';

export const TILES_SCHEMA = 'labview-benchmark-actor/dett-timing-tiles@1';
export const TILE_PX = 64;
const TILE_SHIFT = 6;
export const PIXEL_THRESHOLD = 24;
export const MIN_CHANGED_PIXELS = 4;
export const MAX_PIXELS = 64 * 1024 * 1024;
export const GRAY_METHOD = 'pillow-L24';
const PNG_SIGNATURE = Object.freeze([137, 80, 78, 71, 13, 10, 26, 10]);
const FRAME_FILE = /^frame-(\d+)\.png$/;
const FRAME_CLOCKS = new Set(['recorder', 'arrival']);

export class PngError extends Error {
  constructor(code, offset, detail) {
    super(offset === null ? `${code}: ${detail}` : `${code} at byte ${offset}: ${detail}`);
    this.name = 'PngError';
    this.code = code;
    this.offset = offset;
  }
}

export class FrameTilesError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'FrameTilesError';
    this.code = code;
  }
}

let crcTable = null;

/** CRC-32 (ISO 3309, as PNG uses it) in JS, for Node versions without zlib.crc32. */
export function jsCrc32(bytes) {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const crc32 = typeof zlib.crc32 === 'function' ? (bytes) => zlib.crc32(bytes) >>> 0 : jsCrc32;

function u32(bytes, at) {
  return bytes[at] * 0x1000000 + ((bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]);
}

function parseIhdr(data, at, maxPixels) {
  if (data.length !== 13) throw new PngError('png-ihdr', at, 'IHDR is not 13 bytes');
  const width = u32(data, 0);
  const height = u32(data, 4);
  const [depth, colorType, compression, filter, interlace] = data.subarray(8, 13);
  if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) throw new PngError('png-ihdr', at, 'a zero or oversized dimension');
  if (compression !== 0 || filter !== 0 || interlace > 1) throw new PngError('png-ihdr', at, 'an unknown compression, filter or interlace method');
  if (depth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new PngError('png-unsupported', at, `bit depth ${depth} with colour type ${colorType}; only 8-bit RGB or RGBA is read`);
  }
  if (interlace !== 0) throw new PngError('png-unsupported', at, 'an interlaced image');
  if (width * height > maxPixels) throw new PngError('png-size', at, `${width}x${height} is over the ${maxPixels}-pixel limit`);
  const channels = colorType === 6 ? 4 : 3;
  return { width, height, colorType, channels, stride: width * channels };
}

/** Check a PNG's structure and CRCs: { width, height, colorType, channels, stride, idat: [chunk data...] }. */
export function parsePng(bytes, { maxPixels = MAX_PIXELS } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('parsePng: expected a Uint8Array or Buffer');
  for (let k = 0; k < PNG_SIGNATURE.length; k += 1) {
    if (bytes[k] !== PNG_SIGNATURE[k]) throw new PngError('png-signature', 0, 'the file does not start with the PNG signature');
  }
  let pos = PNG_SIGNATURE.length;
  let header = null;
  const idat = [];
  let idatClosed = false;
  for (;;) {
    if (bytes.length - pos < 12) throw new PngError('png-truncated', pos, 'the file ends before IEND');
    const length = u32(bytes, pos);
    if (length > 0x7fffffff) throw new PngError('png-chunk', pos, 'a chunk length over 2^31 - 1');
    if (length > bytes.length - pos - 12) throw new PngError('png-truncated', pos, 'the file ends inside a chunk');
    let type = '';
    for (let k = 4; k < 8; k += 1) {
      const b = bytes[pos + k];
      if (!((b >= 65 && b <= 90) || (b >= 97 && b <= 122))) throw new PngError('png-chunk', pos + 4, 'a chunk type that is not four ASCII letters');
      type += String.fromCharCode(b);
    }
    const end = pos + 8 + length;
    if (crc32(bytes.subarray(pos + 4, end)) !== u32(bytes, end)) throw new PngError('png-crc', pos, `the ${type} chunk fails its CRC`);
    if (header === null && type !== 'IHDR') throw new PngError('png-chunk', pos, 'the first chunk is not IHDR');
    if (type === 'IHDR') {
      if (pos !== PNG_SIGNATURE.length) throw new PngError('png-chunk', pos, 'a second IHDR');
      header = parseIhdr(bytes.subarray(pos + 8, end), pos, maxPixels);
    } else if (type === 'IDAT') {
      if (idatClosed) throw new PngError('png-chunk', pos, 'IDAT chunks that are not consecutive');
      idat.push(bytes.subarray(pos + 8, end));
    } else if (type === 'IEND') {
      break;
    } else if ((bytes[pos + 4] & 0x20) === 0 && type !== 'PLTE') {
      throw new PngError('png-unsupported', pos, `the critical ${type} chunk`);
    }
    if (type !== 'IDAT' && idat.length > 0) idatClosed = true;
    pos = end + 4;
  }
  if (idat.length === 0) throw new PngError('png-data', pos, 'no IDAT chunk');
  return { ...header, idat };
}

/** Inflate a parsed PNG's image data, refusing more or fewer bytes than its header implies. */
export function inflatePng(png) {
  const expected = (png.stride + 1) * png.height;
  let raw;
  try {
    raw = zlib.inflateSync(png.idat.length === 1 ? png.idat[0] : Buffer.concat(png.idat), { maxOutputLength: expected });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new PngError('png-data', null, 'more image data than the header allows');
    throw new PngError('png-inflate', null, `the image data does not inflate (${error?.code ?? 'error'})`);
  }
  if (raw.length !== expected) throw new PngError('png-data', null, `${raw.length} bytes of image data where the header implies ${expected}`);
  for (let y = 0; y < png.height; y += 1) {
    const filter = raw[y * (png.stride + 1)];
    if (filter > 4) throw new PngError('png-filter', null, `row ${y} has filter type ${filter}`);
  }
  return raw;
}

// Undo the PNG filter of the first `length` bytes of the row at rowStart (its filter byte is at rowStart - 1), in
// place. Every filter looks only left and up, so a prefix of each row of a prefix of the rows can be decoded alone.
function unfilterRow(raw, rowStart, upStart, length, bpp) {
  const filter = raw[rowStart - 1];
  if (filter === 0) return;
  if (filter === 1) {
    for (let i = bpp; i < length; i += 1) raw[rowStart + i] += raw[rowStart + i - bpp];
  } else if (filter === 2) {
    if (upStart < 0) return;
    for (let i = 0; i < length; i += 1) raw[rowStart + i] += raw[upStart + i];
  } else if (filter === 3) {
    for (let i = 0; i < length; i += 1) {
      const left = i >= bpp ? raw[rowStart + i - bpp] : 0;
      const up = upStart >= 0 ? raw[upStart + i] : 0;
      raw[rowStart + i] += (left + up) >>> 1;
    }
  } else {
    for (let i = 0; i < length; i += 1) {
      const a = i >= bpp ? raw[rowStart + i - bpp] : 0;
      const b = upStart >= 0 ? raw[upStart + i] : 0;
      const c = i >= bpp && upStart >= 0 ? raw[upStart + i - bpp] : 0;
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      raw[rowStart + i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
  }
}

/** Pillow's 8-bit luma: ITU-R 601-2 weights in 16-bit fixed point, rounded. */
export function grayL24(r, g, b) {
  return (19595 * r + 38470 * g + 7471 * b + 0x8000) >>> 16;
}

/** Decode a PNG fully to { width, height, channels, pixels } (unfiltered RGB or RGBA rows); for tests. */
export function decodePngPixels(bytes, options) {
  const png = parsePng(bytes, options);
  const raw = inflatePng(png);
  const rowBytes = png.stride;
  const pixels = new Uint8Array(rowBytes * png.height);
  for (let y = 0; y < png.height; y += 1) {
    const rowStart = y * (rowBytes + 1) + 1;
    unfilterRow(raw, rowStart, y > 0 ? rowStart - (rowBytes + 1) : -1, rowBytes, png.channels);
    pixels.set(raw.subarray(rowStart, rowStart + rowBytes), y * rowBytes);
  }
  return { width: png.width, height: png.height, channels: png.channels, pixels };
}

/**
 * Feeds frames one at a time and reports the tiles that changed since the frame before. Holds one gray plane of
 * the full tiles only. The first frame, the first after reset() and the first after a size change are baselines
 * with no tiles; a switch between RGB and RGBA is not a size change.
 */
export class TileDiffer {
  constructor({ maxPixels = MAX_PIXELS } = {}) {
    this.maxPixels = maxPixels;
    this.prev = null;
    this.width = 0;
    this.height = 0;
    this.tileRows = 0;
    this.tileCols = 0;
    this.sizeChanges = 0;
  }

  reset() {
    this.prev = null;
  }

  /** The PNG bytes of the next frame -> { baseline, tiles: [[row, col], ...] in row-major order }. */
  push(bytes) {
    try {
      const png = parsePng(bytes, { maxPixels: this.maxPixels });
      return this.diff(png, inflatePng(png));
    } catch (error) {
      this.prev = null;
      throw error;
    }
  }

  diff(png, raw) {
    const { width, height, channels, stride } = png;
    const tileCols = width >>> TILE_SHIFT;
    const tileRows = height >>> TILE_SHIFT;
    const regionW = tileCols << TILE_SHIFT;
    const regionH = tileRows << TILE_SHIFT;
    let baseline = false;
    if (this.prev === null || width !== this.width || height !== this.height) {
      if (this.prev !== null) this.sizeChanges += 1;
      baseline = true;
      this.width = width;
      this.height = height;
      this.tileRows = tileRows;
      this.tileCols = tileCols;
      this.prev = new Uint8Array(regionW * regionH);
    }
    const prev = this.prev;
    const counts = baseline ? null : new Uint32Array(tileRows * tileCols);
    const rowBytes = regionW * channels;
    for (let y = 0; y < regionH; y += 1) {
      const rowStart = y * (stride + 1) + 1;
      unfilterRow(raw, rowStart, y > 0 ? rowStart - (stride + 1) : -1, rowBytes, channels);
      const tileBase = (y >>> TILE_SHIFT) * tileCols;
      let p = y * regionW;
      for (let x = 0, i = rowStart; x < regionW; x += 1, i += channels, p += 1) {
        const g = (19595 * raw[i] + 38470 * raw[i + 1] + 7471 * raw[i + 2] + 0x8000) >>> 16;
        if (counts !== null) {
          const d = g - prev[p];
          if (d > PIXEL_THRESHOLD || d < -PIXEL_THRESHOLD) counts[tileBase + (x >>> TILE_SHIFT)] += 1;
        }
        prev[p] = g;
      }
    }
    const tiles = [];
    if (counts !== null) {
      for (let t = 0; t < counts.length; t += 1) if (counts[t] >= MIN_CHANGED_PIXELS) tiles.push([Math.floor(t / tileCols), t % tileCols]);
    }
    return { baseline, tiles };
  }
}

function readOptionalJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// The frame-rate setting, newest key first: 2.0.0 records captureMaxFps, 1.6.7 fps.
function frameRateSetting(capture, meta) {
  const options = [
    ['captureMaxFps', capture.captureMaxFps],
    ['meta.captureMaxFps', capture.meta?.captureMaxFps],
    ['capture-meta.captureMaxFps', meta?.captureMaxFps],
    ['fps', capture.fps],
    ['capture-meta.framesPerSecond', meta?.framesPerSecond],
  ];
  for (const [source, value] of options) if (positive(value) !== null) return { fps: value, fpsSource: source };
  return { fps: null, fpsSource: null };
}

const round3 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

// The rate the recorder delivered, from every listed frame time (#170).
function deliveredRate(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const intervals = sorted.slice(1).map((t, i) => t - sorted[i]);
  const spanMs = sorted.length > 1 ? sorted[sorted.length - 1] - sorted[0] : 0;
  const s = summarize(intervals);
  return {
    deliveredFps: spanMs > 0 ? round3(((sorted.length - 1) * 1000) / spanMs) : null,
    frameIntervalMs: { min: round3(s.min), p50: round3(s.p50), p95: round3(s.p95), max: round3(s.max) },
  };
}

/** Run the tile pass over a capture folder and return the tiles document. Throws FrameTilesError. */
export function frameTiles(runDir, { maxPixels = MAX_PIXELS } = {}) {
  let capture;
  try {
    capture = JSON.parse(readFileSync(join(runDir, 'capture.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error instanceof SyntaxError) throw new FrameTilesError('bad-capture', 'the capture index is not JSON');
    throw new FrameTilesError('read-failed', `the capture index could not be read (${error?.code ?? 'error'})`);
  }
  if (capture === null || typeof capture !== 'object' || Array.isArray(capture)) throw new FrameTilesError('bad-capture', 'the capture index is not an object');
  if (typeof capture.startMs !== 'number' || !Number.isFinite(capture.startMs)) throw new FrameTilesError('bad-capture', 'the capture index has no finite startMs');
  if (!Array.isArray(capture.frames)) throw new FrameTilesError('bad-capture', 'the capture index has no frames list');
  const meta = readOptionalJson(join(runDir, 'capture-meta.json'));
  const listed = [];
  const names = new Set();
  let framesWithoutImage = 0;
  capture.frames.forEach((frame, k) => {
    if (frame === null || typeof frame !== 'object' || typeof frame.tMs !== 'number' || !Number.isFinite(frame.tMs)) {
      throw new FrameTilesError('bad-capture', `frame ${k} has no finite tMs`);
    }
    if (frame.image === undefined || frame.image === null) {
      framesWithoutImage += 1;
      return;
    }
    const match = typeof frame.image === 'string' ? FRAME_FILE.exec(frame.image) : null;
    if (match === null) throw new FrameTilesError('bad-image-name', `frame ${k} names an image that is not frame-<n>.png`);
    if (names.has(frame.image)) throw new FrameTilesError('bad-capture', `frame ${k} names the same image as an earlier frame`);
    names.add(frame.image);
    listed.push({ name: frame.image, digits: match[1].replace(/^0+(?=\d)/, ''), tMs: frame.tMs });
  });
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  listed.sort((a, b) => a.digits.length - b.digits.length || order(a.digits, b.digits) || order(a.name, b.name));

  const differ = new TileDiffer({ maxPixels });
  const frames = [];
  let framesMissing = 0;
  let framesOutOfOrder = 0;
  let lastT = -Infinity;
  let tileRows = 0;
  let tileCols = 0;
  let width = null;
  let height = null;
  for (let k = 0; k < listed.length; k += 1) {
    const frame = listed[k];
    let bytes;
    try {
      bytes = readFileSync(join(runDir, frame.name));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new FrameTilesError('read-failed', `frame ${k} could not be read (${error?.code ?? 'error'})`);
      // A missing frame is a gap: the next frame starts a new baseline instead of spanning it.
      framesMissing += 1;
      differ.reset();
      continue;
    }
    let result;
    try {
      result = differ.push(bytes);
    } catch (error) {
      if (error instanceof PngError) throw new FrameTilesError('bad-frame', `frame ${k} (tMs ${frame.tMs}) is not a usable PNG: ${error.message}`);
      throw error;
    }
    if (width === null) {
      width = differ.width;
      height = differ.height;
    }
    tileRows = Math.max(tileRows, differ.tileRows);
    tileCols = Math.max(tileCols, differ.tileCols);
    if (frame.tMs < lastT) framesOutOfOrder += 1;
    lastT = frame.tMs;
    frames.push(result.baseline ? { tMs: frame.tMs, tiles: result.tiles, baseline: true } : { tMs: frame.tMs, tiles: result.tiles });
  }
  const frameClock = [capture.meta?.frameClock, meta?.frameClock].find((v) => FRAME_CLOCKS.has(v)) ?? null;
  return {
    schema: TILES_SCHEMA,
    startMs: capture.startMs,
    ...frameRateSetting(capture, meta),
    ...deliveredRate(capture.frames.map((frame) => frame.tMs)),
    frameClock,
    tilePx: TILE_PX,
    pixelThreshold: PIXEL_THRESHOLD,
    minChangedPixels: MIN_CHANGED_PIXELS,
    gray: GRAY_METHOD,
    width,
    height,
    tileRows,
    tileCols,
    framesListed: listed.length,
    framesDecoded: frames.length,
    framesMissing,
    framesWithoutImage,
    framesOutOfOrder,
    sizeChanges: differ.sizeChanges,
    frames,
  };
}

/** The tiles document without its per-frame list or start time, with change counts instead. */
export function summarizeTiles(doc) {
  const { frames, startMs, ...rest } = doc;
  const tiles = new Set();
  let framesWithChanges = 0;
  let tileChanges = 0;
  for (const frame of frames) {
    if (frame.tiles.length > 0) framesWithChanges += 1;
    tileChanges += frame.tiles.length;
    for (const [r, c] of frame.tiles) tiles.add(`${r},${c}`);
  }
  return { ...rest, framesWithChanges, tileChanges, tilesThatChanged: tiles.size };
}

function fail(code, message) {
  process.stdout.write(`${JSON.stringify({ error: { code, message } })}\n`);
  return 1;
}

function main(argv) {
  const args = [...argv];
  let out = null;
  let usage = false;
  const dirs = [];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--out' && args.length > 0 && out === null) out = args.shift();
    else if (arg.startsWith('--')) usage = true;
    else dirs.push(arg);
  }
  if (usage || dirs.length !== 1) {
    process.stderr.write('usage: node frame-tiles.mjs <runDir> [--out tiles.json]\n');
    return 2;
  }
  let doc;
  try {
    doc = frameTiles(dirs[0]);
  } catch (error) {
    if (error instanceof FrameTilesError) return fail(error.code, error.message);
    return fail('internal', error?.name ?? 'Error');
  }
  if (out === null) {
    process.stdout.write(`${JSON.stringify(doc)}\n`);
    return 0;
  }
  try {
    writeFileSync(out, `${JSON.stringify(doc)}\n`);
  } catch (error) {
    return fail('write-failed', `the tiles document could not be written (${error?.code ?? 'error'})`);
  }
  process.stdout.write(`${JSON.stringify(summarizeTiles(doc), null, 1)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
