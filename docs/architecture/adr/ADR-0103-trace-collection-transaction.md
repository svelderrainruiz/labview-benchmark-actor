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
- One collection attempt per run folder runs at a time within one Windows
  session (the same session ID: the console or one RDP session); another
  attempt on the same folder is `busy` (retryable) before it lists, creates or
  changes anything (see Run admission).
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
2. Helper opens both chains and, before anything is listed, takes the run
   folder's admission (see Run admission): if another attempt holds it, the
   result is `busy`, with nothing listed, created or changed. It then
   enumerates the inbox and run folder through the held handles, describes an
   existing destination (entries, lengths, SHA-256) and reads an existing
   receipt → `opened`.
3. Node plans (planner refusals map to `missing`/`gap`/`competing-set`/
   `invalid-name`); planned members that are folders or reparse points are
   `unsafe-path`. Node lists the run folder's earlier-attempt leftovers
   (reported, never deleted; see Recovery), refuses `conflict` if one of them
   already carries this attempt's generation, or if there are
   `TRACE_COLLECTION_LEFTOVER_LIMIT` (4) or more and this attempt could
   create another, and sends `plan` with `mode` `stage` (no destination) or
   `compare` and the member names. The helper is never told to delete
   anything it did not create itself.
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
   (names ending in a candidate suffix, case-insensitively, plus any name the
   planner would refuse as `invalid-name` — not an exact Windows basename,
   e.g. a trailing dot or space — whatever it ends with, compared as a
   name-sorted set with their folder/reparse flags) still equal those Node
   approved at `recheck` (else `changed`; this closes the window between
   `recheck` and `publish`). Other files, such as `desktop.ini`, and the
   enumeration order are ignored, as LBA-REQ-141 requires, while a new split
   part, a competing export, a second DETT or a late invalid name such as
   `Capture.000001.xml.` is still `changed`. The helper
   then renames staging to `NITraces` and verifies the published copy again
   (listing it before and again after hashing). Each published member is
   opened with share `FILE_SHARE_READ` only (no write, no delete sharing),
   hashed through that handle, and **the handle is kept open** → `verified`
   with the names, lengths and SHA-256 hashed through the held handles. A
   published member that another program already has open for writing (for
   example through a hard link from elsewhere) fails that open with a sharing
   violation: the result is `conflict`, no receipt is written and the folder
   is left in place (see below for why it is not `busy`).
