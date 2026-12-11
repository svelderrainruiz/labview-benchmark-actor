import type { CreatedGitHubComment, CreatedGitHubIssue, GitHubIssueWriter } from './githubIssueWriter';
import { RUN_CLASSIFICATIONS } from './runClassification';

// LBA-REQ-131 to LBA-REQ-133 (#204): the one filing pipeline for #205 and #208.

export type FilingKind = 'timing-gap' | 'trace-check' | 'station-marker' | 'manual-test-report';
export type RunSubject = 'labview-icon-editor' | 'actor-framework';
export type RunPurpose = 'test' | 'benchmark';

const KIND_LABELS: Readonly<Record<FilingKind, readonly string[]>> = Object.freeze({
  'timing-gap': ['found-by-lba', 'drs-finding', 'timing-gap'],
  'trace-check': ['found-by-lba', 'drs-finding', 'trace-check'],
  'station-marker': ['found-by-lba', 'drs-finding'],
  'manual-test-report': ['found-by-lba', 'manual-test'],
});
const RUN_SUBJECTS: readonly RunSubject[] = ['labview-icon-editor', 'actor-framework'];
const RUN_PURPOSES: readonly RunPurpose[] = ['test', 'benchmark'];
export const FINGERPRINT_PREFIX = 'LBA fingerprint: ';
export const SBOM_PREFIX = 'LBA machine SBOM: ';

export interface FilingRequest {
  readonly target: string;
  readonly kind: FilingKind;
  readonly title: string;
  /** Only decision 7's fields; the pipeline renders the body from them. */
  readonly evidence: FilingEvidence;
  readonly fingerprint: string;
  /** The developer's declaration of what the run tested (decision 7). */
  readonly run: { readonly id: string; readonly subject: string; readonly purpose: string };
  /** Attachments are on HOLD (#221); any attachment refuses the filing. */
  readonly attachments?: readonly unknown[];
}

export interface FilingLabelledValue { readonly label: string; readonly value: string }

/**
 * Operator decision 7's public evidence, and nothing else: verdict, the one-line
 * description, step and NI test IDs, times, durations, the LabVIEW/OS/commit
 * environment and DETT/I/O Trace excerpts. Kind and run ID come from the request.
 * Unknown fields are refused, so no whole-run dump or SBOM can be passed through.
 */
export interface FilingEvidence {
  readonly verdict: string;
  readonly description: string;
  readonly stepIds?: readonly string[];
  readonly niTestIds?: readonly string[];
  readonly times?: readonly FilingLabelledValue[];
  readonly durations?: readonly FilingLabelledValue[];
  /** LabVIEW, OS and commit of the run; the LBA and DRS releases that found and drafted it. */
  readonly environment?: { readonly labview?: string; readonly os?: string; readonly commit?: string; readonly lba?: string; readonly drs?: string };
  readonly excerpts?: readonly { readonly source: 'dett' | 'ni-io-trace'; readonly text: string }[];
}

export const EVIDENCE_LIMITS = Object.freeze({
  lineChars: 300, descriptionChars: 2000, listItems: 50, excerpts: 5, excerptLines: 40, excerptChars: 4000,
});

export interface RedactionContext {
  /** OS user names and the GitHub login; each is replaced as a whole word. */
  readonly userNames: readonly string[];
}

export interface FilingPreview {
  readonly action: 'issue' | 'comment';
  readonly target: string;
  readonly account: string;
  readonly title: string;
  readonly labels: readonly string[];
  /** Exact text that will be sent, footer included. */
  readonly body: string;
  readonly fingerprint: string;
  /** SHA-256 of the run machine's SBOM; only this digest is public (ops #78). */
  readonly machineSbomSha256: string;
  readonly runId: string;
  readonly runSubject: RunSubject;
  readonly runPurpose: RunPurpose;
  readonly attachments: readonly never[];
  /** For action 'comment': the open issue that already carries the fingerprint. */
  readonly duplicate?: { readonly number: number; readonly htmlUrl: string };
}

export type FilingDecision = 'confirm' | 'cancel';

