import type { CreatedGitHubComment, CreatedGitHubIssue, GitHubIssueWriter } from './githubIssueWriter';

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
  readonly body: string;
  readonly fingerprint: string;
  /** The developer's declaration of what the run tested (decision 7). */
  readonly run: { readonly id: string; readonly subject: string; readonly purpose: string };
  /** Attachments are on HOLD (#221); any attachment refuses the filing. */
  readonly attachments?: readonly unknown[];
}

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
  /** Runs after confirmation, before the write; throws to refuse (e.g. account changed). */
  readonly beforeWrite?: () => Promise<void>;
}

export type FilingResult =
  | { readonly outcome: 'filed'; readonly preview: FilingPreview; readonly issue: CreatedGitHubIssue }
  | { readonly outcome: 'commented'; readonly preview: FilingPreview; readonly comment: CreatedGitHubComment }
  | { readonly outcome: 'cancelled'; readonly preview: FilingPreview };

export class IssueFilingRefusal extends Error {}

const PATH_CHARS = String.raw`[^\\/\s"'\x60<>|*?:,;()\[\]]`;
const FILE_URI = /\bfile:\/{2,}[^\s"'\x60<>|]*/gi;
// Where a path starts. Windows drive or UNC; '~'; or a '/' that is not inside a word,
// number or URL ('//' of scheme://host never starts one) followed by a full segment.
const WINDOWS_START = new RegExp(String.raw`(?:\b[A-Za-z]:|\\\\${PATH_CHARS}+)[\\/]`, 'g');
const HOME_START = /~[\\/]/g;
const POSIX_START = new RegExp(String.raw`(?<![A-Za-z0-9/])/${PATH_CHARS}+/`, 'g');
const PATH_STOP = /[\r\n"'\x60<>|]/;
// Lowercase only: a capitalised dotted name (J.Smith Jr) is not an extension and over-redacts.
// The last one wins, so 'acme.com Merger Draft.docx' is redacted whole.
const EXTENSION = /\.[a-z0-9]{1,8}(?![A-Za-z0-9_-])/g;
const TRAILING = /[\s.,;:)*\]]+$/;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces each path found by `start`. Segments may contain spaces and dots, so a
 * path runs to the next quote, backtick, <, >, | or line end; it ends earlier only
 * after a file extension in its last segment (after the last \ or /), so a dotted
 * folder name never cuts it short. Over-redaction is accepted; a leak is not. Linear.
 */
function replacePaths(text: string, start: RegExp): string {
  let out = '';
  let from = 0;
  start.lastIndex = 0;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const begin = match.index;
    const stop = text.slice(begin).search(PATH_STOP);
    const span = stop < 0 ? text.slice(begin) : text.slice(begin, begin + stop);
    const lastSep = Math.max(span.lastIndexOf('\\'), span.lastIndexOf('/'));
    const extension = [...span.slice(lastSep + 1).matchAll(EXTENSION)].pop();
    const length = extension
      ? lastSep + 1 + extension.index + extension[0].length
      : span.length - (TRAILING.exec(span.slice(match[0].length))?.[0].length ?? 0);
    out += text.slice(from, begin) + '<local path>';
    from = begin + Math.max(length, match[0].length);
    start.lastIndex = from;
  }
  return out + text.slice(from);
}

