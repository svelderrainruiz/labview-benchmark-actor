// selftest.mjs: the dett-timing selftest behind gate dett-timing-selftest, #20.
//
//   node experiments/dett-timing/selftest.mjs
//
// Needs none of the operator's frames. It checks:
//   - the public DETT fixture against fixtures/dett-1.6.7.expected.json;
//   - 64 truncations and 200 seeded single-byte corruptions of it: each a typed refusal or a valid decode within 1 s;
//   - hostile NRBF streams: nesting, sizes, record limits, ids, references, null runs and the resolve guards;
//   - the PNG reader (round trips through every filter, refusals) and the tile thresholds;
//   - a synthetic run folder of generated PNGs, through the API and the three CLIs: the clock and indicator latencies
//     are recovered exactly, the busy tile is never chosen, and no output holds a path, a frame name or the user name;
//   - the clock mapping, the window rule, the indicator's choice among changes before and after an event, the
//     refusal (exit 2) of input that cannot be measured, and a 1.6.7-like capture that must FAIL.
// Prints one line per failure, the robustness counts and `dett-timing selftest: N/N passed`; exits 1 on any failure.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { crosscheck, CrosscheckError, eventsFromDocument, parseArgs, thresholdsFor } from './crosscheck.mjs';
import { DETT_EVENTS_SCHEMA, DettError, LABVIEW_EPOCH_OFFSET_S, readDettTrace, summarizeDett, timeStampToEpoch } from './dett-events.mjs';
import { crc32, decodePngPixels, frameTiles, FrameTilesError, grayL24, jsCrc32, parsePng, PngError, TileDiffer, TILES_SCHEMA } from './frame-tiles.mjs';
import { decodeNrbf, deref, NrbfError, NrbfRef, resolve } from './nrbf.mjs';
import { median, quantileExclusive, summarize } from './stats.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures', 'dett-1.6.7.det');
const EXPECTED = join(here, 'fixtures', 'dett-1.6.7.expected.json');
const results = [];
const notes = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, detail: error?.stack ?? String(error) });
  }
}

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEq(actual, expected, message) {
  const a = json(actual);
  const e = json(expected);
  if (a !== e) throw new Error(`${message}: got ${a}, expected ${e}`);
}

function assertThrows(fn, Type, code, message) {
  try {
    fn();
  } catch (error) {
    if (error instanceof Type && error.code === code) return error;
    throw new Error(`${message}: threw ${error?.name} ${error?.code ?? ''} ${error?.message ?? ''}`);
  }
  throw new Error(`${message}: did not throw ${code}`);
}

// ---------------------------------------------------------------------------------------------------------------
// A minimal MS-NRBF writer for hostile and synthetic streams.

class NrbfWriter {
  constructor() {
    this.chunks = [];
  }

  u8(...values) {
    this.chunks.push(Buffer.from(values));
    return this;
  }

  i32(v) {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v);
    this.chunks.push(b);
    return this;
  }

  length7(n) {
    const prefix = [];
    let rest = n;
    do {
      let b = rest & 0x7f;
      rest = Math.floor(rest / 128);
      if (rest > 0) b |= 0x80;
      prefix.push(b);
    } while (rest > 0);
    return this.u8(...prefix);
  }

  lps(text) {
    const body = Buffer.from(text, 'utf8');
    this.length7(body.length);
    this.chunks.push(body);
    return this;
  }

  header(rootId) {
    return this.u8(0).i32(rootId).i32(-1).i32(1).i32(0);
  }

  end() {
    return this.u8(11);
  }

  bytes() {
    return Buffer.concat(this.chunks);
  }
}

const DETT_LIBRARY = 'DETT, Version=26.3.0.49249, Culture=neutral, PublicKeyToken=null';
const MESSAGE_CLASS = 'DETT.DataServer.MessageInformation';
const LIST_OF_MESSAGES = `System.Collections.Generic.List\`1[[${MESSAGE_CLASS}, ${DETT_LIBRARY}]]`;

// A DETT-like trace: TraceData -> List`1 -> BinaryArray of MessageInformation structs, the first a full class record
// and the rest ClassWithId records that repeat its (struct, so non-positive) id, then a null run of spare capacity.
function syntheticDett(messages, spare = 3) {
  const w = new NrbfWriter().header(1);
  w.u8(12).i32(2).lps(DETT_LIBRARY);
  w.u8(5).i32(1).lps('DETT.DataServer.TraceData').i32(4).lps('MachineName').lps('IsOverflowed').lps('StartIndex').lps('Messages');
  w.u8(1, 0, 0, 3).u8(1).u8(8).lps(LIST_OF_MESSAGES).i32(2);
  w.u8(6).i32(3).lps('localhost').u8(0).i32(0).u8(9).i32(4);
  w.u8(4).i32(4).lps(LIST_OF_MESSAGES).i32(3).lps('_items').lps('_size').lps('_version');
  w.u8(4, 0, 0).lps(`${MESSAGE_CLASS}[]`).i32(2).u8(8).u8(8);
  w.u8(9).i32(5).i32(messages.length).i32(messages.length);
  w.u8(7).i32(5).u8(0).i32(1).i32(messages.length + spare).u8(4).lps(MESSAGE_CLASS).i32(2);
  messages.forEach((m, k) => {
    if (k === 0) {
      w.u8(5).i32(-5).lps(MESSAGE_CLASS).i32(6);
      for (const name of ['eventType', 'evtSubType', 'threadID', 'callChainID', 'description', 'TimeStamp']) w.lps(name);
      w.u8(0, 0, 0, 0, 1, 0).u8(8, 8, 8, 15, 5).i32(2);
    } else {
      w.u8(1).i32(-5).i32(-5);
    }
    w.i32(m.eventType).i32(0).i32(23).i32(1).u8(6).i32(100 + k).lps('').lps(m.timeStamp);
  });
  if (spare === 1) w.u8(10);
  else if (spare > 1) w.u8(13, spare);
  return w.end().bytes();
}

// ---------------------------------------------------------------------------------------------------------------
// A PNG writer that uses every filter type, with node:zlib deflate and the CRC-32 that frame-tiles.mjs checks with.

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data.buffer, data.byteOffset, data.length).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function filterRow(type, row, prior, bpp) {
  const out = Buffer.alloc(row.length);
  for (let i = 0; i < row.length; i += 1) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prior === null ? 0 : prior[i];
    const c = prior !== null && i >= bpp ? prior[i - bpp] : 0;
    let predicted = 0;
    if (type === 1) predicted = a;
    else if (type === 2) predicted = b;
    else if (type === 3) predicted = (a + b) >> 1;
    else if (type === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (row[i] - predicted) & 0xff;
  }
  return out;
}

function encodePng(width, height, channels, pixels, options = {}) {
  const { filterOf = (y) => y % 5, depth = 8, colorType = channels === 4 ? 6 : 2, interlace = 0, rows = height, filterByte = null } = options;
  const stride = width * channels;
  const parts = [];
  let prior = null;
  for (let y = 0; y < rows; y += 1) {
    const row = y < height ? Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride) : Buffer.alloc(stride);
    const type = filterOf(y);
    parts.push(Buffer.from([filterByte ?? type]), filterRow(type, row, prior, channels));
    prior = row;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.concat(parts))), pngChunk('IEND', Buffer.alloc(0))]);
}

function solidImage(width, height, channels, value) {
  const pixels = new Uint8Array(width * height * channels);
  for (let p = 0; p < width * height; p += 1) {
    pixels.fill(value, p * channels, p * channels + 3);
    if (channels === 4) pixels[p * channels + 3] = 255;
  }
  return pixels;
}

