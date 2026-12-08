/** LBA-REQ-141: capture-clock observations, never a review-host timezone fallback. */
export interface CaptureOffsets {
  utcOffsetMinutes: number;
  stopUtcOffsetMinutes: number;
}

function offset(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 840;
}

export function captureOffsetAtBoundary(platform: NodeJS.Platform, clock: Date): number | undefined {
  if (platform !== 'win32') return undefined;
  const minutes = -clock.getTimezoneOffset();
  if (!offset(minutes)) throw new Error('The capture clock returned an invalid UTC offset.');
  return minutes === 0 ? 0 : minutes;
}

/** Both fields are committed together after Stop; a changed offset remains evidence, not silently corrected. */
export function captureOffsetPair(start: number | undefined, stop: number | undefined): CaptureOffsets | undefined {
  if (start === undefined && stop === undefined) return undefined;
  if (!offset(start) || !offset(stop)) throw new Error('Capture UTC offsets require two integer minutes east of UTC in [-840, 840].');
  return { utcOffsetMinutes: start, stopUtcOffsetMinutes: stop };
}

/** Missing historical metadata is allowed; partial or malformed metadata is not. */
export function readCaptureOffsets(meta: unknown): CaptureOffsets | undefined {
  if (meta === undefined || meta === null) return undefined;
  if (typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Capture metadata must be an object.');
  const record = meta as Record<string, unknown>;
  if (!('utcOffsetMinutes' in record) && !('stopUtcOffsetMinutes' in record)) return undefined;
  if (!offset(record.utcOffsetMinutes) || !offset(record.stopUtcOffsetMinutes)) {
    throw new Error('Capture UTC offsets require two integer minutes east of UTC in [-840, 840].');
  }
  return { utcOffsetMinutes: record.utcOffsetMinutes, stopUtcOffsetMinutes: record.stopUtcOffsetMinutes };
}
