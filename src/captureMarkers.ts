/**
 * Capture markers shared by every marker kind (#134 slice 3): the agent cue (`kind: 'agent-cue'`), added by the
 * `add_capture_marker` MCP tool or automatically from GPU edges, uses the SAME nearest-frame grab as the
 * operator's user-click marker (`resolveMarkerImageGrab`, media/markerImageGrab.mjs, staged from
 * experiments/resource-usage-correlation), so its `imageGrab` { toleranceMs, nearestFrameIndex,
 * nearestCaptureEpochMs, deltaMs, admitted, imageRef } means exactly what a click's does.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { GpuCue } from './gpuSamples';

export const AGENT_CUE_KIND = 'agent-cue';
export const MAX_MARKER_LABEL_LENGTH = 80;
export const DEFAULT_MARKER_TOLERANCE_MS = 200;
const RUN_DIRECTORY = /^run-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

export interface MarkerImageGrab {
  nearestFrameIndex: number | null;
  nearestCaptureEpochMs: number | null;
  deltaMs: number | null;
  admitted: boolean;
  imageRef: string | null;
}
export type MarkerImageGrabFn = (
  epochMs: number,
  frames: ReadonlyArray<{ index: number; captureEpochMs: number; image?: string | null }>,
  toleranceMs?: number
) => MarkerImageGrab;

export interface CaptureRecordLike {
  frames: Array<Record<string, unknown>>;
  markers?: unknown;
  startMs?: unknown;
  [k: string]: unknown;
}

const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<Record<string, unknown>>;

/** Load the shared nearest-frame grab from `<extensionRoot>/media/markerImageGrab.mjs`. */
export async function loadMarkerImageGrab(extensionRoot: string): Promise<MarkerImageGrabFn> {
  const mod = await dynamicImport(pathToFileURL(path.join(extensionRoot, 'media', 'markerImageGrab.mjs')).href);
  if (typeof mod.resolveMarkerImageGrab !== 'function') {
    throw new Error('media/markerImageGrab.mjs does not export resolveMarkerImageGrab');
  }
  return mod.resolveMarkerImageGrab as MarkerImageGrabFn;
}

/** A marker label: non-empty after trimming, at most 80 characters. */
export function validateMarkerLabel(label: unknown): string {
  if (typeof label !== 'string' || label.trim().length === 0) throw new Error('label must be a non-empty string');
  const trimmed = label.trim();
  if (trimmed.length > MAX_MARKER_LABEL_LENGTH) throw new Error(`label must be at most ${MAX_MARKER_LABEL_LENGTH} characters`);
  return trimmed;
}

export interface AgentCueRequest {
  /** Instant on the capture's frame time axis (ms since frame 0, the axis user-click markers use). */
  instantMs?: number;
  /** Or a frame index; the instant is that frame's tMs. */
  frameIndex?: number;
  label: string;
  createdAt?: string;
  toleranceMs?: number;
}

/**
 * Build an agent-cue marker (pure). The grab runs over the capture's frames on the frame time axis
 * (`captureEpochMs` = frame tMs), exactly as the correlator resolves a user click.
 */
