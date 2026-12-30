/**
 * Capture assembly shared by the extension and the vscode-free local-model loop CLI (#134 slice 4): the PNG
 * frames + CPU/RAM/disk samples + GPU series of one capture directory become capture.json (launch-capture@1,
 * built by media/launch-capture.mjs), with the automatic GPU agent cues on the shared marker grab.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { CAPTURE_SOURCES, CaptureMetadata, captureFpsOf, captureMetadataForPlatform, CaptureWorkload } from './capturePlatform';
import { readCaptureOffsets } from './captureOffsets';
import { gpuCueMarkers, MarkerImageGrabFn, operatorTriggerMarkers, readOperatorTriggers } from './captureMarkers';
import { CAPTURE_FRAMES_FILE } from './captureRing';
import { attachGpuSeries, gpuCues, GpuCueOptions, readGpuSeries } from './gpuSamples';

export interface CaptureBuilder {
  buildLaunchCapture(input: unknown): LaunchCaptureRecord;
}
export interface LaunchCaptureRecord {
  frameCount: number;
  frames: Array<Record<string, unknown>>;
  workload?: CaptureWorkload;
  fps?: number;
  [k: string]: unknown;
}

function normalizeResourceSample(sample: Record<string, unknown>): Record<string, unknown> {
  const ms = Number(sample.ms);
  if (Number.isFinite(ms) && ms >= 1e15) return { ...sample, ms: Math.round(ms / 1e6) };
  return sample;
}

/** Parse a capture's resources.jsonl into the raw sample array (skipping blank/partial lines). */
export function readResourceSamples(dir: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const resFile = path.join(dir, 'resources.jsonl');
  if (!existsSync(resFile)) return out;
  for (const line of readFileSync(resFile, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(normalizeResourceSample(JSON.parse(t) as Record<string, unknown>)); } catch { /* skip partial */ }
  }
  return out;
}

const FRAME_FILE = /^frame-(\d+)\.png$/;

/**
 * The `frame-<n>.png` names among `names`, in capture order (LBA-REQ-107): by the number n, never by the name.
 * ffmpeg's `frame-%05d.png` is a minimum width, so frame 100,000 is `frame-100000.png`, which a text sort puts
 * between `frame-10000.png` and `frame-10001.png`. Numbers compare by their digits without leading zeros, so no
 * length overflows; equal numbers (`frame-1.png`, `frame-00001.png`) fall back to the name.
 */
export function frameFilesInSequence(names: readonly string[]): string[] {
  const frames: Array<{ name: string; digits: string }> = [];
  for (const name of names) {
    const match = FRAME_FILE.exec(name);
    if (match) frames.push({ name, digits: match[1].replace(/^0+(?=\d)/, '') });
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return frames
    .sort((a, b) => a.digits.length - b.digits.length || order(a.digits, b.digits) || order(a.name, b.name))
    .map((frame) => frame.name);
}

/**
 * The frame numbers whose short packet in the ring's frames.jsonl has no PNG (`file: null`: deferred for lack of ring
 * space, or lost when the drive failed; LBA-REQ-109). A capture without frames.jsonl has none. Lines that are not a
 * frame's short packet, or were cut off by a crash, are skipped.
 */
export function framesWithoutPayload(dir: string): number[] {
  const log = path.join(dir, CAPTURE_FRAMES_FILE);
  if (!existsSync(log)) return [];
  const numbers: number[] = [];
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    let packet: unknown;
    try { packet = JSON.parse(line); } catch { continue; }
    const p = packet as { frameIndex?: unknown; file?: unknown } | null;
    if (p && Number.isSafeInteger(p.frameIndex) && (p.frameIndex as number) >= 1 && p.file === null) numbers.push(p.frameIndex as number);
  }
  return numbers;
}

