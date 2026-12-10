# ADR-0102: Trace inbox planning and the safe collection boundary

- Status: Proposed
- Date: 2026-12-08
- Owner: WIN
- Traces to: LBA-REQ-141

## Context

#215 under epic #202 requires post-Stop collection from the capture account's
`%USERPROFILE%\NITraces`. #218 merged as
`eb50cd898f4adabaf2f917c7b85caa0b393ddf24`; current develop ends at
LBA-REQ-130 / ADR-0101, with no open LBA PRs at allocation. Epic reservations
131–140 are not reused. This record allocates 141 / 0102.

The full [proposal](../../proposals/3.1.0-ni-trace-inbox.md) remains the
acceptance contract. #206/#207 have not supplied a runner. DRS #103 remains
under review; the released DRS v0.2.0 pin cannot consume text-only DETT plus
split XML. Copying is not checking, coverage proof or native acceptance.
**Update:** LBA 3.1.0 bundles DRS v0.3.0 (#216, PR #231), which accepts
text-only DETT plus split XML.

## Decision: partial slice, no unsafe filesystem adapter

Implement only pure collection planning and capture-clock metadata now.
Do not introduce a command, setting, automatic inbox scan, writer control,
preference change or alternate DRS pin. Existing manual saves remain the
default; Linux neither reads the profile nor records Windows trace offsets.

- `src/traceInbox.ts` validates an enumerated list of exact top-level
  basenames with the same discovery rule as DRS (`traceKindOf` /
  `checkTraceKinds` and `orderedIoTraceXmlFiles`): exactly one `.txt` (DETT,
  any name) and exactly one NI I/O Trace XML family of any base name, i.e.
  `<base>.xml` (part 0; alone it is a valid unsplit export) plus contiguous
  `<base>.NNNNNN.xml` parts from `000001`. A name matching
  `^(.*?)\.(\d{6})\.xml$` is a part of base `$1`. Windows matching ignores
  case (extensions and bases) but returned names preserve it; the plan lists
  DETT, then XML by sequence. Arming rejects even one old candidate (any
  `.txt`, `.xml`, `.det`, `.nitrace` or `.csv`), including an orphan tail.
  No directory copy or content parsing is performed.
- A second `.txt`, a second XML base, a part of another base or a `000000`
  part is a competing set; parts without their base are `missing`, naming the
  expected base; a missing part number is a gap. Leftover `.det`, `.nitrace`
  and `.csv` exports are refused: the collector copies only the `.txt` and the
  XML family, so a leftover would make the run ambiguous for DRS. Other files
  (e.g. `desktop.ini`) are ignored. A future adapter must reject alias/reparse
  entries and validate candidate regular-file handles before supplying digests.
- **Naming amendment (2026-12-08).** The first slice required the fixed names
  `dett.txt`, `niiotrace.xml` and `niiotrace.NNNNNN.xml`. Redacted native
  VMware evidence on #215 showed the guest writing `Capture.xml` (a manual NI
  I/O Trace export) and `Main Application Instance.txt` (a DETT File » Export),
  which that rule refused as `missing`. The operator chose any-name discovery
  matching DRS; the former fixed names remain one valid instance of the rule.
- A manifest requires positive safe-integer lengths and SHA-256 per member,
  exact names and sequence. Comparison notices a late additional part,
  changed bytes/lengths or a changed basename. This is **data validation**:
  no manifest proves that the filesystem stayed stable or that a run owns it.
  The native adapter must re-enumerate/re-hash under its protected transaction.
- `captureOffsets.ts` exposes Start/Stop hooks in integer minutes east of
  UTC. Windows interactive capture observes Start in memory, observes Stop
  on entry to finalization (before asynchronous draining), and writes both
  fields together into `capture-meta.json` at finalization. Assembly validates
  both-or-neither and passes both into the real builder's `capture.json.meta`.
  A changed offset is retained, not repaired. Historical metadata stays absent.
- Trace-check expectations now come from the stored pair, not from a review
  host's timezone or an mtime. A malformed/partial/changed pair is a check
  error; the existing legacy check-error UI policy is not replaced in this
  slice. DRS v0.3.0's local-time dating refusal and the required-attachment
  gate must be integrated before the new runner is enabled.

## Precise filesystem blocker

Inspected `tdms.ts` (`readOwnFile`, `openOwnFile`, own-folder checks),
`mcp/activeCaptureEvidence.ts` (`safeReadFile`), `captureMarkers.ts`,
`captureStorage.ts`, `drsPin.ts` and `drsRuntime.ts`. These provide useful
identity/digest/regular-file checks but not the complete new invariant:

1. On the Windows Node 24 runtime, `fs.constants.O_NOFOLLOW` is absent.
   The existing fallback ordinary open plus before/after `lstat`/`fstat`
   does not prevent ancestor reparse traversal between lookup and open.
   `realpath` is an observation, not a held directory capability.
2. Node's path-based opens expose no Windows share-mode policy to deny
   source writes/deletion while collecting, and no directory-relative
   handle walk for binding every component and rejecting all reparse tags.
   Additional observations cannot establish an immutable source set.
3. `rename` is path-based and has no explicit no-replace directory
   transaction bound to held parent handles. The existing hard-link cache
   publication is for **one file**, not atomic publication of a directory.
   Check-then-rename is not a substitute.
4. No existing durable capture-account reservation/transaction primitive
   coordinates windows, reloads, ownership generations, abandoned runs,
   receipts and a checker outbox.

