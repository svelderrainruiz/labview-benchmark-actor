// captureStatus.mjs -- the Handoff Beacon capture-status payload (LBA-REQ-055, ADR-0035).
//
// A capture-status@1 beacon is the machine-readable lifecycle of a LabVIEW-launch capture that the AGENT polls
// (host-side, via the reviewer VM) so a human-in-the-loop step -- "run a VI, then Stop the capture" -- becomes a
// signal the agent can await + act on, instead of guessing or re-asking. The extension writes it at capture
// START (state:'capturing') and STOP (state:'stopped' with the rich payload, or 'failed' on assembly error).
//
// PURE + deterministic (Node built-ins only) so it is unit-testable + gated, and stageable into the extension's
// media/ dir. The rich stop payload lets the agent JUMP straight to the evidence (the peak-write frame) rather
// than scrubbing: wroteToDisk (thresholded), the peak write MB/s + the frame index where it peaked, and a
// per-physical-disk write/read peak breakdown.
//
// LBA-REQ-116: a beacon may carry a `frameSource` object, the state of the recorder's frames: rewritten while
// capturing when it changes (running, stalled, stopped by an exit) and kept in the stop/failed beacon written at Stop.
//
// LBA-REQ-128: a beacon may carry a `tdms` object, the state of the capture's TDMS writer: writing, stalled (frames
// arrive but no TDMS frame has been committed for longer than stallThresholdMs) or stopped (with its code, such as
// TDMS_LOW_SPACE, or TDMS_START when it could not start). Rewritten while capturing and kept in the stop/failed beacon.

export const CAPTURE_STATUS_SCHEMA = 'labview-benchmark-actor/capture-status@1';
export const CAPTURE_STATES = Object.freeze(['capturing', 'stopped', 'failed']);
export const FRAME_SOURCE_STATES = Object.freeze(['running', 'stalled', 'stopped']);
export const TDMS_STATES = Object.freeze(['writing', 'stalled', 'stopped']);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (v != null ? String(v) : null);
const round3 = (v) => Math.round(v * 1000) / 1000;

/** LBA-REQ-116: the frameSource object, with each field of the watch's status in its type (or null). */
function frameSourceStatus(fs) {
  return {
    state: String(fs.state),
    frames: num(fs.frames),
    lastFrameAt: str(fs.lastFrameAt),
    stallThresholdMs: num(fs.stallThresholdMs),
    stalls: num(fs.stalls) != null ? fs.stalls : 0,
    reason: str(fs.reason),
    exitCode: num(fs.exitCode),
    signal: str(fs.signal),
    stderrTail: str(fs.stderrTail),
    updatedAt: str(fs.updatedAt),
  };
}
const withFrameSource = (status, opts) => (opts.frameSource && typeof opts.frameSource === 'object'
  ? { ...status, frameSource: frameSourceStatus(opts.frameSource) }
  : status);

/** LBA-REQ-128: the tdms object, with each field of the TDMS sink's status in its type (or null). */
function tdmsStatus(t) {
  return {
    state: String(t.state),
    code: str(t.code),
    reason: str(t.reason),
    framesWritten: num(t.framesWritten) != null ? t.framesWritten : 0,
    lastFrameAt: str(t.lastFrameAt),
    stallThresholdMs: num(t.stallThresholdMs),
    updatedAt: str(t.updatedAt),
  };
}
const withTdms = (status, opts) => (opts.tdms && typeof opts.tdms === 'object'
  ? { ...status, tdms: tdmsStatus(opts.tdms) }
  : status);
const withParts = (status, opts) => withTdms(withFrameSource(status, opts), opts);

/** Start beacon: written when a capture begins, so the agent knows one is in flight (and, with
 *  `opts.frameSource` or `opts.tdms`, rewritten while it runs when its frame source or TDMS writer changes). */
export function buildCapturingStatus(opts = {}) {
  return withParts({
    schema: CAPTURE_STATUS_SCHEMA,
    state: 'capturing',
    runDir: opts.runDir != null ? String(opts.runDir) : null,
    startedAt: opts.startedAt != null ? String(opts.startedAt) : null,
  }, opts);
}

/** Failure beacon: written when the capture stopped but assembly failed (so the agent never waits forever). */
export function buildFailedStatus(opts = {}) {
  return withParts({
    schema: CAPTURE_STATUS_SCHEMA,
    state: 'failed',
    runDir: opts.runDir != null ? String(opts.runDir) : null,
    startedAt: opts.startedAt != null ? String(opts.startedAt) : null,
    stoppedAt: opts.stoppedAt != null ? String(opts.stoppedAt) : null,
    error: String(opts.error != null ? opts.error : 'unknown'),
  }, opts);
}

