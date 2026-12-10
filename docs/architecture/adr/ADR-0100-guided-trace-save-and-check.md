# ADR-0100: Guide the manual trace save and check the traces before DIAdem

- Status: Proposed
- Date: 2026-12-07
- Owner: WIN
- Traces to: LBA-REQ-129, LBA-REQ-119

## Context

- DETT and NI I/O Trace are still saved by hand. Automated tracing (ADR-0098,
  ADR-0099) stays Planned, so the manual route is the one that ships (#196).
- Both 3.0.0 release checks went wrong at that step. The traces were saved in
  the wrong places and nothing said where they belonged (#191, #193). The DETT
  `.txt` export was missing, and the developer learned it only when the
  station's entry refused the run (#194).
- The DIAdem Reviewer Station adds a read-only trace check, `drs-trace-check@1`
  (DRS-REQ-024, labview-benchmark-actor-plugins/diadem-reviewer-station#73,
  implemented in its PR #75 and not released yet). `tools/check-traces.ps1
  -RunFolder <dir> [-ExpectUtcOffset +hh:mm]` prints one line,
  `{"code":0,"check":{...}}`, with a verdict (`pass`, `warn` or `fail`), the
  trace files found by kind, aggregates and findings `{id, level, reason,
  message, fix}`. A run without traces is a `warn` whose only finding is
  `no-traces`. DRS v0.1.0, the first pin, has no `check-traces.ps1`; DRS
  v0.2.0 and v0.3.0 have it.
- ADR-0097 lets LBA read back only the exit code and one line of cause from
  the station's entry. The check's line is a structured result instead, made of
  aggregates and findings, never trace content.
- NI I/O Trace keeps a bounded call history in its capture window (1000 calls
  by default) and drops the oldest calls; the depth changes only while capture
  is stopped (NI I/O Trace help, "Capture Options"). A real run's export held
  exactly 1000 calls and started late, and the station now warns about that
  (`iotrace-history-depth`).
- The operator set the gate policy on 2026-12-07: block DIAdem on `fail`, ask
  for confirmation on `warn`, and open as today on `pass` or when the run has
  no traces.

## Decision

1. **NITraces at Stop.** When a capture stops on Windows, LBA creates the
   run's empty `NITraces` folder, as part of the capture. Open Capture in
   DIAdem still writes nothing in the run folder (LBA-REQ-119).
2. **Save your traces guide.** A notification offers Copy NITraces path,
   Reveal in File Explorer, Show steps and Check traces, and shows again after
   each action until it is dismissed, another capture starts or the extension
   deactivates. Show steps lists a before-capture step (in NI I/O Trace, with
   capture stopped, raise Call history depth in Tools » Options above the
   calls the capture will make, or log to a file; it cites "Capture Options"
   in the NI I/O Trace help) and the save steps: the DETT `.det` and its
   Ctrl+E `.txt` export, the `.nitrace` and its comma-delimited export, all in
   `NITraces`. It links NI's DETT page on saving and exporting trace data.
3. **Automatic check.** While the guide is open, LBA lists the trace files in
   `NITraces` each second. Once a set has kept its names, sizes and write
   times for 2 s (30 s while a `.det` lacks its `.txt` or a `.nitrace` its
   export), LBA checks it once. Any change starts the wait again and makes the
   set due again, so a file saved again in place, or a set removed and saved
   back, is checked again. Checks never overlap: every check of a run (the
   automatic one, Check traces, the status bar item, Check Traces for Capture
   and the gate before DIAdem) goes through one queue, keyed by the run
   folder's real path (through a junction or symbolic link, lower-cased on
   Windows; the absolute path if it cannot be resolved), so the guide's
   configured spelling and the picker's real path are one run. A request while a check
   of the run is running waits for it, then gets one fresh check, shared by
   every request that waited, so it judges the files as they are after the
   request. The Output channel and the status bar take only the result of the
   most recently started check, so an older result never replaces a newer one.
4. **The check.** LBA runs the verified pinned install's
   `tools/check-traces.ps1` with `powershell.exe -File`, the run folder and,
   the capture-recorded UTC offset pair when present as one argument
   (`-ExpectUtcOffset:-05:00`). ADR-0102 supersedes the original review-host
   timezone inference: older missing metadata stays missing, and partial,
   malformed or changed pairs produce a check error. It accepts only one stdout line
   in the `drs-trace-check@1` shape with a verdict that matches its findings,
   and an empty stderr. A pinned station without the script cannot check:
   LBA says so and changes nothing else.
5. **Gate before DIAdem.** Open Capture in DIAdem Reviewer Station checks the
   chosen run first. `fail` keeps DIAdem closed and shows the failing findings
   with their fixes. Any other `warn` asks in a modal, with each finding and
   fix, and opens only on Open anyway. `pass`, and the lone `no-traces` warn,
   open without asking. A check that cannot run asks the same way, with its
   cause. A station that cannot check opens as before. The verdict that opens
   DIAdem is bound to the files present at launch: each check records the
   identity of the set it read (every file under `NITraces`, subfolders
   included, by sorted relative name with its size and write time). Before
   DIAdem starts, after Open anyway or a verdict that opens, LBA reads the
   identity again. If it changed, or a newer check of the run started, the run
   is checked again through the same queue and the rule applies to the new
   verdict: `fail` blocks, `pass` and the lone `no-traces` warn open, and any
   other `warn` asks again with its findings. An accepted warning never opens
   DIAdem on files it did not judge. The same guard runs again after the
   station's preparation (station root validation and the pinned package's
   hash verification), immediately before the station is started: `runDrs`
   calls its `beforeLaunch` hook there and awaits nothing between the hook
   resolving true and the launch, and a hook resolving false starts nothing.
   Both runs of the guard share one rule and one count: after five such
   checks in a row the gate stops and asks the developer to open the capture
   once the traces are saved.
6. **What is shown.** The verdict, the trace kinds found, the aggregates and
   each finding with its fix go to the Output channel and a status bar item,
   which checks again when clicked. No path or trace content is shown or
   logged; the causes of a check that cannot run are redacted. The run
   folder and the station paths are matched without regard to case, and what
   follows one after `\` or `/` is part of it: quoted, the whole quoted path
   becomes its token; unquoted, everything up to the end of its clause (the
   next quote, `;`, `|` or line end) does. Every other drive or UNC path
   (`\\host\share` or `//host/share`) is redacted the same way, quoted
   whole and unquoted to the end of its clause, since a path may hold spaces.
   A URL such as `https://host/page` is not a host path and stays. A quote
   closes a quoted path only when whitespace, `,`, `;`, `:`, `.`, `)`, `|` or
   the end of the text follows it, so `O'Brien` stays inside the path; a
   quoted path that never closes is redacted to the end of its line. A cause
   longer than 2,000 characters is cut there and marked ` (truncated)` before
   it is redacted, and the redaction is a single left-to-right scan, linear in
   the length of the cause.
7. **Check Traces for Capture** runs the same check on demand for the latest
   or a picked run (Windows). When `labviewBenchmarkActor.captureStorageRoot`
   is not an absolute folder path, it says so by the setting's name and never
   shows the rejected value.

## Consequences

- Until LBA pins DRS v0.2.0 (#195), every check says that the pinned station
  cannot check traces, and DIAdem opens as before. The #194 export hint stays
  for that case. `test/drs-trace-check-real.mjs` runs the real check from
  the pinned archive (DRS v0.3.0 since #216) on synthetic runs; the other
  host-free tests use a fake station check.
- Every run stopped on Windows has a `NITraces` folder, empty when no trace
  was saved.
- The station remains the only judge of trace timing, so the gate and the
  station's conversion agree.

## Alternatives

- **Check the traces in LBA.** Rejected: two checkers could disagree, and
  DRS-REQ-024 already defines the check.
- **Block DIAdem when the check cannot run.** Rejected: the station's entry
  still validates the run, and a broken check would lock the holder out of
  DIAdem; LBA asks instead.
- **Watch `NITraces` with file-system events.** Rejected: a short poll while
  the guide is open is bounded, ends with the guide, and sees sizes settle.
