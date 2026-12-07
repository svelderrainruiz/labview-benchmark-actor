// crosscheck.mjs: #19's Stage 6 verdict from a tiles document and a DETT trace, #20.
//
//   node experiments/dett-timing/crosscheck.mjs --tiles tiles.json (--det trace.det | --events events.json)
//        [--clock-tile r,c]... [--indicator-tile r,c] [--fps n] [--window-ms from,to]
//
// Both clocks are the capturing host's system clock (UTC): a frame's time is startMs + tMs, an event's time its
// DETT TimeStamp. Two measures, each on 64-px tiles that frame-tiles.mjs found changed:
//
//   Taskbar clock (seconds shown). A change's latency is (startMs + tMs) mod 1000, mapped into (-200, +800] ms,
//   and only the first change of each whole second counts. Tiles are chosen automatically when they change 0.8 to
//   1.5 times a second, in at least 90 % of the whole seconds, with a latency spread (p95 - p5) of at most 500 ms;
//   --clock-tile (repeatable) overrides the choice. everyChange also gives the hand-run prototype's statistic behind
//   #19's 1.6.7 rows: the unmapped phase of every change.
//
//   Indicator. For each DETT run-close event (26) the latency is that of the first change within [-300, +1000] ms,
//   the first non-negative one when there is one. The tile chosen automatically matches at least 90 % of the events,
//   has at least 80 % of its own changes within that window of an event (which leaves out busy tiles), and has the
//   smallest latency spread; --indicator-tile overrides the choice. The choice is refused as ambiguous when it lies in
//   a strip of 4 or more adjacent tiles in one row or column that meet the rule and change together with it (each
//   shares at least 90 % of its own change times with it), as a trace tool's scrolling event list does.
//
// Only whole seconds and events whose whole window lies inside the frames are expected. #19's thresholds are
// evaluated at a frame interval: clock p50 <= 100 ms and p95 <= frame interval + 60 ms, indicator p95 <= frame
// interval + 150 ms. --window-ms from,to keeps only the frames with tMs in [from, to], and only pairs of consecutive
// frames both inside it, as the prototype did.
//
// The recorder may deliver fewer frames than its frame-rate setting (captureMaxFps in 2.0.0, fps in 1.6.7; --fps
// overrides), #170. capture.deliveredFps is (frames - 1) x 1000 / span of the frames inside the window, and
// capture.frameIntervalMs the { min, p50, p95, max } of the intervals between consecutive ones in time order (the
// frames may be listed out of order; the change detection keeps their listed order). The frame interval of the
// thresholds is the delivered p50 interval when there are at least 2 intervals and their p50 is above 0, which it is
// not when most frames share a time (thresholds.basis "delivered"); otherwise it is the setting's 1000 / fps
// (thresholds.basis "setting"), and warnings says why. When the delivered p50 interval is more than 1.2 times the
// setting's, warnings also says so; no warning changes the verdict.
//
// Prints one JSON verdict of aggregates (no per-frame data, absolute times or paths) and exits 0 for PASS and 1 for
// a measured FAIL. It exits 2 and prints { error: { code, offset, message } } for a usage error and for input it
// refuses or cannot measure, the message naming the cause and the remedy: no frame-rate setting (no-frame-rate),
// no pair of consecutive frames, also inside --window-ms (no-frame-pairs), no whole second (no-whole-second) or
// run-close event (no-events) inside the frames, or no clock or indicator tile chosen (no-tile, which points at
// --clock-tile and --indicator-tile and also prints the closest candidates), or an indicator choice in a strip of
// tiles that change together (ambiguous-indicator, which points at --indicator-tile and prints the candidates). The
// indicator candidates rank the tiles that meet the rule as the choice does and the others by the share of events
// matched, then the near-event share, then the spread; they leave out the tiles that meet the clock rule and those
// passed with --clock-tile.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DETT_EVENTS_SCHEMA, DettError, errorJson, readDettTrace, RUN_CLOSE_EVENT_TYPE, timeStampToEpoch } from './dett-events.mjs';
import { TILES_SCHEMA } from './frame-tiles.mjs';
import { NrbfError } from './nrbf.mjs';
import { summarize } from './stats.mjs';