/**
 * Stop beacon: the rich, machine-readable result of a completed capture.
 * @param {object} record an assembled launch-capture@1 record (frames[] with tMs + index, startMs, diskNames).
 * @param {Array<{ms:number, disks?:Array<{name:string,writeMBs?:number,readMBs?:number}>}>} resourceSamples raw samples.
 * @param {object} [opts] { runDir, startedAt, stoppedAt, writeThresholdMBs=1, writeMinSamples=3, frameSource, tdms }.
 * @returns {object} capture-status@1 (state:'stopped') with wroteToDisk + peak + perDisk.
 */
export function buildCaptureStatus(record, resourceSamples, opts = {}) {
  const rec = record && typeof record === 'object' ? record : {};
  const frames = Array.isArray(rec.frames) ? rec.frames : [];
  const samples = Array.isArray(resourceSamples) ? resourceSamples : [];
  const writeThresholdMBs = num(opts.writeThresholdMBs) != null ? opts.writeThresholdMBs : 1;
  const writeMinSamples = Number.isInteger(opts.writeMinSamples) ? opts.writeMinSamples : 3;
  const startMs = num(rec.startMs) != null ? rec.startMs : (frames[0] && num(frames[0].ms) != null ? frames[0].ms : 0);

  const perDiskMap = new Map(); // name -> { peakWriteMBs, peakReadMBs }
  let peakWriteMBs = 0;
  let peakWriteDisk = null;
  let peakWriteMs = null;
  let writeSamples = 0;

  for (const s of samples) {
    if (!s || !Array.isArray(s.disks)) continue;
    let sampleMaxWrite = 0;
    for (const d of s.disks) {
      if (!d || d.name == null) continue;
      const name = String(d.name);
      const w = num(d.writeMBs) != null ? d.writeMBs : 0;
      const r = num(d.readMBs) != null ? d.readMBs : 0;
      const cur = perDiskMap.get(name) || { peakWriteMBs: 0, peakReadMBs: 0 };
      if (w > cur.peakWriteMBs) cur.peakWriteMBs = w;
      if (r > cur.peakReadMBs) cur.peakReadMBs = r;
      perDiskMap.set(name, cur);
      if (w > sampleMaxWrite) sampleMaxWrite = w;
      if (w > peakWriteMBs) { peakWriteMBs = w; peakWriteDisk = name; peakWriteMs = num(s.ms); }
    }
    if (sampleMaxWrite > writeThresholdMBs) writeSamples += 1;
  }

  // Map the peak-write sample time to the nearest captured frame (so the agent can jump straight there).
  let peakFrameIndex = null;
  if (peakWriteMs != null && frames.length) {
    const peakRel = peakWriteMs - startMs;
    let best = null;
    let bestD = Infinity;
    for (const f of frames) {
      const d = Math.abs((num(f.tMs) != null ? f.tMs : 0) - peakRel);
      if (d < bestD) { bestD = d; best = num(f.index) != null ? f.index : 0; }
    }
    peakFrameIndex = best;
  }

  const perDisk = [...perDiskMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, v]) => ({ name, peakWriteMBs: round3(v.peakWriteMBs), peakReadMBs: round3(v.peakReadMBs) }));

  return withParts({
    schema: CAPTURE_STATUS_SCHEMA,
    state: 'stopped',
    runDir: opts.runDir != null ? String(opts.runDir) : null,
    startedAt: opts.startedAt != null ? String(opts.startedAt) : null,
    stoppedAt: opts.stoppedAt != null ? String(opts.stoppedAt) : null,
    frameCount: num(rec.frameCount) != null ? rec.frameCount : frames.length,
    durationMs: num(rec.durationMs) != null ? rec.durationMs : 0,
    samples: samples.length,
    wroteToDisk: writeSamples >= writeMinSamples,
    writeSamples,
    peak: { writeMBs: round3(peakWriteMBs), frameIndex: peakFrameIndex, disk: peakWriteDisk },
    perDisk,
    diskNames: Array.isArray(rec.diskNames) ? rec.diskNames.slice() : perDisk.map((d) => d.name),
    captureJsonReady: true,
  }, opts);
}