/** Replaces local paths, then user names. The preview shows this exact output. */
export function redact(text: string, context: RedactionContext): string {
  let result = replacePaths(replacePaths(replacePaths(text.replace(FILE_URI, '<local path>'),
    WINDOWS_START), HOME_START), POSIX_START);
  const names = [...new Set(context.userNames.map((name) => name.trim()).filter((name) => name.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    result = result.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi'), '<user>');
  }
  return result;
}

function refuse(reason: string): never {
  throw new IssueFilingRefusal(`Issue filing refused: ${reason} Nothing was filed.`);
}

/**
 * Builds the preview, checks for an open duplicate, asks for confirmation and
 * writes exactly what was previewed. Nothing is written without 'confirm' for
 * this one preview; cancel and every refusal write nothing.
 */
export async function fileWithConfirmation(request: FilingRequest, deps: FilingDependencies): Promise<FilingResult> {
  if (!request || typeof request !== 'object') refuse('the request is invalid.');
  const { run } = request;
  if (!run || !RUN_SUBJECTS.includes(run.subject as RunSubject) || !RUN_PURPOSES.includes(run.purpose as RunPurpose)) {
    refuse('evidence is filed only for icon editor or actor-framework test and benchmark runs, and these repositories are public.');
  }
  if (typeof run.id !== 'string' || !run.id.trim() || /[\r\n]/.test(run.id)) refuse('the run ID is missing.');
  if (request.attachments !== undefined && (!Array.isArray(request.attachments) || request.attachments.length > 0)) {
    refuse('attachments and screenshots are not supported yet (#221).');
  }
  const labels = KIND_LABELS[request.kind];
  if (!labels) refuse('the filing kind is unknown.');
  if (typeof request.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(request.fingerprint)) refuse('the fingerprint is not 16 lowercase hex digits.');
  if (typeof request.title !== 'string' || /[\r\n]/.test(request.title) || typeof request.body !== 'string') refuse('the title or body is invalid.');
  if (typeof deps.account !== 'string' || !deps.account.trim()) refuse('no signed-in GitHub account.');
  if (typeof deps.machineSbom !== 'function') refuse('no valid SBOM exists for this machine.');
  let sbom: { readonly sha256: string } | undefined;
  try {
    sbom = await deps.machineSbom();
  } catch {
    sbom = undefined;
  }
  if (!sbom || typeof sbom.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sbom.sha256)) refuse('no valid SBOM exists for this machine.');
  const machineSbomSha256 = sbom.sha256;

  const redaction = { userNames: [...deps.redaction.userNames, deps.account] };
  const title = redact(request.title, redaction).trim();
  if (!title) refuse('the title is empty.');
  const redactedBody = redact(request.body, redaction).replace(/\s+$/, '');
  if (redactedBody.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith(FINGERPRINT_PREFIX.trim()) || trimmed.startsWith(SBOM_PREFIX.trim());
  })) {
    refuse('the body already contains an LBA fingerprint or SBOM line.');
  }
  const footer = `${FINGERPRINT_PREFIX}${request.fingerprint}`;
  const body = `${redactedBody ? `${redactedBody}\n\n` : ''}${SBOM_PREFIX}sha256:${machineSbomSha256}\n${footer}\n`;

  const duplicates = await deps.writer.findOpenIssuesWithLine(request.target, footer);
  const duplicate = duplicates[0];
  const preview: FilingPreview = Object.freeze({
    action: duplicate ? 'comment' : 'issue',
    target: request.target.toLowerCase(),
    account: deps.account,
    title,
    labels: Object.freeze([...labels]),
    body,
    fingerprint: request.fingerprint,
    machineSbomSha256,
    runId: redact(run.id, redaction),
    runSubject: run.subject as RunSubject,
    runPurpose: run.purpose as RunPurpose,
    attachments: Object.freeze([]) as readonly never[],
    ...(duplicate ? { duplicate: Object.freeze({ number: duplicate.number, htmlUrl: duplicate.htmlUrl }) } : {}),
  });

  const decision = await deps.confirm(preview);
  if (decision !== 'confirm') return { outcome: 'cancelled', preview };
  if (deps.beforeWrite) await deps.beforeWrite();
  if (preview.duplicate) {
    const comment = await deps.writer.createComment(preview.target, preview.duplicate.number, { body: preview.body });
    return { outcome: 'commented', preview, comment };
  }
  const issue = await deps.writer.createIssue(preview.target, { title: preview.title, body: preview.body, labels: preview.labels });
  return { outcome: 'filed', preview, issue };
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