export interface FilingDependencies {
  readonly writer: Pick<GitHubIssueWriter, 'createIssue' | 'createComment' | 'findOpenIssuesWithLine'>;
  /** The signed-in VS Code GitHub account shown in the preview. */
  readonly account: string;
  readonly redaction: RedactionContext;
  /** Shows the preview and returns the developer's decision for this one issue or comment. */
  readonly confirm: (preview: FilingPreview) => Promise<FilingDecision>;
  /**
   * Operator decision (10 Dec): filing is refused until a valid SBOM exists for
   * the run's machine. Resolves to the SBOM's SHA-256; anything else refuses.
   */
  readonly machineSbom?: () => Promise<{ readonly sha256: string }>;
  /**
   * Operator decision (10 Dec): the run's classification as its capture recorded it at Start
   * (see runClassification.ts); anything other than the request's subject-purpose refuses.
   */
  readonly recordedRun?: (runId: string) => Promise<string | undefined>;
  /** Runs after confirmation, before the write; throws to refuse (e.g. account changed). */
  readonly beforeWrite?: () => Promise<void>;
}

export type FilingResult =
  | { readonly outcome: 'filed'; readonly preview: FilingPreview; readonly issue: CreatedGitHubIssue }
  | { readonly outcome: 'commented'; readonly preview: FilingPreview; readonly comment: CreatedGitHubComment }
  | { readonly outcome: 'cancelled'; readonly preview: FilingPreview };

export class IssueFilingRefusal extends Error {}

const LINE_BREAK = /\r\n|\r|\n/;
const GITHUB_BODY_LIMIT = 65536;
const GITHUB_TITLE_LIMIT = 256;
// Where a path starts: a file URI; a drive, absolute or drive-relative (C:x); a UNC
// share (\\host, or //host and ///path, never scheme://host); '~' or '~user' then a separator; or
// a '/' or '\' that is not inside a word, number or URL.
const PATH_START = new RegExp([
  String.raw`\bfile:\/{2,}`,
  String.raw`(?<![A-Za-z0-9])[A-Za-z]:(?=[^\s:])`,
  String.raw`\\\\(?=\S)`,
  String.raw`(?<![A-Za-z0-9:\\/])[\\/]{2,}(?=[^\s\\/])`,
  // An empty URL host (scheme:///x) is always a local path.
  String.raw`(?<=:)\/{3,}(?=[^\s/])`,
  String.raw`(?<![A-Za-z0-9])~[A-Za-z0-9._-]*[\\/]`,
  String.raw`(?<![A-Za-z0-9\\/])[\\/](?=[^\s\\/])`,
  // A root or drive then spaces counts only when a later separator is glued to a name ("/ Secret Client/x").
  String.raw`(?<![A-Za-z0-9\\/])[\\/](?=[ \t]+[^\s\\/](?:[^\\/]*[^\s\\/])?[\\/])`,
  String.raw`(?<![A-Za-z0-9])[A-Za-z]:(?=[ \t]+[^\s\\/:](?:[^\\/:]*[^\s\\/:])?[\\/])`,
].join('|'), 'gi');
const TRAILING = ` \t.,;:)*]`;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces everything from the first path start in each line to the line end,
 * minus trailing punctuation. File names may hold spaces, dots, apostrophes,
 * backticks, | and extension-like text, so where a path ends cannot be known;
 * the rest of the line goes with it. Over-redaction is accepted; a leak is not. Linear.
 */
function replacePaths(text: string): string {
  const breaks = text.match(/\r\n|\r|\n/g) ?? [];
  return text.split(LINE_BREAK).map((line) => {
    PATH_START.lastIndex = 0;
    const match = PATH_START.exec(line);
    if (!match) return line;
    let end = line.length;
    while (end > match.index + match[0].length && TRAILING.includes(line[end - 1])) end--;
    return `${line.slice(0, match.index)}<local path>${line.slice(end)}`;
  }).reduce((out, line, index) => out + (index > 0 ? breaks[index - 1] : '') + line, '');
}

