# ADR-0104: Post-Stop trace collection lifecycle in the Windows manual runner

- Status: Proposed
- Date: 2026-12-09
- Owner: WIN
- Traces to: LBA-REQ-141

## Context

[ADR-0103](ADR-0103-trace-collection-transaction.md) exports the Windows
collection transaction (`collectTraces` in `src/traceCollect.ts`), and nothing
calls it. [ADR-0102](ADR-0102-trace-inbox-safe-collection-boundary.md) lists
what the integration still needs: reserve the inbox before the writers,
persist `pending` before the stopped run is advertised, require **Traces saved**,
allow retry or an explicit abandon, gate review and reports, and hand the copy
to one normal check. #224 is that lifecycle and UI slice of #215.

Native runs on #215 showed the last NI I/O Trace part written 3.0 s after LBA
Stop, and the DETT export 57–76 s after Stop. The operator's stop order
(#215 comment 7525532365) is: LBA Stop, then stop NI I/O Trace logging, then
stop DETT and finish its File » Export. Only then are the traces saved.

## Decision

`src/traceLifecycle.ts` holds the host-free lifecycle (`TraceAttachments`),
and `src/extension.ts` wires it into the Windows capture commands.

### Mode

- On Windows, a capture uses the trace inbox when `%USERPROFILE%\NITraces`
  exists at Start. `USERPROFILE` must be a drive path. Without the inbox, the
  capture keeps the ADR-0100 manual save: Stop creates the run's `NITraces`
  and shows *Save your traces*. There is no setting.
- Linux never resolves or inspects a Windows profile (`traceInboxPath`
  returns nothing off Windows). Legacy runs and runs without traces stay on
  ADR-0100.
- The capture folder must be on a local drive, outside the inbox, and must not
  contain it, because the collector refuses any other layout. Otherwise Start
  is refused with a remedy: set `captureStorageRoot`, or rename `NITraces` to
  capture without collecting traces.
- Both paths must also be folders the collector can open, because it refuses
  (`unsafe-path`) a drive that is not a local fixed or removable drive, a SUBST
  drive, a volume that is not NTFS or ReFS (exFAT or FAT, the format of many
  new USB drives), and a reparse point on any component, and would fail every
  retry of a run that Start let record. Before it arms, Start
  (`traceStartProblem`) first `lstat`s every folder of both paths, for an
  early message that names the path: a junction or symbolic link, a file, or
  a folder it cannot check refuses Start. It resolves no path, not even a
  drive root, so an 8.3 short name (`C:\Users\OPERAT~1`) or a second drive
  letter is never refused there. Then the collection helper itself decides
  (`checkTracePaths`): it runs the helper's own first operation, `open`, on
  both paths (folder chains opened by handle and both folders listed; nothing
  is created or changed), then `abort`, so Start and every collection apply
  one rule set. The check is asynchronous, bounded (30 s; about 0.7 s on a
  laptop) and fails closed: a refusal, a helper that cannot start, a timeout
  or a helper whose exit is not confirmed refuses Start with the cause and the
  remedy. It runs only when the inbox exists. The refusal takes the existing
  path: Start disarms and removes its empty run folder. Not covered: a path
  changed after Start, which fails collection as `unsafe-path`; the run then
  stays pending (retry or abandon).

### Arm at Start

- Start creates the run folder, `<capture root>/captures/run-<id>` (with
  `captures` on first use), before it arms the inbox, and arming makes sure
  that folder exists. Every armed reservation therefore names a folder its
  capture made, so a folder that is not there later never proves that the run
  did not start. A Start that does not hand the capture over (arming refused,
  an earlier trace set, **Recheck**, the operator cancels its prompt, or an
  error) disarms, then removes the run folder only while it is empty: a
  non-recursive remove, best effort, whose failure is logged and never fails
  the start. An empty leftover therefore never becomes the latest run. A host
  that ends at the Start prompt leaves an armed run whose folder is present:
  the next `resume` makes it pending and writes its record there, because the
  operator may already have started NI I/O Trace and DETT.
- The reservation is `lba-trace-inbox-reservation@4` in
  `<globalStorage>/trace-inbox/reservation.json`. Every window of this VS Code
  installation and profile shares it. It holds:
  - the run ID, the run folder and the inbox;
  - the owning extension host's identity: its PID (`ownerPid`), its Windows
    process creation time (`ownerStartedUtc`: an instant exactly as
    `Date#toISOString()` writes it, or `null` when it could not be read) and a
    random token of that host (`ownerToken`);
  - `armed` or `pending`;
  - the attempt count, and the last remedy;
  - while a collection helper may run, its identity: its PID (`helperPid`)
    and its Windows creation time (`helperStartedUtc`, in the same form, or
    `null`). Both fields are present or both are absent.
- A reservation that cannot be parsed is never taken over or released: Start
  in inbox mode stays refused with *The trace inbox reservation could not be
  read*, and only removing the file clears it. This includes:
  - an `@1`, `@2` or `@3` reservation from a pre-release test build;
  - an `ownerStartedUtc` or `helperStartedUtc` that is neither `null` nor the
    writer's exact form. The reader requires an exact round trip, so `"1"`, an
    offset, a time without milliseconds or 30 February is refused rather than
    normalised and never reaches the creation-time comparison. `armedUtc` and
    `updatedUtc` decide nothing, so only their type is checked;
  - a `helperPid` that is not a positive integer, or only one of the two
    helper fields.
- The reservation file is created exclusively: a hard link to a complete
  temporary file, so an existing file means the inbox is held. The reservation
  is then replaced by a single-link copy, and only after that is the claim name
  removed. On Windows, a file that loses one of its two links can refuse every
  later replace (EPERM, for minutes, with no process holding it), so the claim
  link is never removed from the reservation's own file. If the copy cannot be
  written, the claim is released and Start is refused (*The trace inbox could
  not be reserved*).
- Transitions run under `reservation.lock`. Each one re-reads the reservation
  and writes it with a temporary file and a rename. The lock names its holder
  (PID and host token) and carries a random nonce, so two holds never have
  the same content. Its holder removes it only while it still holds that
  exact content.
- A lock, like a recovery claim, is published complete. Its full content is
  written to a unique temporary name (`<name>.<nonce>.tmp`), which is then
  hard-linked to the lock's name. A link never replaces an existing name, so
  the lock stays exclusive, and no reader ever sees an empty or partly
  written lock. The temporary name stays until the hold ends and is removed
  after the lock's name, so the file never loses one of two links while its
  name is in use (the Windows rule above). A host that ends while it
  publishes leaves at most that temporary name, which nothing reads, and the
  next window takes the lock at once.
- A lock whose holder has ended (its PID has no process, or this PID with
  another token, which is an earlier host) is recovered without ever removing
  a lock that someone else has taken since:
  1. The recovering window claims that exact lock content: it publishes
     `reservation.lock.<hash>.claim` the same way, where the hash is that of
     the lock's name and the content it read. The name has a fixed length.
  2. Only the claim's winner re-reads the lock and removes it (then its
     temporary name), and only when it still holds the content read. Nobody
     else can remove that content, because its holder has ended, so it
     cannot change between that read and the removal.
  3. A window that took the lock meanwhile wrote another nonce, so its lock
     is never removed. The claim is then released.