export const VERDICT_SCHEMA = 'labview-benchmark-actor/dett-timing-verdict@1';
export const CLOCK_LATENCY_MS = Object.freeze({ above: -200, atMost: 800 });
export const INDICATOR_WINDOW_MS = Object.freeze({ from: -300, to: 1000 });
export const CLOCK_RULE = Object.freeze({ minChangesPerSecond: 0.8, maxChangesPerSecond: 1.5, minCoverage: 0.9, maxSpreadMs: 500 });
export const INDICATOR_RULE = Object.freeze({ minMatchedShare: 0.9, minNearEventShare: 0.8 });
export const STRIP_RULE = Object.freeze({ minTiles: 4, minSharedShare: 0.9 });
export const DELIVERED_INTERVAL_WARN_RATIO = 1.2;
export const MIN_DELIVERED_INTERVALS = 2;
const CANDIDATES_SHOWN = 10;

export class CrosscheckError extends Error {
  constructor(code, detail, candidates = null) {
    super(`${code}: ${detail}`);
    this.name = 'CrosscheckError';
    this.code = code;
    this.offset = null;
    this.candidates = candidates;
  }
}

/** #19's Stage 6 thresholds at a frame interval in ms, or null without a usable one. */
export function thresholdsAt(frameIntervalMs) {
  if (typeof frameIntervalMs !== 'number' || !Number.isFinite(frameIntervalMs) || frameIntervalMs <= 0) return null;
  return { frameIntervalMs, clockP50Ms: 100, clockP95Ms: frameIntervalMs + 60, indicatorP95Ms: frameIntervalMs + 150 };
}

/** #19's Stage 6 thresholds at a frame-rate setting, or null without a usable one. */
export function thresholdsFor(fps) {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) return null;
  return thresholdsAt(1000 / fps);
}

