# Changelog

All notable changes to the **LabVIEW Benchmark Actor** extension are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- The answer of a capture the server's user cannot read ended with `Ask for read access to that capture, or
  name a run id whose list_captures entry says readable true.` while a readable capture existed: `latest` was
  the unreadable capture and the answer gave no way to a readable one short of a second `list_captures` call
  (found by using the 3.5.3 server from the Nigel AI chat client on 24 December 2026). When the capture root
  holds a capture the server's user can read, every capture tool's answer now ends with
  `The newest capture that is readable now is <run id>.`; with no readable capture the answer is unchanged.
  A run id is named, never a path (ADR-0100).
- `poll_coordination_bus` and `post_coordination_note` answered with the coordination CLI's `[stderr]` hint when
  no receive log or no peer host was configured (`[net poll] no receive-log configured (...) -- nothing to poll`;
  `[net send] no peer configured (...) -- skipping the announce`): a server started from a client's listing reads
  neither setting the hint names, and the answer named no switch of the server (found by using the 3.5.3 server
  from the Nigel AI chat client on 24 December 2026). Each tool now answers a no-op in the server's terms:
  `poll_coordination_bus: nothing to poll, because no receive log is configured for this server. Start the server
  with --net-log <receive log file>, then poll again.` and `post_coordination_note: the note was not sent, because
  no peer host is configured for this server. Start the server with --net-hosts <hosts>, then post again.` With a
  receive log or a peer host at launch the CLI is run as before (the graceful no-op of ADR-0045 is kept: no error).
- `add_capture_marker` accepted a negative `instantMs` and placed the marker on frame 0 as an admitted marker
  (`instantMs: -5`, `frameIndex: 0`, `admitted: true`; found by using the 3.5.3 server from the Nigel AI chat
  client on 24 December 2026). An instant is milliseconds since frame 0, so a negative one is not an instant of
  the capture: the tool now answers `Tool error: "instantMs" must be 0 or greater (ms since frame 0): -5 lies
  before frame 0; give an instant from 0 up, or a frame index.` and adds no marker.
- A tool call with a bad argument answered with a JSON-RPC `-32602` error, which reaches the client but not the
  agent: the Nigel AI chat client shows it as `Error: Function failed.` with no reason (found by calling
  `poll_coordination_bus` with `tail` -1 on the 3.5.3 server on 24 December 2026). An argument error of any
  published tool (core, capture or grid) now rides in the tool result as `isError: true` with the reason as
  text (`Tool error: "tail" must be an integer between 1 and 100.`), so the agent reads what to correct. An
  unknown method or tool still answers a protocol error (`-32601` / `-32602`).
- `remove_capture_marker` with an id no marker holds answered `Tool error: no marker has id "nope".` on a capture
  that holds a marker, and no tool lists a capture's markers, so an agent had no way to a valid id or index
  (found by using the 3.5.3 server from the Nigel AI chat client on 24 December 2026). The refusal now lists
  what the capture holds: `Tool error: no marker has id "nope"; the capture has 1 marker(s): index 0 id
  "cue-1500-1". Give one of these ids, or a markerIndex.` With no marker it says `the capture has 0 marker(s).
  Add a marker first.` A refused removal still writes nothing.
- A run id no capture holds answered `Tool error: capture <run id> not found under the capture root.` and named no
  way to a valid id (found with `export_capture_clip` through the Nigel AI chat client on 24 December 2026, where
  `get_benchmark_series` answers the same case as `capture <run id> unavailable: capture <run id> not found under
  the capture root.`). The refusal now ends with `; call list_captures to see the run ids it holds` in every tool.
  The two tools keep their own leading shape.
- `add_capture_marker` with an `instantMs` past the capture's last frame stored a marker on that last frame, not
  admitted, with a `deltaMs` in the hundreds of thousands and no word that the instant lies outside the capture
  (found with `instantMs` 999999 on a 12-frame, 2750 ms capture through the Nigel AI chat client on 24 December
  2026). The tool now refuses it: `Tool error: "instantMs" must be at most <last frame ms> (ms since frame 0):
  <instant> lies past the capture's last frame; give an instant from 0 to <last frame ms>, or a frame index.` An
  instant inside the capture that matches no frame within tolerance is still stored as a marker that is not admitted.

## [3.5.3] - 2026-12-24

### Fixed

- The MCP server answered `capture latest unavailable: EPERM.` for `get_benchmark_series` with runId `latest`
  on a capture the server's user could not read: the answer named neither the capture nor the cause, and gave no
  way on (found by using the 3.5.2 server from the Nigel AI chat client on 24 December 2026). Every capture tool
  (`get_benchmark_series`, `export_capture_clip`, `add_capture_marker`, `remove_capture_marker`) now answers
  `capture <run id> unavailable: the server's user cannot read it (EPERM). Ask for read access to that capture,
  or name a run id whose list_captures entry says readable true.`; the run id is the one `latest` resolved to and
  the answer carries no path (ADR-0100). Each entry of `list_captures` says `readable`, true when the server's
  user can open the capture's record. Readability is judged by opening the record, because an access probe
  passes on a denied file on Windows.

## [3.5.2] - 2026-12-24

### Fixed

- The `get_host_capabilities` answer of the MCP server named the install path of a program on the host (the
  `vmrun.exe` line of the lbabus capabilities text, found by using the server from the Nigel AI chat client on
  23 December 2026). The answers and the failure details of the coordination CLI tools (`get_host_capabilities`,
  `poll_coordination_bus`, `post_coordination_note`) now replace every path by `<path>` under the rule of
  ADR-0100, without cutting the answer. The words that follow an unquoted path up to the end of its clause go
  with it, except after a dash between spaces (` — `, ` – `, ` - `): when the rest of the clause cannot hold any
  part of a path, the words after the dash stay, so the `vmrun.exe` line now reads `<path> — Total running VMs: 0`
  (the release judge of 24 December 2026 found that the first form of this fix lost the number).

## [3.5.1] - 2026-12-24

### Fixed

- The local judge of the release route, run on the built commit of 3.5.0, found that an error text of the MCP
  server can name a file by its path while the server's instruction is to quote an error verbatim: a capture
  whose `capture.json` exists but cannot be read was answered as `capture <id> unavailable: EPERM: operation not
  permitted, open '<the path of the file>'` (measured on 23 December 2026). A system error (an error of the
  operating system, which repeats its code in its message, such as `EPERM` or `ENOENT`: a file that cannot be
  read, and the like) is now named by its code only (`capture <id> unavailable: EPERM.`); the same rule holds for
  a resource that cannot be read. A coordination CLI call that fails without output is named by its exit status or
  by the signal that stopped it, no longer by the command line that Node repeats in the message of the spawn (it
  can hold the path of the net log). Any other error is still named by its message.
- 3.5.0 was published as a GitHub release only: its Marketplace publication was not approved while this defect
  was open.

## [3.5.0] - 2026-12-24

### Changed

