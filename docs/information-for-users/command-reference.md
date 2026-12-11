# Command Reference

> Every **LabVIEW Benchmark Actor** command contributed to the VS Code Command
> Palette, grouped by task. Aligns to **ISO/IEC/IEEE 26514:2022 §5** (reference
> information). This surface is kept **complete** by the `information-for-users-26514`
> gate, which fails closed if a contributed command is missing here.
> Command IDs are prefixed `labviewBenchmarkActor.`.

## Host and coordination bus

| Command | ID | What it does |
| --- | --- | --- |
| **Show Host Capabilities** | `showCapabilities` | Report what the actor sees on this host (local only). |
| **Poll Coordination Bus** | `pollBus` | Read recent messages from the `lbabus` coordination bus. |
| **Post Coordination Note** | `postNote` | Post an inter-actor note to the bus (communication only; never run data). |

## Benchmark capture and review

| Command | ID | What it does |
| --- | --- | --- |
| **Capture LabVIEW Launch** | `captureLaunch` | Record the operator-visible actor desktop while LabVIEW launches: Windows uses ffmpeg `gdigrab`; Ubuntu Xorg uses `x11grab`; Ubuntu Wayland keeps a persistent `gjs` client connected to GNOME Shell's native recorder, so LabVIEW opens on the visible desktop and operators can interact with it to introduce benchmark variations. Stop finalizes the Wayland video and extracts PNG evidence at exactly 12 FPS before assembly. Linux also records CPU/RAM plus `/proc/diskstats` throughput/utilization samples. **Requires `ffmpeg`**; Ubuntu Wayland requires `gjs`, while Xorg requires `xdpyinfo` from `x11-utils` (the maintained VM provisioner installs all of them). Set `labviewBenchmarkActor.labviewPath` only when the normal LabVIEW path is not correct. Stop from the status bar to assemble the evidence and open the correlator. |
| **Capture LabVIEW Launch (mprr, cross-platform VM)** | `captureLaunchMprr` | Benchmark a separate target VirtualBox VM through the mprr visual ring (SSH-trigger + VBox-VNC capture). Use this when the target LabVIEW desktop is not the current Windows or Ubuntu graphical session. Configure `mprrSshPort`/`mprrVncPort`/`mprrVncPassword`/`mprrIterations`. |
| **Capture Desktop** | `captureDesktop` | Record a standalone Windows desktop without locating or launching LabVIEW. Requires ffmpeg; `desktopCaptureIntervalSeconds` selects an integer frame interval from 1 through 120 seconds (default 60). The shared stop command finalizes `desktop-capture` evidence with the actual cadence and timestamps. |
| **Stop LabVIEW Capture** | `stopCapture` | Stop the active LabVIEW or desktop capture and assemble its record. A recorder that exits or stops sending frames during the capture is reported then, in a warning, the Output and `frameSource` in `capture-status.json`; it is not restarted, and Stop keeps the frames it sent. |
| **Export Clip Between Markers** | `exportClip` | Encode the latest capture's frames between two markers (default the latest two; an exact twin of a marker counts once) or two frame indices into an H.264 MP4 under that capture's `clips/` folder, at real time, with an optional `x,y,w,h` crop. Writes a receipt with the SHA-256; nothing leaves the machine. Requires ffmpeg (`ffmpegPath`). Captures record NVIDIA GPU samples when `nvidia-smi` is present: utilization, dedicated memory used and total, power and the card's temperature as the driver reports it; `gpuCueThresholdPct` (default 10) sets the utilization cue. |
| **Open Benchmark Frame Correlator** | `openFrameCorrelator` | Scrub a time cursor across the metric curves + the captured screenshot at each frame. A click or drag on the timeline, or the arrow keys, Home and End, move the reference line; a click never adds a marker. **Add marker** (or Enter in the label field, or M) adds one `user-marker` at the frame under the line, with the label typed (at most 80 characters; the field shows the characters left). The list under the timeline shows every marker in time order: click a row or a pin to go to it, **×**, Delete or Backspace to remove it, **Undo** or Ctrl+Z to put it back (the marker comes back once `capture.json` holds it again; when the file cannot be read or written, the page says so, the marker stays removed and **Undo** tries again), and **[** or **]** for the previous or next marker. A marker `capture.json` could not store leaves the timeline again, with its label back in the label field and a message saying why. While the label field has focus, every key types into it. Each NVIDIA GPU shows utilization, dedicated memory as "MiB of <total>" with its share, power, and the card's temperature in °C as its own curve; a value the GPU never reported, or that its driver would not sample, says so instead of a curve. |
| **Remove Capture Markers…** | `removeCaptureMarkers` | Remove markers from a capture on disk. Takes the latest capture, or asks which one when there are several. Lists every marker (frame, time, kind, label) in a multi-select list; the exact twins that 1.6.7 wrote are already selected. Removes the chosen markers in one write and names each one in the Output channel. Any marker kind can be removed. |
| **Open Benchmark Viewer** | `openViewer` | Open the time-cursor benchmark viewer on the shipped series. |
| **Open Benchmark Run** | `openBenchmarkRun` | Render one captured LabVIEW-launch run. |
| **Open Benchmark Trend** | `openBenchmarkTrend` | Render the multi-run launch trend. |

