/**
 * LBA-REQ-110 (#3 slice 3): capture frames as image-only TDMS splits in the wei05 layout
 * (svelderrainruiz/wei05 docs/formats/tdms-layout.md), for human review in Measurement Data Viewer. wei05 is private, so
 * test/fixtures/tdms/wei05-golden keeps what wei05 `build` wrote for synthetic frames, and its README.md describes the bytes.
 *
 * Every frame is its own segment: group `Images`, one channel `Frame_<captureMs>` of tdsTypeU32 values, one per
 * pixel, each 0x00RRGGBB stored little-endian ([B, G, R, 0] on disk, alpha dropped). A split rolls over before a
 * segment would cross the cap (4 GiB - 1 byte, the FAT32 limit), so an image never spans two files, and every split
 * has a `.tdms_index` companion holding the same lead-in tagged `TDSh` and the metadata. `index.json` is the wei05
 * SeriesManifest that `wei05 pull` reads. A frame enters it only after both files are fsynced and the segment's pixels
 * read back from the drive with the SHA-256 that was written (#3).
 *
 * LBA-REQ-111: a capture writes one series per stream (PNG format), in `tdms/stream-<n>-<width>x<height>`. Every split
 * of a stream's series starts with a metadata-only stream header segment that sets Stream, Width, Height,
 * PixelFormat and SourceFormat on group `Images`, so a viewer knows the resolution before the first image. The image
 * segments after it are byte for byte the ones wei05 `build` writes.
 *
 * Until index.json is written, `index.journal.jsonl` holds each frame entry once it has read back, and each closed
 * split, so a writer that dies before it finishes (its worker crashed) can be recovered by recoverTdmsSeries.
 */
import { createHash, type Hash, randomBytes } from 'node:crypto';
import { type BigIntStats, closeSync, constants as fsConstants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, promises as fsp, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { inflateSync } from 'node:zlib';
import { nodeCaptureStorageProbe } from './captureStorage';

export const TDMS_SPLIT_CAP_BYTES = 4294967295;
export const TDMS_GROUP = 'Images';
export const TDMS_MANIFEST_FILE = 'index.json';
export const TDMS_JOURNAL_FILE = 'index.journal.jsonl';
/**
 * LBA-REQ-110: names the capture whose writer made the series ({"Capture":"<id>"}). A writer given an owner writes it,
 * synced, once it has created the series' journal exclusively and before it journals its first frame, and it is never
 * removed: a series that was already in the folder, which the writer refused, never names this capture.
 */
export const TDMS_OWNER_FILE = 'index.owner.json';
export const TDMS_LEAD_IN_BYTES = 28;
export const TDMS_PIXEL_FORMAT = 'XRGB U32 LE (0x00RRGGBB)';
/** The writer writes and reads back at most this many bytes at a time, so it can give the drive to PNG frames in between. */
export const TDMS_IO_CHUNK_BYTES = 4 * 1024 * 1024;
/** index.json and the journal are read this many bytes at a time, with the deadline checked before each read. */
export const TDMS_TEXT_CHUNK_BYTES = 64 * 1024;
/**
 * Recovery replays this many journal records at a time, then lets timers run and checks the deadline, so a long
 * journal neither blocks the extension host nor outlives the deadline.
 */
export const TDMS_REPLAY_BATCH = 1024;
/**
 * The longest journal record recovery takes, well above the longest the writer emits (a frame whose split path is as
 * long as any platform allows): replay stops at a longer one, or at a tail that grows past it without a newline, as at
 * a line that is not a record, so a damaged journal cannot hold the extension host's RAM while Stop recovers it.
 */
export const TDMS_JOURNAL_MAX_RECORD_BYTES = 1024 * 1024;
const TDMS_TOC = (1 << 1) | (1 << 2) | (1 << 3);
const TDMS_TOC_METADATA_ONLY = (1 << 1) | (1 << 2);
const TDMS_VERSION = 4712;
const NO_RAW_DATA = 0xffffffff;
const RAW_INDEX_LENGTH = 20;
const TDS_TYPE_U32 = 0x07;
const TDS_TYPE_STRING = 0x20;
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export interface XrgbImage {
  width: number;
  height: number;
  /** One little-endian 0x00RRGGBB word per pixel, row by row: [B, G, R, 0]. */
  xrgb: Buffer;
}

/**
 * Decodes an 8-bit, non-interlaced PNG without a palette (ffmpeg's png encoder writes RGBA for gdigrab and RGB for
 * x11grab) straight to XRGB words. Gray becomes R = G = B; alpha is dropped.
 */
export function decodePngToXrgb(png: Uint8Array): XrgbImage {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) throw new Error('frame is not a PNG (bad signature)');
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  let ended = false;
  for (let offset = 8; !ended && offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    if (start + length + 4 > bytes.length) throw new Error(`PNG chunk ${type} runs past the end of the frame`);
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) throw new Error('PNG does not start with IHDR');
      width = bytes.readUInt32BE(start);
      height = bytes.readUInt32BE(start + 4);
      const depth = bytes[start + 8];
      const colour = bytes[start + 9];
      const methods = bytes[start + 10] | bytes[start + 11];
      const interlace = bytes[start + 12];
      if (depth !== 8 || !(colour in PNG_CHANNELS) || methods !== 0 || interlace !== 0 || width === 0 || height === 0) {
        throw new Error(`PNG is ${width}x${height}, ${depth}-bit colour type ${colour}, interlace ${interlace}; TDMS frames need 8-bit gray, RGB or RGBA with standard compression and filters, without interlace`);
      }
      channels = PNG_CHANNELS[colour];
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(start, start + length));
    } else if (type === 'IEND') {
      ended = true;
    }
    offset = start + length + 4;
  }
  if (!ended) throw new Error('PNG has no IEND chunk');
  const stride = width * channels;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    // One output chunk larger than the rows: zlib then returns that chunk instead of copying many into a new buffer,
    // so the rows are held once (tdmsFrameRamBytes).
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected, chunkSize: Math.max(64, expected + 1) });
  } catch (error) {
    throw new Error(`PNG image data does not inflate to ${expected} bytes for ${width}x${height}: ${(error as Error).message}`);
  }
  if (raw.length !== expected) throw new Error(`PNG image data is ${raw.length} bytes, expected ${expected} for ${width}x${height}`);
  unfilter(raw, stride, channels, height);
  return { width, height, xrgb: packXrgb(raw, width, height, channels) };
}

/**
 * The most RAM one frame takes from the moment its PNG is copied for TDMS until its segment is read back
 * (LBA-SYS-REQ-004): the PNG copy, its image data joined for zlib, the inflated rows, the XRGB words when they cannot
 * be packed into the rows (gray and RGB), and one read-back chunk.
 */
export function tdmsFrameRamBytes(width: number, height: number, colourType: number, pngBytes: number): number {
  const channels = PNG_CHANNELS[colourType] ?? 4;
  const pixels = width * height;
  const rows = height * (width * channels + 1) + 1;
  return 2 * pngBytes + rows + (channels === 4 ? 0 : pixels * 4) + Math.min(pixels * 4, TDMS_IO_CHUNK_BYTES);
}

/** Reverses the PNG row filters in place (filter byte at the start of each row). */
function unfilter(raw: Buffer, stride: number, bpp: number, height: number): void {
  const rowBytes = stride + 1;
  for (let y = 0; y < height; y += 1) {
    const cur = y * rowBytes + 1;
    const prev = cur - rowBytes;
    const filter = raw[cur - 1];
    if (filter === 0) continue;
    if (filter === 1 || (filter === 4 && y === 0)) {
      // Sub; Paeth on the first row reduces to Sub because the row above is zero.
      for (let i = bpp; i < stride; i += 1) raw[cur + i] += raw[cur + i - bpp];
    } else if (filter === 2) {
      if (y > 0) for (let i = 0; i < stride; i += 1) raw[cur + i] += raw[prev + i];
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? raw[cur + i - bpp] : 0;
        const up = y > 0 ? raw[prev + i] : 0;
        raw[cur + i] += (left + up) >> 1;
      }
    } else if (filter === 4) {
      for (let i = 0; i < bpp; i += 1) raw[cur + i] += raw[prev + i];
      for (let i = bpp; i < stride; i += 1) {
        const a = raw[cur + i - bpp];
        const b = raw[prev + i];
        const c = raw[prev + i - bpp];
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        raw[cur + i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    } else {
      throw new Error(`PNG row ${y} has unknown filter type ${filter}`);
    }
  }
}

/** Packs unfiltered rows to XRGB words. RGBA packs in place: each word lands before or on its source pixel. */
function packXrgb(raw: Buffer, width: number, height: number, channels: number): Buffer {
  const out = channels === 4 ? raw : Buffer.allocUnsafe(width * height * 4);
  const rowBytes = width * channels + 1;
  const gray = channels < 3;
  let d = 0;
  for (let y = 0; y < height; y += 1) {
    let s = y * rowBytes + 1;
    for (let x = 0; x < width; x += 1) {
      const r = raw[s];
      const g = gray ? r : raw[s + 1];
      const b = gray ? r : raw[s + 2];
      out[d] = b;
      out[d + 1] = g;
      out[d + 2] = r;
      out[d + 3] = 0;
      d += 4;
      s += channels;
    }
  }
  return out.subarray(0, d);
}

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function lengthPrefixed(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  return Buffer.concat([u32(body.length), body]);
}

/** The metadata of one image segment: root `/`, group `/'Images'`, channel `/'Images'/'<channel>'` (U32 x valueCount). */
export function tdmsImageMetadata(channel: string, valueCount: number): Buffer {
  const count = Buffer.alloc(8);
  count.writeBigUInt64LE(BigInt(valueCount));
  return Buffer.concat([
    u32(3),
    lengthPrefixed('/'), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'`), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'/'${channel}'`), u32(RAW_INDEX_LENGTH), u32(TDS_TYPE_U32), u32(1), count,
    u32(1), lengthPrefixed('NI_ChannelName'), u32(TDS_TYPE_STRING), lengthPrefixed(channel),
  ]);
}

/** 28-byte lead-in: tag, ToC (metadata | raw data | new object list; no raw data for a header), version 4712, next-segment and raw-data offsets. */
export function tdmsLeadIn(tag: 'TDSm' | 'TDSh', metadataLength: number, rawLength: number): Buffer {
  const b = Buffer.alloc(TDMS_LEAD_IN_BYTES);
  b.write(tag, 0, 'latin1');
  b.writeUInt32LE(rawLength > 0 ? TDMS_TOC : TDMS_TOC_METADATA_ONLY, 4);
  b.writeUInt32LE(TDMS_VERSION, 8);
  b.writeBigUInt64LE(BigInt(metadataLength + rawLength), 12);
  b.writeBigUInt64LE(BigInt(metadataLength), 20);
  return b;
}

/** LBA-REQ-111: what a stream's header tells a viewer about every image in its series. */
export interface TdmsStreamInfo {
  stream: number;
  width: number;
  height: number;
  bitDepth: number;
  colourType: number;
}

const PNG_COLOUR_NAMES: Record<number, string> = { 0: 'gray', 2: 'RGB', 4: 'gray+alpha', 6: 'RGBA' };

/** The folder of a stream's series, under the capture's `tdms` folder. */
export function tdmsStreamDirName(info: TdmsStreamInfo): string {
  return `stream-${info.stream}-${info.width}x${info.height}`;
}

/** The metadata of a stream header segment: root `/`, then group `/'Images'` with the stream's properties. */
export function tdmsStreamHeaderMetadata(info: TdmsStreamInfo): Buffer {
  const u32Property = (name: string, value: number): Buffer => Buffer.concat([lengthPrefixed(name), u32(TDS_TYPE_U32), u32(value)]);
  const stringProperty = (name: string, value: string): Buffer => Buffer.concat([lengthPrefixed(name), u32(TDS_TYPE_STRING), lengthPrefixed(value)]);
  const source = `PNG ${info.bitDepth}-bit ${PNG_COLOUR_NAMES[info.colourType]}`;
  return Buffer.concat([
    u32(2),
    lengthPrefixed('/'), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'`), u32(NO_RAW_DATA), u32(5),
    u32Property('Stream', info.stream),
    u32Property('Width', info.width),
    u32Property('Height', info.height),
    stringProperty('PixelFormat', TDMS_PIXEL_FORMAT),
    stringProperty('SourceFormat', source),
  ]);
}

