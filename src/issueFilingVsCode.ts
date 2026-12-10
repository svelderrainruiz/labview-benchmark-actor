import type * as vscode from 'vscode';
import type { GitHubIssueTransport } from './githubIssueWriter';
import { IssueFilingRefusal, renderPreview, type FilingDecision, type FilingPreview } from './issueFiling';

// LBA-REQ-131: the only credential is the VS Code GitHub authentication session.
// No token is ever read from settings, the environment, disk or the gh CLI.
export const FILING_SCOPES: readonly string[] = Object.freeze(['public_repo']);
const PREVIEW_SCHEME = 'lba-filing-preview';

type Session = Pick<vscode.AuthenticationSession, 'accessToken' | 'account'>;
export interface GitHubAuthentication {
  getSession(providerId: 'github', scopes: readonly string[], options: { createIfNone?: boolean; silent?: boolean }): Thenable<Session | undefined>;
}
export type FetchLike = (url: string, init: {
  method: string; redirect: 'error'; signal: AbortSignal; body?: string; headers: Record<string, string>;
}) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

export interface FilingIdentity {
  /** GitHub login shown in the preview. */
  readonly account: string;
  readonly transport: GitHubIssueTransport;
  /** Throws if the signed-in account changed since the preview. */
  assertUnchanged(): Promise<void>;
}

/**
 * Asks VS Code for the GitHub session (prompting sign-in when there is none)
 * and binds every later request to that same account.
 */
export async function signInForFiling(auth: GitHubAuthentication, fetchImpl: FetchLike): Promise<FilingIdentity> {
  let session: Session | undefined;
  try {
    session = await auth.getSession('github', FILING_SCOPES, { createIfNone: true });
  } catch {
    session = undefined;
  }
  if (!session || typeof session.accessToken !== 'string' || !session.accessToken || !session.account?.id || !session.account.label) {
    throw new IssueFilingRefusal('Issue filing refused: sign in to GitHub in VS Code to file. Nothing was filed.');
  }
  const bound = session.account;
  const current = async (): Promise<Session> => {
    let now: Session | undefined;
    try {
      now = await auth.getSession('github', FILING_SCOPES, { silent: true });
    } catch {
      now = undefined;
    }
    if (!now || now.account?.id !== bound.id || typeof now.accessToken !== 'string' || !now.accessToken) {
      throw new IssueFilingRefusal(
        `Issue filing refused: the VS Code GitHub account is no longer ${bound.label}, the account shown in the preview. Nothing was filed.`);
    }
    return now;
  };
  return {
    account: bound.label,
    assertUnchanged: async () => { await current(); },
    transport: async (url, request) => {
      const { accessToken } = await current();
      return fetchImpl(url, {
        method: request.method,
        redirect: request.redirect,
        signal: request.signal,
        ...(request.body === undefined ? {} : { body: request.body }),
        headers: { ...request.headers, Authorization: `Bearer ${accessToken}`, 'User-Agent': 'labview-benchmark-actor' },
      });
    },
  };
}

export const REVIEW_COMPLETE = 'Review complete';

/**
 * Shows the exact preview in a read-only document. A non-modal prompt lets the
 * developer scroll and read all of it; only "Review complete" opens the modal
 * that asks for this one issue or comment. Dismissing either step cancels.
 * Confirmations run one at a time, so a later preview never replaces the one
 * whose prompt is open; both prompts name the fingerprint.
 */
export function createVsCodeConfirm(api: typeof vscode, context: Pick<vscode.ExtensionContext, 'subscriptions'>): (preview: FilingPreview) => Promise<FilingDecision> {
  const documents = new Map<string, string>();
  const changed = new api.EventEmitter<vscode.Uri>();
  context.subscriptions.push(changed, api.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
    onDidChange: changed.event,
    provideTextDocumentContent: (uri) => documents.get(uri.path) ?? '',
  }));
  let sequence = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const confirmOne = async (preview: FilingPreview): Promise<FilingDecision> => {
    const uri = api.Uri.from({ scheme: PREVIEW_SCHEME, path: `/preview-${++sequence}-${preview.fingerprint}.md` });
    documents.set(uri.path, renderPreview(preview));
    try {
      await api.window.showTextDocument(await api.workspace.openTextDocument(uri), { preview: true });
      const reviewed = await api.window.showInformationMessage(
        `Read the whole preview ${preview.fingerprint} for ${preview.target}, then choose ${REVIEW_COMPLETE}. Nothing is sent yet.`,
        REVIEW_COMPLETE, 'Cancel');
      if (reviewed !== REVIEW_COMPLETE) return 'cancel';
      const button = preview.duplicate ? `Comment on #${preview.duplicate.number}` : `File issue on ${preview.target}`;
      const message = preview.duplicate
        ? `Comment on ${preview.target}#${preview.duplicate.number} as ${preview.account}?`
        : `File this issue on ${preview.target} as ${preview.account}?`;
      const choice = await api.window.showWarningMessage(message, {
        modal: true,
        detail: `Fingerprint ${preview.fingerprint}. The text in the preview is sent exactly as shown and is public. Cancel files nothing.`,
      }, button);
      return choice === button ? 'confirm' : 'cancel';
    } finally {
      documents.delete(uri.path);
    }
  };
  let busy = 0;
  return (preview) => {
    if (busy > 0) {
      void api.window.showInformationMessage(
        `An earlier filing preview is still waiting for ${REVIEW_COMPLETE} (it may be in the notification centre); preview ${preview.fingerprint} opens after it.`);
    }
    busy++;
    const result = queue.then(() => confirmOne(preview)).finally(() => { busy--; });
    queue = result.catch(() => undefined);
    return result;
  };
}
