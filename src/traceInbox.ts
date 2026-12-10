/**
 * LBA-REQ-141: pure collection planning, NOT a filesystem collector.
 * Discovery matches DRS: one DETT `.txt` export of any name and one NI I/O Trace XML family of any base name.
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

interface XmlCandidate extends TraceInboxMember {
  base: string;
  split: boolean;
}

interface Candidates {
  dett: TraceInboxMember[];
  xml: XmlCandidate[];
  competing: number;
}

// As DRS `orderedIoTraceXmlFiles`: `<base>.NNNNNN.xml` is part NNNNNN of `<base>.xml`.
const SPLIT_PART = /^(.*?)\.(\d{6})\.xml$/i;

/**
 * Lower-case suffixes of every name the planner classifies (DETT, XML base or part, competing export). Any other name
 * (e.g. desktop.ini) is ignored; the collection helper's final inbox checks compare only names with these suffixes.
 */
export const TRACE_INBOX_CANDIDATE_SUFFIXES: readonly string[] = Object.freeze(['.txt', '.xml', '.det', '.nitrace', '.csv']);

/** Classifies by extension as DRS `traceKindOf` does; other files (e.g. desktop.ini) are not candidates. */
function candidates(names: readonly string[]): Candidates {
  const found: Candidates = { dett: [], xml: [], competing: 0 };
  const seen = new Set<string>();
  for (const name of names) {
    if (!name || name === '.' || name === '..' || /[\\/:<>?"*|\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
      throw new TraceInboxError('invalid-name', 'Inbox enumeration must contain only exact Windows basenames.');
    }
    const lower = name.toLowerCase();
    if (!TRACE_INBOX_CANDIDATE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) continue;
    const split = SPLIT_PART.exec(name);
    if (lower.endsWith('.txt')) found.dett.push({ name, kind: 'dett', sequence: 0 });
    else if (split) found.xml.push({ name, kind: 'iotrace', sequence: Number(split[2]), base: split[1], split: true });
    else if (lower.endsWith('.xml')) found.xml.push({ name, kind: 'iotrace', sequence: 0, base: name.slice(0, -4), split: false });
    // The collector copies only the .txt and the XML family; a leftover binary or CSV export makes the run ambiguous for DRS.
    else found.competing += 1;
    if (seen.has(lower)) throw new TraceInboxError('duplicate', 'The inbox contains duplicate case-insensitive trace names.');
    seen.add(lower);
  }
  return found;
}

/** Must be evaluated under the future exclusive reservation BEFORE the NI writers start. Never clears files. */
export function assertTraceInboxEmpty(names: readonly string[]): void {
  const found = candidates(names);
  if (found.dett.length || found.xml.length || found.competing) {
    throw new TraceInboxError('stale', 'Archive the previous traces, then recheck before starting the NI writers.');
  }
}

/** Exact top-level names, preserving case; no split-size or last-part-size assumption. DETT first, then XML by sequence. */
export function planTraceInbox(names: readonly string[]): TraceInboxMember[] {
  const { dett, xml, competing } = candidates(names);
  if (competing) {
    throw new TraceInboxError('competing-set',
      'Remove the .det, .nitrace or .csv export from the inbox; collection takes only the DETT .txt and the NI I/O Trace XML family. Then retry.');
  }
  if (dett.length > 1) {
    throw new TraceInboxError('competing-set', `The inbox holds ${dett.length} .txt files; keep only one DETT .txt export, then retry.`);
  }
  if (new Set(xml.map((file) => file.base.toLowerCase())).size > 1) {
    throw new TraceInboxError('competing-set', 'The inbox holds more than one NI I/O Trace XML family; keep only one, then retry.');
  }
  const parts = xml.filter((file) => file.split).sort((a, b) => a.sequence - b.sequence);
  if (parts.length && parts[0].sequence === 0) {
    throw new TraceInboxError('competing-set', 'Part 000000 is not an NI I/O Trace split; remove it from the inbox, then retry.');
  }
  if (!dett.length) throw new TraceInboxError('missing', 'In DETT, use File » Export to write the .txt into the inbox, then retry.');
  if (!xml.length) throw new TraceInboxError('missing', 'Export or save the NI I/O Trace XML into the inbox, then retry.');
  const base = xml.find((file) => !file.split);
  if (!base) {
    throw new TraceInboxError('missing', `Restore ${parts[0].base}.xml, the base of the split NI I/O Trace XML family, then retry collection.`);
  }
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].sequence !== index + 1) {
      throw new TraceInboxError('gap', `Missing part ${String(index + 1).padStart(6, '0')}; restore the part and retry.`);
    }
  }
  return [dett[0], base, ...parts].map(({ name, kind, sequence }) => ({ name, kind, sequence }));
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