/** wei05 ManifestFrameEntry (PascalCase, because wei05 reads index.json with case-sensitive System.Text.Json). */
export interface TdmsFrameEntry {
  CaptureMs: number;
  SplitPath: string;
  AbsoluteByteOffset: number;
  ByteLength: number;
  TdmsValueOffset: number;
  Width: number;
  Height: number;
  PngSha256Hex: string;
  PixelSha256Hex: string;
}

export interface TdmsSplitEntry {
  SplitPath: string;
  StartMs: number;
  EndMs: number;
  ByteSize: number;
  Sha256Hex: string;
}

export interface TdmsSeriesManifest {
  NorthStarPath: string;
  Frames: TdmsFrameEntry[];
  Splits: TdmsSplitEntry[];
  Hits: never[];
}

/**
 * One line of index.journal.jsonl. A frame's line holds the lengths of its split and index once the frame is in them;
 * a split's line is written when it closes. The journal is not fsynced: it covers a writer that dies, not a power loss.
 */
export type TdmsJournalRecord = { Frame: TdmsFrameEntry; SplitLength: number; IndexLength: number } | { Split: TdmsSplitEntry };

function journalLine(record: TdmsJournalRecord): Buffer {
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const fieldsOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** A frame entry with every field the writer gives it, as index.json and the journal hold it. */
const isFrameEntry = (value: unknown): value is TdmsFrameEntry => {
  const frame = fieldsOf(value);
  return frame !== undefined && isText(frame.SplitPath) && isText(frame.PngSha256Hex) && isText(frame.PixelSha256Hex)
    && isFiniteNumber(frame.CaptureMs) && isCount(frame.Width) && isCount(frame.Height) && isCount(frame.TdmsValueOffset)
    && isCount(frame.AbsoluteByteOffset) && isCount(frame.ByteLength);
};

/** A split entry with every field the writer gives it, as index.json and the journal hold it. */
const isSplitEntry = (value: unknown): value is TdmsSplitEntry => {
  const split = fieldsOf(value);
  return split !== undefined && isText(split.SplitPath) && isFiniteNumber(split.StartMs) && isFiniteNumber(split.EndMs)
    && isCount(split.ByteSize) && isText(split.Sha256Hex);
};

/**
 * A parsed journal line as the record the writer wrote, or undefined when it is not one: replay stops there, as at a
 * line that is not whole, so a damaged line never puts a frame or split into index.json with a missing field. A record
 * holds exactly one kind, Frame or Split, and only the fields of its kind are returned. A frame's split ends where its
 * pixels end, as the writer journals it: a SplitLength past them would keep bytes no frame was committed with.
 */
function journalRecordOf(value: unknown): TdmsJournalRecord | undefined {
  const record = fieldsOf(value);
  if (!record || ('Frame' in record) === ('Split' in record)) return undefined;
  if ('Frame' in record) {
    const { Frame, SplitLength, IndexLength } = record;
    return isFrameEntry(Frame) && isCount(SplitLength) && isCount(IndexLength) && SplitLength === Frame.AbsoluteByteOffset + Frame.ByteLength
      ? { Frame, SplitLength, IndexLength }
      : undefined;
  }
  const { Split } = record;
  return isSplitEntry(Split) ? { Split } : undefined;
}

/**
 * LBA-REQ-110: a close failure as Stop names it, with its series folder: when it is the reason TDMS stopped, the
 * summary line names the stream, and only that series' failure is left out of the lines after it.
 */
export const tdmsCloseFailureReason = (failure: { dir: string; error: string }): string => `${failure.error} in ${failure.dir}`;

/** One stream's series, as its index.json holds it (LBA-REQ-111). The capture bounds are null for a series without frames. */
export interface TdmsStreamResult {
  stream: number;
  width: number;
  height: number;
  dir: string;
  frames: number;
  splits: number;
  bytes: number;
  firstCaptureMs: number | null;
  lastCaptureMs: number | null;
  /** The first split index.json lists, the one to open in Measurement Data Viewer; null for a series without splits. */
  firstSplitPath: string | null;
}

export function tdmsStreamResult(info: Pick<TdmsStreamInfo, 'stream' | 'width' | 'height'>, dir: string, manifest: TdmsSeriesManifest): TdmsStreamResult {
  const frames = manifest.Frames;
  return {
    stream: info.stream,
    width: info.width,
    height: info.height,
    dir,
    frames: frames.length,
    splits: manifest.Splits.length,
    bytes: frames.reduce((sum, frame) => sum + frame.ByteLength, 0),
    firstCaptureMs: frames.length > 0 ? frames[0].CaptureMs : null,
    lastCaptureMs: frames.length > 0 ? frames[frames.length - 1].CaptureMs : null,
    firstSplitPath: manifest.Splits[0]?.SplitPath ?? null,
  };
}

export class TdmsSpaceError extends Error {
  readonly code = 'TDMS_LOW_SPACE';
}

/** A segment whose pixels did not read back from the drive as they were written (#3: a frame counts once read back). */
export class TdmsVerifyError extends Error {
  readonly code = 'TDMS_VERIFY';
}

/** Recovery was given a capture owner, but its snapshot no longer proves this series belongs to that capture. */
export class TdmsNotOwnedError extends Error {
  readonly code = 'TDMS_NOT_OWNED';
}

const notOwnFolder = (dir: string): TdmsVerifyError =>
  new TdmsVerifyError(`${dir} is not a folder of its own (a symbolic link, a junction or a file), so TDMS neither writes nor recovers a series there`);

/** A folder of its own as lstat saw it when it was made: a folder put at its name since has another identity. */
export interface OwnFolder {
  readonly dir: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * LBA-REQ-110: creates `dir` (and any missing parent) and checks with lstat that it is a folder of its own. mkdir
 * accepts a symbolic link or junction to a folder already at the name, through which a series would be written, and
 * recovered, outside the run; such a link, or a file, is a TdmsVerifyError. Returns the folder's identity, for
 * checkSameFolderSync.
 */
export function makeOwnFolderSync(dir: string): OwnFolder {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    // A file at the name fails mkdir with EEXIST; the check below names it as it names a link.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stats = lstatSync(dir, { bigint: true });
  if (!stats.isDirectory()) throw notOwnFolder(dir);
  return { dir, dev: stats.dev, ino: stats.ino };
}

/**
 * LBA-REQ-110: checks with lstat that `folder` is still the folder makeOwnFolderSync made. A folder moved away and
 * replaced, or a link or junction put at its name or at a parent's, has another identity: a TdmsVerifyError, so no
 * file is created, published or removed through it. A missing one throws ENOENT.
 */
export function checkSameFolderSync(folder: OwnFolder): void {
  const stats = lstatSync(folder.dir, { bigint: true });
  if (!stats.isDirectory() || stats.dev !== folder.dev || stats.ino !== folder.ino) {
    throw new TdmsVerifyError(`${folder.dir} is no longer the folder TDMS made (it was moved, or another folder, a link or a junction is at its name or a parent's), so TDMS creates, publishes and removes nothing more there`);
  }
}

/**
 * Checks with lstat that `dir` is a folder of its own, not a symbolic link or junction (even to a folder) or a file,
 * which is a TdmsVerifyError; a missing one throws ENOENT. `stop` is called before the check, and throws to end it.
 */
export async function checkOwnFolder(dir: string, stop: () => void = () => undefined): Promise<void> {
  stop();
  if (!(await fsp.lstat(dir)).isDirectory()) throw notOwnFolder(dir);
}

/** `dir` as lstat sees it after `stop`: a TdmsVerifyError when it is a symbolic link, a junction or a file, as checkOwnFolder. */
async function ownFolderOf(dir: string, stop: () => void): Promise<OwnFolder> {
  stop();
  const stats = await fsp.lstat(dir, { bigint: true });
  if (!stats.isDirectory()) throw notOwnFolder(dir);
  return { dir, dev: stats.dev, ino: stats.ino };
}

/**
 * The file calls the writer makes; tests replace them to simulate short writes and failing drives. `open` creates a new
 * file and fails if anything (a file or a link) is already at its name, so the writer never writes through a file it did
 * not create.
 */
export interface TdmsFileIo {
  open(file: string): number;
  write(fd: number, data: Uint8Array, offset: number, length: number, position: number): number;
  read(fd: number, data: Uint8Array, offset: number, length: number, position: number): number;
  sync(fd: number): void;
  truncate(fd: number, length: number): void;
  close(fd: number): void;
  /**
   * The device and inode of the open file, kept from its creation so a removal finds the file still the one created.
   * An io without it (one keeping its files in RAM) has its files removed by name.
   */
  identity?(fd: number): FileIdentity;
}

/** A file's device and inode, as lstat with bigint gives them. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export const nodeTdmsFileIo: TdmsFileIo = {
  // 'wx+': created here or not at all (EEXIST), never truncating a file or following a link already at the name.
  open: (file) => openSync(file, 'wx+'),
  write: (fd, data, offset, length, position) => writeSync(fd, data, offset, length, position),
  read: (fd, data, offset, length, position) => readSync(fd, data, offset, length, position),
  sync: (fd) => fsyncSync(fd),
  truncate: (fd, length) => ftruncateSync(fd, length),
  close: (fd) => closeSync(fd),
  identity: (fd) => {
    const stats = fstatSync(fd, { bigint: true });
    return { dev: stats.dev, ino: stats.ino };
  },
};

export interface TdmsSeriesOptions {
  capBytes?: number;
  /** Refuse a segment that would leave less than this many bytes free on the drive (0: no check). */
  minFreeBytes?: number;
  freeBytes?: (dir: string) => number;
  io?: TdmsFileIo;
  /** LBA-REQ-111: start every split with this stream's header segment, and take only images of its size. */
  stream?: TdmsStreamInfo;
  /**
   * LBA-SYS-REQ-005: called before each write chunk, each fsync and each read-back chunk, so the worker can wait while
   * PNG frames wait. It returns true when it waited: the free space is then checked again against what the frame has
   * left to write.
   */
  pace?: () => boolean | void;
  /** Bytes per write and read-back chunk (TDMS_IO_CHUNK_BYTES); tests make it small. */
  ioChunkBytes?: number;
  /**
   * LBA-REQ-110: the folder `dir` is made in (the worker's tdms folder). It is checked before and after `dir` is made,
   * and with the series folder before each file is created, published or removed, so nothing goes through a tdms folder
   * replaced since it was made, a link or junction back to it included.
   */
  parent?: OwnFolder;
  /**
   * LBA-REQ-110: the capture this series is written for. The writer names it in TDMS_OWNER_FILE before its first frame
   * is journaled, so Stop recovers or reads, after a worker died, only the series this capture's writer made.
   */
  owner?: string;
}

interface OpenSplit {
  path: string;
  fd: number;
  indexFd: number;
  length: number;
  indexLength: number;
  frames: number;
  hash: Hash;
  startMs: number;
  endMs: number;
  /** A failed write could not be cut back off one of the files: the split and its frames stay out of index.json. */
  torn: boolean;
}

const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex').toUpperCase();

/** Writes `images-NNNNN.tdms` splits (and their `.tdms_index` companions) into one folder, then `index.json`. */
export class TdmsSeriesWriter {
  readonly capBytes: number;
  readonly minFreeBytes: number;
  readonly stream: TdmsStreamInfo | undefined;
  private readonly freeBytes: (dir: string) => number;
  private readonly io: TdmsFileIo;
  private readonly pace: (() => boolean | void) | undefined;
  private readonly ioChunkBytes: number;
  private readonly header: { segment: Buffer; index: Buffer } | undefined;
  private split: OpenSplit | undefined;
  private splitCount = 0;
  private finished = false;
  private journalFd: number | undefined;
  private journalLength = 0;
  /**
   * Whether a whole line of this writer's journal is written: a frame of its own then went into the folder, and no
   * other's journal is there. A journal created for a first line that failed does not count.
   */
  private journaled = false;
  /** The first name an exclusive open found already taken in the folder. */
  private taken: string | undefined;
  /** The bytes the frame being appended has still to write, for the free-space check after a wait for PNG frames. */
  private toWrite = 0;
  /** Why the last split's close failed at finish, if it did. */
  closeFailure: string | undefined;
  private readonly frames: TdmsFrameEntry[] = [];
  private readonly splits: TdmsSplitEntry[] = [];
  /** The series folder as it was made: each file is created, published and removed only while it is still this one. */
  private readonly folder: OwnFolder;
  /** The tdms folder the series folder was made in, checked with it. */
  private readonly parent: OwnFolder | undefined;
  /** Each file this writer created, as it was created: one replaced at its name since is not removed. */
  private readonly made = new Map<string, FileIdentity>();
  /** The capture named in TDMS_OWNER_FILE, and whether that file is written. */
  private readonly owner: string | undefined;
  private claimed = false;

  constructor(readonly dir: string, options: TdmsSeriesOptions = {}) {
    this.capBytes = options.capBytes ?? TDMS_SPLIT_CAP_BYTES;
    this.minFreeBytes = options.minFreeBytes ?? 0;
    this.freeBytes = options.freeBytes ?? ((target) => nodeCaptureStorageProbe.freeBytes(target));
    this.io = options.io ?? nodeTdmsFileIo;
    this.pace = options.pace;
    this.ioChunkBytes = options.ioChunkBytes ?? TDMS_IO_CHUNK_BYTES;
    this.stream = options.stream;
    this.owner = options.owner;
    if (this.stream) {
      const metadata = tdmsStreamHeaderMetadata(this.stream);
      this.header = {
        segment: Buffer.concat([tdmsLeadIn('TDSm', metadata.length, 0), metadata]),
        index: Buffer.concat([tdmsLeadIn('TDSh', metadata.length, 0), metadata]),
      };
    }
    this.parent = options.parent;
    if (this.parent) checkSameFolderSync(this.parent);
    this.folder = makeOwnFolderSync(dir);
    if (this.parent) checkSameFolderSync(this.parent);
    // A file or link at index.json is another series': a writer that commits no frame publishes none, so Stop or a
    // recovery would take that series for this one's, and no frame goes there. A folder there holds no series: the
    // frames are journaled, and finish, which cannot publish over it, keeps the journal and reports the series.
    let manifest = false;
    try {
      manifest = !lstatSync(path.join(dir, TDMS_MANIFEST_FILE)).isDirectory();
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (manifest) {
      throw new TdmsVerifyError(`${dir} already holds ${TDMS_MANIFEST_FILE}, so another series was written there: TDMS writes no frame into it and leaves it as it is`);
    }
  }

  /** The tdms folder, then the series folder, are still the ones made (checkSameFolderSync). */
  private checkFolders(): void {
    if (this.parent) checkSameFolderSync(this.parent);
    checkSameFolderSync(this.folder);
  }

  /** Decodes, packs and appends one PNG frame as its own segment. */
  append(captureMs: number, png: Uint8Array): TdmsFrameEntry {
    return this.appendImage(captureMs, decodePngToXrgb(png), png);
  }

  appendImage(captureMs: number, image: XrgbImage, png: Uint8Array): TdmsFrameEntry {
    if (this.finished) throw new Error('the TDMS series is already finished');
    if (this.stream && (image.width !== this.stream.width || image.height !== this.stream.height)) {
      throw new Error(`frame is ${image.width}x${image.height}, but stream ${this.stream.stream} is ${this.stream.width}x${this.stream.height}`);
    }
    const channel = `Frame_${captureMs}`;
    const metadata = tdmsImageMetadata(channel, image.width * image.height);
    const rawLength = image.xrgb.length;
    const segmentLength = TDMS_LEAD_IN_BYTES + metadata.length + rawLength;
    const indexEntryLength = TDMS_LEAD_IN_BYTES + metadata.length;
    // LBA-REQ-110: no split grows past the cap, so a frame that does not fit in an empty split, after the stream
    // header, is refused before a split is opened or rolled over. A split with no image then always takes the next one.
    const emptySplit = this.header?.segment.length ?? 0;
    if (emptySplit + segmentLength > this.capBytes) {
      throw new Error(`a ${image.width}x${image.height} frame needs ${emptySplit + segmentLength} bytes in a split of its own${this.header ? ' with the stream header' : ''}, more than the ${this.capBytes}-byte split cap`);
    }
    // Like a rollover's, a torn split's close that fails refuses the frame: the drive is failing.
    if (this.split?.torn) this.closeForNext();
    // The split is in index.json either way; a drive that fails a close takes no more frames.
    if (this.split && this.split.length + segmentLength > this.capBytes) this.closeForNext();
    // The frame's journal line is built before the free-space check, from the split it goes to, so the check counts it.
    const header = Buffer.concat([tdmsLeadIn('TDSm', metadata.length, rawLength), metadata]);
    const indexEntry = Buffer.concat([tdmsLeadIn('TDSh', metadata.length, rawLength), metadata]);
    const segmentStart = this.split?.length ?? this.header?.segment.length ?? 0;
    const indexStart = this.split?.indexLength ?? this.header?.index.length ?? 0;
    const pixelSha = sha256Hex(image.xrgb);
    const entry: TdmsFrameEntry = {
      CaptureMs: captureMs,
      SplitPath: this.split?.path ?? this.splitFile(this.splitCount + 1),
      AbsoluteByteOffset: segmentStart + header.length,
      ByteLength: rawLength,
      TdmsValueOffset: 0,
      Width: image.width,
      Height: image.height,
      PngSha256Hex: sha256Hex(png),
      PixelSha256Hex: pixelSha,
    };
    const line = journalLine({ Frame: entry, SplitLength: segmentStart + segmentLength, IndexLength: indexStart + indexEntry.length });
    // Three files grow: the segment, its index entry and its journal line, and on a new split the stream header in
    // the split and its index.
    const opening = this.split || !this.header ? 0 : this.header.segment.length + this.header.index.length;
    this.toWrite = segmentLength + indexEntryLength + line.length + opening;
    this.checkSpace(this.toWrite, 'frame');
    const split = this.split ?? this.openSplit();
    try {
      this.writeAll(split.fd, header, segmentStart);
      this.writeAll(split.fd, image.xrgb, segmentStart + header.length);
      this.writeAll(split.indexFd, indexEntry, split.indexLength);
      this.paceWrite();
      this.io.sync(split.fd);
      this.paceWrite();
      this.io.sync(split.indexFd);
      this.verify(split.fd, segmentStart + header.length, rawLength, pixelSha);
      // PNG frames may have used the space the frame was checked against without backing up: it is committed only if
      // the drive still keeps the minimum with it, and is cut back otherwise.
      this.checkSpace(this.toWrite, 'commit');
      this.journal(line, true);
    } catch (error) {
      this.rollBack(split, segmentStart, error);
      throw error;
    }
    split.hash.update(header);
    split.hash.update(image.xrgb);
    split.length += segmentLength;
    split.indexLength += indexEntry.length;
    split.frames += 1;
    if (split.startMs < 0) split.startMs = captureMs;
    split.endMs = captureMs;
    this.frames.push(entry);
    return entry;
  }

  /**
   * Closes the open split and writes index.json (to a new file renamed over it, never through a link at its name);
   * returns the manifest. The journal goes once index.json is in place; a series or tdms folder found replaced then
   * holds no series at its name, and its TdmsVerifyError is thrown. If
   * index.json cannot be written, the journal is closed and kept for recovery, and the error is thrown. A close that
   * fails is kept in `closeFailure`: the split is still in index.json, as its frames were synced.
   * Only a writer that wrote a whole journal line, so committed a frame, owns the folder and writes index.json: one
   * whose exclusive open found a name already taken before that throws, as the folder holds files it did not create,
   * and one that committed no frame otherwise (its first frame failed the split cap, the free-space check or its
   * journal line, say) returns its empty manifest without writing index.json. An index.json written by either could
   * replace another series' or hide that series' journal from recovery. A journal it created holds no whole line, and is
   * removed. Just before index.json is renamed into place, once both folders are checked, each split it lists and that
   * split's index must still be the file this writer created (checkSplits): one moved, removed or replaced since, after
   * a rollover too, is a TdmsVerifyError, the temporary file is removed, and the journal stays for recovery.
   */
  finish(): TdmsSeriesManifest {
    if (!this.finished) {
      this.finished = true;
      if (this.split) this.closeFailure = this.closeSplit()?.message;
    }
    if (!this.journaled) {
      if (this.journalFd !== undefined) {
        const fd = this.journalFd;
        this.journalFd = undefined;
        try {
          this.io.close(fd);
          this.removeOwn(path.join(this.dir, TDMS_JOURNAL_FILE));
        } catch {
          /* it holds no whole line, so recovery replays nothing from it */
        }
      }
      if (this.taken !== undefined) {
        throw new Error(`${TDMS_MANIFEST_FILE} is not written: ${this.taken} was already in ${this.dir}, so no frame of this series was committed and the folder is left as it was`);
      }
      return { NorthStarPath: '', Frames: [], Splits: [], Hits: [] };
    }
    const manifest: TdmsSeriesManifest = { NorthStarPath: '', Frames: this.frames, Splits: this.splits, Hits: [] };
    let unwritten: unknown;
    try {
      writeManifestSync(this.dir, manifest, () => this.checkFolders(), () => this.checkSplits());
    } catch (error) {
      unwritten = error;
    }
    if (this.journalFd !== undefined) {
      const fd = this.journalFd;
      this.journalFd = undefined;
      try {
        this.io.close(fd);
        // Without index.json, the journal is what recovery reads: it stays.
        if (unwritten === undefined) this.removeOwn(path.join(this.dir, TDMS_JOURNAL_FILE));
      } catch (error) {
        // A folder replaced since index.json went in leaves no series at its name: the series is reported unpublished
        // (TDMS_VERIFY), as recovery does, so no split path is reported through the folder now there.
        if (unwritten === undefined && error instanceof TdmsVerifyError) throw error;
        /* recovery reads index.json before any journal */
      }
    }
    if (unwritten !== undefined) throw unwritten;
    return manifest;
  }

  private writeAll(fd: number, data: Uint8Array, position: number, paced = true): void {
    for (let done = 0; done < data.length;) {
      if (paced) this.paceWrite();
      const wrote = this.io.write(fd, data, done, Math.min(data.length - done, this.ioChunkBytes), position + done);
      if (!(wrote > 0)) throw new Error(`TDMS write made no progress at byte ${position + done}`);
      done += wrote;
      this.toWrite = Math.max(0, this.toWrite - wrote);
    }
  }

  /**
   * Refuses a write that would leave the drive below the minimum. `frame`: before the frame is written. `wait`: the
   * frame has waited for the PNG frames, which may have used the space it was checked against, so what it has left to
   * write is checked again. `commit`: the frame is written and read back, and is kept only if the drive still keeps
   * the minimum with it.
   */
  private checkSpace(needed: number, kind: 'frame' | 'wait' | 'commit'): void {
    if (this.minFreeBytes <= 0) return;
    const free = this.freeBytes(this.dir);
    if (free - needed < this.minFreeBytes) {
      const left = (needed / 1024 ** 2).toFixed(1);
      const minimum = `the ${(this.minFreeBytes / 1024 ** 3).toFixed(1)} GiB minimum`;
      const has = `${this.dir} has ${(free / 1024 ** 3).toFixed(1)} GiB free`;
      throw new TdmsSpaceError(
        kind === 'frame' ? `${has}; another ${left} MiB frame would go below ${minimum}`
          : kind === 'wait' ? `${has} after waiting for the PNG frames; the ${left} MiB left of this frame would go below ${minimum}`
            : `${has} with this frame written, below ${minimum}: PNG frames used the space it was checked against, so it is cut back`,
      );
    }
  }

  /** LBA-SYS-REQ-005: waits while PNG frames wait for the drive; after a wait, the space left is checked again. */
  private paceWrite(): void {
    if (this.pace?.() === true) this.checkSpace(this.toWrite, 'wait');
  }

  /**
   * Appends a line to index.journal.jsonl. A line that fails part way is overwritten by the next one, and has no
   * newline, so recovery never reads it. `paced`: a frame's line waits for the PNG frames like the frame's other
   * writes; a closing split's line is not part of a frame's space check.
   */
  private journal(line: Buffer, paced = false): void {
    if (this.journalFd === undefined) this.journalFd = this.create(path.join(this.dir, TDMS_JOURNAL_FILE));
    if (this.owner !== undefined && !this.claimed) this.claim(this.owner);
    this.writeAll(this.journalFd, line, this.journalLength, paced);
    this.journalLength += line.length;
    this.journaled = true;
  }

  /**
   * LBA-REQ-110: writes TDMS_OWNER_FILE, naming `owner`, and syncs it. It is created exclusively (create) only once this
   * writer created the journal, so a folder that already held a series never gets it. A write that fails removes the
   * file and is thrown, so no frame is journaled without it.
   */
  private claim(owner: string): void {
    const file = path.join(this.dir, TDMS_OWNER_FILE);
    const ownerFd = this.create(file);
    // Like index.json, the owner file is not part of a frame's space check.
    const left = this.toWrite;
    let failure: unknown;
    try {
      this.writeAll(ownerFd, Buffer.from(`${JSON.stringify({ Capture: owner })}\n`), 0, false);
      this.io.sync(ownerFd);
    } catch (error) {
      failure = error;
    }
    this.toWrite = left;
    try {
      this.io.close(ownerFd);
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) {
      try {
        this.removeOwn(file);
      } catch {
        /* a file left at its name makes the next claim's exclusive create fail, so nothing is journaled */
      }
      throw failure;
    }
    this.claimed = true;
  }

  /**
   * LBA-REQ-110: each split index.json lists, and its index, is still the file this writer created at its name (its
   * device and inode, from TdmsFileIo.identity), so index.json never counts frames a reader would not find there, or
   * find in another file. An io without identity (one keeping its files in RAM) has nothing to check.
   */
  private checkSplits(): void {
    for (const split of this.splits) {
      for (const file of [split.SplitPath, `${split.SplitPath}_index`]) {
        const created = this.made.get(file);
        if (created === undefined) continue;
        let stats: BigIntStats | undefined;
        try {
          stats = lstatSync(file, { bigint: true });
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        if (!stats?.isFile() || stats.dev !== created.dev || stats.ino !== created.ino) {
          throw new TdmsVerifyError(`${path.basename(file)} is no longer the file TDMS wrote (it was moved, removed or replaced), so ${TDMS_MANIFEST_FILE} is not written and the journal stays for recovery`);
        }
      }
    }
  }

  /**
   * Creates `file` exclusively (TdmsFileIo.open) while the tdms and series folders are still the ones made, checked
   * before and after the open: one replaced meanwhile gets nothing written, and its file is closed. A name already
   * taken (EEXIST) is kept for finish.
   */
  private create(file: string): number {
    this.checkFolders();
    let fd: number;
    try {
      fd = this.io.open(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') this.taken ??= path.basename(file);
      throw error;
    }
    try {
      this.checkFolders();
      if (this.io.identity) this.made.set(file, this.io.identity(fd));
    } catch (error) {
      try {
        this.io.close(fd);
      } catch {
        /* the folder's change is the reason reported */
      }
      throw error;
    }
    return fd;
  }

  /**
   * Removes `file` from the series folder while it and the tdms folder are still the ones made: through another, nothing
   * goes. A file this writer created is removed only while its name still leads to it (its device and inode, from
   * TdmsFileIo.identity): a file put at its name since is not this writer's, and is left as it is.
   */
  private removeOwn(file: string): void {
    this.checkFolders();
    const made = this.made.get(file);
    if (made !== undefined) {
      let stats: BigIntStats;
      try {
        stats = lstatSync(file, { bigint: true });
      } catch (error) {
        if (isMissing(error)) {
          this.made.delete(file);
          return;
        }
        throw error;
      }
      if (!stats.isFile() || stats.dev !== made.dev || stats.ino !== made.ino) {
        throw new Error(`${path.basename(file)} is no longer the file TDMS created (it was replaced), so it is left as it is`);
      }
    }
    rmSync(file, { force: true });
    this.made.delete(file);
  }

  /**
   * Closes the open split before the next frame. A close that fails refuses the frame, named with the series folder
   * (tdmsCloseFailureReason), as each stream's series has splits of the same names.
   */
  private closeForNext(): void {
    const closeError = this.closeSplit();
    if (closeError) {
      closeError.message = tdmsCloseFailureReason({ dir: this.dir, error: closeError.message });
      throw closeError;
    }
  }

  /** Reads the segment's pixels back from the drive, a chunk at a time, and checks them against the pixels written. */
  private verify(fd: number, position: number, length: number, pixelSha: string): void {
    // Allocated per frame, not kept: a writer per stream would otherwise hold a chunk of RAM each until Stop.
    const chunk = Buffer.allocUnsafe(Math.min(length, this.ioChunkBytes));
    const hash = createHash('sha256');
    for (let done = 0; done < length;) {
      this.paceWrite();
      const read = this.io.read(fd, chunk, 0, Math.min(chunk.length, length - done), position + done);
      if (!(read > 0)) throw new TdmsVerifyError(`TDMS read-back ended at byte ${position + done} of a ${length}-byte image`);
      hash.update(chunk.subarray(0, read));
      done += read;
    }
    const readSha = hash.digest('hex').toUpperCase();
    if (readSha !== pixelSha) throw new TdmsVerifyError(`the pixels read back at byte ${position} have SHA-256 ${readSha}, not the ${pixelSha} written`);
  }

  /**
   * Cuts both files back to their last whole segment, so a reader never meets a torn one. If either cut fails, the
   * split is torn: it takes no more frames, and it and its frames stay out of index.json.
   */
  private rollBack(split: OpenSplit, segmentStart: number, error: unknown): void {
    for (const [fd, length] of [[split.fd, segmentStart], [split.indexFd, split.indexLength]]) {
      try {
        this.io.truncate(fd, length);
      } catch {
        split.torn = true;
      }
    }
    if (split.torn && error instanceof Error) {
      error.message += `; ${path.basename(split.path)} could not be cut back to its last whole segment, so it and its frames are left out of ${TDMS_MANIFEST_FILE}`;
    }
  }

  private splitFile(number: number): string {
    return path.join(this.dir, `images-${String(number).padStart(5, '0')}.tdms`);
  }

  private openSplit(): OpenSplit {
    const number = this.splitCount + 1;
    const file = this.splitFile(number);
    const fd = this.create(file);
    let indexFd: number | undefined;
    try {
      indexFd = this.create(`${file}_index`);
      if (this.header) {
        this.writeAll(fd, this.header.segment, 0);
        this.writeAll(indexFd, this.header.index, 0);
      }
    } catch (error) {
      // Each file this writer created is closed and removed on its own; a file that was already at the index's name,
      // which made its open fail, is not this writer's and stays. The error that stopped the split is the one thrown.
      const failed: string[] = [];
      const attempt = (what: string, step: () => void): void => {
        try {
          step();
        } catch (cleanupError) {
          failed.push(`${what}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        }
      };
      const name = path.basename(file);
      attempt(`closing ${name}`, () => this.io.close(fd));
      if (indexFd !== undefined) attempt(`closing ${name}_index`, () => this.io.close(indexFd as number));
      attempt(`removing ${name}`, () => this.removeOwn(file));
      if (indexFd !== undefined) attempt(`removing ${name}_index`, () => this.removeOwn(`${file}_index`));
      if (failed.length > 0 && error instanceof Error) error.message += `; cleaning up the split also failed (${failed.join('; ')})`;
      throw error;
    }
    this.splitCount = number;
    const hash = createHash('sha256');
    if (this.header) hash.update(this.header.segment);
    this.split = {
      path: file,
      fd,
      indexFd,
      length: this.header?.segment.length ?? 0,
      indexLength: this.header?.index.length ?? 0,
      frames: 0,
      hash,
      startMs: -1,
      endMs: -1,
      torn: false,
    };
    return this.split;
  }

  /**
   * Closes both files of the open split, each on its own, and records it. A split with images is recorded even if a
   * close fails, because each of its frames was synced and read back before it was journaled: index.json never names a
   * frame without its split. The first close failure is returned for the caller to report, saying whether the split
   * stays in index.json or, torn or holding no frame, is left out.
   */
  private closeSplit(): Error | undefined {
    const split = this.split as OpenSplit;
    this.split = undefined;
    let closeError: Error | undefined;
    for (const fd of [split.fd, split.indexFd]) {
      try {
        this.io.close(fd);
      } catch (error) {
        closeError ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (closeError) closeError.message = `closing ${path.basename(split.path)} failed: ${closeError.message}`;
    if (split.frames === 0 || split.torn) {
      // A split without an image, or a torn one, is not left behind for a reader; the next split takes its number.
      for (let i = this.frames.length - 1; i >= 0 && this.frames[i].SplitPath === split.path; i -= 1) this.frames.pop();
      this.splitCount -= 1;
      try {
        this.removeOwn(split.path);
        this.removeOwn(`${split.path}_index`);
      } catch {
        /* it is out of index.json either way; a file left at its name makes the next split's exclusive open fail */
      }
      if (closeError) {
        closeError.message += split.torn
          ? `; ${path.basename(split.path)} is torn, so it and its frames are left out of ${TDMS_MANIFEST_FILE}`
          : `; ${path.basename(split.path)} holds no frame, so it is left out of ${TDMS_MANIFEST_FILE}`;
      }
      return closeError;
    }
    const closed: TdmsSplitEntry = { SplitPath: split.path, StartMs: split.startMs, EndMs: split.endMs, ByteSize: split.length, Sha256Hex: split.hash.digest('hex').toUpperCase() };
    this.splits.push(closed);
    try {
      if (this.journalFd !== undefined) this.journal(journalLine({ Split: closed }));
    } catch {
      /* without this line, recovery treats the split as open: it cuts it to its last frame's length and hashes it */
    }
    if (closeError) closeError.message += `; its frames were synced and read back, so ${path.basename(split.path)} stays in ${TDMS_MANIFEST_FILE}`;
    return closeError;
  }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

const manifestText = (manifest: TdmsSeriesManifest): string => `${JSON.stringify(manifest, null, 2)}\n`;

/** A new name in `dir` for the file index.json is written to before it is renamed over index.json. */
const manifestTempPath = (dir: string): string => path.join(dir, `${TDMS_MANIFEST_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

/**
 * Writes index.json as a whole and never through what is at its name: the manifest goes to a file created in `dir`
 * (exclusively, so not through a link), synced, and renamed over index.json, so an index.json that is a hard or
 * symbolic link is replaced, and the file it names is not written. A failure leaves index.json as it was and removes
 * the temporary file. `check` is called before the temporary file is created, after it is opened, before the rename
 * and before a removal, and throws to stop there. `ready` is called once more, after the last `check` and just before
 * the rename, and throws to stop there.
 */
function writeManifestSync(dir: string, manifest: TdmsSeriesManifest, check: () => void = () => undefined, ready: () => void = () => undefined): void {
  check();
  const temp = manifestTempPath(dir);
  const fd = openSync(temp, 'wx');
  try {
    try {
      check();
      writeFileSync(fd, manifestText(manifest));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    check();
    ready();
    renameSync(temp, path.join(dir, TDMS_MANIFEST_FILE));
  } catch (error) {
    try {
      // Through a folder that is no longer the series', even the temporary file is left where it is.
      check();
      rmSync(temp, { force: true });
    } catch {
      /* index.json is unchanged; only the temporary file is left */
    }
    throw error;
  }
}

/** What readOwnText returns for a file that is not the series' own. */
const FOREIGN = Symbol('not the series\' own');

/** The error for a folder where recovery reads, or replaces, a file. */
const folderAt = (file: string): Error => Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), { code: 'EISDIR' });

/**
 * Reads `file` in a series folder without following a link (O_NOFOLLOW where the platform has it) through a read-only
 * handle checked to be the file checked (same inode), handing each chunk read (TDMS_TEXT_CHUNK_BYTES at most) to
 * `take`, which returns false to read no further. Returns the file's identity once read; undefined when it is missing;
 * FOREIGN when it is not the series' own: a hard or symbolic link (it could name another series' file), or a file
 * replaced while it was opened, before any chunk is read. A folder, and any other failure to read it (EIO, EACCES), is
 * thrown. `stop` is called before the check, the open, the handle's check and each read of a chunk, and throws to end
 * it, so a drive that stalls a read is not read again after the deadline.
 */
async function readOwnFile(file: string, stop: () => void, take: (chunk: Buffer) => boolean | Promise<boolean>): Promise<FileIdentity | undefined | typeof FOREIGN> {
  try {
    stop();
    const checked = await fsp.lstat(file, { bigint: true });
    // A folder can be neither read nor replaced, so recovery fails before it changes any file.
    if (checked.isDirectory()) throw folderAt(file);
    if (!ownFile(checked)) return FOREIGN;
    stop();
    const handle = await fsp.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      stop();
      const opened = await handle.stat({ bigint: true });
      if (!ownFile(opened) || opened.ino !== checked.ino) return FOREIGN;
      for (let position = 0; ;) {
        stop();
        const chunk = Buffer.allocUnsafe(TDMS_TEXT_CHUNK_BYTES);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        if (!(await take(chunk.subarray(0, bytesRead)))) break;
      }
      return { dev: opened.dev, ino: opened.ino };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    // ELOOP: it became a symbolic link between the check and the open.
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return FOREIGN;
    throw error;
  }
}

/** The text of `file` in a series folder, read whole as readOwnFile reads it; undefined or FOREIGN as readOwnFile. */
async function readOwnText(file: string, stop: () => void): Promise<string | undefined | typeof FOREIGN> {
  const chunks: Buffer[] = [];
  const read = await readOwnFile(file, stop, (chunk) => (chunks.push(chunk), true));
  return read === undefined || read === FOREIGN ? read : Buffer.concat(chunks).toString('utf8');
}

/**
 * LBA-REQ-110: whether the series in `dir` was made by the writer of capture `owner`: its TDMS_OWNER_FILE, read as
 * readOwnFile reads a file (never through a link), names that capture. A missing, foreign or unreadable owner file
 * names none. Any other failure to read it (EIO, EACCES, a folder at its name) is thrown. `stop` as readOwnFile's.
 */
export async function tdmsSeriesOwnedBy(dir: string, owner: string, stop: () => void = () => undefined): Promise<boolean> {
  const text = await readOwnText(path.join(dir, TDMS_OWNER_FILE), stop);
  if (typeof text !== 'string') return false;
  try {
    return (JSON.parse(text) as { Capture?: unknown } | null)?.Capture === owner;
  } catch {
    return false;
  }
}

/**
 * Whether `manifest` names only the series' own files in `dir`: each split entry's path is exactly the path the writer
 * and recovery give a split, a split name joined to `dir` (an index.json copied from another series' folder names that
 * folder's files, and a path through other folders, `..` included, may not be where Stop opens it), and each frame lies
 * in a split it lists (its SplitPath is that entry's, and its bytes end within the split's ByteSize). A split left out
 * takes its frames with it.
 */
function inOwnSplits(manifest: TdmsSeriesManifest, dir: string): boolean {
  const generated = (splitPath: string): boolean => {
    const name = path.basename(splitPath);
    return SPLIT_NAME.test(name) && splitPath === path.join(dir, name);
  };
  if (!manifest.Splits.every((split) => generated(split.SplitPath))) return false;
  const sizes = new Map(manifest.Splits.map((split) => [split.SplitPath, split.ByteSize]));
  return manifest.Frames.every((frame) => {
    const size = sizes.get(frame.SplitPath);
    return size !== undefined && frame.AbsoluteByteOffset + frame.ByteLength <= size;
  });
}

/** What readOwnManifest returns for an index.json that is there but not taken. */
const REJECTED = Symbol('not taken');

/**
 * The index.json in `dir`; undefined when there is none; REJECTED when it is not a whole manifest (each frame and split
 * entry with every field the writer gives it, each split a file of the series in `dir` and each frame within a split it
 * lists), or it is not the series' own (readOwnText): a hard or symbolic link (it could name another series'
 * index.json), or a file replaced while it was opened. Any other failure to read it (EIO, EACCES) is thrown, so a
 * published series is never taken for one that has none. `stop` is called before the check, the open, the handle's
 * check and the read, and throws to end it.
 */
async function readOwnManifest(dir: string, stop: () => void): Promise<TdmsSeriesManifest | undefined | typeof REJECTED> {
  const text = await readOwnText(path.join(dir, TDMS_MANIFEST_FILE), stop);
  if (text === undefined) return undefined;
  if (text === FOREIGN) return REJECTED;
  try {
    const manifest = JSON.parse(text) as TdmsSeriesManifest;
    // An entry the sink cannot summarize, a split outside the series folder or a frame outside the splits listed is
    // not published: recovery replays the journal instead.
    return Array.isArray(manifest?.Frames) && Array.isArray(manifest.Splits)
      && manifest.Frames.every(isFrameEntry) && manifest.Splits.every(isSplitEntry) && inOwnSplits(manifest, dir) ? manifest : REJECTED;
  } catch {
    return REJECTED;
  }
}

/**
 * The index.json in `dir` as readOwnManifest reads it, or undefined when there is none or it is not taken. `stop` as
 * readOwnManifest's.
 */
export async function readTdmsManifest(dir: string, stop: () => void = () => undefined): Promise<TdmsSeriesManifest | undefined> {
  const manifest = await readOwnManifest(dir, stop);
  return manifest === REJECTED ? undefined : manifest;
}

/**
 * Reads `length` bytes of the split open as `handle` once, a chunk at a time: returns its SHA-256, and whether each of
 * `frames` holds the pixels journaled for it. `stop` is called before each read, and throws to end it.
 */
async function readBackSplit(
  handle: FileHandle,
  name: string,
  length: number,
  frames: TdmsFrameEntry[],
  stop: () => void,
): Promise<{ sha256Hex: string; framesMatch: boolean }> {
  const whole = createHash('sha256');
  const ordered = [...frames].sort((a, b) => a.AbsoluteByteOffset - b.AbsoluteByteOffset);
  const pixels = new Map<number, Hash>();
  let next = 0;
  let framesMatch = true;
  const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(length, TDMS_IO_CHUNK_BYTES)));
  for (let done = 0; done < length;) {
    stop();
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, length - done), done);
    if (!(bytesRead > 0)) throw new TdmsVerifyError(`${name} ended at byte ${done} of ${length}`);
    const end = done + bytesRead;
    whole.update(chunk.subarray(0, bytesRead));
    for (let i = next; i < ordered.length && ordered[i].AbsoluteByteOffset < end; i += 1) {
      const frame = ordered[i];
      const frameEnd = frame.AbsoluteByteOffset + frame.ByteLength;
      const from = Math.max(frame.AbsoluteByteOffset, done);
      const to = Math.min(frameEnd, end);
      const hash = pixels.get(i) ?? createHash('sha256');
      pixels.set(i, hash);
      if (to > from) hash.update(chunk.subarray(from - done, to - done));
      if (frameEnd <= end) {
        framesMatch &&= hash.digest('hex').toUpperCase() === frame.PixelSha256Hex;
        pixels.delete(i);
        next = i + 1;
      }
    }
    done = end;
  }
  return { sha256Hex: whole.digest('hex').toUpperCase(), framesMatch: framesMatch && next === ordered.length };
}

/** The most metadata recovery takes in one segment, far more than the writer's stream header or frame holds. */
const TDMS_MAX_METADATA_BYTES = 64 * 1024;

/**
 * Reads a file through its handle a block (TDMS_TEXT_CHUNK_BYTES) at a time, never past `limit`, so a walk over the
 * small heads of a split's segments, or its index's entries, costs a read per block rather than per head. A read that
 * returns fewer bytes than asked is not the file's end: reading goes on until the bytes asked for are in or a read
 * returns none. `stop` is called before each read.
 */
class BlockReader {
  private block = Buffer.alloc(0);
  private start = 0;

  constructor(private readonly handle: FileHandle, private readonly limit: number, private readonly stop: () => void) {}

  /** The `length` bytes at `position`, or undefined when they go past the limit or the end of the file. */
  async at(position: number, length: number): Promise<Buffer | undefined> {
    if (position + length > this.limit) return undefined;
    if (position < this.start || position + length > this.start + this.block.length) {
      const block = Buffer.allocUnsafe(Math.min(Math.max(length, TDMS_TEXT_CHUNK_BYTES), this.limit - position));
      let filled = 0;
      while (filled < length) {
        this.stop();
        const { bytesRead } = await this.handle.read(block, filled, block.length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      this.block = block.subarray(0, filled);
      this.start = position;
      if (filled < length) return undefined;
    }
    return this.block.subarray(position - this.start, position - this.start + length);
  }
}

/**
 * LBA-REQ-110: whether an open split's index holds a whole entry for each segment in the split's first `splitLength`
 * bytes, in order, and ends with the last at `indexLength`. Each segment must be a 'TDSm' lead-in whose metadata fits
 * in it and which ends within `splitLength`, and its entry a 'TDSh' lead-in with the same fields followed by the same
 * metadata: an IndexLength that ends inside an entry, or past the last, fails it. `stop` is called before each read.
 */
async function indexMatchesSplit(split: FileHandle, index: FileHandle, splitLength: number, indexLength: number, stop: () => void): Promise<boolean> {
  const segments = new BlockReader(split, splitLength, stop);
  const entries = new BlockReader(index, indexLength, stop);
  let segment = 0;
  let entry = 0;
  while (segment < splitLength) {
    const leadIn = await segments.at(segment, TDMS_LEAD_IN_BYTES);
    if (leadIn === undefined || leadIn.toString('latin1', 0, 4) !== 'TDSm') return false;
    const next = leadIn.readBigUInt64LE(12);
    const metadataLength = leadIn.readBigUInt64LE(20);
    if (metadataLength > next || metadataLength > BigInt(TDMS_MAX_METADATA_BYTES) || next > BigInt(splitLength - segment - TDMS_LEAD_IN_BYTES)) return false;
    const headLength = TDMS_LEAD_IN_BYTES + Number(metadataLength);
    const head = await segments.at(segment, headLength);
    const indexEntry = await entries.at(entry, headLength);
    if (head === undefined || indexEntry === undefined || indexEntry.toString('latin1', 0, 4) !== 'TDSh' || !indexEntry.subarray(4).equals(head.subarray(4))) {
      return false;
    }
    segment += TDMS_LEAD_IN_BYTES + Number(next);
    entry += headLength;
  }
  return entry === indexLength;
}

const SPLIT_FILE = /^images-\d+\.tdms(?:_index)?$/;
/** The names manifestTempPath gives. */
const MANIFEST_TEMP_FILE = /^index\.json\.\d+\.[0-9a-f]{12}\.tmp$/;
const SPLIT_NAME = /^images-\d+\.tdms$/;

/**
 * The split name a journal record names, read with either platform's separators, so a series journaled on Windows is
 * recovered on Linux and the other way round; undefined when it is not a name the writer gives its splits.
 */
const splitNameOf = (splitPath: string): string | undefined => {
  const name = splitPath.split(/[\\/]/).pop() ?? '';
  return SPLIT_NAME.test(name) ? name : undefined;
};

/** A file of the series' own: a regular file (not a link) with no other name. */
const ownFile = (stats: BigIntStats): boolean => stats.isFile() && stats.nlink === 1n;

/**
 * Opens a split file of the series to read and cut back without following a link (O_NOFOLLOW where the platform has
 * it): the file must be a regular file with one link, and the file opened the one checked (same inode). A link, a
 * file with another name, or one replaced while it was opened is a TdmsVerifyError; a missing one throws ENOENT.
 */
async function openOwnFile(file: string, stop: () => void): Promise<{ handle: FileHandle; size: number }> {
  const name = path.basename(file);
  stop();
  const checked = await fsp.lstat(file, { bigint: true });
  if (!ownFile(checked)) throw new TdmsVerifyError(`${name} is not a regular file of the series' own (a link, or a file with another name)`);
  stop();
  let handle: FileHandle;
  try {
    handle = await fsp.open(file, fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new TdmsVerifyError(`${name} became a link while it was opened`);
    throw error;
  }
  try {
    // A stop while the open was pending closes the handle without checking the file.
    stop();
    const opened = await handle.stat({ bigint: true });
    if (!ownFile(opened) || opened.ino !== checked.ino) throw new TdmsVerifyError(`${name} changed while it was opened`);
    return { handle, size: Number(opened.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * LBA-REQ-110: the manifest of a series whose writer died before finish. index.journal.jsonl, what the writer
 * committed, is read first. With no journal there, a whole index.json of the series' own (readTdmsManifest: not a link,
 * and naming only splits in `dir`) is returned as it is, and with neither file there an empty series is returned and
 * nothing is written. With one, an index.json at the name is not taken (it may be
 * another series', left there before this one was written), and the journal is
 * replayed up to its first line that is not a whole record of the writer's (a frame whose SplitLength is not where its
 * pixels end is not one), each line as the chunk that ends it is
 * read: a closed split stays if it and its index have the sizes journaled and each frame journaled in it ends within
 * its size; an
 * open split is cut back to its last journaled frame and hashed, or left out with its frames if it is shorter, a
 * frame's pixels do not read back with their journaled SHA-256, or its index does not hold a whole entry for each
 * segment kept that ends at its journaled length (indexMatchesSplit); a frame at an offset below its split's journaled
 * length means the split's number was taken again, so the earlier frames of that number are left out. index.json is
 * written with the paths of the files in `dir` (to a new file renamed over it, never through a link at its name). Only
 * once it is in place are the split files left out that the journal names, and any temporary index.json file of this
 * process that a writer which died while finishing left, removed, then the journal, only while its name still leads to
 * the file replayed (a journal put there since is left, and is a TdmsVerifyError); a split file the journal does not
 * name, and another process's temporary file, are never removed. A stop or a failed removal ends that clean-up, and
 * the manifest published is still returned. Only a missing
 * file, a size other than journaled or pixels that do not match leave a split out: any other failure to read or change
 * a file (EIO, EACCES) before index.json is in place is thrown, and so is a journal or index.json that cannot be read,
 * and no file is removed. A folder at index.json can be neither read nor replaced: with a journal, what is at its name
 * is looked at once the journal is replayed, and a folder there throws EISDIR before recovery changes any file. The journal is read as index.json is (readOwnFile): one that is not the series' own (a hard
 * or symbolic link, or a file replaced while it was opened) is not replayed, and recovery throws a TdmsVerifyError
 * before it changes any file; so does an index.json not taken when there is no journal, which is left as it is.
 * Reading is asynchronous and chunked; `aborted` is checked before each read, the journal and
 * index.json included, after each TDMS_REPLAY_BATCH journal records replayed (once timers have run), and each change
 * on the drive, the temporary index.json's write and sync included, and stops recovery there.
 * Records are taken by the split name they end in, with either platform's separators; replay stops at a record naming
 * no split of the writer's. Split files are checked without following a link, and an open split and its index are read
 * back and cut through handles on the files checked: a split file that is a link or has another name is left out, and
 * only its name in `dir` is removed.
 * Throws when `dir` does not exist, and a TdmsVerifyError before it reads anything when `dir`, or the tdms folder it is
 * in, is a symbolic link or a junction (even to a folder) or a file (checkOwnFolder). Both folders are kept as lstat
 * sees them then, and checked again before each change on the drive (each cut, the temporary index.json's creation,
 * and again once it is open before it is written, its rename into place, and each removal of the clean-up, the
 * temporary file's after a failure included): one moved,
 * or replaced by another folder, a link or a junction, is a TdmsVerifyError, and nothing more is changed there.
 * When `expectedOwner` is given, the owner token and owner-file identity are checked against this recovery's folder
 * snapshot, then revalidated with both folder identities before each change; a mismatch throws TdmsNotOwnedError.
 */
export async function recoverTdmsSeries(
  dir: string,
  aborted: () => boolean = () => false,
  expectedOwner?: string,
): Promise<TdmsSeriesManifest> {
  const stop = (): void => {
    if (aborted()) throw new Error('recovery stopped');
  };
  // A folder that is a link or junction could hold another series: nothing is read or changed through it. The series
  // folder and the tdms folder it is in are kept as they are now, and each change on the drive, publication and
  // clean-up included, waits until both are checked to be still these.
  const folders = [await ownFolderOf(dir, stop), await ownFolderOf(path.dirname(dir), stop)];
  const sameFolders = async (beforeEach: () => void = () => undefined): Promise<void> => {
    for (const folder of folders) {
      beforeEach();
      let stats: BigIntStats | undefined;
      try {
        stats = await fsp.lstat(folder.dir, { bigint: true });
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (!stats?.isDirectory() || stats.dev !== folder.dev || stats.ino !== folder.ino) {
        throw new TdmsVerifyError(`${folder.dir} is no longer the folder recovery began in (it was moved, or another folder, a link or a junction is at its name), so recovery changes, publishes and removes nothing more there`);
      }
    }
  };
  let ownerIdentity: FileIdentity | undefined;
  const verifyOwner = async (): Promise<void> => {
    if (expectedOwner === undefined) return;
    const chunks: Buffer[] = [];
    const identity = await readOwnFile(path.join(dir, TDMS_OWNER_FILE), stop, (chunk) => (chunks.push(chunk), true));
    if (identity === undefined || identity === FOREIGN) {
      throw new TdmsNotOwnedError(`${TDMS_OWNER_FILE} does not prove this series belongs to the capture being recovered`);
    }
    let capture: unknown;
    try {
      capture = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { Capture?: unknown } | null)?.Capture;
    } catch {
      /* An unreadable owner record does not prove ownership. */
    }
    if (capture !== expectedOwner || (ownerIdentity !== undefined && (identity.dev !== ownerIdentity.dev || identity.ino !== ownerIdentity.ino))) {
      throw new TdmsNotOwnedError(`${TDMS_OWNER_FILE} changed or does not name the capture being recovered`);
    }
    ownerIdentity ??= identity;
    try {
      await sameFolders(stop);
    } catch (error) {
      if (error instanceof TdmsVerifyError) {
        throw new TdmsNotOwnedError(`${dir} changed while recovery checked its capture owner`);
      }
      throw error;
    }
  };
  await verifyOwner();
  stop();
  const names = await fsp.readdir(dir);
  let frames: TdmsFrameEntry[] = [];
  // The splits the journal names: the writer created each exclusively, so only these are its own to remove.
  const journaled = new Set<string>();
  // Records are keyed by split name, read with either platform's separators: the folder a record names is where the
  // series was written, not where it is now, and a series journaled on Windows can be recovered on Linux.
  // A closed split keeps the index length of its last frame: both its files are checked against the journal.
  const closed = new Map<string, { split: TdmsSplitEntry; indexLength: number | undefined }>();
  const open = new Map<string, { length: number; indexLength: number }>();
  let replayed = 0;
  // Replays one whole line of the journal; false at the first that is not a whole record of the writer's, which ends it.
  const replay = async (line: string): Promise<boolean> => {
    if (replayed > 0 && replayed % TDMS_REPLAY_BATCH === 0) {
      // A timeout, not setImmediate: the deadline's own timer must get its turn before the check.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      stop();
    }
    replayed += 1;
    let record: TdmsJournalRecord | undefined;
    try {
      record = journalRecordOf(JSON.parse(line));
    } catch {
      return false;
    }
    if (record === undefined) return false;
    const name = splitNameOf('Frame' in record ? record.Frame.SplitPath : record.Split.SplitPath);
    // A record that names no split of the writer's is not one of its records.
    if (name === undefined) return false;
    journaled.add(name);
    if ('Frame' in record) {
      const before = open.get(name);
      if (before && record.Frame.AbsoluteByteOffset < before.length) frames = frames.filter((frame) => frame.SplitPath !== name);
      frames.push({ ...record.Frame, SplitPath: name });
      open.set(name, { length: record.SplitLength, indexLength: record.IndexLength });
    } else {
      closed.set(name, { split: { ...record.Split, SplitPath: name }, indexLength: open.get(name)?.indexLength });
      open.delete(name);
    }
    return true;
  };
  // Each line is replayed as the chunk that ends it is read, so a day-long journal is never held whole; a line is cut
  // at its newline byte, which no UTF-8 sequence holds, and a last line without one is torn and not replayed. A line
  // longer than TDMS_JOURNAL_MAX_RECORD_BYTES, whole or not, ends replay before it is held.
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  const journal = await readOwnFile(path.join(dir, TDMS_JOURNAL_FILE), stop, async (chunk) => {
    let start = 0;
    for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
      if (pendingBytes + newline - start > TDMS_JOURNAL_MAX_RECORD_BYTES) return false;
      pending.push(chunk.subarray(start, newline));
      const line = Buffer.concat(pending).toString('utf8');
      pending.length = 0;
      pendingBytes = 0;
      // Replay, and the reading of the journal, end at the first line that is not a record.
      if (!(await replay(line))) return false;
      start = newline + 1;
    }
    pendingBytes += chunk.length - start;
    if (pendingBytes > TDMS_JOURNAL_MAX_RECORD_BYTES) return false;
    pending.push(chunk.subarray(start));
    return true;
  });
  if (journal === FOREIGN) {
    throw new TdmsVerifyError(`${TDMS_JOURNAL_FILE} is not the series' own (a link, a file with another name, or one replaced while it was opened), so it is not replayed`);
  }
  // A journal is what the series' writer committed, so with one there it is replayed, and an index.json at the name
  // (one published from it before its writer or recovery could remove it, or another series') is not taken. Without
  // one, no frame was journaled since the series was published: a whole index.json of its own is returned as it is.
  // One that was not taken was not published by this series' writer or its recovery (each is taken), so it is left as
  // it is, not replaced by an empty series. Whether index.json is missing or not taken is what the read finds, not the
  // listing, which a file made since does not show.
  if (journal === undefined) {
    const published = await readOwnManifest(dir, stop);
    await verifyOwner();
    // Neither file is there: no frame was committed, so an empty series is returned and nothing is written or removed.
    if (published === undefined) return { NorthStarPath: '', Frames: [], Splits: [], Hits: [] };
    if (published !== REJECTED) return published;
    throw new TdmsVerifyError(`${TDMS_MANIFEST_FILE} is not one this series published (not whole, not its own, or naming files outside its folder) and there is no ${TDMS_JOURNAL_FILE} to recover the series from, so it is left as it is`);
  } else {
    // An index.json not taken is replaced by the series rebuilt; a folder there cannot be, so recovery fails before it
    // changes any file. What is at the name is looked at once the journal is replayed, whether or not it was there when
    // the folder was listed: only a name with nothing at it (ENOENT) holds no folder.
    stop();
    const manifestFile = path.join(dir, TDMS_MANIFEST_FILE);
    let atName: BigIntStats | undefined;
    try {
      atName = await fsp.lstat(manifestFile, { bigint: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (atName?.isDirectory()) throw folderAt(manifestFile);
  }
  const splits: TdmsSplitEntry[] = [];
  // Each split's frames, and where its last frame ends, are gathered once after replay, so checking a split costs only
  // its own frames, not the whole capture's.
  const framesOf = new Map<string, TdmsFrameEntry[]>();
  const framesEnd = new Map<string, number>();
  for (const frame of frames) {
    const own = framesOf.get(frame.SplitPath);
    if (own) own.push(frame);
    else framesOf.set(frame.SplitPath, [frame]);
    framesEnd.set(frame.SplitPath, Math.max(framesEnd.get(frame.SplitPath) ?? 0, frame.AbsoluteByteOffset + frame.ByteLength));
  }
  // A split left out takes its frames with it; they are dropped together once every split is checked.
  const leftOut = new Set<string>();
  const leaveOut = (name: string): void => {
    leftOut.add(name);
  };
  // Only files in `dir` are touched and published, whatever folder the journal names.
  const local = (name: string): string => path.join(dir, name);
  // A closed split is only checked, never changed: its files must be the series' own, not links, and the sizes journaled.
  const ownSizeOrMissing = async (file: string): Promise<number> => {
    stop();
    try {
      const stats = await fsp.lstat(file, { bigint: true });
      return ownFile(stats) ? Number(stats.size) : -1;
    } catch (error) {
      if (isMissing(error)) return -1;
      throw error;
    }
  };
  // Each change on the drive waits until both folders are checked to be still the ones recovery began in.
  const change = async (make: () => Promise<void>): Promise<void> => {
    await verifyOwner();
    await sameFolders(stop);
    stop();
    await make();
  };
  for (const { split, indexLength } of closed.values()) {
    const file = local(split.SplitPath);
    // A split closed with no frame journaled has no index length to check against, and one whose journaled size ends
    // before a frame journaled in it would publish a frame outside its split (an index.json no reader takes): either is
    // left out with its frames.
    const whole = (framesEnd.get(split.SplitPath) ?? 0) <= split.ByteSize
      && (await ownSizeOrMissing(file)) === split.ByteSize && (await ownSizeOrMissing(`${file}_index`)) === indexLength;
    if (whole) splits.push(split);
    else leaveOut(split.SplitPath);
  }
  for (const [name, lengths] of open) {
    const file = local(name);
    // An open split and its index are checked and cut back through the handles opened on them, never through a link.
    const handles: FileHandle[] = [];
    try {
      const split = await openOwnFile(file, stop);
      handles.push(split.handle);
      const index = await openOwnFile(`${file}_index`, stop);
      handles.push(index.handle);
      // A split shorter than journaled fails its read-back below; the index is not read back, so its size is checked.
      if (index.size < lengths.indexLength) throw new TdmsVerifyError(`${name}_index is shorter than its journaled frames`);
      const own = framesOf.get(name) ?? [];
      // The same check as the writer's read-back: a split number taken again before its new file journaled a
      // frame can be as long as the old one, with other pixels.
      const { sha256Hex, framesMatch } = await readBackSplit(split.handle, name, lengths.length, own, stop);
      if (!framesMatch) throw new TdmsVerifyError(`${name} does not hold the pixels journaled for it`);
      // The index is cut at its journaled length only where that length ends its last whole entry, one per segment
      // kept: a journal that understates it would otherwise cut an entry in two and still publish the frames.
      if (!(await indexMatchesSplit(split.handle, index.handle, lengths.length, lengths.indexLength, stop))) {
        throw new TdmsVerifyError(`${name}_index does not hold a whole entry for each segment journaled in ${name}, ending at its journaled length`);
      }
      await change(() => split.handle.truncate(lengths.length));
      await change(() => index.handle.truncate(lengths.indexLength));
      splits.push({
        SplitPath: name,
        StartMs: own[0].CaptureMs,
        EndMs: own[own.length - 1].CaptureMs,
        ByteSize: lengths.length,
        Sha256Hex: sha256Hex,
      });
    } catch (error) {
      if (!(error instanceof TdmsVerifyError || isMissing(error))) throw error;
      leaveOut(name);
    } finally {
      // Every handle is closed, and a failure to close one does not hide why recovery failed.
      await Promise.allSettled(handles.map((handle) => handle.close()));
    }
  }
  splits.sort((a, b) => (a.SplitPath < b.SplitPath ? -1 : 1));
  if (leftOut.size > 0) frames = frames.filter((frame) => !leftOut.has(frame.SplitPath));
  const manifest: TdmsSeriesManifest = {
    NorthStarPath: '',
    Frames: frames.map((frame) => ({ ...frame, SplitPath: local(frame.SplitPath) })),
    Splits: splits.map((split) => ({ ...split, SplitPath: local(split.SplitPath) })),
    Hits: [],
  };
  const temp = manifestTempPath(dir);
  try {
    await change(async () => {
      const handle = await fsp.open(temp, 'wx');
      try {
        // Both folders are checked again once the file is open, as writeManifestSync does: one replaced while the open
        // was pending gets no manifest. A stop while the open, or the write, was pending writes, and syncs, nothing more.
        if (expectedOwner === undefined) await sameFolders(stop);
        else await verifyOwner();
        stop();
        await handle.writeFile(manifestText(manifest));
        stop();
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    await change(() => fsp.rename(temp, path.join(dir, TDMS_MANIFEST_FILE)));
  } catch (error) {
    // Through a folder that is no longer the series', even the temporary file is left where it is.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await verifyOwner().then(() => sameFolders()).then(() => fsp.rm(temp, { force: true })).catch(() => undefined);
    }
    throw error;
  }
  // index.json is in place, so the series is recovered: only now are the split files left out, and the temporary
  // index.json files of a writer that died while finishing, removed, then the journal. Only files the writer is known
  // to have made go: a split the journal names, and a temporary index.json of this process (a writer runs in a worker
  // thread of the process that recovers it). Any other file is left as it is. A stop or a failed removal ends the
  // clean-up there and leaves the rest, which no reader takes (index.json does not name them). The journal goes only
  // while its name still leads to the file replayed (its device and inode): one put there since is not this series',
  // and recovery throws a TdmsVerifyError and leaves it.
  const replayedJournal: FileIdentity = journal;
  const journalFile = path.join(dir, TDMS_JOURNAL_FILE);
  const removeJournal = async (): Promise<void> => {
    let stats: BigIntStats;
    try {
      stats = await fsp.lstat(journalFile, { bigint: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (!stats.isFile() || stats.dev !== replayedJournal.dev || stats.ino !== replayedJournal.ino) {
      throw new TdmsVerifyError(`${TDMS_JOURNAL_FILE} is no longer the journal recovery replayed (it was replaced), so it is left as it is`);
    }
    stop();
    await fsp.rm(journalFile, { force: true });
  };
  try {
    const kept = new Set(splits.map((split) => split.SplitPath));
    const ownTemp = `${TDMS_MANIFEST_FILE}.${process.pid}.`;
    const prunable = (name: string): boolean => {
      if (SPLIT_FILE.test(name)) {
        const split = name.replace(/_index$/, '');
        return journaled.has(split) && !kept.has(split);
      }
      return MANIFEST_TEMP_FILE.test(name) && name.startsWith(ownTemp);
    };
    for (const name of names.filter(prunable)) await change(() => fsp.rm(path.join(dir, name), { force: true }));
    await change(removeJournal);
  } catch (error) {
    // A folder replaced since recovery began is not the one the series was published in, and a journal replaced since
    // it was replayed is not the one the series was recovered from.
    if (error instanceof TdmsVerifyError || error instanceof TdmsNotOwnedError) throw error;
    /* a later recovery replays the journal kept again, and publishes the same series */
  }
  await verifyOwner();
  return manifest;
}
