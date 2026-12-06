# ADR-0098: Optional DETT tracing of an instrumented LabVIEW workload

- Status: Proposed
- Date: 2026-12-06
- Owner: WIN
- Traces to: LBA-REQ-122, LBA-REQ-123, LBA-REQ-124, LBA-REQ-125, LBA-SYS-REQ-012

## Context

- NI's [DETT Programming Reference](https://www.ni.com/docs/en-US/bundle/lvdett-api-ref/page/dett_intro.html)
  documents the toolkit's UI and the LabVIEW `Generate User-Defined Trace Event`
  function. Its [trace workflow](https://www.ni.com/docs/en-US/bundle/lvdett-api-ref/page/functions/using-the-desktop-execution-trace-toolkit.html)
  describes connecting to an application instance, configuring a session, starting/stopping, and saving `.det`
  or exporting `.txt` files. NI does not document a DETT command-line, COM, .NET or other automation API. LBA
  must not depend on undocumented installed DLLs.
- NI documents the exact event names as Errors, Event Structures, Memory
  Allocations, Queues and Notifiers, Reference Leaks, User Events,
  User-Defined Trace Events, VI Execution and VIs. The VIs page is a filter;
  "Show all VIs" is its inclusive setting. "Deselect All Events" leaves VIs
  enabled.
- Capture Settings defaults do not match the requested profile: Event
  Structures and User Events are on, while Memory Allocations is off. DETT
  keeps 100,000 events by default and discards the oldest when full.
- The Home tab requires selection of an application instance; automatic
  selection is not documented. Start and Stop are `Ctrl+R` and `Ctrl+T`;
  File » Save and File » Export are `Ctrl+S` and `Ctrl+E`. Save opens a dialog.
  The Export delimiter defaults to Tab but is configurable.
- DRS ADR-0014 requires each run's DETT `.det` and `.txt` pair under
  `<run folder>\NITraces\`, with absolute time and Tab separation. The trace
  starts before the run interval and ends after it; overflow must not be
  silent. DRS-REQ-009 validates the pair.
- DETT cannot connect to a LabVIEW VI Server before that server exists. The
  trace therefore covers an opted-in workload after LabVIEW is ready; it
  cannot claim to include cold LabVIEW process startup. A cold-start trace
  would require a separately verified NI-supported mechanism.
- The VI Server port is per-installation configuration, and 3363 is only the
  default when no port is configured. On the inspected laptop the first check
  found `server.tcp.port=3364` in 64-bit LabVIEW 2026's `LabVIEW.ini`, with no
  port line in the 32-bit one. A later check (09:44 Amsterdam, 6 December)
  found the reverse: the 32-bit `LabVIEW.ini` set 3364 and the running 32-bit
  LabVIEW listened there, while the 64-bit one had no port line. The port is
  not a DETT constant, and a listening port alone does not establish process
  ownership.
- LBA's packaged runner uses VS Code's Node runtime (LBA-REQ-094). Adding
  Python and pywinauto would add a runtime and third-party dependency.

## Decision

1. **Opt-in and scope.** Add a Windows-only, opt-in DETT workload capture
   (`labviewBenchmarkActor.dettTrace`). Keep existing capture modes unchanged.
   The sequence is: read the target version's VI Server port from its
   `LabVIEW.ini` and prove the port is unused; launch the target LabVIEW workload
   host and prove the port is owned by the launched PID; start DETT, connect to the exact
   application instance, configure and read back the approved profile, start
   DETT, begin the workload/capture interval, run the workload, end the
   interval, stop and save/export the trace, then close only processes started
   for this run. The trace does not cover LabVIEW startup.
2. **UI automation.** Use Windows PowerShell 5.1 and Microsoft UI Automation
   (`System.Windows.Automation`) behind a driver interface with a host-free
   stub. Use control patterns and state read-back, not keyboard or mouse
   synthesis. Unknown controls, dialogs and failed read-backs refuse the run.
   DETT 26.3 is the initial supported version; its actual AutomationIds and
   patterns remain to be inspected read-only on the laptop.
3. **Capture profile (D16: approved for implementation).** Select Errors
   (Show all), Memory Allocations (1,000-byte threshold), Queues and Notifiers,
   Reference Leaks, User-Defined Trace Events and VI Execution. Deselect Event
   Structures and User Events; set VIs to Show all. Set Maximum Events to
   1,000,000 and When Exceed Limit to Stop Tracing; turn logging off. Set
   Options » General to Absolute time and Tab delimiter. No trace starts unless
   all values read back. The operator approved these values for implementation
   in ecosystem discussion #25 D16 on 2026-12-06; a live trace needs its own
   authorization.
4. **Artifacts and data boundary.** Write only `dett.det` and `dett.txt` in the
   run's `NITraces` directory, using fixed non-identifying names. Refuse rather
   than overwrite either file. Preserve the `.det` as the authoritative
   overflow source; the existing reader must continue reading it as records,
   never deserialize it. Record trace interval and overflow/partial status in
   run metadata. Keep trace data on the capture host; agent/MCP results contain
   only status and counts, never paths, VI names or trace contents. Do not
   publish captures or screenshots.
5. **Failure and process ownership.** Run workload argv without a shell and
   with a finite timeout. On workload error, timeout or runner failure, still
   attempt DETT Stop, Save and Export and then clean up only child processes
   started for this run. Report workload outcome separately from trace status.
   Never terminate an existing LabVIEW or DETT process, close a LabVIEW file,
   or answer a LabVIEW save prompt.
6. **NI I/O Trace.** ADR-0099 records an NI I/O Trace capture of the same
   workload interval beside this DETT trace, as DRS ADR-0014 expects, when
   `labviewBenchmarkActor.ioTrace` is also enabled.

## Consequences

- DETT tracing is repeatable and callable by an agent without introducing
  Python or relying on undocumented APIs.
- DETT evidence describes the workload interval only; the LabVIEW cold-start
  benchmark remains distinct and is not described as DETT-covered.
- A new Windows UIA inventory is an implementation prerequisite. No live trace
  acceptance is claimed by this design ADR.
- No NI runtime, binary, help file, manual or licensed example is packaged.
- DRS continues to own the `.det`/`.txt` conversion contract; no capture
  content is sent over MCP or to GitHub.

## Alternatives

- **Use pywinauto.** Rejected for the initial VSIX because it introduces Python
  and a third-party runtime dependency.
- **Use undocumented DETT API assemblies.** Rejected because NI does not
  document them as supported automation interfaces.
- **Call the trace a LabVIEW-launch trace.** Rejected because DETT cannot
  connect until the target VI Server is available, so that label would
  overstate the measured interval.
- **Overwrite existing trace artifacts.** Rejected because it destroys
  evidence and conflicts with DRS ADR-0014's one-pair-per-run convention.
