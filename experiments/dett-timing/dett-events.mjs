// dett-events.mjs: the event list of a DETT trace (.det), read with the structural NRBF reader, #20.
//
//   node experiments/dett-timing/dett-events.mjs <trace.det> [--summary]
//
// Prints JSON on stdout: every message's eventType, evtSubType, threadID, callChainID and TimeStamp, with the
// TimeStamp (decimal seconds since 1904-01-01 UTC) converted exactly to Unix microseconds (a decimal string) and to
// Unix milliseconds (the nearest double). --summary prints counts, the first and last time and the run pattern
// instead. It never prints the trace's machine name, application name, call chains, data spaces or descriptions,
// and never a path. A refusal prints { error: { code, offset, message } } and exits 1; a usage error exits 2.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { decodeNrbf, deref, NrbfError, NrbfRef } from './nrbf.mjs';

export const DETT_EVENTS_SCHEMA = 'labview-benchmark-actor/dett-events@1';
export const LABVIEW_EPOCH_OFFSET_S = 2082844800n; // 1904-01-01 to 1970-01-01, in seconds
// One benchmark run in DETT: 25, 27 and 28 as it starts, 26 when the VI closes (#19 Stage 6 measures from 26).
export const RUN_EVENT_TYPES = Object.freeze([25, 27, 28, 26]);
export const RUN_CLOSE_EVENT_TYPE = 26;

const TRACE_CLASS = 'DETT.DataServer.TraceData';
const MESSAGE_CLASS = 'DETT.DataServer.MessageInformation';
const LIST_CLASS = 'System.Collections.Generic.List`1';
const TIMESTAMP_TEXT = /^(\d{1,29})(?:\.(\d{1,28}))?$/;
const INTEGER_FIELDS = Object.freeze(['eventType', 'evtSubType', 'threadID', 'callChainID']);

export class DettError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'DettError';
    this.code = code;
    this.offset = null;
  }
}

/**
 * Convert a DETT TimeStamp, decimal seconds since 1904-01-01 UTC, exactly. epochUs is floor(microseconds) as a
 * BigInt, epochMsText the exact decimal milliseconds, and epochMs the double nearest to it (what
 * float((Decimal(ts) - 2082844800) * 1000) gives in Python).
 */
export function timeStampToEpoch(text) {
  const match = typeof text === 'string' ? TIMESTAMP_TEXT.exec(text) : null;
  if (match === null) throw new DettError('bad-timestamp', 'a TimeStamp that is not unsigned decimal seconds');
  const fraction = match[2] ?? '';
  const scale = 10n ** BigInt(fraction.length);
  const unixScaled = BigInt(match[1] + fraction) - LABVIEW_EPOCH_OFFSET_S * scale;
  const micro = unixScaled * 1_000_000n;
  let epochUs = micro / scale;
  if (micro % scale !== 0n && micro < 0n) epochUs -= 1n;
  const milli = unixScaled * 1000n;
  const negative = milli < 0n;
  const digits = (negative ? -milli : milli).toString().padStart(fraction.length + 1, '0');
  const whole = digits.slice(0, digits.length - fraction.length);
  const epochMsText = `${negative ? '-' : ''}${whole}${fraction.length > 0 ? `.${digits.slice(whole.length)}` : ''}`;
  return { epochUs, epochMsText, epochMs: Number(epochMsText) };
}

function classNode(decoded, value) {
  const node = deref(decoded, value);
  return node !== null && typeof node === 'object' && node.kind === 'class' ? node : null;
}

