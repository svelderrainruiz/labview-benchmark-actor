#!/usr/bin/env node
/**
 * Stdio transport for the labview-benchmark-actor MCP server: newline-delimited JSON-RPC 2.0 on
 * stdin/stdout, diagnostics on stderr (the MCP stdio convention). All protocol logic lives in the pure,
 * unit-tested `benchmarkActorMcpServer` handler; this entrypoint only wires the streams and injects the
 * real tool implementations (shelling `lbabus`, reading the bundled mprr series). It is dependency-free
 * (Node built-ins only) so it adds nothing to the packaged extension's runtime dependency allowlist.
 *
 * Launch settings come from the process environment (what the extension passes) or, for a client that can
 * pass only a command and its arguments, from the switches of `mcpLaunchSettings` (`--capture-root <dir>` ...).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { ClipRunner, clipFfmpegCommand, exportCaptureClip } from '../captureClip';
import {
  appendCaptureMarker,
  buildAgentCueMarker,
  isTwinMarker,
  listCaptureDirs,
  loadMarkerImageGrab,
  refuseInstantPastLastFrame,
  removeCaptureMarkerByRef,
  resolveCaptureDir
} from '../captureMarkers';
import { redactPaths } from '../traceCheck';
import {
  AddCaptureMarkerArgs,
  BENCHMARK_ACTOR_MCP_PROTOCOL_VERSION,
  BENCHMARK_ACTOR_MCP_SERVER_NAME,
  BenchmarkActorMcpToolDeps,
  ExportCaptureClipArgs,
  JsonRpcRequest,
  McpArgumentError,
  McpToolResult,
  RemoveCaptureMarkerArgs,
  errorText,
  handleBenchmarkActorMcpMessage
} from '../mcp/benchmarkActorMcpServer';
import { createActiveCaptureResourceProvider } from './activeCaptureEvidence';
import { createEcosystemUiPageProvider } from './ecosystemUiPage';
import { applyMcpLaunchSettings, parseMcpLaunchArgs, MCP_LAUNCH_USAGE, MCP_VERBOSE_ENV } from './mcpLaunchSettings';

const execFileAsync = promisify(execFile);

/** The lbabus command: LBA_LBABUS_PATH (set by the extension at launch, or by the `--lbabus` switch), else the
 *  bare command from PATH. Read per call so a switch applied at start is honoured. */
export function lbabusCommand(): string {
  return String(process.env.LBA_LBABUS_PATH ?? '').trim() || 'lbabus';
}

// out/mcp/runBenchmarkActorMcpServer.js -> the extension install root is two levels up.
const repoRoot = path.join(__dirname, '..', '..');

export { errorText };

/** The detail of a coordination CLI call that failed after printing nothing: its exit status, or the signal
 *  that stopped it, never the message of the spawn, which repeats the command line with its arguments (the
 *  path of the net log can be among them). */
export function cliFailureDetail(err: NodeJS.ErrnoException & { status?: number | null; signal?: string | null }): string {
  const how = err.signal
    ? `stopped with ${err.signal}`
    : typeof err.status === 'number' ? `exit ${err.status}` : 'no exit status';
  return `the command failed (${how}) without output`;
}

/** The text of a coordination CLI answer without the host's paths (found through Nigel on 23 December 2026: the
 *  capabilities text named the install path of a program on the host). Every path becomes `<path>` by the rule of
 *  `redactPaths` (ADR-0100); the answer is never cut, and the words after a dash that follows a path stay when they
 *  cannot hold any part of a path (the number of running VMs of the capabilities text; found by the judge of the
 *  release route on 24 December 2026). */
export function redactHostPaths(text: string): string {
  return redactPaths(text, { runFolder: '', others: [] }, { maxLength: Infinity, keepTailAfterDash: true });
}

/** Shell `lbabus`, folding stdout/stderr into a tool result. A missing CLI or non-zero exit is a
 *  soft, agent-readable `isError` result (not a transport crash), so the agent can act on it.
 *  Neither the answer nor the error names a path of the host. */