- A claim whose claimant has ended is recovered the same way, up to 64 levels
  deep: the window follows the chain of claims, recovers the deepest ended
  claim first, then each level above it, then the lock, in one pass. A chain
  deeper than 64 levels (only repeated crashes during recovery leave one) is
  never removed: the transition is refused at once with its own remedy, which
  names the state folder: close the other VS Code windows, delete the
  `reservation.lock` files in that folder (keep `reservation.json`), then try
  again. A live holder or claimant is waited for (about 1 s). After that, the
  transition is refused with *Another VS Code window is updating the trace
  inbox reservation. Try again.*
- A link that the file system refuses with `EPERM`, `EACCES` or `EBUSY` is
  waited out like a taken name, because Windows gives those while a name is
  still being deleted. When the wait ends with no lock at the name and no
  refusal that found it taken, the refusal names the storage problem instead
  of another window: the state folder and the error code, and that the account
  must be able to write there on a drive with hard links (NTFS). There is no
  fallback to a lock written in place.
- A lock or claim whose content names no holder (empty or unreadable) is
  never removed: its holder cannot be verified and may be live. Only an
  interrupted pre-release test build, which wrote its lock in place, can
  leave one. After the wait, the refusal says so and gives the remedy: close
  the other VS Code windows, delete the `reservation.lock` files in that
  folder (keep `reservation.json`), then try again. The `.recover` claims of
  those builds are not read.
- Arming happens inside the capture command, before the recorder starts:
  1. An unresolved earlier run refuses the Start and shows that run's guide.
     This window's pending run, or one whose window has gone, counts.
  2. A reservation held by another live window, or by one whose process could
     not be verified, refuses the Start; the message says which.
  3. The reservation is claimed, and then the inbox must hold no trace
     candidate (`assertTraceInboxEmpty`: any `.txt`, `.xml`, `.det`,
     `.nitrace` or `.csv`). If it holds one, the claim is released and a modal
     says *Archive the previous traces, then recheck*, with **Recheck**. LBA
     never deletes, truncates or moves traces.
  4. A modal then asks the operator to start NI I/O Trace logging and DETT,
     and to select **Start capture**. Cancelling releases the inbox.
