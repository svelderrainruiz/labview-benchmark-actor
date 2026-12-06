# ADR-0099: Record an NI I/O Trace capture beside the DETT trace

- Status: Proposed
- Date: 2026-12-06
- Owner: WIN
- Traces to: LBA-REQ-125, LBA-REQ-126, LBA-REQ-127, LBA-SYS-REQ-013

## Context

- The operator directs that NI I/O Trace traces become part of the capture
  alongside DETT (2026-12-06). ADR-0098 left I/O Trace as a manual operator
  step, so a DETT-assisted run would reach DRS without its driver calls.
- DRS ADR-0014 expects, in the same `NITraces` folder and session as the DETT
  pair, exactly one `.nitrace` and its export, started before the capture and
  stopped after it. ADR-0014 accepts a CSV-only export with fewer fields,
  DRS-REQ-008 times I/O Trace calls from an XML or a CSV export, and
  DRS-REQ-009 refuses two files of one kind.
- NI documents a LabVIEW API for I/O Trace, the
  [NI I/O Trace VIs](https://www.ni.com/docs/en-US/bundle/ni-io-trace-api-reference/page/iotraceapi/niiotracevis.html):
  - [Launch IO Trace](https://www.ni.com/docs/en-US/bundle/ni-io-trace-api-reference/page/iotraceapi/launchiotracevi.html)
    starts I/O Trace "if it is not currently running" (standard, maximized,
    minimized or hidden). Only one instance can run at a time.
  - [Start Tracing](https://www.ni.com/docs/en-US/bundle/ni-io-trace-api-reference/page/iotraceapi/starttracingvi.html),
    Capture to File instance, logs to an absolute `.nitrace`, `.txt` or `.csv`
    path. File write mode `create` returns an error when the file exists.
  - [Log Message](https://www.ni.com/docs/en-US/bundle/ni-io-trace-api-reference/page/iotraceapi/logmessagevi.html)
    writes a message that is captured only while I/O Trace is capturing.
  - Stop Tracing stops logging; Close IO Trace closes I/O Trace.
- NI documents no I/O Trace command line, COM or .NET interface. Options and
  export are documented only in the UI:
  - [Capture Options](https://www.ni.com/docs/en-US/bundle/ni-io-trace/page/capture-options.html):
    options change only while capture is stopped. The capture window keeps
    1,000 calls by default and drops the oldest; file logging writes every
    recorded call. Small buffer mode records up to 64 bytes of a buffer, Large
    buffer mode up to 64 KB. Start I/O Trace with capture on is off by
    default. Split Contents Across Multiple Files (Logging tab, off by
    default) continues a log in `test.000001.nitrace`, `test.000002.nitrace`
    and so on. Text and CSV logs contain less information than a trace file
    and are much slower to create. Start Tracing has no input for any of these
    options.
    Launch IO Trace has no capture-off input: opening an unprepared instance
    to inspect these preferences may already start capturing and writing to
    its previously configured log destination.
  - [Actions on API Errors](https://www.ni.com/docs/en-US/bundle/ni-io-trace/page/actions-on-api-errors.html):
    on an API error, I/O Trace can continue, stop capturing, or pause and show
    a dialog.
  - [Exporting](https://www.ni.com/docs/en-US/bundle/ni-io-trace/page/exporting-captured-data-as-a-txt-or-csv-file.html):
    File » Export writes Text Files (`*.txt`) or Comma Delimited (`*.csv`),
    also from a reopened `.nitrace`. Exports cannot be imported again.
    [Print/Export Settings](https://www.ni.com/docs/en-US/bundle/ni-io-trace/page/print-export-settings.html):
    every `.csv` export uses Summary mode, the call description without buffer
    data.
  - The I/O Trace manual does not document an XML export. The operator's
    canonical run holds one, but LBA does not rely on an undocumented format.
- I/O Trace records the NI API calls of the applications on the machine and
  can view them per process. NI warns that it "can slow down the performance of
  your application and the entire system"
  ([Overview](https://www.ni.com/docs/en-US/bundle/ni-io-trace/page/overview.html)).
- LabVIEW's CLI
  ([predefined operations](https://www.ni.com/docs/en-US/bundle/labview/page/predefined-command-line-operations.html))
  has `RunVI`. It runs a VI whose connector pane has an array of strings in, an
  I32 exit code out and a string out, in the LabVIEW named by `-LabVIEWPath`
  and reached at `-PortNumber`
  ([CLI arguments](https://www.ni.com/docs/en-US/bundle/labview/page/running-operations-using-the-command-line-interface-for-labview.html)).
  LBA already probes `LabVIEWCLI.exe`, and ADR-0098 proves which LabVIEW owns
  the VI Server port.

## Decision

1. **Opt-in, beside DETT.** Add `labviewBenchmarkActor.ioTrace` (Windows,
   default off). In 3.0.0 it is accepted only with
   `labviewBenchmarkActor.dettTrace`, and both traces cover the same workload
   interval of the same run. Other capture modes are unchanged.
2. **Official API only.** A source-only helper VI, `LBA_IOTrace.vi`, calls
   NI's I/O Trace VIs and nothing else. It is saved in LabVIEW 2026 Q3 and
   has the `RunVI` connector pane. Its commands are `launch`,
   `start <absolute .nitrace path> <marker>`, `stop <marker>` and `close`.
   The runner calls it with `LabVIEWCLI -OperationName RunVI`, the launched
   `LabVIEW.exe` as `-LabVIEWPath` and the VI Server port proven by
   LBA-REQ-124 as `-PortNumber`. Each CLI call has a finite timeout. The CLI
   log goes to the run's log folder, never to `NITraces`. LBA uses no
   undocumented I/O Trace DLL, executable switch or option file. The
   VSIX contains the helper VI, not NI's VIs.
3. **Exclusive instance and verified options.** Before `launch`, the runner
   refuses when I/O Trace is already running. It also refuses when a LabVIEW
   process other than the one it launched is running, because that
   process's NI API calls would enter the capture. Every launch, including
   the export relaunch, additionally requires a confirmation for this run
   from the operator or a separately authorized setup executor: for the
   current Windows account and installed I/O Trace, capture on launch and
   Log to File were verified off, I/O Trace was closed, and no preference
   change has occurred since. The confirmation covers only this run and
   cannot be reused for a later run. Missing, invalid or revoked confirmation
   refuses before any launch call; an unchecked default is not confirmation.
   Preparation needs its own authorization because opening an unprepared
   instance may itself capture; the runner must not launch to obtain this
   confirmation or silently prepare the preferences.
   After `launch`
   (standard window) and before `start`, it opens Tools » Options through UI
   Automation patterns and reads back, without changing them: Start I/O Trace
   with capture on = off; Action to Take on API Error = Continue capturing and
   ignore error; Buffer Limit Per Parameter = Small buffer; Log to File = off;
   Split Contents Across Multiple Files = off. A split would put more than one
   `.nitrace` in `NITraces`, which DRS-REQ-009 refuses. It then cancels the
   dialog. A mismatch refuses the run and names the option; the operator's I/O Trace
   preferences are never written. The window is then minimized through its
   window pattern. ADR-0098's desktop, dialog and no-synthetic-input rules
   apply. An unexpected active capture or startup-option mismatch invalidates
   the confirmation: stop/close only the owned instance and report failure
   with possible launch-time capture, not a claim that refusal prevented it.
   Do not open Options while capture is active, retry automatically, or
   remove files from a previous logging destination.
4. **Sequence.** `start` uses Start Tracing, Capture to File, mode `create`,
   on `NITraces\iotrace.nitrace`, then logs a begin marker. LBA then starts
   DETT, which is active before the workload interval. After the interval it
   stops DETT. It then runs `stop`, which logs the end marker and calls Stop
   Tracing, then `close`. Next it saves and exports DETT (ADR-0098). Last,
   it launches I/O Trace again, opens `iotrace.nitrace` (File » Open),
   exports `NITraces\iotrace.csv` (File » Export, Comma Delimited) and runs
   `close`. The markers hold a per-run random nonce, with no path or name.
5. **Evidence and status.** The `.nitrace` is authoritative; LBA never
   reads it. The I/O Trace status is `complete` only when every helper call
   exited 0, the export exists, and both markers appear in it. Otherwise it is
   `partial` or `failed` with a cause. `capture-status.json` records both
   host-clock trace intervals, the I/O Trace status separately from DETT's and
   the workload's, and `ioTraceActive: true`. Timings from such a run are
   therefore never taken for untraced ones. MCP returns status and counts
   only.
6. **Data boundary.** `.nitrace` may hold up to 64 bytes per buffer parameter.
   It stays under the run folder on the capture host with the CSV export;
   neither is published, uploaded or returned over MCP.

## Consequences

- With both trace options enabled, the run gives DRS both kinds in one `NITraces` folder:
  `dett.det`, `dett.txt`, `iotrace.nitrace` and `iotrace.csv`.
- The CSV is a Summary export: DRS reads fewer fields than from the XML
  (DRS ADR-0014 accepts this). No call is lost to the 1,000-call window,
  because the file log records every call.
- The I/O Trace start and stop helper calls occur outside DETT's recording
  interval. Their VI execution is not claimed as DETT evidence; the I/O Trace
  markers and recorded host-clock intervals establish the chosen ordering.
- Implementation needs a read-only UIA inventory of the installed I/O Trace
  (Options tabs, File » Open, File » Export) and one laptop check that the CSV
  export carries Log Message entries. If it does not, LBA-REQ-126 is revised
  before implementation is accepted; it is not weakened silently.
- Safe launch depends on separately authorized preparation and its run-scoped
  confirmation, not automatic detection of a closed application's preferences.
  This requirement does not authorize that preparation or broaden a live grant.
- No NI binary, VI, help file or licensed example is packaged.

## Alternatives

- **Drive Start/Stop and Save As through the I/O Trace UI only.** Rejected:
  Save As keeps only the window's call history (1,000 by default), and Start
  Tracing to file needs no UI at all.
- **Set I/O Trace's options automatically.** Rejected: they are the
  operator's global preferences, and NI documents no API for them.
- **Launch first to discover whether startup is safe.** Rejected: the saved
  capture-on-launch and logging preferences can take effect before UI read-back.
- **Export XML.** Rejected for now: NI's I/O Trace manual does not document
  it. DRS ADR-0014 accepts the CSV and DRS-REQ-008 times its calls.
- **Start Tracing directly to `.csv`.** Rejected: DRS-REQ-009 needs the
  `.nitrace`, and NI's Capture Options page says text and CSV logs contain
  less information and are much slower to create.
- **Leave I/O Trace manual (ADR-0098 item 6).** Rejected by the operator's
  2026-12-06 direction.
