// LBA-REQ-130: this is a write policy, not a restriction on ordinary GitHub reads.
const WRITE_TARGETS = Object.freeze([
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
}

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
    const result = await this.write(target, '/issues', JSON.stringify({ title: issue.title, body: issue.body }));
    if (!isPositiveInteger(result.number)) throw this.invalidWriteResponse();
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

  private async write(requested: string, suffix: string, body: string): Promise<Record<string, unknown> & { html_url: string }> {
    const target = checkedTarget(requested);
    const repoUrl = `https://api.github.com/repos/${target}`;
    const resolved = await this.request(repoUrl, 'GET');
    if (!isObject(resolved) || !isRepositoryName(resolved.full_name)) {
      throw new GitHubIssueWriteError('Issue filing refused: repository resolution has no valid full_name. No write was sent.', 'resolution');
    }
    if (resolved.full_name.toLowerCase() !== target) {
      throw new GitHubIssueWriteError('Issue filing refused: resolved repository differs from the requested target. No write was sent.', 'resolution');
    }
    // Redirects are disabled on POST too, including a rename after the GET.
    const result = await this.request(`${repoUrl}${suffix}`, 'POST', body);
    if (!isObject(result) || typeof result.html_url !== 'string') throw this.invalidWriteResponse();
    return { ...result, html_url: result.html_url };
  }
}