- A Start that does not hand over a capture releases what it armed. The
  capture carries `traceInbox`, so Stop knows its mode.

### Stop to pending

- `finalizeCapture` first takes the stop boundary and ends the measurement:
  the frame source watch and its capturing beacons (ending them writes
  nothing), the resource sampler, the GPU sampler and the recorder are asked
  to stop, with nothing awaited in between. Only then does it record
  `pending`, for both a stopped and a failed capture, so a wait for the
  transition lock never lengthens the measurement. The record is written
  before the session state, the beacon, the status bar, the correlator or any
  message advertises the stopped run. A host that ends between the two steps
  leaves the run `armed`, and `resume` makes it pending (below). There are two
  copies:
  - the run-local `trace-attachment.json` (`lba-trace-attachment@1`), outside
    `NITraces`. It holds `runId`, `state`, `attempts`, `files`, `remedy`,
    `reason` and `updatedUtc`, and no paths;
  - the reservation.
- The run-local record is written first and the reservation second, so no
  moment has a `pending` reservation without its record. The gates never
  treat a run's traces as optional while the reservation names that run:
  - while the reservation names the run and its record is missing, the gates
    treat the run as `pending`;
  - if the host ends between the two writes, the reservation is still
    `armed` with a `pending` record. That is gated, and the run is taken over
    and made pending when its window has gone;
  - if the record cannot be written, the reservation is still made `pending`.
    `resume` writes a missing record of a pending run again, for this
    window's run and for one it takes over, as soon as it can be written;
  - a run that reached Stop is never released by this window as an armed
    run that did not start, even when Stop could not take the lock or neither
    write succeeded. `resume` then makes it pending.
- Stop marks the run as stopped in this window before any step that can
  fail, including taking the lock. From then on this window never disarms
  it, and `resume` completes its pending transition. So when Stop cannot take
  the lock (another window holds it past the wait, or a file error), the
  armed reservation stays and keeps the run's gates closed, and the next
  Start's `resume` makes the run pending instead of releasing it. The mark
  is kept in memory only: after a reload the armed reservation remains, its
  owner (the earlier host) has gone, and `resume` in any window makes that
  armed run pending (see *Ownership, reload and windows* for when its folder
  cannot be seen).
- A failure to record is reported (*its traces stay required*) and never
  holds up Stop.
- The ADR-0100 guide (an empty `NITraces` and its watcher) is not started for
  an inbox run. Its `NITraces` appears only through publication.

### The guide

- The post-Stop guide states the stop order exactly
  (`TRACE_COLLECTION_GUIDE`): *LBA Stop (already done), then stop NI I/O
  Trace logging, then stop DETT and finish its File » Export, then select
  Traces saved*. It also says that LBA copies the traces and that the operator
  does not move or copy them.
- Its actions:
  - **Traces saved** and **Abandon traces**;
  - after a refusal, the remedy with **Retry collection** and **Abandon
    traces**.
- A *Traces pending* status bar item reopens a dismissed guide. It uses the
  internal, uncontributed command `labviewBenchmarkActor.showPendingTraces`.
  A dismissed guide (or one an error closed) offers nothing more, so a late
  answer is ignored, but it keeps its run until the run is resolved or a
  newer guide replaces it. A click then reopens the run as verified now: a
  lost run with **Abandon traces** only, a run this window holds with its
  normal choices.
- Reopening a run's guide (from its status bar item) depends on what the
  guide is doing:
  - while its collection runs, or while it asks for the abandon reason, the
    guide is kept: no second guide offers **Traces saved** for a run that is
    being copied, and none interrupts the reason;
  - while it only waits on its choices, they are shown again, because a
    notification that VS Code has hidden never answers. The waiting guide is
    retired, so its late answer is ignored. The new guide shows only what
    was verified for this request: a run that `resume` returns to this
    window gets its full choices and its reservation's remedy, and no lost
    label or remedy is inherited from the retired guide. A lost run's guide
    is shown again the same way, after its loss is verified again;
  - before the choices are shown again, the run's record is read: a run
    already `copied` or `abandoned` is offered nothing. That outcome is
    shown and the guide and its status bar item end.
- A run is labelled lost (it may only be abandoned) only when that is
  verified: the reservation file does not exist, or it names another run.
  While it names the run, the window that holds it is named instead (another
  window, or this one that is still capturing it). When the reservation
  cannot be read, because the transition lock stays held past the wait, the
  file is unreadable, or any other error, the guide is not shown as lost: a
  warning says *The pending traces of run … could not be read* with the
  error, and **Retry** reads it again. This applies after Stop, at
  activation, from the status bar item and from *Show pending traces*.
- Each guide has its own status bar item, so a guide that ends removes only
  its own item, never the item of a newer guide.
- Activation on Windows resumes this window's pending run and shows its guide.