function round3(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

function isCount(v) {
  return Number.isInteger(v) && v >= 0;
}

function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function validateTiles(doc) {
  const bad = (detail) => new CrosscheckError('bad-tiles', detail);
  if (doc === null || typeof doc !== 'object' || doc.schema !== TILES_SCHEMA) throw bad(`not a ${TILES_SCHEMA} document`);
  if (typeof doc.startMs !== 'number' || !Number.isFinite(doc.startMs)) throw bad('no finite startMs');
  if (!isCount(doc.tileRows) || !isCount(doc.tileCols)) throw bad('no tile grid');
  if (doc.fps !== null && doc.fps !== undefined && typeof doc.fps !== 'number') throw bad('fps is not a number');
  if (!Array.isArray(doc.frames)) throw bad('no frames list');
  doc.frames.forEach((frame, i) => {
    if (frame === null || typeof frame !== 'object' || typeof frame.tMs !== 'number' || !Number.isFinite(frame.tMs)) throw bad(`frame ${i} has no finite tMs`);
    if (!Array.isArray(frame.tiles)) throw bad(`frame ${i} has no tiles list`);
    for (const tile of frame.tiles) {
      if (!Array.isArray(tile) || tile.length !== 2 || !isCount(tile[0]) || !isCount(tile[1]) || tile[0] >= doc.tileRows || tile[1] >= doc.tileCols) {
        throw bad(`frame ${i} has a tile outside the grid`);
      }
    }
  });
}

/** The run-close events of a decoded trace or a dett-events document, as { eventType, epochMs }. */
export function eventsFromDocument(doc) {
  if (doc === null || typeof doc !== 'object' || doc.schema !== DETT_EVENTS_SCHEMA || !Array.isArray(doc.events)) {
    throw new CrosscheckError('bad-events', `not a ${DETT_EVENTS_SCHEMA} document with events`);
  }
  return doc.events.map((event, i) => {
    if (event === null || typeof event !== 'object' || !Number.isInteger(event.eventType)) throw new CrosscheckError('bad-events', `event ${i} has no integer eventType`);
    let time;
    try {
      time = timeStampToEpoch(event.timeStamp);
    } catch {
      throw new CrosscheckError('bad-events', `event ${i} has no valid timeStamp`);
    }
    return { eventType: event.eventType, epochMs: time.epochMs };
  });
}

// The whole seconds expected of a clock: those in which a change at any latency in (-200, +800] would fall inside
// the frames.
function wholeSeconds(startMs, firstT, lastT) {
  const first = Math.ceil((startMs + firstT - CLOCK_LATENCY_MS.above) / 1000);
  const last = Math.floor((startMs + lastT - CLOCK_LATENCY_MS.atMost) / 1000);
  return { first, last, count: Math.max(0, last - first + 1) };
}

// The taskbar-clock measure of one tile's change times (ascending, ms since startMs).
function clockMetrics(times, startMs, firstT, lastT) {
  const phases = [];
  const firstBySecond = new Map();
  for (const t of times) {
    const a = startMs + t;
    let phase = a % 1000;
    if (phase < 0) phase += 1000;
    phases.push(phase);
    const latency = phase > CLOCK_LATENCY_MS.atMost ? phase - 1000 : phase;
    const second = Math.round((a - latency) / 1000);
    if (!firstBySecond.has(second)) firstBySecond.set(second, latency);
  }
  const seconds = wholeSeconds(startMs, firstT, lastT);
  const expected = seconds.count;
  const latencies = [];
  for (const [second, latency] of firstBySecond) if (second >= seconds.first && second <= seconds.last) latencies.push(latency);
  const stats = summarize(latencies);
  const durationS = (lastT - firstT) / 1000;
  const changesPerSecond = durationS > 0 ? times.length / durationS : null;
  const coverage = expected > 0 ? latencies.length / expected : 0;
  const meetsRule = changesPerSecond !== null
    && changesPerSecond >= CLOCK_RULE.minChangesPerSecond && changesPerSecond <= CLOCK_RULE.maxChangesPerSecond
    && coverage >= CLOCK_RULE.minCoverage && stats.spread !== null && stats.spread <= CLOCK_RULE.maxSpreadMs;
  return { changes: times.length, changesPerSecond, matched: latencies.length, expected, coverage, stats, everyChange: summarize(phases), meetsRule };
}

// The indicator measure of one tile's change times against the expected run-close events (both ascending, ms
// since startMs); nearEventShare looks at every run-close event.
function indicatorMetrics(times, expectedEvents, allEvents) {
  const { from, to } = INDICATOR_WINDOW_MS;
  const latencies = [];
  for (const e of expectedEvents) {
    let best = null;
    for (let i = lowerBound(times, e + from - 1); i < times.length; i += 1) {
      const v = times[i] - e;
      if (v < from) continue;
      if (v > to) break;
      if (v >= 0) {
        best = v;
        break;
      }
      if (best === null) best = v;
    }
    if (best !== null) latencies.push(best);
  }
  let near = 0;
  for (const t of times) {
    for (let j = lowerBound(allEvents, t - to - 1); j < allEvents.length; j += 1) {
      const v = t - allEvents[j];
      if (v > to) continue;
      if (v >= from) near += 1;
      break;
    }
  }
  const stats = summarize(latencies);
  const matchedShare = expectedEvents.length > 0 ? latencies.length / expectedEvents.length : 0;
  const nearEventShare = times.length > 0 ? near / times.length : 0;
  const meetsRule = matchedShare >= INDICATOR_RULE.minMatchedShare && nearEventShare >= INDICATOR_RULE.minNearEventShare && stats.spread !== null;
  return { changes: times.length, matched: latencies.length, expected: expectedEvents.length, matchedShare, nearEventShare, stats, meetsRule };
}

const tileKey = (tile) => `${tile[0]},${tile[1]}`;
const byTile = (a, b) => a.tile[0] - b.tile[0] || a.tile[1] - b.tile[1];
const nullsLast = (a, b) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : a - b);

