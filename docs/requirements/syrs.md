# labview-benchmark-actor — System Requirements Specification

> Standards baseline: `repo-standards-review` v0.15.0. Requirements follow ISO/IEC/IEEE 29148 §5 (one
> `shall` per requirement, verifiable, traceable). The table has the sections of the `system` scope of
> `rsr/ecosystem-wiki-standard@8`. System requirement IDs are `LBA-SYS-REQ-NNN`. A row's CodeRef names the
> software requirements of the [SRS](./srs.md) that it allocates to the extension.

## Document Control

- System of interest: the LabVIEW Benchmark Actor system. It is made of the VS Code extension, the host it
  captures on (its RAM and its drives), the ffmpeg process it drives, the run folders it writes, and the
  tools that read a capture: Measurement Data Viewer for a person; wei05 and npTDMS for tools and agents.
  From 3.0.0 it also offers the DIAdem Reviewer Station to a DIAdem license holder (LBA-SYS-REQ-011).
- Version: draft 1, written on 2026-12-02 for
  labview-benchmark-actor-plugins/labview-benchmark-actor#3, on top of `develop` at `cfbc761`. On 2026-12-05
  LBA-SYS-REQ-011 was added for the operator's grant G25 (svelderrainruiz/ecosystem-ops#56).
- Owner: the operator.
- Status: Draft. Every row is `specified`. Tests prove the software requirements that LBA-SYS-REQ-001 to
  LBA-SYS-REQ-010 allocate. The software requirements of LBA-SYS-REQ-011, LBA-REQ-118 to LBA-REQ-121, are
  Planned and not built (ADR-0097, Proposed). LBA-SYS-REQ-012 and LBA-REQ-122 to LBA-REQ-125 are Proposed and
  not built (ADR-0098); ecosystem discussion #25 D16 approved the DETT profile for implementation only.
  LBA-SYS-REQ-013, LBA-REQ-126 and LBA-REQ-127 are Proposed and not built (ADR-0099).
- Location and publication: this file sits beside the SRS. The wiki generator
  (`.repo-standards-review/wiki_generate.py`) generates only the software and test scopes. Until it
  generates the system scope, the wiki publishes this file as one document page,
  `System-Requirements-Specification`, as `svelderrainruiz/ecosystem` does with its own SyRS.
- Coverage: this draft covers the chain from capture to review, and from 3.0.0 the entry to the DIAdem
  Reviewer Station for DIAdem license holders (G25). The SRS still states some system-level
  obligations (VMs, hosts, the coordination bus, reviewers, sign-off).
  labview-benchmark-actor-plugins/labview-benchmark-actor#6 moves them here.

## System Purpose

- Record what a LabVIEW launch or a desktop workload shows on screen on a drive that the operator chooses,
  without slowing the host it measures.
- Let a person review a capture in Measurement Data Viewer, and let tools and agents read the same capture
  from TDMS in the wei05 layout.
- From 3.0.0, let a DIAdem license holder review a capture, and the ecosystem's requirements snapshot, in the
  DIAdem Reviewer Station on their own machine (G25).

## System Scope

- In scope:
  - Capture Desktop and Capture LabVIEW Launch on Windows and on Linux X11. GNOME Wayland recordings have no
    RAM ring and no TDMS.
  - The capture storage root and its checks; the RAM ring and its admission.
  - The run folder: the PNG frames, `frames.jsonl`, `ring.json`, `tdms/` and `tdms.json`.
  - From 3.0.0 (proposed): optional Windows-only DETT recording around an opted-in LabVIEW workload after the
    launched LabVIEW process is ready; this does not measure cold startup.
  - From 3.0.0 (proposed): optional NI I/O Trace recording of the same workload interval beside DETT, through
    NI's I/O Trace VIs (ADR-0099).
  - The review of a capture's TDMS in Measurement Data Viewer 0.6.0, and its reading by wei05 `pull`.
  - From 3.0.0: the detection of a supported 64-bit DIAdem, the two DIAdem Reviewer Station commands, and the
    pinned station release and its check (ADR-0097).