### Collection

- **Traces saved** or **Retry collection** calls `collectTraces` exactly once,
  with the inbox and run folder from the reservation. The operator never
  browses for files. A second selection while a collection runs starts
  nothing.
- `collected` or `already-collected`:
  - the run-local record becomes `copied`, with the counts of DETT exports and
    XML files;
  - the reservation is released;
  - exactly one normal trace check of the run copy is queued, never of the
    inbox. `copied` is not a trace pass.
- Any refusal leaves the run `pending`, with the collector's specific remedy
  as the message and any `leftovers` named. A busy or late writer is one such
  refusal. Nothing is partly published (ADR-0103). The retry record is written
  only after the run's decision is read again under the lock (see *Unreadable
  is not absent* below).
- The collection helper is recorded on the reservation as soon as it is
  created, before the collector sends it any work: its PID, and its creation
  time from the same Windows query as the owner's. A window that takes the run
  over after this host ends therefore still knows it. A helper that cannot be
  recorded is stopped at once, and the run stays pending with *LBA could not
  record the trace collection helper…*. The record is cleared when the
  collector returns, because every result except an `io-error` with
  `cleanup: 'unconfirmed'` comes after the helper exited; that one keeps it.
- While a recorded helper may still run, a retry is refused, in any window:
  - a helper whose PID no process has, or whose PID names a process created at
    another time (more than 1 s apart), has gone;
  - a helper created at the recorded time is live: *has not exited yet*;
  - a helper whose creation time could not be read, then or now, while its PID
    exists, is unknown and treated as live: *could not be verified to have
    exited*.
- A run whose record is already `copied` or `abandoned` is never collected
  again (see *Terminal records* below).
- A window that does not own the run's pending reservation never collects.
  This is the `lost` outcome: it may only abandon. Losing a reservation never
  authorizes a collection into the run, so a later run's traces cannot be
  imported into it.

### Abandon

- **Abandon traces** requires a reason: one line, at most 200 characters.
- The run-local record becomes `abandoned`, with that reason. The reservation
  is released when this window or a window that has gone owns it. While a
  live or unverified window holds the run's reservation, abandon is refused
  and writes nothing.
- The first terminal outcome wins. Under the lock, abandon is refused when the
  run's record, or its stored outcome (below), is already `copied` or
  `abandoned`; the refusal names that outcome, and an earlier abandon reason
  is kept.
- Abandon is also refused when the run's record or stored outcome exists but
  cannot be read (see *Unreadable is not absent* below): it writes nothing,
  releases nothing and keeps the reservation, and the refusal names the file
  and its error code (or *invalid contents*) and asks to try again once that
  file can be read.
- When the run folder cannot take the record (it was moved, another disk is
  mounted at its drive letter, or its drive is unplugged), the abandonment is
  stored instead, under the lock and written complete (temporary name, then
  rename), as `lba-trace-outcome@1` in
  `<globalStorage>/trace-inbox/outcomes/run-<id>.json`: the run ID, run folder,
  reason, attempts and time. The reservation is released only after the
  record or the stored outcome is written; when both fail, nothing is released
  and the error reaches the operator. The run then reads as `abandoned` with
  its reason, never as trace-optional. Every `resume` (activation, Start and
  *Show pending traces*) first writes up to 64 stored outcomes into their run
  folders that are back, when the folder's record is missing or `pending` for
  that run, and only then deletes the stored copy. A folder that already holds
  that run's `copied` or `abandoned` record keeps it, and the stored copy is
  deleted; another run's record, or one that cannot be read, is never
  overwritten. Nothing here is fatal: an outcome not written yet stays and is
  tried again. A run folder that comes back on another machine is not
  covered: the stored outcome stays in this machine's LBA state, and there the
  folder keeps the record it had (`pending`, or none).
- Abandon is refused while a collection runs, after `copied`, and while the
  run's recorded helper is live or unknown, with the retry's wording: the
  inbox is not released under a helper that may still read it.

### Terminal records

- Collection and abandon write the run-local `copied` or `abandoned` record
  first and release the reservation second. If the host ends between them, or
  the reservation cannot be deleted, a `pending` reservation remains for a run
  that is already terminal.
- Under the lock, `resume` and a collection first read the run's record. When
  it names the same run and is `copied` or `abandoned`, or the run's
  abandonment is stored, the reservation is
  released and the record is kept as it is: the run is not offered or
  collected again, so a retry never turns `copied` into `pending` or
  `abandoned` into `copied`, and the abandon reason is kept. A `copied` run
  then gets its one check of the run copy, which the interrupted collection
  had not queued yet (it follows the release). Retry collection reports
  *already copied* or *already abandoned* and closes the guide.