/** Optional #134 assembly extras: the shared marker grab (for automatic GPU agent cues) + the cue thresholds. */
export interface AssembleCaptureExtras {
  grab?: MarkerImageGrabFn;
  gpuCue?: GpuCueOptions;
}

// Assemble the captured PNG frames + resource samples in `dir` into a launch-capture@1 record (mprr dual-packet)
// and write capture.json. Split out from the cleanroom-gated ffmpeg CAPTURE that PRODUCES the frames, so this
// pure file-assembly around the unit-tested builder is itself directly unit-testable with fixture frames.
export function assembleCaptureFromDir(dir: string, builder: CaptureBuilder, extras: AssembleCaptureExtras = {}): LaunchCaptureRecord {
  const frameFiles = frameFilesInSequence(readdirSync(dir));
  if (frameFiles.length === 0) {
    throw new Error('no frames were captured (is ffmpeg installed + did the capture run long enough?)');
  }
  // Align each frame to REAL wall-clock via its PNG mtime, NOT startMs + i/fps -- that removes ffmpeg's startup lag so
  // every frame takes its true nearest CPU/RAM/disk sample. The ring stamps each frame with the time ffmpeg grabbed it
  // from the screen, or with its arrival when capture-meta.json's frameClock says so (LBA-REQ-117). The mtime and the
  // PowerShell sampler's UnixTimeMilliseconds share the one Windows clock, so they compare directly.
  const frames = frameFiles.map((image, i) => {
    const st = statSync(path.join(dir, image));
    return { index: i, imageFile: image, imageBytes: st.size, ms: st.mtimeMs, frameNumber: Number(FRAME_FILE.exec(image)![1]) };
  });
  const firstFrameMs = frames[0].ms;
  const resourceSamples = readResourceSamples(dir);
  let meta: CaptureMetadata = captureMetadataForPlatform('win32');
  const metaFile = path.join(dir, 'capture-meta.json');
  if (existsSync(metaFile)) {
    const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as Partial<CaptureMetadata>;
    readCaptureOffsets(parsed);
    if ((parsed.workload === 'labview-launch' || parsed.workload === 'desktop-capture')
      && ['WIN', 'LINUX'].includes(String(parsed.plane))
      && (CAPTURE_SOURCES as readonly string[]).includes(String(parsed.source))) {
      meta = parsed as CaptureMetadata;
    }
  }
  // A frame the ring deferred or lost has a short packet but no PNG: frames[] keeps only the frames with an image (its
  // index stays their position, which markers and clips rely on), and the dual-packet receipt counts the missing ones.
  const withoutPayload = framesWithoutPayload(dir);
  const record = builder.buildLaunchCapture({
    frames,
    resourceSamples,
    startMs: firstFrameMs,
    fps: captureFpsOf(meta),
    meta,
    ...(withoutPayload.length > 0 ? { framesWithoutPayload: withoutPayload } : {}),
  });
  // #134: the GPU series (additive; a capture without gpu.json is assembled exactly as before) and the automatic
  // GPU agent cues (memory rise = model load, utilization rise = compute) on the shared marker grab.
  const gpu = readGpuSeries(dir);
  attachGpuSeries(record, gpu);
  if (gpu && gpu.header.available && extras.grab) {
    const cues = gpuCueMarkers(record, gpuCues(gpu.samples, { platform: meta.plane, ...extras.gpuCue }), extras.grab);
    // The builder emits no markers; the correlator's user-click markers are appended later.
    if (cues.length > 0) record.markers = cues;
  }
  const operatorTriggers = readOperatorTriggers(dir, CAPTURE_FRAMES_FILE);
  if (operatorTriggers.length > 0) {
    record.operatorTriggers = operatorTriggers;
    const existing = Array.isArray(record.markers) ? (record.markers as Array<Record<string, unknown>>) : [];
    record.markers = [...existing, ...operatorTriggerMarkers(record, operatorTriggers, extras.grab)];
  }
  writeFileSync(path.join(dir, 'capture.json'), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}
