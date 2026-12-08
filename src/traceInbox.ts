/**
 * LBA-REQ-141: pure collection planning, NOT a filesystem collector.
 * The native handle/ownership/publication boundary is still blocked (ADR-0102).
 * A plan or matching manifest is never permission to copy, publish or mark an attachment copied.
 */
export interface TraceInboxMember {
  name: string;
  kind: 'dett' | 'iotrace';
  sequence: number;
}

export interface TraceInboxDigest extends TraceInboxMember {
  bytes: number;
  sha256: string;
}

export class TraceInboxError extends Error {
  constructor(readonly code: 'invalid-name' | 'competing-set' | 'duplicate' | 'stale' | 'missing' | 'gap' | 'invalid-digest',
    message: string) {
    super(message);
    this.name = 'TraceInboxError';
  }
}

function members(names: readonly string[]): TraceInboxMember[] {
  const found: TraceInboxMember[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name || name === '.' || name === '..' || /[\\/:<>?"*|\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
      throw new TraceInboxError('invalid-name', 'Inbox enumeration must contain only exact Windows basenames.');
    }
    const lower = name.toLowerCase();
    const split = /^niiotrace\.(\d{6})\.xml$/.exec(lower);
    let member: TraceInboxMember;
    if (lower === 'dett.txt') member = { name, kind: 'dett', sequence: 0 };
    else if (lower === 'niiotrace.xml') member = { name, kind: 'iotrace', sequence: 0 };
    else if (split && Number(split[1]) > 0) member = { name, kind: 'iotrace', sequence: Number(split[1]) };
    else {
      // Other documents are not wildcard candidates. Known NI files and alternate split families are ambiguous.
      if (/^niiotrace(?:[.]|$)/.test(lower) || /^dett[.]/.test(lower)
        || /\.(?:det|nitrace)$/.test(lower) || /\.\d{6}\.xml$/.test(lower)) {
        throw new TraceInboxError('competing-set', 'Remove competing or malformed NI trace exports from the inbox, then retry.');
      }
      continue;
    }
    if (seen.has(lower)) throw new TraceInboxError('duplicate', 'The inbox contains duplicate case-insensitive trace names.');
    seen.add(lower);
    found.push(member);
  }
  return found.sort((a, b) => a.kind === b.kind ? a.sequence - b.sequence : a.kind === 'dett' ? -1 : 1);
}

/** Must be evaluated under the future exclusive reservation BEFORE the NI writers start. Never clears files. */
export function assertTraceInboxEmpty(names: readonly string[]): void {
  if (members(names).length) throw new TraceInboxError('stale', 'Archive the previous traces, then recheck before starting the NI writers.');
}

/** Exact top-level names, preserving case; no split-size or last-part-size assumption. */
export function planTraceInbox(names: readonly string[]): TraceInboxMember[] {
  const found = members(names);
  if (!found.some((file) => file.kind === 'dett')) throw new TraceInboxError('missing', 'Finish exporting dett.txt, then retry collection.');
  const xml = found.filter((file) => file.kind === 'iotrace');
  if (!xml.length || xml[0].sequence !== 0) throw new TraceInboxError('missing', 'Restore niiotrace.xml, then retry collection.');
  for (let index = 0; index < xml.length; index += 1) {
    if (xml[index].sequence !== index) {
      throw new TraceInboxError('gap', `Missing part ${String(index).padStart(6, '0')}; restore the part and retry.`);
    }
  }
  return found;
}

/** Validates evidence supplied by a future safe-handle hasher, not path metadata or mtimes. */
export function traceInboxManifest(entries: readonly TraceInboxDigest[]): TraceInboxDigest[] {
  const plan = planTraceInbox(entries.map((entry) => entry.name));
  if (plan.length !== entries.length) throw new TraceInboxError('invalid-digest', 'The trace manifest contains unrelated files.');
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  return plan.map((member) => {
    const entry = byName.get(member.name)!;
    if (entry.kind !== member.kind || entry.sequence !== member.sequence
      || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new TraceInboxError('invalid-digest', 'Each required trace needs a positive byte length and a SHA-256 digest from its regular file handle.');
    }
    return { ...member, bytes: entry.bytes, sha256: entry.sha256 };
  });
}

/** Exact names AND lengths/digests; equality alone does not establish ownership, stability or safe publication. */
export function sameTraceInboxManifest(left: readonly TraceInboxDigest[], right: readonly TraceInboxDigest[]): boolean {
  const a = traceInboxManifest(left);
  const b = traceInboxManifest(right);
  return a.length === b.length && a.every((entry, index) => entry.name === b[index].name
    && entry.bytes === b[index].bytes && entry.sha256 === b[index].sha256);
}