export function buildAgentCueMarker(record: CaptureRecordLike, request: AgentCueRequest, grab: MarkerImageGrabFn): Record<string, unknown> {
  const frames = Array.isArray(record.frames) ? record.frames : [];
  if (frames.length === 0) throw new Error('the capture has no frames');
  const label = validateMarkerLabel(request.label);
  const hasInstant = request.instantMs !== undefined;
  const hasFrame = request.frameIndex !== undefined;
  if (hasInstant === hasFrame) throw new Error('give exactly one of instantMs or frameIndex');
  let instantMs: number;
  if (hasFrame) {
    const frameIndex = Number(request.frameIndex);
    if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= frames.length) {
      throw new Error(`frameIndex must be an integer between 0 and ${frames.length - 1}`);
    }
    instantMs = Number(frames[frameIndex].tMs);
  } else {
    instantMs = Number(request.instantMs);
  }
  if (!Number.isFinite(instantMs)) throw new Error('instantMs must be a finite number');
  const toleranceMs = request.toleranceMs ?? DEFAULT_MARKER_TOLERANCE_MS;
  const imageGrab = grab(
    instantMs,
    frames.map((f) => ({ index: Number(f.index), captureEpochMs: Number(f.tMs), image: typeof f.image === 'string' ? f.image : null })),
    toleranceMs
  );
  const seq = (Array.isArray(record.markers) ? record.markers.length : 0) + 1;
  return {
    id: `cue-${Math.round(instantMs)}-${seq}`,
    kind: AGENT_CUE_KIND,
    label,
    instantMs,
    frameIndex: imageGrab.nearestFrameIndex ?? (hasFrame ? Number(request.frameIndex) : null),
    createdAt: request.createdAt ?? new Date().toISOString(),
    imageGrab: { toleranceMs, ...imageGrab }
  };
}

/** Refuse an agent-given instant past the capture's last frame: it would otherwise be stored on that frame, not admitted,
 *  with no word on why. Instants inside the capture that match no frame within tolerance stay legitimate non-admitted cues. */
export function refuseInstantPastLastFrame(frames: unknown, instantMs: number): void {
  if (!Array.isArray(frames) || frames.length === 0) return;
  const lastMs = Math.max(...frames.map((f) => Number((f as { tMs?: unknown }).tMs)).filter(Number.isFinite));
  if (Number.isFinite(lastMs) && instantMs > lastMs) {
    throw new Error(
      `"instantMs" must be at most ${lastMs} (ms since frame 0): ${instantMs} lies past the capture's last frame; give an instant from 0 to ${lastMs}, or a frame index`
    );
  }
}

/** Agent-cue markers for automatic GPU cues: each cue's epoch ms is mapped onto the frame axis (ms - startMs). */
export function gpuCueMarkers(record: CaptureRecordLike, cues: readonly GpuCue[], grab: MarkerImageGrabFn, createdAt?: string): Array<Record<string, unknown>> {
  const startMs = typeof record.startMs === 'number' && Number.isFinite(record.startMs) ? record.startMs : 0;
  const markers: Array<Record<string, unknown>> = [];
  for (const cue of cues) {
    const view = { ...record, markers: [...(Array.isArray(record.markers) ? record.markers : []), ...markers] };
    const marker = buildAgentCueMarker(view, { instantMs: cue.ms - startMs, label: cue.label, createdAt }, grab);
    markers.push({
      ...marker,
      source: { kind: 'gpu-edge', edge: cue.edge, gpuIndex: cue.gpuIndex, sampleMs: cue.ms, utilizationLag: cue.utilizationLag }
    });
  }
  return markers;
}