- Out of scope:
  - The TDMS image layout itself. wei05 specifies it (`docs/formats/tdms-layout.md` in wei05); this system
    writes it.
  - Measurement Data Viewer itself, which Wovalab publishes. User Guide §3.3 pins the release that this
    system is checked against.
  - The ecosystem's requirements on TDMS readers, such as its first persona, which the ecosystem SyRS holds.
  - DIAdem and its license, which NI publishes and enforces, and the DIAdem Reviewer Station itself, which has
    its own repository, releases and requirements (DRS ADR-0016, ADR-0017).
  - The building of the ecosystem's requirements snapshot, which the ecosystem SyRS holds (SYS-REQ-067 to
    SYS-REQ-070).
- External environment: a Windows or Linux host with ffmpeg and VS Code, and a capture storage root on a
  local or USB drive. DETT-assisted tracing additionally needs a supported DETT build and an interactive,
  unlocked Windows desktop; I/O Trace recording also needs NI I/O Trace with its LabVIEW VIs and the LabVIEW
  CLI of the launched LabVIEW. For review, Measurement Data Viewer 0.6.0 with **Auto Update** off. For the DIAdem
  Reviewer Station, a Windows host with a 64-bit DIAdem release that the pinned station supports, licensed by
  its holder.

## Stakeholders and Operational Context

| Role | Need | Priority |
| --- | --- | --- |
| Operator | Capture to a drive he chooses, such as D:, without a slow drive slowing the capture or losing frames | M |
| Reviewer (a person) | Open a capture's frames in Measurement Data Viewer and see each frame's resolution | M |
| Tools and agents (wei05, npTDMS, Copilot reviewers, local personas) | Read the same frames from TDMS without a converter of their own | S |
| Maintainer | Every system requirement allocated to tested software requirements | M |
| DIAdem license holder | Open a capture and the ecosystem's requirements in the DIAdem Reviewer Station on their own machine, and see nothing of it without a supported DIAdem | M |

## Assumptions

- ffmpeg writes the capture's frames as a PNG stream to its standard output (`-f image2pipe -c:v png`).
- The free RAM that admission measures when a capture starts stays free for the capture. Other programs can
  take it later.

## Constraints

- Captured frames stay on the capturing host. A run result carries frame references, never image bytes
  (LBA-REQ-009).
- Frames reach RAM before the drive, in the mprr ring model (ADR-0005, `experiments/mprr-ring/`).
- No release gate needs DIAdem, and a DIAdem license holder's captures and the station's output stay on the
  holder's machine (ecosystem SYS-REQ-072, SYS-REQ-074).

## System Requirements

Verification methods: T (test), I (inspection), D (demonstration), A (analysis).

