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
  pipeline. Before any GitHub request it refuses: a run whose subject is not
  `labview-icon-editor`/`actor-framework` or whose purpose is not
  `test`/`benchmark`; a run whose capture did not record that same
  classification at Start (`labviewBenchmarkActor.runClassification` from the workspace settings only, default
  `none`, read from `capture.json` through `deps.recordedRun`); any attachment; an unknown kind; a fingerprint that is
  not 16 lowercase hex digits; a multi-line title; evidence outside decision
  7; an excerpt that already carries a fingerprint or SBOM line; and a
  missing, failing or malformed machine-SBOM digest (`deps.machineSbom`,
  lowercase SHA-256). No provider means refusal.
- The request is copied field by field before the first await; later changes
  to the caller's object have no effect.
- There is no free-text body. `evidence` holds only decision 7's fields:
  `verdict` and `description` (required, one line, at most 300 characters),
  `stepIds`, `niTestIds`, `times` and `durations` (`{label, value}`, at most
  50 each), `environment {labview, os, commit}` and at most 5 `excerpts`
  (`dett` or `ni-io-trace`, at most 40 lines and 4,000 characters each,
  fenced longer than any backtick run inside). Unknown keys at any level are
  refused (`EVIDENCE_LIMITS`). Each field is redacted on its own; every field
  but the fenced excerpts is then made plain text: `@` and `#` become the
  fullwidth `＠` and `＃` (a backslash does not stop GitHub's mention and
  reference linking) and Markdown and HTML are backslash-escaped, so it renders as plain text and embeds no image, link, tag, mention
  or issue reference. A title over GitHub's 256 characters is refused. A body, footer included, over GitHub's 65,536
  characters is refused before any request.
- Redaction runs before the preview, so the preview shows what is sent. In
  each line, everything from the first path start to the line end (minus
  trailing punctuation) becomes `<local path>`. A path starts at a `file://`
  URI, a drive letter followed by anything but a space or colon (`C:\x`,
  `C:/x`, drive-relative `C:dir`), a UNC share (`\\host`, two or more separators such as `\/host`, `//host` or `///home`, or `scheme:///`; never
  `scheme://host`), `~` or `~user` then a separator, or a `/` or `\` not
  inside a word, number or URL. A file name may hold spaces, dots,
  apostrophes, quotes, backticks, `|` and extension-like text
  (`acme.com Merger Draft`), so where it ends cannot be known and the rest of
  the line goes with it. OS user names and the GitHub login become `<user>`
  at any non-alphanumeric boundary. Over-redaction is accepted; a leak is not.- The body ends with `LBA machine SBOM: sha256:<digest>` and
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
  runs between confirmation and the write, then the duplicate listing is
  repeated; a different lowest match (new, gone or changed) refuses with zero
  writes. An in-process guard keyed by target and fingerprint refuses a second
  filing of the same finding while one is open.
- `src/issueFilingVsCode.ts` holds the VS Code side. `signInForFiling` calls
  `authentication.getSession('github', ['public_repo'], {createIfNone: true})`
  and binds every request, and the `beforeWrite` check, to that account
  through silent re-reads; no other credential source exists.
  `createVsCodeConfirm` shows the preview in a read-only virtual document,
  waits for a non-modal `Review complete` (so the developer can scroll the
  whole payload), and only then asks in a modal whose single action names the
  target or `#n`. Dismissing either step cancels. Confirmations run one at a
  time, so a later preview cannot replace the one whose prompt is open, and
  both prompts name the fingerprint; a filing that has to wait says so and
  points to the notification centre. Excerpt lines count CR, LF and CRLF.

## Consequences and verification

File Findings from Run (#205, LBA-REQ-134) calls the pipeline, so a confirmed
preview writes to the public repository. It passes the LBA-REQ-142 provider
(`machineSbomProvider`, #242) bound to the SBOM digest that the run's capture
Start recorded, and the provider is checked again after confirmation; #208 must
pass it too. Native end-to-end filing on a real station is not yet accepted. Screenshots stay refused until #221 is resolved.
A request cannot reclassify a run: on 10 Dec the operator required the
classification recorded at capture Start, so a capture made before the
setting existed, or under `none`, can never be filed. The record is a local
file, so it guards against mistakes, not a developer who edits it. `test/issue-filing.mjs` (T-131 to T-133) uses a fake GitHub transport
and fake authentication with no network.