A follow-up needs a reviewed native Windows backend (or an existing
dependency demonstrated to provide these exact primitives), synthetic
Windows race/fault tests, and an explicit filesystem-support contract.
Do not represent interface mocks as proof of those OS guarantees.
No native dependency is added or permissions changed here.

**Update:** [ADR-0103](ADR-0103-trace-collection-transaction.md) supplies
points 1–3 with a Windows PowerShell 5.1 `Add-Type` helper (held
handle-relative component walk refusing reparse points, read-share-only
sources, held-handle enumeration, `ReplaceIfExists = FALSE` publication
relative to the held run folder) and synthetic Windows race/fault tests. Point
4 (durable reservation/ownership across windows and reloads) is supplied by
[ADR-0104](ADR-0104-trace-collection-lifecycle.md).

## Station-root integration implemented

`validateDrsStationRoot` no longer treats a sibling `NITraces` directory as
capture-origin evidence for an entire ancestor (notably the capture-account
profile). It reuses `canonicalDirectory`, `contains` and `captureIdOf`:

- The station root cannot itself contain `NITraces`, enter its subtree or
  traverse it through a junction that exits elsewhere. Requested ancestry
  and the ancestry of **every canonicalized intermediate prefix** are checked,
  not just the final canonical root. Thus an alias into an unregistered
  historical run's NITraces (or a nested directory below it), followed by an
  outbound junction, remains refused even outside the account inbox/configured
  capture roots. On Windows the capture-account inbox's
  canonical target is also excluded when the inbox is a junction outside
  those ancestries.
- Capture metadata/session/ring/frame/GPU markers, owned TDMS series, explicit
  run/storage roots and named `run-<uuid>` directories containing traces retain
  their capture exclusion. Only a sibling trace directory **without capture
  origin** ceases to classify the entire ancestor as a run.
- Tests use synthetic profile/run/inbox/station trees in the original fixture
  location, with genuine Windows junctions. They verify allowed sibling
  stations, genuine/incomplete run descendants, inbox descendants, inbound and
  outbound junctions, aliases of redirected inbox targets and unchanged fixture
  trace bytes. No live inbox is moved/deleted, no test-path exemption is added
  and no ACL changes are needed.

These are the existing station guard's read-only, point-in-time path checks,
not the collector's still-missing safe-handle/race-proof transaction.

## Integration boundary still pending

**Update:** [ADR-0104](ADR-0104-trace-collection-lifecycle.md) implements the
reservation, `pending` at Stop, **Traces saved**, retry and abandon, the
pending/abandoned gates and the one run-copy check (with its crash semantics)
in the Windows capture lifecycle. LBA 3.1.0 bundles the compatible released
DRS v0.3.0 (#216, PR #231). The #206/#207/#208 runner integration and the
two-run VMware acceptance remain pending.

- Reserve the capture-account inbox for the exact run/destination before
  writers; persist a generation-bound ownership record across windows and
  reloads. Require an empty candidate set under the reservation. Old traces
  are the operator's to archive; LBA never deletes/moves them.
- #207 stops measurement first; persist `pending` before advertising the
  stopped run, independently of stopped/failed workload state. Require
  **Traces saved** acknowledgement, then allow retry or explicit abandonment.
- Stage on the destination volume; hold safe source/destination handles,
  reject aliases/reparse traversal, hash/length verify and re-enumerate for
  late rollover. Publish atomically without overwrite. Identical destinations
  are no-ops only after full verification; different destinations conflict.
  Recover interrupted publication by verification, never assumption; delete
  only what the current attempt created (an earlier attempt's staging is
  kept and reported, never deleted; ADR-0103). Keep the durable run-local receipt outside NITraces.
  **Implemented as an exported API** by
  [ADR-0103](ADR-0103-trace-collection-transaction.md) (`src/traceCollect.ts`);
  [ADR-0104](ADR-0104-trace-collection-lifecycle.md) calls it from the Windows
  capture lifecycle.
- Do not invoke `startTraceGuide`'s empty-directory creation or its watcher
  for required inbox mode. Pending/abandoned attachments cannot launch
  review or seal trace-complete reports. Publication schedules one normal
  run-copy check via a durable deduplicated handoff; `copied` is not a DRS pass.
  Define crash recovery of that handoff, rather than claiming exactly-once
  execution across a crash without a transactional/idempotent consumer.
- Release a compatible immutable DRS artifact before updating the LBA pin
  (done: LBA 3.1.0 pins DRS v0.3.0, #216, PR #231); then integrate
  #206/#207/#208 and perform the two-run VMware acceptance.

## Verification

T-141 tests synthetic planner/manifest data: the native any-name layout,
arbitrary-base case-mixed families, the former fixed names, exact spelling and
sequence, single/ten-part/short-last inputs, stale any-name candidates and
tails, two `.txt` files or XML families, parts without base, `000000` parts,
gaps, duplicates, `.det`/`.nitrace`/`.csv` refusal with unrelated files
ignored, digest differences and metadata through the actual builder.
`test/extension-activation.mjs` exercises independent synthetic Start/Stop
clock offsets through the interactive capture lifecycle. `test/drs-runtime.mjs`
also covers the corrected station-root boundary above. No files are
collected by these tests. Busy-source, interrupted publication, physical
byte-copy fidelity and cross-window/reload reservation tests remain pending
with the native backend; this partial PR does not close #215.