/** Write capture.json atomically in the format the correlator has always used (2-space JSON + newline). */
export function writeCaptureRecord(capturePath: string, record: unknown): void {
  const staging = `${capturePath}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(record, null, 2)}\n`);
  // Windows refuses a replace for a moment while a scanner or another reader holds capture.json open; retry briefly,
  // as every other atomic write of the extension does, so a marker write does not fail on a passing scan.
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(staging, capturePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 40 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        rmSync(staging, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/**
 * Exact twins (#138): two markers whose `kind`, `instantMs` and `frameIndex` are all identical (and whose
 * `label`, if any, matches, so two differently labelled agent cues at one instant both stay). A double-click
 * on one pixel produced such user-click pairs; the second carries no extra information.
 */
export function isTwinMarker(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return (
    x.kind === y.kind &&
    typeof x.instantMs === 'number' &&
    x.instantMs === y.instantMs &&
    x.frameIndex !== undefined &&
    x.frameIndex === y.frameIndex &&
    x.label === y.label
  );
}

/**
 * Append one marker to `capture.json`'s markers[] (any kind); returns the marker count. An exact twin of a
 * marker already stored (#138) is not appended; the file is left untouched and the unchanged count returned.
 */
export function appendCaptureMarker(capturePath: string, marker: unknown): number {
  const current = JSON.parse(readFileSync(capturePath, 'utf8')) as CaptureRecordLike;
  const markers = Array.isArray(current.markers) ? current.markers : [];
  if (markers.some((existing) => isTwinMarker(existing, marker))) return markers.length;
  markers.push(marker);
  current.markers = markers;
  writeCaptureRecord(capturePath, current);
  return markers.length;
}

/**
 * LBA-REQ-115: the same stored marker. Correlator ids restart in each session, so a marker is identified by its
 * `id`, `kind`, `instantMs` and `frameIndex` together.
 */
export function sameStoredMarker(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return x.id === y.id && x.kind === y.kind && x.instantMs === y.instantMs && x.frameIndex === y.frameIndex;
}

function readCaptureMarkers(capturePath: string): { record: CaptureRecordLike; markers: unknown[] } {
  const record = JSON.parse(readFileSync(capturePath, 'utf8')) as CaptureRecordLike;
  return { record, markers: Array.isArray(record.markers) ? record.markers : [] };
}

/**
 * LBA-REQ-115: remove exactly one stored marker, the first that is {@link sameStoredMarker} as `marker`, and
 * return it with its index. When none matches, capture.json is not written and null is returned.
 */
export function removeCaptureMarker(capturePath: string, marker: unknown): { marker: unknown; index: number } | null {
  const { record, markers } = readCaptureMarkers(capturePath);
  const index = markers.findIndex((stored) => sameStoredMarker(stored, marker));
  if (index < 0) return null;
  const [removed] = markers.splice(index, 1);
  record.markers = markers;
  writeCaptureRecord(capturePath, record);
  return { marker: removed, index };
}

/**
 * LBA-REQ-115: put a removed marker back at `index` (clamped to the list; any other value appends). When the
 * same marker is already stored, or `marker` is not an object, capture.json is not written and null is returned.
 */
export function restoreCaptureMarker(capturePath: string, marker: unknown, index: unknown): number | null {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const { record, markers } = readCaptureMarkers(capturePath);
  if (markers.some((stored) => sameStoredMarker(stored, marker))) return null;
  const at = typeof index === 'number' && Number.isInteger(index) && index >= 0 ? Math.min(index, markers.length) : markers.length;
  markers.splice(at, 0, marker);
  record.markers = markers;
  writeCaptureRecord(capturePath, record);
  return at;
}

/**
 * LBA-REQ-115: remove the stored markers at `indexes` in one write; returns each removed marker with the index
 * it had. Indexes outside the list are ignored; when none is left, capture.json is not written. Given the markers
 * the indexes were chosen from, it removes nothing and throws when the stored markers are no longer exactly those,
 * since the indexes may then name other markers.
 */
export function removeCaptureMarkersAt(capturePath: string, indexes: readonly number[], listed?: readonly unknown[]): Array<{ marker: unknown; index: number }> {
  const { record, markers } = readCaptureMarkers(capturePath);
  if (listed !== undefined && JSON.stringify(markers) !== JSON.stringify(listed)) {
    throw new Error(`the markers in ${capturePath} changed after they were listed, so none was removed: list them again`);
  }
  const chosen = new Set(indexes.filter((i) => Number.isInteger(i) && i >= 0 && i < markers.length));
  if (chosen.size === 0) return [];
  const removed = markers.map((marker, index) => ({ marker, index })).filter(({ index }) => chosen.has(index));
  record.markers = markers.filter((_marker, index) => !chosen.has(index));
  writeCaptureRecord(capturePath, record);
  return removed;
}

/**
 * LBA-REQ-115 (MCP `remove_capture_marker`): remove the marker an agent names by `id` or by `markerIndex`.
 * An unknown id, an id more than one stored marker has, or an index outside the list is refused (no write).
 */
export function removeCaptureMarkerByRef(
  capturePath: string,
  ref: { id?: string; markerIndex?: number }
): { marker: unknown; index: number; remaining: number } {
  const { markers } = readCaptureMarkers(capturePath);
  let index: number;
  if (ref.markerIndex !== undefined) {
    index = ref.markerIndex;
    if (!Number.isInteger(index) || index < 0 || index >= markers.length) {
      throw new Error(`markerIndex ${String(ref.markerIndex)} is out of range: the capture has ${markers.length} marker(s)`);
    }
  } else {
    if (typeof ref.id !== 'string' || ref.id.length === 0) throw new Error('give a marker id or a markerIndex');
    const holders = markers
      .map((m, i) => (m && typeof m === 'object' && (m as Record<string, unknown>).id === ref.id ? i : -1))
      .filter((i) => i >= 0);
    if (holders.length === 0) {
      // Name a way on (ADR-0045): no tool lists a capture's markers, so the refusal lists what the capture holds.
      const known = markers
        .map((m, i) => `index ${i} id ${JSON.stringify(m && typeof m === 'object' ? (m as Record<string, unknown>).id ?? null : null)}`)
        .join(', ');
      throw new Error(
        known.length > 0
          ? `no marker has id ${JSON.stringify(ref.id)}; the capture has ${markers.length} marker(s): ${known}. Give one of these ids, or a markerIndex`
          : `no marker has id ${JSON.stringify(ref.id)}; the capture has 0 marker(s). Add a marker first`
      );
    }
    if (holders.length > 1) throw new Error(`id ${JSON.stringify(ref.id)} is held by markers ${holders.join(', ')}; give markerIndex instead`);
    index = holders[0];
  }
  const [removed] = removeCaptureMarkersAt(capturePath, [index], markers);
  return { marker: removed.marker, index, remaining: markers.length - 1 };
}

/**
 * The capture directories under a captures root, latest first (by capture-meta.json/capture.json time): only real
 * `run-<uuid>` directories holding a capture.json qualify; symlinks and other names are ignored.
 */
export function listCaptureDirs(root: string): Array<{ dir: string; runId: string }> {
  if (!root || !existsSync(root)) return [];
  const base = realpathSync(root);
  const candidates = readdirSync(base)
    .map((name) => ({ name, match: RUN_DIRECTORY.exec(name) }))
    .filter(({ name, match }) => {
      if (!match) return false;
      const dir = path.join(base, name);
      return !lstatSync(dir).isSymbolicLink() && lstatSync(dir).isDirectory() && existsSync(path.join(dir, 'capture.json'));
    });
  const timeOf = (name: string): number => {
    const meta = path.join(base, name, 'capture-meta.json');
    return statSync(existsSync(meta) ? meta : path.join(base, name, 'capture.json')).mtimeMs;
  };
  return candidates
    .sort((a, b) => timeOf(b.name) - timeOf(a.name) || b.name.localeCompare(a.name))
    .map(({ name, match }) => ({ dir: path.join(base, name), runId: match![1] }));
}

/**
 * Resolve one capture directory under a captures root: `run-<uuid>` for an explicit run id, or the latest
 * capture (by capture-meta.json/capture.json time) for `latest`/undefined. Only real directories holding a
 * capture.json qualify; symlinks and other names are ignored. Throws a readable error otherwise.
 */
export function resolveCaptureDir(root: string, runId?: string): { dir: string; runId: string } {
  if (!root || !existsSync(root)) throw new Error('no capture root is configured or it does not exist');
  const captures = listCaptureDirs(root);
  if (runId !== undefined && runId !== 'latest') {
    const hit = captures.find((capture) => capture.runId.toLowerCase() === runId.toLowerCase());
    // Name a way on (ADR-0045, finding of 24 December 2026 made from Nigel): the agent is told which tool lists the ids.
    if (!hit) throw new Error(`capture ${runId} not found under the capture root; call list_captures to see the run ids it holds`);
    return hit;
  }
  if (captures.length === 0) throw new Error('no assembled capture (capture.json) under the capture root');
  return captures[0];
}

/** The capture id of a capture directory: the uuid of `run-<uuid>`, else the directory name. */
export function captureIdOf(dir: string): string {
  const name = path.basename(path.resolve(dir));
  return RUN_DIRECTORY.exec(name)?.[1] ?? name;
}

export const OPERATOR_TRIGGER_KIND = 'operator-trigger';
export const OPERATOR_TRIGGERS_FILE = 'operator-triggers.jsonl';
export const OPERATOR_TRIGGER_SCHEMAS = new Set(['mprr/operator-trigger@1', 'labview-benchmark-actor/operator-trigger@1']);
export const ALLOWED_OPERATOR_MILESTONES: Readonly<Record<number, 'OPERATOR-START' | 'OPERATOR-STOP'>> = Object.freeze({
  11: 'OPERATOR-START',
  12: 'OPERATOR-STOP',
});

export interface OperatorTriggerRecord {
  schema: string;
  id: string;
  milestoneId: 11 | 12;
  milestoneName: 'OPERATOR-START' | 'OPERATOR-STOP';
  kind: typeof OPERATOR_TRIGGER_KIND;
  sourceKind: string;
  epochMs: number;
  emittedAtUtc: string;
  label: string;
  timingTicks64: number | string | null;
  testId: string | null;
  controlId?: string;
}

const BMP_SURROGATE_RE = /[\uD800-\uDFFF]/;
const TRIGGER_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export function validateOperatorTriggerRecord(raw: unknown, where = OPERATOR_TRIGGERS_FILE): OperatorTriggerRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: trigger record must be a JSON object`);
  const r = raw as Record<string, unknown>;
  if (typeof r.schema !== 'string' || !OPERATOR_TRIGGER_SCHEMAS.has(r.schema)) throw new Error(`${where}: unsupported schema`);
  if (typeof r.id !== 'string' || !TRIGGER_ID_RE.test(r.id)) throw new Error(`${where}: invalid trigger id`);
  const milestoneId = Number(r.milestoneId);
  const expectedName = ALLOWED_OPERATOR_MILESTONES[milestoneId];
  if (!expectedName || r.milestoneName !== expectedName) throw new Error(`${where}: milestone mismatch`);
  if (r.kind !== OPERATOR_TRIGGER_KIND) throw new Error(`${where}: invalid trigger kind`);
  if (typeof r.sourceKind !== 'string' || r.sourceKind.trim().length === 0 || r.sourceKind.length > 80) {
    throw new Error(`${where}: invalid sourceKind`);
  }
  if (typeof r.epochMs !== 'number' || !Number.isFinite(r.epochMs)) throw new Error(`${where}: invalid epochMs`);
  if (typeof r.emittedAtUtc !== 'string' || !Number.isFinite(Date.parse(r.emittedAtUtc))) throw new Error(`${where}: invalid emittedAtUtc`);
  const label = validateMarkerLabel(r.label);
  if (BMP_SURROGATE_RE.test(label)) throw new Error(`${where}: label must contain Basic Multilingual Plane characters only`);
  if (!('timingTicks64' in r) || (r.timingTicks64 !== null && typeof r.timingTicks64 !== 'number' && typeof r.timingTicks64 !== 'string')) {
    throw new Error(`${where}: invalid timingTicks64`);
  }
  if (!('testId' in r) || (r.testId !== null && (typeof r.testId !== 'string' || r.testId.length > 80))) {
    throw new Error(`${where}: invalid testId`);
  }
  return {
    schema: r.schema,
    id: r.id,
    milestoneId: milestoneId as 11 | 12,
    milestoneName: expectedName,
    kind: OPERATOR_TRIGGER_KIND,
    sourceKind: r.sourceKind.trim(),
    epochMs: r.epochMs,
    emittedAtUtc: r.emittedAtUtc,
    label,
    timingTicks64: r.timingTicks64 as number | string | null,
    testId: r.testId as string | null,
    ...(typeof r.controlId === 'string' ? { controlId: r.controlId } : {}),
  };
}

export function readOperatorTriggers(dir: string, framesFile = 'frames.jsonl'): OperatorTriggerRecord[] {
  const seen = new Set<string>();
  const out: OperatorTriggerRecord[] = [];
  const sidecarPath = path.join(dir, OPERATOR_TRIGGERS_FILE);
  if (existsSync(sidecarPath)) {
    const rawText = readFileSync(sidecarPath, 'utf8');
    const endsWithLf = rawText.endsWith('\n');
    const lines = rawText.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        if (!endsWithLf && i === lines.length - 1) continue;
        throw new Error(`${OPERATOR_TRIGGERS_FILE} line ${i + 1}: invalid JSON (${(err as Error).message})`);
      }
      const rec = validateOperatorTriggerRecord(parsed, `${OPERATOR_TRIGGERS_FILE} line ${i + 1}`);
      if (!seen.has(rec.id)) {
        seen.add(rec.id);
        out.push(rec);
      }
    }
  }
  const framesPath = path.join(dir, framesFile);
  if (existsSync(framesPath)) {
    let ringSeq = 0;
    for (const line of readFileSync(framesPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let pkt: Record<string, unknown>;
      try { pkt = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const mId = Number(pkt.milestoneId);
      const mName = ALLOWED_OPERATOR_MILESTONES[mId];
      if (!mName || typeof pkt.epochMs !== 'number' || !Number.isFinite(pkt.epochMs)) continue;
      ringSeq += 1;
      const id = typeof pkt.triggerId === 'string' && TRIGGER_ID_RE.test(pkt.triggerId) ? pkt.triggerId : `op-ring-${ringSeq}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        schema: 'mprr/operator-trigger@1',
        id,
        milestoneId: mId as 11 | 12,
        milestoneName: mName,
        kind: OPERATOR_TRIGGER_KIND,
        sourceKind: typeof pkt.sourceKind === 'string' ? pkt.sourceKind : 'mprr-short-ring',
        epochMs: pkt.epochMs,
        emittedAtUtc: new Date(pkt.epochMs).toISOString(),
        label: typeof pkt.label === 'string' && pkt.label.trim() ? pkt.label.trim().slice(0, MAX_MARKER_LABEL_LENGTH) : mName,
        timingTicks64: typeof pkt.timingTicks64 === 'number' || typeof pkt.timingTicks64 === 'string' ? pkt.timingTicks64 : null,
        testId: typeof pkt.testId === 'string' ? pkt.testId : null,
      });
    }
  }
  return out;
}