function setPixel(pixels, width, channels, x, y, value, alpha = 255) {
  const at = (y * width + x) * channels;
  pixels[at] = value;
  pixels[at + 1] = value;
  pixels[at + 2] = value;
  if (channels === 4) pixels[at + 3] = alpha;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The fixture.

const fixture = readFileSync(FIXTURE);
const expected = JSON.parse(readFileSync(EXPECTED, 'utf8'));
const eventLines = (events) => events.map((e) => `${e.eventType},${e.evtSubType},${e.threadID},${e.callChainID},${e.timeStamp},${e.epochUs}\n`).join('');

check('fixture: bytes and SHA-256', () => {
  assertEq(fixture.length, expected.bytes, 'fixture size');
  assertEq(createHash('sha256').update(fixture).digest('hex'), expected.sha256, 'fixture SHA-256');
});

check('fixture: decodes to the expected trace', () => {
  const trace = readDettTrace(fixture);
  const summary = summarizeDett(trace);
  for (const key of ['consumedBytes', 'totalBytes', 'rootClass', 'isOverflowed', 'startIndex', 'messageCount', 'countsByEventType',
    'firstTimeStamp', 'lastTimeStamp', 'firstEpochUs', 'lastEpochUs', 'timeOrdered', 'runs']) {
    assertEq(summary[key], expected[key], `summary.${key}`);
  }
  assertEq(summary.consumedBytes, summary.totalBytes, 'consumed bytes = total bytes');
  assertEq(createHash('sha256').update(eventLines(trace.events)).digest('hex'), expected.eventsSha256, 'every event (type, subtype, thread, call chain, TimeStamp, epochUs)');
  const first = trace.events[0];
  assertEq(first.epochMs, Number(timeStampToEpoch(first.timeStamp).epochMsText), 'epochMs is the double nearest the exact milliseconds');
});

check('fixture: MachineName and a full bounded resolve', () => {
  const decoded = decodeNrbf(fixture);
  const root = deref(decoded, new NrbfRef(decoded.rootId));
  assertEq(deref(decoded, root.members.MachineName), expected.machineName, 'MachineName');
  assertEq([...decoded.libraries.values()], [DETT_LIBRARY], 'libraries');
  const tree = resolve(decoded);
  assertEq(tree.$class, 'DETT.DataServer.TraceData', 'resolved root class');
  assertEq(tree.Messages._size, expected.messageCount, 'resolved Messages._size');
  assertEq(tree.Messages._items[187].TimeStamp, expected.lastTimeStamp, 'resolved last message TimeStamp');
});

check('fixture: dett-events CLI --summary prints the expected counts and no names', () => {
  const run = cli('dett-events.mjs', [FIXTURE, '--summary']);
  assertEq(run.status, 0, 'exit code');
  const out = JSON.parse(run.stdout);
  assertEq(out.schema, DETT_EVENTS_SCHEMA, 'schema');
  assertEq(out.countsByEventType, expected.countsByEventType, 'counts');
  assertEq(out.firstEpochUs, expected.firstEpochUs, 'first epochUs');
  assert(!/localhost|Main Application Instance|vi\.lib/i.test(run.stdout), 'the summary must not print machine, application or VI names');
});

// ---------------------------------------------------------------------------------------------------------------
// Robustness: truncation and corruption sweeps.

function sweep(label, inputs) {
  const counts = {};
  let slowestMs = 0;
  for (const bytes of inputs) {
    const started = performance.now();
    let code = 'valid';
    try {
      readDettTrace(bytes);
    } catch (error) {
      if (!(error instanceof NrbfError || error instanceof DettError)) throw new Error(`${label}: an untyped ${error?.name}: ${error?.message}`);
      if (error instanceof NrbfError && error.offset !== null && !(Number.isInteger(error.offset) && error.offset >= 0 && error.offset <= bytes.length)) {
        throw new Error(`${label}: ${error.code} with offset ${error.offset} outside the input`);
      }
      code = error.code;
    }
    const ms = performance.now() - started;
    slowestMs = Math.max(slowestMs, ms);
    if (ms >= 1000) throw new Error(`${label}: one decode took ${Math.round(ms)} ms`);
    counts[code] = (counts[code] ?? 0) + 1;
  }
  notes.push(`${label}: ${inputs.length} inputs, slowest ${slowestMs.toFixed(1)} ms, ${json(Object.fromEntries(Object.entries(counts).sort()))}`);
  return counts;
}

check('robustness: 64 truncations each give a typed error within 1 s', () => {
  const inputs = [];
  for (let k = 0; k < 64; k += 1) inputs.push(fixture.subarray(0, Math.floor((k * fixture.length) / 64)));
  const counts = sweep('truncations', inputs);
  assert(counts.valid === undefined, 'a truncated trace must never decode');
});

check('robustness: 200 seeded single-byte corruptions each give a typed error or a valid decode within 1 s', () => {
  const random = mulberry32(20);
  const inputs = [];
  for (let k = 0; k < 200; k += 1) {
    const copy = Buffer.from(fixture);
    const at = Math.floor(random() * copy.length);
    copy[at] ^= 1 + Math.floor(random() * 255);
    inputs.push(copy);
  }
  sweep('corruptions', inputs);
});

// ---------------------------------------------------------------------------------------------------------------
// Hostile NRBF streams.

function nested(depth) {
  const w = new NrbfWriter().header(1);
  for (let d = 0; d < depth; d += 1) w.u8(4).i32(d + 1).lps('N').i32(1).lps('x').u8(2);
  return w.u8(10).end().bytes();
}

check('nrbf: nesting deeper than 64 is refused without recursion', () => {
  assertThrows(() => decodeNrbf(nested(70)), NrbfError, 'limit-depth', '70 nested classes');
  const fine = decodeNrbf(nested(64));
  assertEq(fine.objects.size, 64, '64 nested classes decode');
  assertThrows(() => resolve(decodeNrbf(nested(70), { maxDepth: 100 })), NrbfError, 'limit-depth', 'resolve of 70 levels');
  assertEq(decodeNrbf(nested(5000), { maxDepth: 6000 }).objects.size, 5000, 'an explicit stack carries 5000 levels');
});

check('nrbf: sizes are bounded before anything is allocated', () => {
  const primitives = new NrbfWriter().header(1).u8(15).i32(1).i32(0x7fffffff).u8(8).bytes();
  assertThrows(() => decodeNrbf(primitives), NrbfError, 'limit-array', 'a 2^31 Int32 array');
  const objects = new NrbfWriter().header(1).u8(16).i32(1).i32(1_000_000).u8(10).bytes();
  assertThrows(() => decodeNrbf(objects), NrbfError, 'limit-array', 'a million-element object array in a few bytes');
  const rank = new NrbfWriter().header(1).u8(7).i32(1).u8(2).i32(3).i32(4096).i32(4096).i32(4096).u8(0).u8(2).bytes();
  assertThrows(() => decodeNrbf(rank), NrbfError, 'limit-array', 'a 4096^3 rectangular array');
  const string = new NrbfWriter().header(1).u8(6).i32(1).length7(2 * 1024 * 1024).bytes();
  assertThrows(() => decodeNrbf(string), NrbfError, 'limit-string', 'a 2 MiB string');
  assertThrows(() => decodeNrbf(fixture, { maxInputBytes: 1024 }), NrbfError, 'limit-input', 'input over the byte limit');
  assertThrows(() => decodeNrbf(fixture, { maxRecords: 100 }), NrbfError, 'limit-records', 'more records than the limit');
  const members = new NrbfWriter().header(1).u8(4).i32(1).lps('C').i32(0x7fffffff).bytes();
  assertThrows(() => decodeNrbf(members), NrbfError, 'limit-members', '2^31 members');
});

check('nrbf: malformed records are typed errors with offsets', () => {
  const err = assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(0x14).bytes()), NrbfError, 'unknown-record-type', 'record type 20');
  assertEq(err.offset, 17, 'offset of the unknown record');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(13, 2).bytes()), NrbfError, 'unexpected-record', 'a null run at the top level');
  assertThrows(() => decodeNrbf(new NrbfWriter().u8(6).bytes()), NrbfError, 'bad-header', 'no header');
  assertThrows(() => decodeNrbf(new NrbfWriter().u8(0).i32(1).i32(-1).i32(2).i32(0).bytes()), NrbfError, 'bad-header', 'version 2.0');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(16).i32(1).i32(3).u8(13, 5).end().bytes()), NrbfError, 'null-run-overflow', '5 nulls for 3 slots');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(2).u8(6).i32(2).lps('a').u8(6).i32(2).lps('b').end().bytes()), NrbfError, 'duplicate-id', 'id 2 twice');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(16).i32(1).i32(1).u8(9).i32(99).end().bytes()), NrbfError, 'dangling-reference', 'a reference to 99');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(7).u8(6).i32(1).lps('a').end().bytes()), NrbfError, 'missing-root', 'root 7 absent');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(1).i32(1).i32(42).bytes()), NrbfError, 'unknown-metadata-id', 'ClassWithId without metadata');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(15).i32(1).i32(1).u8(1).u8(2).end().bytes()), NrbfError, 'bad-boolean', 'a Boolean of 2');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(15).i32(1).i32(1).u8(5).lps('1e5').end().bytes()), NrbfError, 'bad-decimal', 'Decimal 1e5');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(6).i32(1).u8(0x80, 0x80, 0x80, 0x80, 0x10).bytes()), NrbfError, 'bad-lps', 'a 5-byte length over 2^31');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(6).i32(1).u8(2, 0xc3, 0x28).end().bytes()), NrbfError, 'bad-utf8', 'invalid UTF-8');
  assertThrows(() => decodeNrbf(new NrbfWriter().header(1).u8(6).i32(1).lps('abc').bytes()), NrbfError, 'truncated', 'no MessageEnd');
});

check('nrbf: struct ids repeat, primitives decode, method messages parse', () => {
  const decoded = decodeNrbf(syntheticDett([
    { eventType: 25, timeStamp: '3782844810.00025' },
    { eventType: 26, timeStamp: '3782844811.5' },
  ]));
  assertEq([...decoded.objects.keys()].sort((a, b) => a - b), [1, 3, 4, 5, 100, 101], 'positive ids only are registered');
  const w = new NrbfWriter().header(1).u8(15).i32(1).i32(1).u8(13);
  const ticks = Buffer.alloc(8);
  ticks.writeBigUInt64LE((1n << 62n) | 638000000000000000n);
  w.chunks.push(ticks);
  const date = decodeNrbf(w.end().bytes()).objects.get(1).elements[0];
  assertEq(date, { $dateTimeTicks: '638000000000000000', kind: 'Utc' }, 'a DateTime with its kind');
  const bytes = decodeNrbf(new NrbfWriter().header(1).u8(15).i32(1).i32(3).u8(2).u8(1, 2, 255).end().bytes()).objects.get(1).elements;
  assert(bytes instanceof Uint8Array && bytes.length === 3 && bytes[2] === 255, 'a byte array is a Uint8Array copy');
  const call = decodeNrbf(new NrbfWriter().header(0).u8(21).i32(0x11).u8(18).lps('Ping').u8(18).lps('Svc, Lib').end().bytes());
  assertEq([call.messages[0].methodName, call.messages[0].typeName], ['Ping', 'Svc, Lib'], 'a MethodCall');
  const ret = decodeNrbf(new NrbfWriter().header(0).u8(22).i32(0x800).u8(8).i32(42).end().bytes());
  assertEq(ret.messages[0].returnValue, 42, 'a MethodReturn with an inline Int32');
});