// The share of a neighbour's change times that the choice also holds: those shared, over the neighbour's own count
// (both lists ascending); 0 for a neighbour with no change.
function neighbourShare(choice, neighbour) {
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < choice.length && j < neighbour.length) {
    if (choice[i] === neighbour[j]) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (choice[i] < neighbour[j]) i += 1;
    else j += 1;
  }
  return neighbour.length > 0 ? shared / neighbour.length : 0;
}

// The strip through tile, in its row or its column, of adjacent tiles that meet the indicator rule (qualifying, a set
// of tile keys) and change together with it; null when it is shorter than STRIP_RULE.minTiles.
function indicatorStrip(tile, qualifying, timesOf) {
  const own = timesOf(tile);
  const together = (t) => t[0] >= 0 && t[1] >= 0 && qualifying.has(tileKey(t)) && neighbourShare(own, timesOf(t)) >= STRIP_RULE.minSharedShare;
  for (const [dr, dc] of [[1, 0], [0, 1]]) {
    const strip = [tile];
    for (let t = [tile[0] - dr, tile[1] - dc]; together(t); t = [t[0] - dr, t[1] - dc]) strip.unshift(t);
    for (let t = [tile[0] + dr, tile[1] + dc]; together(t); t = [t[0] + dr, t[1] + dc]) strip.push(t);
    if (strip.length >= STRIP_RULE.minTiles) return strip;
  }
  return null;
}

function statsJson(stats) {
  return { minMs: round3(stats.min), p5Ms: round3(stats.p5), p50Ms: round3(stats.p50), p95Ms: round3(stats.p95), maxMs: round3(stats.max), spreadMs: round3(stats.spread) };
}

function clockJson(tile, m, thresholds) {
  const pass = m.matched > 0 && m.stats.p50 <= thresholds.clockP50Ms && m.stats.p95 <= thresholds.clockP95Ms;
  return {
    tile,
    changes: m.changes,
    changesPerSecond: round3(m.changesPerSecond),
    matched: m.matched,
    expected: m.expected,
    coverage: round3(m.coverage),
    ...statsJson(m.stats),
    everyChange: { count: m.everyChange.count, minMs: round3(m.everyChange.min), p50Ms: round3(m.everyChange.p50), p95Ms: round3(m.everyChange.p95), maxMs: round3(m.everyChange.max) },
    meetsRule: m.meetsRule,
    pass,
  };
}

/**
 * The Stage 6 verdict. tilesDoc is a frame-tiles.mjs document, events a list of { eventType, epochMs }.
 * Options: fps (overrides the document's setting), windowMs [from, to], clockTiles [[r, c], ...], indicatorTile [r, c].
 * Throws a CrosscheckError for input it refuses or cannot measure (see the header).
 */
