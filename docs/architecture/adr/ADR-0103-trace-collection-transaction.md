# ADR-0103: Windows post-Stop trace collection transaction

- Status: Proposed
- Date: 2026-12-08
- Owner: WIN
- Traces to: LBA-REQ-141

## Context

[ADR-0102](ADR-0102-trace-inbox-safe-collection-boundary.md) implemented the
DRS-parity any-name planner (`src/traceInbox.ts`) and recorded a precise
filesystem blocker: Node on Windows offers no `O_NOFOLLOW`, no share-mode
control, no directory-relative handle walk and no no-replace directory
publication bound to held parent handles. Native evidence on #215 (comment
7522433626) showed DETT writing its export 75.9 s after LBA Stop, so collection
must follow an explicit writers-finished acknowledgement. The uncommitted
namespace probe (comment 7520836208) showed that held source handles without
write/delete sharing block writes and deletion of those files, but neither
directory handles nor RH oplocks stop a late split part from appearing.

Further native input (comment 7525465579, 200 KB split run on the VMware
guest): NI I/O Trace 20.0 wrote its last part 3.0 s after LBA Stop, about 11 s
after that part's last call, and writes the closing root tag when logging
stops. DETT wrote 57–76 s after Stop across three runs. Therefore:

- Stop alone never means "writers finished"; `collectTraces` is a
  post-acknowledgement API and nothing calls it on Stop.
- A source still locked or still changing is `busy` (retryable), never copied
  half-written (see Path safety).
- A late numbered part between planning and publication is caught by the
  re-plan at `recheck` and refused as `changed`; no family with a gap is
  published, and a retry collects the complete family.
- Nothing depends on part sizes: NI's "N KB" is N × 1024 B and parts overshoot
  by up to about 0.6 KB to a record boundary; the planner uses names only.

