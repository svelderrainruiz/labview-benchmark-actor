import { createHash } from 'node:crypto';
import { GitHubIssueWriteError, WRITE_TARGETS } from './githubIssueWriter';
import type { FilingEvidence, FilingKind, FilingLabelledValue, FilingRequest, FilingResult, RunPurpose, RunSubject } from './issueFiling';
import { RUN_CLASSIFICATIONS } from './runClassification';

// LBA-REQ-134 (#205): files the pinned DRS station's finding drafts (DRS-REQ-027, drs-findings-draft@1)
// through the one filing pipeline (LBA-REQ-131 to LBA-REQ-133).

export const FINDINGS_SCRIPT = 'draft-findings.ps1';
export const FINDING_DRAFT_SCHEMA = 'drs-findings-draft@1';

export type FindingDraftKind = 'marker' | 'timing-gap' | 'trace-check';

export interface FindingDraftEvidence {
  readonly kind: FindingDraftKind;
  readonly relative_time_s: number;
  readonly absolute_time: string;
  readonly duration_s: number;
  readonly step_id?: string;
  readonly ni_test_id?: string;
  readonly excerpt?: string;
}

export interface FindingDraft {
  readonly schema: typeof FINDING_DRAFT_SCHEMA;
  readonly run_id: string;
  readonly kind: FindingDraftKind;
  readonly verdict?: 'fail' | 'warn';
  readonly title: string;
  readonly body_markdown: string;
  readonly proposed_target: string;
  readonly preselected: boolean;
  readonly locator: string;
  readonly fingerprint: string;
  readonly evidence: readonly FindingDraftEvidence[];
  readonly environment: { readonly labview: string; readonly os: string; readonly commit: string };
}

const LBA_TARGET = 'svelderrainruiz/labview-benchmark-actor';
const SUBJECT_TARGETS: Readonly<Record<RunSubject, string>> = Object.freeze({
  'labview-icon-editor': 'labview-benchmark-actor-plugins/labview-icon-editor',
  'actor-framework': 'labview-benchmark-actor-plugins/actor-framework',
});
const PROPOSED_TARGETS: readonly string[] = [LBA_TARGET, ...Object.values(SUBJECT_TARGETS)];
const DRAFT_KEYS = ['schema', 'run_id', 'kind', 'verdict', 'title', 'body_markdown', 'proposed_target', 'preselected',
  'locator', 'fingerprint', 'evidence', 'environment'];
const EVIDENCE_KEYS = ['kind', 'relative_time_s', 'absolute_time', 'duration_s', 'step_id', 'ni_test_id', 'excerpt'];
const RUN_ID = /^[Rr][Uu][Nn]-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const ABSOLUTE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;
const LOCATORS: Readonly<Record<FindingDraftKind, RegExp>> = Object.freeze({
  marker: /^station-marker:(0|[1-9][0-9]*)$/,
  'timing-gap': /^group:(0|[1-9][0-9]*)\|channel:(0|[1-9][0-9]*)\|sample:(0|[1-9][0-9]*)$/,
  'trace-check': /^[a-z0-9-]+\|(dett|iotrace|run)$/,
});

/** DRS's fingerprint: the first 16 lowercase hex digits of SHA-256 over `drs-finding/v1|<run_id>|<kind>|<locator>`. */
export function findingFingerprint(runId: string, kind: string, locator: string): string {
  return createHash('sha256').update(`drs-finding/v1|${runId}|${kind}|${locator}`, 'utf8').digest('hex').slice(0, 16);
}

class DraftContractError extends Error {}
const outside = (reason: string): never => {
  throw new DraftContractError(`The station returned findings outside ${FINDING_DRAFT_SCHEMA} (${reason}). Nothing was filed. Reinstall the pinned station release.`);
};
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON Schema lengths count code points, not UTF-16 units.
const codePoints = (text: string): number => [...text].length;

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[], field: string): void {
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.includes(key)) || required.some((key) => !keys.includes(key))) outside(`${field} fields`);
}

function text(value: unknown, field: string, min: number, max: number, pattern?: RegExp): string {
  if (typeof value !== 'string' || codePoints(value) < min || codePoints(value) > max || (pattern && !pattern.test(value))) outside(field);
  return value as string;
}