export async function runLbabus(args: string[], timeoutMs: number): Promise<McpToolResult> {
  const CLI = lbabusCommand();
  try {
    const { stdout, stderr } = await execFileAsync(CLI, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    });
    const text = [stdout.trimEnd(), stderr.trim() ? `[stderr] ${stderr.trimEnd()}` : '']
      .filter((s) => s.length > 0)
      .join('\n');
    return { content: [{ type: 'text', text: text.length > 0 ? redactHostPaths(text) : '(no output)' }] };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; status?: number | null; signal?: string | null };
    const detail =
      err.code === 'ENOENT'
        ? /[\\/]/.test(CLI)
          ? `the coordination CLI was not found at the path given for lbabus. Correct it (or put lbabus on PATH) to use this tool.`
          : `the '${CLI}' coordination CLI is not on PATH. Install it (see the repository README) to use this tool.`
        : redactHostPaths(err.stderr?.trim() || err.stdout?.trim() || cliFailureDetail(err));
    return { content: [{ type: 'text', text: `Tool error: ${detail}` }], isError: true };
  }
}

export function readServerVersion(root: string = repoRoot): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const MAX_SERIES_GPU_SAMPLES = 1000;

/** At most this many captures in one list_captures answer (the latest first). */
export const MAX_LISTED_CAPTURES = 200;

/** What a tool error of a missing or absent capture root ends with: the switch that fixes it. A client's model
 *  answers from the tool result alone (found through Nigel: it has no other instruction to quote), so the
 *  remedy travels with the error. */
export const CAPTURE_ROOT_REMEDY =
  ' To read captures, start the server with --capture-root <directory> (or set LBA_CAPTURE_ROOT) pointing at an existing directory of assembled captures.';

/** `Tool error: <text>.`: the error text is one sentence that ends with a period (the thrown messages carry none), then
 *  the remedy when the capture root is what is missing, so that the remedy never runs on into the error's own words. */
export function captureToolError(error: unknown, captureRoot: string): McpToolResult {
  const remedy = String(captureRoot ?? '').trim() && existsSync(captureRoot) ? '' : CAPTURE_ROOT_REMEDY;
  const text = errorText(error).trimEnd();
  return { content: [{ type: 'text', text: `Tool error: ${text}${/[.!?]$/.test(text) ? '' : '.'}${remedy}` }], isError: true };
}

/** The codes of a file the server's user may not read (the access control of a capture is the usual cause). */
const UNREADABLE_CODES = new Set(['EPERM', 'EACCES']);

/** What the error of a capture the server's user cannot read ends with: two ways on, found through Nigel (3.5.2). */
export const UNREADABLE_CAPTURE_REMEDY =
  ' Ask for read access to that capture, or name a run id whose list_captures entry says readable true.';

/** The code of the system error that keeps the server's user from opening a capture's record for reading, or
 *  undefined when the record opens (an access() probe passes on a denied file on Windows, so the record is opened). */
