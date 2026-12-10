# ADR-0105: One previewed, confirmed, deduplicated and redacted issue-filing pipeline

- Status: Proposed
- Date: 2026-12-10
- Owner: WIN
- Traces to: LBA-REQ-131, LBA-REQ-132, LBA-REQ-133

## Context

#204 is the filing foundation used by #205 (findings from a DRS-reviewed run)
and #208 (manual-test reports). ADR-0101 already limits writes to four exact
repositories and leaves confirmation, identity, dedup and evidence policy to
this slice. All four targets are public. Operator decision 7 allows evidence
beyond metadata only for icon editor and actor-framework test and benchmark
runs, with paths and user names redacted. On 10 Dec the operator added that
filing is refused until a valid SBOM exists for the run's machine; the SBOM
stays local and public issues get only its digest (ops #78). Attachment
transport is unresolved (#221).

## Decision

- `fileWithConfirmation(request, deps)` in `src/issueFiling.ts` is the only
  pipeline. Before any GitHub request it refuses: a run whose declared subject
  is not `labview-icon-editor`/`actor-framework` or whose purpose is not
  `test`/`benchmark`; any attachment; an unknown kind; a fingerprint that is
  not 16 lowercase hex digits; a multi-line title; a body that already carries
  a fingerprint or SBOM line; and a missing, failing or malformed machine-SBOM
  digest (`deps.machineSbom`, lowercase SHA-256). No provider means refusal.
- Redaction runs before the preview, so the preview shows what is sent:
  `file://` URIs, drive-letter (either slash), UNC, `~` and POSIX absolute
  paths (also inside Markdown code or after `:`) become `<local path>`. A
  path may contain spaces and dots; it runs to the next quote, backtick, `<`,
  `>`, `|` or line end, and ends earlier only after the last lowercase file
  extension in its last segment (after the last `\` or `/`). OS
  user names and the GitHub login become `<user>` at any
  non-alphanumeric boundary. Over-redaction is accepted; a leak is not.
- The body ends with `LBA machine SBOM: sha256:<digest>` and
  `LBA fingerprint: <fingerprint>`. Labels come from the kind:
  `found-by-lba` always, `drs-finding` for findings, `timing-gap` or
  `trace-check` by kind, `manual-test` for reports.
- Dedup lists open issues through the REST list endpoint (100 per page, at most
  10 pages), skips pull requests and matches the whole line exactly. The search
  index is not used because it lags newly filed issues. Any failure or
  overflow refuses (fail closed). A match turns the preview into a comment on
  the lowest-numbered match; there is no "file anyway".
- The preview is frozen and passed once to `deps.confirm`; only the value
  `confirm` writes, and the write uses the frozen preview. `deps.beforeWrite`
  runs between confirmation and the write.
- `src/issueFilingVsCode.ts` holds the VS Code side. `signInForFiling` calls
  `authentication.getSession('github', ['public_repo'], {createIfNone: true})`
  and binds every request, and the `beforeWrite` check, to that account
  through silent re-reads; no other credential source exists.
  `createVsCodeConfirm` shows the preview in a read-only virtual document and
  asks in a modal whose single action names the target or `#n`.

## Consequences and verification

No command calls the pipeline yet (#205, #208), and no machine-SBOM provider
exists yet (ecosystem installer work), so live filing is impossible until
both land. That is intended. Screenshots stay refused until #221 is resolved.
The developer declares the run's subject; nothing in a capture records it
today. `test/issue-filing.mjs` (T-131 to T-133) uses a fake GitHub transport
and fake authentication with no network.