/** Fail-closed shape check for a beacon before a consumer trusts it. */
export function validateCaptureStatus(status) {
  const errors = [];
  const s = status && typeof status === 'object' ? status : {};
  if (s.schema !== CAPTURE_STATUS_SCHEMA) errors.push(`schema must be ${CAPTURE_STATUS_SCHEMA}`);
  if (!CAPTURE_STATES.includes(s.state)) errors.push(`state must be one of ${CAPTURE_STATES.join('|')}`);
  if (s.state === 'stopped') {
    if (typeof s.wroteToDisk !== 'boolean') errors.push('stopped beacon needs a boolean wroteToDisk');
    if (!s.peak || typeof s.peak !== 'object') errors.push('stopped beacon needs a peak object');
    if (!Array.isArray(s.perDisk)) errors.push('stopped beacon needs a perDisk array');
  }
  if (s.state === 'failed' && typeof s.error !== 'string') errors.push('failed beacon needs an error string');
  if (s.frameSource !== undefined) {
    const fs = s.frameSource && typeof s.frameSource === 'object' ? s.frameSource : {};
    if (!FRAME_SOURCE_STATES.includes(fs.state)) errors.push(`frameSource.state must be one of ${FRAME_SOURCE_STATES.join('|')}`);
    for (const field of ['frames', 'lastFrameAt', 'stallThresholdMs', 'stalls', 'reason', 'exitCode', 'signal', 'stderrTail', 'updatedAt']) {
      if (!Object.hasOwn(fs, field)) errors.push(`frameSource.${field} is required`);
    }
    if (fs.frames !== null && !(Number.isInteger(fs.frames) && fs.frames >= 0)) errors.push('frameSource.frames must be a frame count or null');
    if (fs.lastFrameAt !== null && (typeof fs.lastFrameAt !== 'string' || !Number.isFinite(Date.parse(fs.lastFrameAt)))) errors.push('frameSource.lastFrameAt must be a valid time or null');
    if (fs.stallThresholdMs !== null && !(Number.isFinite(fs.stallThresholdMs) && fs.stallThresholdMs >= 0)) errors.push('frameSource.stallThresholdMs must be a non-negative number or null');
    if (!(Number.isInteger(fs.stalls) && fs.stalls >= 0)) errors.push('frameSource.stalls must be a non-negative integer');
    if (fs.reason !== null && typeof fs.reason !== 'string') errors.push('frameSource.reason must be a string or null');
    if (fs.exitCode !== null && !Number.isInteger(fs.exitCode)) errors.push('frameSource.exitCode must be an integer or null');
    if (fs.signal !== null && typeof fs.signal !== 'string') errors.push('frameSource.signal must be a string or null');
    if (fs.stderrTail !== null && typeof fs.stderrTail !== 'string') errors.push('frameSource.stderrTail must be a string or null');
    if (typeof fs.updatedAt !== 'string' || !Number.isFinite(Date.parse(fs.updatedAt))) errors.push('frameSource.updatedAt must be a valid time');
    if (fs.state !== 'running' && typeof fs.reason !== 'string') errors.push('a stalled or stopped frameSource needs a reason');
    if (fs.state === 'running' && fs.reason !== null) errors.push('a running frameSource must not have a reason');
  }
  if (s.tdms !== undefined) {
    const t = s.tdms && typeof s.tdms === 'object' ? s.tdms : {};
    if (!TDMS_STATES.includes(t.state)) errors.push(`tdms.state must be one of ${TDMS_STATES.join('|')}`);
    for (const field of ['code', 'reason', 'framesWritten', 'lastFrameAt', 'stallThresholdMs', 'updatedAt']) {
      if (!Object.hasOwn(t, field)) errors.push(`tdms.${field} is required`);
    }
    if (t.code !== null && typeof t.code !== 'string') errors.push('tdms.code must be a string or null');
    if (t.reason !== null && typeof t.reason !== 'string') errors.push('tdms.reason must be a string or null');
    if (!(Number.isInteger(t.framesWritten) && t.framesWritten >= 0)) errors.push('tdms.framesWritten must be a non-negative integer');
    if (t.lastFrameAt !== null && (typeof t.lastFrameAt !== 'string' || !Number.isFinite(Date.parse(t.lastFrameAt)))) errors.push('tdms.lastFrameAt must be a valid time or null');
    if (!(Number.isFinite(t.stallThresholdMs) && t.stallThresholdMs >= 0)) errors.push('tdms.stallThresholdMs must be a non-negative number');
    if (typeof t.updatedAt !== 'string' || !Number.isFinite(Date.parse(t.updatedAt))) errors.push('tdms.updatedAt must be a valid time');
    if (t.state === 'stopped' && (typeof t.code !== 'string' || typeof t.reason !== 'string')) errors.push('a stopped tdms needs a code and a reason');
    if (t.state === 'stalled' && (t.code !== null || typeof t.reason !== 'string')) errors.push('a stalled tdms needs a reason and no code');
    if (t.state === 'writing' && (t.code !== null || t.reason !== null)) errors.push('a writing tdms must not have a code or a reason');
  }
  return { ok: errors.length === 0, errors };
}