- The release waits for the run's recorded collection helper, at every
  settle (`resume`, the start of a collection, and a collection that ends
  without a receipt). While that helper is live or unknown, the reservation
  is kept with its helper identity, no record is written (the terminal record
  stays as it is), and the run stays pending: a retry gets the helper
  refusal, and `resume` keeps (or takes over) the pending run. A collection
  whose cleanup is unconfirmed keeps its helper in the same way. The helper
  query runs before the lock, and its verdict is reused under it. Once the
  helper has gone, the next retry or `resume` settles the run as above. A
  receipt comes only after the helper has exited (ADR-0103), so it settles at
  once. Otherwise a new run could Start into the inbox while the old helper
  still moves files, and traces from two runs would be mixed.
- This applies to this window's reservation and to one whose window has gone.
  A live or unverified owner's reservation is left to that window.

### Unreadable is not absent

At every mutation (abandon, collection, settle in `resume` or a collection,
and the reconcile of stored outcomes), "there is no outcome" must be proven,
never inferred from a failed read. Under the lock, one helper classifies a
run's decision:

- **none**: the run folder's record is verifiably absent (`ENOENT`) or is this
  run's `pending` record, and no abandonment is stored for the run (its file
  or the `outcomes` folder is absent: `ENOENT`, `ENOTDIR`);
- **terminal**: this run's `copied` or `abandoned` record, or its stored
  abandonment;
- **unreadable**: a record or stored outcome that exists but cannot be read
  (any other error code), is not valid, or names another run.

An unreadable decision changes nothing: abandon is refused (above), `resume`
neither settles nor releases the run, which stays pending, and the reconcile
leaves that folder and the stored copy alone. A collection checks the decision
before it calls the collector: unreadable means no collector call, the
reservation is kept and the remedy names the file. When the collector
returns, the collection checks again under the lock before it writes
anything, whether it returned a receipt or a refusal (busy, changed, conflict,
I/O error):

- a terminal outcome that appeared meanwhile is kept, and the run is settled
  (or, after an unconfirmed cleanup, kept pending with its helper until that
  helper has gone; see *Terminal records*);
- an unreadable one keeps the run pending, its record as it is and the
  reservation, with the remedy naming the file. After a receipt, the copied
  traces are in the run folder. After a refusal, only the reservation's
  attempts, remedy and helper are updated, and the helper is kept while its
  exit is unconfirmed;
- only `none` writes `copied` or the retry record.

Gate lookups (`attachment()`) still fail closed as before; their own
follow-ups are on #228.

Every other write of the record or the reservation either reads this decision
under the same lock (`resume`, `abandon`, settle) or cannot replace an outcome:

- arm creates the reservation exclusively;
- disarm releases only this window's armed run that never reached Stop;
- Stop writes the run's first record;
- the owner's start time and the collection helper are reservation fields
  only;
- the reconcile writes a stored abandonment, itself the decision, only where
  the folder's record is none.

### Ownership, reload and windows

- The owner is the extension host process. Its identity is its PID and its
  Windows process creation time, both read from Windows. The wall clock and
  the process uptime are never used, so a clock change after the owner starts
  moves neither side. The host's random token tells it its own reservation,
  even when its creation time could not be read. Only this host's PID with its
  token is this window. The owner of another reservation is:

  | The recorded owner | Verdict |
  | --- | --- |
  | this PID, another token | gone: an earlier host (this process holds the PID now); no query |
  | a PID no process has | gone; no query |
  | a live PID, no recorded creation time | unknown: treated as live; no query |
  | a live PID created at the recorded time (within 1 s) | live |
  | a live PID created at another time, earlier or later | gone: Windows reused the PID |
  | a live PID whose creation time cannot be read, or not in 5 s | unknown: treated as live |

  Both times come from the same query, so the same process matches exactly;
  the 1 s only absorbs rounding. A mismatch in either direction is another
  process: after a backward clock change, a reused PID can carry an earlier
  time than the owner's.
- The creation time comes from one Windows PowerShell 5.1 (System32, no
  profile) reading `Win32_Process.CreationDate` through CIM, bounded at 5 s.
  The PID is an integer, so the command holds no untrusted text. A foreign
  owner is queried only when its PID is live and its creation time was
  recorded, at most once per operator action. Elsewhere the result is
  unknown.
- This host's own creation time is queried lazily, at most once per host, and
  only by Start (arming) and by a collection. Creating the store and `resume`
  never query it, so extension activation adds no query. A takeover before
  that query records `null`, and the run's first collection records the
  creation time. When it cannot be read (failure, timeout, or not Windows), it
  stays `null`: the owner window still collects or abandons its run through
  its token, and every other window treats the owner as unknown while its PID
  exists.