| ID | Requirement | Rationale | Fit Criterion | Verification | Source | Priority | TestID | TestArtifact | CodeRef | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| LBA-SYS-REQ-001 | The LBA system shall store every capture on the drive that the operator configures on the capturing host. | PNG frames and uncompressed TDMS (about 50 MB per 5760x2160 frame, about 180 GB per hour at one frame per second) do not fit on a system drive, so the operator records to a data drive such as D:. | With `labviewBenchmarkActor.captureStorageRoot` set to a folder on the chosen drive, 100% of the capture's run folder (`captures/run-<uuid>/`) is on that drive. | T: T-108. D: the operator's acceptance run on drive D: with the release (pending). | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (definition of done) | M | T-108 | `test/extension-activation.mjs` | [LBA-REQ-108](./srs.md#lba-req-108-captures-go-to-a-configured-drive-that-is-checked-first) | specified |
| LBA-SYS-REQ-002 | The LBA system shall refuse to start a capture whose storage root is missing, not writable or short of free space. | A drive that is unplugged, read-only or nearly full would otherwise fail the capture after LabVIEW or ffmpeg had started, and the run would be lost. | With the root missing, not writable or below `labviewBenchmarkActor.captureMinFreeGiB` (default 50) GiB free, the capture starts 0 processes, and its message names the root and the reason. | T: T-108. | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (slice 1) | M | T-108 | `test/extension-activation.mjs` | [LBA-REQ-108](./srs.md#lba-req-108-captures-go-to-a-configured-drive-that-is-checked-first) | specified |
| LBA-SYS-REQ-003 | The LBA system shall hold every captured frame in the capturing host's RAM before the frame reaches the drive. | Operator steer on #3: streaming goes to RAM first, because of mprr's zero-copy layer. A drive that pauses then costs ring space, not frames or frame times. | Every frame of a Windows or X11 capture has a short packet with its time (LBA-REQ-117) in `frames.jsonl`. A drive stall that the ring can hold loses 0 frames, and `ring.json` records the ring's peak use. | T: T-109. D: the operator's acceptance run (pending). | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (operator steer: RAM first) | M | T-109 | `test/extension-activation.mjs` | [LBA-REQ-109](./srs.md#lba-req-109-captures-stream-through-a-ram-ring-before-the-drive) | specified |
| LBA-SYS-REQ-004 | The LBA system shall start a capture only when the capturing host has the free RAM that the capture needs. | The ring is allocated in full when the capture starts. Without that RAM the host would page, and the capture would slow the workload it measures. | The capture starts 0 processes when free RAM is below twice `labviewBenchmarkActor.captureRingMiB` (default 256), plus 256 MiB when `labviewBenchmarkActor.captureTdms` is on. Its message names the RAM needed and the RAM free. While the capture runs, the frames on their way to TDMS need at most those 256 MiB, and a stream with no frame on its way holds none of it: `framesSkippedRam` in `tdms.json` counts the frames that would pass it, and a frame that alone needs more stops TDMS with a warning. | T: T-109, T-110. | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (operator steer: RAM) | M | T-109; T-110 | `test/extension-activation.mjs` | [LBA-REQ-109](./srs.md#lba-req-109-captures-stream-through-a-ram-ring-before-the-drive); [LBA-REQ-110](./srs.md#lba-req-110-captures-write-one-frame-per-second-as-tdms-for-measurement-data-viewer) | specified |
| LBA-SYS-REQ-005 | The LBA system shall keep every captured frame when the TDMS copy falls behind or stops. | The capture is the benchmark's evidence and the TDMS copy is for review, so the copy gives way. | A busy TDMS worker skips frames, which `framesSkippedBusy` in `tdms.json` counts, while the PNG capture keeps 100% of its frames. While PNG frames waiting for the drive fill at least 25% of the ring, TDMS skips frames (`framesSkippedBacklog`) and pauses its own drive writes until they catch up, and it never holds a ring slot. When TDMS stops (low space, an unsupported frame, a dead worker, a worker that cannot start), the PNG capture goes on and a warning names the reason, and a dead worker's series keep, with their `index.json`, 100% of the frames that a worker that finished would have kept. Stop waits at most 240 s for TDMS: 120 s for the worker to finish and exit, and 120 s to read or recover its series. | T: T-110. | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (slice 3) | M | T-110 | `test/capture-tdms.mjs`; `test/extension-activation.mjs` | [LBA-REQ-110](./srs.md#lba-req-110-captures-write-one-frame-per-second-as-tdms-for-measurement-data-viewer) | specified |
| LBA-SYS-REQ-006 | The LBA system shall give a person each capture's sampled frames as TDMS files that Measurement Data Viewer 0.6.0 opens. | The operator made Measurement Data Viewer (`wovalab.tdms-viewer`) release 0.6.0 the canonical tool for a person to review TDMS made from captures (User Guide §3.3, svelderrainruiz/labview-benchmark-actor#147). | Every `images-00001.tdms` that the Output channel names after Stop Capture opens in Measurement Data Viewer 0.6.0. Its tree lists one channel per second of that stream, and each channel holds the frame's pixels. | T: T-110 (the image segments are byte for byte what wei05 `build` writes). I: the Measurement Data Viewer 0.6.0 reader (commit `32b6302c`) read a synthetic capture's series. D: the operator opens his D: capture in Measurement Data Viewer 0.6.0 (pending). | operator directive (canonical viewer); labview-benchmark-actor-plugins/labview-benchmark-actor#3 | M | T-110 | `test/capture-tdms.mjs` | [LBA-REQ-110](./srs.md#lba-req-110-captures-write-one-frame-per-second-as-tdms-for-measurement-data-viewer) | specified |
| LBA-SYS-REQ-007 | The LBA system shall tell a viewer the resolution of each stream of frames before the viewer reads a frame of that stream. | Operator steer on #3: frames of different resolutions travel as separate streams, each with its own short-packet metadata header, so a viewer knows the incoming resolutions when its display depends on them. | For 100% of a capture's streams, a header that gives the width, height and pixel format comes before the stream's first frame: in `frames.jsonl`, and as the first segment of every TDMS split of the stream. Measurement Data Viewer 0.6.0 shows that header as `Width`, `Height` and `PixelFormat` on group `Images`. | T: T-111 (25 mutants each fail a check). I: npTDMS 1.14.0 and the Measurement Data Viewer 0.6.0 reader read the header of a synthetic two-stream capture. D: the operator's acceptance run (pending). | labview-benchmark-actor-plugins/labview-benchmark-actor#3 (operator steer: streams) | M | T-111 | `test/capture-tdms.mjs`; `test/extension-activation.mjs` | [LBA-REQ-111](./srs.md#lba-req-111-capture-frames-are-separated-into-streams-each-announced-by-a-short-header) | specified |
| LBA-SYS-REQ-008 | The LBA system shall write a capture's TDMS in the layout that wei05 reads. | wei05 specifies the ecosystem's TDMS image layout, which the ecosystem SyRS leaves to wei05. Tools, Copilot reviewers and local personas read captures through that layout. | wei05 `pull` reads 100% of the frames of every stream of a capture from the stream's `index.json`, and the pulled pixels equal the source frames. | T: T-110, T-111 (image segments byte for byte as wei05 `build` wrote them, kept in `test/fixtures/tdms/wei05-golden`). I: wei05 `pull` at `8ed336f` on a synthetic two-stream capture. | labview-benchmark-actor-plugins/labview-benchmark-actor#3; svelderrainruiz/wei05 `docs/formats/tdms-layout.md` (private; `test/fixtures/tdms/wei05-golden/README.md` describes the bytes) | S | T-110; T-111 | `test/capture-tdms.mjs` | [LBA-REQ-110](./srs.md#lba-req-110-captures-write-one-frame-per-second-as-tdms-for-measurement-data-viewer); [LBA-REQ-111](./srs.md#lba-req-111-capture-frames-are-separated-into-streams-each-announced-by-a-short-header) | specified |
| LBA-SYS-REQ-009 | The LBA system shall take as many frames of a LabVIEW-launch capture as the capturing host ingests, up to a maximum frame rate that the operator configures, and never add copies of a frame to reach that rate. | Operator steer on #8: the capture must not starve the host of the resources the benchmark measures, so its rate is what the host can ingest, capped by a maximum the operator can lower (default 12, at least 1, fractions such as 12.5 or 1.3). A copy of a frame costs the ring, the drive and TDMS and adds no information. | `labviewBenchmarkActor.captureMaxFps` takes any number of at least 1, with no upper limit (default 12), and refuses any other value before a process starts. A capture is never faster than its maximum, and 0 of the frames it writes are copies: in Windows Sandbox at a 30 fps maximum, with passthrough, the host grabbed 160 frames, ffmpeg wrote 159 with 0 copies and the capture achieved 15.85 fps, where the constant-rate default wrote 300 frames from 147 grabbed. `capture-meta.json` records the maximum, and the Output channel reports the achieved rate beside it. | T: T-112. D: Windows Sandbox measurement (`test/fixtures/capture-fps/sandbox-fps-probe.json`); the operator's acceptance run (pending). | labview-benchmark-actor-plugins/labview-benchmark-actor#8 (operator steer: maximum FPS) | M | T-112 | `test/capture-platform.mjs`; `test/extension-activation.mjs` | [LBA-REQ-112](./srs.md#lba-req-112-captures-take-as-many-frames-as-the-host-ingests-up-to-a-maximum-frame-rate) | specified |
| LBA-SYS-REQ-010 | The LBA system shall record, beside each capture's frames, how much of each NVIDIA GPU's dedicated memory is in use out of the card's total and the card's temperature as the NVIDIA driver reports it, and say which of these a GPU or its driver does not give. | Operator steer on #9: the GPU indicators are the dedicated GPU memory usage and the actual temperature of the card as the NVIDIA driver reports it, not the memory temperature. Memory used without the total cannot show how full the card is. | On a host whose driver reports them, 100% of a capture's GPU samples hold each GPU's temperature in °C and its dedicated memory used and total in MiB. A value the driver gives as `N/A` is recorded as missing, never as 0, and named per GPU in `gpu.json`; a driver that rejects the two fields leaves utilization, memory used and power in 100% of the samples, and `gpu.json` names the two fields and the driver's reason. The operator's laptop reading (NVIDIA RTX PRO 1000 Blackwell Generation Laptop GPU, driver 573.14: 43 °C, 0 of 8151 MiB) parses to exactly those values. | T: T-113. D: the operator's laptop reading (`test/fixtures/gpu-indicators/rtx-pro-1000-laptop.json`); the operator's acceptance run (pending). | labview-benchmark-actor-plugins/labview-benchmark-actor#9 (operator steer: GPU indicators) | M | T-113 | `test/correlated-capture.mjs`; `test/extension-activation.mjs` | [LBA-REQ-113](./srs.md#lba-req-113-captures-record-each-gpus-dedicated-memory-use-and-temperature) | specified |
| LBA-SYS-REQ-011 | The LBA system shall let a DIAdem license holder open a capture, and the ecosystem's requirements snapshot, in the DIAdem Reviewer Station on their own machine, and show nothing of the station on a machine without a supported 64-bit DIAdem. | G25: the operator's grant brings the DIAdem Reviewer Station (DRS) to DIAdem license holders through LBA 3.0.0, and lets a reviewer see each ecosystem repository's requirements status and API confidence level. DIAdem and the NI License Manager enforce the license, and the holder's data stays on the holder's machine. | On a machine with a 64-bit DIAdem release that the pinned DRS supports, both commands appear: one opens a capture in DIAdem VIEW with 0 bytes of its run folder changed, and the other opens a snapshot whose SHA-256 and schema are checked, with every level below L4 labelled `heuristic`. On a machine without one, 0 station commands appear and nothing prompts. LBA's VSIX carries one DRS release named by version and SHA-256 and no NI binary, help file, manual or licensed example. No capture byte leaves the machine, and no release gate needs DIAdem. | T: T-118, T-119, T-120, T-121 (planned, with DIAdem and the station stubbed). I: the VSIX contents at release. D: a license holder's check by hand, recorded without data (pending). | grant G25 (svelderrainruiz/ecosystem-ops#56); ecosystem SyRS SYS-REQ-071 to SYS-REQ-074; ecosystem discussion #25 D13, D14 | M | T-118; T-119; T-120; T-121 | none yet: the tests are planned (ADR-0097) | [LBA-REQ-118](./srs.md#lba-req-118-diadem-is-detected-without-starting-it-or-reading-its-license); [LBA-REQ-119](./srs.md#lba-req-119-a-capture-opens-in-the-diadem-reviewer-station); [LBA-REQ-120](./srs.md#lba-req-120-the-ecosystems-requirements-open-in-the-diadem-reviewer-station); [LBA-REQ-121](./srs.md#lba-req-121-one-pinned-diadem-reviewer-station-release-is-checked-before-each-run) | specified |
| LBA-SYS-REQ-012 | The LBA system shall optionally record a DETT trace of the workload interval of a LabVIEW run on a supported Windows host. | DRS-REQ-009 consumes a DETT `.det` and matching `.txt` export; LBA must align their time span with the run and must not silently overwrite or lose trace events (ADR-0098; DRS ADR-0014). | With `labviewBenchmarkActor.dettTrace` enabled, the runner starts DETT only after its launched LabVIEW process owns the configured VI Server endpoint, starts the trace before the workload/capture interval and stops it afterwards, and writes exactly one new `.det` and one absolute-time, tab-delimited `.txt` under `NITraces`. A profile mismatch, overflow or partial trace is explicit in the run status. The trace does not cover cold LabVIEW startup, and other capture modes/platforms remain unchanged. | T: T-122 to T-125 (planned; UIA, process and port probes stubbed in host-free tests). D: operator-approved real, safe workload on the laptop, verdict and counts only; no trace data or paths recorded. | grant G25 (svelderrainruiz/ecosystem-ops#56); ecosystem discussion #25 D16 (profile approved for implementation) | M | T-122; T-123; T-124; T-125 | planned; ADR-0098; no live UIA identifiers yet | [LBA-REQ-122](./srs.md#lba-req-122-dett-records-the-workload-interval-of-an-opted-in-labview-run); [LBA-REQ-123](./srs.md#lba-req-123-dett-starts-only-with-the-approved-profile); [LBA-REQ-124](./srs.md#lba-req-124-dett-automation-proves-process-and-desktop-ownership); [LBA-REQ-125](./srs.md#lba-req-125-workload-failures-retain-trace-evidence-and-status) | specified |
| LBA-SYS-REQ-013 | The LBA system shall optionally record an NI I/O Trace capture of the same workload interval beside the DETT trace on a supported Windows host. | DRS ADR-0014 expects one `.nitrace` and its export beside the DETT pair, recorded in the same session, and the operator directs that I/O Trace becomes part of the capture alongside DETT. NI documents LabVIEW VIs for I/O Trace, its export only in the UI, one instance at a time, and a system-wide slowdown while it runs (ADR-0099). | With `labviewBenchmarkActor.ioTrace` and `dettTrace` enabled, the runner starts I/O Trace through NI's I/O Trace VIs in its launched LabVIEW before the workload/capture interval and stops it afterwards, and writes exactly one new `.nitrace` and one `.csv` export under `NITraces`. Every launch, including export, requires a run-scoped confirmation of separately authorized safe-start preparation (LBA-REQ-127); absent confirmation refuses before launch, not after startup can record. An existing I/O Trace instance, another LabVIEW process or an option mismatch refuses the run; unexpected launch-time capture, missing markers, a failed call or a partial export are explicit in the run status, and the run is marked as traced. Other capture modes and platforms remain unchanged. | T: T-125 to T-127 (planned; LabVIEW CLI, UIA and process probes stubbed in host-free tests). D: operator-approved real, safe workload on the laptop, verdict and counts only; no trace data or paths recorded. | grant G25 (svelderrainruiz/ecosystem-ops#56); operator direction 2026-12-06 (I/O Trace part of the capture alongside DETT) | M | T-125; T-126; T-127 | planned; ADR-0099; no live UIA identifiers yet | [LBA-REQ-125](./srs.md#lba-req-125-workload-failures-retain-trace-evidence-and-status); [LBA-REQ-126](./srs.md#lba-req-126-ni-io-trace-records-the-same-workload-interval-beside-dett); [LBA-REQ-127](./srs.md#lba-req-127-ni-io-trace-runs-only-on-an-exclusive-instance-with-verified-options) | specified |

## External Interfaces

- Inputs:
  - ffmpeg's PNG stream on its standard output;
  - the output of one-shot `nvidia-smi --query-gpu` calls (the NVIDIA driver);
  - the settings `labviewBenchmarkActor.captureStorageRoot`, `captureMinFreeGiB`, `captureRingMiB`,
    `captureTdms` and `captureMaxFps`;
  - from 3.0.0 (planned): the 64-bit registration of the `DIAdem.ToCommand` ProgID and the DIAdem version it
    names; the settings `labviewBenchmarkActor.drsStationRoot` and `requirementsSnapshot`; and an
    `ecosystem-requirements@1` snapshot, either a local file or the `ecosystem-requirements.json` asset of the
    latest ecosystem release with its `SHA256SUMS`.
  - from 3.0.0 (proposed): `labviewBenchmarkActor.dettTrace`, the launched LabVIEW process identity and its
    `LabVIEW.ini`, and a workload argument vector with a finite timeout; `labviewBenchmarkActor.ioTrace`, the
    running-process list and NI I/O Trace's capture options, read back only.
- Outputs:
  - the run folder `captures/run-<uuid>/`: the PNG frames, `frames.jsonl`, `ring.json` and `tdms.json`, and
    one TDMS series per stream in `tdms/stream-<n>-<width>x<height>/` (`images-NNNNN.tdms`, its
    `.tdms_index` and `index.json`);
  - `gpu.json` and `gpu.jsonl` in the run folder: each GPU's utilization, dedicated memory used and total,
    power and temperature, and the fields that a GPU or its driver did not give;
  - Output-channel lines that name each stream's TDMS file to open;
  - from 3.0.0 (planned): the context key `labviewBenchmarkActor.diademAvailable`, and the station's output,
    only under the station root and outside every run folder.
  - from 3.0.0 (proposed): `NITraces\dett.det`, its `dett.txt` export, `NITraces\iotrace.nitrace` and its
    `iotrace.csv` export, and trace/workload statuses in the run metadata.
- External systems:
  - Measurement Data Viewer 0.6.0 (`wovalab.tdms-viewer`), whose `.vsix` SHA-256 User Guide §3.3 pins;
  - wei05 (its TDMS layout and `pull`) and npTDMS;
  - the ecosystem (`svelderrainruiz/ecosystem`), whose first persona reads TDMS in the wei05 layout.
  - from 3.0.0 (planned), the ecosystem's releases, which carry the public requirements snapshot;
  - the DIAdem Reviewer Station (labview-benchmark-actor-plugins/diadem-reviewer-station), one release of which
    the VSIX carries, pinned by version and SHA-256 in `drs-pin.json`;
  - DETT, installed on the holder's Windows machine and driven through documented UI Automation controls; LBA
    packages no NI software or licensed content.
  - NI I/O Trace, installed on the same machine and driven only through NI's I/O Trace VIs, run by the LabVIEW
    CLI `RunVI` operation, plus UI Automation of its Options, File » Open and File » Export.
  - DIAdem, 64-bit, installed and licensed by its holder. LBA only detects it.

## Quality and Life Cycle Requirements

- Safety: DETT tracing refuses an unknown process, locked desktop or unrecognized dialog; it does not send
  synthetic input or stop processes it did not start (LBA-SYS-REQ-012, LBA-REQ-124). I/O Trace recording also
  refuses an existing I/O Trace instance or another LabVIEW process, requires run-scoped safe-start
  confirmation before every launch, and never writes I/O Trace options (LBA-SYS-REQ-013, LBA-REQ-127).
- Security: captured frames can show anything on the screen, so they stay on the capturing host
  (LBA-REQ-009). The DIAdem Reviewer Station commands send no capture byte over the network
  (LBA-SYS-REQ-011), and DETT and I/O Trace files remain under the local run folder; MCP reports
  metadata/counts only (LBA-SYS-REQ-012, LBA-SYS-REQ-013, LBA-REQ-125).
- Reliability: a drive stall costs ring space, not frames (LBA-SYS-REQ-003), and TDMS gives way to the
  capture (LBA-SYS-REQ-005).
- Maintainability: every row except LBA-SYS-REQ-011 to LBA-SYS-REQ-013, whose software requirements
  LBA-REQ-118 to LBA-REQ-127 are Planned (ADR-0097, ADR-0098, ADR-0099), allocates to software requirements
  that tests verify (CodeRef, TestID).
- Supportability: the Output channel names each stream's TDMS file and the reason a capture or TDMS stopped.