/** Decode a .det trace and return its events in stream order. Throws NrbfError or DettError. */
export function readDettTrace(bytes, limits) {
  const decoded = decodeNrbf(bytes, limits);
  const root = classNode(decoded, new NrbfRef(decoded.rootId));
  if (root === null || root.className !== TRACE_CLASS) throw new DettError('not-a-trace', `the root object is not a ${TRACE_CLASS}`);
  const list = classNode(decoded, root.members.Messages);
  if (list === null || !list.className.startsWith(LIST_CLASS)) throw new DettError('bad-messages', 'Messages is not a List');
  const items = deref(decoded, list.members._items);
  const size = list.members._size;
  if (items === null || typeof items !== 'object' || items.kind !== 'array' || !Array.isArray(items.elements)) {
    throw new DettError('bad-messages', 'Messages._items is not an object array');
  }
  if (!Number.isInteger(size) || size < 0 || size > items.elements.length) {
    throw new DettError('bad-messages', `Messages._size is not a count within the ${items.elements.length} slots`);
  }
  // Slots from _size on are spare capacity (default structs or nulls) and are not messages.
  const events = [];
  for (let index = 0; index < size; index += 1) {
    const item = classNode(decoded, items.elements[index]);
    if (item === null || item.className !== MESSAGE_CLASS) throw new DettError('bad-message', `message ${index} is not a ${MESSAGE_CLASS}`);
    const m = item.members;
    for (const field of INTEGER_FIELDS) {
      if (!Number.isInteger(m[field])) throw new DettError('bad-message', `message ${index} has no integer ${field}`);
    }
    const timeStamp = deref(decoded, m.TimeStamp);
    let time;
    try {
      time = timeStampToEpoch(timeStamp);
    } catch (error) {
      if (error instanceof DettError) throw new DettError('bad-message', `message ${index} has no valid TimeStamp`);
      throw error;
    }
    events.push({
      index,
      eventType: m.eventType,
      evtSubType: m.evtSubType,
      threadID: m.threadID,
      callChainID: m.callChainID,
      timeStamp,
      epochUs: time.epochUs,
      epochMs: time.epochMs,
    });
  }
  return {
    consumedBytes: decoded.consumedBytes,
    totalBytes: decoded.totalBytes,
    recordCount: decoded.recordCount,
    rootClass: root.className,
    isOverflowed: typeof root.members.IsOverflowed === 'boolean' ? root.members.IsOverflowed : null,
    startIndex: Number.isInteger(root.members.StartIndex) ? root.members.StartIndex : null,
    messageCount: size,
    events,
  };
}

/** Counts, first and last times, and how many complete 25, 27, 28, 26 runs the stream order holds. */
export function summarizeDett(trace) {
  const counts = new Map();
  for (const event of trace.events) counts.set(event.eventType, (counts.get(event.eventType) ?? 0) + 1);
  const countsByEventType = {};
  for (const type of [...counts.keys()].sort((a, b) => a - b)) countsByEventType[type] = counts.get(type);
  const events = trace.events;
  let timeOrdered = true;
  for (let k = 1; k < events.length; k += 1) if (events[k].epochUs < events[k - 1].epochUs) timeOrdered = false;
  let complete = 0;
  let strayEvents = 0;
  let otherEvents = 0;
  for (let k = 0; k < events.length;) {
    if (RUN_EVENT_TYPES.every((type, j) => events[k + j]?.eventType === type)) {
      complete += 1;
      k += RUN_EVENT_TYPES.length;
      continue;
    }
    if (RUN_EVENT_TYPES.includes(events[k].eventType)) strayEvents += 1;
    else otherEvents += 1;
    k += 1;
  }
  const first = events[0];
  const last = events[events.length - 1];
  return {
    consumedBytes: trace.consumedBytes,
    totalBytes: trace.totalBytes,
    recordCount: trace.recordCount,
    rootClass: trace.rootClass,
    isOverflowed: trace.isOverflowed,
    startIndex: trace.startIndex,
    messageCount: trace.messageCount,
    countsByEventType,
    firstTimeStamp: first?.timeStamp ?? null,
    lastTimeStamp: last?.timeStamp ?? null,
    firstEpochUs: first === undefined ? null : first.epochUs.toString(),
    lastEpochUs: last === undefined ? null : last.epochUs.toString(),
    timeOrdered,
    runs: { pattern: [...RUN_EVENT_TYPES], complete, strayEvents, otherEvents },
  };
}

/** The JSON form of a refusal: code, byte offset (or null) and message, never a path. */
export function errorJson(error) {
  if (error instanceof NrbfError || error instanceof DettError) return { code: error.code, offset: error.offset, message: error.message };
  return { code: 'internal', offset: null, message: error?.name ?? 'Error' };
}

function main(argv) {
  const files = argv.filter((a) => !a.startsWith('--'));
  const flags = argv.filter((a) => a.startsWith('--'));
  if (files.length !== 1 || flags.some((f) => f !== '--summary')) {
    process.stderr.write('usage: node dett-events.mjs <trace.det> [--summary]\n');
    return 2;
  }
  let bytes;
  try {
    bytes = readFileSync(files[0]);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: { code: 'read-failed', offset: null, message: `read-failed: ${error?.code ?? 'error'}` } })}\n`);
    return 1;
  }
  try {
    const trace = readDettTrace(bytes);
    const body = flags.includes('--summary')
      ? summarizeDett(trace)
      : {
        consumedBytes: trace.consumedBytes,
        totalBytes: trace.totalBytes,
        recordCount: trace.recordCount,
        rootClass: trace.rootClass,
        isOverflowed: trace.isOverflowed,
        startIndex: trace.startIndex,
        messageCount: trace.messageCount,
        events: trace.events.map((e) => ({ ...e, epochUs: e.epochUs.toString() })),
      };
    process.stdout.write(`${JSON.stringify({ schema: DETT_EVENTS_SCHEMA, ...body }, null, 1)}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: errorJson(error) })}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