### DIAdem Reviewer Station

| Command | ID | What it does |
| --- | --- | --- |
| **Open Capture in DIAdem Reviewer Station** | `openCaptureInDIAdem` | Open the latest completed capture, or choose one when several exist, in the pinned station. A programmatic call may pass `"latest"` or a run ID to open it without the picker. |
| **Review Ecosystem Requirements in DIAdem** | `reviewEcosystemRequirementsInDIAdem` | Open a local or verified public requirements snapshot in the pinned station. |
| **Check Traces for Capture** | `checkTracesForCapture` | Check the saved DETT and NI I/O Trace files of the latest completed capture, or of one you choose, with the pinned station's read-only trace check. A programmatic call may pass `"latest"` or a run ID. |
| **File Findings from Run** | `fileFindingsFromRun` | Let the pinned station draft the findings of the latest completed capture, or of one you choose, pick which to file and where, and file each after its own preview and confirmation. Needs a run classification recorded at Start, a review of the run opened with **Open Capture in DIAdem Reviewer Station** (its station root is reused), and the machine SBOM. A programmatic call may pass `"latest"` or a run ID. |

The first two commands are hidden unless activation detects a supported 64-bit Windows DIAdem
registration. **Check Traces for Capture** shows on Windows and needs no DIAdem. Install Node.js
24 or newer on PATH, then reload the window after changing prerequisites. Detection reads
metadata only: it starts no DIAdem and checks no license. DIAdem and NI License Manager enforce
the holder's license.

Set `labviewBenchmarkActor.drsStationRoot` in User Settings to an absolute output folder
outside every capture. It must not be the captures folder itself, even before the first
capture completes. A running capture stays protected if the storage setting changes.
The extension also refuses copied or historical capture folders identified by their capture
files, including incomplete metadata/status-only, TDMS-summary-only and frame-only captures, and when an ancestor
of the proposed output folder holds those files. A capture's TDMS stream-series layout
or ownership markers also protect its boundary when its top-level summary is missing.
Ordinary station TDMS files do not identify a capture.
Unresolved directory links are refused even when their targets do not exist yet.
The capture is read-only; all station output stays on this machine. Neither command sends
capture data over the network. An open succeeds only on the station's exact one-line
confirmation; extra whitespace or output is refused.

