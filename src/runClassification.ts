import { readFileSync } from 'node:fs';
import * as path from 'node:path';

/**
 * LBA-REQ-133 (operator, 10 Dec): what a run is for, recorded in capture-meta.json at capture Start from
 * `labviewBenchmarkActor.runClassification` and copied into capture.json. Only a recorded icon editor or
 * actor-framework test or benchmark run may be filed publicly; `none` never may.
 */
export const RUN_CLASSIFICATIONS = [
  'none',
  'labview-icon-editor-test',
  'labview-icon-editor-benchmark',
  'actor-framework-test',
  'actor-framework-benchmark',
] as const;
export type RunClassification = (typeof RUN_CLASSIFICATIONS)[number];

const isRunClassification = (value: unknown): value is RunClassification =>
  typeof value === 'string' && (RUN_CLASSIFICATIONS as readonly string[]).includes(value);

/** The value Start records: the setting when it is a known classification, otherwise `none`. */
export function runClassificationSetting(value: unknown): RunClassification {
  return isRunClassification(value) ? value : 'none';
}

/** The classification capture.json records for a run folder, or undefined when it has none or cannot be read. */
export function readRecordedRunClassification(runFolder: string): RunClassification | undefined {
  try {
    const record: unknown = JSON.parse(readFileSync(path.join(runFolder, 'capture.json'), 'utf8'));
    const meta = record !== null && typeof record === 'object' ? (record as { meta?: unknown }).meta : undefined;
    const recorded = meta !== null && typeof meta === 'object' ? (meta as { runClassification?: unknown }).runClassification : undefined;
    return isRunClassification(recorded) ? recorded : undefined;
  } catch {
    return undefined;
  }
}
