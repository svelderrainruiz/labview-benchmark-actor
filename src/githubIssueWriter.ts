// LBA-REQ-130: this is a write policy, not a restriction on ordinary GitHub reads.
export const WRITE_TARGETS = Object.freeze([
  'labview-benchmark-actor-plugins/labview-icon-editor',
  'labview-benchmark-actor-plugins/actor-framework',
  'labview-benchmark-actor-plugins/diadem-reviewer-station',
  'svelderrainruiz/labview-benchmark-actor',
] as const);

export type GitHubIssueWriteErrorKind = 'target' | 'request' | 'resolution' | 'write';
export class GitHubIssueWriteError extends Error {
  constructor(message: string, readonly kind: GitHubIssueWriteErrorKind) {
    super(message);
  }
}

/**
 * Fetch-compatible seam. An authenticated adapter must preserve the URL, method
 * and redirect policy and must not retry writes. No auth or UI lives here.
 */
export type GitHubIssueTransport = (url: string, request: {
  readonly method: 'GET' | 'POST';
  readonly redirect: 'error';
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly body?: string;
}) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

export interface GitHubIssueInput {
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
}

export interface OpenGitHubIssue {
  readonly number: number;
  readonly htmlUrl: string;
}

// LBA-REQ-132: a bounded, exact scan; more open issues than this fails closed.
const OPEN_ISSUE_PAGE_SIZE = 100;
const OPEN_ISSUE_MAX_PAGES = 10;

export interface GitHubCommentInput {
  readonly body: string;
}

export interface CreatedGitHubIssue {
  readonly number: number;
  readonly htmlUrl: string;
}

export interface CreatedGitHubComment {
  readonly id: number;
  readonly htmlUrl: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isRepositoryName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value);

function checkedTarget(requested: string): (typeof WRITE_TARGETS)[number] {
  const target = isRepositoryName(requested)
    ? WRITE_TARGETS.find((candidate) => candidate === requested.toLowerCase()) : undefined;
  if (!target) {
    throw new GitHubIssueWriteError('Issue filing refused: target is not one of the four permitted repositories.', 'target');
  }
  return target;
}

/**
 * The only issue/comment write boundary. Pass the current confirmed target on
 * EVERY call: no cached preflight, approved-target token or arbitrary write path.
 * The caller owns preview/confirmation and payload redaction (#204).
 */
export class GitHubIssueWriter {
  constructor(private readonly transport: GitHubIssueTransport) {}

  async createIssue(target: string, issue: GitHubIssueInput): Promise<CreatedGitHubIssue> {
    if (!issue || typeof issue.title !== 'string' || !issue.title.trim() || typeof issue.body !== 'string') {
      throw new GitHubIssueWriteError('Issue filing refused: an issue needs a title and a text body.', 'request');
    }
    // Snapshot first: what is validated, sent and checked against the response is one array the caller cannot change.
    const requested: unknown = issue.labels ?? [];
    const labels: readonly unknown[] = Array.isArray(requested) ? [...requested] : [];
    if (!Array.isArray(requested) || !labels.every((label) => typeof label === 'string' && /^[a-z0-9-]+$/.test(label))) {
      throw new GitHubIssueWriteError('Issue filing refused: labels must be plain lowercase label names.', 'request');
    }
    const payload = labels.length ? { title: issue.title, body: issue.body, labels: [...labels] } : { title: issue.title, body: issue.body };
    const result = await this.write(target, '/issues', JSON.stringify(payload), labels.length > 0);
    if (!isPositiveInteger(result.number)) throw this.invalidWriteResponse();
    // GitHub silently drops labels the account may not apply; never report that as a clean filing.
    const applied = Array.isArray(result.labels)
      ? result.labels.map((label) => (isObject(label) && typeof label.name === 'string' ? label.name.toLowerCase() : '')) : [];
    const missing = (labels as readonly string[]).filter((label) => !applied.includes(label));
    if (missing.length) {
      throw new GitHubIssueWriteError(
        `Issue #${result.number} was created without the labels ${missing.join(', ')}; add them on GitHub and do not file it again.`, 'write');
    }
    return { number: result.number, htmlUrl: result.html_url };
  }

  async createComment(target: string, issueNumber: number, comment: GitHubCommentInput): Promise<CreatedGitHubComment> {
    if (!isPositiveInteger(issueNumber) || !comment || typeof comment.body !== 'string' || !comment.body.trim()) {
      throw new GitHubIssueWriteError('Issue filing refused: a comment needs a positive issue number and a text body.', 'request');
    }
    const result = await this.write(target, `/issues/${issueNumber}/comments`, JSON.stringify({ body: comment.body }));
    if (!isPositiveInteger(result.id)) throw this.invalidWriteResponse();
    return { id: result.id, htmlUrl: result.html_url };
  }