Develop ends at ADR-0102 and LBA-REQ-141 (131–140 stay reserved for epic #202).
This record takes the next ADR number, 0103, and **extends LBA-REQ-141** rather
than allocating a new requirement: the transaction is the safe-handle backend
that requirement already demands.

## Decision (release lead)

Implement the collection transaction as an exported module only. No UI,
command, setting, watcher or Stop-flow change is added; Start reservation,
Stop → pending, the **Traces saved** acknowledgement, retry/abandon and the
check handoff are the next slice.

### Backend

- Windows PowerShell 5.1 (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe
  -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <bootstrap>`),
  spawned with an argument array and `windowsHide`. The short bootstrap reads
  one base64 line from stdin and compiles the C# 5 source in
  `src/traceCollectHelper.ts` with `Add-Type` (references
  `System.Web.Extensions` for JSON), then runs it. The source travels over
  stdin because it exceeds the Windows command-line limit. No npm dependency,
  native addon, administrator right or ACL change.
- The helper P/Invokes `kernel32` (`CreateFileW` for the volume root,
  `GetFileInformationByHandleEx`, `SetFileInformationByHandle`,
  `ReadFile`/`WriteFile`, `FlushFileBuffers`, `GetDriveTypeW`,
  `GetVolumeInformationByHandleW`) and `ntdll` (`NtCreateFile`,
  `NtSetInformationFile`). It computes SHA-256 with the FIPS-compliant CSP.

### One process, one transaction, JSON lines

One helper holds every handle for the whole transaction. Node
(`src/traceCollect.ts`) drives it and decides the set with `traceInbox.ts`; the
helper carries **no naming policy** — the destination (`NITraces`), receipt,
staging and temporary-receipt names, and the planner's candidate suffixes
(`.txt`, `.xml`, `.det`, `.nitrace`, `.csv`, exported as
`TRACE_INBOX_CANDIDATE_SUFFIXES`), arrive in the `open` message.

1. `hello` → Node sends `open` (inbox, run folder, names, candidate suffixes).
2. Helper opens both chains, enumerates the inbox and run folder through the
   held handles, describes an existing destination (entries, lengths, SHA-256)
   and reads an existing receipt → `opened`.
3. Node plans (planner refusals map to `missing`/`gap`/`competing-set`/
   `invalid-name`); planned members that are folders or reparse points are
   `unsafe-path`. Node sends `plan` with `mode` `stage` (no destination) or
   `compare`, the member names and the owned leftovers to discard.
4. `stage`: the helper opens every source, creates the generation-named
   staging folder, copies, hashes, flushes and re-reads every staged copy →
   `ready` with names, lengths and SHA-256. Node validates the manifest
   (positive lengths: an empty export is `missing`).
5. `commit` → the helper re-enumerates the inbox through the held handle →
   `recheck`. Node re-plans; any added, removed or reclassified candidate, or
   a plan that now fails, is `changed` (late rollover part) and nothing is
   published.
6. `publish` (with the receipt text Node built) → the helper re-checks that
   every held source is unchanged and that the inbox's **candidate entries**
   (names ending in a candidate suffix, case-insensitively, compared as a
   name-sorted set with their folder/reparse flags) still equal those Node
   approved at `recheck` (else `changed`; this closes the window between
   `recheck` and `publish`). Other files, such as `desktop.ini`, and the
   enumeration order are ignored, as LBA-REQ-141 requires, while a new split
   part, a competing export or a second DETT is still `changed`. The helper
   then renames staging to `NITraces`, verifies the published copy again
   (listing it before and again after hashing), repeats the stability check —
   including that the published folder still lists exactly the verified
   members — just before the receipt is renamed into place and writes the
   receipt → `published`. If a source or inbox check fails after the rename,
   the helper withdraws the published folder back to its staging name, so no
   `NITraces` without a matching receipt is left behind on that refusal. A
   file added to the published folder before the receipt is committed is
   someone else's: the result is `conflict`, no receipt is written and the
   folder is left in place (withdrawing it would make the next attempt
   discard that file); a retry also reports `conflict`. Only after
   `published` does Node return `collected`. The receipt's `publishedUtc` is
   read when Node requests publication, after the final recheck (and
   `beforePublish`), immediately before the rename — never when the copy was
   staged.

The ready/commit pause is also the deterministic test point for injecting a
late split part. Any helper refusal arrives as `error` with a fixed code and a
fixed path-free sentence; Node shows that text only when it is short printable
ASCII without slashes. Malformed, out-of-order or missing output, an unknown
code, an early exit or the deadline (10 minutes by default) is `io-error`, and
the helper is killed. `collectTraces` returns only after the helper process has
exited (stdin closed, then killed after 5 s if it lingers), so no held handle
outlives the result. If even the killed helper does not exit within the grace
period, the result is `io-error` with `cleanup: 'unconfirmed'` — never
`collected`, and never the refusal it would otherwise have returned: a refusal
such as `busy` or `changed` tells the caller a retry is safe, which is only
true once the helper (and any staging or sources it holds) is gone. Deviation from the brief: the commit step is split into
`commit` → `recheck` → `publish` so that the TypeScript planner, not the
helper, decides whether the re-enumerated set changed.

### Path safety

- Only absolute paths on a local drive letter are accepted; UNC, device,
  relative, drive-root and alternate-stream spellings, and an inbox and run
  folder nested in each other, are refused before the helper starts. The
  helper refuses drives that are not fixed/removable and volumes that are not
  NTFS or ReFS.
- Every component of both paths is opened by handle relative to its held
  parent (`NtCreateFile` with `RootDirectory`, `FILE_DIRECTORY_FILE`,
  `FILE_OPEN_REPARSE_POINT`; the root via `CreateFileW` with
  `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`). Any reparse
  point (`FileAttributeTagInfo`) is `unsafe-path`. Each component's volume
  serial and 128-bit file id (`FileIdInfo`) are recorded; if the run chain
  contains the inbox folder or the inbox chain contains the run folder (e.g.
  reached through an 8.3 short-name alias that defeats the string check), it
  is `unsafe-path`. The handles stay open
  without `FILE_SHARE_DELETE`, so no component can be renamed or replaced
  during the transaction.
- Enumeration uses `GetFileInformationByHandleEx`
  (`FileFullDirectoryRestartInfo`/`FileFullDirectoryInfo`) on the held handle.
- Sources open relative to the held inbox handle with `FILE_OPEN_REPARSE_POINT
  | FILE_NON_DIRECTORY_FILE` and share `FILE_SHARE_READ` only. A sharing
  violation means another process still has the file open for writing (or
  without read sharing) and is refused as `busy`. That is a writer-not-finished
  **signal**: a writer that closes between writes is not detected, so the
  explicit acknowledgement in the next slice remains required. While held,
  sources cannot be written, renamed or deleted. Each source's length,
  last-write time and change time are snapshotted by handle at open and
  compared after its copy, again after an existing destination is re-hashed,
  and again at `commit` or before a recovered receipt. Any difference (a part still
  growing or touched, e.g. through an attribute write the read-only share
  does not block) is `busy` and retryable, never a copied half-written part.

### Staging, publication and receipt

- Staging is `<run>\.lba-trace-staging-<generation>` (32 hex digits from a
  CSPRNG), created with `FILE_CREATE` relative to the held run handle on the
  destination volume. Members are created with `FILE_CREATE`, written, flushed,
  closed and re-read from staging before `ready`.
- Publication is `NtSetInformationFile(FileRenameInformation)` on the held
  staging handle with `RootDirectory` = the held run handle and
  `ReplaceIfExists = FALSE`. An existing name gives
  `STATUS_OBJECT_NAME_COLLISION` → `conflict`; nothing is overwritten. The
  published folder is verified again through the same handle.
- The receipt `<run>\trace-collection.json` (schema `lba-trace-collection@1`)
  sits outside `NITraces`. It is written to
  `.lba-trace-collection-<generation>.tmp` with `FILE_CREATE`, flushed and
  renamed without replacement. It holds `status`, `generation`, `startedUtc`,
  `publishedUtc`, `recovered` and, per member, `name`, `kind`, `sequence`,
  `bytes` and `sha256` — names only, never paths or account names.
  `startedUtc` is read when the collection starts; `publishedUtc` when Node
  requests publication after the final recheck (for a recovered receipt, when
  recovery requests the receipt commit, since the original publication time
  is unknown). Both are canonical `toISOString()` UTC instants.
- The inbox is never written, moved or deleted. Old traces remain the
  operator's to archive.

### Existing destinations and interruptions

- `NITraces` present: the helper hashes the sources and the destination;
  identical names (case included), lengths and SHA-256 with a matching receipt
  is `already-collected` and nothing is written. Any other content, an extra
  file, a non-folder destination or a receipt that does not match is
  `conflict`, left untouched. A receipt is evidence only if it is valid UTF-8
  (otherwise the helper refuses it as `conflict`, like an oversized one),
  parses as `lba-trace-collection@1` and both timestamps are canonical, real
  UTC instants (exactly their own `toISOString()`; `2026-02-30` or `24:00` is
  `conflict`). A destination that is a junction/link is
  `unsafe-path`. A receipt without `NITraces` is `conflict`. After hashing,
  the helper re-hashes the destination, re-checks every source snapshot (a
  source touched after its own hash is `busy`, never a verified no-op) and
  re-enumerates the inbox through the held handles (`hashed`); Node re-plans
  and refuses a late part as `changed` and
  a destination that changed since it was opened as `conflict`, so a no-op
  is never confirmed against a stale listing. Node then validates the
  existing receipt and, only if it matches, sends `confirm`: the helper
  repeats the full stability check (destination re-hash, source snapshots,
  inbox candidate entries) and answers `confirmed`, so a split that appears
  between `hashed` and the acknowledgement is `changed`, not
  `already-collected`. A mismatching receipt is refused with `abort`.
- Recovery is by verification, never assumption: a retry discards only names
  this collector owns (`.lba-trace-staging-<32 hex>`, plain files only, and
  `.lba-trace-collection-<32 hex>.tmp`), refusing a link or a nested folder.
  A crash between publication and receipt leaves `NITraces` without a
  receipt; the retry verifies it against the inbox and writes the receipt
  with `recovered: true` (`already-collected`). Before any receipt the helper
  re-hashes the destination first, then re-checks the sources and the inbox's
  candidate entries, so a source touched during that final hash is `busy`, a
  late part or competing export is `changed`, and no receipt is written. A
  helper failure before
  publication removes its own staging; a killed helper leaves staging for the
  next attempt to discard.

### Outcomes

`collected` and `already-collected` carry the receipt. Refusals:
`busy`, `missing`, `gap`, `competing-set`, `invalid-name`, `changed`,
`conflict`, `unsafe-path`, `io-error`, and `unsupported-platform` (any non-
Windows platform, returned without starting a process or touching a profile).
A refusal carries `cleanup: 'unconfirmed'` (always with `io-error`) only when
the helper could not be confirmed to have exited; the caller must not retry
until it has.
The inbox and run folder are explicit parameters; the module never derives
`%USERPROFILE%`.

## Consequences and risks

- The Node module still cannot prove the operator finished saving; `busy` only
  catches writers holding the file. The next slice must keep the explicit
  acknowledgement, and the durable reservation/pending/abandon state of
  ADR-0102's integration boundary.
- Held sources deny writers for the few seconds of a transaction. A writer
  that tries to reopen an export at that moment fails; the operator
  acknowledgement is meant to make that a non-event.
- **Native-acceptance risk:** `Add-Type` compiles through the .NET Framework
  compiler into `%TEMP%` and its P/Invoke source is scanned by AMSI and
  antivirus. On the VMware guest (Windows 10 19045, LabVIEW 2020 32-bit, NI I/O
  Trace 20.0) Defender or a third-party product could block or slow it; this
  must be checked there before the runner is enabled. A blocked compile is an
  `io-error`, never a partial success.
- The helper starts in about a second (PowerShell plus compile) per transaction.
- Not covered: a same-account adversary racing within the staging folder
  between verification and rename (the published copy is re-verified, which
  detects but cannot prevent it), a rewrite of a published member's content
  after its verification hash but before the receipt is committed (membership
  is re-checked, content is not; holding the members open would block the
  rename and the withdrawal), hard-linked sources, and non-NTFS/ReFS or
  network volumes (refused).

## Verification

T-141 adds `test/trace-collect.mjs` (in `npm test`). Host-free cases script a
fake helper: protocol order and the exact `open`/`plan`/`publish` messages,
receipt contents, success only after `published`, the result only after the
helper exited (a lingering helper is killed; one that still does not exit is
`io-error` with `cleanup: 'unconfirmed'`, also when the helper had refused with
`busy`), no success on exit or a
publish refusal, planner refusals abort before a plan, reparse/folder members,
late parts and stray leftovers at the recheck, every helper refusal code, an
empty export, malformed/out-of-order/unknown/silent output and the deadline,
invalid receipts and generations, receipts whose timestamps are not real
canonical UTC instants (`conflict`, never `already-collected`),
`publishedUtc` read after the ready pause and the recheck (an injected clock
advanced at the pause),
compare-mode no-op (acknowledged only after `confirmed`)/recovery/conflicts
plus a late part or destination change
after hashing, discarding only owned leftovers, Linux
and unsafe paths without spawning. Windows-only cases run the real helper on
synthetic temp trees: the native any-name layout, unsplit XML, a 3+1-part
case-mixed family with NI-like sizes (200 × 1024 B, overshoots of 7 and 611 B)
and a short last part, no files, DETT only, missing inbox,
gap, competing sets, leftover `.det`/`.nitrace`/`.csv`, identical (no-op) and
different (conflict, untouched) destinations, a source held open for writing
(`busy`), a source whose last-write time changes after its copy (`busy` at
commit, nothing published, retry collects), a late part written at the
ready/commit pause and one written after the recheck, just before `publish`
(both `changed`, nothing published, retry collects), a split part added just
before the matching-receipt `confirm` (`changed`, receipt and destination
untouched), a file added to the published folder while it is verified
(`conflict`, no receipt, the file left in place, retry `conflict`), an
existing receipt that is not valid UTF-8 (`conflict`, untouched), an
unrelated `desktop.ini`/`Thumbs.db` added mid-transaction (ignored: `collected`
or a recovered receipt) while a competing `.csv` export is still `changed`,
a run folder reached
through an 8.3 short alias inside the inbox (`unsafe-path`, skipped when short
names are disabled), junctions as the inbox, an ancestor, a candidate
and the destination, a killed helper then retry, and a published folder
without receipt then retry — with exact names, SHA-256 and an unchanged inbox.
No real profile inbox or run is touched. Native VMware acceptance remains open.