/**
 * Renders a field as plain text. GitHub links mentions and issue references after
 * Markdown drops escapes, so '@' and '#' become fullwidth; the rest is backslash-escaped.
 */
function escapeMarkdown(text: string): string {
  return text.replace(/@/g, '\uFF20').replace(/#/g, '\uFF03').replace(/[\\`*_{}[\]()<>!|~&]/g, '\\$&');
}
/** Replaces local paths, then user names. The preview shows this exact output. */
export function redact(text: string, context: RedactionContext): string {
  let result = replacePaths(text);
  const names = [...new Set(context.userNames.map((name) => name.trim()).filter((name) => name.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    result = result.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi'), '<user>');
  }
  return result;
}

/** #250: the path-free reason of a MachineSbomRefusal ("No valid machine SBOM: <reason>."); other errors stay generic. */
function machineSbomRefusalReason(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'MachineSbomRefusal') return undefined;
  const reason = error.message.replace(/^No valid machine SBOM: /, '').replace(/\.$/, '').trim();
  return reason.length > 0 ? reason : undefined;
}

function refuse(reason: string): never {
  throw new IssueFilingRefusal(`Issue filing refused: ${reason} Nothing was filed.`);
}

const KEYS = (value: object) => Object.keys(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function oneLine(value: unknown, field: string, required = false, limit: number = EVIDENCE_LIMITS.lineChars): string | undefined {
  if (value === undefined && !required) return undefined;
  // Code points, as drs-findings-draft@1 counts them, so a draft within its limits is never refused here.
  if (typeof value !== 'string' || /[\r\n]/.test(value) || [...value].length > limit) {
    refuse(`the evidence ${field} must be one line of at most ${limit} characters.`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) refuse(`the evidence ${field} is empty.`);
  return trimmed || undefined;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const extra = KEYS(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) refuse(`the ${field} has fields that decision 7 does not allow (${extra.join(', ')}).`);
}

function list<T>(value: unknown, field: string, item: (entry: unknown) => T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > EVIDENCE_LIMITS.listItems) {
    refuse(`the evidence ${field} must be a list of at most ${EVIDENCE_LIMITS.listItems} entries.`);
  }
  return value.map(item);
}

/** Copies and checks decision 7's evidence; every refusal happens before any request. */
function snapshotEvidence(value: unknown): FilingEvidence {
  if (!isRecord(value)) refuse('the evidence is missing.');
  onlyKeys(value, ['verdict', 'description', 'stepIds', 'niTestIds', 'times', 'durations', 'environment', 'excerpts'], 'evidence');
  const labelled = (field: string) => (entry: unknown): FilingLabelledValue => {
    if (!isRecord(entry)) refuse(`an evidence ${field} entry is invalid.`);
    onlyKeys(entry, ['label', 'value'], `evidence ${field} entry`);
    return { label: oneLine(entry.label, `${field} label`, true)!, value: oneLine(entry.value, `${field} value`, true)! };
  };
  let environment: FilingEvidence['environment'];
  if (value.environment !== undefined) {
    if (!isRecord(value.environment)) refuse('the evidence environment is invalid.');
    onlyKeys(value.environment, ['labview', 'os', 'commit', 'lba', 'drs'], 'evidence environment');
    environment = {
      labview: oneLine(value.environment.labview, 'LabVIEW version'),
      os: oneLine(value.environment.os, 'OS'),
      commit: oneLine(value.environment.commit, 'commit'),
      lba: oneLine(value.environment.lba, 'LBA version'),
      drs: oneLine(value.environment.drs, 'DRS version'),
    };
  }
  const excerpts = list(value.excerpts, 'excerpts', (entry) => {
    if (!isRecord(entry)) refuse('an evidence excerpt is invalid.');
    onlyKeys(entry, ['source', 'text'], 'evidence excerpt');
    if (entry.source !== 'dett' && entry.source !== 'ni-io-trace') refuse('an excerpt must come from DETT or NI I/O Trace.');
    const text = entry.text;
    if (typeof text !== 'string' || !text.trim() || text.length > EVIDENCE_LIMITS.excerptChars
      || text.split(LINE_BREAK).length > EVIDENCE_LIMITS.excerptLines) {
      refuse(`an excerpt must be 1 to ${EVIDENCE_LIMITS.excerptLines} lines and at most ${EVIDENCE_LIMITS.excerptChars} characters.`);
    }
    return { source: entry.source, text: text.replace(/\s+$/, '') } as const;
  });
  if (excerpts.length > EVIDENCE_LIMITS.excerpts) refuse(`at most ${EVIDENCE_LIMITS.excerpts} excerpts are allowed.`);
  return {
    verdict: oneLine(value.verdict, 'verdict', true)!,
    description: oneLine(value.description, 'description', true, EVIDENCE_LIMITS.descriptionChars)!,
    stepIds: list(value.stepIds, 'step IDs', (entry) => oneLine(entry, 'step ID', true)!),
    niTestIds: list(value.niTestIds, 'NI test IDs', (entry) => oneLine(entry, 'NI test ID', true)!),
    times: list(value.times, 'times', labelled('time')),
    durations: list(value.durations, 'durations', labelled('duration')),
    environment,
    excerpts,
  };
}

/**
 * Renders decision 7's fields as Markdown; nothing else reaches the body. Each
 * field is redacted on its own; every field but the fenced excerpts is then
 * escaped, so it shows as plain text and can embed no image, link or HTML.
 */
function renderEvidence(kind: FilingKind, runId: string, evidence: FilingEvidence, redactText: (text: string) => string): string {
  const field = (text: string) => escapeMarkdown(redactText(text));
  const lines = [
    `**Kind:** ${kind}`,
    `**Verdict:** ${field(evidence.verdict)}`,
    `**Description:** ${field(evidence.description)}`,
    `**Run:** ${field(runId)}`,
  ];
  if (evidence.stepIds?.length) lines.push(`**Steps:** ${evidence.stepIds.map(field).join(', ')}`);
  if (evidence.niTestIds?.length) lines.push(`**NI tests:** ${evidence.niTestIds.map(field).join(', ')}`);
  const env = evidence.environment;
  const envParts = [env?.labview && `LabVIEW ${field(env.labview)}`, env?.os && `OS ${field(env.os)}`, env?.commit && `commit ${field(env.commit)}`,
    env?.lba && `LBA ${field(env.lba)}`, env?.drs && `DRS ${field(env.drs)}`].filter(Boolean);
  if (envParts.length) lines.push(`**Environment:** ${envParts.join('; ')}`);
  for (const [heading, entries] of [['Times', evidence.times], ['Durations', evidence.durations]] as const) {
    if (entries?.length) lines.push('', `**${heading}:**`, ...entries.map((entry) => `- ${field(entry.label)}: ${field(entry.value)}`));
  }
  for (const excerpt of evidence.excerpts ?? []) {
    const text = redactText(excerpt.text);
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    lines.push('', `**${excerpt.source === 'dett' ? 'DETT' : 'NI I/O Trace'} excerpt:**`, '', `${fence}text`, text, fence);
  }
  return lines.join('\n');
}
interface RequestSnapshot {
  readonly target: string;
  readonly kind: FilingKind;
  readonly title: string;
  readonly fingerprint: string;
  readonly run: { readonly id: string; readonly subject: RunSubject; readonly purpose: RunPurpose };
  readonly evidence: FilingEvidence;
}

/** Reads every caller-owned field once, before the first await (no later mutation matters). */
function snapshotRequest(request: FilingRequest): RequestSnapshot {
  if (!isRecord(request)) refuse('the request is invalid.');
  const run: unknown = request.run;
  if (!isRecord(run) || !RUN_SUBJECTS.includes(run.subject as RunSubject) || !RUN_PURPOSES.includes(run.purpose as RunPurpose)) {
    refuse('evidence is filed only for icon editor or actor-framework test and benchmark runs, and these repositories are public.');
  }
  const runId = run.id;
  if (typeof runId !== 'string' || !runId.trim() || /[\r\n]/.test(runId)) refuse('the run ID is missing.');
  const attachments: unknown = request.attachments;
  if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 0)) {
    refuse('attachments and screenshots are not supported yet (#221).');
  }
  const kind = request.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(KIND_LABELS, kind)) refuse('the filing kind is unknown.');
  const fingerprint = request.fingerprint;
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(fingerprint)) refuse('the fingerprint is not 16 lowercase hex digits.');
  const title = request.title;
  if (typeof title !== 'string' || /[\r\n]/.test(title)) refuse('the title is invalid.');
  const target = request.target;
  if (typeof target !== 'string') refuse('the target is invalid.');
  return Object.freeze({
    target, kind, title, fingerprint,
    run: Object.freeze({ id: runId, subject: run.subject as RunSubject, purpose: run.purpose as RunPurpose }),
    evidence: snapshotEvidence(request.evidence),
  });
}