check('nrbf: resolve marks cycles and stops a reference DAG that explodes', () => {
  const cycle = decodeNrbf(new NrbfWriter().header(1).u8(2).i32(1).lps('Self').i32(1).lps('self').u8(9).i32(1).end().bytes());
  assertEq(json(resolve(cycle)), json({ $class: 'Self', self: { $cycle: 1 } }), 'a self-reference');
  const w = new NrbfWriter().header(1);
  for (let id = 1; id <= 40; id += 1) w.u8(2).i32(id).lps('Node').i32(2).lps('a').lps('b').u8(9).i32(id + 1).u8(9).i32(id + 1);
  w.u8(2).i32(41).lps('Leaf').i32(0);
  const dag = decodeNrbf(w.end().bytes());
  assertThrows(() => resolve(dag), NrbfError, 'limit-resolve-nodes', '2^40 paths');
});

// ---------------------------------------------------------------------------------------------------------------
// TimeStamps and statistics.

check('timestamps: exact conversion, floor below the epoch, refusals', () => {
  const t = timeStampToEpoch('3879133067.50851536');
  assertEq([t.epochUs, t.epochMsText, t.epochMs], [1796288267508515n, '1796288267508.51536000', 1796288267508.5154], 'the first fixture TimeStamp');
  assertEq(timeStampToEpoch(LABVIEW_EPOCH_OFFSET_S.toString()).epochUs, 0n, 'the Unix epoch');
  const before = timeStampToEpoch('2082844799.9999995');
  assertEq([before.epochUs, before.epochMsText], [-1n, '-0.0005000'], 'half a microsecond before the Unix epoch');
  for (const bad of ['1e5', '-1', '1.', '.5', 'abc', '1'.repeat(30), '', 5]) assertThrows(() => timeStampToEpoch(bad), DettError, 'bad-timestamp', `TimeStamp ${json(bad)}`);
});

check('stats: Python median and exclusive quantiles', () => {
  const s = summarize([10, 1, 9, 2, 8, 3, 7, 4, 6, 5]);
  assertEq([s.count, s.min, s.p5, s.p50, s.p95, s.max], [10, 1, 0.55, 5.5, 10.45, 10], 'statistics over 1..10');
  assertEq(quantileExclusive([1, 2, 3, 4], 19, 20), 4.75, 'p95 of 1..4');
  assertEq(median([3, 1, 2]), 2, 'odd median');
  assertEq(summarize([7]).p95, 7, 'one value');
  assertEq(summarize([]).p50, null, 'no value');
});

// ---------------------------------------------------------------------------------------------------------------
// PNG reader and tile thresholds.

check('png: CRC-32 agrees with the check value and with zlib', () => {
  assertEq(jsCrc32(Buffer.from('123456789')), 0xcbf43926, 'CRC-32 check value');
  if (typeof zlib.crc32 === 'function') assertEq(zlib.crc32(Buffer.from('dett-timing')) >>> 0, jsCrc32(Buffer.from('dett-timing')), 'zlib.crc32');
});

check('png: RGB and RGBA round trips through every filter', () => {
  const random = mulberry32(7);
  for (const channels of [3, 4]) {
    const pixels = new Uint8Array(37 * 23 * channels).map(() => Math.floor(random() * 256));
    const decoded = decodePngPixels(encodePng(37, 23, channels, pixels));
    assertEq([decoded.width, decoded.height, decoded.channels], [37, 23, channels], 'header');
    assert(Buffer.compare(Buffer.from(decoded.pixels), Buffer.from(pixels)) === 0, `${channels}-channel pixels survive filters 0-4`);
  }
  assertEq(grayL24(255, 255, 255), 255, 'white');
  // What Pillow 12's Image.convert('L') gives for each colour.
  for (const [rgb, l] of [[[10, 200, 30], 124], [[128, 64, 200], 99], [[255, 0, 0], 76], [[0, 255, 0], 150], [[0, 0, 255], 29], [[1, 2, 3], 2], [[127, 128, 129], 128]]) {
    assertEq(grayL24(...rgb), l, `Pillow L of (${rgb.join(', ')})`);
  }
});

check('png: refusals are typed', () => {
  const ok = encodePng(4, 4, 3, solidImage(4, 4, 3, 50));
  assertThrows(() => parsePng(Buffer.from('not a png at all')), PngError, 'png-signature', 'not a PNG');
  assertThrows(() => parsePng(encodePng(4, 4, 3, new Uint8Array(96), { depth: 16 })), PngError, 'png-unsupported', '16-bit');
  assertThrows(() => parsePng(encodePng(4, 4, 3, new Uint8Array(48), { colorType: 3 })), PngError, 'png-unsupported', 'palette');
  assertThrows(() => parsePng(encodePng(4, 4, 3, new Uint8Array(48), { interlace: 1 })), PngError, 'png-unsupported', 'interlaced');
  const flipped = Buffer.from(ok);
  flipped[45] ^= 0xff;
  assertThrows(() => parsePng(flipped), PngError, 'png-crc', 'a flipped IDAT byte');
  assertThrows(() => parsePng(ok.subarray(0, ok.length - 20)), PngError, 'png-truncated', 'cut short');
  assertThrows(() => parsePng(ok, { maxPixels: 15 }), PngError, 'png-size', 'over the pixel limit');
  assertThrows(() => decodePngPixels(encodePng(4, 4, 3, solidImage(4, 4, 3, 50), { rows: 5 })), PngError, 'png-data', 'more rows than the header');
  assertThrows(() => decodePngPixels(encodePng(4, 4, 3, solidImage(4, 4, 3, 50), { filterByte: 7 })), PngError, 'png-filter', 'filter type 7');
});

check('tiles: |dL| > 24 on at least 4 pixels of a full tile; alpha and partial tiles ignored', () => {
  const frame = (channels, changes, width = 70, height = 70) => {
    const pixels = solidImage(width, height, channels, 100);
    for (const [x, y, v, alpha] of changes) setPixel(pixels, width, channels, x, y, v, alpha);
    return encodePng(width, height, channels, pixels);
  };
  // Pixels 1..n of row 1, all inside the one full tile [0, 0] of a 70 x 70 frame.
  const run = (n, v, alpha) => Array.from({ length: n }, (_, k) => [1 + k, 1, v, alpha]);
  const base = frame(3, []);
  const differ = new TileDiffer();
  assertEq(differ.push(base), { baseline: true, tiles: [] }, 'the first frame is a baseline');
  assertEq(differ.push(frame(3, run(4, 124))).tiles, [], 'a change of 24 is not a change');
  assertEq(differ.push(base).tiles, [], 'nor is a fall of 24');
  assertEq(differ.push(frame(3, run(3, 125))).tiles, [], '3 pixels changed by 25 do not make a tile');
  differ.push(base);
  assertEq(differ.push(frame(3, run(4, 125))).tiles, [[0, 0]], '4 pixels changed by 25 do');
  assertEq(differ.push(frame(4, run(4, 125))), { baseline: false, tiles: [] }, 'RGB to RGBA is not a size change');
  assertEq(differ.push(frame(4, [...run(4, 125, 0), [65, 65, 0], [66, 66, 0], [67, 67, 0], [68, 68, 0]])).tiles, [], 'alpha and the partial edge are ignored');
  assertEq(differ.push(base).tiles, [[0, 0]], 'a fall of 25 on 4 pixels is a change');
  assertEq(differ.push(frame(3, [], 128, 64)), { baseline: true, tiles: [] }, 'a size change starts a new baseline');
  assertEq(differ.sizeChanges, 1, 'one size change');
});

// ---------------------------------------------------------------------------------------------------------------
// The synthetic run.

const WIDTH = 200;
const HEIGHT = 136;
const FRAMES = 400;
const START_MS = 1700000000000.25;
const START_TEN_MICROS = 170000000000025n; // START_MS in units of 10 us
const range = (n) => Array.from({ length: n }, (_, k) => k);
const eventRel = range(10).map((k) => 10000 + 1500 * k + 100 * (k % 3));
const FEATURES = [
  { name: 'clock', tile: [0, 0], at: range(FRAMES).filter((i) => i >= 10 && i % 10 === 0) },
  { name: 'indicator', tile: [0, 1], at: eventRel.map((e) => (e + 100) / 100) },
  { name: 'busy', tile: [0, 2], at: range(FRAMES).filter((i) => i >= 1) },
  { name: 'wide-spread', tile: [1, 0], at: range(39).map((s) => 10 * (s + 1) + ((7 * (s + 1)) % 8)) },
  { name: 'eight-of-ten', tile: [1, 1], at: eventRel.slice(0, 8).map((e) => (e + 200) / 100) },
  { name: 'sparse', tile: [1, 2], at: [30, 31, 300] },
];

