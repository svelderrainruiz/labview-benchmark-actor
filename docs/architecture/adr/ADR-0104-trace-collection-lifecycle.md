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

### Arm at Start

- The reservation is `lba-trace-inbox-reservation@2` in
  `<globalStorage>/trace-inbox/reservation.json`. Every window of this VS Code
  installation and profile shares it. It holds:
  - the run ID, the run folder and the inbox;
  - the owning extension host's identity: its PID (`ownerPid`) and when it
    started (`ownerStartedUtc`, the host's start fixed once per process);
  - `armed` or `pending`;
  - the attempt count, and the last remedy;
  - with an unconfirmed helper exit, that helper's PID.
- A reservation that cannot be parsed (including an `@1` reservation, which
  has no start time) is never taken over or released: Start in inbox mode
  stays refused with *The trace inbox reservation could not be read*, and
  only removing the file clears it.
- The reservation file is created exclusively: a hard link to a complete
  temporary file, so an existing file means the inbox is held. Transitions run
  under `reservation.lock`, which is created exclusively and removed when its
  holder has died. Each one re-reads the reservation and writes it with a
  temporary file and a rename.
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

- `finalizeCapture` records `pending` first, for both a stopped and a failed
  capture. The record is written before the beacon, the correlator or any
  message advertises the stopped run. There are two copies:
  - the reservation;
  - the run-local `trace-attachment.json` (`lba-trace-attachment@1`), outside
    `NITraces`. It holds `runId`, `state`, `attempts`, `files`, `remedy`,
    `reason` and `updatedUtc`, and no paths.
- A failure to record is reported and never holds up Stop.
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
  refusal. Nothing is partly published (ADR-0103).
- After an `io-error` with `cleanup: 'unconfirmed'`, the helper's PID is kept.
  Retry is refused while that process lives.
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
- Abandon is refused while a collection runs, and after `copied`.

### Ownership, reload and windows

- The owner is the extension host process, identified by its PID and start
  time. Only this host's PID with its start (within 2 s) is this window. The
  owner of another reservation is:

  | The recorded owner | Verdict |
  | --- | --- |
  | this PID, another start | gone: an earlier host (this process holds the PID now); no query |
  | a PID no process has | gone; no query |
  | a live PID created more than 2 s after the recorded start | gone: Windows reused the PID |
  | a live PID created no later than 2 s after the recorded start | live |
  | a live PID whose creation time cannot be read, or not in 5 s | unknown: treated as live |

  A process that took over a reused PID was created after the owner started,
  because two live processes never share a PID. One created earlier is the
  owner itself: its host starts after Windows creates it, and a clock
  correction (for example a VM's time sync) can move its recorded start later.
- The creation time comes from one Windows PowerShell 5.1 (System32, no
  profile) reading `Win32_Process.CreationDate` through CIM, bounded at 5 s.
  The PID is an integer, so the command holds no untrusted text. It runs only
  when a reservation names a live foreign PID, at most once per operator
  action. Elsewhere the result is unknown.
- When the owner has gone, `resume` takes the run over (a reload starts a new
  host, so this is the usual case):
  - a pending run stays pending;
  - an armed run whose host died had no Stop, so it becomes pending when its
    run folder exists, and is released when the folder was never created.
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

- A record that cannot be read counts as `pending`.
- *Check Traces for Capture* and *Open Capture in DIAdem Reviewer Station*
  apply this policy. Open in DIAdem still rechecks the exact launch set
  (ADR-0100).
- LBA has no manual-report sealer yet, so the `report` field is the contract
  for the runner (#207/#208).

### Checker handoff after a crash

- The durable handoff is the `copied` record. Its one check is queued within
  the extension host.
- If the host ends before that check runs, the check is not queued again. The
  operator's *Check Traces for Capture*, or the recheck at Open in DIAdem,
  runs it instead.
- So each collection has at most one automatic check. It is not exactly-once
  across a crash.

## Consequences and risks

- The reservation is scoped to one VS Code installation and profile, through
  its global storage. Two different VS Code profiles or editions on one
  Windows account do not serialize their arming. The capture account runs one.
- Ownership is a PID and the host's start time, so a crashed owner's PID
  reused by an unrelated process no longer keeps the run (#227 review). An
  owner whose creation time cannot be read fails closed: Start stays refused,
  saying the owner could not be verified, until the query succeeds or that
  process ends. If the system clock moves back between the owner's start and
  the PID's reuse, the reused PID can still look live (fail closed). The
  transition lock and the collection helper are still identified by PID
  alone (#228).
- The operator still has to know when the writers have finished. A paused
  writer can look idle, and `busy` only catches a writer that holds a file.
  The guide's stop order and the retry cover this.
- Enabling the runner for release still needs a compatible released DRS pin
  and the native two-run VMware acceptance (#225, #216). This ADR adds no
  runtime pin gate.

## Verification

T-141 adds `test/trace-lifecycle.mjs` (in `npm test`). It drives
`TraceAttachments` host-free, with a scripted collector and synthetic run and
inbox folders, and covers:

- arming refused while each earlier trace kind remains, with the inbox
  untouched and `desktop.ini` ignored;
- a second run unable to claim an unresolved inbox, from this window or
  another;
- `pending` surviving a reload, and an armed run whose window has gone
  becoming pending, or being released when its folder was never created;
- **Traces saved** calling the collector exactly once;
- `busy` staying pending with a retry, and a `gap` remedy kept with its
  leftovers;
- a retry reaching `copied`, with exactly one check queued on the run copy;
- a second selection during a collection starting nothing;
- abandon requiring a valid reason and releasing the inbox;
- a lost reservation never collecting;
- owner identity: a crashed owner's PID reused by a process created 60 s
  later is taken over (resume, collect, abandon, then the next run arms); a
  live owner and an unverifiable owner keep the run (no takeover, release or
  abandon; the latter's refusal says it could not be verified); this PID with
  another start is a dead earlier host; a dead PID is taken over without a
  query; and the production check (on Windows, the real CIM query) reads this
  process as live and a minute-earlier start as a reused PID;
- an unconfirmed helper exit blocking retry until that helper has gone;
- the pending, copied and abandoned gates, with an unreadable record failing
  closed;
- the guide's exact stop order;
- the Windows-only inbox path and the run folder layout rule.

`test/extension-activation.mjs` runs the wired flow on Windows hosts with a
synthetic profile and a fake collector:

- Start arms the inbox and asks for the NI writers;
- Stop shows the stop-order guide, not the save guide, and creates no
  `NITraces` itself;
- **Traces saved** collects once and checks the run copy;
- a busy writer keeps the run pending, and its trace check is refused;
- **Abandon traces** records the reason and frees the inbox.

The harness runs under a synthetic `USERPROFILE`, so a host's own inbox
cannot change other tests. Native acceptance on the VMware guest remains
pending (#225).