export function operatorTriggerMarkers(
  record: CaptureRecordLike,
  triggers: readonly OperatorTriggerRecord[],
  grab?: MarkerImageGrabFn,
  toleranceMs = DEFAULT_MARKER_TOLERANCE_MS,
): Array<Record<string, unknown>> {
  const frames = Array.isArray(record.frames) ? record.frames : [];
  const startMs = typeof record.startMs === 'number' && Number.isFinite(record.startMs) ? record.startMs : 0;
  const grabInputs = frames.map((f) => ({
    index: Number(f.index),
    captureEpochMs: Number(f.tMs),
    image: typeof f.image === 'string' ? f.image : null,
  }));
  return triggers.map((t) => {
    const instantMs = t.epochMs - startMs;
    const resolvedGrab: MarkerImageGrab = grab && grabInputs.length > 0
      ? grab(instantMs, grabInputs, toleranceMs)
      : { nearestFrameIndex: null, nearestCaptureEpochMs: null, deltaMs: null, admitted: false, imageRef: null };
    return {
      id: t.id,
      kind: OPERATOR_TRIGGER_KIND,
      label: t.label,
      instantMs,
      frameIndex: resolvedGrab.nearestFrameIndex,
      createdAt: t.emittedAtUtc,
      imageGrab: { toleranceMs, ...resolvedGrab },
      source: {
        kind: t.sourceKind,
        sampleMs: t.epochMs,
        milestoneId: t.milestoneId,
        milestoneName: t.milestoneName,
        ...(t.testId !== null ? { testId: t.testId } : {}),
        ...(t.controlId !== undefined ? { controlId: t.controlId } : {}),
      },
    };
  });
}