// One filing per target and fingerprint at a time in this extension host.
const inFlight = new Set<string>();

/**
 * Builds the preview, checks for an open duplicate, asks for confirmation,
 * checks for duplicates again and writes exactly what was previewed. Nothing is
 * written without 'confirm' for this one preview; cancel and every refusal write nothing.
 */
export async function fileWithConfirmation(request: FilingRequest, deps: FilingDependencies): Promise<FilingResult> {
  const snap = snapshotRequest(request);
  const account = deps.account;
  if (typeof account !== 'string' || !account.trim()) refuse('no signed-in GitHub account.');
  const userNames = Array.isArray(deps.redaction?.userNames) ? deps.redaction.userNames.filter((n) => typeof n === 'string') : [];
  const redaction = { userNames: [...userNames, account] };
  const title = redact(snap.title, redaction).trim();
  if (!title) refuse('the title is empty.');
  if ([...title].length > GITHUB_TITLE_LIMIT) refuse(`the title is longer than GitHub's ${GITHUB_TITLE_LIMIT} characters.`);
  const runId = redact(snap.run.id, redaction);
  const redactedBody = renderEvidence(snap.kind, snap.run.id, snap.evidence, (text) => redact(text, redaction));
  if (redactedBody.split(LINE_BREAK).some((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith(FINGERPRINT_PREFIX.trim()) || trimmed.startsWith(SBOM_PREFIX.trim());
  })) {
    refuse('the evidence already contains an LBA fingerprint or SBOM line.');
  }
  const footerLength = 2 + SBOM_PREFIX.length + 'sha256:'.length + 64 + 1 + FINGERPRINT_PREFIX.length + 16 + 1;
  if (redactedBody.length + footerLength > GITHUB_BODY_LIMIT) refuse(`the body would exceed GitHub's ${GITHUB_BODY_LIMIT}-character limit.`);

  const key = `${snap.target.toLowerCase()}#${snap.fingerprint}`;
  if (inFlight.has(key)) refuse('this finding is already being filed; finish or cancel that preview first (its Review complete prompt may be in the notification centre).');
  inFlight.add(key);
  try {
    // Operator (10 Dec): the run's own capture record, not the request, decides whether it may be filed publicly.
    if (typeof deps.recordedRun !== 'function') refuse('the run has no recorded classification.');
    let recorded: string | undefined;
    try {
      recorded = await deps.recordedRun(snap.run.id);
    } catch {
      recorded = undefined;
    }
    if (typeof recorded !== 'string' || recorded === 'none' || !(RUN_CLASSIFICATIONS as readonly string[]).includes(recorded)) {
      refuse('the run was not recorded at capture Start as an icon editor or actor-framework test or benchmark run (labviewBenchmarkActor.runClassification).');
    }
    if (recorded !== `${snap.run.subject}-${snap.run.purpose}`) refuse(`the run was recorded as ${recorded}, not ${snap.run.subject}-${snap.run.purpose}.`);
    if (typeof deps.machineSbom !== 'function') refuse('no valid SBOM exists for this machine.');
    let sbom: { readonly sha256: string } | undefined;
    let sbomReason: string | undefined;
    try {
      sbom = await deps.machineSbom();
    } catch (error) {
      sbom = undefined;
      sbomReason = machineSbomRefusalReason(error);
    }
    const machineSbomSha256 = sbom?.sha256;
    if (typeof machineSbomSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(machineSbomSha256)) {
      refuse(sbomReason ? `no valid SBOM exists for this machine (${sbomReason}).` : 'no valid SBOM exists for this machine.');
    }

    const footer = `${FINGERPRINT_PREFIX}${snap.fingerprint}`;
    const body = `${redactedBody}\n\n${SBOM_PREFIX}sha256:${machineSbomSha256}\n${footer}\n`;
    const duplicate = (await deps.writer.findOpenIssuesWithLine(snap.target, footer))[0];
    const preview: FilingPreview = Object.freeze({
      action: duplicate ? 'comment' : 'issue',
      target: snap.target.toLowerCase(),
      account,
      title,
      labels: Object.freeze([...KIND_LABELS[snap.kind]]),
      body,
      fingerprint: snap.fingerprint,
      machineSbomSha256,
      runId,
      runSubject: snap.run.subject,
      runPurpose: snap.run.purpose,
      attachments: Object.freeze([]) as readonly never[],
      ...(duplicate ? { duplicate: Object.freeze({ number: duplicate.number, htmlUrl: duplicate.htmlUrl }) } : {}),
    });

    const decision = await deps.confirm(preview);
    if (decision !== 'confirm') return { outcome: 'cancelled', preview };
    if (deps.beforeWrite) await deps.beforeWrite();
    // Someone may have filed the same fingerprint while the preview was open.
    const recheck = (await deps.writer.findOpenIssuesWithLine(preview.target, footer))[0];
    if (recheck?.number !== preview.duplicate?.number) {
      refuse('the open issues with this fingerprint changed while the preview was open; file again to see a fresh preview.');
    }
    // A capture Start may rebuild or remove the SBOM while the preview is open; publish only the digest shown.
    // Checked after every other awaited preflight, so only the write itself follows.
    let sbomNow: { readonly sha256: string } | undefined;
    let sbomNowReason: string | undefined;
    try {
      sbomNow = await deps.machineSbom();
    } catch (error) {
      sbomNow = undefined;
      sbomNowReason = machineSbomRefusalReason(error);
    }
    if (sbomNow?.sha256 !== preview.machineSbomSha256) {
      refuse(sbomNowReason
        ? `the machine SBOM changed while the preview was open (${sbomNowReason}); file again to see a fresh preview.`
        : 'the machine SBOM changed while the preview was open; file again to see a fresh preview.');
    }
    if (preview.duplicate) {
      const comment = await deps.writer.createComment(preview.target, preview.duplicate.number, { body: preview.body });
      return { outcome: 'commented', preview, comment };
    }
    const issue = await deps.writer.createIssue(preview.target, { title: preview.title, body: preview.body, labels: preview.labels });
    return { outcome: 'filed', preview, issue };
  } finally {
    inFlight.delete(key);
  }
}

/** The read-only preview document; every value the write will send appears here verbatim. */
export function renderPreview(preview: FilingPreview): string {
  const action = preview.duplicate
    ? `Comment on open issue #${preview.duplicate.number} (${preview.duplicate.htmlUrl}); it already has this fingerprint, so no new issue is filed.`
    : 'Create a new issue.';
  return [
    '# LBA issue filing preview',
    '',
    `- Action: ${action}`,
    `- Target: ${preview.target}`,
    `- Filed as GitHub account: ${preview.account}`,
    `- Run: ${preview.runId} (${preview.runSubject} ${preview.runPurpose} run)`,
    `- Machine SBOM (digest only; the SBOM stays on this machine): sha256:${preview.machineSbomSha256}`,
    ...(preview.duplicate ? [] : [`- Title: ${preview.title}`, `- Labels: ${preview.labels.join(', ')}`]),
    '- Attachments: none',
    '',
    `The ${preview.duplicate ? 'comment' : 'issue'} body below is sent exactly as shown, between the markers.`,
    '',
    '----- BEGIN BODY -----',
    preview.body.replace(/\n$/, ''),
    '----- END BODY -----',
    '',
  ].join('\n');
}