function unreadableCaptureCode(dir: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path.join(dir, 'capture.json'), 'r');
    return undefined;
  } catch (error) {
    const code = errorText(error);
    return UNREADABLE_CODES.has(code) ? code : undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether the server's user can open a capture's record for reading: what list_captures says of each capture. */
export function captureIsReadable(dir: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path.join(dir, 'capture.json'), 'r');
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The run id of the newest capture the server's user can read, or undefined when the root has no such capture. */
export function newestReadableCaptureRunId(captureRoot: string): string | undefined {
  try {
    if (!String(captureRoot ?? '').trim() || !existsSync(captureRoot)) return undefined;
    return listCaptureDirs(captureRoot).find((capture) => captureIsReadable(capture.dir))?.runId;
  } catch {
    return undefined;
  }
}

/** `capture <run id> unavailable: the server's user cannot read it (EPERM).` and the remedy: the capture by its run id
 *  (the one `latest` resolved to), the cause by its class, no path (ADR-0100). Found through Nigel (3.5.3): `latest`
 *  was a capture the user could not read while a readable capture existed, and the answer gave no way to that capture
 *  short of a second list_captures call; when one exists, the text ends with the newest capture the user can read. */
export function captureUnavailableText(runId: string, code: string, newestReadableRunId?: string): string {
  const wayOn = newestReadableRunId ? ` The newest capture that is readable now is ${newestReadableRunId}.` : '';
  return `capture ${runId} unavailable: the server's user cannot read it (${code}).${UNREADABLE_CAPTURE_REMEDY}${wayOn}`;
}

/** The named error a tool throws for a capture the server's user cannot read; its message is the whole text. */
class UnreadableCaptureError extends Error {}

/** Throws the named error before a tool reads a capture the server's user cannot read; a readable capture passes. */
function refuseUnreadableCapture(dir: string, runId: string, captureRoot: string): void {
  const code = unreadableCaptureCode(dir);
  if (code) throw new UnreadableCaptureError(captureUnavailableText(runId, code, newestReadableCaptureRunId(captureRoot)));
}

/** The assembled captures of the capture root, latest first (the order every "latest" answer uses); each entry says
 *  whether the server's user can read the capture. */
export function listCaptures(captureRoot: string): McpToolResult {
  try {
    if (!String(captureRoot ?? '').trim() || !existsSync(captureRoot)) {
      throw new Error('no capture root is configured or it does not exist');
    }
    const captures = listCaptureDirs(captureRoot);
    return jsonResult({
      schema: 'labview-benchmark-actor/capture-list@v1',
      count: captures.length,
      latest: captures.length > 0 ? captures[0].runId : null,
      listed: Math.min(captures.length, MAX_LISTED_CAPTURES),
      captures: captures
        .slice(0, MAX_LISTED_CAPTURES)
        .map((capture, index) => ({ runId: capture.runId, latest: index === 0, readable: captureIsReadable(capture.dir) }))
    });
  } catch (error) {
    return captureToolError(error, captureRoot);
  }
}

/** Which launch settings are present, as states only (a client shows the answer to its user: no path). */
export function serverLaunchInfo(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const state = (value: unknown): string => (String(value ?? '').trim() ? 'present' : 'missing');
  return {
    captureRoot: state(env.LBA_CAPTURE_ROOT),
    lbabus: state(env.LBA_LBABUS_PATH) === 'present' ? 'path given' : 'from PATH',
    ffmpeg: state(env.LBA_FFMPEG_PATH),
    netHosts: state(env.COLLAB_NET_HOSTS),
    netLog: state(env.COLLAB_NET_LOG),
    uiRoot: state(env.LBA_ECOSYSTEM_UI_ROOT)
  };
}

/** The GPU series of one assembled local capture (metadata only), strided to at most 1000 samples. */
export function captureGpuSeries(captureRoot: string, runId: string): Record<string, unknown> {
  const capture = resolveCaptureDir(captureRoot, runId);
  refuseUnreadableCapture(capture.dir, capture.runId, captureRoot);
  const record = JSON.parse(readFileSync(path.join(capture.dir, 'capture.json'), 'utf8')) as { startMs?: unknown; gpu?: Record<string, unknown> };
  if (!record.gpu) {
    return { runId: capture.runId, gpu: { available: false, reason: 'this capture predates GPU sampling (capture.json has no gpu block)' } };
  }
  const samples = Array.isArray(record.gpu.samples) ? record.gpu.samples : [];
  const stride = Math.max(1, Math.ceil(samples.length / MAX_SERIES_GPU_SAMPLES));
  return {
    runId: capture.runId,
    startMs: record.startMs,
    gpu: { ...record.gpu, sampleStride: stride, samples: samples.filter((_, i) => i % stride === 0) }
  };
}

/** Read the deterministic bundled mprr series and project it into a stable, hashed envelope. With a runId, the
 *  envelope also carries that capture's GPU series (`capture`); without one it is unchanged. */
export async function getBenchmarkSeries(
  root: string = repoRoot,
  args?: { runId?: string },
  captureRoot: string = process.env.LBA_CAPTURE_ROOT ?? ''
): Promise<McpToolResult> {
  let capture: Record<string, unknown> | undefined;
  if (args?.runId) {
    try {
      capture = captureGpuSeries(captureRoot, args.runId);
    } catch (error) {
      return captureToolError(error instanceof UnreadableCaptureError ? error : `capture ${args.runId} unavailable: ${errorText(error)}`, captureRoot);
    }
  }
  try {
    const raw = readFileSync(path.join(root, 'media', 'mprr-series.json'), 'utf8');
    const series = JSON.parse(raw) as Array<{ t: number; v: number }>;
    const seriesHash = createHash('sha256').update(JSON.stringify(series)).digest('hex');
    const envelope = {
      schema: 'labview-benchmark-actor/benchmark-series@v1',
      points: series.length,
      seriesHash,
      series,
      ...(capture ? { capture } : {})
    };
    return { content: [{ type: 'text', text: JSON.stringify(envelope, null, 2) }] };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Tool error: benchmark series unavailable: ${errorText(error)}` }],
      isError: true
    };
  }
}

/** The live-only `lbabus net` bus config for the MCP tools (LBA-REQ-066, ADR-0046, net-only), from env passed by
 *  the extension at server launch (busEnvFromConfig): COLLAB_NET_HOSTS + COLLAB_NET_LOG. The
 *  GitHub-Discussion transport opt-out was removed off-Discussions step 7. */
function busNetConfig(): { netHosts: string; netLog: string } {
  return {
    netHosts: (process.env.COLLAB_NET_HOSTS ?? '').trim(),
    netLog: (process.env.COLLAB_NET_LOG ?? '').trim()
  };
}

/** The `lbabus net poll` argv for polling the local receive-log (net-only). */
export function pollBusArgs(tail: number): string[] {
  const { netLog } = busNetConfig();
  return ['net', 'poll', ...(netLog ? ['--log', netLog] : []), '--tail', String(tail)];
}

/** The `lbabus net send` argv for posting a coordination note to the peer host(s) (net-only; graceful no-op). */
export function postNoteArgs(message: string): string[] {
  const { netHosts } = busNetConfig();
  return ['net', 'send', ...(netHosts ? ['--hosts', netHosts] : ['--skip-if-no-peer']), '--type', 'NOTE', '--message', message];
}

/** The answer of a coordination tool that has nothing to do at this launch: a no-op, not an error (ADR-0045),
 *  in the terms of this server. The CLI's own hint names settings of the extension and of the CLI's environment
 *  that a server started from a client's listing does not read, and arrives as a `[stderr]` line (found through
 *  Nigel on 24 December 2026: both tools answered that way). No path. */
export function unconfiguredBusResult(tool: 'poll_coordination_bus' | 'post_coordination_note'): McpToolResult {
  const text = tool === 'poll_coordination_bus'
    ? 'poll_coordination_bus: nothing to poll, because no receive log is configured for this server. ' +
      'Start the server with --net-log <receive log file>, then poll again.'
    : 'post_coordination_note: the note was not sent, because no peer host is configured for this server. ' +
      'Start the server with --net-hosts <hosts>, then post again.';
  return { content: [{ type: 'text', text }] };
}

export function pollCoordinationBus(tail: number): Promise<McpToolResult> {
  const { netLog } = busNetConfig();
  return netLog ? runLbabus(pollBusArgs(tail), 30000) : Promise.resolve(unconfiguredBusResult('poll_coordination_bus'));
}

export function postCoordinationNote(message: string): Promise<McpToolResult> {
  const { netHosts } = busNetConfig();
  return netHosts ? runLbabus(postNoteArgs(message), 20000) : Promise.resolve(unconfiguredBusResult('post_coordination_note'));
}

function jsonResult(value: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}
/** The capture-mutating tools over LBA_CAPTURE_ROOT. Clips stay inside the capture directory; results are receipts. */
export function createCaptureToolDeps(
  captureRoot: string,
  root: string = repoRoot,
  options: { run?: ClipRunner; ffmpeg?: string } = {}
): Pick<BenchmarkActorMcpToolDeps, 'exportCaptureClip' | 'addCaptureMarker' | 'removeCaptureMarker'> {
  const captureError = (error: unknown): McpToolResult => captureToolError(error, captureRoot);
  return {
    async exportCaptureClip(args: ExportCaptureClipArgs): Promise<McpToolResult> {
      try {
        const { dir, runId } = resolveCaptureDir(captureRoot, args.runId);
        refuseUnreadableCapture(dir, runId, captureRoot);
        const { runId: _runId, ...clipOptions } = args;
        return jsonResult(await exportCaptureClip(dir, clipOptions, { ffmpeg: options.ffmpeg ?? clipFfmpegCommand(), run: options.run }));
      } catch (error) {
        return captureError(error);
      }
    },
    async addCaptureMarker(args: AddCaptureMarkerArgs): Promise<McpToolResult> {
      try {
        const capture = resolveCaptureDir(captureRoot, args.runId);
        refuseUnreadableCapture(capture.dir, capture.runId, captureRoot);
        const capturePath = path.join(capture.dir, 'capture.json');
        const record = JSON.parse(readFileSync(capturePath, 'utf8')) as Parameters<typeof buildAgentCueMarker>[0];
        if (args.instantMs !== undefined) refuseInstantPastLastFrame(record.frames, args.instantMs);
        const marker = buildAgentCueMarker(record, args, await loadMarkerImageGrab(root));
        const existing = Array.isArray(record.markers) ? (record.markers as unknown[]) : [];
        const count = appendCaptureMarker(capturePath, marker);
        // An exact twin of a stored cue is not appended again (#138): report the stored one.
        const twin = count > existing.length ? -1 : existing.findIndex((m) => isTwinMarker(m, marker));
        if (twin >= 0) return jsonResult({ runId: capture.runId, markerIndex: twin, marker: existing[twin] });
        return jsonResult({ runId: capture.runId, markerIndex: count - 1, marker });
      } catch (error) {
        return captureError(error);
      }
    },
    // LBA-REQ-115: one marker by id or index; the result names it and the count left.
    async removeCaptureMarker(args: RemoveCaptureMarkerArgs): Promise<McpToolResult> {
      try {
        const capture = resolveCaptureDir(captureRoot, args.runId);
        refuseUnreadableCapture(capture.dir, capture.runId, captureRoot);
        const { runId: _runId, ...ref } = args;
        const removed = removeCaptureMarkerByRef(path.join(capture.dir, 'capture.json'), ref);
        return jsonResult({ runId: capture.runId, markerIndex: removed.index, marker: removed.marker, markers: removed.remaining });
      } catch (error) {
        return captureError(error);
      }
    }
  };
}

/** One sentence per setting the launching client did not provide, told to the client's model in the
 *  `initialize` instructions (no path, no user name). */
export function describeLaunchLimits(env: NodeJS.ProcessEnv = process.env): string[] {
  const limits: string[] = [];
  if (!String(env.LBA_CAPTURE_ROOT ?? '').trim()) {
    limits.push(
      'No capture root was given at launch, so list_captures, export_capture_clip, add_capture_marker and ' +
        'remove_capture_marker and the lba-capture resources answer "Tool error: no capture root is configured" until the server is ' +
        'started with --capture-root (or LBA_CAPTURE_ROOT).'
    );
  }
  if (!String(env.COLLAB_NET_HOSTS ?? '').trim()) {
    limits.push(
      'No coordination-bus hosts were given at launch: poll_coordination_bus reads only the local receive log ' +
        'and post_coordination_note posts nothing (--net-hosts, --net-log).'
    );
  }
  return limits;
}

export function createServerDeps(): BenchmarkActorMcpToolDeps {
  const captureRoot = process.env.LBA_CAPTURE_ROOT ?? '';
  return {
    serverVersion: readServerVersion(),
    limits: describeLaunchLimits(),
    getServerInfo: () => Promise.resolve(jsonResult({ name: BENCHMARK_ACTOR_MCP_SERVER_NAME, version: readServerVersion(), protocolVersion: BENCHMARK_ACTOR_MCP_PROTOCOL_VERSION, launch: serverLaunchInfo() })),
    listCaptures: () => Promise.resolve(listCaptures(captureRoot)),
    getHostCapabilities: () => runLbabus(['capabilities'], 15000),
    getBenchmarkSeries: (args) => getBenchmarkSeries(repoRoot, args, captureRoot),
    ...createCaptureToolDeps(captureRoot),
    pollCoordinationBus: ({ tail }) => pollCoordinationBus(tail),
    postCoordinationNote: ({ message }) => postCoordinationNote(message),
    captureResources: createActiveCaptureResourceProvider(captureRoot),
    uiResources: createEcosystemUiPageProvider(process.env.LBA_ECOSYSTEM_UI_ROOT ?? '')
  };
}

// Fold the ACG corroboration-grid tools into THIS server from the bundled dep-free engines
// (out/acg-mcp-bundle/, staged by scripts/stage-acg-mcp.mjs), so agents get the grid tools from the single
// shipped extension binary rather than a sibling experiments/acg-mcp/server.mjs (LBA-REQ-029). The engines are
// ESM .mjs and this entrypoint compiles to CommonJS, so use a real dynamic import() (hidden from tsc's
// down-levelling via new Function) to load them. If the bundle is absent, the grid tools are simply not
// offered (the core tools still work) -- degrade, do not crash.
const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<Record<string, unknown>>;

export async function loadAcgGridTools(deps: BenchmarkActorMcpToolDeps, root: string = repoRoot): Promise<void> {
  try {
    const bundlePath = path.join(root, 'out', 'acg-mcp-bundle', 'acg-mcp', 'grid-tools.mjs');
    const grid = await dynamicImport(pathToFileURL(bundlePath).href);
    const gridTools = grid.ACG_GRID_TOOLS as BenchmarkActorMcpToolDeps['extraTools'];
    const gridDispatch = grid.dispatchGridTool as ((name: string, args: unknown) => unknown) | undefined;
    const GridArgError = grid.McpArgumentError as (new (message?: string) => Error) | undefined;
    if (!Array.isArray(gridTools) || typeof gridDispatch !== 'function') {
      return;
    }
    const mutable = deps as { extraTools?: BenchmarkActorMcpToolDeps['extraTools']; dispatchExtraTool?: BenchmarkActorMcpToolDeps['dispatchExtraTool'] };
    mutable.extraTools = gridTools;
    mutable.dispatchExtraTool = (name: string, args: unknown) => {
      try {
        return gridDispatch(name, args);
      } catch (error) {
        // Bridge the bundled grid's own McpArgumentError to this server's, so a bad arg rides the isError envelope.
        if (GridArgError && error instanceof GridArgError) {
          throw new McpArgumentError(errorText(error));
        }
        throw error;
      }
    };
  } catch (error) {
    process.stderr.write(`ACG grid tools unavailable (bundle not loaded): ${errorText(error)}\n`);
  }
}

function writeResponse(response: unknown): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

async function dispatchLine(line: string, deps: BenchmarkActorMcpToolDeps): Promise<void> {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let message: JsonRpcRequest;
  try {
    message = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  const response = await handleBenchmarkActorMcpMessage(message, deps);
  if (response !== null) {
    writeResponse(response);
  }
}

function dispatchLineSafely(line: string, deps: BenchmarkActorMcpToolDeps): void {
  void dispatchLine(line, deps).catch((error: unknown) => {
    process.stderr.write(`dispatch error: ${errorText(error)}\n`);
  });
}

/** Run the stdio server. The launch switches (`--capture-root <dir>` and the others, see mcpLaunchSettings)
 *  are applied to the environment before the tool dependencies are built, so a client that can pass only a
 *  command and its arguments gets the same settings the extension passes. A malformed argument prints the
 *  usage on stderr and ends the process with exit code 2 before anything is read. Returns the exit code to
 *  end with, or undefined to serve until stdin ends. */
export async function runBenchmarkActorMcpServer(argv: readonly string[] = process.argv.slice(2)): Promise<number | undefined> {
  const parsed = parseMcpLaunchArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n${MCP_LAUNCH_USAGE}\n`);
    return 2;
  }
  if (parsed.help) {
    process.stderr.write(`${MCP_LAUNCH_USAGE}\n`);
    return 0;
  }
  applyMcpLaunchSettings(parsed.settings);
  const deps = createServerDeps();
  await loadAcgGridTools(deps);
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      dispatchLineSafely(line, deps);
      newlineIndex = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    if (buffer.trim().length > 0) {
      dispatchLineSafely(buffer, deps);
    }
  });
  // Quiet by default: a client folds a server's stderr into its error text (found through Nigel), so the ready
  // line is printed only on request (`--verbose`).
  if (process.env[MCP_VERBOSE_ENV] === '1') {
    process.stderr.write('labview-benchmark-actor MCP server ready (stdio, newline-delimited JSON-RPC)\n');
  }
  return undefined;
}

if (require.main === module) {
  void runBenchmarkActorMcpServer().then((code) => {
    if (code !== undefined) {
      process.exit(code);
    }
  });
}