function timeStampFor(relMs) {
  const text = (START_TEN_MICROS + BigInt(relMs) * 100n + LABVIEW_EPOCH_OFFSET_S * 100000n).toString();
  return `${text.slice(0, -5)}.${text.slice(-5)}`;
}

function syntheticMessages() {
  const messages = [];
  for (const e of eventRel) {
    messages.push({ eventType: 25, timeStamp: timeStampFor(e - 400) });
    messages.push({ eventType: 27, timeStamp: timeStampFor(e - 300) });
    messages.push({ eventType: 28, timeStamp: timeStampFor(e - 200) });
    messages.push({ eventType: 26, timeStamp: timeStampFor(e) });
  }
  return messages;
}

function writeSyntheticRun(dir) {
  const state = new Map(FEATURES.map((f) => [f.name, 0]));
  const sets = new Map(FEATURES.map((f) => [f.name, new Set(f.at)]));
  const expectedTiles = [];
  const frames = [];
  for (let i = 0; i < FRAMES; i += 1) {
    const channels = i % 7 === 3 ? 3 : 4;
    const pixels = solidImage(WIDTH, HEIGHT, channels, 100);
    const changed = [];
    for (const f of FEATURES) {
      if (sets.get(f.name).has(i)) {
        state.set(f.name, state.get(f.name) ^ 1);
        changed.push(f.tile);
      }
      const value = state.get(f.name) ? 160 : 60;
      for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) setPixel(pixels, WIDTH, channels, f.tile[1] * 64 + 8 + x, f.tile[0] * 64 + 8 + y, value);
    }
    if (channels === 4) for (let y = 40; y < 48; y += 1) for (let x = 40; x < 48; x += 1) setPixel(pixels, WIDTH, channels, x, y, 100, i % 2 === 0 ? 255 : 0);
    const band = i % 2 === 0 ? 20 : 220;
    for (let y = 0; y < HEIGHT; y += 1) for (let x = 192; x < WIDTH; x += 1) setPixel(pixels, WIDTH, channels, x, y, band);
    for (let y = 128; y < HEIGHT; y += 1) for (let x = 0; x < WIDTH; x += 1) setPixel(pixels, WIDTH, channels, x, y, band);
    writeFileSync(join(dir, `frame-${i + 1}.png`), encodePng(WIDTH, HEIGHT, channels, pixels, { filterOf: (y) => (y + i) % 5 }));
    frames.push({ tMs: 50 + 100 * i, image: `frame-${i + 1}.png` });
    expectedTiles.push(i === 0 ? [] : changed.sort((a, b) => a[0] - b[0] || a[1] - b[1]));
  }
  frames.push({ tMs: 40000.5, image: null });
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({ startMs: START_MS, fps: 10, frames }));
  writeFileSync(join(dir, 'capture-meta.json'), JSON.stringify({ framesPerSecond: 99, frameClock: 'recorder' }));
  writeFileSync(join(dir, 'synthetic.det'), syntheticDett(syntheticMessages()));
  return expectedTiles;
}