The station puts the capture's NI traces on its time base from the run folder's `NITraces`
folder. For a Desktop Execution Trace Toolkit (DETT) trace it needs the `.det` and its `.txt`
export: after saving the `.det` there with its default name, choose **File » Export** (Ctrl+E)
in DETT and save the `.txt` next to it, keeping DETT's default time format `HH:mm:ss.fffffff`
(a 24-hour time of day). See NI's
[Saving or Exporting Trace Data](https://www.ni.com/docs/en-US/bundle/labview-desktop-execution-trace-toolkit/page/saving-or-exporting-trace-data.html).
A run refused for a missing pair says so, with this step as its fix.

When a capture stops on Windows, LBA creates the run's `NITraces` folder and shows **Save your
traces**, with **Copy NITraces path**, **Reveal in File Explorer**, **Show steps** and **Check
traces**. Show steps lists the save steps above, then saving the NI I/O Trace `.nitrace` and its
comma-delimited export (**File » Export**) in the same folder. It also lists a step for before
each capture: NI I/O Trace keeps only its most recent calls, so with capture stopped, open
**Tools » Options** in NI I/O Trace and raise **Call history depth** above the calls the capture
will make, or turn on logging to a file (see "Capture Options" in the NI I/O Trace help). Traces
are optional.

While the guide is open, LBA checks the saved traces with the pinned station's read-only trace
check once their files stop changing. **Open Capture in DIAdem Reviewer Station** runs the same
check first:

- A `fail` keeps DIAdem closed and shows each failing finding with its fix.
- A `warn` asks, showing each finding with its fix. Choose **Open anyway** to open the capture.
- A `pass`, or a run without traces, opens without asking.
- A check that cannot run asks the same way, with its cause.

The Output channel and the **Traces** status bar item show the verdict, the trace kinds found, their
counts and spans, and each finding with its fix; click the item to check again. They show no path
or trace content. A pinned station release without the trace check says "The pinned station cannot
check traces", and DIAdem opens the capture as before.

Set `labviewBenchmarkActor.requirementsSnapshot` to an absolute local file path, or leave
it empty for `ecosystem-requirements.json` from the latest public ecosystem release. Public
downloads are anonymous, limited to 16 MiB each, and checked against that release's
`SHA256SUMS` before being cached. The schema identifier must be `ecosystem-requirements@1`;
DRS validates the full snapshot. A failed download never falls back silently to stale data.
Cache publication never replaces an existing entry; a competing entry must match the checksum.
The two path settings are machine-scoped and are not workspace overrides.
On Windows, both must name a drive or UNC share; a path rooted only on the current drive is refused.

The published VSIX must carry the immutable DRS archive and its pin. The extension verifies
the archive before extracting it atomically into its global-storage `drs-packages` cache,
then verifies the complete installed tree immediately before every invocation, including the pinned
metadata detector. Requirements snapshot downloads finish before this verification.
Extra files, directories or links and changed cached files are refused, not repaired
silently. Remove only the affected content-addressed package from that cache
and reinstall the published VSIX when instructed; do not remove the station root or captures.
A development checkout without the published pin does not enable these commands.
`npm run watch` first compiles and stages the runtime assets, including the ZIP decoder,
before starting the TypeScript watcher.

### Where captures are stored

Every capture writes `captures\run-<uuid>\` under `labviewBenchmarkActor.captureStorageRoot`. Leave it
empty to keep captures in the extension's global storage (the folders listed under the local-model loop
below); set an absolute path such as `D:\lba-captures`, or `D:` for the root of drive D:, to record on
another drive. On Windows the path must name its drive or a share (`\\server\share\lba-captures`);
`\lba-captures` is refused because it would follow the current drive. The correlator, Export Clip Between
Markers and the MCP capture tools read the same folder; reload the window after changing it so the MCP
tools follow.

Before LabVIEW is located or any process starts (the mprr VM capture included), a capture checks the root
and refuses with the path and the numbers when:

- the configured folder does not exist (it is never created, so an unplugged drive is reported);
- it cannot be read, for example without permission (the message gives the error code, such as `EACCES`);
- it is a file, or a new file cannot be created in it;
- it has less free space than `labviewBenchmarkActor.captureMinFreeGiB` (default 50 GiB; `0` turns the
  space check off, including on a drive that cannot report its free space);
- the setting is not a path in quotes (for example `null`).

The Output channel logs the folder and its free space when a capture starts.

Each capture also records `labviewBenchmarkActor.runClassification` in its `capture.json` at Start and
logs it as `Run classification: <value>`. Set it in the workspace settings to `labview-icon-editor-test`,
`labview-icon-editor-benchmark`, `actor-framework-test` or `actor-framework-benchmark` for a workspace
whose findings may be filed as public GitHub issues. Only a workspace value counts: a value in User or folder settings is ignored and the capture records `none`.
The default `none` means not for filing. Changing the
setting later does not change a capture already recorded.

Each capture Start also rebuilds the machine SBOM, `%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json`,
before anything is launched. List the absolute folders of this machine's icon editor and Actor Framework plugins
copies in `labviewBenchmarkActor.machineSbomCopies` (User settings; machine scope). LBA checks that VIPM is Pro
(`vipm --json about`), runs `vipm sbom <copy>\...\runner_dependencies.vipc --format cyclonedx --schema-version 1.5`
for each copy and combines the results into one CycloneDX 1.5 document. The SBOM never leaves the machine; a filed
issue carries only its SHA-256.

When the list is empty, the copies come from the ecosystem filing kit's `%ProgramData%\VITechnologies\ecosystem\filing.json`.
The kit's inventory `sbom\inventory.cdx.json` must then exist, and its receipt `receipts\detection.json` must record
that it found VIPM Pro and an activated LabVIEW 2025 Q3 64-bit and that `filing.json` is current (`filingJson.state`
`current`: the kit's last run wrote it, or found it unchanged). Whenever the inventory exists, also with listed copies,
it is added to the SBOM and the receipt must record those prerequisites. The kit's exit code does not tell you
whether an empty list gives an SBOM, because the kit exits 0 also when it finds a prerequisite missing: what counts
is what the receipt on disk records.

The Output channel logs `Machine SBOM: sha256:<digest>`, or `Machine SBOM: absent (<reason>)` when no copies are
found, a kit file is missing or invalid, the receipt does not allow its files to be used, VIPM is not Pro or the VIPM
CLI fails or times out. The capture still starts, but issue filing is refused until a later Start writes a valid SBOM.
Filing for a run also requires that the file is still the one that run's Start wrote; after a later Start, file from
the newer run.

Frames go through RAM before they reach that folder. ffmpeg streams each PNG frame into a ring of
`labviewBenchmarkActor.captureRingMiB` (default 256 MiB, 16 to 8192), and the extension writes frames from the
ring to `frame-<n>.png` while later ones keep arriving, so a drive that pauses uses ring space instead of
stopping the capture. Each frame file's modified time is the frame's time: when ffmpeg grabbed the frame from
the screen, or, with an ffmpeg older than 4.3 or a grab time that cannot be trusted, when the frame arrived
(`capture.json` `meta.frameClock` says which, `recorder` or `arrival`, and why). The capture refuses to
start when less than twice the ring is free in RAM; lower the setting or close other programs.

Three files in the run folder describe the ring and the frame times:

- `frames.jsonl`: one line per frame with its number, file, time (`epochMs`), arrival (`timingTicks64` in
  100 ns ticks) and size. A frame that arrived while the ring was full has `"file": null` and
  `"deferred": "ring-full"`: its time is kept, its picture is not, and there is no `frame-<n>.png` for its number.
  The capture and its clips skip that number: the frame before it stays on screen until the next frame's time.
  `capture.json` then reports the capture as not authoritative (`dualPacket.outcome` is
  `degraded-long-deferred`) and lists that frame as a `missing-long-payload`.
  The file grows while the capture runs: a frame's line is added as soon as the frame is on the drive (or
  deferred), in frame order.
- `ring.json`: the ring size, its peak use, frames received, written, deferred and lost, the drive's write
  rate (`drainMBps`) and the slowest frame write. If `framesDeferred` is above 0, raise `captureRingMiB` or
  use a faster drive.
- `frame-grab-times.txt`: ffmpeg's list of each frame's grab time (`frame:N pts:P`, `P` in microseconds of the
  wall clock, frame N being `frame-<N+1>.png`), which the frame times come from. It is kept as evidence.
  If the Output channel says `frame times: from frame N on, each frame is timed by its arrival`, the frames
  from N on are timed by their arrival instead, for the reason it gives.

If the drive stops accepting frames, a message says so while the capture runs, and stopping reports how
many frames reached the drive and how many were left in RAM. If the drive falls so far behind that the lines
waiting for `frames.jsonl` reach their limit (one per 4 KiB of ring, at least 16384, about 23 minutes at
12 fps), or ffmpeg sends something that is not a PNG frame, the capture stops taking frames, the frames
already in RAM are still written, and stopping reports how many frames were taken.

**Stop Capture** asks ffmpeg to quit and waits for it to close, so the last frames it sent are kept. If it
has not closed after 4 s it is killed, and stopping fails after saving the frames already received, because
the frames ffmpeg had not sent yet are missing; if it still has not closed after 12 s, stopping fails the
same way. If ffmpeg ends with an error (a nonzero exit code or a crash) instead of quitting when asked,
stopping also fails after saving its frames, and shows its exit code and the last lines it printed. If its
output ends partway through a frame, stopping fails after saving the frames before it and names the frame
that was cut off.

### TDMS for Measurement Data Viewer

With `labviewBenchmarkActor.captureTdms` on (the default), the first frame of each second also goes from the
RAM ring into a TDMS series in the run folder, written by a background thread while the capture runs.

Frames are grouped into **streams**: all frames of one size and PNG format form one stream, numbered from 0 in
the order they first appear. A capture that changes resolution (a display mode change, another monitor) gets
a new stream; a size seen before goes back to its stream. Each stream has its own folder,
`tdms/stream-<n>-<width>x<height>/`, holding:

- `images-00001.tdms` and `images-00001.tdms_index`: a short header segment, then one channel per frame,
  `/'Images'/'Frame_<capture ms>'`, holding its pixels as 32-bit XRGB values. The header sets these
  properties on group `Images`, so a viewer knows the stream's resolution before it reads an image:
  `Stream`, `Width`, `Height`, `PixelFormat` (`XRGB U32 LE (0x00RRGGBB)`) and `SourceFormat` (for example
  `PNG 8-bit RGBA`). A split rolls over to `images-00002.tdms`, which starts with the same header, before it
  would pass 4 GiB.
- `index.json`: each frame's capture time, split, byte offset, width, height and SHA-256, in the layout
  wei05 reads.
- `index.journal.jsonl`, only while the stream is being written: a line per frame read back and per split
  closed. Stop replaces it with `index.json`.

Next to the stream folders:

- `tdms.json`: frames offered, selected, written and skipped (`framesSkippedBusy` while the background thread
  was busy, `framesSkippedBacklog` while PNG frames waited for the drive, `framesSkippedRam` to stay within
  TDMS's RAM), the bytes written, the slowest decode and write, each stream's folder, size, frames, splits,
  bytes, first and last capture time (`firstCaptureMs`, `lastCaptureMs`) and the first split its
  `index.json` lists (`firstSplitPath`), the folder and error of each stream whose `index.json` could not be
  written at Stop, or rebuilt after the background thread died (`unpublished`; its `index.journal.jsonl` stays
  there for a later rebuild), the folder and error of each stream whose last split failed to close at Stop
  (`closeFailures`; that split stays in its `index.json`, since its frames were read back), and why TDMS
  stopped, if it did.
- `frames.jsonl` (in the run folder) holds a stream header (`"record": "stream"` with the stream number,
  width, height, bit depth, colour type, interlace and first frame) just before the first frame of each
  stream, and `ring.json` counts each stream's frames.

To review a capture, install Measurement Data Viewer release 0.6.0 (`wovalab.tdms-viewer`) as the
[User Guide §3.3](./user-guide.md#33-review-tdms-files-in-measurement-data-viewer) says, with **Auto Update**
off, and open the split path that the Output channel prints for each stream after Stop Capture, one line per
stream with its number and size. That is `images-00001.tdms`, unless a rebuild after a failure left the first
split out. Its tree lists the header properties on group `Images` and one channel per
second of that stream.

TDMS frames are not compressed: a 5760x2160 frame takes about 50 MB, so an hour of capture can take about
180 GB on top of the PNG frames. TDMS needs 256 MiB of free RAM on top of the ring, and the capture refuses
to start without it. If the background thread falls behind, it skips frames, and `framesSkippedBusy` in
`tdms.json` counts them; the PNG capture never waits for it. While PNG frames wait for the drive, TDMS skips
frames and holds back its own writes until they catch up. Each TDMS frame is read back from the drive before
it counts. If the drive would go below
`labviewBenchmarkActor.captureMinFreeGiB`, or a frame cannot be converted, TDMS stops with a warning and the
PNG capture goes on; the Output line names the code it stopped with. `capture-status.json` holds TDMS in a
`tdms` object: `writing`, `stopped` with its code (`TDMS_START` when it could not start) and reason, or `stalled`
when frames keep arriving but none has been written for more than 20 s, until one is, even when a PNG frame
never finishes writing. Its `lastFrameAt` is when the last frame TDMS wrote was captured; after Stop it counts
frames recovered from a journal too (LBA-REQ-128).
Each frame's journal line is checked against that minimum again just before it is written. If the
background thread dies, Stop rebuilds each stream's `index.json` from its
`index.journal.jsonl`, keeping every frame that was read back and cutting off a frame it was still writing.
If the drive fails a read or a change during that rebuild, it stops and keeps every file for a later one. If
Stop cannot write a stream's `index.json`, the Output channel names the folder and keeps its journal there.
TDMS writes at most 32 streams in a capture; a 33rd resolution stops TDMS with a warning (`TDMS_STREAMS`)
and the PNG capture goes on. The `tdms` folder and each stream folder must be real folders: if a symbolic link
or junction is already at one of those names, TDMS stops at the first frame and writes nothing through it.
If the GPU series cannot be finished, Stop warns and still stops the capture. The Output channel's
`GPU series:` line names `queryFallback` when nvidia-smi rejected `temperature.gpu` and `memory.total` (its
"not a valid field to query" line or exit code 2): the capture then holds utilization, dedicated memory used
and power only, and `gpu.json` keeps nvidia-smi's reason. A timeout or other failure is only a failed sample.
Stop waits at most 120 s for the background thread and 120 s more to read or rebuild the streams and write
`tdms.json`; a thread that is still writing after that is left alone, and only the streams with an
`index.json` count. Until Stop has finished, Capture is refused with "The last LabVIEW capture is still
stopping" and a second Stop says the capture is already stopping. Turn
`captureTdms` off to record PNG frames only.

## Handoff Beacon (agent&#8596;human)

> When the agent asks you to perform a manual step in the reviewer VM (run a VI,
> activate LabVIEW, click Stop), it surfaces as a notification with **Mark step
> done** / **Skip** buttons; these commands do the same from the palette. Your
> answer is written as a machine-readable `op-done` beacon the agent awaits, so it
> resumes without re-asking (LBA-REQ-056, ADR-0036).

| Command | ID | What it does |
| --- | --- | --- |
| **Mark Handoff Step Done** | `markStepDone` | Answer the agent's pending handoff request as done (writes the op-done beacon the agent awaits); prompts for an optional note. |
| **Skip Handoff Step** | `skipStep` | Decline the agent's pending handoff request (writes an op-done beacon with a `skipped` outcome). |
| **Render Reviewer Verdict** | `renderReviewerVerdict` | Record + Ed25519-sign your visual PASS / CHANGES / FAIL of the release candidate under review, using the enrolled reviewer key (`reviewerId` + `reviewerKeyPath`). Writes a signed reviewer verdict that gates the release. |

## Cross-plane and resource

| Command | ID | What it does |
| --- | --- | --- |
| **Open Cross-Plane Benchmark Trend** | `openCrossPlaneTrend` | Compare the launch trend across the WIN and LINUX planes. |
| **Open Benchmark Resource Profile** | `openResourceProfile` | Show the CPU/RAM/disk resource correlation for a run. |
| **Open Cross-Plane Resource Agreement** | `openCrossPlaneResource` | Show how the two planes agree on resource cost. |

## Mesh-stress analysis

| Command | ID | What it does |
| --- | --- | --- |
| **Open Mesh-Stress Calibration** | `openMeshCalibration` | Render the stress-ladder calibration curve + invariants + inverse-read. |
| **Open Concurrent Mesh Board** | `openMeshBoard` | Render a live board of N simultaneously-stressed actors and their inferred stress. |

## Agent instructions

| Command | ID | What it does |
| --- | --- | --- |
| **Write Agent Instructions** | `writeAgents` | Materialize the extension-embedded `AGENTS.md`. |
| **Show Agent Instructions** | `showAgents` | Open the embedded agent instructions read-only. |
| **Check Agent Instructions** | `checkAgents` | Verify the embedded `AGENTS.md` integrity manifest. |

## Provisioning

| Command | ID | What it does |
| --- | --- | --- |
| **Create Cleanroom Worker VM** | `createCleanroom` | Scaffold a cleanroom worker VM for delegated work. |
| **Bootstrap LabVIEW Authoring Lane (Windows)** | `bootstrapAuthoringLane` | Bootstrap the Windows LabVIEW authoring lane. |

## Release corroboration

| Command | ID | What it does |
| --- | --- | --- |
| **Run Corroboration Grid** | `runCorroborationGrid` | Run the multi-witness Actor Corroboration Grid end-to-end. |
| **Verify Release Provenance** | `verifyReleaseProvenance` | Verify the attestation chain before installing a release. |
| **Run Throughput-to-Disk Ladder** | `runThroughputLadder` | Run the C# `tpd` disk-throughput ladder and record a per-rung MBps receipt for best-effort cross-witness corroboration (no LabVIEW). |

## Local-model loop (CLI, no editor)

`node out/mcp/localModelLoop.js` runs the whole #134 loop in one command on the machine that holds the
screen: it starts a capture, prompts a local Ollama model through the MCP bridge, marks the GPU rise and
exports a clip around it. VS Code is not needed while it runs.

1. Checks that ffmpeg is found (`--ffmpeg`, `LBA_FFMPEG_PATH`, PATH, WinGet), that Ollama answers at
   `--ollama` (default `http://127.0.0.1:11434`) and that `--model` (default `qwen2.5vl:3b`) is pulled.
2. Creates `run-<uuid>/` under `--captures-dir` and records frames at `--fps` (default 4): `gdigrab` on
   Windows, `x11grab` on an Xorg session, or ffmpeg's lavfi `testsrc` with `--source test`. The CPU/RAM/disk
   sampler and the nvidia-smi GPU sampler run alongside.
3. Waits `--lead-ms` (default 2000), adds the cue "prompt sent", streams `--prompt` (and `--image <png>` for a
   vision model) to the model, and adds "first token" (the first streamed token of any kind: thinking,
   content or a tool call), "answer started" (the first content or tool-call token) and "response done" from
   the stream. Tools are offered as the bridge does: its read-only defaults plus each `--allow-tool <name>`,
   and only when the model reports the `tools` capability. `--no-tools` offers none: the Ollama request then
   carries no `tools` key and the receipt's `toolsOffered` is `[]`. `--no-tools` with `--allow-tool` is a
   usage error (exit 2).
4. Keeps recording `--tail-ms` (default 3000), stops, adds the automatic GPU cues (memory rise = model load,
   utilization through `--gpu-threshold-pct`, default 10% = compute, with the platform lag) and writes
   `capture.json` with all markers in time order.
5. Exports `clips/clip-<from>-<to>.mp4` from the earliest of prompt sent and the first GPU cue minus 1 s to
   response done plus 1 s, and writes `clips/loop-<from>-<to>.json`, the receipt it prints.

The receipt is metadata only: capture id and directory, model name, digest, size and capabilities, prompt
and answer SHA-256 with at most 200 characters of the answer, first-token and first-answer latency, each cue's instantMs,
offset from prompt sent and imageGrab (deltaMs, admitted, toleranceMs), the GPU edges, the GPU series
availability or reason, the frame count and the clip's SHA-256, size and duration. Frames and clips stay on
the machine.

Use `--cold` to unload the model first, so that the capture also shows the model load. Without nvidia-smi the
loop still completes and the receipt marks the GPU unavailable with the reason.

| Exit | Meaning |
| --- | --- |
| 0 | Loop done; the receipt is on stdout and in `clips/`. |
| 2 | Bad arguments (the usage is printed). |
| 3 | Missing prerequisite: ffmpeg, Ollama unreachable, model not pulled, no desktop to record, `--cold` unload failed. No capture is created. |
| 4 | The capture yielded no frames; the run is marked failed in `capture-status.json` and `active-capture-session.json`. |
| 5 | The model failed or gave no complete answer; the capture is kept and `loop-receipt.json` is written. |
| 6 | The clip failed; the capture is kept and `loop-receipt.json` is written. |
| 7 | Reference mode: the reference run failed (HTTP error, invalid or incomplete stream, endpoint unreachable during the run); the capture is kept and `loop-receipt.json` is written. The local phase is skipped. |
| 8 | Reference mode: the reference timed out (`--reference-timeout-ms`); as for 7. |

Default captures folder (the installed extension's `globalStorage`, so **Open Benchmark Frame Correlator**
can open the run):

- Windows: `%APPDATA%\Code\User\globalStorage\svelderrainruiz.labview-benchmark-actor\captures`
- Linux: `${XDG_CONFIG_HOME:-~/.config}/Code/User/globalStorage/svelderrainruiz.labview-benchmark-actor/captures`
- macOS (`--source test` only): `~/Library/Application Support/Code/User/globalStorage/svelderrainruiz.labview-benchmark-actor/captures`

When `labviewBenchmarkActor.captureStorageRoot` is set, pass `--captures-dir <root>\captures` so the
correlator finds the loop's run: the CLI does not read VS Code settings.

**Open Benchmark Frame Correlator** opens the run whose folder name sorts last, which is not necessarily the
newest. Extensions released before this loop (1.6.7 and older) show the frames and CPU/RAM curves but not
the GPU curves or agent cues.

### Run it on Windows

The CLI is not in the 1.6.7 package, so run it from a built checkout of the repository. In PowerShell, from
the checkout, with Ollama serving `qwen2.5vl:3b` on `127.0.0.1:11434`, ffmpeg on PATH (WinGet Links) and
the NVIDIA driver's `nvidia-smi`:

```powershell
npm.cmd ci
npm.cmd run compile
C:\nvm4w\nodejs\node.exe out\mcp\localModelLoop.js --model qwen2.5vl:3b --cold
$LASTEXITCODE
```

Add `--source test` for a dry run that records ffmpeg's test pattern instead of the screen, and
`--prompt "..."`, `--image C:\path\shot.png`, `--fps 8`, `--lead-ms 3000` or `--tail-ms 5000` as needed.
The run is written to
`%APPDATA%\Code\User\globalStorage\svelderrainruiz.labview-benchmark-actor\captures\run-<uuid>\`:
`frame-*.png`, `resources.jsonl`, `gpu.json`, `gpu.jsonl`, `capture.json`, `capture-status.json`,
`active-capture-session.json`, `capture-meta.json`, and in `clips\` the MP4, its clip receipt and the loop
receipt. Progress goes to stderr; stdout holds only the receipt, so
`... | Out-File -Encoding utf8 loop-receipt.json` keeps it.

### Reference mode (Open WebUI)

`--reference openwebui --endpoint <https url> --token-file <path> --reference-model <id>` adds a reference
phase before the local phase in the same capture (#139). The same prompt is streamed through the Open WebUI
chat-completions API (`<endpoint>/api/chat/completions`, OpenAI-compatible SSE) to the model id
`--reference-model` (a base tag such as `gemma4:e4b`, `gemma4:26b` or `qwen3.6:35b`). `--model` stays the
local Ollama model, so the two may differ when a lower local model is documented.

1. Before the capture: the token file is read once, then `<endpoint>/api/models` must accept the token and
   list the model id (otherwise exit 3, no capture). If the entry is an Open WebUI alias (a workspace model
   with `info.base_model_id`), one warning line on stderr names the base id and the `--reference-model` to
   use; the exit code does not change.
2. After `--lead-ms`: the cues "reference sent", "reference first token", "reference answer started" and
   "reference done" are added on
   the capture's time axis. The GPU sampler keeps running: the local GPU should stay idle, which is the
   control.
3. After another `--lead-ms`: the local phase runs as without `--reference` (with `--cold` if given).

Both sides use temperature 0, `--seed` (default 42) and `--max-tokens` (default 256; Ollama `num_predict`,
OpenAI `max_tokens`). `--seed` or `--max-tokens` alone also fixes the local decoding; without any of these
flags, the Ollama request is unchanged. The clip starts 1 s before "reference sent".

**For a like-for-like comparison** use the base tag as `--reference-model` (not an alias), add `--no-tools`,
and give thinking models room with `--max-tokens 512` or more. An Open WebUI alias can carry built-in tools
and default features that the server adds to the prompt (and that can switch on thinking), and the local
side otherwise gets the bridge's tool schemas in its prompt; either way the prompt-token counts and the
timings are not comparable.

The receipt gets `decoding`, `reference` (model id, endpoint scheme and SHA-256 rather than the host, answer
SHA-256 and a 200-character excerpt, usage, and `alias`, `baseModelId`, `hasTools`, `hasDefaultFeatures` from
the `/api/models` entry; booleans only, never tool or feature names) and one `comparison` block.
`comparison.referenceModel` repeats those four fields. For each side, `comparison` holds `firstTokenMs` (to
the first token of any kind, thinking or reasoning included), `firstAnswerMs` (to the first content or
tool-call token), total time, output count, tokens per second (output count over first token to done; the
output count includes thinking tokens) and `promptTokens` (reference: `usage.promptTokens`; local: Ollama
`prompt_eval_count` of the final turn, whose prompt holds the whole conversation; with `--no-tools` there is
one turn). The reference side also holds `reasoningChars`; the local side `thinkingChars` (Ollama
`message.thinking`) and `toolsOffered`. The
reference side also holds `gpuControl`: the local GPU utilization and VRAM during the reference window, and
`idle` (below `--gpu-threshold-pct`, with less than `--gpu-memory-rise-mb` of memory rise). The local side
also holds the VRAM peak. `gpuEdges` lists the GPU edges and whether each fell inside the reference window.
The output count is in `tokens` (the stream's `usage`, or Ollama `eval_count`) or, when no count was
reported, in `chunks` (non-empty stream deltas), and `outputUnit` says which.

Token rules: the token is sent only as the `Authorization: Bearer` header. It never appears in argv, output,
logs, the receipt or `capture.json`, and is redacted from the reference excerpt if the endpoint echoes it.
The file must be non-empty, hold one token of visible ASCII and, on Linux and macOS, be readable by its owner
only (`chmod 600`); otherwise exit 2 with a message that never shows the content. `--endpoint` must be
https; plain http is accepted only for `127.0.0.1` or `localhost` (tests). `--reference-timeout-ms` (default
300000) bounds each reference request.

```powershell
C:\nvm4w\nodejs\node.exe out\mcp\localModelLoop.js --model <local model> --cold `
  --reference openwebui --endpoint https://owui.example.invalid --token-file C:\path\owui.key `
  --reference-model gemma4:e4b --no-tools --max-tokens 512
```

## Agent surface

Every panel command above is also openable by an agent through the
`lba-open-benchmark-panel` **language-model tool** (`panel = run | trend |
frameCorrelator | crossPlaneTrend | resourceProfile | crossPlaneResource |
meshCalibration | meshBoard`), and the actor's core tools are exposed over the
Model Context Protocol server. See [`AGENTS.md`](../../extension-agents/AGENTS.md)
and [Delivery Profile](./delivery-profile.md).