export function crosscheck(tilesDoc, events, { fps = null, windowMs = null, clockTiles = null, indicatorTile = null } = {}) {
  validateTiles(tilesDoc);
  for (const tile of [...(clockTiles ?? []), ...(indicatorTile === null ? [] : [indicatorTile])]) {
    if (tile[0] >= tilesDoc.tileRows || tile[1] >= tilesDoc.tileCols) {
      throw new CrosscheckError('bad-tile', `tile ${tileKey(tile)} is outside the ${tilesDoc.tileRows}x${tilesDoc.tileCols} grid`);
    }
  }
  const frameRate = fps ?? tilesDoc.fps ?? null;
  const fpsSource = fps !== null ? 'option' : tilesDoc.fps === null || tilesDoc.fps === undefined ? null : tilesDoc.fpsSource ?? null;
  const setting = thresholdsFor(frameRate);
  if (setting === null) {
    throw new CrosscheckError('no-frame-rate', 'the tiles document has no usable frame-rate setting (captureMaxFps, or fps in '
      + '1.6.7), and the verdict compares the delivered rate with it and falls back to it for the thresholds: pass --fps n '
      + 'with the setting the capture ran at');
  }
  const { startMs, frames } = tilesDoc;
  const windowText = windowMs === null ? null : `--window-ms ${windowMs[0]},${windowMs[1]}`;

  const inWindow = (t) => windowMs === null || (t >= windowMs[0] && t <= windowMs[1]);
  const changeTimes = new Map();
  const windowTimes = [];
  let framesInWindow = 0;
  let framesUsed = 0;
  let firstT = Infinity;
  let lastT = -Infinity;
  frames.forEach((frame, i) => {
    if (!inWindow(frame.tMs)) return;
    framesInWindow += 1;
    windowTimes.push(frame.tMs);
    firstT = Math.min(firstT, frame.tMs);
    lastT = Math.max(lastT, frame.tMs);
    if (i === 0 || frame.baseline === true || !inWindow(frames[i - 1].tMs)) return;
    framesUsed += 1;
    for (const tile of frame.tiles) {
      const key = tileKey(tile);
      if (!changeTimes.has(key)) changeTimes.set(key, { tile: [tile[0], tile[1]], times: [] });
      changeTimes.get(key).times.push(frame.tMs);
    }
  });
  if (framesUsed === 0) {
    throw new CrosscheckError('no-frame-pairs', windowText === null
      ? `the capture has no pair of consecutive frames (${frames.length} frames; a frame after a gap or a size change `
        + 'starts over), so no change can be timed: capture a run with at least two frames in a row'
      : `${windowText} holds no pair of consecutive frames (it holds ${framesInWindow} of the ${frames.length} frames), `
        + 'so no change can be timed: widen the window or leave it out');
  }
  for (const entry of changeTimes.values()) entry.times.sort((a, b) => a - b);
  const timesOf = (tile) => changeTimes.get(tileKey(tile))?.times ?? [];

  if (wholeSeconds(startMs, firstT, lastT).count === 0) {
    throw new CrosscheckError('no-whole-second', `the frames span ${round3(lastT - firstT)} ms, which holds no whole second the `
      + `taskbar clock can be timed in: ${windowText === null ? 'use a longer capture' : 'widen --window-ms'}`);
  }
  const byType = {};
  for (const event of events) byType[event.eventType] = (byType[event.eventType] ?? 0) + 1;
  const runClose = events.filter((e) => e.eventType === RUN_CLOSE_EVENT_TYPE).map((e) => e.epochMs - startMs).sort((a, b) => a - b);
  const observable = runClose.filter((e) => e + INDICATOR_WINDOW_MS.from >= firstT && e + INDICATOR_WINDOW_MS.to <= lastT);
  if (observable.length === 0) {
    throw new CrosscheckError('no-events', `no run-close event (DETT type ${RUN_CLOSE_EVENT_TYPE}) has its whole `
      + `[${INDICATOR_WINDOW_MS.from}, +${INDICATOR_WINDOW_MS.to}] ms window inside the frames (the trace holds ${runClose.length}): `
      + `check that DETT traced this capture${windowText === null ? '' : ', or widen --window-ms'}`);
  }

  const clockOf = (tile) => clockMetrics(timesOf(tile), startMs, firstT, lastT);
  const indicatorOf = (tile) => indicatorMetrics(timesOf(tile), observable, runClose);
  const clockCandidates = [...changeTimes.values()].map(({ tile }) => ({ tile, m: clockOf(tile) }));
  const indicatorCandidates = [...changeTimes.values()].map(({ tile }) => ({ tile, m: indicatorOf(tile) }));

  const autoClock = clockCandidates.filter((c) => c.m.meetsRule).sort(byTile).map((c) => c.tile);
  // Tiles that meet the rule keep their order, because auto-selection takes the first; the others rank by the share
  // of events they matched, so that a tile matching one event (a spread of 0) cannot push out one that tracked the runs.
  const indicatorRank = (a, b) => Number(b.m.meetsRule) - Number(a.m.meetsRule)
    || (a.m.meetsRule
      ? nullsLast(a.m.stats.spread, b.m.stats.spread) || b.m.matched - a.m.matched
      : b.m.matchedShare - a.m.matchedShare || b.m.nearEventShare - a.m.nearEventShare || nullsLast(a.m.stats.spread, b.m.stats.spread))
    || byTile(a, b);
  indicatorCandidates.sort(indicatorRank);
  const autoIndicator = indicatorCandidates.length > 0 && indicatorCandidates[0].m.meetsRule ? indicatorCandidates[0].tile : null;
  const clockRank = (a, b) => Number(b.m.meetsRule) - Number(a.m.meetsRule) || b.m.coverage - a.m.coverage
    || nullsLast(a.m.stats.spread, b.m.stats.spread) || byTile(a, b);
  const clockKeys = new Set([...autoClock, ...(clockTiles ?? [])].map(tileKey));
  const candidates = {
    clock: [...clockCandidates].sort(clockRank).slice(0, CANDIDATES_SHOWN).map(({ tile, m }) => ({
      tile, changes: m.changes, changesPerSecond: round3(m.changesPerSecond), coverage: round3(m.coverage), spreadMs: round3(m.stats.spread), p50Ms: round3(m.stats.p50), meetsRule: m.meetsRule,
    })),
    indicator: indicatorCandidates.filter(({ tile }) => !clockKeys.has(tileKey(tile))).slice(0, CANDIDATES_SHOWN).map(({ tile, m }) => ({
      tile, changes: m.changes, matched: m.matched, expected: m.expected, nearEventShare: round3(m.nearEventShare), spreadMs: round3(m.stats.spread), p50Ms: round3(m.stats.p50), meetsRule: m.meetsRule,
    })),
  };

  const strip = indicatorTile === null && autoIndicator !== null
    ? indicatorStrip(autoIndicator, new Set(indicatorCandidates.filter((c) => c.m.meetsRule).map((c) => tileKey(c.tile))), timesOf)
    : null;
  const clockChosen = clockTiles ?? autoClock;
  const indicatorChosen = indicatorTile ?? (strip === null ? autoIndicator : null);
  if (clockChosen.length === 0 || indicatorChosen === null) {
    const missing = [];
    if (clockChosen.length === 0) missing.push('no taskbar-clock tile met the selection rule: pass --clock-tile r,c once per clock');
    if (strip !== null) {
      missing.push(`the best indicator candidate is one of a strip of ${strip.length} tiles, ${tileKey(strip[0])} to `
        + `${tileKey(strip[strip.length - 1])}, that change together, as a trace tool's scrolling event list does: pass `
        + "--indicator-tile r,c on the VI's indicator");
    } else if (indicatorChosen === null) missing.push('no indicator tile met the selection rule: pass --indicator-tile r,c');
    throw new CrosscheckError(clockChosen.length === 0 || strip === null ? 'no-tile' : 'ambiguous-indicator',
      `${missing.join('; ')} (tile r,c is the 64-px square at x = 64c, y = 64r of the frame; candidates lists the closest tiles)`, candidates);
  }

  const spanMs = lastT - firstT;
  const deliveredFps = spanMs > 0 ? round3(((framesInWindow - 1) * 1000) / spanMs) : null;
  // In time order, as frame-tiles' deliveredRate takes them: the frames may be listed out of order (framesOutOfOrder),
  // and the change detection above keeps their listed order.
  windowTimes.sort((a, b) => a - b);
  const frameIntervals = windowTimes.slice(1).map((t, i) => t - windowTimes[i]);
  const interval = summarize(frameIntervals);
  const delivered = frameIntervals.length >= MIN_DELIVERED_INTERVALS ? thresholdsAt(interval.p50) : null;
  const basis = delivered === null ? 'setting' : 'delivered';
  const thresholds = delivered ?? setting;
  const warnings = [];
  // (1.2 x 1000) / fps, because 1.2 x (1000 / fps) is just under 100 at 12 fps and would count a p50 of 100 ms as more.
  if (interval.p50 !== null && interval.p50 > (DELIVERED_INTERVAL_WARN_RATIO * 1000) / frameRate) {
    warnings.push(`the recorder delivered ${deliveredFps} fps (frame interval p50 ${round3(interval.p50)} ms), below the `
      + `${frameRate} fps setting (${round3(setting.frameIntervalMs)} ms)`);
  }
  if (basis === 'setting') {
    const why = frameIntervals.length < MIN_DELIVERED_INTERVALS
      ? `the capture has ${frameIntervals.length} frame interval${frameIntervals.length === 1 ? '' : 's'}, fewer than the `
        + `${MIN_DELIVERED_INTERVALS} a delivered p50 needs`
      : `the delivered frame interval p50 is ${round3(interval.p50)} ms, not above 0`;
    warnings.push(`${why}, so the thresholds use the ${frameRate} fps setting's frame interval (${round3(setting.frameIntervalMs)} ms)`);
  }

  const reasons = [];
  const clockEntries = clockChosen.map((tile) => clockJson(tile, clockOf(tile), thresholds));
  for (const entry of clockEntries) {
    const name = `clock tile ${tileKey(entry.tile)}`;
    if (entry.matched === 0) reasons.push(`${name}: no change in any expected whole second`);
    else {
      if (entry.p50Ms > thresholds.clockP50Ms) reasons.push(`${name}: p50 ${entry.p50Ms} ms > ${round3(thresholds.clockP50Ms)} ms`);
      if (entry.p95Ms > thresholds.clockP95Ms) reasons.push(`${name}: p95 ${entry.p95Ms} ms > ${round3(thresholds.clockP95Ms)} ms`);
    }
  }
  const clockPass = clockEntries.every((e) => e.pass);

  const im = indicatorOf(indicatorChosen);
  if (im.matched === 0) reasons.push(`indicator tile ${tileKey(indicatorChosen)}: no run-close event matched`);
  else if (im.stats.p95 > thresholds.indicatorP95Ms) {
    reasons.push(`indicator tile ${tileKey(indicatorChosen)}: p95 ${round3(im.stats.p95)} ms > ${round3(thresholds.indicatorP95Ms)} ms`);
  }
  const indicatorPass = im.matched > 0 && im.stats.p95 <= thresholds.indicatorP95Ms;

  return {
    schema: VERDICT_SCHEMA,
    verdict: clockPass && indicatorPass ? 'PASS' : 'FAIL',
    reasons,
    warnings,
    fps: frameRate,
    fpsSource,
    frameClock: tilesDoc.frameClock ?? null,
    thresholds: {
      basis,
      frameIntervalMs: round3(thresholds.frameIntervalMs),
      clockP50Ms: thresholds.clockP50Ms,
      clockP95Ms: round3(thresholds.clockP95Ms),
      indicatorP95Ms: round3(thresholds.indicatorP95Ms),
    },
    capture: {
      frames: frames.length,
      framesInWindow,
      framesUsed,
      windowMs: windowMs === null ? null : [windowMs[0], windowMs[1]],
      spanMs: round3(spanMs),
      deliveredFps,
      frameIntervalMs: { min: round3(interval.min), p50: round3(interval.p50), p95: round3(interval.p95), max: round3(interval.max) },
      tileRows: tilesDoc.tileRows,
      tileCols: tilesDoc.tileCols,
      sizeChanges: isCount(tilesDoc.sizeChanges) ? tilesDoc.sizeChanges : null,
    },
    events: { total: events.length, byType, runClose: runClose.length, runCloseInFrames: observable.length },
    clock: { selection: clockTiles === null ? 'auto' : 'override', autoTiles: autoClock, tiles: clockEntries, pass: clockPass },
    indicator: {
      selection: indicatorTile === null ? 'auto' : 'override',
      autoTile: autoIndicator,
      tile: indicatorChosen,
      changes: im.changes,
      matched: im.matched,
      expected: im.expected,
      nearEventShare: round3(im.nearEventShare),
      ...statsJson(im.stats),
      pass: indicatorPass,
    },
    candidates,
  };
}