- When the owner has gone, `resume` takes the run over (a reload starts a new
  host, so this is the usual case):
  - a pending run stays pending, and keeps its recorded helper;
  - an armed run whose host died had no Stop, so it becomes pending. Its run
    folder existed when it was armed, so a folder that is not there now
    (moved, another disk at its drive letter, an unplugged or unreadable
    drive) never releases it: no release decision depends on the run folder.
    The reservation becomes pending and keeps the run's gates closed. No
    record is written into a folder that is not there; a later `resume`
    writes it once the folder is back. Such a run is collected or abandoned
    (see *Abandon* for an abandonment its folder cannot take);
  - a run whose record is already terminal is settled instead, once its
    recorded helper has gone (until then it is taken over as pending).
- A live or unknown owner's reservation is left alone: no takeover, no
  release, and no abandon. An unknown owner's refusal says that the window
  could not be verified, not that it is active. A second run cannot claim an
  unresolved inbox from this window or another.
- *Show pending traces* for a run held by such a window gives that reason.

### Gates

`traceAttachmentPolicy` decides what a run's record allows:

| Record | Trace check | Open in DIAdem | Manual-test report |
| --- | --- | --- | --- |
| none (ADR-0100) | yes | yes | not required |
| `pending` | no | no | blocked |
| `copied` | yes | yes | attached |
| `abandoned` | yes | only after the operator confirms incomplete evidence | incomplete, never a successful report |

- A record that cannot be read counts as `pending`, and so does a missing
  record of a run that the inbox reservation names.
- *Check Traces for Capture* and *Open Capture in DIAdem Reviewer Station*
  apply this policy. Open in DIAdem still rechecks the exact launch set
  (ADR-0100).