7. Node checks that the `verified` reply is exactly the staged manifest:
   the same count, order, names, lengths and SHA-256 as Node's private,
   frozen copy of the manifest. A malformed, empty, reordered or different
   reply is a protocol `io-error` (Node sends `abort`), never an inbox
   outcome such as `missing` — unless the helper answers that `abort` by
   refusing the withdrawal as `conflict` (the published folder holds
   something it did not stage, or its ownership cannot be established, so it
   is left in place without a receipt). That `conflict` takes precedence,
   because it describes the folder the caller will find. Node then sends `seal` → the helper
   repeats the stability check — including that the published folder still
   lists exactly the verified members — just before the receipt is renamed
   into place, commits the receipt, and only then releases the held members
   (in a `finally`) → `published`. While they are held, a writer, a rename
   or a delete of a published member fails with a sharing violation, so the
   digests in the committed receipt are the bytes in `NITraces` at the
   moment the receipt is committed. Membership is guaranteed differently:
   the held handles do not stop a new name being created in the folder, and
   the last listing and the receipt rename are two steps, not one atomic
   operation. What is guaranteed is (a) the members' names and bytes, held
   from verification through the commit, and (b) the folder's membership as
   of the last listing immediately before the rename. A file created after
   that listing (or after the commit) is not prevented; it is detected
   later, because `already-collected` and receipt recovery require the
   folder's exact membership, so a retry reports `conflict`. On `abort` or a
   closed protocol at this pause, or if a source or inbox check fails after
   the rename, the helper releases the members (the withdrawal is a rename
   Windows refuses while a member is open) and withdraws the published
   folder **only while it provably holds nothing but what this helper
   staged**: exactly the staged names (case included), as plain files whose
   volume serial and file id equal those recorded when each was created. It
   is then renamed back to its staging name (never replacing anything) and
   only those files, each re-checked by identity, are deleted, then the
   empty folder; so no `NITraces` without a matching receipt is left behind.
   If the folder holds anything else (for example a file added after
   `verified`, or a replaced member), or its ownership cannot be established,
   it is left in place as `NITraces` without a receipt and the result is
   `conflict` (also after an `abort`, which the helper answers with that
   refusal). A listing or identity read that fails during this ownership
   check is handled exactly like a mismatch, never as an `io-error` that
   skips the restore: the folder is kept as `NITraces`, or, if it had already
   been renamed back to staging, renamed to `NITraces` again (`conflict`,
   "ownership could not be established"), and it is excluded from every
   later cleanup step of that helper. A file that appears between the ownership check and the
   deletions is never deleted: the folder cannot be removed, so it is renamed
   back to `NITraces` (`conflict`); if even that rename fails, it stays under
   its staging name (`conflict`) and later attempts never open or delete it
   (they report it as a leftover). A file in the published folder at the
   last listing before the receipt rename — added while it is verified, or
   after `verified` — is someone else's: the result is `conflict`, no receipt
   is written and the folder is left in place (it no longer holds only what
   the collector staged, so it is not the collector's to withdraw). A file
   created after that last listing is not prevented (see above). If it
   persists, a retry or recovery reports `conflict`, never
   `already-collected`; a retry does not prove that a transient entry,
   created and removed again, never existed. A
   member already open in another program is treated the same way, as
   `conflict` rather than `busy`: `busy` means that something the retry can
   simply wait for is still in progress (an *inbox source* still being
   written, or another attempt on the same run folder), whereas here a program has
   reached into the published copy, which is no longer owned staging that
   the collector may discard (the withdrawal rename would fail under the open
   file, and discarding would delete a file another program holds). The
   folder stays for the operator; a later retry recovers it by verification
   only if it still matches the inbox exactly. Only after `published` does
   Node return `collected`. The receipt's `publishedUtc` is read when Node
   requests publication, after the final recheck (and `beforePublish`),
   immediately before the rename — never when the copy was staged.

The ready/commit pause is also the deterministic test point for injecting a
late split part, and the `verified`/`seal` pause the one for a writer racing
the receipt commit. Any helper refusal arrives as `error` with a fixed code and a
fixed path-free sentence; Node shows that text only when it is short printable
ASCII without slashes. Malformed, out-of-order or missing output, an unknown
code, an early exit or the deadline (10 minutes by default) is `io-error`, and
the helper is killed. `collectTraces` waits for the helper process to exit
(stdin closed, then killed after 5 s if it lingers), and no timer of the
collection outlives the result (a caller's process can end as soon as it has
the result). Every result except `io-error` with `cleanup: 'unconfirmed'` is
returned only once no helper process of the attempt is running (it exited, or
none was started), so none of its held handles outlive that result. If even
the killed helper does not exit within the grace
period, the result is `io-error` with `cleanup: 'unconfirmed'` — never
`collected`, and never the refusal it would otherwise have returned: a refusal
such as `busy` or `changed` tells the caller a retry is safe, which is only
true once the helper (and any staging or sources it holds) is gone. The same
holds when an unexpected exception (for example thrown by the `onReady` or
`beforePublish` callback) ends the collection: if the helper exited, that
exception is rethrown unchanged; if it did not, the result is `io-error` with
`cleanup: 'unconfirmed'` and the exception as `cause`. The `onReady` and
`beforePublish` callbacks are bounded by the session: each wait races the
deadline, the helper's exit and broken output, so a callback that never
settles cannot hold the result. The collection then ends as `io-error` through
the same exit confirmation (`cleanup: 'unconfirmed'` if the helper does not
exit). `onReady` receives its own copy of the staged manifest; Node serializes,
compares and returns only its private, frozen copy, so a callback that changes
its argument, at once or later through a retained reference, changes nothing
that is published, sealed or returned. Once the helper is known to have
exited, Node sends it nothing more and waits for no reply from it: every
send checks for a known exit, not only `abort`, so a nonterminal reply the
helper wrote before it exited and Node reads afterwards (for example a
buffered `opened`) is never answered (no `plan` is written; the result is
`io-error`), and no acknowledgement of `abort` is awaited. Node only drains
the output the helper already wrote, for at most the 5 s grace period. A terminal message
written before the exit still counts, and a pipe that stays open after the
exit cannot hold the result until the deadline. Success also requires that the helper's
output ends cleanly: after the helper exits, its stdout must close with nothing
after the terminal message (`published`, `confirmed` or `done`) — no further
message, malformed line or unterminated text — or the result is `io-error`. A helper process that
could not be created at all (Node's failed spawn: no PID, an `error` from
`spawn`, never `exit`) is `io-error` with `cleanup: 'not-started'`, returned
without a grace period or kill and without advice to wait for an exit that
cannot occur; only a process that was created and then could not be confirmed
gone blocks a retry on cleanup grounds. Deviation from the brief: the commit step is split into
`commit` → `recheck` → `publish` → `verified` → `seal` so that the TypeScript
planner, not the helper, decides whether the re-enumerated set changed, and
Node seals only the bytes the helper holds.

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
  last-write time and change time are snapshotted by handle immediately after
  that source is opened, before the next source is opened (so an attribute
  write to an earlier source while a later part is being opened shows as a
  change rather than being absorbed into its baseline), and
  compared after its copy, again after an existing destination is re-hashed,
  and again at `commit` or before a recovered receipt. Any difference (a part still
  growing or touched, e.g. through an attribute write the read-only share
  does not block) is `busy` and retryable, never a copied half-written part.

### Run admission

One collection attempt per run folder runs at a time. After both chains are
open and before the inbox or the run folder is listed, the helper creates or
opens the named mutex `Local\LbaTraceCollect.Run.<volume serial>.<file id>`
with `System.Threading.Mutex` (no extra P/Invoke). The key is the run folder's
identity, read with `FileIdInfo` from the handle the helper already holds,
never its path, so another case, an 8.3 short name or any other spelling of
the same folder gives the same key, and different run folders never share
one. The helper tries the mutex once, without waiting (`WaitOne(0)`):

- Held by another attempt: the result is `busy` (another trace collection of
  this run folder is in progress), before any
  listing, creation or change in the run folder, and without `leftovers`
  (nothing was listed). `busy` is retryable: the retry is admitted once that
  attempt has finished. Before `opened` this is the only `busy` the helper
  reports, so Node names the run folder rather than DETT or NI I/O Trace.
- Abandoned (`AbandonedMutexException`: the previous holder died without
  releasing it, while another process still had the mutex open): that
  holder cannot still be collecting, so the attempt is admitted. When no
  other process has it open, a dead holder's mutex simply no longer exists.
- Any other failure to open or wait on the mutex is `io-error`.

The helper holds the mutex until it has written its terminal reply and
released every other handle, and releases it on every path (in a `finally`);
Windows releases a killed helper's. Every result except `io-error` with
`cleanup: 'unconfirmed'` is returned only after the helper has exited, so a
sequential retry after such a result is never refused by the attempt it
follows. With `cleanup: 'unconfirmed'` the helper may still be running and
holding admission and its handles (see Outcomes): the caller must not retry
until the helper's exit is confirmed (a retry before then can be `busy`).
Because one attempt at a time lists and creates in a run folder, the
leftover limit (see Existing destinations and interruptions) is a bound for
the run, not only for one listing.

The scope is one Windows session: the same session ID (the console session or
one RDP session). `Local\` is that session's kernel object namespace
([Kernel object namespaces](https://learn.microsoft.com/en-us/windows/win32/termserv/kernel-object-namespaces)),
which separates session IDs, not authentication logons (LSA logon IDs).
Attempts in other sessions (another signed-in user's session, a service in
session 0, another remote session) do not see the mutex and are out of scope,
as are non-Windows platforms (which never collect). Within one session,
processes running under other credentials or logons (for example through
`runas`) reach the same mutex, subject to its security descriptor: an attempt
that may open it is serialized with the others (`busy`), and one that is
denied access is `io-error` before anything is listed. A process in the same session
that opens and holds the mutex name can make attempts on that run folder
`busy`, or `io-error` if it denies access; it cannot make one succeed.

### Staging, publication and receipt

- Staging is `<run>\.lba-trace-staging-<generation>` (32 hex digits from a
  CSPRNG), created with `FILE_CREATE` relative to the held run handle on the
  destination volume. Every attempt draws a fresh generation, so its staging
  and temporary-receipt names never coincide with an earlier attempt's
  leftovers; a generation whose names are already present (only possible
  when one is injected) is refused as `conflict` before anything is created,
  and `FILE_CREATE` would refuse the collision anyway. Members are created with `FILE_CREATE`, written, flushed,
  closed and re-read from staging before `ready`.
- Publication is `NtSetInformationFile(FileRenameInformation)` on the held
  staging handle with `RootDirectory` = the held run handle and
  `ReplaceIfExists = FALSE`. An existing name gives
  `STATUS_OBJECT_NAME_COLLISION` → `conflict`; nothing is overwritten. The
  published folder is verified again through the same handle, and its
  members stay open read-shared only until the receipt is committed (step 7).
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
  `unsafe-path`. A receipt without `NITraces` is `conflict`. A published
  member that another program holds open incompatibly when the destination is
  described or re-hashed (a sharing violation) is `conflict`, left untouched,
  exactly as on first publication; any other read failure stays `io-error`
  (`busy` is kept for inbox sources and run admission). After hashing,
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
- Recovery is by verification, never assumption, and deletion is
  **owned-only**: a helper deletes only objects it created itself in this
  attempt, each re-checked on the handle that deletes it against the name and
  identity (volume serial and file id) recorded when it was created. It never
  opens, empties or deletes anything an earlier attempt left — a staging
  folder or temporary receipt from an interrupted or killed attempt, of
  whatever type and contents, even one holding only plain files named as
  this plan's members. A matching name is no proof of ownership, and neither
  is a file id saved after its handle closed (a hard link shares it). Node
  reports such entries (run-folder names matching
  `.lba-trace-staging-<32 hex>` or `.lba-trace-collection-<32 hex>.tmp`) by
  name only, sorted, as `leftovers` on the result, for the operator to check
  and remove; the new attempt works under its own fresh generation, so
  collection is not blocked. Leftovers sit beside `NITraces`, not in it, and
  the receipt is `trace-collection.json`, so they take no part in
  `already-collected`, recovery or any membership check. Accumulation is
  bounded: an interrupted attempt leaves at most one staging folder or one
  temporary receipt (it never holds both at once), and while 4 or more
  leftovers (`TRACE_COLLECTION_LEFTOVER_LIMIT`) are present, an attempt that
  could create another (a first collection, or receipt recovery) is refused
  as `conflict` before anything is created. Run admission makes this a bound
  for the run rather than for one listing: no other attempt in the same
  Windows session can list or create in the run folder between this attempt's listing
  and its creation, so with 3 leftovers the one admitted attempt brings the
  run to at most 4 of the collector's entries, and the next is refused.
  `leftovers` still names every exact match; it is never truncated. Checking
  an existing destination against its matching receipt creates nothing and
  still answers `already-collected` (with `leftovers`).
  A crash between publication and receipt leaves `NITraces` without a
  receipt; the retry verifies it against the inbox and writes the receipt
  with `recovered: true` (`already-collected`). Before any receipt the helper
  re-hashes the destination first, then re-checks the sources and the inbox's
  candidate entries, so a source touched during that final hash is `busy`, a
  late part or competing export is `changed`, and no receipt is written. A
  helper failure before publication deletes the files it staged (each only
  while it is still the file created under that name) and then the folder; a
  staging folder that still holds someone else's file, or whose ownership
  could not be established, is left in place. A killed helper cannot clean
  up: its staging or temporary receipt stays, and later attempts report it as
  a leftover and never delete it.

### Outcomes

`collected` and `already-collected` carry the receipt. Refusals:
`busy`, `missing`, `gap`, `competing-set`, `invalid-name`, `changed`,
`conflict`, `unsafe-path`, `io-error`, and `unsupported-platform` (any non-
Windows platform, returned without starting a process or touching a profile).
A refusal carries `cleanup` only with `io-error`: `'unconfirmed'` when a
helper process was created and could not be confirmed to have exited (the
caller must not retry until it has; after an unexpected exception that
exception is the `cause`), `'not-started'` when the helper process could not be
created, so nothing was opened or changed.
`busy` covers an inbox source that is still open or changing and another
attempt holding the run folder's admission; both are retryable.
A result carries `leftovers` exactly when Node received a valid `opened` (the
helper's listing of the run folder): the names of every staging folder and
temporary receipt earlier attempts left there, sorted, never truncated, and
`[]` when there are none. A result that ended before Node received a valid
`opened` — a refusal while the folders, the destination or the receipt were
inspected, a `busy` admission, a helper that could not start, a refused path
or another platform — omits the property, and that omission is not proof that
the run folder holds no leftovers. The `#224` UI can show them as
"left by an interrupted collection; check and remove".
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
- Run admission is scoped to one Windows session, the same session ID
  (`Local\`: the console or one RDP session), not to an authentication logon.
  A second attempt on the same run folder from another session (another
  signed-in user's session, a service in session 0, another remote session) is
  not serialized with it; the leftover bound and the one-attempt-per-run
  guarantee do not cover it. Other credentials or logons in the same session
  reach the same mutex, subject to its security descriptor: serialized
  (`busy`) if they may open it, `io-error` if they are denied. The next slice
  runs collection from the operator's own session.
- Published members are held read-shared only from their verification until
  the receipt is committed: within that window the committed receipt's
  digests are the bytes of those names in `NITraces` (a writer, rename or
  delete of a member is refused with a sharing violation; a member already
  open elsewhere is `conflict`). Folder membership is checked, not locked: it
  is compared at the last listing immediately before the receipt rename, and
  a file created after that listing is not prevented (the handles do not stop
  a new name, and listing and rename are not atomic). Such a file, if it
  persists, cannot make a later collection succeed: `already-collected` and
  recovery require the exact membership, so a retry reports `conflict`. A
  retry does not prove that a transient entry, created and removed again,
  never existed. After the receipt is
  committed and the helper exits, `NITraces` is ordinary run data; later
  changes are not prevented, and a later collection detects them by
  verification (`conflict`).
- Withdrawal and staging cleanup delete only what this attempt's helper
  created, each object re-checked by name and recorded identity on its
  deletion handle; a folder holding anything else, or whose ownership check
  failed, is left for the operator. So an interrupted collection can leave
  `NITraces` without a receipt (`conflict` on retry) or a staging folder or
  temporary receipt rather than delete someone else's file. Later attempts
  never delete those leftovers: they report them as `leftovers` and refuse
  to add a fifth.
- Not covered: a same-account adversary racing within the staging folder
  between verification and rename (the published copy is re-verified, which
  detects but cannot prevent it), hard-linked sources, and non-NTFS/ReFS or
  network volumes (refused). Leftovers from killed attempts are not
  inspected at all, so their contents are not covered.

## Verification

T-141 adds `test/trace-collect.mjs` (in `npm test`). Host-free cases script a
fake helper: protocol order and the exact `open`/`plan`/`publish`/`seal` messages,
receipt contents, success only after `published`, the result only after the
helper exited (a lingering helper is killed; one that still does not exit is
`io-error` with `cleanup: 'unconfirmed'`, also when the helper had refused with
`busy` and when an `onReady` exception ended the collection, which is kept as
`cause` and rethrown unchanged when the helper exited), a real spawn of an
absent executable (`io-error`, `cleanup: 'not-started'`, no grace wait and no
advice to wait for an exit), no success on exit or a
publish refusal, on an exit at `seal`, or when the `verified` digests differ
from the staged manifest (`abort`), a `verified` reply that is empty for a
member, reordered, short or extended (`io-error`, never `missing`), a callback
that edits the manifest it was given, at once or through a retained reference
while the helper publishes (nothing sealed or returned changes; held bytes
that differ from the private staged copy are `io-error`), `onReady` and
`beforePublish` callbacks that never settle (bounded by the deadline or the
helper's exit, `cleanup: 'unconfirmed'` when the helper does not exit), output
after the terminal message — a malformed line, a second message or
unterminated text after `published`, `confirmed` or `done` (`io-error`, never
success), planner refusals abort before a plan, reparse/folder members,
late parts and stray leftovers at the recheck, every helper refusal code, an
empty export, malformed/out-of-order/unknown/silent output and the deadline,
invalid receipts and generations, receipts whose timestamps are not real
canonical UTC instants (`conflict`, never `already-collected`),
`publishedUtc` read after the ready pause and the recheck (an injected clock
advanced at the pause),
compare-mode no-op (acknowledged only after `confirmed`)/recovery/conflicts
plus a late part or destination change
after hashing, earlier attempts' leftovers reported by name and never sent for
deletion (a generation that collides with one, and a fifth that would be
created at the limit, are `conflict` before a plan; a matching receipt still
answers `already-collected`), a helper that exits while `onReady` is pending,
or while Node waits for its `abort` reply, with stdout left open after the
exit (settles within the grace period instead of the deadline; no reply
awaited, and no `abort` sent once it has exited), its last `published` still
drained into `collected`, no timer left running after the result when the
helper exits during either shutdown wait (on stdin close or only when killed),
a withdrawal `conflict` taking precedence over an
inconsistent `verified` reply, a nonterminal `opened` delivered after the
helper's `exit` event and before its stdout ends (nothing, in particular no
`plan`, is written after the exit; `io-error`), `leftovers` present exactly
after a valid `opened` (`[]` when there are none; omitted on a refusal before
it), a `busy` before `opened` reported as the run folder's admission, Linux
and unsafe paths without spawning. Windows-only cases run the real helper on
synthetic temp trees: the native any-name layout, unsplit XML, a 3+1-part
case-mixed family with NI-like sizes (200 × 1024 B, overshoots of 7 and 611 B)
and a short last part, no files, DETT only, missing inbox,
gap, competing sets, leftover `.det`/`.nitrace`/`.csv`, identical (no-op) and
different (conflict, untouched) destinations, a source held open for writing
(`busy`), a source whose last-write time changes after its copy (`busy` at
commit, nothing published, retry collects), an opened source touched while a
later split part's open is held inside the file system by a test oplock
(`busy` on a first collection and on a matching receipt instead of
`collected`/`already-collected`; retries collect, then confirm), a late part
written at the
ready/commit pause and one written after the recheck, just before `publish`
(both `changed`, nothing published, retry collects), late names the planner
refuses — `Capture.000001.xml.` (trailing dot) and `desktop.ini ` (trailing
space) — written after the recheck (`changed`, nothing published), a split part added just
before the matching-receipt `confirm` (`changed`, receipt and destination
untouched), a file added to the published folder while it is verified
(`conflict`, no receipt, the file left in place, retry `conflict`), a
published member rewritten (same name and length) and renamed at the
`seal` pause, between verification and the receipt commit (both refused with
a sharing violation, `collected`, every receipt digest equal to the SHA-256 of
the committed file), a published member already open for writing through a
hard link from outside the run (`conflict`, no receipt, left in place), an
`abort` or a closed protocol at the `seal` pause (withdrawn: no `NITraces`,
staging or receipt left; retry collects), the same with a file added to the
published folder after `verified` (`conflict`, the folder and that file left
in place, no receipt, retry `conflict`), a foreign file and a replaced staged
member in staging when a late part makes the collection `changed` (only the
collector's own staged file is deleted; the leftover is kept and reported,
also by the retry, which collects), an earlier attempt's staging folder
holding a member-named file and its temporary receipt, a staging-named file,
a temporary-receipt-named folder holding a member name and a staging folder
holding a member-named folder (all kept byte for byte and reported as
`leftovers`; the retry collects and a further retry is `already-collected`),
an ownership inspection that fails while withdrawing at the `seal` pause,
before and after the folder was renamed back (`conflict`, the folder kept or
restored as `NITraces` with nothing deleted; the retry recovers it), a
published member open in another program on a
retry with a matching receipt and on receipt recovery (`conflict`, nothing
written, as on first publication), a file added to `NITraces` after the
receipt commit (retry `conflict`, receipt untouched), an
existing receipt that is not valid UTF-8 (`conflict`, untouched), an
unrelated `desktop.ini`/`Thumbs.db` added mid-transaction (ignored: `collected`
or a recovered receipt) while a competing `.csv` export is still `changed`,
a run folder reached
through an 8.3 short alias inside the inbox (`unsafe-path`, skipped when short
names are disabled), junctions as the inbox, an ancestor, a candidate
and the destination, a killed helper then retry (its staging kept and
reported), and a published folder without receipt then retry (its temporary
receipt kept and reported), two overlapping attempts on one run folder holding
three leftovers (the second, started while the first holds admission and
before the first has created anything, is `busy` with the run folder
unchanged and no `leftovers`; the first collects; never more than 4 of the
collector's entries in the run), the same run folder through another case and
its 8.3 short name while an attempt holds it (`busy`; the 8.3 spelling when
short names exist) and a different run folder at the same time (`collected`),
an attempt killed holding admission while another process keeps the mutex
open (abandoned: the retry is admitted and collects), and `leftovers` omitted
when the receipt is refused before `opened` but `[]` after a clean
collection — with exact names, SHA-256 and an unchanged inbox.
No real profile inbox or run is touched. Native VMware acceptance remains open.