function checkEvidence(value: unknown): FindingDraftEvidence {
  if (!isRecord(value)) return outside('evidence item');
  exactKeys(value, EVIDENCE_KEYS, EVIDENCE_KEYS.slice(0, 4), 'evidence');
  if (typeof value.kind !== 'string' || !Object.prototype.hasOwnProperty.call(LOCATORS, value.kind)) outside('evidence kind');
  if (typeof value.relative_time_s !== 'number' || !Number.isFinite(value.relative_time_s)) outside('relative time');
  if (typeof value.duration_s !== 'number' || !Number.isFinite(value.duration_s) || value.duration_s < 0) outside('duration');
  text(value.absolute_time, 'absolute time', 0, 64, ABSOLUTE_TIME);
  if (value.step_id !== undefined) text(value.step_id, 'step ID', 0, 200, /^(ie|af)\/\d+\/\d+\/\d+$/);
  if (value.ni_test_id !== undefined) text(value.ni_test_id, 'NI test ID', 0, 200, /^\d+$/);
  if (value.excerpt !== undefined) text(value.excerpt, 'excerpt', 0, 1000);
  return Object.freeze({ ...value }) as unknown as FindingDraftEvidence;
}

function checkDraft(value: unknown, runId: string): FindingDraft {
  if (!isRecord(value)) return outside('draft');
  exactKeys(value, DRAFT_KEYS, DRAFT_KEYS.filter((key) => key !== 'verdict'), 'draft');
  if (value.schema !== FINDING_DRAFT_SCHEMA) outside('schema');
  const draftRunId = text(value.run_id, 'run ID', 0, 64, RUN_ID);
  if (draftRunId.toLowerCase() !== runId.toLowerCase()) outside('a draft for another run');
  const kind = value.kind as FindingDraftKind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(LOCATORS, kind)) outside('kind');
  const locator = text(value.locator, 'locator', 1, 200, LOCATORS[kind]);
  if (value.preselected !== (kind !== 'marker')) outside('preselection');
  if (kind === 'trace-check' ? value.verdict !== 'fail' && value.verdict !== 'warn' : value.verdict !== undefined) outside('verdict');
  text(value.title, 'title', 1, 200);
  text(value.body_markdown, 'body', 1, 2000);
  if (!PROPOSED_TARGETS.includes(value.proposed_target as string)) outside('proposed target');
  const fingerprint = text(value.fingerprint, 'fingerprint', 16, 16, /^[0-9a-f]{16}$/);
  if (fingerprint !== findingFingerprint(draftRunId, kind, locator)) outside('a fingerprint that does not match its run, kind and locator');
  if (!Array.isArray(value.evidence)) outside('evidence');
  const environment = value.environment;
  if (!isRecord(environment)) return outside('environment');
  exactKeys(environment, ['labview', 'os', 'commit'], ['labview', 'os', 'commit'], 'environment');
  text(environment.labview, 'LabVIEW version', 0, 120);
  text(environment.os, 'OS', 0, 80);
  text(environment.commit, 'commit', 0, 64, /^([0-9a-fA-F]{7,64})?$/);
  return Object.freeze({
    ...value,
    evidence: Object.freeze((value.evidence as unknown[]).map(checkEvidence)),
    environment: Object.freeze({ ...environment }),
  }) as unknown as FindingDraft;
}

/**
 * Reads the station's one success line `{"code":0,"drafts":[...]}` for this run. Every draft must match
 * drs-findings-draft@1, belong to the run and carry its recomputed fingerprint; one bad draft refuses all of them.
 */
export function parseFindingDrafts(stdout: string, runId: string): readonly FindingDraft[] {
  const line = stdout.replace(/\r?\n$/, '');
  if (!line || /[\r\n]/.test(line)) outside('not one line');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return outside('not JSON');
  }
  if (!isRecord(parsed) || parsed.code !== 0 || !Array.isArray(parsed.drafts) || Object.keys(parsed).length !== 2) outside('result');
  const drafts = ((parsed as { drafts: unknown[] }).drafts).map((draft) => checkDraft(draft, runId));
  if (new Set(drafts.map((draft) => draft.fingerprint)).size !== drafts.length) outside('duplicate fingerprints');
  return Object.freeze(drafts);
}

const FILING_KINDS: Readonly<Record<FindingDraftKind, FilingKind>> = Object.freeze({
  marker: 'station-marker', 'timing-gap': 'timing-gap', 'trace-check': 'trace-check',
});

const unique = (values: readonly (string | undefined)[]): string[] => [...new Set(values.filter((v): v is string => !!v))];

