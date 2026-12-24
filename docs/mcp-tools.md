# labview-benchmark-actor — MCP tools

> GENERATED from the MCP tool registry (`src/mcp/benchmarkActorMcpServer.ts`). Do not hand-edit;
> regenerate with `node scripts/mcpToolDoc.mjs --write docs/mcp-tools.md`. Drift is gated by `npm test`.

The extension contributes a Model Context Protocol server (provider `labviewBenchmarkActor`, server `labview-benchmark-actor`, protocol `2025-06-18`) exposing the following tools to Copilot agent mode. The server is a dependency-free stdio JSON-RPC process launched by the extension; the tools that shell `lbabus` degrade gracefully when the CLI is absent.

## Using the tools from a local Ollama model

With Ollama running and a tool-capable model installed, use plain Node from the project root.
For the capability probe, put `lbabus` on PATH or set `LBA_LBABUS_PATH` to its executable.
These commands work in Windows PowerShell 5.1 and PowerShell 7:

```powershell
npm.cmd ci
npm.cmd run compile
node out/mcp/ollamaMcpBridge.js --model qwen3 --self-test
$LASTEXITCODE
```

Use `--prompt "Show the benchmark series"` for a normal chat; `--json` prints a receipt instead of the final text.
The bridge connects to `http://127.0.0.1:11434` by default (`--ollama` overrides `OLLAMA_HOST`).
Tool results go to that endpoint, so use a model service you trust. No listener or editor is needed.

Enabled by default: `get_host_capabilities`, `get_benchmark_series`, `poll_coordination_bus`.
Use repeated `--allow-tool <name>` options to enable other listed tools, including the bus write.
The server inherits the usual bus configuration. A denied call returns an error to the model.
The capture tools `add_capture_marker`, `remove_capture_marker` and `export_capture_clip` are opt-in the same
way, for example `--allow-tool export_capture_clip`. They act only on captures under `LBA_CAPTURE_ROOT` on this
machine and return metadata (markers, receipts, SHA-256), never pixels: screen frames and clips stay on the machine.

`--self-test` asks for a capability probe. Its JSON receipt lists all discovered tool names, the model and
Ollama version, each call name, SHA-256 of its JSON arguments and success flag, the SHA-256 of the final
text, and the exit code. A name the server did not list is recorded as `unlisted` with `nameSha256`, never
as text. It contains no raw arguments, results or environment. Exit 0 means at least one call and all
succeeded; 1 means no call, a failed call, or an Ollama reply that was read in full and decoded but is
unusable: any non-2xx status (redirects are never followed), a body that is not JSON, or JSON of the wrong
shape (for example a missing model); 2 means the MCP server failed, or an Ollama reply could not be read in
full or decoded (refused, DNS, timeout, a connection dropped mid-body, or any gzip, brotli or deflate
failure).
`--max-turns` bounds chat requests (default 8). At the limit the last calls are
still counted; if there was no final reply, the final text hash is that of the empty string.

## Launching the server from another MCP client

The extension starts the server with the settings of its configuration in the process environment. An MCP client that takes only a name, a command, arguments and a transport passes the same settings as arguments of the command. Each switch takes one value, is accepted once and sets the environment variable the server reads (a switch replaces a variable that is already set):

| Switch | Environment variable | Extension setting |
| --- | --- | --- |
| `--lbabus <value>` | `LBA_LBABUS_PATH` | resolveLbabusExecutable() |
| `--capture-root <value>` | `LBA_CAPTURE_ROOT` | labviewBenchmarkActor.captureStorageRoot (else the extension Global Storage) |
| `--ffmpeg <value>` | `LBA_FFMPEG_PATH` | labviewBenchmarkActor.ffmpegPath |
| `--net-hosts <value>` | `COLLAB_NET_HOSTS` | labviewBenchmarkActor.busNetHosts |
| `--net-log <value>` | `COLLAB_NET_LOG` | labviewBenchmarkActor.busNetLog |
| `--ui-root <value>` | `LBA_ECOSYSTEM_UI_ROOT` | labviewBenchmarkActor.ecosystemUiRoot |

Without a capture root the capture tools and the `lba-capture` resources answer `Tool error: no capture root is configured`; the error names the switch that fixes it (`--capture-root <directory>`), because a client's model answers from the tool result alone. An unknown switch, a switch without a value or a repeated switch ends the server before anything is read (the usage is printed on stderr, exit code 2); `--help` prints the usage. `--verbose` (no value) prints the ready line on stderr; by default the server writes nothing there, since a client that loses the server process folds its stderr into the error text it shows.

The `initialize` answer carries `instructions` for the client's model. They end with one sentence per setting this launch lacks (a missing capture root, missing bus hosts). Without a limit the text is:

