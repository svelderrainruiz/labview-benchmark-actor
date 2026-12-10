# ADR-0101: One exact four-repository issue/comment write boundary

- Status: Proposed
- Date: 2026-12-08
- Owner: WIN
- Traces to: LBA-REQ-130

## Context

Issue #203 is the first LBA 3.1.0 filing slice after 3.0.1 publication and its
back-merge into `develop`. Epic #202 fixes four permanent filing homes; `ni/*`
must never receive a report. There is no existing issue/comment client to
wrap. The prior fetch boundary in `src/mcp/openWebUiReference.ts` disables
redirects and uses typed errors without echoing untrusted transport details.

## Decision

- `src/githubIssueWriter.ts` owns one private, frozen allowlist:
  `labview-benchmark-actor-plugins/labview-icon-editor`,
  `labview-benchmark-actor-plugins/actor-framework`,
  `labview-benchmark-actor-plugins/diadem-reviewer-station`, and
  `svelderrainruiz/labview-benchmark-actor`. Compare the entire case-folded
  `owner/name`; do not trim, decode URLs, infer owners, accept fork ancestry,
  or offer configuration/bypass switches.
- `GitHubIssueWriter.createIssue(target, {title, body})` and
  `createComment(target, issueNumber, {body})` are the reusable write surface.
  Each call rejects an unlisted target before any request, then performs
  `GET https://api.github.com/repos/{owner}/{repo}` and requires HTTP 200 and
  a `full_name` equal to the requested target without regard to case.
  A different name is refused even when it is another allowlisted repo.
- Only then send one POST to the fixed issue or issue-comment endpoint.
  Require a positive safe-integer comment issue number, never arbitrary path
  text. Snapshot the payload before waiting for resolution. Return the created
  issue number/comment ID and HTML URL for later report linking.
- Both GET and POST use fetch's `redirect: 'error'`, including a redirect
  after a successful GET. No automatic retries. Resolution failure means no
  write; a failed write or invalid write response has an uncertain outcome
  and tells the caller to check GitHub before retrying.
- Inject a fetch-compatible transport; the future signed-in account adapter
  must preserve URL/method/redirect semantics and must not retry writes.
  Authentication is not implemented here. Typed one-line errors use fixed
  text, not response bodies, credentials or arbitrary exception messages.
- There is no cached approval or separate validation token. Future #204,
  #205 and #208 callers must pass the current confirmed preview target to
  either write method every time, including after an edit. Confirmation,
  redaction, deduplication and evidence policy remain #204's responsibility.

## Consequences and verification

Ordinary read-only clients remain independent and may read
`ni/actor-framework`. There is no forwarding, upstream-write or sync action.
No command, UI, auth flow, manual runner or live filing is added by #203.
Host-free `test/github-issue-writer.mjs` exercises both actual write methods
with a recording fake transport: exact targets GET then POST, every refusal
and failed resolution sends zero writes, changed targets resolve again, and
redirects/uncertain write failures are not followed or retried. These tests
prove the boundary, not native or end-to-end filing acceptance.