- LBA has no manual-report sealer yet, so the `report` field is the contract
  for the runner (#207/#208).

### Checker handoff after a crash

- The durable handoff is the `copied` record. Its one check is queued within
  the extension host, after the reservation is released.
- If the host ends before the release, the run is settled later, and that
  check is queued then (see *Terminal records*). If it ends after the release
  but before the check runs, the check is not queued again. The operator's
  *Check Traces for Capture*, or the recheck at Open in DIAdem, runs it
  instead.
- So each collection has at most one automatic check. It is not exactly-once
  across a crash.

## Consequences and risks

- The reservation is scoped to one VS Code installation and profile, through
  its global storage. Two different VS Code profiles or editions on one
  Windows account do not serialize their arming. The capture account runs one.
- Ownership is a PID and that process's Windows creation time, so a crashed
  owner's PID reused by an unrelated process no longer keeps the run, and a
  wall-clock change in either direction never ends a live owner (#227
  reviews). An owner whose creation time cannot be read, recorded or now,
  fails closed: Start stays refused, saying the owner could not be verified,
  until the query succeeds or that PID's process ends. A run taken over
  stays in that state until its first collection records the new owner's
  creation time. The collection helper has the same identity, so a reused
  helper PID does not block the run; a helper whose creation time could not be
  read blocks retry and abandon until its PID's process ends, even when that
  PID was reused. The transition lock names its holder by PID and host token,
  without a creation time, so a dead holder's PID reused by another process
  makes transitions wait and then ask to try again until that process ends;
  this fails closed. A lock or claim that names no holder (only an
  interrupted pre-release test build leaves one), or a chain of more than 64
  recovery claims, also fails closed: it stays until the operator deletes it,
  as the refusal says. A run folder that is not there at a reload (moved,
  another disk at its drive letter, an unplugged or unreadable drive) keeps an
  armed run's reservation (pending), so the next Start stays refused until
  the run's traces are collected or abandoned; an abandonment its folder
  cannot take is kept in this machine's LBA state until the folder is back
  here, and a folder that comes back on another machine is not covered. A
  host that ends while
  it publishes a lock or claim leaves a stray `.tmp` name in the storage
  folder; nothing reads or removes it. Activation can still query a foreign owner synchronously
  (#228). A
  collection queries the new helper's creation time synchronously, once,
  bounded at 5 s.
- The operator still has to know when the writers have finished. A paused
  writer can look idle, and `busy` only catches a writer that holds a file.
  The guide's stop order and the retry cover this.
- Enabling the runner for release still needs the native two-run VMware
  acceptance (#225). LBA 3.1.0 bundles the compatible released DRS v0.3.0
  (#216, PR #231). This ADR adds no runtime pin gate.

## Verification

T-141 adds `test/trace-lifecycle.mjs` (in `npm test`). It drives
`TraceAttachments` host-free, with a scripted collector and synthetic run and
inbox folders, and covers:

- arming refused while each earlier trace kind remains, with the inbox
  untouched and `desktop.ini` ignored;
- Start's folder check, with an injected `lstat` probe: a junction on the
  inbox, its parent or a run-folder ancestor, a file on the path and a folder
  that cannot be checked are refused, a plain pair passes after every folder
  is checked and no path is resolved, so an 8.3 short name or a second drive
  letter passes; on Windows, a real `mklink /J` junction is refused and a real
  8.3 name passes;
- Start's helper check, through the real protocol client and a scripted
  helper: exFAT and FAT are refused and NTFS and ReFS pass (only `open`, then
  `abort`), a SUBST or other non-local drive is refused with the helper's
  reason, and a helper that cannot start, times out, answers wrongly or
  outlives its kill refuses Start; the helper is not asked when the `lstat`
  walk refuses. On Windows the real helper accepts a plain pair, leaving both
  folders unchanged, and refuses a junction. Through the extension, a
  junctioned capture root, exFAT, FAT, a helper that cannot start and a
  timeout each refuse Start before anything is armed or the NI writers are
  asked for, with the run folder removed, and a Start without the inbox runs
  no check;
- a second run unable to claim an unresolved inbox, from this window or
  another;
- `pending` surviving a reload, and an armed run whose window has gone
  becoming pending; on a fresh capture root (no `captures` folder yet) the
  run folder exists, empty, once the run is armed, and a host gone at the
  Start prompt leaves a pending run whose record is in that folder; a run
  folder moved away (its root readable, no record) never releasing the run;
  a capture root that is missing, or a run folder or root that cannot be read
  or written (`EIO`, `EACCES`), keeping the reservation pending with its gates
  closed and no record written, and the record written by `resume` once the
  root is back;
- abandon with the run folder away storing the outcome and releasing the
  inbox (the run reads as `abandoned` with its reason in every window), a
  stored outcome written into the folder with its reason by `resume` once the
  folder is back and only then removed, a collection settling a run whose
  abandonment is stored (no collector call), and an outcome that cannot be
  stored releasing nothing and reaching the caller; the first terminal
  outcome winning (a second abandon keeps the first reason, in the folder or
  stored; abandon after `copied` is refused);
- an unreadable outcome never taken for no outcome: abandon while the run's
  `copied` or first `abandoned` record is invalid JSON, a directory, or fails
  to read with `EBUSY` or with an error without a code is refused, naming the
  file and the problem, with nothing written or released and the record
  intact once restored; a record that names another run (`pending` or
  `copied`) refuses abandon and collection (no collector call) and `resume`
  keeps the run pending; a stored abandonment that cannot be read, while this
  window still owns the pending reservation, means no collector call, closed
  gates and a kept reservation, and once it can be read `resume` settles the
  run, still with no collection; an `abandoned`, `copied` or invalid record
  that appears while the collector runs is never overwritten by `copied`
  (settled, with a copied run's one check, or kept pending); a collection that
  ends without a receipt (`busy`, `conflict`, `io-error`) while the run's
  record became `abandoned` or `copied` settles it with the record intact,
  while it became invalid or names another run keeps the record, the
  reservation and closed gates (keeping an unconfirmed helper, clearing an
  exited one), and with no change writes the retry record;
- stored outcomes read strictly (invalid JSON, a non-object, and each invalid
  field are unreadable; a run ID that is not a plain name is stored under its
  digest and written back from there), and the reconcile skipping a file not
  named for its run, another run's record and a folder still away, keeping a
  `copied` record while deleting the stored copy, writing at most 64 per call,
  and never failing `resume` when it cannot take the lock;
- the empty run folder of a Start that did not begin removed only while it is
  empty, with only a real failure logged;
- a collection's leftovers reported with `copied`, a non-`Error` collector
  failure kept pending, a reservation lost during a collection (the helper
  stopped, nothing written) or lost just before the collection takes the lock
  (`lost`, no collector call), and a missing record written again by `resume`
  with the run's remedy;
- **Traces saved** calling the collector exactly once;
- `busy` staying pending with a retry, and a `gap` remedy kept with its
  leftovers;
- a retry reaching `copied`, with exactly one check queued on the run copy;
- a second selection during a collection starting nothing;
- abandon requiring a valid reason and releasing the inbox;
- a lost reservation never collecting;
- owner identity: a crashed owner's PID reused by a process created a minute
  earlier or later is taken over (resume, collect, abandon, then the next run
  arms), with no self-query by resume and one by the first collect; a live
  owner keeps the run through a 10-minute wall-clock change either way; a
  live owner and an unverifiable owner keep the run (no takeover, release or
  abandon; the latter's refusal says it could not be verified); a window
  whose own creation time cannot be read keeps, collects and abandons its run
  while other windows leave it alone; this PID with another token is a dead
  earlier host; a dead PID is taken over without a query; the recorded start
  ignores a shifted wall clock and uptime; and the production check (on
  Windows, the real CIM query) reads this process as live and a minute-earlier
  or minute-later time as a reused PID;
- a recorded creation time of `"1"`, 30 February, an offset or no
  milliseconds making the reservation unreadable, with a live or dead owner
  PID: left byte for byte, never taken over by Resume, Abandon or Start, and
  never compared; a canonical time and `null` behave as before;
- under a model of the Windows rule that a file which lost one of two links
  refuses replacement, the first write after arm, a collection and the next
  arm succeeding with no claim name left; and a reservation that cannot be
  completed after its claim refusing Start and leaving nothing behind;
- an unconfirmed helper exit blocking retry and abandon until that helper has
  gone (its PID free, or reused by a process created at another time), with
  an unreadable helper creation time protected as unverified;
- the helper recorded on the reservation before the collector gives it work
  and cleared after a confirmed exit; a helper that cannot be recorded
  stopped, with the run left pending; and helper fields read only in the @4
  form;
- a host that ends during a collection: another window takes the run over
  with its helper and neither collects nor abandons while that helper is live;
- a `copied` or `abandoned` record whose reservation was not released (the
  delete fails): its own window's resume or retry, or another window once the
  owner has gone, releases it without calling the collector, keeps the record
  and its reason, and queues the one check of a copied run; a live owner's
  reservation is left alone;
- a terminal record and a recorded helper that is live or unknown: a
  collection that ends with an unconfirmed cleanup while the record became
  `copied` or `abandoned`, a retry, and a `resume` (its own window, and a new
  window that takes the run over) keep the reservation with the helper's
  identity, write no record and queue no check; once the helper has gone, the
  next retry or `resume` settles the run, with a copied run's one check;
- the pending, copied and abandoned gates, with an unreadable record failing
  closed;
- Stop interrupted between its writes: a pending reservation whose record is
  missing keeps the traces required, and the owner's resume, or a reloaded
  window's takeover, writes the record again; a record that cannot be written
  still leaves the reservation pending and the traces required until resume
  can write it; a run whose Stop wrote neither is not disarmed, and resume
  makes it pending; a Stop that cannot take the lock keeps its run: the next
  Start's resume makes it pending and never releases it, its gates stay
  closed meanwhile, and after a reload another window's resume makes it
  pending;
- the transition lock: two windows that saw the same ended holder, where the
  second to recover never removes the lock the first took and only one runs
  a transition at a time; an ended holder's lock and this PID's earlier
  host's lock are recovered, with nothing left behind; a live holder's lock,
  and an empty or partly written lock (which names no holder), are never
  removed, and the transition is refused, the latter with the remedy;
- a lock or claim written only under a temporary name and then linked, never
  written in place; a host that ends while publishing leaves no partial lock,
  so the next window takes it at once; chains of claims left by ended
  windows, three, two and 64 deep, recovered with nothing left behind; a
  65-deep chain refused at once with its own remedy, every level left in
  place; and a running or unverifiable claimant two deep waited for, with
  every level left in place and nothing written;
- a lock link refused with `EPERM` on every attempt while no lock exists
  reported as a storage error naming the state folder and the code, with
  nothing changed or left behind, while a lock held by a live window still
  gets the *another window* refusal;
- the guide's exact stop order;
- the Windows-only inbox path and the run folder layout rule.

`test/extension-activation.mjs` runs the wired flow on Windows hosts with a
synthetic profile and a fake collector:

- Start arms the inbox and asks for the NI writers;
- on a fresh capture root, the run folder exists (empty) when Start arms the
  inbox, and a Start cancelled at its prompt disarms and removes that empty
  folder, leaving `captures` empty;
- Stop kills the resource sampler and asks the recorder to quit while the
  reservation is still `armed`, and the run is `pending` when the capture's
  status bar item goes (seams on the fake sampler, recorder and status bar
  item);
- Stop shows the stop-order guide, not the save guide, and creates no
  `NITraces` itself;
- **Traces saved** collects once and checks the run copy;
- a busy writer keeps the run pending, and its trace check is refused;
- **Abandon traces** records the reason and frees the inbox;
- reopening the guide while its collection runs, or while it asks for the
  abandon reason, keeps that guide and offers nothing again; reopening it
  while it waits on its choices shows them again, with one status bar item,
  and the old prompt's late answer does nothing (also for a lost run); a
  dismissed lost run's status bar item offers **Abandon traces** again; a
  guide that ends leaves a newer guide's status bar item shown;
- a pending read that fails (another window holds the transition lock past
  the wait) shown with **Retry**, never as a lost run, from *Show pending
  traces* and from the status bar item; a later click, or **Retry**, whose
  read succeeds showing the full choices; and a run whose record is already
  `copied` when its choices would be shown again offered nothing, with that
  outcome shown and its guide ended.

The harness runs under a synthetic `USERPROFILE`, so a host's own inbox
cannot change other tests. Native acceptance on the VMware guest remains
pending (#225).