> This server exposes the tools of the labview-benchmark-actor extension on this host. Call get_host_capabilities first: it reports what the host, its LabVIEW and its lbabus coordination CLI can do, and its error result means the CLI is not installed here or not on PATH. get_benchmark_series returns the deterministic reference series. list_captures lists the assembled captures of this host's capture root (latest first) and get_server_info reports the server version and which launch settings are present. A result whose text starts with "Tool error:" is an answer, not a transport failure: it names what is missing or refused and, when a launch setting is missing, the remedy; quote such a text verbatim in your answer. Results carry metadata and hashes only, never screen pixels.

### A client that reads its server list once at start (Nigel)

NI Nigel (NI.NigelLocalService 9.21, the LabVIEW 2026 Q3 AI chat) keeps its list of MCP servers in `mcp.json` under `%LOCALAPPDATA%\National Instruments\NigelLocalService\` and reads it when its service starts. Measured on 23 December 2026 with this server:

- After the entry of this server changes (a new version's command), stop the service process `NI.NigelLocalService.exe` and start it again from its folder; NI Discovery did not restart a stopped service within 40 seconds, and the service does not restart a server process that has ended.
- The chat window then shows "Nigel chatbot error. Please restart the application.": close it and start `LVNigelChat.exe` again with its LabVIEW arguments (`--lv-version="26.3" --lv-bitness="x64"`).
- At the service start the chat agent and the connection to this server are built in parallel; when the agent is built first the model has none of this server's tools and answers so ("I do not have access to a labview-benchmark-actor server"). The service log (`%ProgramData%\National Instruments\AIAssistants\Logs\AIAssistant.txt`) then shows the order; a second service start built them in the order that gives the tools. Ask `get_server_info` to confirm that the model reaches this server.
- Every call shows an approval card with the tool's name and description, and the model answers from that description as well: a description therefore says what an error means and that its text is to be quoted verbatim, because the text carries the remedy.
- When an answer says "restart the MCP server", that means here: edit the entry of this server in `mcp.json` (for example add `--capture-root <directory>` to its arguments) and stop and start the service again. A variable set with `setx` reaches the server only when the service is started again from a process that has it.
- Nigel counts every approved call against a weekly budget and shows the remainder as "MCP Call Limit" after a call; no tool of this server needs a second call for the same answer.

## Active capture resources

The same server lists bounded, pathless `lba-capture://session/{runId}` metadata resources and supports `resources/read` for session state, ordered frame/sample batches, and explicitly requested PNG frames. Batch and frame URI templates are listed by `resources/templates/list`; frame reads require the SHA-256 returned by a batch. The extension passes its Global Storage root only through the stdio process environment. Reads never control capture. See ADR-0084 / LBA-REQ-101.
When the `labviewBenchmarkActor.ecosystemUiRoot` setting names a checkout of the ecosystem-ui package (`ecosystem-ui-types`), the same server also lists `lba-ecosystem://ui/page` (`text/html`): the page that the package's `src/page.ts` renders for its `examples/reference-reading.ts`. The server loads those two files from that folder, which the extension passes only through the stdio process environment, and writes nothing. See ADR-0106 / LBA-REQ-143.

The registry publishes 18 tools: 9 core tools and 9 folded corroboration grid tools.

## `get_host_capabilities`

Report what the current host can actually run for LabVIEW benchmarking (LabVIEW runtime + bitness, Docker engine, etc.) via the lbabus capabilities probe. Run this before proposing benchmark work. Paths of the host in the answer are replaced by <path>.

**Arguments:**

_(no arguments)_

## `get_server_info`

Report the version of this labview-benchmark-actor MCP server and which launch settings are present (capture root, lbabus, ffmpeg, bus hosts, bus log, UI root), as states only. Call this to answer which version serves this host.

**Arguments:**

_(no arguments)_

## `list_captures`

List the assembled captures under this host's capture root, latest first (the capture that runId "latest" resolves to is marked; readable says whether the server can read each capture). Metadata only: run ids, no pixels. An error names the missing or absent capture root and its remedy: quote it verbatim.

**Arguments:**

_(no arguments)_

## `get_benchmark_series`

Return the deterministic mprr ring-buffer benchmark metric series the extension's viewer renders, as ordered {t,v} points plus a stable content hash (seriesHash). Reproduce this series; do not re-derive it. Pass runId to also get that local capture's GPU series (nvidia-smi utilization/memory/power, or the reason it is unavailable).

**Arguments:**

- `runId` (string, optional) — Optional capture run id (uuid) or "latest": adds that capture's GPU series (metadata only).

## `poll_coordination_bus`

Read the latest cross-plane (WIN <-> LINUX) coordination-bus messages from the live-only lbabus net bus (net poll of the local receive-log). The bus is the authoritative "what is next" channel. Without a receive log at launch the answer says that nothing can be polled and names the server switch that sets one (--net-log): a no-op, not an error; quote it verbatim.

**Arguments:**

- `tail` (integer, optional, range 1..100) — How many of the most recent messages to read (default 10).