function cli(script, args) {
  const run = spawnSync(process.execPath, [join(here, script), ...args], { encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

// Every key of expected, recursively, holds the same value in actual; actual may hold more (fields added later).
function assertKeeps(actual, expected, message) {
  if (expected === null || typeof expected !== 'object') {
    assertEq(actual, expected, message);
    return;
  }
  if (Array.isArray(expected)) {
    assert(Array.isArray(actual) && actual.length === expected.length, `${message}: got ${json(actual)}, expected ${expected.length} items`);
    expected.forEach((value, i) => assertKeeps(actual[i], value, `${message}[${i}]`));
    return;
  }
  assert(actual !== null && typeof actual === 'object', `${message}: not an object`);
  for (const [key, value] of Object.entries(expected)) assertKeeps(actual[key], value, `${message}.${key}`);
}

// The synthetic run's verdict and candidates before #193: the chosen tiles and every measured value must not move.
const SYNTHETIC_VERDICT = {
  schema: 'labview-benchmark-actor/dett-timing-verdict@1', verdict: 'PASS', reasons: [], fps: 10, fpsSource: 'fps', frameClock: 'recorder',
  thresholds: { frameIntervalMs: 100, clockP50Ms: 100, clockP95Ms: 160, indicatorP95Ms: 250 },
  capture: { frames: 400, framesInWindow: 400, framesUsed: 399, windowMs: null, spanMs: 39900, tileRows: 2, tileCols: 3, sizeChanges: 0 },
  events: { total: 40, byType: { 25: 10, 26: 10, 27: 10, 28: 10 }, runClose: 10, runCloseInFrames: 10 },
  clock: {
    selection: 'auto',
    autoTiles: [[0, 0]],
    tiles: [{
      tile: [0, 0], changes: 39, changesPerSecond: 0.977, matched: 39, expected: 39, coverage: 1,
      minMs: 50.25, p5Ms: 50.25, p50Ms: 50.25, p95Ms: 50.25, maxMs: 50.25, spreadMs: 0,
      everyChange: { count: 39, minMs: 50.25, p50Ms: 50.25, p95Ms: 50.25, maxMs: 50.25 }, meetsRule: true, pass: true,
    }],
    pass: true,
  },
  indicator: {
    selection: 'auto', autoTile: [0, 1], tile: [0, 1], changes: 10, matched: 10, expected: 10, nearEventShare: 1,
    minMs: 150, p5Ms: 150, p50Ms: 150, p95Ms: 150, maxMs: 150, spreadMs: 0, pass: true,
  },
};
const SYNTHETIC_CLOCK_CANDIDATES = [
  { tile: [0, 0], changes: 39, changesPerSecond: 0.977, coverage: 1, spreadMs: 0, p50Ms: 50.25, meetsRule: true },
  { tile: [0, 2], changes: 399, changesPerSecond: 10, coverage: 1, spreadMs: 0, p50Ms: -149.75, meetsRule: false },
  { tile: [1, 0], changes: 39, changesPerSecond: 0.977, coverage: 1, spreadMs: 700, p50Ms: 450.25, meetsRule: false },
  { tile: [0, 1], changes: 10, changesPerSecond: 0.251, coverage: 0.256, spreadMs: 1035, p50Ms: 350.25, meetsRule: false },
  { tile: [1, 1], changes: 8, changesPerSecond: 0.201, coverage: 0.205, spreadMs: 1065, p50Ms: 250.25, meetsRule: false },
  { tile: [1, 2], changes: 3, changesPerSecond: 0.075, coverage: 0.051, spreadMs: 0, p50Ms: 50.25, meetsRule: false },
];
const SYNTHETIC_INDICATOR_CANDIDATES = [
  { tile: [0, 1], changes: 10, matched: 10, expected: 10, nearEventShare: 1, spreadMs: 0, p50Ms: 150, meetsRule: true },
  { tile: [0, 2], changes: 399, matched: 10, expected: 10, nearEventShare: 0.326, spreadMs: 0, p50Ms: 50, meetsRule: false },
  { tile: [1, 1], changes: 8, matched: 8, expected: 10, nearEventShare: 1, spreadMs: 0, p50Ms: 250, meetsRule: false },
  { tile: [0, 0], changes: 39, matched: 10, expected: 10, nearEventShare: 0.333, spreadMs: 945, p50Ms: 500, meetsRule: false },
  { tile: [1, 0], changes: 39, matched: 10, expected: 10, nearEventShare: 0.41, spreadMs: 990, p50Ms: 550, meetsRule: false },
  { tile: [1, 2], changes: 3, matched: 0, expected: 10, nearEventShare: 0, spreadMs: null, p50Ms: null, meetsRule: false },
];

let userName = null;
try {
  userName = userInfo().username;
} catch {
  userName = null;
}

function assertNoLeak(text, dir, label) {
  const variants = (p) => [p, JSON.stringify(p).slice(1, -1)];
  for (const p of [dir, tmpdir(), homedir()]) for (const v of variants(p)) assert(!text.includes(v), `${label}: output holds a path`);
  assert(!/frame-\d+\.png/.test(text), `${label}: output holds a frame name`);
  if (userName !== null && userName.length >= 4) {
    assert(!new RegExp(`\\b${userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text), `${label}: output holds the user name`);
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'dett-timing-'));
try {
  const runDir = join(scratch, 'run');
  mkdirSync(runDir);
  const expectedTiles = writeSyntheticRun(runDir);
  let doc = null;

  check('synthetic run: the tile pass finds exactly the changed tiles of every frame', () => {
    doc = frameTiles(runDir);
    assertEq(doc.schema, TILES_SCHEMA, 'schema');
    assertEq([doc.fps, doc.fpsSource, doc.frameClock], [10, 'fps', 'recorder'], 'frame-rate setting and clock');
    assertEq([doc.width, doc.height, doc.tileRows, doc.tileCols], [WIDTH, HEIGHT, 2, 3], 'grid');
    assertEq([doc.framesListed, doc.framesDecoded, doc.framesMissing, doc.framesWithoutImage, doc.framesOutOfOrder, doc.sizeChanges], [400, 400, 0, 1, 0, 0], 'counts');
    assertEq([doc.deliveredFps, doc.frameIntervalMs], [10.012, { min: 50.5, p50: 100, p95: 100, max: 100 }], 'the delivered rate over every listed frame time, also without an image (#170)');
    assertEq(doc.frames.map((f) => f.tMs), range(FRAMES).map((i) => 50 + 100 * i), 'frames in number order, not text order');
    doc.frames.forEach((f, i) => assertEq(f.tiles, expectedTiles[i], `frame ${i} tiles`));
    assert(!json(doc).includes('frame-'), 'the tiles document names no frame');
  });

  check('synthetic run: latencies are recovered exactly and the busy tile is never chosen', () => {
    const events = readDettTrace(readFileSync(join(runDir, 'synthetic.det'))).events;
    assertEq(events.length, 40, 'synthetic events');
    const v = crosscheck(doc, events);
    assertEq(v.verdict, 'PASS', `verdict (${v.reasons.join('; ')})`);
    assertEq(v.clock.autoTiles, [[0, 0]], 'the clock tile');
    const clock = v.clock.tiles[0];
    assertEq([clock.matched, clock.expected, clock.minMs, clock.p50Ms, clock.p95Ms, clock.maxMs], [39, 39, 50.25, 50.25, 50.25, 50.25], 'clock latency');
    assertEq([clock.everyChange.count, clock.everyChange.p50Ms], [39, 50.25], 'clock every-change phase');
    assertEq(v.indicator.autoTile, [0, 1], 'the indicator tile');
    assertEq([v.indicator.matched, v.indicator.expected, v.indicator.minMs, v.indicator.p50Ms, v.indicator.maxMs, v.indicator.nearEventShare], [10, 10, 150, 150, 150, 1], 'indicator latency');
    assertEq(v.thresholds, { basis: 'delivered', frameIntervalMs: 100, clockP50Ms: 100, clockP95Ms: 160, indicatorP95Ms: 250 }, 'thresholds at the delivered 100 ms interval, which the 10 fps setting gives too');
    assertEq([v.capture.deliveredFps, v.capture.frameIntervalMs, v.warnings], [10, { min: 100, p50: 100, p95: 100, max: 100 }, []], 'the delivered rate meets the setting: no warning');
    const busy = v.candidates.indicator.find((c) => c.tile[0] === 0 && c.tile[1] === 2);
    assert(busy !== undefined && busy.meetsRule === false && busy.nearEventShare < 0.8, 'the busy tile fails the 80 % rule');
    assertEq(v.candidates.clock.filter((c) => c.meetsRule).map((c) => c.tile), [[0, 0]], 'only the clock meets the clock rule');
    const spread = v.candidates.clock.find((c) => c.tile[0] === 1 && c.tile[1] === 0);
    assert(spread.coverage === 1 && spread.spreadMs > 500 && !spread.meetsRule, 'a 1 Hz tile with a wide spread is left out by the spread rule alone');
    const eight = v.candidates.indicator.find((c) => c.tile[0] === 1 && c.tile[1] === 1);
    assert(eight.matched === 8 && !eight.meetsRule, 'a tile matching 8 of 10 events is left out');
  });

  check('synthetic run: the chosen tiles and every measured value are unchanged; only the candidates differ (#193)', () => {
    const v = crosscheck(doc, readDettTrace(readFileSync(join(runDir, 'synthetic.det'))).events);
    assertKeeps(v, SYNTHETIC_VERDICT, 'the synthetic verdict');
    assertEq(v.candidates.clock, SYNTHETIC_CLOCK_CANDIDATES, 'the clock candidates');
    assertEq(v.candidates.indicator.map((c) => c.tile), [[0, 1], [1, 0], [0, 2], [1, 1], [1, 2]], 'the indicator candidates: the chosen tile first, the others by matched share, no clock tile');
    for (const c of v.candidates.indicator) {
      assertEq(c, SYNTHETIC_INDICATOR_CANDIDATES.find((b) => b.tile[0] === c.tile[0] && b.tile[1] === c.tile[1]), `indicator candidate ${c.tile}`);
    }
  });

  check('synthetic run: the CLIs agree and print no path, frame name or user name', () => {
    const tilesPath = join(scratch, 'tiles.json');
    const tiles = cli('frame-tiles.mjs', [runDir, '--out', tilesPath]);
    assertEq(tiles.status, 0, `frame-tiles exit (${tiles.stdout}${tiles.stderr})`);
    const summary = JSON.parse(tiles.stdout);
    assert(summary.frames === undefined && summary.startMs === undefined, 'the summary has no per-frame data or start time');
    assertEq([summary.framesDecoded, summary.framesWithChanges, summary.tilesThatChanged], [400, 399, 6], 'summary counts');
    assertEq(JSON.parse(readFileSync(tilesPath, 'utf8')), doc, 'the written document equals the API result');
    const events = cli('dett-events.mjs', [join(runDir, 'synthetic.det')]);
    assertEq(events.status, 0, 'dett-events exit');
    const eventsPath = join(scratch, 'events.json');
    writeFileSync(eventsPath, events.stdout);
    assertEq(eventsFromDocument(JSON.parse(events.stdout)).length, 40, 'events document');
    const auto = cli('crosscheck.mjs', ['--tiles', tilesPath, '--events', eventsPath]);
    assertEq(auto.status, 0, `crosscheck exit (${auto.stdout})`);
    assertEq(JSON.parse(auto.stdout).indicator.tile, [0, 1], 'crosscheck --events indicator');
    const override = cli('crosscheck.mjs', ['--tiles', tilesPath, '--det', join(runDir, 'synthetic.det'), '--indicator-tile', '0,2', '--clock-tile', '0,0']);
    const o = JSON.parse(override.stdout);
    assertEq([override.status, o.indicator.selection, o.indicator.tile, o.indicator.autoTile, o.indicator.p50Ms], [0, 'override', [0, 2], [0, 1], 50], 'an override is used, and auto still reports its own choice');
    const outside = cli('crosscheck.mjs', ['--tiles', tilesPath, '--det', join(runDir, 'synthetic.det'), '--clock-tile', '9,9']);
    assertEq([outside.status, JSON.parse(outside.stdout).error.code], [2, 'bad-tile'], 'a tile outside the grid');
    const usage = cli('crosscheck.mjs', ['--tiles', tilesPath]);
    assertEq([usage.status, JSON.parse(usage.stdout).error.code], [2, 'usage'], 'usage error');
    const emptyDir = join(scratch, 'empty');
    mkdirSync(emptyDir);
    const missing = cli('frame-tiles.mjs', [emptyDir]);
    assertEq([missing.status, JSON.parse(missing.stdout).error.code], [1, 'read-failed'], 'a folder without a capture index');
    const noTrace = cli('dett-events.mjs', [join(scratch, 'absent.det')]);
    assertEq([noTrace.status, JSON.parse(noTrace.stdout).error.code], [1, 'read-failed'], 'an absent trace');
    for (const [label, run] of Object.entries({ tiles, events, auto, override, outside, usage, missing, noTrace })) {
      assertNoLeak(run.stdout + run.stderr, scratch, label);
    }
  });

  check('synthetic run: a missing frame is a gap, not a pair', () => {
    const gapDir = join(scratch, 'gap');
    mkdirSync(gapDir);
    for (const n of [1, 3]) writeFileSync(join(gapDir, `frame-${n}.png`), encodePng(64, 64, 3, solidImage(64, 64, 3, n * 50)));
    writeFileSync(join(gapDir, 'capture.json'), JSON.stringify({ startMs: 0, captureMaxFps: 12, frames: [1, 2, 3].map((n) => ({ tMs: n * 100, image: `frame-${n}.png` })) }));
    const gap = frameTiles(gapDir);
    assertEq([gap.framesMissing, gap.fpsSource, gap.frames.map((f) => f.baseline === true)], [1, 'captureMaxFps', [true, true]], 'the frame after a gap is a baseline');
    writeFileSync(join(gapDir, 'frame-3.png'), Buffer.from('garbage'));
    assertThrows(() => frameTiles(gapDir), FrameTilesError, 'bad-frame', 'a corrupt PNG stops the pass');
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------------------------
// The clock mapping, the window rule, the indicator's choice, refusals and a 1.6.7-like capture.

function tilesDoc(frames, fps = 12) {
  return { schema: TILES_SCHEMA, startMs: 0, fps, fpsSource: 'fps', frameClock: null, tileRows: 33, tileCols: 90, sizeChanges: 0, frames };
}

// A capture that PASSes at 12 fps: frames every 100 ms, the clock tile [18, 89] changing clockPhase ms into every
// second and the indicator tile [6, 65] indicatorLag ms after each run-close event (null: never); extra adds
// [tMs, tile] changes.
function measurable({ spanMs = 20000, clockPhase = 50, events = [3000, 6000, 9000, 12000, 15000], indicatorLag = 150, extra = [] } = {}) {
  const byTime = new Map();
  const at = (tMs, tile = null) => {
    if (!byTime.has(tMs)) byTime.set(tMs, { tMs, tiles: [] });
    if (tile !== null) byTime.get(tMs).tiles.push(tile);
  };
  for (let t = 0; t <= spanMs; t += 100) at(t);
  if (clockPhase !== null) for (let t = clockPhase; t <= spanMs; t += 1000) at(t, [18, 89]);
  if (indicatorLag !== null) for (const e of events) at(e + indicatorLag, [6, 65]);
  for (const [tMs, tile] of extra) at(tMs, tile);
  return { doc: tilesDoc([...byTime.values()].sort((a, b) => a.tMs - b.tMs)), events: events.map((epochMs) => ({ eventType: 26, epochMs })) };
}

const lvTimeStamp = (epochMs) => `${LABVIEW_EPOCH_OFFSET_S + BigInt(Math.floor(epochMs / 1000))}.${String(epochMs % 1000).padStart(3, '0')}`;

// The crosscheck CLI over a tiles document and events (whole epoch ms), through --events.
function crosscheckCli(doc, events, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dett-timing-'));
  try {
    writeFileSync(join(dir, 'tiles.json'), JSON.stringify(doc));
    const eventsDoc = { schema: DETT_EVENTS_SCHEMA, events: events.map((e) => ({ eventType: e.eventType, timeStamp: lvTimeStamp(e.epochMs) })) };
    writeFileSync(join(dir, 'events.json'), JSON.stringify(eventsDoc));
    const run = cli('crosscheck.mjs', ['--tiles', join(dir, 'tiles.json'), '--events', join(dir, 'events.json'), ...args]);
    assertNoLeak(run.stdout + run.stderr, dir, 'crosscheck');
    return { status: run.status, out: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

check('crosscheck: phase 900 is a latency of -100 ms; every-change keeps 900', () => {
  const { doc, events } = measurable({ clockPhase: 900 });
  const v = crosscheck(doc, events);
  const clock = v.clock.tiles[0];
  assertEq([v.verdict, v.clock.autoTiles, clock.p50Ms, clock.everyChange.p50Ms, clock.pass], ['PASS', [[18, 89]], -100, 900, true], 'mapped latency');
  assertEq(crosscheckCli(doc, events).status, 0, 'the CLI exits 0 for PASS');
});

check('crosscheck: the window keeps only pairs inside it; baselines never count', () => {
  const { doc, events } = measurable();
  const inside = doc.frames.filter((f) => f.tMs >= 2000 && f.tMs <= 18000).length;
  const v = crosscheck(doc, events, { windowMs: [2000, 18000] });
  assertEq([v.verdict, v.capture.framesInWindow, v.capture.framesUsed], ['PASS', inside, inside - 1], 'the first frame in the window has no pair');
  doc.frames.find((f) => f.tMs === 10000).baseline = true;
  assertEq(crosscheck(doc, events, { windowMs: [2000, 18000] }).capture.framesUsed, inside - 2, 'a baseline is not a pair');
  assertEq(thresholdsFor(0), null, 'no thresholds without a frame rate');
  assertThrows(() => parseArgs(['--tiles', 'x', '--det', 'y', '--window-ms', '9,1']), CrosscheckError, 'usage', 'a window that ends before it starts');
  assertThrows(() => crosscheck({ ...doc, schema: 'other' }, events), CrosscheckError, 'bad-tiles', 'not a tiles document');
});

check('crosscheck: an event whose window holds only earlier changes takes the first of them', () => {
  const { doc, events } = measurable({ events: [5000], indicatorLag: null, extra: [[4750, [6, 65]], [4960, [6, 65]]] });
  const v = crosscheck(doc, events, { clockTiles: [[18, 89]], indicatorTile: [6, 65] });
  assertEq([v.indicator.matched, v.indicator.expected, v.indicator.minMs, v.indicator.maxMs], [1, 1, -250, -250], 'the change at -250 ms, not the one at -40 ms');
});

check('crosscheck: the first change at or after the event wins over earlier ones', () => {
  const extra = [4750, 4960, 5120, 5400].map((tMs) => [tMs, [6, 65]]);
  const { doc, events } = measurable({ events: [5000], indicatorLag: null, extra });
  const v = crosscheck(doc, events, { clockTiles: [[18, 89]], indicatorTile: [6, 65] });
  assertEq([v.indicator.matched, v.indicator.minMs, v.indicator.maxMs], [1, 120, 120], 'the change at +120 ms');
});

check('crosscheck: no frame-rate setting is refused (exit 2) and points at --fps', () => {
  const { doc, events } = measurable();
  doc.fps = null;
  const error = assertThrows(() => crosscheck(doc, events), CrosscheckError, 'no-frame-rate', 'no frame-rate setting');
  assert(error.message.includes('--fps n'), `the remedy: ${error.message}`);
  assertEq(crosscheck(doc, events, { fps: 12 }).verdict, 'PASS', '--fps supplies the setting');
  const run = crosscheckCli(doc, events);
  assertEq([run.status, run.out.error.code], [2, 'no-frame-rate'], 'the CLI refuses it');
});

check('crosscheck: no pair of consecutive frames, also inside --window-ms, is refused (exit 2)', () => {
  const { doc, events } = measurable();
  assertThrows(() => crosscheck({ ...doc, frames: doc.frames.slice(0, 1) }, events), CrosscheckError, 'no-frame-pairs', 'a single frame');
  const baselines = { ...doc, frames: doc.frames.map((f) => ({ ...f, baseline: true })) };
  assertThrows(() => crosscheck(baselines, events), CrosscheckError, 'no-frame-pairs', 'only baselines');
  const error = assertThrows(() => crosscheck(doc, events, { windowMs: [5000, 5040] }), CrosscheckError, 'no-frame-pairs', 'a window with one frame');
  assert(error.message.includes('--window-ms 5000,5040') && error.message.includes('widen the window'), `the remedy: ${error.message}`);
  const run = crosscheckCli(doc, events, ['--window-ms', '5010,5040']);
  assertEq([run.status, run.out.error.code], [2, 'no-frame-pairs'], 'the CLI refuses a window without a frame');
});

check('crosscheck: no clock or indicator tile meeting the selection rule is refused (exit 2) and points at the overrides', () => {
  const noClock = measurable({ clockPhase: null });
  const clockError = assertThrows(() => crosscheck(noClock.doc, noClock.events), CrosscheckError, 'no-tile', 'no clock tile');
  assert(clockError.message.includes('--clock-tile r,c') && !clockError.message.includes('--indicator-tile'), `the clock remedy: ${clockError.message}`);
  const noIndicator = measurable({ indicatorLag: null });
  const indicatorError = assertThrows(() => crosscheck(noIndicator.doc, noIndicator.events), CrosscheckError, 'no-tile', 'no indicator tile');
  assert(indicatorError.message.includes('--indicator-tile r,c') && !indicatorError.message.includes('--clock-tile'), `the indicator remedy: ${indicatorError.message}`);
  const run = crosscheckCli(noIndicator.doc, noIndicator.events);
  assertEq([run.status, run.out.error.code, run.out.candidates.clock[0].tile], [2, 'no-tile', [18, 89]], 'the CLI refuses it and lists the candidates');
  const v = crosscheck(noIndicator.doc, noIndicator.events, { indicatorTile: [6, 65] });
  assertEq([v.verdict, v.indicator.matched, v.reasons], ['FAIL', 0, ['indicator tile 6,65: no run-close event matched']], 'an override tile is measured');
});

const TEN_EVENTS = [2000, 3500, 5000, 6500, 8000, 9500, 11000, 12500, 14000, 15500];

check('crosscheck: no-tile candidates list the tile matching 90 % of the events first and no clock tile (#193)', () => {
  // [3, 3] matches one event (a spread of 0); [4, 4] matches 9 of 10 at a spread above 0 and has 14 of its 20 changes
  // near an event (0.7, under the 80 % rule); the clock tile [18, 89] matches every event at a near-event share of 0.5.
  const extra = [[TEN_EVENTS[0] + 200, [3, 3]]];
  TEN_EVENTS.slice(0, 9).forEach((e, k) => extra.push([e + 100 + 10 * k, [4, 4]]));
  TEN_EVENTS.slice(0, 5).forEach((e) => extra.push([e + 600, [4, 4]]));
  TEN_EVENTS.slice(0, 6).forEach((e) => extra.push([e + 1100, [4, 4]]));
  const { doc, events } = measurable({ events: TEN_EVENTS, indicatorLag: null, extra });
  const error = assertThrows(() => crosscheck(doc, events), CrosscheckError, 'no-tile', 'no indicator tile');
  const listed = error.candidates.indicator;
  assertEq(listed.map((c) => c.tile), [[4, 4], [3, 3]], 'the 90 % tile first, then the single-match tile, and no clock tile');
  assertEq([listed[0].matched, listed[0].expected, listed[0].nearEventShare, listed[0].meetsRule], [9, 10, 0.7, false], 'the 90 % tile');
  assert(listed[0].spreadMs > 0 && listed[1].spreadMs === 0, 'the single-match tile has the smaller spread');
  assertEq(error.candidates.clock[0].tile, [18, 89], 'the clock tile is still a clock candidate');
  const passed = assertThrows(() => crosscheck(doc, events, { clockTiles: [[3, 3]] }), CrosscheckError, 'no-tile', 'a --clock-tile override');
  assertEq(passed.candidates.indicator.map((c) => c.tile), [[4, 4]], 'a tile passed with --clock-tile is not an indicator candidate');
  const run = crosscheckCli(doc, events);
  assertEq([run.status, run.out.error.code, run.out.candidates.indicator[0].tile], [2, 'no-tile', [4, 4]], 'the CLI lists the same candidates');
});

// The strip [2, 80] to [5, 80] changes 120 ms after each event ([5, 80] misses the last one); the VI's indicator [6, 65]
// changes 150 ms after it. Ranked by tile, the strip comes first.
function stripCapture(rows) {
  const extra = [];
  rows.forEach((r, k) => TEN_EVENTS.forEach((e, i) => {
    if (k < 3 || i < 9) extra.push([e + 120, [r, 80]]);
  }));
  return measurable({ events: TEN_EVENTS, extra });
}

check('crosscheck: an indicator choice in a strip of 4 tiles that change together is refused as ambiguous-indicator (#193)', () => {
  const { doc, events } = stripCapture([2, 3, 4, 5]);
  const error = assertThrows(() => crosscheck(doc, events), CrosscheckError, 'ambiguous-indicator', 'a strip of 4');
  assert(error.message.includes('strip of 4 tiles, 2,80 to 5,80') && error.message.includes("--indicator-tile r,c on the VI's indicator"), `the remedy: ${error.message}`);
  assertEq(error.candidates.indicator.slice(0, 5).map((c) => c.tile), [[2, 80], [3, 80], [4, 80], [6, 65], [5, 80]], 'the candidates');
  const v = crosscheck(doc, events, { indicatorTile: [6, 65] });
  assertEq([v.verdict, v.indicator.tile, v.indicator.p50Ms], ['PASS', [6, 65], 150], 'an --indicator-tile override is measured');
  const three = stripCapture([2, 3, 4]);
  assertEq(crosscheck(three.doc, three.events).indicator.autoTile, [2, 80], 'a strip of 3 is not refused');
  const across = measurable({ events: TEN_EVENTS, extra: [20, 21, 22, 23].flatMap((c) => TEN_EVENTS.map((e) => [e + 120, [1, c]])) });
  assertThrows(() => crosscheck(across.doc, across.events), CrosscheckError, 'ambiguous-indicator', 'a strip along a row');
  const run = crosscheckCli(doc, events);
  assertEq([run.status, run.out.error.code, run.out.candidates.indicator[0].tile], [2, 'ambiguous-indicator', [2, 80]], 'the CLI refuses it (exit 2)');
});

// [2, 80] to [5, 80] change 120 ms after each of the 10 events; ownExtra[r] more changes 300 ms after the first events.
function strip4WithExtras(ownExtra) {
  const extra = [2, 3, 4, 5].flatMap((r) => TEN_EVENTS.map((e) => [e + 120, [r, 80]]));
  for (const [r, n] of Object.entries(ownExtra)) TEN_EVENTS.slice(0, n).forEach((e) => extra.push([e + 300, [Number(r), 80]]));
  return measurable({ events: TEN_EVENTS, extra });
}

check("crosscheck: the strip share is over each neighbour's own changes, so the choice's extra changes do not hide a strip (#193)", () => {
  // The choice [2, 80] has 2 changes more than its neighbours (12), and each neighbour shares all 10 of its own.
  const busy = strip4WithExtras({ 2: 2 });
  const error = assertThrows(() => crosscheck(busy.doc, busy.events), CrosscheckError, 'ambiguous-indicator', 'a choice with 2 extra changes');
  assert(error.message.includes('strip of 4 tiles, 2,80 to 5,80'), `the strip: ${error.message}`);
  // [3, 80] has 3 changes of its own, so it shares 10 of its 13 (under 90 %) and breaks the strip next to the choice;
  // [4, 80] and [5, 80] beyond it are only 2. It still meets the indicator rule, so the share alone breaks the strip.
  const broken = strip4WithExtras({ 3: 3 });
  const v = crosscheck(broken.doc, broken.events);
  assertEq([v.indicator.selection, v.indicator.autoTile, v.indicator.tile], ['auto', [2, 80], [2, 80]], 'the choice is accepted');
  const neighbour = v.candidates.indicator.find((c) => c.tile[0] === 3 && c.tile[1] === 80);
  assertEq([neighbour.changes, neighbour.meetsRule], [13, true], 'the neighbour with its own changes meets the indicator rule');
});

check('crosscheck: frames without a whole second or a run-close event inside them are refused (exit 2)', () => {
  const { doc, events } = measurable();
  const short = { ...doc, frames: doc.frames.filter((f) => f.tMs <= 1500) };
  assertThrows(() => crosscheck(short, events), CrosscheckError, 'no-whole-second', 'frames spanning 1.5 s');
  const elsewhere = measurable({ events: [30000], indicatorLag: null });
  const error = assertThrows(() => crosscheck(elsewhere.doc, elsewhere.events), CrosscheckError, 'no-events', 'a trace of another run');
  assert(error.message.includes('the trace holds 1') && error.message.includes('check that DETT traced this capture'), `the remedy: ${error.message}`);
  assertThrows(() => crosscheck(doc, []), CrosscheckError, 'no-events', 'no event at all');
  const run = crosscheckCli(doc, [], ['--clock-tile', '18,89', '--indicator-tile', '6,65']);
  assertEq([run.status, run.out.error.code], [2, 'no-events'], 'overrides cannot measure without events');
});

check('crosscheck: a 1.6.7-like capture (clock +540 ms, indicator +600 ms) FAILs at a 12 fps setting', () => {
  const events = readDettTrace(fixture).events;
  const closes = events.filter((e) => e.eventType === 26);
  const startMs = Math.floor(closes[0].epochMs / 1000) * 1000 - 100000;
  const endRel = closes[closes.length - 1].epochMs - startMs + 5000;
  const frames = [];
  for (let t = 0; t <= endRel; t += 100) frames.push({ tMs: t, tiles: [] });
  for (let s = 1; s * 1000 + 540 <= endRel; s += 1) frames.push({ tMs: s * 1000 + 540, tiles: [[18, 89]] });
  for (const e of closes) frames.push({ tMs: e.epochMs - startMs + 600, tiles: [[6, 65]] });
  frames.sort((a, b) => a.tMs - b.tMs);
  const v = crosscheck({ ...tilesDoc(frames), startMs }, events);
  assertEq([v.verdict, v.clock.autoTiles, v.indicator.autoTile], ['FAIL', [[18, 89]], [6, 65]], 'verdict and tiles');
  assertEq([v.indicator.matched, v.indicator.expected, v.events.runClose], [47, 47, 47], 'indicator counts');
  assert(Math.abs(v.indicator.p95Ms - 600) < 0.001 && Math.abs(v.clock.tiles[0].p50Ms - 540) < 0.001, 'latencies');
  assert(v.reasons.some((r) => r.includes('p50 540 ms > 100 ms')) && v.reasons.some((r) => r.includes('> 250 ms')), `reasons: ${v.reasons.join('; ')}`);
  // The measured values are those before #193; the frames are 100 ms apart, so since #170 the limits are 160 and 250 ms.
  assertKeeps(v, {
    verdict: 'FAIL',
    reasons: ['clock tile 18,89: p50 540 ms > 100 ms', 'clock tile 18,89: p95 540 ms > 160 ms', 'indicator tile 6,65: p95 600 ms > 250 ms'],
    thresholds: { basis: 'delivered', frameIntervalMs: 100, clockP50Ms: 100, clockP95Ms: 160, indicatorP95Ms: 250 },
    capture: { frames: 1807, framesInWindow: 1807, framesUsed: 1806, windowMs: null, spanMs: 160000 },
    events: { total: 188, runClose: 47, runCloseInFrames: 47 },
    clock: { autoTiles: [[18, 89]], tiles: [{ changes: 159, changesPerSecond: 0.994, matched: 159, expected: 159, coverage: 1, p5Ms: 540, p95Ms: 540, spreadMs: 0, pass: false }] },
    indicator: { autoTile: [6, 65], changes: 47, nearEventShare: 1, minMs: 600, p50Ms: 600, maxMs: 600, spreadMs: 0, pass: false },
  }, 'the 1.6.7-like verdict before #193');
  assertEq(v.candidates.indicator.map((c) => c.tile), [[6, 65]], 'the clock tile is not an indicator candidate');
});

// Frames every intervalMs from 0 to spanMs; the clock tile [18, 89] changes on the first frame of each second and the
// indicator [6, 65] on the first frame at or after each run-close event.
function spacedCapture(intervalMs, fps = 12, spanMs = 20000, events = [3000, 6000, 9000, 12000, 15000]) {
  const frames = [];
  for (let k = 0; k * intervalMs <= spanMs; k += 1) frames.push({ tMs: k * intervalMs, tiles: [] });
  const firstAtOrAfter = (t) => frames.find((f) => f.tMs >= t);
  for (let s = 1; s * 1000 <= spanMs; s += 1) firstAtOrAfter(s * 1000)?.tiles.push([18, 89]);
  for (const e of events) firstAtOrAfter(e).tiles.push([6, 65]);
  return { doc: tilesDoc(frames, fps), events: events.map((epochMs) => ({ eventType: 26, epochMs })) };
}

check('crosscheck: frames 117 ms apart at a 12 fps setting give about 8.5 delivered fps, one warning and thresholds on the delivered interval (#170)', () => {
  const { doc, events } = spacedCapture(117);
  const v = crosscheck(doc, events);
  assertEq([v.verdict, v.fps, v.capture.deliveredFps], ['PASS', 12, 8.547], 'the verdict and both rates');
  assertEq(v.capture.frameIntervalMs, { min: 117, p50: 117, p95: 117, max: 117 }, 'the delivered frame intervals');
  assertEq(v.thresholds, { basis: 'delivered', frameIntervalMs: 117, clockP50Ms: 100, clockP95Ms: 177, indicatorP95Ms: 267 }, 'the thresholds at the delivered p50 interval');
  assertEq(v.warnings.length, 1, `one warning: ${json(v.warnings)}`);
  assert(v.warnings[0].includes('8.547 fps') && v.warnings[0].includes('p50 117 ms') && v.warnings[0].includes('12 fps setting'), `the warning: ${v.warnings[0]}`);
  const windowed = crosscheck(doc, events, { windowMs: [2000, 18000] });
  assertEq([windowed.capture.deliveredFps, windowed.capture.frameIntervalMs.p50, windowed.thresholds.clockP95Ms, windowed.warnings.length], [8.547, 117, 177, 1], 'inside --window-ms');
  const run = crosscheckCli(doc, events);
  assertEq([run.status, run.out.capture.deliveredFps, run.out.thresholds.basis, run.out.thresholds.indicatorP95Ms, run.out.warnings.length], [0, 8.547, 'delivered', 267, 1], 'the CLI prints both rates, the delivered thresholds and the warning');
});

check("crosscheck: frames 83.333 ms apart at a 12 fps setting give the setting's limits on the delivered basis and no warning (#170)", () => {
  const { doc, events } = spacedCapture(83.333);
  const v = crosscheck(doc, events);
  assertEq([v.verdict, v.capture.deliveredFps, v.capture.frameIntervalMs.p50, v.warnings], ['PASS', 12, 83.333, []], 'the verdict, the delivered rate and no warning');
  assertEq(v.thresholds, { basis: 'delivered', frameIntervalMs: 83.333, clockP50Ms: 100, clockP95Ms: 143.333, indicatorP95Ms: 233.333 }, 'the same limits as the setting');
  const ten = crosscheck(spacedCapture(100).doc, events);
  assertEq([ten.capture.frameIntervalMs.p50, ten.thresholds.clockP95Ms, ten.warnings], [100, 160, []], 'a p50 interval of exactly 1.2 times the setting gives no warning');
  const near = crosscheck(spacedCapture(95).doc, events);
  assertEq([near.capture.frameIntervalMs.p50, near.thresholds.clockP95Ms, near.warnings], [95, 155, []], 'a p50 interval under 1.2 times the setting gives no warning');
});

check('crosscheck: frames listed out of time order give the frame intervals in time order (#170)', () => {
  const swapped = spacedCapture(100);
  const { frames } = swapped.doc;
  [frames[52].tMs, frames[53].tMs] = [frames[53].tMs, frames[52].tMs];
  const v = crosscheck(swapped.doc, swapped.events);
  assertEq([v.capture.deliveredFps, v.capture.frameIntervalMs], [10, { min: 100, p50: 100, p95: 100, max: 100 }], 'two adjacent timestamps swapped');
  assertEq(v.thresholds, { basis: 'delivered', frameIntervalMs: 100, clockP50Ms: 100, clockP95Ms: 160, indicatorP95Ms: 250 }, 'the thresholds at the delivered p50 interval');
  const reversed = spacedCapture(100);
  reversed.doc.frames.reverse();
  const back = crosscheck(reversed.doc, reversed.events);
  assertEq([back.capture.frameIntervalMs, back.thresholds.basis, back.thresholds.clockP95Ms], [{ min: 100, p50: 100, p95: 100, max: 100 }, 'delivered', 160], 'frames listed backwards');
});

// A capture shaped like the 3.0.0 stage 6 one at its 12 fps setting: in each second s, 8 frames 112.6 ms apart, the
// first latencies[s] ms into the second, where the clock tile [18, 89] changes; the indicator [6, 65] changes on the
// first frame at or after each run-close event.
function shapedCapture(latencies, events = [3400, 6400, 9400, 12400, 15400]) {
  const frames = [];
  latencies.forEach((latency, s) => {
    for (let j = 0; j < 8; j += 1) frames.push({ tMs: s * 1000 + latency + j * 112.6, tiles: j === 0 ? [[18, 89]] : [] });
  });
  for (const e of events) frames.find((f) => f.tMs >= e).tiles.push([6, 65]);
  return { doc: tilesDoc(frames), events: events.map((epochMs) => ({ eventType: 26, epochMs })) };
}

// Clock latencies of 28 to 88 ms in seconds 1 to 16 and top in seconds 17 to 19, so that the clock p95 is top.
const shapedLatencies = (top) => range(20).map((s) => (s >= 17 ? top : 24 + 4 * s));

check('crosscheck: a capture shaped like 3.0.0 (frame interval p50 112.6 ms, clock p95 144.911 ms) PASSes on the delivered basis (#170)', () => {
  const { doc, events } = shapedCapture(shapedLatencies(144.911));
  const v = crosscheck(doc, events);
  assertEq([v.verdict, v.reasons, v.clock.autoTiles, v.indicator.autoTile], ['PASS', [], [[18, 89]], [6, 65]], 'verdict and tiles');
  assertEq([v.capture.frameIntervalMs.p50, v.clock.tiles[0].p50Ms, v.clock.tiles[0].p95Ms], [112.6, 64, 144.911], 'the frame interval p50 and the clock latency');
  assertEq(v.thresholds, { basis: 'delivered', frameIntervalMs: 112.6, clockP50Ms: 100, clockP95Ms: 172.6, indicatorP95Ms: 262.6 }, 'the thresholds at the delivered p50 interval');
  assert(v.clock.tiles[0].p95Ms > thresholdsFor(12).clockP95Ms, 'the same clock p95 is above the 12 fps setting limit of 143.333 ms, the 3.0.0 FAIL');
  assertEq(v.warnings.length, 1, `the 1.2 times warning: ${json(v.warnings)}`);
  assert(v.warnings[0].includes('p50 112.6 ms') && v.warnings[0].includes('12 fps setting'), `the warning: ${v.warnings[0]}`);
});

check('crosscheck: the same capture with a clock p95 above the delivered p50 + 60 ms FAILs (#170)', () => {
  const { doc, events } = shapedCapture(shapedLatencies(173));
  const v = crosscheck(doc, events);
  assertEq([v.verdict, v.reasons, v.thresholds.basis, v.thresholds.clockP95Ms], ['FAIL', ['clock tile 18,89: p95 173 ms > 172.6 ms'], 'delivered', 172.6], 'verdict and reason');
  assertEq([v.clock.pass, v.indicator.pass], [false, true], 'only the clock fails');
  assertEq(crosscheckCli(doc, events).status, 1, 'the CLI exits 1 for FAIL');
});

check('crosscheck: with fewer than 2 frame intervals the thresholds fall back to the setting with a warning (#170)', () => {
  // A single frame is refused before any threshold applies, so the smallest capture that reaches a verdict with fewer
  // than 2 intervals has 2 frames (one interval); its tiles are passed as overrides and match nothing.
  const frames = [{ tMs: 0, tiles: [] }, { tMs: 3000, tiles: [[18, 89], [6, 65]] }];
  const events = [{ eventType: 26, epochMs: 1500 }];
  assertThrows(() => crosscheck(tilesDoc(frames.slice(0, 1)), events), CrosscheckError, 'no-frame-pairs', 'a 1-frame capture');
  const v = crosscheck(tilesDoc(frames), events, { clockTiles: [[18, 89]], indicatorTile: [6, 65] });
  assertEq([v.verdict, v.capture.frameIntervalMs, v.capture.deliveredFps], ['FAIL', { min: 3000, p50: 3000, p95: 3000, max: 3000 }, 0.333], 'the verdict and the one interval');
  assertEq(v.thresholds, { basis: 'setting', frameIntervalMs: 83.333, clockP50Ms: 100, clockP95Ms: 143.333, indicatorP95Ms: 233.333 }, 'the thresholds at the setting');
  const fallback = v.warnings.filter((w) => w.includes('1 frame interval') && w.includes('12 fps setting'));
  assertEq(fallback.length, 1, `the fallback warning: ${json(v.warnings)}`);
  const run = crosscheckCli(tilesDoc(frames), events, ['--clock-tile', '18,89', '--indicator-tile', '6,65']);
  assertEq([run.status, run.out.thresholds.basis, run.out.warnings.length], [1, 'setting', v.warnings.length], 'the CLI states the basis and the warning');
  // Every frame time listed twice: in time order the intervals alternate 0 and 100 ms, and the zeros are the majority.
  const doubled = spacedCapture(100);
  doubled.doc.frames = doubled.doc.frames.flatMap((frame) => [frame, { tMs: frame.tMs, tiles: [] }]);
  const twice = crosscheck(doubled.doc, doubled.events);
  assertEq([twice.capture.frameIntervalMs, twice.thresholds.basis, twice.thresholds.clockP95Ms], [{ min: 0, p50: 0, p95: 100, max: 100 }, 'setting', 143.333], 'duplicate frame times give no delivered interval');
  assert(twice.warnings.some((w) => w.includes('p50 is 0 ms, not above 0')), `the warning: ${json(twice.warnings)}`);
});

const failed = results.filter((r) => !r.ok);
for (const r of failed) process.stdout.write(`FAIL ${r.name}\n${r.detail}\n`);
for (const note of notes) process.stdout.write(`${note}\n`);
process.stdout.write(`dett-timing selftest: ${results.length - failed.length}/${results.length} passed\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