- Using the 3.4.0 server from the Nigel AI chat client (23 December 2026) showed what a tool's description is
  to that client: it is the text of the approval card of every call, and the client's model answers from it. Asked
  for the captures of a host without a capture root, the model answered from the former description ("An error
  result means no capture root is configured") and left out the remedy that the error text carries; asked for
  the series of the latest capture, it quoted the error with the remedy. The description of `list_captures`
  and the `initialize` instructions now tell the model to quote an error verbatim.
- `docs/mcp-tools.md` records, for a client that reads its server list once at service start (Nigel), what
  "restart the MCP server" means (edit the entry in `mcp.json`, then stop and start the service), that the
  approval card shows the description, and that every approved call counts against a weekly budget.

## [3.4.0] - 2026-12-23

### Added

- Two tools of the standalone MCP server come from using it from the Nigel AI chat client (23 December 2026):
  `list_captures` lists the assembled captures of the capture root (latest first, the one `runId: "latest"`
  resolves to is marked; at most 200) and `get_server_info` reports the server version and which launch settings
  are present, as states only. Asked for the captures of the host or for the server version, the client's model
  answered that it had no such tool.

### Changed

- A tool error of a missing or absent capture root ends with the switch that fixes it (`--capture-root
  <directory>`, or `LBA_CAPTURE_ROOT`). Asked how the capture root is configured, the client's model answered
  that it had no instruction to quote beyond the tool error, so the remedy now travels with the error, after
  a period that ends the error's own words.
- The standalone server writes nothing on stderr by default: a client that loses the server process folds its
  stderr into the error text it shows. The ready line is printed only with `--verbose` (no value).
- `docs/mcp-tools.md` records how a client that reads its server list once at service start (Nigel) takes a
  new entry of the server, and the start order that leaves its model without the server's tools.

## [3.3.0] - 2026-12-23

### Added

- The standalone MCP server takes its settings as command-line switches: `--capture-root`, `--lbabus`, `--ffmpeg`,
`--net-hosts`, `--net-log` and `--ui-root`, each setting the environment variable the extension passes when it
launches the server, and `initialize` answers with `instructions` for the client's model. Both come from using
the server from the Nigel AI chat client (23 December 2026), whose MCP window takes only a name, a command,
arguments and a transport: such a client could not give the server a capture root, so its capture tools and
resources answered `Tool error: no capture root is configured`, and the model received no text on which tool
to call first or what a `Tool error:` result means. The instructions end with one sentence per setting the
launch lacks (a missing capture root, missing bus hosts). An unknown switch, a switch without a value or a
repeated switch ends the server before anything is read (the usage on stderr, exit code 2); `--help` prints the
usage. The launch section of `docs/mcp-tools.md` is generated from the switch registry.
- An lbabus path given to the standalone server is reported without its path when the file is not found.

## [3.2.3] - 2026-12-20

### Changed

- The resource samplers record the load of every logical processor (`cpus` per sample, `cpuCount`) on Windows
  and Linux, the Launch Frame Correlator draws one row per logical processor, and a capture taken before
  this version says the load per processor was not sampled. `capture.json` is written through a rename that
  retries while a reader holds the file (EPERM, EACCES, EBUSY).

- The release cut (`npm run lba -- release-cut-github X.Y.Z --approval <comment id>`) reads the approval comment
  of the deployment back before it creates anything and writes the approval section of the release notes itself; it
  refuses a comment whose `VERDICT: APPROVE` line does not name the approved commit (the tag's commit or an
  ancestor of it), the sha256 of the package among the assets and the destination `GitHub release ext-vX.Y.Z`.

## [3.2.2] - 2026-12-20

### Changed

- The content of 3.2.2 is the content of 3.2.1; this version is its release with the attestation. The release of
  3.2.1 was published by the push-triggered run of the release workflow (`extension-release.yml`) beside the draft
  of the local cut, without its attestation, and a published release of this repository is immutable on GitHub.
- The push of a signed `ext-v*` tag re-validates the tagged commit and creates no release: the release is cut
  locally (`npm run lba -- release-cut-github X.Y.Z`) as a draft with every asset, the attestation among them.
  The cut refuses a tag that already carries a published release, holds one asset per name and reads the tag back
  after the publish: the release that resolves the tag is the checked draft.

## [3.2.1] - 2026-12-20

### Changed

- The content of 3.2.1 is the content of 3.2.0; this version is its release. The release of 3.2.0 was not published:
  GitHub refuses a published release on a tag whose immutable release was deleted (`ext-v3.2.0` was cut without its
  attestation, deleted to add it, and its name stayed bound to the deleted release), so the signed tag `ext-v3.2.0`
  marks the release tip and carries no release.
- The release cut (`npm run lba -- release-cut-github X.Y.Z`) creates the GitHub release as a draft with every asset,
  the cross-plane attestation (`attestation-X.Y.Z.json` from `~/lba-vm-share`, or `--attestation <path>`) among them,
  checks the draft's assets against the local files and publishes the draft last. A published release of this
  repository is immutable on GitHub: no asset can be added after publication, and a version whose tag name is lost is
  released as the next patch version.

## [3.2.0] - 2026-12-20

### Added

- The ecosystem UI page as one read-only MCP resource (LBA-REQ-143; operator decision of 18 Dec 2026 in ecosystem-ops issue 106, the release rule of UI-REQ-007). The new setting `labviewBenchmarkActor.ecosystemUiRoot` names a checkout of the ecosystem-ui package (`ecosystem-ui-types`); while it holds `src/page.ts` and `examples/reference-reading.ts`, the MCP server lists `lba-ecosystem://ui/page` (`text/html`) beside the capture resources and returns the page the first file renders for the reference reading. The server reads that folder and writes nothing; the folder reaches it only through the stdio process environment. Measured on Node 24.19.0 with the package at commit 6055ecd (3088 bytes, equal to its `npm run page` output). The approved snapshot of the package contributions (`test/approvals/package-contributes.approved.json`) gains the one setting.
- `labviewBenchmarkActor.runClassification` (#204, LBA-REQ-133): each capture records what it is for in
  `capture.json` at Start (default `none`, not for filing). A finding can be filed as a public issue only when its
  capture recorded a matching icon editor or Actor Framework test or benchmark run.
- **File Findings from Run** (#205, LBA-REQ-134; Windows): the pinned DIAdem Reviewer Station (v0.3.0 or later)
  drafts a run's findings read-only; you choose which to file and in which allowlisted repository, and each is
  previewed and confirmed on its own, or added as a comment to the open issue with the same fingerprint. Filing needs the
  machine SBOM that the run's capture Start recorded (#242).
- Machine SBOM at capture Start (#242, LBA-REQ-142). Every capture Start rebuilds
  `%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json`, one CycloneDX 1.5 document for the machine, from the
  `runner_dependencies.vipc` of each plugins copy listed in the new `labviewBenchmarkActor.machineSbomCopies` setting,
  with `vipm sbom` (VIPM Pro required). The SBOM stays on the machine. When it cannot be built (no copies, VIPM
  Community, a VIPM error or timeout), the capture still starts, the SBOM is absent, and `capture.json` records why.
  Issue filing gets only the SHA-256, from the exported `machineSbomProvider`, which is bound to the run's recorded
  digest and is refused while the SBOM is absent, invalid or rebuilt by a later Start. An OS-held named pipe serializes
  rebuilds across VS Code windows. Start rebuilds it only once nothing can refuse the Start any more (after the trace
  inbox is armed and ffmpeg is ready), so a refused or cancelled Start keeps the previous run fileable (#251).
- Ecosystem installer inputs to the machine SBOM (#247, LBA-REQ-142). When `labviewBenchmarkActor.machineSbomCopies`
  is empty, Start reads the plugins copies from the installer's `%ProgramData%\VITechnologies\ecosystem\filing.json`
  (`ecosystem-filing@1`; missing or invalid leaves the SBOM absent). The installer's
  `%ProgramData%\VITechnologies\ecosystem\sbom\inventory.cdx.json` (subjects 2-4) is merged; it is required for copies
  read from `filing.json` (see Fixed, #249), and an invalid one leaves the SBOM absent. The running LBA version and the pinned DRS version and package SHA-256 are added as
  components (subject 5).

### Changed

- The release runbook's approval of every deployment, the tag cut included, is given by a local model that runs on the operator's own machines (the operator's decision of 20 December 2026, recorded in ecosystem-ops). No person's approval is asked for at a gate of the release; the `marketplace` environment's protection rule stays the operator's setting. The workflow and the driver do not read the approval; the runbook records it before each step.

### Fixed

- Machine SBOM reasons (#250, LBA-REQ-142): a plugins copy that is not an existing folder, has no
  `runner_dependencies.vipc` or has more than one now gets its own reason, and an issue filing refused for the SBOM
  keeps the provider's path-free reason (for example a stale record) instead of only "no valid SBOM exists for this
  machine".
- Installer inventory requirement (#249, LBA-REQ-142): when the machine SBOM uses plugin copies from the installer's
  `filing.json`, a missing `inventory.cdx.json` now refuses the SBOM with an install hint before VIPM is called.
  An explicitly configured `machineSbomCopies` setting does not require the installer inventory.
- Filing kit receipt (#259, LBA-REQ-142): whenever the machine SBOM uses the installer's files, Start reads
  `%ProgramData%\VITechnologies\ecosystem\receipts\detection.json` before calling VIPM. The SBOM is absent, so nothing
  can be filed, when the receipt is missing or invalid or the kit did not find every prerequisite; the reason names
  what the kit found, for example `the filing kit found: labview-absent`. Before, a PC with VIPM Pro but no proven
  LabVIEW 2025 Q3 64-bit could still file through the installer's files.
- Filing kit receipt for `filing.json` (#263, LBA-REQ-142): when the machine SBOM takes its copies from the installer's
  `filing.json`, the receipt must also record that `filing.json` is current (`filingJson.state` `current`: the kit's
  last run wrote it or found it unchanged). When no
  plugins copy was ready, the kit kept the previous `filing.json` and recorded `not-written`; LBA built the SBOM from
  those older copies anyway. Now the SBOM is absent with `... records that the filing kit did not write filing.json
  (no-plugins-copy-ready)`. Listed `machineSbomCopies` are unaffected.
- Release seal attestation citation (#238, LBA-REQ-020): `record-release-agreement.mjs` refuses, and writes nothing,
  when a plane note cites a 64-hex value the signed visual verdict does not bind (an evidence ref or the VSIX
  SHA-256), however the value is delimited (`attestation_<hex>.json`, `0x<hex>`). The 3.1.0 LINUX note cited the
  attestation file's SHA-256 instead of its `digest` field. Release runbook §5 now says which digest to cite.

## [3.1.0] - 2026-12-10

### Added

- Post-Stop trace collection on Windows (LBA-REQ-141, ADR-0104; #224). When `%USERPROFILE%\NITraces` exists at Start,
  LBA reserves it for the run before you start the NI writers, and refuses while earlier traces remain (*Archive the
  previous traces, then recheck*; nothing is deleted or moved). Start also refuses a capture storage root or
  `NITraces` that collection would refuse after the run was recorded: one reached through a junction, symbolic link,
  SUBST drive or mapped network drive, or on a volume that is not NTFS or ReFS (exFAT or FAT, as on many new USB
  drives). The collection helper itself checks both folders at Start, read-only, in about a second; an 8.3 short name
  still passes. Stop leaves the run's traces pending and shows the stop
  order: LBA Stop (already done), then stop NI I/O Trace logging, then stop DETT and finish its File » Export, then
  select **Traces saved**, which copies the DETT export and the NI I/O Trace XML family into the run (ADR-0103). A
  busy writer keeps the run pending with **Retry collection**; **Abandon traces** needs a reason and leaves incomplete
  trace evidence. A copied run is checked once. Pending runs cannot be checked or opened in DIAdem, and the pending
  state survives a reload. The owning window is identified by its PID and Windows process creation time, never the
  wall clock: a crashed window's reservation is taken over even when Windows reused its PID, a clock change never ends
  a live window's run, and a window that cannot be verified keeps it, with a refusal that says so. The collection helper
  is recorded the same way as soon as it starts, so no window retries, abandons or releases the inbox while it may still
  run (a run already copied or abandoned stays reserved until that helper has gone), and a run already copied or
  abandoned is never collected again. An interrupted Stop never makes a run's traces
  optional: while the reservation names the run, a missing record counts as pending and is written again, and a Stop
  that cannot update the reservation keeps the run's traces required. Start creates the run folder before it reserves
  the inbox, so a run folder that is not there (moved, or on an unplugged drive) never releases a run: its traces stay
  required. An abandonment its folder cannot take is kept in LBA's state until the folder is back, and the first outcome
  (copied, or abandoned with its reason) is kept. An outcome that cannot be read is never taken for no outcome: abandon
  and collection refuse the run, say which file to fix, and keep its traces pending, and an outcome that appears while
  a collection runs is never overwritten, whether the collection copied the traces or was refused. Windows that update
  the reservation at the same time never remove each other's lock. The lock is published complete, so a window that
  ends never leaves a partial one, and a lock that names
  no window LBA can verify, or a chain of more than 64 recovery claims, is left in place with a refusal that says how to
  clear it. A file system that keeps refusing the lock is reported as a storage problem in the state folder, not as
  another window. Reopening the guide while it collects or asks for the abandon reason keeps it; while it waits on its
  choices, or after it was dismissed, its status bar item shows them again (a lost run's Abandon traces included). A
  pending run that cannot be read offers **Retry** and is never shown as lost, and a run already copied or abandoned is
  offered nothing. Stop ends the measurement before it records the traces pending, so waiting for another window never
  lengthens a capture. Without the inbox, the manual-save guide is
  unchanged.

### Changed

- LBA now bundles DIAdem Reviewer Station (DRS) v0.3.0 in place of v0.2.0 (#216). `drs/drs-pin.json` names the
  immutable release's `diadem-reviewer-station-v0.3.0.zip` by its SHA-256
  (`7c341b42b758ec2970bb9f5c9483ca0f6704eed4b6b08ddd520520ad42e3e2e3`), which matches the release's `SHA256SUMS`.
  With it, the trace check and *Open Capture in DIAdem Reviewer Station* accept a DETT `.txt` export without its
  `.det` and an NI I/O Trace XML export split into numbered parts, read XML times with a decimal comma, and date local
  trace times from the UTC offsets in the capture's `capture.json`. A station root under a profile that holds the
  `NITraces` inbox is accepted, and any `NITraces` folder is refused. `run.tdms` records a `source_digest` of the run's
  inputs, so a run changed after conversion must be converted again before findings are drafted; the station marker
  step refuses a marker file another writer is locking as `busy`. The release adds the `tools\draft-findings.ps1`
  findings drafts (`drs-findings-draft@1`), which LBA does not call yet. Host-free tests do not establish native
  acceptance.

## [3.0.1] - 2026-12-08

### Added

- A guide and a check for the manual trace save (LBA-REQ-129, ADR-0100). When a capture stops on Windows, LBA creates
  the run's `NITraces` folder and shows *Save your traces* (Copy NITraces path, Reveal in File Explorer, Show steps,
  Check traces). Show steps adds a before-capture step for NI I/O Trace's Call history depth to the DETT and NI I/O
  Trace save steps. While the guide is open, the saved traces are checked with the pinned station's read-only trace
  check (`drs-trace-check@1`) once their files stop changing, and the new *Check Traces for Capture* command checks a
  run on demand. *Open Capture in DIAdem Reviewer Station* checks the run first: a `fail` keeps DIAdem closed, a `warn`
  asks with Open anyway, and a `pass` or a run without traces opens. The Output channel and a status bar item show the
  verdict, the aggregates and each finding with its fix, with no path or trace content. The bundled DRS v0.2.0 provides
  this check (#195).

### Changed

- LBA now bundles DIAdem Reviewer Station (DRS) v0.2.0 in place of v0.1.0 (#195). `drs/drs-pin.json` names the
  immutable release's `diadem-reviewer-station-v0.2.0.zip` by its SHA-256, which matches the release's `SHA256SUMS`.
  DRS v0.2.0 carries FC-LAYOUT with the E7 DIAdem driver, E4 compare, E5 reports and the P7 clip, the read-only
  trace check (`tools/check-traces.ps1`, `drs-trace-check@1`), which the trace guide and *Open Capture in DIAdem
  Reviewer Station* now use, and the A5/A6 native-evidence gate. Host-free tests do not establish native acceptance.

### Fixed

- *Open Capture in DIAdem Reviewer Station*: when the station refuses a run because its DETT `.det` and `.txt` pair is
  missing (the run has no UTC offset), or its `.txt` was exported in relative time, the warning and the Output line now
  give the DETT export step (File » Export, Ctrl+E, the `.txt` next to the `.det` in `NITraces`, keeping the default
  time format `HH:mm:ss.fffffff`) instead of the generic station hint, and no longer suggest the `--utc-offset` that
  the one-command entry cannot pass. The README and the command reference show the export step (#194).
- Stage 6 timing check (`experiments/dett-timing`): a `no-tile` refusal lists first the indicator candidates that
  matched the most run-close events, and no taskbar-clock tile. An automatic indicator choice inside a strip of 4 or
  more adjacent tiles that change together, as a trace tool's event list does, is refused as `ambiguous-indicator`
  and asks for `--indicator-tile`. The Windows Sandbox README gives the stage 6 capture checklist (#193).
- The stage 6 verdict judges a capture at the frame rate the recorder delivered, not at the setting it was asked
  for (#170). #19's limits are now the delivered p50 frame interval plus 60 ms for the clock p95 and plus 150 ms for
  the indicator p95, where they used 1000/fps of the setting; the verdict states `thresholds.basis: "delivered"`
  and the interval in `thresholds.frameIntervalMs`. A capture with fewer than 2 frame intervals keeps the
  setting's interval (`basis: "setting"`) and says so in the verdict's new `warnings` list, which also notes a
  delivered p50 interval more than 1.2 times the setting's; no warning changes the verdict. The verdict and the
  tiles document report `deliveredFps` and `frameIntervalMs` (`min`, `p50`, `p95`, `max`) next to the setting,
  with the intervals taken between the frames in time order, also when a capture lists them out of order. The
  3.0.0 stage 6 FAIL is not rewritten by this change: that capture's clock p95 of 144.911 ms was over the 143.333 ms
  limit of the 12 fps setting while its frames arrived 112.6 ms apart at p50, and stage 6 is run again on 3.0.1 by
  the same procedure. The README no longer says that capture is exactly 12 FPS on a clock shared with the resource
  counters: on the operator's laptop a 5760×2160 desktop delivered 8.31 fps at the 12 fps setting, and the counters
  are sampled about every 100 ms on Windows and every 0.1 s plus the read time on Linux.

## [3.0.0] - 2026-12-06

### Added

- Added approval checks for the package contributions and documented the MCP registry baseline and review process (#173).
- `capture-status.json` says when a capture's TDMS writer stops or stalls, in an optional `tdms` object (state
  `writing`, `stalled` or `stopped`, the stop code such as `TDMS_LOW_SPACE`, or `TDMS_START` when it could not
  start, the reason, the frames written and the capture time of the last one). A stop rewrites the capturing
  beacon at once, and its Output line names the code. Frames that keep arriving while TDMS commits none for
  more than 20 s mark it stalled, with an Output line, until it commits again, even while a PNG write hangs.
  Once Stop starts, no capturing beacon or TDMS stall line is written, and the stop beacon counts frames
  recovered from a journal. The schema id does not change (LBA-REQ-128, #182).
- Added the verified DRS pin installer, gated DIAdem capture and requirements commands, machine-scoped
  station settings, and anonymous checksum-verified public snapshot downloads (#176, #177). Missing
  prerequisites, changed caches, and failed launches are reported rather than silently replaced.
- ADR-0097 (Proposed) defines the 3.0.0 DIAdem entry for license holders (G25). LBA-REQ-118 to LBA-REQ-121
  remain Planned until the published DRS pin and published-build laptop acceptance are evidenced.

## [2.0.1] - 2026-12-03

### Fixed

- Corrected the bundled agent instructions to download and install the matching `lbabus` 0.17.1 package.

## [2.0.0] - 2026-12-03

### Added

- A Windows host running Hyper-V can run the WIN-plane validate, release-stage, verdict and quorum steps
  against a reviewer guest with the PowerShell driver in `reviewer-workstation/hyperv/` (#124, ADR-0094).
- A Windows 11 host with Windows Sandbox can act as the WIN release review station without a reviewer VM
  (ADR-0096). The PowerShell drivers in `reviewer-workstation/windows-sandbox/` run the loopback probe, WIN-plane
  validate, release stage, key generation, signing (visual verdict and quorum), the reviewer exercise suites and
  the stage-6 measurement, each in a fresh Sandbox with networking disabled. All repository code runs inside the
  Sandbox, the WIN closed loop runs over 127.0.0.1 inside it, and the exact-version keys stay in an owner-only host
  folder mapped read-only into the signing run. Runs queue on the host-wide Sandbox mutex. The new
  `windows-sandbox-driver` gate checks the drivers against a fake `wsb` client (#21). The signing run signs only
  the decision the reviewer asked for: a signed decision that differs from `-Verdict` is refused, and a signed
  `changes` or `fail` verdict stops the run with exit 5 before any quorum sign-off.
- Captures record NVIDIA GPU samples: one `nvidia-smi` query per sampling tick, timed by its `timestamp`
  column, with each GPU's index and name. Without nvidia-smi the series is marked unavailable with the reason,
  never zeros. `capture.json` keeps older captures loadable, `get_benchmark_series` returns the series for a
  `runId`, and the frame correlator charts utilization, memory and power (#134, ADR-0095).
- Agent cues: the `add_capture_marker` MCP tool adds an `agent-cue` marker with the same nearest-frame grab as
  a user click. After a capture, a rise in GPU memory of more than 100 MiB (model load) and a rise in
  utilization through `labviewBenchmarkActor.gpuCueThresholdPct` (default 10%, compute) each add one cue
  that records the platform's measured utilization lag (#134).
- **Export Clip Between Markers**, the `export_capture_clip` MCP tool and `node out/captureClip.js` encode the
  frames between two markers (or two frame indices), optionally cropped, into an H.264 MP4 at real time inside
  the capture's `clips/` folder, with a receipt holding the markers' grab fields, frame range, frame rate,
  SHA-256, size and duration. The MCP server now publishes 15 tools (6 core plus 9 grid); the two new tools
  return metadata only and are off by default for the Ollama bridge (`--allow-tool`) (#134).
- `node out/mcp/localModelLoop.js` runs the whole loop with a local Ollama model in one command, without
  VS Code. It starts a desktop capture (or `--source test`) at 4 fps with the CPU/RAM and GPU samples,
  streams a prompt to the model through the MCP bridge, marks prompt sent, first token and response done
  next to the automatic GPU cues, exports a clip around them and prints one metadata-only JSON receipt. The
  capture lands in the extension's captures folder, where **Open Frame Correlator** can open it (#134).
- `localModelLoop` has a reference mode: `--reference openwebui --endpoint <https url> --token-file <path>
  --reference-model <id>` first streams the same prompt to an Open WebUI model, in the same capture, while
  the GPU sampler records the idle local GPU. Then the local model runs, with temperature 0, `--seed`
  (default 42) and `--max-tokens` (default 256) on both sides. The receipt adds one reference-vs-local
  comparison block. The API token is read once from an owner-only file, sent only as a bearer header and never
  written to output, logs or receipts. New exit codes: 7 (reference failed) and 8 (reference timed out) (#139).
- Like-for-like reference runs in `localModelLoop` (#143): the receipt records whether `--reference-model` is
  an Open WebUI alias (`alias`, `baseModelId`, `hasTools`, `hasDefaultFeatures`; booleans only) and an alias
  prints one warning naming the base tag to use. `--no-tools` offers the local model no tools (no `tools` key,
  `toolsOffered: []`; it cannot be combined with `--allow-tool`). The comparison block adds `promptTokens`
  on both sides, `firstAnswerMs`, local `thinkingChars` and reference `reasoningChars`.
- User Guide §3.3 and the glossary make Measurement Data Viewer (`wovalab.tdms-viewer`) release 0.6.0 the
  canonical tool for a person to review TDMS files made from captures. They pin the `.vsix` SHA-256, say to
  turn off its **Auto Update**, and state that the mprr transport files named `.tdms` (`VHTRSEG1` segments,
  `DPKT2000` dual packets) are not TDMS and do not open in it (#147).
- Captures can go to a drive you choose: `labviewBenchmarkActor.captureStorageRoot` (for example `D:\lba-captures`)
  receives `captures/run-<uuid>/`, and a capture refuses to start, before anything launches, when that folder
  is missing, not writable or below `labviewBenchmarkActor.captureMinFreeGiB` (default 50) (LBA-REQ-108, #3).
- Capture Desktop and Capture LabVIEW Launch stream frames through RAM first: ffmpeg pipes PNG frames into a
  `labviewBenchmarkActor.captureRingMiB` ring (default 256 MiB; the capture needs twice that free), each frame
  keeps its time (when ffmpeg grabbed it, LBA-REQ-117) as its file's modified time, and `frames.jsonl` and `ring.json` record every frame,
  the ring's peak use and the drive's write rate. A drive that pauses costs ring space, not frames. Stop
  fails, after writing the frames already received, when ffmpeg exits with an error or a signal, has to be
  killed because it did not quit within 4 s, or its output ends inside a frame, and gives the last lines of its
  stderr or the frame that was cut off. `capture.json`'s
  dual-packet receipt (`dualPacket`) counts the frames the ring deferred or lost and then says
  `authoritative: false` instead of claiming every frame arrived (LBA-REQ-109, #3).
- The same captures write the first frame of each second as TDMS (`images-00001.tdms` and its
  `.tdms_index`, whose image segments are byte for byte what wei05 `build` writes, and `index.json` in the wei05
  layout) on a background thread, for review in
  Measurement Data Viewer; the Output channel prints the first split of each series to open. TDMS needs 256 MiB more free RAM and
  keeps its frames in flight within it, skips frames rather than slowing the capture, and holds back its own
  drive writes while PNG frames wait for the drive. Each frame is fsynced and read back before it counts, and a
  split that cannot be cut back after a failed write is left out of `index.json`. Each frame read back is
  journaled, so a background thread that dies leaves series that Stop rebuilds with every frame it read back;
  a file the rebuild cannot read or change (EIO, EACCES) stops it with every file kept for a later one, and a
  stream whose `index.json` Stop cannot write, or cannot rebuild after the thread died, is listed in `tdms.json`
  (`unpublished`) and the Output with its journal kept. A rebuild reads split names journaled on Windows or
  Linux, and never follows or cuts back a link: a split file that is a link or has another name is left out,
  and only its name in the series folder is removed. A GPU series that cannot be finished is a warning, and Stop still stops the capture.
  TDMS stops with a warning, keeping the PNG capture, before the drive goes below `captureMinFreeGiB`, and
  Stop waits at most 240 s for it (120 s for the thread, 120 s to read or rebuild its series and write
  `tdms.json`), even if the system clock is set back meanwhile. A Capture command while another capture is
  starting or still stopping is refused, and a capture that fails to start, even after ffmpeg started or when
  the resource sampler cannot start, stops what it started and leaves a failed `capture-status.json`. A LabVIEW
  that cannot be run, or an ffmpeg that stopped reading when Stop asks it to quit, is logged in the Output
  and no longer ends the extension host. `index.json` and `tdms.json` are written to a new file, synced and
  renamed into place, so they are never written through a link. The background thread creates its split,
  index and journal files itself and never writes through or removes a file already at their names, and a
  rebuild never takes an `index.json` that is a link or was replaced while it was read. A thread that met a
  file at one of those names before it kept a frame writes no `index.json`, so a series already in the folder
  stays usable. A rebuild reads its journal the same way and stops on one that is a link, removes only the
  split files its journal names and its own temporary files, and rebuilds an `index.json` with an entry that
  is not whole. A frame too big for a split of its own, header included, is refused before a split opens, and
  a background thread that cannot be told to finish is reported in `tdms.json`. A frame that cannot be
  handed to the background thread stops TDMS (`TDMS_OFFER`), and a frame that wraps the ring with no RAM left
  to copy it fails the ring's drive writes like a failed write. A Stop while a capture is starting stops it
  once it has started, and a `gpu.json` or `tdms.json` that cannot be written is named in the Output.
  A stream that never kept a frame writes no `index.json`, a split that fails to close at Stop is listed in
  `tdms.json` (`closeFailures`), TDMS never writes or rebuilds through a `tdms` or stream folder that is a
  link or junction, stops at 32 streams (`TDMS_STREAMS`), reads `index.json` and journals 64 KiB at a time,
  and rebuilds the series of a background thread that could not be told to finish. A stream whose only
  journal line failed writes no `index.json` and leaves no journal, a rebuild does not take an `index.json`
  with a frame outside the splits it lists, a split left out whose close fails is listed in `closeFailures`
  as left out, and a rebuild of a day-long journal lets the extension host run every 1,024 records.
  A rebuild does not take an `index.json` naming splits outside the series folder, and with no journal leaves
  it as it is and reports it; it leaves out a closed split shorter than a frame in it, and replays the journal
  as each 64 KiB is read. A split that stays in `index.json` after its close fails is reported as staying, and
  a `tdms` or stream folder name taken by a file stops TDMS with that name (`TDMS_VERIFY`).
  A `tdms` or stream folder replaced since TDMS made it gets no file, `index.json` or removal through it, a
  rebuild stops at a journal line of both kinds or over 1 MiB and does not take a split path through `..`,
  and a close failure that stops TDMS names its folder.
  TDMS checks the `tdms` folder as well as the stream folder before each file it creates, publishes or
  removes, so a `tdms` folder replaced by a junction to itself is refused, and a stream folder that already
  holds an `index.json` gets no frame (`TDMS_VERIFY`). A rebuild uses the journal whenever there is one, even
  beside a whole `index.json`, fails on a folder at `index.json` before it changes anything, and checks the
  stream folder and the `tdms` folder again before each change, leaving everything as it is once either was
  replaced (`TDMS_VERIFY`). A rollover whose close fails names its folder, and a finish that fails a check
  is reported as `TDMS_VERIFY`, not `TDMS_FINISH`.
  Only a stream whose frame reached the worker is rebuilt at Stop. TDMS removes a file it created only while
  its name still leads to it, and a stream folder replaced once `index.json` is in place is reported
  unpublished (`TDMS_VERIFY`). A rebuild stops at a journal line whose split length does not end at its
  frame, fails on a folder made at `index.json` after it listed the folder, leaves out an open split whose
  index does not hold a whole entry for each segment ending at its journaled length, and checks both folders
  again once the temporary `index.json` is open. A split whose close fails at finish is the reason TDMS
  stopped ahead of its stream's failure to publish.
  Each stream folder TDMS writes gets an `index.owner.json` naming the capture, and Stop reads or rebuilds only
  a stream whose owner file names this capture, so a stream an earlier capture left is never counted. Finish
  writes no `index.json` once a split or its `.tdms_index` was moved or replaced, and keeps the journal. A
  rebuild reads on after a short read, tells a missing `index.json` from one it refuses, and removes the
  journal only while it is still the one it replayed.
  `labviewBenchmarkActor.captureTdms` (default on) turns it off (LBA-REQ-110, #3).
- Frames of different resolutions travel as separate streams. `frames.jsonl` announces each stream (size, bit
  depth, colour type, interlace, first frame) before its first frame and `ring.json` counts each stream's
  frames; a frame in a 1,025th format stops the ring after the frames before it. Each stream gets its own TDMS series in `tdms/stream-<n>-<width>x<height>/`, one frame per second
  per stream, and every split starts with a short header that sets `Stream`, `Width`, `Height`,
  `PixelFormat` and `SourceFormat` on group `Images`, so Measurement Data Viewer shows the resolution before
  any image. The Output channel prints one file to open per stream (LBA-REQ-111, #3).
- Capture LabVIEW Launch takes as many frames as this computer takes in, up to
  `labviewBenchmarkActor.captureMaxFps` (default 12; at least 1, with no upper limit; fractions such as 12.5
  or 1.3), and never writes copies of a frame to make up the rate: ffmpeg grabs at the maximum with
  `-fps_mode passthrough` (`-vsync passthrough` before ffmpeg 5.1), for Capture Desktop as well. Before, ffmpeg
  padded a slow host's capture to 12 fps with copies. On GNOME Wayland, Stop keeps at most one frame of the
  recording in each slot of 1/maximum seconds, with no copy, and times each frame by its own timestamp in the recording, so a
  recording slower than the maximum, or with gaps, reports the rate it really achieved. That time is read from
  the frame's integer timestamp in microseconds, so frames hours into a capture keep distinct times where
  ffmpeg 4.4 prints seconds to six significant digits. A configured `labviewBenchmarkActor.ffmpegPath` with a
  folder in it (`./tools/ffmpeg`) is made absolute when the capture starts, so the GNOME Stop, which runs ffmpeg
  in the run folder, still finds it. `capture.json` records
  the maximum and the Output channel reports the rate each capture achieved beside it (LBA-REQ-112,
  LBA-SYS-REQ-009, #8).
- Each GPU sample of a capture now holds the card's dedicated memory total beside the memory used and the
  card's temperature as the NVIDIA driver reports it (`temperature.gpu`, never the memory temperature).
  A value the driver gives as `N/A` stays missing, never 0, and `gpu.json` lists for each GPU the fields it
  never reported. An nvidia-smi that rejects the two new fields (its "not a valid field to query" line or
  exit code 2) keeps utilization, memory used and power for the rest of the capture, and `gpu.json`,
  `capture.json` and the Output channel name the two fields and nvidia-smi's reason; any other failure, such
  as a timeout, is one failed sample and the next sample asks for the two fields again. The Benchmark Frame
  Correlator shows dedicated memory as "of <total>" with its share, and the temperature as its own curve, or
  says the value was not reported or not sampled, judged from all of a GPU's samples rather than only those
  nearest the frames; older captures chart as before (LBA-REQ-113, LBA-SYS-REQ-010, #9).
- The Benchmark Frame Correlator has an **Add marker** button and a label field. The button, Enter in the field
  and M each add one `user-marker` at the frame under the reference line, with that frame's time and image and
  the label typed: trimmed and at most 80 characters, the check agent cues use. The field shows the characters
  left and clears after each marker. While it has focus, every key edits the field only. A marker that
  `capture.json` could not store (it could not be read or written, or the label was refused) leaves the
  correlator again, with its label back in the field and a message saying why. Markers stored as
  `user-click` are still read (LBA-REQ-114, #10).
- Markers can be removed. The correlator lists every marker under the timeline in time order. **×**, Delete or
  Backspace remove the selected marker at once, and **Undo** or Ctrl+Z puts it back with its id, label and
  place in `capture.json` once the extension has stored it again; when `capture.json` cannot be read or
  written, the marker stays removed, the correlator says why, and **Undo** can try again, so no marker is
  lost; **[** and **]** go to the previous and next marker. **Remove Capture Markers…**
  removes markers from the latest or a picked capture, with the exact twins that 1.6.7 wrote already
  selected, and removes nothing if the markers changed while the pick was open. The MCP tool `remove_capture_marker` lets an agent remove one marker by `id` or `markerIndex`.
  Export Clip uses the markers that are left (LBA-REQ-115, #10).
- A capture whose recorder exits or stops sending frames is reported while it runs. When ffmpeg (or the GNOME
  Shell recorder) exits before Stop, a warning and the Output channel name its exit code or signal, the frames
  taken and the time of the last one, with the last lines of its stderr; it is not restarted, and Stop keeps the
  frames it sent. When ffmpeg sends no frame for longer than 5 s, or 10 frame periods when that is longer, a
  warning says the capture stalled, and the Output channel says when frames come back. `capture-status.json`
  carries a `frameSource` object with the state (`running`, `stalled` or `stopped`), the frame count,
  `lastFrameAt`, the reason and the exit, rewritten at most once a second while capturing. On GNOME Wayland the
  frames are only extracted at Stop, so only an exit is reported (LBA-REQ-116, #17).
- `frame-grab-times.txt` in a capture's run folder lists when ffmpeg grabbed each frame, and `capture.json`
  `meta.frameClock` says what the frame times are: `recorder` (those grab times), `arrival` (with
  `frameClockReason`, and `frameClockFallbackFrame` from the first frame timed by its arrival) or `recording`
  (GNOME Wayland) (LBA-REQ-117, #19).
- A System Requirements Specification, `docs/requirements/syrs.md` (published in the wiki as
  `System-Requirements-Specification`), holds what the system around the extension shall do: capture storage
  on the operator's drive and its checks, frames in RAM before the drive, RAM admission, the capture never
  slowed by TDMS, review in Measurement Data Viewer 0.6.0, each stream's resolution before its frames, and the
  wei05 layout (LBA-SYS-REQ-001 to LBA-SYS-REQ-008). LBA-REQ-108 to LBA-REQ-111 now state what the extension
  shall do and name their system requirements; #6 moves the older system-level rows of the SRS.
- Stage 6 timing check tooling in `experiments/dett-timing/` (#20). `frame-tiles.mjs` finds the 64-px screen
  tiles that change between a capture's frames, keeping only the previous frame in memory. `crosscheck.mjs`
  measures the lag of the taskbar clock and of the indicator redrawn after each DETT run-close event, checks it
  against #19's thresholds at the capture's frame rate and prints one JSON verdict of aggregates. `nrbf.mjs`
  reads a DETT trace (a .NET BinaryFormatter stream) as plain data, never deserializing it, with every size
  bounded. The operator's public 1.6.7 trace is the fixture of the `dett-timing-selftest` gate. The extension
  is unchanged.

### Changed

- The release runbook and procedure name the Windows Sandbox station, dispatch the corroboration grid on
  `release/X.Y.Z` and accept it only when its head is the candidate, and state that an `ext-v*` tag push starts
  `extension-release.yml` (it re-validates and creates nothing). The stale "authorized bypass token" text is
  replaced by the live rule: the operator approves every LBA deployment, the `marketplace` environment approval
  is his alone, and the agent never calls `pending_deployments` (#21).
- A click, drag or double-click on the frame correlator timeline only moves the reference line. It no longer
  places a marker, so stray clicks and double-click twins are not written; markers are added with
  **Add marker** (LBA-REQ-114, #10).
- An ffmpeg that exits during a capture no longer fails Stop: it is reported when it exits, and Stop assembles
  the frames it sent. An ffmpeg that fails after Stop asks it to quit still fails Stop (LBA-REQ-116, #17).

### Fixed

- Frames are no longer late. Each frame of Capture Desktop and Capture LabVIEW Launch on Windows and Xorg was
  timed when its PNG finished arriving from ffmpeg, behind ffmpeg's encoder, so every frame, marker and
  frame-to-resource alignment was 0.35 to 0.9 s late at a 12 fps maximum (566.7 ms at p50 and 868.2 ms at p95
  after the event it showed, in the operator's 1.6.7 capture). With ffmpeg 4.3 or later, ffmpeg now lists when
  it grabbed each frame, and that time is the frame's time in `frames.jsonl`, its file's modified time, TDMS,
  `capture.json` and clips. A grab time that cannot be trusted, an older ffmpeg, or one that does not answer the
  start's 5 s check (a first start can take longer while the new binary is scanned), times the frames by their
  arrival as before, from that frame on, and the Output channel and `capture.json` say so and why. The stall
  watch still counts frames as they arrive (LBA-REQ-117, #19).
- Captures past frame 99,999 (8,333 s at 12 fps) keep their frame order. ffmpeg names the next frame
  `frame-100000.png`, and a text sort put it between `frame-10000.png` and `frame-10001.png`, so in a
  120,000-frame capture 110,000 frames got the wrong `index` and the frames before the boundary negative
  `tMs`. `capture.json` and the Wayland finalize step now order frames by their number (LBA-REQ-107, #1).
- `localModelLoop` local timing with thinking models (#143): "first token" is now the first streamed token of
  any kind (Ollama `message.thinking` included), a new "answer started" cue marks the first content or tool
  call, and tokens/s is output tokens over first token to done on both sides. Before, the local rate was
  computed over the answer only while `eval_count` included the thinking tokens, which overstated it.
- A double-click in the frame correlator stored two identical user-click markers. A click now adds no marker
  (LBA-REQ-114), and `capture.json` never stores an exact twin (same kind, instant and frame). The default clip of
  **Export Clip Between Markers**, `export_capture_clip` and `node out/captureClip.js` counts existing twins
  once, so captures recorded with 1.6.7 still give the right clip (#138).
- An ffmpeg that takes more than 5 seconds to answer `-version`, as a freshly installed one can the first time
  it starts while it is scanned, is no longer reported missing: the check that ffmpeg can start now counts a
  probe that timed out as started.
- The T-110 test design no longer overflows its wiki test page, which holds at most 16 KiB: it moved to
  `docs/testing/tdms-capture-test-design.md`, published as its own wiki page, and the T-110 row of the test
  plan names both test scripts and links it (#13).

## [1.6.7] - 2026-11-23

1.6.1 to 1.6.6 were not released separately; their changes ship in 1.6.7.

### Added

- Local Ollama models can call the actor's MCP tools without an editor. The Node CLI
  defaults to three read-only tools and offers a receipt-producing `--self-test` (#119, ADR-0092).
- Extension release pre-flight and CI now require a signed reviewer infrastructure receipt digest from 1.6.7. The receipt stays private.
- Fork and wiki guide: say how to enable Actions on a fork through the API, that the job succeeds without the
  `repoUrl` edit but links to the upstream, and that the generated Home page replaces the first page.
- Fork and wiki guide (`docs/information-for-users/fork-and-wiki-guide.md`): bootstrap checklist for publishing a fork's own
  wiki, and `wiki-publish` now runs on a fork only when the repository variable `WIKI_PUBLISH_ENABLED` is `true`.
- Wiki evidence adapter (VITechnologies/projectbuddy#318 M3): `scripts/wikiEvidence.mjs` runs the local gates and the
  `npm test` steps and writes a Jest-compatible report, `scripts/check_wiki_canonical.py` builds the wiki twice with the
  canonical block of `.wiki-canonical.json` and checks it, and the `Wiki Canonical Test Pages` job runs both. Test pages
  whose requirements name a file that ran and passed become canonical (execution evidence at the commit, linux-x64);
  the others stay stubs. The vendored generator is unchanged.
- `wiki-publish` publishes the canonical wiki (issue #104): it runs the adapter and `scripts/check_wiki_canonical.py` first, writes
  the wiki with `--out`, and its drift check compares a fresh clone with the canonical build from the same evidence.

### Changed

- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.6.0
  (VITechnologies/projectbuddy#332, ADR-0087 amended).
  - `cruft update` applied cleanly. The kit's rules are unchanged for this repository.
  - The v0.6.0 workbench deep run scores 25/25, with all six gates PASS/High, DoD 5/5 and no contradictions.
    Its raw score is byte-identical to a v0.4.2 workbench run on the same tree, so the standard's scoring is
    unchanged. The static baseline is re-captured as raw score `46e48d9a…a265` because this repository changed
    since the 2026-11-14 capture.
  - Both baselines, `release-components.json`, the agent contract (0.3.22) and the stamps now name v0.6.0.
- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.8.0
  (VITechnologies/projectbuddy#346, ADR-0087 amended).
  - `cruft update` applied cleanly. The kit's rules are unchanged for this repository. v0.8.0 adds the ecosystem
    wiki standard `@3` and `@4`, which are test-page content rules, with no layout or finding changes.
  - The v0.8.0 workbench deep run scores 25/25, with all six gates PASS/High, DoD 5/5 and no contradictions.
    Its raw score `46e48d9a…a265` is byte-identical to the v0.6.0 re-capture, and a v0.6.0 workbench control run
    on the same tree gives the same bytes, so the score is unchanged and only the source identity moves.
  - Both baselines, `release-components.json`, the agent contract (0.3.23) and the stamps now name v0.8.0.
- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.9.0
  (VITechnologies/projectbuddy#348, ADR-0087 amended).
  - `cruft update` applied cleanly. The kit's rules are unchanged for this repository. v0.9.0 moves the ecosystem
    wiki standard to `@5`, which adds wiki profile `rsr/wiki-profile@2` (several ID prefixes per scope,
    `idPrefixes`) and an observation rule, with no layout or finding changes.
  - The v0.9.0 workbench deep run scores 25/25, with all six gates PASS/High, DoD 5/5 and no contradictions.
    Its raw score `46e48d9a…a265` is byte-identical to the v0.6.0 re-capture, and a v0.8.0 workbench control run
    on the same tree gives the same bytes, so the score is unchanged and only the source identity moves.
  - Both baselines, `release-components.json`, the agent contract (0.3.24) and the stamps now name v0.9.0.
- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.10.0
  (VITechnologies/projectbuddy#364, #84, ADR-0087 amended).
  - `cruft update` applied cleanly. It adds the kit's reference observation checker,
    `.repo-standards-review/observations.py` (SHA-256 `816d10c9…c585`), which CI does not run and which
    `.vscodeignore` already keeps out of the VSIX. The kit's rules are unchanged for this repository. v0.10.0 moves
    the ecosystem wiki standard to `@6`: test-case items in a test page's observation name the runner's test cases
    verbatim, and a new observation check, outside conformance, has three findings. There are no layout or
    scoring changes.
  - The v0.10.0 workbench deep run scores 25/25, with all six gates PASS/High, DoD 5/5 and no contradictions.
    Its raw score `46e48d9a…a265` is byte-identical to the v0.6.0 re-capture, and a v0.9.0 workbench control run
    on the same tree gives the same bytes, so the score is unchanged and only the source identity moves.
  - Both baselines, `release-components.json`, the agent contract (0.3.25) and the stamps now name v0.10.0.
- Move the governance pin to `repo-standards-review` v0.12.0 (VITechnologies/projectbuddy#387, ADR-0087 amended).
  - The v0.12.0 workbench deep run (measured here) scores 25/25, with all six gates PASS/High, DoD 5/5 and no
    contradictions. Its raw score `46e48d9a…a265` is byte-identical to the retained baseline, so only the source
    identity moves. Both baselines, `release-components.json`, the agent contract (0.3.27) and the stamps name v0.12.0.

- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.11.0
  (VITechnologies/projectbuddy#369, #86, ADR-0087 amended).
  - `cruft update` applied cleanly. It updates the kit's reference observation checker,
    `.repo-standards-review/observations.py` (SHA-256 `c0857eb2…93fa`), which now reads pytest JUnit reports, adds
    a `stimulus` command and refuses document types and entity declarations in reports. CI still does not run it,
    and `.vscodeignore` still keeps it out of the VSIX. The kit's rules are unchanged for this repository. v0.11.0
    moves the ecosystem wiki standard to `@7`: a test-case item may name only its test file, which requires every
    test case of that file to pass, and a test file that its runner cannot load counts as one failing
    `(load error)` test case. There are no layout or scoring changes.
  - The v0.11.0 workbench deep run scores 25/25, with all six gates PASS/High, DoD 5/5 and no contradictions.
    Its raw score `46e48d9a…a265` is byte-identical to the v0.6.0 re-capture, and a v0.10.0 workbench control run
    on the same tree gives the same bytes, so the score is unchanged and only the source identity moves.
  - Both baselines, `release-components.json`, the agent contract (0.3.26) and the stamps now name v0.11.0.
- Consume lbabus 0.17.0, pinned by tag, tag object, commit and SHA-256 asset digests in `release-components.json`
  (`lbabusRelease`) instead of reading `<Version>` from `tools/collab-cli/LbaBus.csproj` (#57, ADR-0088).
  - 0.17.0 makes `net listen --bind` fail closed on an empty, hostname or invalid IP value (svelderrainruiz/lbabus#12);
    0.16.0 does not. The vendored mirror, the agent contract (0.3.28), the Ubuntu clean-room pin (now also checked by
    commit) and the vendor pin move together.
  - The release-governance files moved to `tools/release-governance/` (#57 slice 1). The in-repository lbabus
    release and Windows verify workflows (`collab-cli-release.yml`, `lbabus-verify-windows.yml`) are retired: lbabus's
    own repository now runs those gates, and `lbabus-vendored-mirror` proves this tree equals its verified tag.
- Consume lbabus only as the pinned release (#57 slice 3). The in-tree copy (`tools/collab-cli/`) and its vendor pin
  (`tools/lbabus-vendor.json`) are deleted; `release-components.json` pins lbabus 0.17.1 (tag object `3749b2c5`, commit
  `8d00f968`, SHA-256 of the package, both binaries and `SHA256SUMS`). 0.17.1 carries the harness cases and the source
  guards that replace the checks this repository ran against its copy; they now run in lbabus's own CI
  (`ci/source-guards.sh`, svelderrainruiz/lbabus#25).
  - `scripts/fetch-lbabus.mjs` fetches the pinned binary (SHA-256 and attestation checked) or the pinned source (tag object
    and commit checked) and fails closed on a mismatch. Reviewer staging, the reviewer VM provisioning, the clean-room
    bootstraps (Windows and Docker-Windows clone the pinned tag and verify the commit), the mesh scripts, the codespace
    witness and the proof scripts use it instead of building the in-tree project.
  - The `lbabus-vendored-mirror` gate is replaced by `lbabus-pin-matches-agents-contract`: the pin is well formed, the AGENTS
    contract (0.3.29) names the pinned version, every default that repeats the pin matches it, and no in-tree copy may
    return. The source-reading gates (`collab-cli-embeds-canonical-requirements`, `cli-no-discussion-transport` and the
    `Net.cs`, `Program.cs` assertions) moved to lbabus.
  - Proof status: the hosted proofs (gates and the codespace witness) ran. The VirtualBox lane (P2) and the Windows lanes
    (P3 peer, P4 Docker-Windows, P5 Windows VM guest) are NOT executed; no result is claimed for them
    (`docs/testing/not-executed.json`).
  - The release classifier treats a changed pin as an lbabus change. RTM CodeRefs that named the deleted tree point at the
    pin until the slice 4 requirement rewrite. Experiment governance 1.0.2 (the `hardware-capability` replacement).
- Move the governance pin to `repo-standards-review` v0.15.0 (#99, ADR-0087 amended). The kit pin and
  `governance.standardsReviewVersion` move together. The v0.15.0 workbench deep run (measured here) scores 25/25, with all
  six gates PASS/High and DoD 5/5; a v0.12.0 control run on the same tree gives the same raw score `babbeba2…898e`, which
  both baselines now retain. `release-components.json`, the agent contract (0.3.30) and the stamps name v0.15.0.
- Re-vendor the shared wiki generator from repo-standards-review v0.14.0 (`wiki_generate.py`, sha256
  `a5767d9cb380b419a8ffc8103738be76628a07a80ad130884713795d7039fbb1`). Its `--out` now refuses the member root, its
  parents and an unrelated non-empty directory, and the `wiki-vault` gate asserts it again (LBA-REQ-103, T-103, ADR-0090).
- The repository wiki is generated by the shared repo-standards-review generator (`.repo-standards-review/wiki_generate.py`,
  configured by `.wiki-generator.json`) instead of `scripts/build-wiki.mjs`, which is retired (ADR-0090 supersedes
  ADR-0089; LBA-REQ-103, T-103; VITechnologies/projectbuddy#418). The wiki gains the governed requirement and test pages
  of the ecosystem wiki standard and 103 test pages (T-102 and T-103 were unreadable as a test-plan table split by a
  blank line). It no longer writes `.obsidian/core-plugins.json` and `.obsidian/graph.json`. The Docs Link Check now walks `docs/`
  as a directory: its `docs/**/*.md` pattern was expanded by the shell and skipped files deeper than two levels,
  such as the ADRs.

### Fixed

- Release-path workflows and the keyless-attest action pass expressions to the shell only through `env:`.
  `acg-keyless-attest.yml` checks `bundle` and `tag` against anchored patterns before use, and refuses a bundle
  reached through a symlink or resolving outside the checkout.
- Activate on `onStartupFinished` so the MCP server provider re-registers every session and VS Code refreshes its
  cached server definition after an upgrade (#88). Before, the agent host could launch the previous version's
  removed path and report `LabVIEW Benchmark Actor: MCP tools ... are unavailable` (`MODULE_NOT_FOUND`).
  Upgrading from a version without this fix needs a one-time workaround: run any `LabVIEW Benchmark Actor:` command,
  then reload the window.

## [1.6.0] - 2026-11-15

1.5.2 was released on GitHub (`ext-v1.5.2`) but not published to the Marketplace; 1.6.0 replaces it there.

### Added

- An Obsidian-ready wiki generated from `docs/` (#64, ADR-0089, LBA-REQ-103). `scripts/build-wiki.mjs` builds a vault
  with one note per requirement, test item, and decision, linked with plain `[[Page]]` wikilinks; the `wiki-publish`
  workflow publishes it from `develop` and verifies the published wiki against the generator. Clone
  `labview-benchmark-actor.wiki.git` and open it as a vault. The `wiki-vault` gate validates the vault.

### Changed

- **Breaking for tooling environments:** every environment variable drops the prefix inherited from
  vi-history-suite (#63). For example the reviewer box's release source is now `REVIEWER_REPO`, and the bus contract
  is `COLLAB_AGENT`, `COLLAB_TRANSPORT`, `COLLAB_NET_HOSTS`, and `COLLAB_NET_LOG`. Set the new names; the old ones
  are no longer read. Earlier entries in this changelog use the new names. The de-branded experiments read only
  `LBA_MPRR_ROOT` and `LBA_CONFORMANCE_OUT`.
- lbabus moved to its own repository, [svelderrainruiz/lbabus](https://github.com/svelderrainruiz/lbabus), and this
  extension vendors its pinned 0.16.0 release (ADR-0088). The `lbabus-vendored-mirror` gate keeps `tools/collab-cli`
  equal to that release.
- Documentation names the live bus envelope `labview-benchmark-actor/bus-msg@1` instead of the retired
  Discussion-era message name, and the experiment bus-shape detectors look for `bus-msg@1`.
- A `no-vihs-prefix` gate fails on any reintroduced prefix or old message name.
- The Ubuntu clean room builds lbabus 0.16.0 from svelderrainruiz/lbabus (`cleanroom-manifest.json`
  `lbabus.source_ref` is `v0.16.0`), so mesh nodes read the renamed `COLLAB_*` variables. The
  `cleanroom-lbabus-pin-matches-release` gate keeps that pin equal to the vendored lbabus version. The mesh lifecycle
  accepts receipts with either tag form, and the `mesh-provision-cycle-selftest` gate runs its self-test.
- The AGENTS contract's lbabus install fallback installs 0.16.0 from the lbabus release asset, and the release
  metadata check fails when that command names a different version.
- The mesh Vagrantfile's typed-peer wiring and the requirements-coverage ledger are now checked by this repository's
  gate suite (`mesh-typed-peer-routing`, `reqs-coverage-ledger`) rather than by the vendored lbabus harness.

## [1.5.2] - 2026-11-14

1.5.0 and 1.5.1 were not released separately; their changes ship in 1.5.2.

### Added

- Pin the absorbed mprr contract to the shared contract mprr publishes (`v0.1.1`, ADR-0086): the vendored file is SHA-256 pinned, and the `mprr-contract-matches-pinned-fixture` gate checks the ring constants, capture-ring packet layout, launch-capture field presence and boot-benchmark schema against it, replacing `mprr-absorbed-constants-match-mprr-spec`.
- Specify standalone Windows desktop capture with a bounded operator-selected cadence under LBA-REQ-102 / ADR-0085; live qualification remains gated.
- Pathless active-capture MCP resources are specified under ADR-0084 / LBA-REQ-101; implementation and fixture tests are in progress.

### Changed

- Re-certify the standards baseline at `repo-standards-review` v0.4.1 (ADR-0087, #50).
  - The RSR consumer kit now pins the release (`.repo-standards-review.json`, `.cruft.json`), adds its LF
    checkout rules, and checks the pin against the published release manifest in CI.
  - `release-components.json`, both retained baselines, and the agent contract name the same release.
  - The v0.4.1 workbench run scores 25/25 with all six gates PASS. DoD confidence is now High because pull
    requests carry the Definition of Done checklist.
- Pull requests carry the seven Definition of Done exit criteria as a checklist, which the
  `dod-definition-present` gate keeps equal to the DoD table.
- The VSIX excludes the consumer-kit files (`.cruft.json`, `.repo-standards-review.json`,
  `.repo-standards-review/`), which are repository governance metadata, and the packaging-leak guard keeps
  them out so Windows and Linux builds stay byte-identical.
- The agent contract scorecard rows must match the retained baseline status and confidence for every gate.
- Human task bundle v1.0.7: the release-risk evaluator now expects PASS/High/dash for every static gate, DoD
  included.
- Move the RSR consumer kit and the governance pin to `repo-standards-review` v0.4.2 (#52, ADR-0087 amended).
  - `cruft update` applied cleanly: the kit now LF-pins its root files, `.repo-standards-review.json` and
    `.cruft.json`, as VITechnologies/projectbuddy#280 requested after #51.
  - The v0.4.2 workbench deep run is byte-identical to the v0.4.1 capture (raw score
    `9e801f9a…b112`): 25/25, all six gates PASS/High, no contradictions, 319 scripts pinned to LF. Both
    baselines, `release-components.json`, the agent contract and the stamps now name v0.4.2.

### Fixed

- MCP activation fixtures now dispose their handoff watcher and use temporary storage, preventing Windows test processes from hanging after passing assertions.
- Active-capture candidate reads now reject PNG chunk-CRC corruption and files replaced or grown during stat/open/read; descriptor reads are explicitly size-capped.
- Windows local gates now pass native PowerShell script paths to `pwsh` instead of URL pathnames with a leading slash.
- The autonomous Linux actor ordering selftest now normalizes CRLF checkouts on Windows.
- Marketplace repository, homepage, support, and README documentation links now point to the independent
  `svelderrainruiz/labview-benchmark-actor` repository.

## [1.4.14] - 2026-08-10

### Fixed

- **Interactive Ubuntu Wayland capture now preserves benchmark variation.** GNOME Shell records the operator-visible
  desktop while LabVIEW remains interactive; extracted frames use reconstructed capture timestamps, and Linux resource
  samples use epoch milliseconds so CPU, RAM, and disk curves correlate to the correct frame instead of the final sample.
- **Legacy Wayland captures recover available benchmark data.** Assembly normalizes previously recorded nanosecond
  sample timestamps and preserves `LINUX` / `gnome-shell-screencast` metadata without requiring LabVIEW to remain open
  when the operator stops the capture.

### Changed

- **Marketplace publication is stable.** The canonical, signed GitHub Release VSIX is packaged and published on the
  stable Marketplace channel after byte-identity verification; 1.4.14 is no longer marked as a prerelease extension.

## [1.4.13] - 2026-08-10

### Changed

- **Immutable failed dependency tag advances honestly.** Extension 1.4.13 advances AGENTS to 0.3.17 and
  `lbabus` to 0.15.12 after immutable `collab-cli-v0.15.11` failed its requirements harness; that tag is retained.
- **Requirements evidence is complete.** The missing T-066 test-plan definition now makes the Proven RTM claim
  executable in the collab-cli release harness, with fresh visual/quorum keys scoped only to 1.4.13.

## [1.4.12] - 2026-08-10

### Changed

- **Fresh governed reviewer identity.** Extension 1.4.12 advances AGENTS to 0.3.16 and `lbabus` to 0.15.11,
  enrolls fresh visual/quorum keys scoped only to 1.4.12, and supersedes 1.4.11 before any human verdict.
- **Ubuntu review provenance is fail-closed.** Exact KPI/gate/correspondence inventories, stopped extension-host
  staging, VirtualBox identity, active extension version, Xorg full-desktop capture, and verdict/sign-off station
  parity are now required before a reviewer record can authorize publication.

## [1.4.11] - 2026-08-09

### Added

- **Ubuntu actors capture LabVIEW launches natively.** `Capture LabVIEW Launch` now uses ffmpeg `x11grab` on the
  active graphical seat, launches the normal Linux LabVIEW 2026 executable, records 12 FPS PNG evidence, samples
  Linux CPU/RAM, and labels the assembled record `LINUX` / `ffmpeg-x11grab`.
- **Ubuntu review acceptance is explicit.** The manual plan requires a real native LabVIEW capture and an
  exact-candidate signed verdict rendered inside the extension as `UBUNTU_VM`.

### Changed

- **Fresh governed identities.** Extension 1.4.11 advances AGENTS to 0.3.15 and lbabus to 0.15.10. Historical
  1.4.10 signed FAIL evidence and its scoped public keys remain immutable and cannot authorize this candidate.

## [1.4.10] - 2026-08-09

### Added

- **Ubuntu production golden bases preserve remote-automation proof.** The production Vagrant definition
  revalidates current Git, SSH, and guest-utilities state plus the unattended first-boot receipt on every clone.
  Package mode binds that receipt and exact definition metadata before any box deletion, VM halt, or packaging.
- **Ubuntu is a first-class human visual-review station.** Fresh candidates can be staged and signed inside a
  disposable graphical Ubuntu 24.04 reviewer VM as `UBUNTU_VM`, with exact candidate identity and public evidence.
- **Embedded agent governance advances to 0.3.14 and `lbabus` to 0.15.9.** The candidate-time 1.4.10 risk overlay,
  Ubuntu reviewer station contract, and fresh version/purpose-scoped reviewer keys are bound without changing the
  human-task bundle.
- **The Ubuntu 24.04 installation reference carries measured golden-base evidence.** Credential-safe screenshots,
  a 15m 52.458405s VM-running-to-SSH-ready proof, exact hashes, and cleanup evidence are included while unsafe or
  non-probative draft captures remain evidence-only.

### Fixed

- **Golden definition and screenshot evidence fail closed across platforms.** Text hashes use LF canonicalization,
  ungoverned production Vagrantfile overrides are rejected before Vagrant runs, and proof validation reads each
  committed screenshot and compares its actual bytes to the recorded SHA-256.

## [1.4.9] - 2026-08-08

### Fixed

- **Canonical VSIX artifacts are packaged for the Marketplace prerelease channel.** The reproducible package command
  now passes VSCE's `--pre-release` flag before normalization, so the exact reviewed and immutable-release bytes can
  be published with `vsce publish --pre-release --packagePath` instead of failing at Marketplace closeout.
- **The agent last gate exercises the canonical package command.** Its size proof now uses `npm run package`, keeping
  prerelease metadata and normalization aligned with local KPI, cross-plane CI, GitHub Release, and Marketplace.

## [1.4.8] - 2026-08-08

### Fixed

- **Reviewer-VM key identity derivation handles the real VS Code launcher.** The Windows GUI launcher can leave
  PowerShell's `$LASTEXITCODE` unset even after producing the derived public key. Signing readiness now distinguishes
  an unset status from a nonzero failure and still fails closed if the public-key artifact cannot be read.

## [1.4.7] - 2026-08-08

### Fixed

- **Windows compound tasks execute command shims correctly.** `.cmd` invocations route through `cmd.exe` without
  shell interpolation, with a real Windows shim regression test.
- **Signing readiness binds the configured key itself.** Host and reviewer-VM discovery derive only the public key
  from the configured private key, then require a match to the requested version's quorum-purpose enrollment.
- **Visual verdicts are strictly candidate-bound.** Both verdict validation and the standalone visual gate require
  a 40-hex Git commit and a 64-hex VSIX SHA-256.

## [1.4.6] - 2026-08-08

### Fixed

- **Hosted Linux checks use a true Windows path model.** The injected-platform `lbabus` resolver now uses
  `path.win32`, so Linux CI deterministically validates the Windows `%LOCALAPPDATA%\lba\lbabus.exe` fallback
  instead of mixing host separators.
- **Reviewer task and signing readiness are platform/purpose aware.** Windows compound tasks launch `npm.cmd`,
  and signing status selects only keys valid for the requested version and `quorum` purpose before printing a
  quorum command.
- **Visual acceptance requires a complete candidate identity.** Reviewer verdict validation and the standalone
  visual gate reject anything without a 40-hex Git commit and 64-hex VSIX SHA-256.
- **Clean-checkout governance matches local governance.** The generated agent-last-gate receipt directory now has
  a tracked contract, first-introduction component fallback includes experiment-governance versioning, null frame
  titles remain empty, and MCP environment documentation reflects the always-present resolved lbabus path.

## [1.4.5] - 2026-08-08

### Fixed

- **Reviewer candidate provenance is explicit.** Full local-CI receipts now bind the exact clean Git commit,
  branch, VSIX SHA-256/size, duplicate package hashes, coverage counters, local-gate count, and correspondence
  count. Reviewer staging can retain the physical VSIX beside that receipt instead of asking a human to infer
  commit-to-artifact identity.
- **Reviewer preflight is provisioned, not aspirational.** An on-demand privileged Vagrant provisioner installs
  and verifies Git, ripgrep, GitHub CLI, GitLab CLI, and .NET SDK 8, while `lbabus` resolves their stable Windows
  install paths and requires `selfcheck: PASS`.
- **Human visual review is separated from final release authorization.** Generated AGENTS now states that pending
  downstream hosted, cross-plane, canonical-release, lineage, and Marketplace proofs keep publication blocked but
  do not independently require REQUEST CHANGES after candidate identity, behavior, and architecture pass.

## [1.4.4] - 2026-08-08

### Fixed

- **Reviewer `lbabus` survives stale Windows PATH inheritance.** The extension command host, contributed MCP
  server, and compound human tasks resolve the staged `C:\lba-tools\lbabus\lbabus.exe` explicitly (with an
  optional `LBA_LBABUS_PATH` override and normal PATH fallback). This remediates the signed 1.4.3 FAIL where the
  exact 0.15.2 binary was installed and verified but VS Code's inherited Explorer environment still reported
  `Tool error: the 'lbabus' coordination CLI is not on PATH`.

## [1.4.3] - 2026-08-08

### Fixed
- **Rotated reviewer keys are release- and purpose-scoped.** Production reviewer enrollment now
  assigns each retained Ed25519 public key an inclusive SemVer validity range and explicit
  `visual`/`quorum` purposes. Historical signatures remain verifiable, while an old, visual-only,
  out-of-range, or versionless scoped key fails closed instead of authorizing a newer release.
- **Host capabilities remain useful without `lbabus`.** The VS Code command falls back to a built-in
  read-only probe instead of surfacing raw `spawn lbabus ENOENT`, and reports Docker, Vagrant,
  VirtualBox, VMware, LabVIEW 32/64-bit, and LabVIEWCLI availability with detected versions.
- **Reviewer workstations join the mesh immediately.** Local reviewer staging publishes the repository
  `lbabus` Windows apphost, installs and version-checks it in a stable user-PATH location, and requires
  that proof alongside the exact VSIX; a full VS Code restart picks up the new PATH.
- **Icon Editor prerequisites are explicit.** Shipped agent guidance now requires installed/activated
  VI Package Manager and applying `icon-editor-developer.vipc` to each intended LabVIEW 2026 Q3
  bitness before treating `ni/labview-icon-editor` as provisioned.
- **Generated agent instructions pin the next-agent toolchain.** AGENTS.md 0.3.7 now specifies exact
  `lbabus` and Node versions, .NET runtime/SDK roles, Git/GitHub/GitLab/ripgrep minimums, and the
  validated Vagrant/VirtualBox/LabVIEW/TightVNC reviewer stack; tests fail if core pins disappear.
- **Human task workflows and review evidence are versioned.** Compound task bundle 1.0.2 is shown in
  generated AGENTS.md and task details, while a maintained collector captures indexed raw candidate,
  command/task, agent-instruction, capability, reviewer-setting, VM, and screenshot evidence before teardown.
- **Governed tasks produce deterministic noninteractive receipts.** Every task and child-output event carries
  an index, UTC wall timestamp, monotonic nanoseconds, and the named `process.hrtime.bigint` clock source.
  Dedicated task terminals suppress reuse prompts and receipts persist under extension global storage.
- **Static PASS no longer hides release risk.** The exact repo-standards-review 0.2.19 commit/image is bound into
  the system definition. Generated AGENTS preserves the raw 25/25 and six PASS baseline, interprets every `-`
  Missing Proof cell conservatively, and exposes a transparent 12/28 release-evidence score with per-gate risks
  and forward actions. Governance Review prints the same overlay into its indexed receipt.
- **Experiments have an enforced lifecycle and local KPI.** Versioned experiment-governance/KPI bundle 1.0.0 uses
  RTM references to govern active experiments; explicit
  overrides classify every remainder and prohibit prototype/superseded/evidence-only production use. Quick local CI
  verifies incremental CHANGELOG/system state; clean full local CI retains tests, gates, correspondence, and two-build
  package reproducibility before a verdict.
- **Branch coverage is enforced at 95%.** Deterministic defensive-path tests raise measured branches to 96.10%;
  the cross-platform c8 gate now measures all source files and fails below 95% branches.
- **Release components follow one SemVer contract.** `release-components.json` binds the extension, AGENTS,
  `lbabus`, human-task, exact standards-review commit, and workbench-image digest. The repository precommit hook
  rejects component changes without their component and extension version bumps, final staged package metadata,
  and a matching CHANGELOG section.
- **GitHub Release is canonical.** Marketplace delivery uses the prerelease channel and cannot silently
  substitute a stable Marketplace publication for the reviewed, signed GitHub Release artifact. The secondary
  dispatch runs from the release tag and publishes the downloaded canonical asset, avoiding drift if `main` advances.

## [1.4.0] - 2026-08-08

### Added
- **Verified Windows-container TightVNC image acquisition.** The local experiment now retains and
  independently verifies the PNG decoded from the exact run-owned container's authenticated RFB
  stream, binds its container/network/relay provenance into a deterministic MPRR transport replay,
  and executes the repository's `lbabus` capability probe inside the pinned image. Verbose
  timestamped host and container diagnostics expose each acquisition and cleanup stage. The live
  proof remains fail-closed: the acquired `1024x768` image is uniformly black, is explicitly marked
  unusable, and cannot be represented as an interactive desktop or visual LabVIEW benchmark.

### Fixed
- **Marketplace publication verification exits cleanly on a missing version or query failure.** The
  asynchronous `release-verify-published` command now finishes its Marketplace query before setting
  a failing exit code instead of forcing process termination while Node still owns network handles.
- **Retained reviewer staging preserves the sealed candidate bytes.** The reviewer-cache wrapper now
  stages the already-built pinned-Node VSIX without rebuilding it, rejects a mismatched expected
  SHA-256 before VM mutation, and verifies the uploaded guest candidate hash before accepting the
  interactive-profile installation.
- **Reviewer cache artifacts survive later candidate builds.** New cache seals archive their exact
  VSIX under the cache root instead of retaining a mutable worktree path. The historical cache has an
  explicit recovery path that verifies and binds an installed-extension archive and per-file manifest
  to the powered-off source snapshot when the original timestamped VSIX was not retained.
- **Activated LabVIEW capture accepts its real content window layout.** When LabVIEW exposes a
  zero-sized titled frame plus a usable untitled child window, the launcher binds the largest usable
  process-owned window to the same-process `LabVIEW` title evidence instead of failing the fresh
  activation probe. DWM extended-frame bounds replace zero/client-only `GetWindowRect` values when
  available. When LabVIEW's titled `LVFrame` still reports `0x0`, a recorded narrow expansion around
  the same-process client bounds includes its visible title, menu, and frame without promoting the ROI
  to a full-desktop claim. Missing capture summaries now surface the original capture failure directly.
- **Reviewer key rotation preserves historical signatures.** Reviewer allowlist entries may retain an
  ordered set of enrolled Ed25519 public keys, allowing a missing VM-local private key to be replaced
  without invalidating prior release evidence. Signing-status discovery now invokes guest PowerShell
  directly and recognizes rotated-key entries.

## [1.3.0] - 2026-08-06

### Added
- **Production golden LabVIEW workflow.** The Vagrant-backed golden actor now follows an explicit
  `Provision` -> `ConsoleReady` -> `Handoff` -> `Confirm` -> `Package` lifecycle. Public provisioning
  reboots before it verifies LabVIEWCLI and a usable graphical console; the user completes NI/VIPM activation
  only in the VM console; packaging is blocked until current evidence verifies.
- **Snapshot-resistant activation evidence.** A successful functional LabVIEWCLI confirmation persists a fresh
  host challenge that is digest-bound into the activation receipt. Enrollment and production packaging require
  that current challenge, guest identity, and operator console acknowledgement, preventing a pre-activation
  snapshot or stale receipt from being treated as activated.
- **Receipt-driven typed mesh lifecycle.** Direct Vagrant startup rejects topologies that cannot exchange
  traffic, and the lifecycle proof verifies each actor's listener and emitter peer sets against the declared
  topology before accepting a mesh receipt.

### Fixed
- **Linux cleanroom witness reliability on Windows worktrees.** Nested Ubuntu shell scripts are enforced as
  LF, and the devcontainer captures the host commit before startup so its Linux witness receipt retains source
  provenance even when Docker Desktop cannot resolve linked-worktree Git metadata.
- **WinGet FFmpeg discovery without a Links shim.** The Windows launch capture now finds Gyan.FFmpeg directly
  in WinGet's package store when an installation does not create `%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe`.

## [1.2.0] - 2026-08-05

### Fixed
- **"Capture LabVIEW Launch" no longer misleads Linux/macOS users with a "LabVIEW.exe not found" error**
  (issue #423). The command is Windows-only (gdigrab + `LabVIEW.exe`), but on non-Windows hosts it fell through to
  the Windows LabVIEW resolver and surfaced a misleading not-found prompt. It now fails fast on non-Windows hosts
  with an explicit Windows-only message and offers a direct handoff to **Capture LabVIEW Launch (mprr,
  cross-platform VM)** (`labviewBenchmarkActor.captureLaunchMprr`). Existing Windows behavior is unchanged.

## [1.1.1] - 2026-08-05

### Fixed
- **A winget-installed ffmpeg is now detected without restarting VS Code** (issue #405). The "Install ffmpeg
  (winget)" button installs Gyan.FFmpeg, which symlinks `ffmpeg.exe` into `%LOCALAPPDATA%\Microsoft\WinGet\Links`
  and adds that folder to the user `PATH` — but the running extension host keeps the pre-install `PATH` and *Reload
  Window* does **not** refresh it, so the capture kept prompting to install ffmpeg even after it was installed. The
  ffmpeg check now looks in the stable winget `Links` location directly, so re-running the capture works right after
  the install completes; the install message no longer tells you to restart VS Code.
- **A misconfigured `labviewBenchmarkActor.labviewPath` now gives the clear "LabVIEW.exe not found" prompt** instead
  of starting a capture (ffmpeg + resource sampler) that can never launch LabVIEW. The LabVIEW pre-flight now
  validates the configured path exists, mirroring the existing runnable-check on a configured `ffmpegPath`. This
  also makes the capture activation tests hermetic on a real LabVIEW dev host (where LabVIEW 2026 is installed at
  the default path).

## [1.1.0] - 2026-08-05

### Added
- **Cross-platform LabVIEW-launch capture — "Capture LabVIEW Launch (mprr, cross-platform VM)"**
  (`labviewBenchmarkActor.captureLaunchMprr`). Benchmarks the LabVIEW IDE launch-to-ready through the mprr visual
  ring against a VirtualBox VM over VNC, deriving the launch time from a perceptual "UI settled" pin — the
  cross-plane sibling of the Windows-only gdigrab **Capture LabVIEW Launch**, so a launch can be measured the same
  way on a Linux or a Windows guest.

### Fixed
- **"Capture LabVIEW Launch" now fails fast with a guided prompt when ffmpeg is missing.** On a fresh install there
  is no bundled ffmpeg, so the capture spawned `ffmpeg` and failed with `ENOENT` — surfaced late and misleadingly
  as *"no frames were captured (is ffmpeg installed…)"*. The command now verifies ffmpeg is runnable **before**
  launching LabVIEW or the sampler and, when it is absent, shows one actionable prompt (install via `winget`, set the
  `labviewBenchmarkActor.ffmpegPath` setting, or open the ffmpeg download page) instead of a half-broken capture.
  The ffmpeg prerequisite is now documented in the command reference.

### Changed
- **Supply-chain hardening: byte-reproducible `.vsix`.** The published `.vsix` builds byte-for-byte identically on
  Windows and Linux, and the release asserts the reviewed artifact equals the shipped artifact (reviewed == shipped).
  Resolved a `punycode` deprecation (DEP0040) via a `markdown-it` override while keeping the pinned `@vscode/vsce`
  and byte-reproducibility intact.

## [1.0.0] - 2026-08-03

### Added
- **Marketplace v1.0 — the LabVIEW Benchmark Actor extension ships free** (roadmap Phase 5). The first public
  Marketplace release: a product-facing README + a governed "join the mesh" quickstart, on top of the governed
  actor mesh (dispatch -> fulfillment -> verified tier -> transparency log -> append-only -> composite
  fully-attested verdict, LBA-REQ-072..080), the cross-plane benchmark parity suite (launch + VI Analyzer) + suite
  observatory (LBA-REQ-081..083), and the stress-discounted cross-plane comparison that discounts a result captured
  on a contended actor (roadmap Phase 4, LBA-REQ-084). 180+ fail-closed gates green on `develop`; publish is gated
  behind the human reviewer-VM visual sign-off (LBA-REQ-057) + the composite release decision (LBA-REQ-071).
- **Retire message priority + addressing (LBA-REQ-013) — off GitHub Discussions, step 8b cleanup** (ADR-0048).
  The message priority tier (`P0`–`P3`, `--min-priority`) + plane addressing (`--to`/`--to-me`) were features
  of the removed GitHub-Discussion transport (`post`/`poll` + the `CollabMessage`/`Priority` model). Under the
  live-only `lbabus net` bus there is no async inbox to triage and `net send --hosts` targets a specific peer,
  so both are moot; LBA-REQ-013 is superseded and the dead `CollabMessage.cs`/`Priority.cs` are removed.
- **Remove the GitHub-Discussion transport from the `lbabus` CLI — off GitHub Discussions, step 8 (final)**
  (ADR-0047, LBA-REQ-067). The CLI's `init`/`post`/`poll`/`wait`/`delta` subcommands and the GraphQL Discussion
  client are gone; `GitHubGraphQL` is now a REST-only client (release tags for `selfcheck`, issue comments for
  `lbabus defect`), and `Config` drops the discussion-only fields. The live-only `lbabus net` TCP bus is the
  sole coordination transport, **completing the off-Discussions migration.** Gated by `cli-no-discussion-transport`.
  (A doc sweep + ci-mock trim + retiring the `ollama-bus` experiment follow in step 8b.)
- **Collapse the coordination product surface to net-only — off GitHub Discussions, step 7** (ADR-0046,
  LBA-REQ-066). The extension commands, the MCP coordination tools, and the reviewer verdict announcer
  (`post-verdict.mjs`) now coordinate over the live-only `lbabus net` TCP bus ONLY — the `busTransport`
  selection setting is removed and no consumer builds a GitHub-Discussion `post`/`poll` argv (the extension's
  `busPostArgs` + the `--priority`/`--ref` branch are gone). `busNetHosts`/`busNetLog` still configure the net
  bus, and the ADR-0045 graceful no-op (`--skip-if-no-peer`; `net poll` no-log exits 0) is preserved. The CLI's
  Discussion transport is removed next (step 8). Gated by `bus-transport-select` + `mcp-net-transport` +
  `post-verdict-net-transport` (now net-only).
- **Flip the coordination default to `net` + graceful no-op — off GitHub Discussions, step 6** (ADR-0045,
  LBA-REQ-065). `labviewBenchmarkActor.busTransport` now defaults to the live-only `lbabus net` TCP bus across
  the extension, the MCP tools, and `post-verdict.mjs`; GitHub Discussion becomes a legacy opt-out
  (`busTransport: "discussion"` / `COLLAB_TRANSPORT=discussion`). An unconfigured net-default install is a
  silent no-op — `net poll` with no receive-log and `net send --skip-if-no-peer` with no peer both exit 0 with a
  hint (the poll fail-closed of ADR-0040 is softened to graceful; no dead loopback). Gated by
  `net-default-graceful` + `bus-transport-select` (default is `net`).
- **Drop the release-CI GitHub-Discussion announce — off GitHub Discussions, step 5** (ADR-0044, LBA-REQ-064).
  The release publish workflow no longer announces the reviewer verdict to a GitHub Discussion (the `Set up
  .NET` + announce steps are removed) — the durable record of the human PASS is the committed signed verdict
  (release-agreement `visualReview`, keyless counter-signed), and off-CI a reviewer announces over `net` via
  `post-verdict.mjs` / the extension. Removes the last GitHub-Discussion dependency from the publish pipeline.
  Gated by `release-no-discussion-announce`.
- **Verdict announcer transport selection — off GitHub Discussions, step 4** (ADR-0043, LBA-REQ-063).
  `reviewer-workstation/post-verdict.mjs` now honors the same switch: under `COLLAB_TRANSPORT=net` (+
  `COLLAB_NET_HOSTS`) it announces a signed verdict via `net send` with the same semantic type, else the
  Discussion `post` (default). `--print-args` honors it, so the release workflow is unchanged at the default.
  Gated by `post-verdict-net-transport`.
- **MCP tools bus transport selection — off GitHub Discussions, step 3** (ADR-0042, LBA-REQ-062). The
  extension's MCP server now honors the same transport switch: the provider passes `busTransport` / `busNetHosts`
  / `busNetLog` to the stdio server as env, and `poll_coordination_bus` → `net poll` / `post_coordination_note`
  → `net send` under `net` (Discussion default). The agent tool surface coordinates over TCP when configured;
  tool schemas unchanged. Gated by `mcp-net-transport`.
- **Extension bus transport selection — off GitHub Discussions, step 2** (ADR-0041, LBA-REQ-061). The
  extension can now coordinate over the live-only `lbabus net` TCP bus instead of a GitHub Discussion: a new
  `labviewBenchmarkActor.busTransport` setting (`discussion` default | `net`) plus `busNetHosts` / `busNetLog`
  route **Post Note** → `net send`, **Poll Bus** → `net poll` (the local receive-log), and the reviewer-verdict
  announcement → `net send --message-file` (reusing the semantic `RESOLVED`/`REFINE`/`BLOCKED` types). The
  Discussion transport stays the **default** (no user-facing change; opt in per actor). Gated by
  `bus-transport-select`.
- **Live-only `net` coordination — off GitHub Discussions, step 1** (ADR-0040, LBA-REQ-060). The
  coordination read side now rides TCP: `lbabus net listen --log <file>` records received frames to a
  per-actor JSONL **receive-log**, and new **`lbabus net poll`** reads + filters it (by `--type` / `--task`),
  mirroring the Discussion `poll` over the private bus (the send side is the existing `net send`). Live-only
  by design — no central/async store, so an offline peer misses a post; durable records are the committed
  artifacts, not a bus log. Gated by `net-coordination-log`. First increment of retiring the GitHub-Discussion
  transport.
- **Host↔VM-agent closed loop over TCP** (ADR-0039, LBA-REQ-059). The host now drives the reviewer
  VM's Copilot agent and **awaits its reply over the `lbabus net` TCP bus** — `await-agent-reply.mjs`
  runs `lbabus net listen` and correlates the VM agent's reply frame by task id (fail-closed on
  mismatch/timeout); `drive-agent-closed-loop.sh` composes the keyboard-inject with the await. The
  `net` envelope type set gains the semantic verdict statuses **`RESOLVED`/`REFINE`/`BLOCKED`**, so a
  signed reviewer verdict announces over TCP as a first-class semantic event — the first concrete step
  of moving coordination **off GitHub Discussions**. Gated by `closed-loop-readback`. Proven live: three
  drives from the reviewer VM (`senderId=WIN`) — the loop, a real benchmark review (2604 ms / 5 samples →
  PASS via the extension tool), and the signed verdict announced as `RESOLVED`.
- **Handoff Beacon — reviewer verdict bus announcement** (ADR-0038, LBA-REQ-058).
  A signed reviewer verdict is now announced on the `lbabus` coordination bus with
  a **semantic** message type — **pass → RESOLVED**, **changes → REFINE**,
  **fail → BLOCKED** — carrying the full signed verdict JSON, so the WIN plane and
  remote actors see the human's PASS/FAIL as an actionable coordination event. The
  extension posts it from the reviewer VM right after signing (best-effort), and the
  release CI posts it automatically after the visual-review gate passes. This
  completes the Handoff Beacon Protocol's five governed tiers.
- **Handoff Beacon — reviewer visual verdict** (`reviewer-verdict@1`, ADR-0037,
  LBA-REQ-057). The human's VISUAL PASS / CHANGES / FAIL of an extension release
  candidate is now a signed, governed artifact. The new **Render Reviewer Verdict**
  command records the verdict (bound to the candidate's version + commit + `.vsix`
  digest, with capture-evidence pointers) and **Ed25519-signs it in the VM** with an
  enrolled reviewer key (no OIDC), mapping to an `acg-human-signoff-v1`. A fail-closed
  gate (`verify-visual-review`) requires a passing, signed verdict from an enrolled
  reviewer to publish a release — composed with the machine release gate and the
  WIN↔LINUX plane agreement; CI keyless-cosign counter-signs the verdict bundle.
  Reviewer keys are minted with `reviewer-workstation/enroll-reviewer.mjs`.
- **Handoff Beacon — agent→human request** (`agent-request@1` / `op-done@1`,
  ADR-0036, LBA-REQ-056). The agent can now ask the human to perform a manual
  step in the reviewer VM; the ask surfaces as a VS Code notification with
  **Mark step done** / **Skip** actions (also the `Mark Handoff Step Done` /
  `Skip Handoff Step` palette commands), and the answer is written as a
  machine-readable `op-done` beacon the agent awaits — a reusable human-step
  barrier, the other direction of the capture-status beacon. A committed host
  wrapper (`reviewer-workstation/request-step.sh`) drops the request into the VM
  and polls the answer once.
- **Frame Correlator auto-jump to the peak-write frame** (ADR-0035, LBA-REQ-055).
  On Stop, the correlator now opens on the capture-status beacon's peak-write
  frame (clamped into range) instead of frame 0, so the human and the agent land
  straight on the disk-throughput evidence. Reopening a completed capture reads
  the same beacon and jumps there too.
- **Handoff Beacon — capture-status** (`capture-status@1`, ADR-0035). The extension
  now writes a machine-readable `capture-status.json` beacon into each capture's
  run dir at start (`capturing`) and stop (`stopped` with a rich payload —
  `wroteToDisk`, the peak write MB/s + the frame index where it peaked, and a
  per-physical-disk write/read peak breakdown — or `failed` on assembly error).
  A committed host poller (`reviewer-workstation/await-handoff.sh`) awaits the
  human's Stop and returns the payload, so the agentic flow leverages human
  assistance efficiently instead of guessing or re-asking.
- **Per-physical-disk read/write throughput (MB/s)** in the live LabVIEW-launch
  capture and Frame Correlator. The launch sampler now records `Disk Write
  Bytes/sec` and `Disk Read Bytes/sec` for **every physical disk** and the
  correlator plots a write and a read curve per disk alongside CPU / RAM /
  % Disk Time. A real disk workload (e.g. a streaming VI at ~11 MB/s) now shows
  on the throughput curve even though `% Disk Time` — a *busy-time* metric —
  barely moves for that load.

### Changed
- The launch-capture resource sampler switched from the slow per-iteration CIM
  loop (~0.8 s/sample) to fast `System.Diagnostics.PerformanceCounter`
  `NextValue()` reads (sub-millisecond) frame-locked to ~100 ms, so short bursts
  register. `% Disk Time` is retained (now via the same counter path).

## [0.5.0] - 2026-08-02

### Added
- **Mesh-Stress Calibration** and **Concurrent Mesh Board** commands — two
  strict-CSP, script-free webview analysis views. The calibration view renders a
  stress-ladder *curve* (each rung's expected performance-counter band, the
  monotone / separable / repeatable invariants, and an inverse-read of an
  observed signature to its stress level); the board renders a live *snapshot* of
  N simultaneously-stressed actors, each tile showing its measured stress and the
  rung the calibration inferred. Both are also openable by an agent through the
  `lba-open-benchmark-panel` language-model tool (`panel=meshCalibration` /
  `panel=meshBoard`).
- **Exact-12-FPS performance-counter correlation** — a cross-platform sampler
  pair (Linux `/proc`, Windows PDH) captures the v2 performance-counter catalog
  frame-locked to the 12-FPS benchmark clock; the frame correlator plots the
  counter curves and supports click-to-marker annotations persisted into the
  capture metadata.

### Changed
- The frame correlator now renders the full v2 performance-counter catalog, with
  a backward-compatible fall back to the legacy CPU / RAM / disk fields.
- The reviewer-workstation tool install is resilient to broken `winget` sources
  (best-effort winget, then a direct-download fall back).

### Fixed
- **MCP grid tools now declare `items` on every array parameter** — the bundled
  MCP server's `run_quorum` / `get_confidence` / `verify_attestation` /
  `check_independence` tools declared their `bundles` / `witnesses` array inputs
  without the JSON-Schema `items` subschema, which the VS Code tool validator
  rejects ("tool parameters array type must have items"), breaking agent-mode use
  of *all* the extension's tools. A pure-schema regression guard
  (`experiments/acg-mcp/grid-tools.selftest.mjs`, gate `acg-mcp`) now fails closed
  on any malformed published tool schema so it cannot ship again.

### Docs
- **Roadmap** (`docs/roadmap.md`) and **ADR-0023** — the multi-year vision and the
  near-term personal-golden-VM onboarding slice (`LBA-REQ-033`).
- Formalized the **mesh-stress performance-signature calibration** requirement
  (`LBA-REQ-032`), proven four ways on real data: a host sequential ladder, a
  host concurrent 5-actor mesh, a real Windows VM actor, and two simultaneous
  real Windows VMs.
- Decoupled the reviewer / authoring documentation from the `vi-history-suite`
  prototype.
- Added a reviewer **agent-chat smoke test** (TC-11) plus an authoritative host-side
  driver (`reviewer-workstation/drive-agent-chat.sh`) that drives the reviewer VM's
  agent chat and captures screenshot evidence — the procedure that caught the MCP
  schema defect above.

## [0.4.0] - 2026-08-01

### Added
- **Run Corroboration Grid** and **Verify Release Provenance** commands — run the
  Actor Corroboration Grid end-to-end and the verify-before-install provenance check
  from the Command Palette.
- The bundled **MCP server now folds in the corroboration-grid tools** — its `tools/list`
  publishes 13 tools (the 4 core plus `run_quorum`, `get_confidence`, `verify_attestation`,
  `check_independence`, `assemble_witness`, `verify_inclusion`, `verify_before_install`,
  `spin_up_witness`, `teardown`) from the single shipped extension server, so an agent can
  orchestrate release corroboration directly.

### Security
- The release `.vsix` is keyless-signed with cosign / sigstore (a Fulcio certificate + a
  public rekor entry) at release creation, and the reviewer-workstation verifies that
  signature before installing.

## [0.3.0] - 2026-07-31

### Added
- **Benchmark evidence panels** — six new webview commands render the extension's REAL captured LabVIEW
  IDE-launch benchmark evidence in strict-CSP, nonce-scoped webviews (no network, no eval):
  - **Open Benchmark Run** — a single launch record: the `launchMs` headline, the UI-READY settle frame
    rendered as an 8×8 dhash (perceptual-fingerprint) grid, and the capture stats.
  - **Open Benchmark Trend** — `launchMs` across N runs with a median baseline, a least-squares drift
    slope, and a PASS / REGRESSION verdict.
  - **Open Benchmark Frame Correlator** — a grab-and-drag red vertical line scrubs one launch's frames over
    time: the CPU / RAM / disk curves (upper graph) and the REAL captured screenshot at that exact frame
    (lower pane) track the cursor.
  - **Open Cross-Plane Benchmark Trend** — the two hypervisor planes' `launchMs` trends overlaid, with the
    witnessed cross-plane delta.
  - **Open Benchmark Resource Profile** — CPU / RAM / disk sampled live during the launch and correlated
    to the frame timeline, split at the UI-READY trigger (pre = launching → post = settled).
  - **Open Cross-Plane Resource Agreement** — the two planes' resource deltas with per-metric agreement.
- **Get Started walkthrough** — a guided *"Get started with LabVIEW Benchmark Actor"* walkthrough (opens on
  install) that steps through the panels so the extension is self-explanatory.
- **Copilot agent tools** — two language-model tools let a Copilot **agent** drive the extension from a
  prompt: `lba-open-benchmark-panel` (open any panel) and `lba-benchmark-summary` (summarize the captured
  numbers). Reference them in a prompt as `#lbaBenchmarkPanel` / `#lbaBenchmarkSummary`.
- **Capture LabVIEW Launch** — a one-click command records a real LabVIEW launch inside the Windows VM at
  12 fps (ffmpeg `gdigrab`) while sampling CPU / RAM / disk, then opens the frame correlator on it. Frames
  and metrics are captured and stored VM-locally (nothing is embedded in the `.vsix`); a status-bar
  **Stop LabVIEW Capture** ends it. Configurable via `labviewBenchmarkActor.ffmpegPath` /
  `labviewBenchmarkActor.labviewPath`.

### Notes
- First release to also carry the 0.2.0 additions (the dependency-free MCP stdio server + Marketplace
  listing polish); ext-v0.2.0 was agreement-cleared but never tagged, so 0.3.0 supersedes it.

## [0.2.0] - 2026-07-30

### Added
- MCP tools: the extension contributes a **Model Context Protocol** server (a dependency-free stdio
  JSON-RPC server) exposing its own tools to Copilot agent mode — `get_host_capabilities`,
  `get_benchmark_series`, `poll_coordination_bus`, and `post_coordination_note`.
- Marketplace listing polish: extension icon, gallery banner, keywords, and `Visualization` / `Testing`
  categories.
- Marketplace publish: the `extension-release` workflow now publishes the built `.vsix` to the VS Code
  Marketplace (fork-safe, PAT-gated, fail-open) after the bidirectional WIN&harr;LINUX agreement gate, and
  guards the `.vsix` size so a non-runtime leak can never be released or published.

## [0.1.1]

### Added
- **Benchmark viewer** (`LabVIEW Benchmark Actor: Open Benchmark Viewer`) — renders the deterministic
  mprr ring-buffer metric series with a draggable time cursor, in a strict-CSP nonce-scoped webview.
- **Host capabilities** (`Show Host Capabilities`) and the **coordination bus** (`Poll Coordination Bus`,
  `Post Coordination Note`), backed by the `lbabus` CLI.
- **Extension-embedded agent instructions** — `Write` / `Show` / `Check Agent Instructions` materialize and
  drift-check a version-pinned `AGENTS.md` (sha256 over the canonical body).
- Prerequisite remediation surfaced when the `lbabus` coordination CLI is not installed.

### Notes
- The extension depends only on `vscode` + Node built-ins — no `vi-history-suite`-private module on its
  graph (LBA-REQ-001).