## `post_coordination_note`

Post a NOTE to the cross-plane coordination bus over the live-only lbabus net bus (net send). Without a peer host at launch the answer says that the note was not sent and names the server switch that sets one (--net-hosts): a no-op, not an error; quote it verbatim.

**Arguments:**

- `message` (string, required) — ASCII coordination note body.

## `export_capture_clip`

Encode the frames of one local capture between two markers (default: the latest two) or two frame indices into an H.264 MP4 inside that capture's clips/ directory, held at real time. Returns the receipt only (marker instants, deltaMs/admitted, frame range, fps, SHA-256, size, duration); the clip never leaves the machine.

**Arguments:**

- `runId` (string, optional) — Capture run id (uuid) or "latest" (default).
- `fromMarker` (integer, optional, range 0..) — Start marker: index into the capture markers[].
- `toMarker` (integer, optional, range 0..) — End marker: index into the capture markers[].
- `fromFrame` (integer, optional, range 0..) — Start frame index (instead of markers).
- `toFrame` (integer, optional, range 0..) — End frame index, inclusive (instead of markers).
- `monitor` (integer, optional, range 0..) — Crop to this monitor of the recorded screen layout.
- `crop` (object, optional) — Crop rectangle in frame pixels (must lie inside the frame).

## `add_capture_marker`

Add an agent-cue marker to one local capture at an instant (ms since frame 0) or a frame index. It uses the same nearest-frame grab as a user click (imageGrab: nearestFrameIndex, deltaMs, admitted within toleranceMs).

**Arguments:**

- `runId` (string, optional) — Capture run id (uuid) or "latest" (default).
- `instantMs` (number, optional) — Instant on the capture time axis (ms since frame 0).
- `frameIndex` (integer, optional, range 0..) — Or a frame index (its tMs is the instant).
- `label` (string, required) — What the agent observed (<= 80 characters).

## `remove_capture_marker`

Remove one marker from one local capture, named by its id or by its markerIndex (its place in the capture markers[]). An unknown id, an id several markers share, or an index out of range is refused; nothing is written.

**Arguments:**

- `runId` (string, optional) — Capture run id (uuid) or "latest" (default).
- `id` (string, optional) — The id of the marker to remove (or give markerIndex).
- `markerIndex` (integer, optional, range 0..) — Or the index of the marker in the capture markers[].

---

## Corroboration grid tools (folded)

The same single server also folds in the Actor Corroboration Grid tools (ADR-0020 / LBA-REQ-029), so an agent can orchestrate release corroboration directly. Signing and recording stay operator/CI steps.

### `spin_up_witness`

Return the provisioning plan for a corroboration-grid witness of a given plane (CODESPACE|VBOX|WIN). Live execution is the operator step.

**Arguments:**

- `plane` (string, required) —

### `run_quorum`

Run the corroboration quorum (ADR-0015) over a set of witness bundles and return the graded-majority verdict.

**Arguments:**

- `bundles` (array, required) —
- `threshold` (number, optional) —

### `get_confidence`

Return just the quorum verdict + graded confidence for a set of witness bundles.

**Arguments:**

- `bundles` (array, required) —
- `threshold` (number, optional) —

### `verify_attestation`

Verify-before-consume (ADR-0016): given attested witnesses + an enrolled allowlist, decide whether the release is consumable.

**Arguments:**

- `witnesses` (array, required) —
- `allowlist` (object, optional) —

### `check_independence`

Assess witness independence (ADR-0017): whether the witnesses span distinct enrolled environments with recorded identities.

**Arguments:**

- `witnesses` (array, required) —
- `enrollment` (object, optional) —

### `assemble_witness`

Assemble a witness bundle (ADR-0014) from its gate/screenshot/capability receipts, failing closed on a missing anchor.

**Arguments:**

- `plane` (string, required) —
- `gate` (object, required) —
- `screenshot` (object, required) —
- `capability` (object, optional) —
- `os` (string, optional) —
- `ubuntu` (string, optional) —

### `verify_inclusion`

Transparency-log inclusion (ADR-0022): verify a witness attestation is included in the Ed25519-signed Merkle transparency log, reconstructing the signed root from the inclusion proof.

**Arguments:**

- `attestation` (object, required) —
- `inclusion` (object, required) —
- `signedTreeHead` (object, required) —
- `logPublicKeyPem` (string, optional) —

### `verify_before_install`

Verify-before-install (ADR-0022, LBA-REQ-031): given a release-provenance bundle, decide whether the release is installable -- at least quorumMin witnesses each enrolled-signed AND included in the signed transparency log.

**Arguments:**

- `provenance` (object, required) —

### `teardown`

Return the teardown plan for a corroboration-grid witness of a given plane. Live execution is the operator step.

**Arguments:**

- `plane` (string, required) —
- `id` (string, optional) —