function parsePair(text, flag, pattern) {
  const match = typeof text === 'string' ? pattern.exec(text) : null;
  if (match === null) throw new CrosscheckError('usage', `${flag} needs two comma-separated numbers`);
  return [Number(match[1]), Number(match[2])];
}

const TILE_ARG = /^(\d{1,7}),(\d{1,7})$/;
const WINDOW_ARG = /^(-?\d{1,12}(?:\.\d{1,6})?),(-?\d{1,12}(?:\.\d{1,6})?)$/;

/** Parse the command line into { tiles, det, events, fps, windowMs, clockTiles, indicatorTile }. */
export function parseArgs(argv) {
  const options = { tiles: null, det: null, events: null, fps: null, windowMs: null, clockTiles: null, indicatorTile: null };
  const args = [...argv];
  const value = (flag) => {
    if (args.length === 0) throw new CrosscheckError('usage', `${flag} needs a value`);
    return args.shift();
  };
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === '--tiles' && options.tiles === null) options.tiles = value(flag);
    else if (flag === '--det' && options.det === null) options.det = value(flag);
    else if (flag === '--events' && options.events === null) options.events = value(flag);
    else if (flag === '--clock-tile') (options.clockTiles ??= []).push(parsePair(value(flag), flag, TILE_ARG));
    else if (flag === '--indicator-tile' && options.indicatorTile === null) options.indicatorTile = parsePair(value(flag), flag, TILE_ARG);
    else if (flag === '--fps' && options.fps === null) {
      const fps = Number(value(flag));
      if (!Number.isFinite(fps) || fps <= 0) throw new CrosscheckError('usage', '--fps needs a positive number');
      options.fps = fps;
    } else if (flag === '--window-ms' && options.windowMs === null) {
      options.windowMs = parsePair(value(flag), flag, WINDOW_ARG);
      if (options.windowMs[0] > options.windowMs[1]) throw new CrosscheckError('usage', '--window-ms needs from <= to');
    } else throw new CrosscheckError('usage', `unexpected argument ${flag.startsWith('--') ? flag : '(a value)'}`);
  }
  if (options.tiles === null || (options.det === null) === (options.events === null)) {
    throw new CrosscheckError('usage', 'needs --tiles and exactly one of --det or --events');
  }
  return options;
}