  /**
   * Lists every open issue of an allowlisted target and returns those whose
   * body has `line` as one whole line. Any failure, a pull request in place of
   * an issue, or more open issues than the bounded scan throws: no filing.
   */
  async findOpenIssuesWithLine(target: string, line: string): Promise<OpenGitHubIssue[]> {
    if (typeof line !== 'string' || !line.trim() || /[\r\n]/.test(line)) {
      throw new GitHubIssueWriteError('Issue filing refused: the duplicate check needs one non-empty line.', 'request');
    }
    const checked = checkedTarget(target);
    const failed = () => new GitHubIssueWriteError('Duplicate check failed; nothing was filed.', 'resolution');
    const matches: OpenGitHubIssue[] = [];
    for (let page = 1; page <= OPEN_ISSUE_MAX_PAGES; page++) {
      let items: unknown;
      try {
        items = await this.request(
          `https://api.github.com/repos/${checked}/issues?state=open&per_page=${OPEN_ISSUE_PAGE_SIZE}&page=${page}`, 'GET');
      } catch {
        throw failed();
      }
      if (!Array.isArray(items)) throw failed();
      for (const item of items) {
        if (!isObject(item) || !isPositiveInteger(item.number) || typeof item.html_url !== 'string' || item.state !== 'open') throw failed();
        if (item.pull_request !== undefined) continue;
        const body = item.body === null ? '' : item.body;
        if (typeof body !== 'string') throw failed();
        if (body.split(/\r\n|\r|\n/).some((candidate) => candidate.trim() === line.trim())) {
          matches.push({ number: item.number, htmlUrl: item.html_url });
        }
      }
      if (items.length < OPEN_ISSUE_PAGE_SIZE) return matches.sort((a, b) => a.number - b.number);
    }
    throw new GitHubIssueWriteError(
      `Duplicate check refused: the target has more than ${OPEN_ISSUE_PAGE_SIZE * OPEN_ISSUE_MAX_PAGES} open issues; nothing was filed.`, 'resolution');
  }

  private invalidWriteResponse(): GitHubIssueWriteError {
    return new GitHubIssueWriteError('GitHub issue/comment write returned an invalid response; check GitHub before retrying.', 'write');
  }

  private async request(url: string, method: 'GET' | 'POST', body?: string): Promise<unknown> {
    const kind = method === 'GET' ? 'resolution' : 'write';
    const what = method === 'GET' ? 'GitHub target resolution' : 'GitHub issue/comment write';
    const hint = method === 'GET' ? ' No write was sent.' : ' Check GitHub before retrying.';
    let response: Awaited<ReturnType<GitHubIssueTransport>>;
    try {
      response = await this.transport(url, {
        method, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
    } catch {
      // Transport failures can contain credentials or payloads; do not echo them.
      throw new GitHubIssueWriteError(`${what} failed.${hint}`, kind);
    }
    if (response.status !== (method === 'GET' ? 200 : 201)) {
      throw new GitHubIssueWriteError(`${what} did not return ${method === 'GET' ? 'HTTP 200' : 'HTTP 201'}.${hint}`, kind);
    }
    try {
      return await response.json();
    } catch {
      throw new GitHubIssueWriteError(`${what} returned invalid JSON.${hint}`, kind);
    }
  }

  private async write(requested: string, suffix: string, body: string, needsLabels = false): Promise<Record<string, unknown> & { html_url: string }> {
    const target = checkedTarget(requested);
    const repoUrl = `https://api.github.com/repos/${target}`;
    const resolved = await this.request(repoUrl, 'GET');
    if (!isObject(resolved) || !isRepositoryName(resolved.full_name)) {
      throw new GitHubIssueWriteError('Issue filing refused: repository resolution has no valid full_name. No write was sent.', 'resolution');
    }
    if (resolved.full_name.toLowerCase() !== target) {
      throw new GitHubIssueWriteError('Issue filing refused: resolved repository differs from the requested target. No write was sent.', 'resolution');
    }
    // GitHub applies labels on a new issue only with push access and drops them silently otherwise.
    if (needsLabels && !(isObject(resolved.permissions) && resolved.permissions.push === true)) {
      throw new GitHubIssueWriteError(
        'Issue filing refused: the signed-in account has no push access to the target, so GitHub would drop the required labels. No write was sent.', 'resolution');
    }
    // Redirects are disabled on POST too, including a rename after the GET.
    const result = await this.request(`${repoUrl}${suffix}`, 'POST', body);
    if (!isObject(result) || typeof result.html_url !== 'string') throw this.invalidWriteResponse();
    return { ...result, html_url: result.html_url };
  }
}