/** The run's own subject and purpose, from the classification its capture recorded at Start. */
export function classifiedRun(recorded: unknown): { subject: RunSubject; purpose: RunPurpose } | undefined {
  if (typeof recorded !== 'string' || recorded === 'none' || !(RUN_CLASSIFICATIONS as readonly string[]).includes(recorded)) return undefined;
  const cut = recorded.lastIndexOf('-');
  return { subject: recorded.slice(0, cut) as RunSubject, purpose: recorded.slice(cut + 1) as RunPurpose };
}

/**
 * The target offered first. DRS proposes LBA for marker and timing drafts when the capture names no subject (LBA
 * records it as meta.runClassification, which DRS v0.3.0 does not read), so those default to the run's own plugin
 * repository; a trace check concerns the capture itself and keeps DRS's proposal.
 */
export function defaultTarget(draft: FindingDraft, subject: RunSubject): string {
  return draft.kind !== 'trace-check' && draft.proposed_target === LBA_TARGET ? SUBJECT_TARGETS[subject] : draft.proposed_target;
}

/** The filing request for one draft. Only decision 7's evidence is passed; the pipeline redacts and renders it. */
export function draftFilingRequest(
  draft: FindingDraft,
  context: { target: string; run: { id: string; subject: RunSubject; purpose: RunPurpose }; versions: { lba: string; drs: string } },
): FilingRequest {
  const many = draft.evidence.length > 1;
  const label = (name: string, index: number) => (many ? `${name} ${index + 1}` : name);
  const times: FilingLabelledValue[] = draft.evidence.flatMap((item, index) => [
    { label: label('from capture start', index), value: `${item.relative_time_s} s` },
    { label: label('UTC', index), value: item.absolute_time },
  ]);
  const durations: FilingLabelledValue[] = draft.evidence.map((item, index) => ({ label: label('duration', index), value: `${item.duration_s} s` }));
  // Excerpts are filed only where their trace is known: a trace check's dett or iotrace subject.
  const subject = draft.kind === 'trace-check' ? draft.locator.split('|')[1] : undefined;
  const traceSource: 'dett' | 'ni-io-trace' | undefined = subject === 'dett' ? 'dett' : subject === 'iotrace' ? 'ni-io-trace' : undefined;
  const excerpts = traceSource
    ? draft.evidence.filter((item) => item.excerpt).map((item) => ({ source: traceSource, text: item.excerpt as string }))
    : [];
  const env = draft.environment;
  const evidence: FilingEvidence = {
    verdict: draft.verdict ?? (draft.kind === 'marker' ? 'station marker' : 'timing gap'),
    description: draft.body_markdown.replace(/`/g, '').replace(/\s+/g, ' ').trim(),
    stepIds: unique(draft.evidence.map((item) => item.step_id)),
    niTestIds: unique(draft.evidence.map((item) => item.ni_test_id)),
    times,
    durations,
    environment: {
      ...(env.labview ? { labview: env.labview } : {}),
      ...(env.os ? { os: env.os } : {}),
      ...(env.commit ? { commit: env.commit } : {}),
      lba: context.versions.lba,
      drs: context.versions.drs,
    },
    ...(excerpts.length ? { excerpts } : {}),
  };
  return {
    target: context.target,
    kind: FILING_KINDS[draft.kind],
    title: draft.title,
    evidence,
    fingerprint: draft.fingerprint,
    run: { ...context.run },
  };
}

export type DraftedFindings =
  | { readonly status: 'unsupported' }
  | { readonly status: 'drafted'; readonly drafts: readonly FindingDraft[]; readonly drsVersion: string };

export interface FindingsUi {
  /** Offers the drafts with `preselected` ones checked; undefined or none means file nothing. */
  readonly pickDrafts: (drafts: readonly FindingDraft[]) => Promise<readonly FindingDraft[] | undefined>;
  /** Offers the write targets with `proposed` first; undefined skips this draft. */
  readonly pickTarget: (draft: FindingDraft, targets: readonly string[], proposed: string) => Promise<string | undefined>;
}

export interface FileFindingsDependencies {
  readonly runId: string;
  /** The classification the run's capture recorded at Start (runClassification.ts). */
  readonly recordedRun: () => Promise<string | undefined>;
  readonly draft: () => Promise<DraftedFindings>;
  readonly ui: FindingsUi;
  /** fileWithConfirmation with its dependencies bound; one preview and decision per draft. */
  readonly file: (request: FilingRequest) => Promise<FilingResult>;
  readonly lbaVersion: string;
}

export interface FindingOutcome {
  readonly fingerprint: string;
  readonly title: string;
  readonly target?: string;
  /** `unconfirmed`: the write was sent but its result is unknown, so the issue or comment may exist on GitHub. */
  readonly outcome: 'filed' | 'commented' | 'cancelled' | 'skipped' | 'refused' | 'unconfirmed';
  readonly url?: string;
  readonly cause?: string;
}

export type FileFindingsResult =
  | { readonly status: 'unclassified' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'no-findings' }
  | { readonly status: 'nothing-selected' }
  | { readonly status: 'done'; readonly outcomes: readonly FindingOutcome[] };

/**
 * Drafts the run's findings with the pinned station, lets the developer choose drafts and a target for each, and
 * files each one through its own preview and confirmation. A refused draft does not stop the others.
 */
export async function fileFindingsFromRun(deps: FileFindingsDependencies): Promise<FileFindingsResult> {
  let recorded: string | undefined;
  try {
    recorded = await deps.recordedRun();
  } catch {
    recorded = undefined;
  }
  const run = classifiedRun(recorded);
  if (!run) return { status: 'unclassified' };
  const drafted = await deps.draft();
  if (drafted.status === 'unsupported') return { status: 'unsupported' };
  if (drafted.drafts.length === 0) return { status: 'no-findings' };
  const offered = new Set(drafted.drafts);
  const picked = await deps.ui.pickDrafts(drafted.drafts);
  const selected = (picked ?? []).filter((draft) => offered.has(draft));
  if (selected.length === 0) return { status: 'nothing-selected' };
  const outcomes: FindingOutcome[] = [];
  for (const draft of selected) {
    const base = { fingerprint: draft.fingerprint, title: draft.title };
    const target = await deps.ui.pickTarget(draft, [...WRITE_TARGETS], defaultTarget(draft, run.subject));
    if (target === undefined) {
      outcomes.push({ ...base, outcome: 'skipped' });
      continue;
    }
    if (!(WRITE_TARGETS as readonly string[]).includes(target)) {
      outcomes.push({ ...base, target, outcome: 'refused', cause: 'the target is not an allowed repository.' });
      continue;
    }
    try {
      const result = await deps.file(draftFilingRequest(draft, {
        target, run: { id: deps.runId, ...run }, versions: { lba: deps.lbaVersion, drs: drafted.drsVersion },
      }));
      if (result.outcome === 'filed') outcomes.push({ ...base, target, outcome: 'filed', url: result.issue.htmlUrl });
      else if (result.outcome === 'commented') outcomes.push({ ...base, target, outcome: 'commented', url: result.comment.htmlUrl });
      else outcomes.push({ ...base, target, outcome: 'cancelled' });
    } catch (error) {
      const unconfirmed = error instanceof GitHubIssueWriteError && error.kind === 'write';
      outcomes.push({ ...base, target, outcome: unconfirmed ? 'unconfirmed' : 'refused', cause: error instanceof Error ? error.message : String(error) });
    }
  }
  return { status: 'done', outcomes };
}

const COUNTED = ['filed', 'commented', 'unconfirmed', 'cancelled', 'skipped', 'refused'] as const;

/** The lines Output shows for one run of the command; the first is also the notification. No path is included. */
export function findingsResultLines(result: FileFindingsResult): string[] {
  switch (result.status) {
    case 'unclassified':
      return ['Nothing was filed: the run was not recorded at capture Start as an icon editor or actor-framework test or benchmark run. '
        + 'Set labviewBenchmarkActor.runClassification in the workspace settings before Start of the next capture.'];
    case 'unsupported':
      return ['Nothing was filed: the pinned DIAdem Reviewer Station cannot draft findings (it has no tools/draft-findings.ps1).'];
    case 'no-findings':
      return ['Nothing was filed: the station drafted no findings for this run.'];
    case 'nothing-selected':
      return ['Nothing was filed: no finding was selected.'];
    default: {
      const counts = COUNTED.map((outcome) => [outcome, result.outcomes.filter((item) => item.outcome === outcome).length] as const)
        .filter(([, count]) => count > 0).map(([outcome, count]) => `${count} ${outcome}`);
      return [`Findings: ${counts.join(', ')}.`, ...result.outcomes.map((item) => {
        const where = item.target ? ` on ${item.target}` : '';
        const detail = item.url ? `: ${item.url}` : item.cause ? `: ${item.cause}` : '';
        return `${item.fingerprint} "${item.title}"${where} ${item.outcome}${detail}`;
      })];
    }
  }
}