function readJsonFile(file, code, what) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new CrosscheckError('read-failed', `the ${what} could not be read (${error?.code ?? 'error'})`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new CrosscheckError(code, `the ${what} is not JSON`);
  }
}

function main(argv) {
  try {
    const options = parseArgs(argv);
    const tilesDoc = readJsonFile(options.tiles, 'bad-tiles', 'tiles document');
    let events;
    if (options.det !== null) {
      let bytes;
      try {
        bytes = readFileSync(options.det);
      } catch (error) {
        throw new CrosscheckError('read-failed', `the trace could not be read (${error?.code ?? 'error'})`);
      }
      events = readDettTrace(bytes).events;
    } else {
      events = eventsFromDocument(readJsonFile(options.events, 'bad-events', 'events document'));
    }
    const verdict = crosscheck(tilesDoc, events, options);
    process.stdout.write(`${JSON.stringify(verdict, null, 1)}\n`);
    return verdict.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof CrosscheckError || error instanceof NrbfError || error instanceof DettError) {
      if (error.code === 'usage') {
        process.stderr.write('usage: node crosscheck.mjs --tiles tiles.json (--det trace.det | --events events.json) '
          + '[--clock-tile r,c]... [--indicator-tile r,c] [--fps n] [--window-ms from,to]\n');
      }
      process.stdout.write(`${JSON.stringify({
        error: error instanceof CrosscheckError ? { code: error.code, offset: null, message: error.message } : errorJson(error),
        ...(error instanceof CrosscheckError && error.candidates !== null ? { candidates: error.candidates } : {}),
      })}\n`);
      return 2;
    }
    process.stdout.write(`${JSON.stringify({ error: { code: 'internal', offset: null, message: error?.name ?? 'Error' } })}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
