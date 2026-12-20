import * as vscode from 'vscode';
import { execFile, spawn, spawnSync, ChildProcess } from 'node:child_process';
import { readFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, existsSync, watch, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { freemem, homedir, userInfo } from 'node:os';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as path from 'node:path';

import { registerBenchmarkActorMcpServerProvider } from './mcp/benchmarkActorMcpServerProvider';
import { ActiveCapturePlane, ActiveCaptureState, buildActiveCaptureSession, newCaptureRunId, writeActiveCaptureSession } from './captureSession';
import { exportCaptureClip, parseClipArgs } from './captureClip';
import { captureOffsetAtBoundary, captureOffsetPair } from './captureOffsets';
import {
  appendCaptureMarker,
  isTwinMarker,
  listCaptureDirs,
  MarkerImageGrabFn,
  MAX_MARKER_LABEL_LENGTH,
  removeCaptureMarker,
  removeCaptureMarkersAt,
  resolveCaptureDir,
  restoreCaptureMarker,
  validateMarkerLabel
} from './captureMarkers';
import { GpuSampler, gpuSeriesReport, nvidiaSmiRunner, startGpuSampler } from './gpuSamples';
import { assembleCaptureFromDir, CaptureBuilder, frameFilesInSequence, LaunchCaptureRecord, readResourceSamples } from './captureAssemble';
import { CAPTURE_STORAGE_ROOT_SETTING, CaptureStorage, captureMinFreeBytes, DEFAULT_CAPTURE_MIN_FREE_GIB, preflightCaptureStorage, resolveCaptureStorage } from './captureStorage';
import { admitCaptureRing, CaptureRing, captureRingBytes, DEFAULT_CAPTURE_RING_MIB, type RecorderExit, recorderExitFailure, stopRecorder } from './captureRing';
import { frameSourceReport, frameSourceStallMs, FrameSourceWatch, type FrameSourceStatus } from './frameSourceWatch';
import { CaptureTdmsSink, TDMS_RAM_RESERVE_BYTES, tdmsFailureLines, tdmsStartFailureStatus, tdmsStateLine, type CaptureTdmsStatus } from './captureTdms';
import { ffmpegMetadataFilterHelpText, ffmpegRunnable, ffmpegVersionText, resolveFfmpegCommand } from './captureHost';
import { type FrameClockState, frameGrabMaxAgeMs, FrameGrabStamper, FrameGrabTimesReader } from './frameGrabTimes';
import { registerHumanTasks } from './humanTasks';
import {
  checkDrsTraces, detectDrs, draftDrsFindings, type DrsPaths, drsFailureMessage, forgetReviewedStationRoot, recordReviewedStationRoot, reviewedStationRoot,
  runDrs,
} from './drsRuntime';
import {
  captureUtcOffset,
  hasNoTraces,
  listTraceFiles,
  NI_TRACE_SAVE_URL,
  NITRACES_DIR,
  TRACE_CHECK_UNSUPPORTED,
  TRACE_GUIDE_MESSAGE,
  TRACE_GUIDE_STEPS,
  TRACE_WATCH_POLL_MS,
  traceCheckFailure,
  traceCheckLines,
  type TraceCheckOutcome,
  TraceCheckQueue,
  traceFindingsText,
  TraceFolderWatcher,
  traceGate,
  traceRunKey,
  traceSetIdentity,
  traceInputsText,
  traceStatusText,
} from './traceCheck';
import { checkTracePaths, collectTraces, spawnTraceCollector } from './traceCollect';
import {
  ABANDON_TRACES,
  readTraceAttachment,
  removeEmptyRunFolder,
  RETRY_COLLECTION,
  TRACE_COLLECTION_GUIDE,
  TRACE_INBOX_ARMED_DETAIL,
  TRACE_INBOX_ARMED_MESSAGE,
  TraceAttachments,
  traceAttachmentPolicy,
  traceInboxPath,
  TRACES_SAVED,
  traceStartProblem,
  validateAbandonReason,
} from './traceLifecycle';
import { resolveLbabusExecutable } from './lbabusPath';
import { reviewerStationForEnvironment } from './reviewerStation';
import {
  achievedFramesPerSecond,
  type CaptureMetadata,
  captureMaxFps,
  captureMetadataForPlatform,
  CaptureWorkload,
  DEFAULT_CAPTURE_MAX_FPS,
  desktopCaptureInterval,
  FRAME_GRAB_TIMES_FILE,
  ffmpegFrameGrabTimesSupported,
  ffmpegPassthroughArgs,
  ffmpegPipeCaptureArgsForPlatform,
  gnomeScreencastScript,
  labviewCandidatesForPlatform,
  parseX11DisplaySize,
  resourceSamplerCommand,
  WAYLAND_FRAME_TIMES_FILE,
  waylandFrameExtractionArgs,
  waylandFrameTimes,
  windowsSamplerScript,
  x11DisplayForCapture,
} from './capturePlatform';
import { readRecordedRunClassification, runClassificationSetting } from './runClassification';
import { fileFindingsFromRun, findingsResultLines } from './findingDrafts';
import { GitHubIssueWriter } from './githubIssueWriter';
import { fileWithConfirmation } from './issueFiling';
import { createVsCodeConfirm, type FilingIdentity, signInForFiling } from './issueFilingVsCode';
import { readDrsPinIdentity } from './drsPin';
import { ecosystemInstallerFiles, machineSbomPath, machineSbomProvider, type MachineSubject, readRecordedMachineSbom, regenerateMachineSbom } from './machineSbom';

// Re-exported: these moved into vscode-free modules shared with the local-model loop CLI (#134 slice 4).
export { assembleCaptureFromDir, AssembleCaptureExtras, frameFilesInSequence, readResourceSamples } from './captureAssemble';
export { ffmpegRunnable } from './captureHost';
export const samplerScript = windowsSamplerScript;

const execFileAsync = promisify(execFile);

// The labview-benchmark-actor extension packages the standalone agentic infrastructure (LBA-REQ-001): it
// surfaces the cross-plane coordination bus (`lbabus`) inside the VS Code host so an operator can observe
// host capabilities, poll the coordination bus, and post a coordination note from the IDE. The extension
// depends only on `vscode` + Node built-ins -- no external prototype-private module on its graph.

const CLI = resolveLbabusExecutable();

async function probeCommand(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 10000,
      windowsHide: true,
    });
    return (stdout.trim() || stderr.trim()) || null;
  } catch {
    return null;
  }
}

async function nativeHostCapabilities(): Promise<string[]> {
  const [docker, vagrant, virtualBox, vmware] = await Promise.all([
    probeCommand('docker', ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}} engine {{.Server.Version}}']),
    probeCommand('vagrant', ['--version']),
    probeCommand('VBoxManage', ['--version']),
    probeCommand('vmrun', ['list']),
  ]);
  const lines = [
    `native host capability fallback — ${process.platform}/${process.arch}, Node ${process.version}`,
    `  [${docker ? 'yes' : ' no'}] docker       ${docker ?? 'not installed or daemon unavailable'}`,
    `  [${vagrant ? 'yes' : ' no'}] vagrant      ${vagrant ?? 'not installed'}`,
    `  [${virtualBox ? 'yes' : ' no'}] virtualbox   ${virtualBox ? `VirtualBox ${virtualBox}` : 'VBoxManage not found'}`,
    `  [${vmware ? 'yes' : ' no'}] vmware       ${vmware?.split(/\r?\n/)[0] ?? 'vmrun not found'}`,
  ];
  if (process.platform === 'win32') {
    const labview64 = 'C:\\Program Files\\National Instruments\\LabVIEW 2026\\LabVIEW.exe';
    const labview32 = 'C:\\Program Files (x86)\\National Instruments\\LabVIEW 2026\\LabVIEW.exe';
    const labviewCli = await probeCommand('where.exe', ['LabVIEWCLI.exe']);
    lines.push(
      `  [${existsSync(labview64) ? 'yes' : ' no'}] labview-x64  ${existsSync(labview64) ? labview64 : 'not installed'}`,
      `  [${existsSync(labview32) ? 'yes' : ' no'}] labview-x86  ${existsSync(labview32) ? labview32 : 'not installed'}`,
      `  [${labviewCli ? 'yes' : ' no'}] labview-cli  ${labviewCli?.split(/\r?\n/)[0] ?? 'not on PATH'}`,
    );
  }
  return lines;
}

function getOutput(context: vscode.ExtensionContext): vscode.OutputChannel {
  const channel = vscode.window.createOutputChannel('LabVIEW Benchmark Actor');
  context.subscriptions.push(channel);
  return channel;
}

async function runCli(output: vscode.OutputChannel, args: string[], timeoutMs: number): Promise<void> {
  output.appendLine(`$ ${CLI} ${args.join(' ')}`);
  try {
    const { stdout, stderr } = await execFileAsync(CLI, args, { timeout: timeoutMs });
    if (stderr.trim().length > 0) {
      output.appendLine(stderr.trimEnd());
    }
    output.appendLine(stdout.trimEnd());
    output.show(true);
  } catch (err) {
    if (args[0] === 'capabilities' && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      output.appendLine('lbabus is not installed; showing the built-in read-only capability fallback.');
      for (const line of await nativeHostCapabilities()) output.appendLine(line);
      output.show(true);
      void vscode.window.showWarningMessage(
        'lbabus is not installed. Host capabilities were shown with the built-in fallback; install lbabus to enable coordination-bus commands.'
      );
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    output.appendLine(`error: ${message}`);
    output.show(true);
    void vscode.window.showErrorMessage(
      `${CLI} failed: ${message}. Install the coordination CLI (see the repository INSTALL notes).`
    );
  }
}

// A per-load nonce so the webview CSP can allow exactly our scripts (no inline/eval, no remote origins).
function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i += 1) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

// The demo benchmark metric (cpu% shaped) used only when the bundled mprr series is unavailable.
const DEMO_SERIES: Array<{ t: number; v: number }> = [
  { t: 0, v: 40 },
  { t: 100, v: 44 },
  { t: 200, v: 58 },
  { t: 300, v: 63 },
  { t: 400, v: 55 },
  { t: 500, v: 71 },
  { t: 600, v: 66 },
  { t: 700, v: 48 },
];

// Load the benchmark series the viewer renders. The build (scripts/stage-media.mjs) generates
// media/mprr-series.json from the committed mprr short-packet fixture via the absorbed ring core, so the
// DEPLOYED viewer renders REAL mprr ring-buffer data. Falls back to the demo series if the bundled file is
// missing/unreadable (e.g. a bare test harness), so the viewer always has a valid series.
function loadSeries(extensionUri: vscode.Uri): Array<{ t: number; v: number }> {
  try {
    const path = vscode.Uri.joinPath(extensionUri, 'media', 'mprr-series.json').fsPath;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((s) => s && typeof s.t === 'number' && typeof s.v === 'number')
    ) {
      return parsed;
    }
  } catch {
    /* fall back to the demo series */
  }
  return DEMO_SERIES;
}

// Build the LBA-REQ-004 benchmark-viewer webview HTML: a strict CSP (default-src 'none'; scripts only via the
// nonce + the webview resource origin), a non-executed JSON series data block, and the media/viewer.js module
// (which imports the shipped, unit-tested media/viewerCursor.mjs and renders the draggable time cursor).
function viewerHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = getNonce();
  const viewerJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'viewer.js'));
  const cspSource = webview.cspSource;
  // The deployed viewer renders the real mprr ring-buffer series (build-generated); demo is the fallback.
  const series = loadSeries(extensionUri);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource}; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Benchmark Viewer</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
  #chart { width: 100%; height: auto; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); }
  #readout { margin-top: 8px; font-family: var(--vscode-editor-font-family, monospace); }
  .hint { opacity: 0.7; font-size: 0.9em; margin-top: 4px; }
</style>
</head>
<body>
  <h3>Benchmark run viewer <span class="hint">(LBA-REQ-004)</span></h3>
  <svg id="chart" viewBox="0 0 800 240" role="img" aria-label="benchmark metric over time with a draggable time cursor"></svg>
  <div id="readout" aria-live="polite"></div>
  <div class="hint">Drag on the chart or use Left/Right arrows and Home/End to move the time cursor.</div>
  <script type="application/json" id="lba-series" nonce="${nonce}">${JSON.stringify(series)}</script>
  <script type="module" nonce="${nonce}" src="${viewerJs}"></script>
</body>
</html>`;
}

// --- Real benchmark UI surfaces (single run / trend / frame correlator) -------------------------------------
// The extension ships the REAL committed LabVIEW launch record + 5-run trend (staged into media/ by
// scripts/stage-media.mjs) and renders them with the PURE, gated builders (media/benchmark-panels.mjs). The
// builders are ESM; tsc emits CommonJS, which downlevels a literal `import()` to `require()` (cannot load
// ESM). This indirection keeps a GENUINE dynamic import so the host loads the staged, self-contained ESM
// builder modules natively -- single-source with the local gates.
const importEsm: (specifier: string) => Promise<Record<string, unknown>> = new Function(
  's',
  'return import(s);'
) as (specifier: string) => Promise<Record<string, unknown>>;

interface PanelBuilders {
  buildBenchmarkPanelHtml(record: unknown, nonce: string): string;
  buildTrendPanelHtml(trend: unknown, nonce: string): string;
  buildCrossPlaneTrendPanelHtml(receipt: unknown, winTrend: unknown, linuxTrend: unknown, nonce: string): string;
  buildResourcePanelHtml(rc: unknown, nonce: string): string;
  buildCrossPlaneResourcePanelHtml(receipt: unknown, nonce: string): string;
}

let panelBuildersPromise: Promise<PanelBuilders> | undefined;

function mediaEsmUrl(extensionUri: vscode.Uri, file: string): string {
  return pathToFileURL(vscode.Uri.joinPath(extensionUri, 'media', file).fsPath).href;
}
function loadPanelBuilders(extensionUri: vscode.Uri): Promise<PanelBuilders> {
  if (!panelBuildersPromise) {
    panelBuildersPromise = importEsm(mediaEsmUrl(extensionUri, 'benchmark-panels.mjs')) as unknown as Promise<PanelBuilders>;
  }
  return panelBuildersPromise;
}
function loadBenchmarkJson(extensionUri: vscode.Uri, file: string): Record<string, unknown> {
  const path = vscode.Uri.joinPath(extensionUri, 'media', file).fsPath;
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

// The mesh-stress calibration ANALYSIS VIEW builder (overview.md §3.6 / VW-1, LBA-REQ-032): a self-contained,
// script-free ESM module staged to media/, loaded natively like the other pure builders.
interface MeshViewBuilder {
  buildMeshCalibrationHtml(receipt: unknown, opts: { cspSource: string }): string;
}
let meshViewBuilderPromise: Promise<MeshViewBuilder> | undefined;
function loadMeshViewBuilder(extensionUri: vscode.Uri): Promise<MeshViewBuilder> {
  if (!meshViewBuilderPromise) {
    meshViewBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'meshCalibrationView.mjs')) as unknown as Promise<MeshViewBuilder>;
  }
  return meshViewBuilderPromise;
}

// The concurrent mesh BOARD builder (overview.md §3.6 / VW-1, LBA-REQ-032): a self-contained, script-free ESM
// module that renders a concurrent-actors receipt as a live mesh snapshot (one tile per simultaneous actor).
interface MeshBoardBuilder {
  buildMeshBoardHtml(receipt: unknown, opts: { cspSource: string }): string;
}
let meshBoardBuilderPromise: Promise<MeshBoardBuilder> | undefined;
function loadMeshBoardBuilder(extensionUri: vscode.Uri): Promise<MeshBoardBuilder> {
  if (!meshBoardBuilderPromise) {
    meshBoardBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'meshBoardView.mjs')) as unknown as Promise<MeshBoardBuilder>;
  }
  return meshBoardBuilderPromise;
}

function makeBenchmarkPanel(
  context: vscode.ExtensionContext,
  id: string,
  title: string,
  enableScripts: boolean
): vscode.WebviewPanel {
  return vscode.window.createWebviewPanel(id, title, vscode.ViewColumn.Active, {
    enableScripts,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
  });
}

function reportUiError(output: vscode.OutputChannel, label: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  output.appendLine(`${label}: error: ${message}`);
  output.show(true);
  void vscode.window.showErrorMessage(`${label} failed: ${message}`);
}

async function openBenchmarkRunCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const panels = await loadPanelBuilders(context.extensionUri);
    const record = loadBenchmarkJson(context.extensionUri, 'labview-launch-record.json');
    const panel = makeBenchmarkPanel(context, 'lbaBenchmarkRun', 'Benchmark Run', false);
    panel.webview.html = panels.buildBenchmarkPanelHtml(record, getNonce());
  } catch (err) {
    reportUiError(output, 'Open Benchmark Run', err);
  }
}

async function openBenchmarkTrendCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const panels = await loadPanelBuilders(context.extensionUri);
    const trend = loadBenchmarkJson(context.extensionUri, 'labview-launch-trend.json');
    const panel = makeBenchmarkPanel(context, 'lbaBenchmarkTrend', 'Benchmark Trend', false);
    panel.webview.html = panels.buildTrendPanelHtml(trend, getNonce());
  } catch (err) {
    reportUiError(output, 'Open Benchmark Trend', err);
  }
}

async function openCrossPlaneTrendCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const panels = await loadPanelBuilders(context.extensionUri);
    const receipt = loadBenchmarkJson(context.extensionUri, 'cross-plane-trend-receipt.json');
    const winTrend = loadBenchmarkJson(context.extensionUri, 'labview-launch-trend-win.json');
    const linuxTrend = loadBenchmarkJson(context.extensionUri, 'labview-launch-trend.json');
    const panel = makeBenchmarkPanel(context, 'lbaCrossPlaneTrend', 'Cross-Plane Benchmark Trend', false);
    panel.webview.html = panels.buildCrossPlaneTrendPanelHtml(receipt, winTrend, linuxTrend, getNonce());
  } catch (err) {
    reportUiError(output, 'Open Cross-Plane Trend', err);
  }
}

async function openResourceProfileCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const panels = await loadPanelBuilders(context.extensionUri);
    const rc = loadBenchmarkJson(context.extensionUri, 'labview-launch-resource-correlation.json');
    const panel = makeBenchmarkPanel(context, 'lbaResourceProfile', 'Benchmark Resource Profile', false);
    panel.webview.html = panels.buildResourcePanelHtml(rc, getNonce());
  } catch (err) {
    reportUiError(output, 'Open Resource Profile', err);
  }
}

async function openCrossPlaneResourceCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const panels = await loadPanelBuilders(context.extensionUri);
    const receipt = loadBenchmarkJson(context.extensionUri, 'resource-cross-plane-receipt.json');
    const panel = makeBenchmarkPanel(context, 'lbaCrossPlaneResource', 'Cross-Plane Resource Agreement', false);
    panel.webview.html = panels.buildCrossPlaneResourcePanelHtml(receipt, getNonce());
  } catch (err) {
    reportUiError(output, 'Open Cross-Plane Resource Profile', err);
  }
}

// The mesh-stress calibration ANALYSIS VIEW panel (overview.md §3.6 / VW-1, LBA-REQ-032): renders the staged
// live-ladder receipt with the script-free mesh view builder. Feeds the panel's own cspSource so the
// (image-free) CSP is host-correct.
async function openMeshCalibrationCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const view = await loadMeshViewBuilder(context.extensionUri);
    const receipt = loadBenchmarkJson(context.extensionUri, 'mesh-live-ladder-receipt.json');
    const panel = makeBenchmarkPanel(context, 'lbaMeshCalibration', 'Mesh-Stress Calibration', false);
    panel.webview.html = view.buildMeshCalibrationHtml(receipt, { cspSource: panel.webview.cspSource });
  } catch (err) {
    reportUiError(output, 'Open Mesh-Stress Calibration', err);
  }
}

// The concurrent mesh BOARD panel (overview.md §3.6 / VW-1, LBA-REQ-032): renders the staged concurrent-actors
// receipt with the script-free board builder -- a live snapshot of which actor is stressed and how much.
async function openMeshBoardCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const view = await loadMeshBoardBuilder(context.extensionUri);
    const receipt = loadBenchmarkJson(context.extensionUri, 'mesh-concurrent-actors-receipt.json');
    const panel = makeBenchmarkPanel(context, 'lbaMeshBoard', 'Concurrent Mesh Board', false);
    panel.webview.html = view.buildMeshBoardHtml(receipt, { cspSource: panel.webview.cspSource });
  } catch (err) {
    reportUiError(output, 'Open Concurrent Mesh Board', err);
  }
}

// --- Language Model Tools (Copilot agent mode) --------------------------------------------------------------
// So a Copilot AGENT can DRIVE the extension from a prompt (open a benchmark panel; summarize the captured
// numbers). The tools reuse the SAME panel command handlers + staged fixtures the human UI uses. Guarded: a
// no-op on hosts predating the stable LanguageModelTool API (VS Code 1.101+), exactly like the MCP provider.
type LmToolInvoke = (options: { input?: Record<string, unknown> }, token: unknown) => Promise<unknown>;
interface LmApi {
  registerTool?(name: string, tool: { invoke: LmToolInvoke }): vscode.Disposable;
}

// Build a LanguageModelToolResult when the API classes exist; fall back to a plain shape otherwise.
function lmTextResult(text: string): unknown {
  const g = vscode as unknown as {
    LanguageModelToolResult?: new (parts: unknown[]) => unknown;
    LanguageModelTextPart?: new (t: string) => unknown;
  };
  if (g.LanguageModelToolResult && g.LanguageModelTextPart) {
    return new g.LanguageModelToolResult([new g.LanguageModelTextPart(text)]);
  }
  return { content: [{ type: 'text', value: text }] };
}

type PanelOpener = (context: vscode.ExtensionContext, output: vscode.OutputChannel) => Promise<void>;
const BENCHMARK_PANEL_OPENERS: Record<string, { title: string; open: PanelOpener }> = {
  run: { title: 'Benchmark Run', open: openBenchmarkRunCommand },
  trend: { title: 'Benchmark Trend', open: openBenchmarkTrendCommand },
  frameCorrelator: { title: 'Benchmark Frame Correlator', open: openFrameCorrelatorCommand },
  crossPlaneTrend: { title: 'Cross-Plane Benchmark Trend', open: openCrossPlaneTrendCommand },
  resourceProfile: { title: 'Benchmark Resource Profile', open: openResourceProfileCommand },
  crossPlaneResource: { title: 'Cross-Plane Resource Agreement', open: openCrossPlaneResourceCommand },
  meshCalibration: { title: 'Mesh-Stress Calibration', open: openMeshCalibrationCommand },
  meshBoard: { title: 'Concurrent Mesh Board', open: openMeshBoardCommand },
};

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function numOrQ(v: unknown): string {
  return typeof v === 'number' ? String(v) : '?';
}

// A plain-text summary of the extension's captured benchmark evidence, read from the staged fixtures so it is
// always the real numbers the panels render. The agent uses this to EXPLAIN the panels.
function benchmarkSummaryText(context: vscode.ExtensionContext): string {
  const lines: string[] = [
    'LabVIEW Benchmark Actor — real captured LabVIEW IDE-launch benchmark evidence (shipped in the extension):',
  ];
  const read = (f: string): Record<string, unknown> | null => {
    try {
      return loadBenchmarkJson(context.extensionUri, f);
    } catch {
      return null;
    }
  };
  const rec = read('labview-launch-record.json');
  if (rec) {
    const span = (Array.isArray(rec.spans) ? rec.spans : []).map(asRecord).find((s) => s.id === 'launchMs') ?? {};
    const frame = (Array.isArray(rec.frames) ? rec.frames : []).map(asRecord).find((f) => f.settled) ?? {};
    const detail = asRecord(rec.sourceDetail);
    lines.push(
      `• Single run: launchMs ${numOrQ(span.ms)} ms to UI-READY (settle fingerprint ${String(frame.perceptualFingerprint ?? '?')}, ${numOrQ(detail.framesCaptured)} frames captured).`
    );
  }
  const trend = read('labview-launch-trend.json');
  if (trend) {
    const stats = asRecord(trend.stats);
    lines.push(
      `• Trend (${numOrQ(trend.n)} runs): mean ${numOrQ(stats.mean)} ms, verdict ${String(trend.verdict ?? '?')} (baseline ${numOrQ(trend.baselineMs)} ms, slope ${numOrQ(trend.slopeMsPerRun)} ms/run).`
    );
  }
  const xtrend = read('cross-plane-trend-receipt.json');
  if (xtrend) {
    const w = asRecord(xtrend.witness);
    const lin = asRecord(xtrend.linux);
    const win = asRecord(xtrend.win);
    lines.push(
      `• Cross-plane launchMs: LINUX mean ${numOrQ(lin.mean)} vs WIN mean ${numOrQ(win.mean)} ms, witness Δ ${numOrQ(w.meanDeltaMs)} ms (${String(w.status ?? '?')}, faster ${String(w.faster ?? '?')}).`
    );
  }
  const rescorr = read('labview-launch-resource-correlation.json');
  if (rescorr) {
    const h = asRecord(rescorr.headline);
    lines.push(
      `• Resource correlation (live, pre=launching → post=settled): RAM Δ ${numOrQ(h.ramDeltaMean)} MB, CPU Δ ${numOrQ(h.cpuDeltaMean)} %, disk Δ ${numOrQ(h.diskDeltaMean)} %.`
    );
  }
  const xres = read('resource-cross-plane-receipt.json');
  if (xres) {
    const ram = asRecord(asRecord(xres.metrics).ram);
    lines.push(
      `• Cross-plane resource: RAM Δ WIN ${numOrQ(asRecord(ram.win).deltaMean)} vs LINUX ${numOrQ(asRecord(ram.linux).deltaMean)} MB, |Δ| ${numOrQ(ram.agreementDelta)} (${String(ram.status ?? '?')} — a substrate-independent signal).`
    );
  }
  lines.push(
    'Open a panel to see these visually — call lba-open-benchmark-panel with panel = run | trend | frameCorrelator | crossPlaneTrend | resourceProfile | crossPlaneResource | meshCalibration | meshBoard, or run the "LabVIEW Benchmark Actor: Open ..." commands.'
  );
  return lines.join('\n');
}

function registerBenchmarkLanguageModelTools(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  const lm = (vscode as unknown as { lm?: LmApi }).lm;
  if (!lm?.registerTool) {
    return; // host predates the stable LanguageModelTool API
  }
  try {
    context.subscriptions.push(
      lm.registerTool('lba-open-benchmark-panel', {
        invoke: async (options) => {
          const panel = String(asRecord(options?.input).panel ?? 'trend');
          const entry = BENCHMARK_PANEL_OPENERS[panel] ?? BENCHMARK_PANEL_OPENERS.trend;
          await entry.open(context, output);
          return lmTextResult(
            `Opened the "${entry.title}" panel in the editor — it renders real captured LabVIEW IDE-launch benchmark evidence.`
          );
        },
      }),
      lm.registerTool('lba-benchmark-summary', {
        invoke: async () => lmTextResult(benchmarkSummaryText(context)),
      })
    );
    output.appendLine('registered language-model tools: lba-open-benchmark-panel, lba-benchmark-summary');
  } catch (err) {
    output.appendLine(`language-model tools not registered: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- LabVIEW-launch capture (VM-local, mprr dual-packet) + frame correlator ---------------------------------
// One-click "Capture LabVIEW Launch": records the screen at up to labviewBenchmarkActor.captureMaxFps (default 12;
// LBA-REQ-112: as many frames as the host takes in, never copies) (ffmpeg gdigrab -> VM-local PNG frames =
// the mprr LONG-packet payloads) + samples CPU/RAM/disk (the SHORT-packet metrics) while LabVIEW launches; the
// user clicks Stop; the frames + metrics are assembled into a launch-capture@1 record (mprr dual-packet) and
// the frame correlator opens: CPU/RAM/disk curves on top, a grab-and-drag red line, the real screenshot below.
// Everything is VM-local (LBA-REQ-009); nothing is embedded in the .vsix.

interface CorrelatorBuilder {
  buildFrameCorrelatorHtml(model: unknown, nonce: string, cspSource: string): string;
}

let captureBuilderPromise: Promise<CaptureBuilder> | undefined;
let correlatorBuilderPromise: Promise<CorrelatorBuilder> | undefined;
function loadCaptureBuilder(extensionUri: vscode.Uri): Promise<CaptureBuilder> {
  if (!captureBuilderPromise) {
    captureBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'launch-capture.mjs')) as unknown as Promise<CaptureBuilder>;
  }
  return captureBuilderPromise;
}
function loadCorrelatorBuilder(extensionUri: vscode.Uri): Promise<CorrelatorBuilder> {
  if (!correlatorBuilderPromise) {
    correlatorBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'frame-correlator.mjs')) as unknown as Promise<CorrelatorBuilder>;
  }
  return correlatorBuilderPromise;
}

// Handoff Beacon (LBA-REQ-055): the capture-status payload builder, staged into media/ + loaded like the others. Each
// builder's opts may hold a frameSource (LBA-REQ-116) and a tdms (LBA-REQ-128) object to carry.
interface CaptureStatusBuilder {
  buildCapturingStatus(opts: unknown): unknown;
  buildCaptureStatus(record: unknown, samples: unknown, opts: unknown): unknown;
  buildFailedStatus(opts: unknown): unknown;
}
let captureStatusBuilderPromise: Promise<CaptureStatusBuilder> | undefined;
function loadCaptureStatusBuilder(extensionUri: vscode.Uri): Promise<CaptureStatusBuilder> {
  if (!captureStatusBuilderPromise) {
    captureStatusBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'captureStatus.mjs')) as unknown as Promise<CaptureStatusBuilder>;
  }
  return captureStatusBuilderPromise;
}

// Handoff Beacon agent->human request (LBA-REQ-056, ADR-0036): the request/op-done payload builders + the
// pending-request selector, staged into media/ + loaded like the capture-status builder.
interface HandoffRequestBuilder {
  buildAgentRequest(opts: unknown): { id: string; title: string; body: string; kind: string; createdAt: string | null };
  buildOpDone(opts: unknown): unknown;
  validateAgentRequest(req: unknown): { ok: boolean; errors: string[] };
  validateOpDone(done: unknown): { ok: boolean; errors: string[] };
  selectPendingRequest(requests: unknown, answeredIds: unknown): { id: string; title: string; body?: string } | null;
}
let handoffRequestBuilderPromise: Promise<HandoffRequestBuilder> | undefined;
function loadHandoffRequestBuilder(extensionUri: vscode.Uri): Promise<HandoffRequestBuilder> {
  if (!handoffRequestBuilderPromise) {
    handoffRequestBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'handoffRequest.mjs')) as unknown as Promise<HandoffRequestBuilder>;
  }
  return handoffRequestBuilderPromise;
}

/** The Handoff Beacon dirs under globalStorage: requests/ (agent asks) + done/ (human answers). */
export function handoffPaths(globalDir: string): { root: string; requestsDir: string; doneDir: string } {
  const root = path.join(globalDir, 'handoff');
  return { root, requestsDir: path.join(root, 'requests'), doneDir: path.join(root, 'done') };
}

/** Read + JSON-parse every *.json in a dir (skipping a missing dir / unreadable / partial files). */
export function readJsonDir(dir: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try { out.push(JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>); } catch { /* skip partial */ }
  }
  return out;
}

/** The request ids that already have an op-done answer in done/, so an answered ask is never re-surfaced. */
export function answeredRequestIds(doneDir: string): string[] {
  return readJsonDir(doneDir)
    .map((d) => (typeof d.requestId === 'string' ? d.requestId : null))
    .filter((x): x is string => !!x);
}

// Handoff Beacon reviewer VISUAL VERDICT (LBA-REQ-057, ADR-0037): the pure, dependency-free builder the extension
// loads to build + Ed25519-SIGN the reviewer's PASS/FAIL of a release candidate IN the VM (mapping to an
// acg-human-signoff-v1 that feeds the release gate).
interface HandoffVerdictBuilder {
  buildReviewerVerdict(opts: unknown): { schema: string; verdict: string; target: Record<string, unknown>; [k: string]: unknown };
  validateReviewerVerdict(v: unknown): { ok: boolean; errors: string[] };
  signReviewerVerdict(v: unknown, opts: unknown): { schema: string; decision: string; [k: string]: unknown };
  buildVerdictBusPost(record: unknown): { type: string; task: string; ref: string | null; priority: string; reviewer: string | null; summary: string };
}
let handoffVerdictBuilderPromise: Promise<HandoffVerdictBuilder> | undefined;
function loadHandoffVerdictBuilder(extensionUri: vscode.Uri): Promise<HandoffVerdictBuilder> {
  if (!handoffVerdictBuilderPromise) {
    handoffVerdictBuilderPromise = importEsm(mediaEsmUrl(extensionUri, 'reviewerVerdict.mjs')) as unknown as Promise<HandoffVerdictBuilder>;
  }
  return handoffVerdictBuilderPromise;
}

/** The dir where the reviewer's signed verdicts are written (globalStorage/handoff/verdicts). */
export function verdictsDir(globalDir: string): string {
  return path.join(handoffPaths(globalDir).root, 'verdicts');
}

/**
 * The review TARGET (what the human is judging): read from handoff/review-target.json (written by the host
 * render-verdict.sh so it knows the candidate's commit + .vsix digest) with safe defaults from the running
 * extension version.
 */
export function readReviewTarget(
  globalDir: string,
  extVersion: string
): { component: string; version: string; commit: string | null; vsixSha256: string | null; evidence: Array<Record<string, unknown>> } {
  const dflt = { component: 'extension', version: extVersion || '0.0.0', commit: null as string | null, vsixSha256: null as string | null, evidence: [] as Array<Record<string, unknown>> };
  const p = path.join(handoffPaths(globalDir).root, 'review-target.json');
  if (!existsSync(p)) return dflt;
  try {
    const t = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    return {
      component: typeof t.component === 'string' ? t.component : dflt.component,
      version: typeof t.version === 'string' ? t.version : dflt.version,
      commit: typeof t.commit === 'string' ? t.commit : null,
      vsixSha256: typeof t.vsixSha256 === 'string' ? t.vsixSha256 : null,
      evidence: Array.isArray(t.evidence) ? (t.evidence as Array<Record<string, unknown>>) : [],
    };
  } catch {
    return dflt;
  }
}

export function readReviewerStationMarker(
  globalDir: string,
  target: { component: string; version: string; commit: string | null; vsixSha256: string | null },
  currentIdentity?: { provider: string; machineId: string; productName: string },
): 'UBUNTU_VM' {
  const markerPath = path.join(handoffPaths(globalDir).root, 'reviewer-station.json');
  const targetCommit = target.commit ?? '';
  const targetVsixSha256 = target.vsixSha256 ?? '';
  if (!/^[a-f0-9]{40}$/i.test(targetCommit)
      || !/^[a-f0-9]{64}$/i.test(targetVsixSha256)
      || !/^\d+\.\d+\.\d+$/.test(target.version)) {
    throw new Error('Ubuntu reviewer station requires an exact version, commit, and VSIX SHA-256 target');
  }
  if (!existsSync(markerPath)) {
    throw new Error('Ubuntu reviewer station marker is missing; restage the exact candidate before rendering a verdict');
  }
  let marker: Record<string, unknown>;
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Ubuntu reviewer station marker is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const markerTarget = marker.target as Record<string, unknown> | undefined;
  const markerVirtualization = marker.virtualization as Record<string, unknown> | undefined;
  const markerIdentity = {
    provider: String(markerVirtualization?.provider ?? ''),
    machineId: String(markerVirtualization?.machineId ?? ''),
    productName: String(markerVirtualization?.productName ?? ''),
  };
  if (marker.schema !== 'labview-benchmark-actor/reviewer-station@1'
      || marker.station !== 'UBUNTU_VM'
      || markerTarget?.component !== target.component
      || markerTarget?.version !== target.version
      || String(markerTarget?.commit ?? '').toLowerCase() !== targetCommit.toLowerCase()
      || String(markerTarget?.vsixSha256 ?? '').toLowerCase() !== targetVsixSha256.toLowerCase()
      || markerIdentity.provider !== 'oracle'
      || !/^[a-f0-9]{32}$/i.test(markerIdentity.machineId)
      || markerIdentity.productName !== 'VirtualBox') {
    throw new Error('Ubuntu reviewer station marker does not match the exact review target');
  }
  const activeIdentity = currentIdentity ?? detectCurrentReviewerVmIdentity();
  if (activeIdentity.provider !== markerIdentity.provider
      || activeIdentity.machineId.toLowerCase() !== markerIdentity.machineId.toLowerCase()
      || activeIdentity.productName !== markerIdentity.productName) {
    throw new Error('Ubuntu reviewer station marker does not match the current virtual machine');
  }
  return 'UBUNTU_VM';
}

export function detectCurrentReviewerVmIdentity(): { provider: string; machineId: string; productName: string } {
  const detected = spawnSync('systemd-detect-virt', ['--vm'], { encoding: 'utf8', timeout: 5000 });
  if (detected.error || detected.status !== 0) {
    throw new Error(`Ubuntu reviewer virtualization detection failed: ${detected.error?.message ?? `exit ${detected.status}`}`);
  }
  return {
    provider: String(detected.stdout || '').trim(),
    machineId: readFileSync('/etc/machine-id', 'utf8').trim(),
    productName: readFileSync('/sys/class/dmi/id/product_name', 'utf8').trim(),
  };
}

/** Build + sign a reviewer verdict via the loaded builder (pure orchestration): validate, then Ed25519-sign. */
export function buildSignedVerdict(
  builder: HandoffVerdictBuilder,
  opts: { target: unknown; verdict: string; reviewer: string; station: string; notes: string; evidence: unknown; privateKeyPem: string; renderedAt: string }
): { verdict: unknown; signOff: unknown } {
  const verdict = builder.buildReviewerVerdict({ target: opts.target, verdict: opts.verdict, reviewer: opts.reviewer, station: opts.station, notes: opts.notes, evidence: opts.evidence, renderedAt: opts.renderedAt });
  const check = builder.validateReviewerVerdict(verdict);
  if (!check.ok) throw new Error(`invalid reviewer verdict: ${check.errors.join('; ')}`);
  const signOff = builder.signReviewerVerdict(verdict, { privateKeyPem: opts.privateKeyPem, reviewer: opts.reviewer, station: opts.station });
  return { verdict, signOff };
}

/** Build the `lbabus net send` argv for a verdict announcement over TCP (pure, LBA-REQ-066/ADR-0046, net-only):
 *  the semantic type + release task + the FULL signed verdict JSON (--message-file). The net envelope has no
 *  priority/ref fields (those live inside the verdict JSON); host(s) are the configured peer(s), else a graceful
 *  no-op via --skip-if-no-peer. */
export function busSendArgs(post: { type: string; task: string }, verdictFile: string, netHosts: string): string[] {
  const args = ['net', 'send'];
  if (netHosts) { args.push('--hosts', netHosts); } else { args.push('--skip-if-no-peer'); }
  args.push('--type', post.type, '--task', post.task, '--message-file', verdictFile);
  return args;
}

/** The live-only `lbabus net` TCP coordination bus config (LBA-REQ-066, ADR-0046, net-only): the peer host(s)
 *  that `net send` targets (else a graceful no-op) + the local receive-log written by `lbabus net listen --log`
 *  that `net poll` reads. The GitHub-Discussion transport opt-out was removed off-Discussions step 7. */
function busConfig(): { netHosts: string; netLog: string } {
  const c = vscode.workspace.getConfiguration('labviewBenchmarkActor');
  return {
    netHosts: (c.get<string>('busNetHosts', '') || '').trim(),
    netLog: (c.get<string>('busNetLog', '') || '').trim(),
  };
}

/** Best-effort write of the handoff capture-status beacon (never throws into the capture flow). Returns the
 *  built beacon so the caller can act on it (e.g. auto-jump the correlator to the peak-write frame). A write
 *  `wanted` no longer gives true for, before the builder loads or just before the file is written, is skipped. */
async function writeCaptureStatusBeacon(
  extensionUri: vscode.Uri,
  dir: string,
  build: (b: CaptureStatusBuilder) => unknown,
  output: vscode.OutputChannel,
  wanted: () => boolean = () => true
): Promise<unknown> {
  try {
    if (!wanted()) return undefined;
    const builder = await loadCaptureStatusBuilder(extensionUri);
    if (!wanted()) return undefined;
    const status = build(builder);
    writeFileSync(path.join(dir, 'capture-status.json'), `${JSON.stringify(status, null, 2)}\n`);
    return status;
  } catch (err) {
    output.appendLine(`capture-status beacon skipped: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/**
 * LBA-REQ-116/128: a capture's frame source watch and TDMS status, and the capture-status.json writes their changes
 * make, in order.
 */
interface FrameSourceTracker {
  watch: FrameSourceWatch;
  /** LBA-REQ-128: where the capturing beacons read TDMS from from now on; rewrites the capturing beacon with it. */
  setTdms(status: () => CaptureTdmsStatus): void;
  /** LBA-REQ-128: the capture's TDMS as it is now, or undefined for a capture without TDMS. */
  tdmsStatus(): CaptureTdmsStatus | undefined;
  /** LBA-REQ-128: rewrites the capturing beacon after TDMS changed, with the frame source as last reported. */
  rewrite(): void;
  /** Ends the capturing beacons: Stop, or a failed start, writes the last one. */
  end(): void;
  /** LBA-REQ-128: whether end has been called (Stop, or a failed start, is under way). */
  ended(): boolean;
  /** Settles once every status write asked for so far (the capturing beacon first) is done. */
  written(): Promise<unknown>;
}

function trackFrameSource(
  extensionUri: vscode.Uri,
  dir: string,
  startedAt: string,
  capturingBeacon: Promise<unknown>,
  stallMs: number | null,
  recorder: string,
  output: vscode.OutputChannel
): FrameSourceTracker {
  let writes = capturingBeacon;
  let frameSource: FrameSourceStatus | undefined;
  let tdms: (() => CaptureTdmsStatus) | undefined;
  let ended = false;
  // Each write reads TDMS when it is made, so a beacon never holds an older TDMS status than the one before it. A
  // write still queued, or waiting for the builder, when end is called is dropped: Stop's beacon is the next one.
  const rewrite = (): void => {
    if (ended) return;
    writes = writes.then(() => writeCaptureStatusBeacon(extensionUri, dir, (b) => b.buildCapturingStatus({ runDir: dir, startedAt, frameSource, tdms: tdms?.() }), output, () => !ended));
  };
  const watch = new FrameSourceWatch({
    stallMs,
    recorder,
    onChange: (status, event) => {
      const report = frameSourceReport(status, event);
      if (report.line) output.appendLine(report.line);
      if (report.warning) void vscode.window.showWarningMessage(report.warning);
      frameSource = status;
      rewrite();
    },
  });
  return {
    watch,
    setTdms: (status) => {
      tdms = status;
      rewrite();
    },
    tdmsStatus: () => tdms?.(),
    rewrite,
    end: () => {
      ended = true;
    },
    ended: () => ended,
    written: () => writes,
  };
}

// --- Handoff Beacon agent->human request barrier (LBA-REQ-056, ADR-0036) -------------------------------------
// The agent drops an agent-request@1 beacon in handoff/requests/; the extension watches that dir and surfaces the
// newest unanswered ask as a VS Code notification with 'Mark step done' / 'Skip' actions (also palette commands).
// The human's answer is an op-done@1 beacon written into handoff/done/<id>.json that the agent awaits -- a reusable
// human-step barrier for any manual op (activate LabVIEW, run a VI, VIPM login, ...).
let activeHandoffRequest: { id: string; title: string; body?: string } | undefined;
let lastNotifiedRequestId: string | undefined;

async function writeOpDoneBeacon(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  outcome: 'done' | 'skipped',
  note: string | null
): Promise<void> {
  const request = activeHandoffRequest;
  if (!request) {
    vscode.window.showInformationMessage('No pending handoff request to answer.');
    return;
  }
  try {
    const { doneDir } = handoffPaths(context.globalStorageUri.fsPath);
    mkdirSync(doneDir, { recursive: true });
    const builder = await loadHandoffRequestBuilder(context.extensionUri);
    const done = builder.buildOpDone({ requestId: request.id, outcome, note, doneAt: new Date().toISOString() });
    writeFileSync(path.join(doneDir, `${request.id}.json`), `${JSON.stringify(done, null, 2)}\n`);
    output.appendLine(`handoff ${outcome}: ${request.id}${note ? ` (${note})` : ''}`);
    vscode.window.showInformationMessage(`Handoff step ${outcome}: ${request.title}`);
    activeHandoffRequest = undefined;
  } catch (err) {
    reportUiError(output, 'Answer handoff request', err);
  }
}

async function markStepDoneCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  if (!activeHandoffRequest) {
    vscode.window.showInformationMessage('No pending handoff request to mark done.');
    return;
  }
  const note = await vscode.window.showInputBox({
    prompt: `Optional note for the handoff step: ${activeHandoffRequest.title}`,
    placeHolder: '(optional) what you did / observed',
  });
  // showInputBox returns undefined when dismissed -> still mark done (the note is optional).
  await writeOpDoneBeacon(context, output, 'done', note && note.length ? note : null);
}

async function skipStepCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  await writeOpDoneBeacon(context, output, 'skipped', null);
}

export async function refreshHandoffRequests(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const { requestsDir, doneDir } = handoffPaths(context.globalStorageUri.fsPath);
    const builder = await loadHandoffRequestBuilder(context.extensionUri);
    const pending = builder.selectPendingRequest(readJsonDir(requestsDir), answeredRequestIds(doneDir));
    if (!pending) {
      activeHandoffRequest = undefined;
      return;
    }
    activeHandoffRequest = pending;
    if (pending.id === lastNotifiedRequestId) {
      return; // already surfaced this ask (avoid duplicate toasts on repeated fs events)
    }
    lastNotifiedRequestId = pending.id;
    const detail = pending.body ? `${pending.title} \u2014 ${pending.body}` : pending.title;
    output.appendLine(`handoff request ${pending.id}: ${detail}`);
    const choice = await vscode.window.showInformationMessage(`Agent request: ${detail}`, 'Mark step done', 'Skip');
    if (choice === 'Mark step done') {
      await markStepDoneCommand(context, output);
    } else if (choice === 'Skip') {
      await skipStepCommand(context, output);
    }
  } catch (err) {
    output.appendLine(`handoff request refresh skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function startHandoffWatcher(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  const globalDir = context.globalStorageUri?.fsPath;
  if (!globalDir) {
    return; // no globalStorage (e.g. a minimal host/test context) -> nothing to watch
  }
  const { requestsDir, doneDir } = handoffPaths(globalDir);
  try {
    mkdirSync(requestsDir, { recursive: true });
    mkdirSync(doneDir, { recursive: true });
  } catch { /* best-effort: the dirs are also created on demand when answering */ }
  void refreshHandoffRequests(context, output); // surface any ask already waiting at startup
  try {
    const watcher = watch(requestsDir, () => { void refreshHandoffRequests(context, output); });
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch (err) {
    output.appendLine(`handoff watcher not started: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Handoff Beacon reviewer VISUAL VERDICT command (LBA-REQ-057, ADR-0037): the human renders their PASS/FAIL of
// the release candidate IN the VM; the extension Ed25519-SIGNS it with the enrolled reviewer key and writes the
// signed verdict (an acg-human-signoff-v1 over the reviewer-verdict@1) into handoff/verdicts/ for the release
// gate + a CI keyless counter-sign.
async function renderReviewerVerdictCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('labviewBenchmarkActor');
  const reviewer = String(cfg.get<string>('reviewerId', '') || '').trim();
  const keyPath = String(cfg.get<string>('reviewerKeyPath', '') || '').trim();
  if (!reviewer || !keyPath) {
    vscode.window.showWarningMessage('Set labviewBenchmarkActor.reviewerId and labviewBenchmarkActor.reviewerKeyPath (the enrolled reviewer key) to render a signed verdict.');
    return;
  }
  if (!existsSync(keyPath)) {
    vscode.window.showErrorMessage(`Reviewer key not found at ${keyPath}.`);
    return;
  }
  const globalDir = context.globalStorageUri?.fsPath;
  if (!globalDir) {
    return;
  }
  const extVersion = String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0');
  const target = readReviewTarget(globalDir, extVersion);
  if (target.version !== extVersion) {
    reportUiError(
      output,
      'Render reviewer verdict',
      new Error(`Review target version ${target.version} does not match active extension version ${extVersion}; fully restart VS Code after staging`),
    );
    return;
  }
  let station: ReturnType<typeof reviewerStationForEnvironment>;
  try {
    const stagedStation = process.platform === 'linux' && String(process.env.CODESPACES || '').toLowerCase() !== 'true'
      ? readReviewerStationMarker(globalDir, target)
      : undefined;
    station = reviewerStationForEnvironment(process.platform, process.env, stagedStation);
  } catch (err) {
    reportUiError(output, 'Render reviewer verdict', err);
    return;
  }
  const choice = await vscode.window.showInformationMessage(`Reviewer visual verdict for ${target.component} ${target.version}?`, 'Pass', 'Request changes', 'Fail');
  if (!choice) {
    return;
  }
  const verdict = choice === 'Pass' ? 'pass' : choice === 'Fail' ? 'fail' : 'changes';
  const notes = await vscode.window.showInputBox({ prompt: `Notes for the ${verdict.toUpperCase()} verdict on ${target.component} ${target.version}`, placeHolder: 'what you saw / why' });
  try {
    const builder = await loadHandoffVerdictBuilder(context.extensionUri);
    const privateKeyPem = readFileSync(keyPath, 'utf8');
    const record = buildSignedVerdict(builder, {
      target,
      verdict,
      reviewer,
      station,
      notes: notes || '',
      evidence: target.evidence,
      privateKeyPem,
      renderedAt: new Date().toISOString(),
    });
    const dir = verdictsDir(globalDir);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${target.component}-${target.version}.json`);
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    output.appendLine(`reviewer verdict ${verdict} signed for ${target.component} ${target.version} by ${reviewer}`);
    vscode.window.showInformationMessage(`Reviewer verdict signed: ${verdict.toUpperCase()} for ${target.component} ${target.version}.`);
    // Announce the signed verdict on the coordination bus (best-effort; a missing lbabus / token never fails signing).
    await postVerdictToBus(context, output, builder, record, file);
  } catch (err) {
    reportUiError(output, 'Render reviewer verdict', err);
  }
}

// Announce a signed reviewer verdict on the lbabus coordination bus (LBA-REQ-058, ADR-0038): a semantic post
// (PASS->RESOLVED / CHANGES->REFINE / FAIL->BLOCKED) carrying the FULL signed verdict JSON, so remote actors see
// the human's PASS/FAIL. Best-effort -- a missing `lbabus` / GH token is logged, never thrown into the signing.
async function postVerdictToBus(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  builder: HandoffVerdictBuilder,
  record: unknown,
  verdictFile: string
): Promise<void> {
  try {
    const post = builder.buildVerdictBusPost(record);
    const { netHosts } = busConfig();
    const args = busSendArgs(post, verdictFile, netHosts);
    output.appendLine(`$ ${CLI} ${args.join(' ')}`);
    try {
      const { stdout, stderr } = await execFileAsync(CLI, args, { timeout: 30000 });
      if (stderr.trim().length > 0) output.appendLine(stderr.trimEnd());
      if (stdout.trim().length > 0) output.appendLine(stdout.trimEnd());
      output.appendLine(`posted reviewer verdict to the coordination bus: ${post.summary}`);
    } catch (err) {
      output.appendLine(`bus post skipped (${CLI} unavailable?): ${err instanceof Error ? err.message : String(err)}`);
    }
  } catch (err) {
    output.appendLine(`bus post skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The peak-write frame index a capture-status beacon points at (0 when absent/invalid) -- the frame the
 *  correlator opens at so the human + agent land on the evidence instead of scrubbing (LBA-REQ-055). */
export function peakFrameIndexOf(status: unknown): number {
  const peak = (status as { peak?: { frameIndex?: unknown } } | undefined)?.peak;
  const idx = peak ? peak.frameIndex : undefined;
  return typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 ? idx : 0;
}

/** Read the peak-write frame index from a capture's capture-status beacon on disk (0 if absent/unreadable). */
export function readPeakFrameIndex(dir: string): number {
  const statusPath = path.join(dir, 'capture-status.json');
  if (!existsSync(statusPath)) return 0;
  try { return peakFrameIndexOf(JSON.parse(readFileSync(statusPath, 'utf8'))); } catch { return 0; }
}

/** Clamp a desired frame index into [0, count) (0 when out of range) -- keeps the correlator auto-jump safe. */
export function clampFrameIndex(index: number, count: number): number {
  return Number.isInteger(index) && index >= 0 && index < count ? index : 0;
}

/**
 * Build the frame-correlator webview model (pure): clamps the initial/auto-jump index + carries markers/disks, and
 * (LBA-REQ-113) the GPU series' `queryFallback` so the correlator can say which GPU fields were not sampled, and
 * `gpuSeries` ({@link gpuSeriesReport}): what each GPU reported over all its samples, not only at the frames.
 */
export function buildCorrelatorModel(
  framesModel: unknown[],
  initialIndex: number,
  markers: unknown,
  diskNames: unknown,
  capture: { workload?: unknown; fps?: unknown; gpu?: unknown; cpuCount?: unknown } = {}
): { title: string; fps: number; selectedIndex: number; frames: unknown[]; markers: unknown[]; maxMarkerLabelLength: number; diskNames: unknown; cpuCount?: number; gpuQueryFallback?: unknown; gpuSeries?: unknown } {
  const frames = Array.isArray(framesModel) ? framesModel : [];
  const existingMarkers = Array.isArray(markers) ? markers : [];
  const selectedIndex = clampFrameIndex(initialIndex, frames.length);
  const fps = typeof capture.fps === 'number' && Number.isFinite(capture.fps) && capture.fps > 0 ? capture.fps : 12;
  const title = capture.workload === 'desktop-capture' ? 'Desktop capture' : 'LabVIEW launch \u2014 frame correlator';
  // the logical-processor count the sampler recorded, else the widest cpus[] a frame carries (the correlator's
  // logical-CPU strip has one row per logical processor; without either the strip says the capture did not sample them).
  let cpuCount = typeof capture.cpuCount === 'number' && capture.cpuCount > 0 ? Math.floor(capture.cpuCount) : 0;
  frames.forEach((f) => {
    const cpus = (f as { cpus?: unknown } | null)?.cpus;
    if (Array.isArray(cpus) && cpus.length > cpuCount) { cpuCount = cpus.length; }
  });
  const gpuQueryFallback = capture.gpu && typeof capture.gpu === 'object' ? (capture.gpu as { queryFallback?: unknown }).queryFallback : undefined;
  const gpuSeries = gpuSeriesReport(capture.gpu);
  // LBA-REQ-114: the label field checks the same limit as validateMarkerLabel.
  return { title, fps, selectedIndex, frames, markers: existingMarkers, maxMarkerLabelLength: MAX_MARKER_LABEL_LENGTH, diskNames, ...(cpuCount > 0 ? { cpuCount } : {}), ...(gpuQueryFallback ? { gpuQueryFallback } : {}), ...(gpuSeries ? { gpuSeries } : {}) };
}

/** Map one capture frame + its (webview) image src into the correlator's per-frame model (pure). */
export function buildCorrelatorFrame(f: Record<string, unknown>, imageSrc: string): Record<string, unknown> {
  return {
    index: f.index,
    tMs: f.tMs,
    cpuPct: f.cpuPct,
    ramMb: f.ramMb,
    diskPct: f.diskPct,
    // per-physical-disk read/write throughput (MB/s) when the sampler captured it (write + read curve per disk).
    disks: f.disks,
    // v2: the frame's performance-counter catalog when the capture carries it (else CPU/RAM/disk fallback).
    counters: f.counters,
    // #134: per-GPU utilization / memory / power from the nearest nvidia-smi sample, when the capture has one;
    // LBA-REQ-113 adds the driver-reported temperature and the dedicated memory total to each reading.
    gpus: f.gpus,
    // the load of each logical processor at this frame when the sampler recorded it (one strip row per logical CPU).
    cpus: f.cpus,
    imageSrc,
  };
}

interface ActiveCapture {
  runId: string;
  workload: CaptureWorkload;
  source: string;
  plane: ActiveCapturePlane;
  dir: string;
  recorder: ChildProcess;
  /** Settles on the recorder's 'close' event (its stdout fully read), listened to from spawn, with how it ended. */
  recorderClosed: Promise<RecorderExit>;
  recorderKind: 'frame-sequence' | 'gnome-video';
  ffmpegCommand: string;
  framePattern: string;
  /** LBA-REQ-112: the most frames per second this capture may take (undefined for a desktop capture's interval). */
  maxFps?: number;
  videoFile?: string;
  /** LBA-REQ-109: the RAM ring that receives ffmpeg's PNG stream (frame-sequence recorders only). */
  ring?: CaptureRing;
  /** LBA-REQ-110: one frame per second from the ring, written as TDMS for review in Measurement Data Viewer. */
  tdms?: CaptureTdmsSink;
  /** LBA-REQ-116: tells the user and capture-status.json when the recorder exits or stops sending frames. */
  frameSource: FrameSourceTracker;
  /** LBA-REQ-117: times each frame by when ffmpeg grabbed it, when this ffmpeg lists grab times. */
  frameStamper?: FrameGrabStamper;
  /** LBA-REQ-117: why a frame-sequence capture times every frame by its arrival. */
  arrivalClockReason?: string;
  sampler: ChildProcess;
  gpuSampler: GpuSampler;
  status: vscode.StatusBarItem;
  startedAt: string;
  utcOffsetMinutes?: number;
  /** LBA-REQ-141 (ADR-0104): the run holds the trace inbox reservation, so Stop leaves its traces pending. */
  traceInbox?: boolean;
}
let activeCapture: ActiveCapture | undefined;

function writeCaptureSessionState(cap: ActiveCapture, state: ActiveCaptureState, stoppedAt: string | undefined, output: vscode.OutputChannel): void {
  try {
    writeActiveCaptureSession(cap.dir, buildActiveCaptureSession({
      runId: cap.runId,
      workload: cap.workload,
      state,
      plane: cap.plane,
      source: cap.source,
      startedAt: cap.startedAt,
      stoppedAt
    }));
  } catch (error) {
    output.appendLine(`active capture session beacon unavailable (${state}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function startGnomeScreencast(videoTemplate: string, output: vscode.OutputChannel, maxFps: number): Promise<{ recorder: ChildProcess; videoFile: string; closed: Promise<RecorderExit> }> {
  const recorder = spawn('gjs', ['-c', gnomeScreencastScript(maxFps), videoTemplate], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The end of its stderr is kept for an exit during the capture (LBA-REQ-116), as ffmpeg's is.
  let stderrTail = '';
  recorder.stderr?.on('data', (data: Buffer) => {
    const text = data.toString();
    output.append(text);
    stderrTail = (stderrTail + text).slice(-4000);
  });
  let markClosed: (exit: RecorderExit) => void = () => undefined;
  const closed = new Promise<RecorderExit>((resolve) => { markClosed = resolve; });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => finish(new Error('GNOME Shell screencast did not become ready within 10 seconds')), 10000);
    const finish = (error?: Error, videoFile?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        recorder.kill();
        reject(error);
      } else {
        resolve({ recorder, videoFile: String(videoFile), closed });
      }
    };
    recorder.on('error', (error) => finish(error));
    recorder.on('close', (code, signal) => {
      markClosed({ code, signal, stderrTail });
      finish(new Error(`GNOME Shell screencast exited before capture began (exit ${code})`));
    });
    recorder.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
      const match = /(?:^|\n)READY:([^\r\n]+)/.exec(stdout);
      if (match) finish(undefined, match[1]);
    });
  });
}

function captureCfg<T>(key: string, dflt: T): T {
  return vscode.workspace.getConfiguration('labviewBenchmarkActor').get<T>(key, dflt);
}
function captureStorage(context: vscode.ExtensionContext): CaptureStorage {
  return resolveCaptureStorage(captureCfg<unknown>('captureStorageRoot', ''), context.globalStorageUri.fsPath);
}
function capturesRoot(context: vscode.ExtensionContext): string {
  return captureStorage(context).capturesDir;
}
/** LBA-REQ-108: check the capture storage before any capture process starts. Returns the captures folder, or
 *  undefined after reporting why the capture cannot start there. */
function preflightCapturesRoot(context: vscode.ExtensionContext, output: vscode.OutputChannel, label: string): string | undefined {
  try {
    const storage = captureStorage(context);
    const check = preflightCaptureStorage(storage, captureCfg<unknown>('captureMinFreeGiB', DEFAULT_CAPTURE_MIN_FREE_GIB));
    const free = check.freeBytes === null ? 'free space unknown' : `${(check.freeBytes / 1024 ** 3).toFixed(1)} GiB free`;
    output.appendLine(`capture storage: ${storage.capturesDir} (${free}, minimum ${(check.minFreeBytes / 1024 ** 3).toFixed(1)} GiB)`);
    return storage.capturesDir;
  } catch (err) {
    reportUiError(output, label, err);
    return undefined;
  }
}
function resolveLabview(): string | null {
  const configured = captureCfg<string>('labviewPath', '').trim();
  // Validate a configured labviewPath actually exists (mirrors resolveFfmpegChecked's runnable check): a bogus
  // path would otherwise pass the guard and start a doomed capture (ffmpeg + sampler) that can never launch LabVIEW.
  if (configured) return existsSync(configured) ? configured : null;
  const candidates = labviewCandidatesForPlatform(process.platform);
  return candidates.find((c) => existsSync(c)) || null;
}

// ffmpeg resolution + a runnability probe: explicit ffmpegPath setting -> the VM-local copy install-lba.cmd stages
// under %LOCALAPPDATA%\lba -> `ffmpeg` on PATH. resolveFfmpegChecked returns null when NONE is a spawnable binary,
// so the capture fails FAST with an actionable prompt instead of a raw `spawn ffmpeg ENOENT` mid-run (the v1.0.0
// Marketplace complaint: a fresh install has no ffmpeg on PATH).
export function resolveFfmpegChecked(): string | null {
  return resolveFfmpegCommand(captureCfg<string>('ffmpegPath', ''));
}

// When ffmpeg is missing, GUIDE the user (one-click winget, manual download, or point at an existing ffmpeg.exe)
// instead of failing the capture with a raw spawn error. gdigrab needs ffmpeg present; the Marketplace build does
// not bundle it (that would add ~70MB + ffmpeg's GPL/LGPL licensing to the listing).
let ffmpegInstallPendingRestart = false;

export function resetFfmpegInstallPendingForTest(): void {
  ffmpegInstallPendingRestart = false;
}

async function promptInstallFfmpeg(output: vscode.OutputChannel): Promise<void> {
  if (process.platform === 'linux') {
    const INSTALL = 'Install ffmpeg (apt)';
    const SET_PATH = 'Set ffmpeg path\u2026';
    const choice = await vscode.window.showErrorMessage(
      'ffmpeg is required to capture the active Ubuntu LabVIEW desktop. Install the distribution package or point the extension at an existing ffmpeg binary.',
      { modal: true },
      INSTALL,
      SET_PATH,
    );
    if (choice === INSTALL) {
      const term = vscode.window.createTerminal('Install ffmpeg');
      term.show(true);
      term.sendText('sudo apt-get update && sudo apt-get install -y ffmpeg');
    } else if (choice === SET_PATH) {
      void vscode.commands.executeCommand('workbench.action.openSettings', 'labviewBenchmarkActor.ffmpegPath');
    }
    output.appendLine('capture aborted: ffmpeg not found (prompted apt install / set-path).');
    return;
  }
  const INSTALL = 'Install ffmpeg (winget)';
  const DOWNLOAD = 'Download ffmpeg\u2026';
  const SET_PATH = 'Set ffmpeg path\u2026';
  const choice = await vscode.window.showErrorMessage(
    'ffmpeg is required to capture a LabVIEW launch but was not found on this machine. Install it (one click via winget), download it, or point the extension at an existing ffmpeg.exe.',
    { modal: true },
    INSTALL,
    DOWNLOAD,
    SET_PATH
  );
  if (choice === INSTALL) {
    ffmpegInstallPendingRestart = true;
    const term = vscode.window.createTerminal('Install ffmpeg');
    term.show(true);
    term.sendText('winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements');
    void vscode.window.showInformationMessage(
      'Installing ffmpeg via winget in the terminal. When it finishes, fully close every VS Code window and reopen VS Code before running the capture again. The extension host can retain its pre-install environment and otherwise show this prompt again.'
    );
  } else if (choice === DOWNLOAD) {
    void vscode.env.openExternal(vscode.Uri.parse('https://www.gyan.dev/ffmpeg/builds/'));
  } else if (choice === SET_PATH) {
    void vscode.commands.executeCommand('workbench.action.openSettings', 'labviewBenchmarkActor.ffmpegPath');
  }

  output.appendLine('capture aborted: ffmpeg not found (prompted winget install / download / set-path).');
}

// Cross-platform mprr capture: run the mprr visual-ring launch-trend runner against a target VBox VM (SSH-trigger
// xinit labview64 + capture over VBox-VNC), producing a real workload-trend@1. Unlike captureLaunchCommand (Windows
// gdigrab of the host desktop), this works on a Linux/Wayland host because it captures the VM, not the host screen.
async function captureLaunchMprrCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    void vscode.window.showErrorMessage('mprr capture needs the labview-benchmark-actor repo open as a workspace folder.');
    return;
  }
  const runner = path.join(root, 'experiments', 'mprr-capture-ring', 'live-vbox-labview-trend.mjs');
  if (!existsSync(runner)) {
    void vscode.window.showErrorMessage(`mprr runner not found at ${runner}`);
    return;
  }
  const sshPort = captureCfg<string>('mprrSshPort', '2223').trim() || '2223';
  const vncPort = captureCfg<string>('mprrVncPort', '5900').trim() || '5900';
  const vncPassword = captureCfg<string>('mprrVncPassword', '').trim();
  const iterations = captureCfg<number>('mprrIterations', 5);
  const targetVm = captureCfg<string>('mprrTargetVm', '').trim();
  const mprrCapturesDir = preflightCapturesRoot(context, output, 'Capture LabVIEW Launch (mprr)');
  if (!mprrCapturesDir) return;
  const dir = path.join(mprrCapturesDir, `mprr-${Date.now()}`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    reportUiError(output, 'Capture LabVIEW Launch (mprr)', err);
    return;
  }
  const outTrend = path.join(dir, 'trend.json');
  const env = {
    ...process.env,
    LBA_SSH_PORT: sshPort,
    LBA_VNC_PORT: vncPort,
    LBA_VNC_PASSWORD: vncPassword,
    LBA_ITERATIONS: String(iterations),
    LBA_OUT: outTrend,
  };
  output.show(true);
  output.appendLine(`[mprr] capturing ${iterations} LabVIEW launch(es) of ${targetVm || 'the target VM'} over VBox-VNC ${vncPort} (SSH ${sshPort}) -> ${outTrend}`);
  const proc = spawn('node', [runner], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (b: Buffer) => output.append(b.toString()));
  proc.stderr.on('data', (b: Buffer) => output.append(b.toString()));
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Capturing LabVIEW launch (mprr)…', cancellable: false },
    () =>
      new Promise<void>((resolve) => {
        proc.on('error', (e) => {
          void vscode.window.showErrorMessage(`mprr capture failed to start: ${e.message}`);
          resolve();
        });
        proc.on('close', (code) => {
          if (code === 0 && existsSync(outTrend)) {
            try {
              const t = JSON.parse(readFileSync(outTrend, 'utf8')) as Record<string, unknown>;
              const stats = asRecord(t.stats);
              void vscode.window
                .showInformationMessage(
                  `mprr capture: ${String(t.plane)} launchMs mean ${numOrQ(stats.mean)} ms over ${numOrQ(t.n)} runs — ${String(t.verdict)}.`,
                  'Open Trend JSON'
                )
                .then((a) => {
                  if (a) void vscode.window.showTextDocument(vscode.Uri.file(outTrend));
                });
            } catch (e) {
              output.appendLine(`[mprr] trend parse error: ${(e as Error).message}`);
            }
          } else {
            void vscode.window.showErrorMessage(`mprr capture failed (exit ${code}). See the "LabVIEW Benchmark Actor" output channel.`);
          }
          resolve();
        });
      })
  );
}

/** Set while a Capture command is starting, before activeCapture is set, so a second one cannot start beside it. */
let captureStarting = false;
/**
 * Set when Stop is asked for while a capture is starting (its recorder may already be recording): the capture is
 * stopped as soon as it is handed over, and a start that fails has nothing left to stop.
 */
let captureStopRequested = false;
/**
 * Set while Stop finalizes a capture, after activeCapture is cleared, so a new capture cannot compete with its
 * recorder, ring and TDMS worker for RAM and the drive, and a repeated Stop does not finalize it twice.
 */
let captureFinalizing = false;

async function captureLaunchCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel, workload: CaptureWorkload = 'labview-launch'): Promise<void> {
  if (captureFinalizing) {
    void vscode.window.showWarningMessage('The last LabVIEW capture is still stopping. Capture again once it has stopped.');
    return;
  }
  if (activeCapture || captureStarting) {
    void vscode.window.showWarningMessage('A LabVIEW capture is already running. Stop it first.');
    return;
  }
  captureStarting = true;
  captureStopRequested = false;
  traceRecheckRequested = false;
  // LBA-REQ-129: the last capture's trace guide stops watching its NITraces folder once another capture starts.
  traceGuide?.dispose();
  try {
    await startCaptureLaunch(context, output, workload);
  } finally {
    captureStarting = false;
    // LBA-REQ-141: a start that did not hand over the capture releases the trace inbox it armed.
    const armed = traceArmedRunId;
    traceArmedRunId = undefined;
    const startDir = captureStartDir;
    captureStartDir = undefined;
    // Read again: the start's awaits may have handed the capture over.
    const started = activeCapture as ActiveCapture | undefined;
    let released = true;
    if (armed && started?.runId !== armed) {
      try {
        const store = traceStore(context, output);
        store.disarm(armed);
        const holder = store.holder();
        released = holder === 'free' || (holder !== 'unreadable' && holder.runId !== armed);
      } catch (error) {
        released = false;
        output.appendLine(`[Traces] run ${armed}: the trace inbox was not released. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // A reservation that still names the run keeps its folder, so its record has somewhere to go.
    if (startDir && started?.dir !== startDir && released) removeEmptyRunFolder(startDir, output);
  }
  if (traceRecheckRequested) {
    traceRecheckRequested = false;
    await captureLaunchCommand(context, output, workload);
    return;
  }
  const stopNow = captureStopRequested;
  captureStopRequested = false;
  if (stopNow && activeCapture) {
    output.appendLine('capture: Stop was asked for while the capture was starting; stopping it now');
    await stopCaptureCommand(context, output);
  }
}

async function startCaptureLaunch(context: vscode.ExtensionContext, output: vscode.OutputChannel, workload: CaptureWorkload): Promise<void> {
  const desktop = workload === 'desktop-capture';
  if (desktop && process.platform !== 'win32') {
    void vscode.window.showErrorMessage('Standalone desktop capture currently requires Windows.');
    return;
  }
  let frameIntervalSeconds: number | undefined;
  let maxFps: number | undefined;
  if (desktop) {
    try {
      frameIntervalSeconds = desktopCaptureInterval(captureCfg<unknown>('desktopCaptureIntervalSeconds', 60));
    } catch (error) {
      reportUiError(output, 'Capture Desktop', error);
      return;
    }
  } else {
    try {
      maxFps = captureMaxFps(captureCfg<unknown>('captureMaxFps', DEFAULT_CAPTURE_MAX_FPS));
    } catch (error) {
      reportUiError(output, 'Capture LabVIEW Launch', error);
      return;
    }
  }
  if (!['win32', 'linux'].includes(process.platform)) {
    const RUN_MPRR = 'Run mprr capture';
    const choice = await vscode.window.showErrorMessage(
      `Capture LabVIEW Launch is not supported on ${process.platform}. Use "Capture LabVIEW Launch (mprr, cross-platform VM)".`,
      RUN_MPRR
    );
    if (choice === RUN_MPRR) {
      void vscode.commands.executeCommand('labviewBenchmarkActor.captureLaunchMprr');
    }
    return;
  }
  const label = desktop ? 'Capture Desktop' : 'Capture LabVIEW Launch';
  const capturesDir = preflightCapturesRoot(context, output, label);
  if (!capturesDir) return;
  const sessionType = String(process.env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  const waylandCapture = process.platform === 'linux' && sessionType === 'wayland';
  // LBA-REQ-109: frames stream through a RAM ring first; refuse before launching anything if RAM cannot hold it.
  // LBA-REQ-110: TDMS (on by default) also needs RAM for the worker's decoded frame.
  let ringBytes = 0;
  const tdmsOn = !waylandCapture && captureCfg<unknown>('captureTdms', true) !== false;
  if (!waylandCapture) {
    try {
      ringBytes = captureRingBytes(captureCfg<unknown>('captureRingMiB', DEFAULT_CAPTURE_RING_MIB));
      admitCaptureRing(ringBytes, freemem(), tdmsOn ? TDMS_RAM_RESERVE_BYTES : 0);
    } catch (error) {
      reportUiError(output, label, error);
      return;
    }
  }
  const labview = desktop ? null : resolveLabview();
  if (!desktop && !labview) {
    void vscode.window.showErrorMessage(
      process.platform === 'linux'
        ? 'LabVIEW not found. Set "labviewBenchmarkActor.labviewPath" to the LabVIEW 2026 Linux executable.'
        : 'LabVIEW.exe not found. Set "labviewBenchmarkActor.labviewPath" to your LabVIEW 2026 LabVIEW.exe.'
    );
    return;
  }
  // Pre-flight ffmpeg: a fresh Marketplace install has no ffmpeg on PATH (users hit `spawn ffmpeg.exe ENOENT`).
  // Fail-fast with an actionable prompt instead of launching a doomed capture (LabVIEW + sampler + beacon).
  const ffmpeg = resolveFfmpegChecked();
  if (!ffmpeg) {
    if (ffmpegInstallPendingRestart) {
      const retry = 'Retry ffmpeg setup\u2026';
      const setPath = 'Set ffmpeg path\u2026';
      const action = await vscode.window.showErrorMessage(
        'ffmpeg installation was started in this VS Code session. Fully close every VS Code window and reopen VS Code before running Capture LabVIEW Launch again; do not reinstall ffmpeg. If the install failed or was cancelled, retry setup.',
        { modal: true },
        retry,
        setPath,
      );
      if (action === retry) {
        ffmpegInstallPendingRestart = false;
        await promptInstallFfmpeg(output);
      } else if (action === setPath) {
        void vscode.commands.executeCommand('workbench.action.openSettings', 'labviewBenchmarkActor.ffmpegPath');
      }
      output.appendLine('capture aborted: ffmpeg install is pending a full VS Code restart.');
      return;
    }
    await promptInstallFfmpeg(output);
    return;
  }
  let x11VideoSize: string | undefined;
  if (process.platform === 'linux' && !waylandCapture) {
    let x11Display: string;
    try {
      x11Display = x11DisplayForCapture(process.env);
    } catch (error) {
      reportUiError(output, 'Capture LabVIEW Launch (X11 session)', error);
      return;
    }
    try {
      const { stdout } = await execFileAsync('xdpyinfo', ['-display', x11Display], {
        timeout: 5000,
        windowsHide: true,
      });
      x11VideoSize = parseX11DisplaySize(stdout);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reportUiError(
        output,
        'Capture LabVIEW Launch (X11 desktop size)',
        new Error(`Unable to resolve the full X11 desktop dimensions (${reason}). Install x11-utils and retry.`),
      );
      return;
    }
  }
  const runId = newCaptureRunId();
  const dir = path.join(capturesDir, `run-${runId}`);
  const framePattern = path.join(dir, 'frame-%05d.png');
  // LBA-REQ-141 (ADR-0104): the run folder exists before the inbox is armed, so every reservation names a folder its
  // capture made; a start that does not hand the capture over removes it again while it is empty.
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    reportUiError(output, 'Capture LabVIEW Launch', err);
    return;
  }
  captureStartDir = dir;
  // LBA-REQ-141 (ADR-0104): with the capture account's NITraces inbox present, the run reserves it before the NI
  // writers start; without it, traces stay the optional manual save of ADR-0100.
  if (process.platform === 'win32' && !await armTraceInbox(context, output, runId, dir)) return;
  let ffmpegArgs: string[] = [];
  let passthrough: string[] = [];
  // LBA-REQ-117: an ffmpeg that lists each frame's grab time as the frame passes times the frames by it.
  let grabTimes = false;
  let metadataHelp = '';
  if (!waylandCapture) {
    try {
      passthrough = ffmpegPassthroughArgs(ffmpegVersionText(ffmpeg));
      metadataHelp = ffmpegMetadataFilterHelpText(ffmpeg);
      grabTimes = ffmpegFrameGrabTimesSupported(metadataHelp);
      ffmpegArgs = ffmpegPipeCaptureArgsForPlatform(process.platform, process.env, x11VideoSize, frameIntervalSeconds, maxFps, passthrough, grabTimes);
    } catch (error) {
      reportUiError(output, 'Capture LabVIEW Launch (ffmpeg arguments)', error);
      return;
    }
  }
  // An ffmpeg that prints nothing has not said it cannot: a first start can outlast the 5 s probe while it is scanned.
  const arrivalClockReason = waylandCapture || grabTimes
    ? undefined
    : metadataHelp.trim() === ''
      ? 'ffmpeg did not say whether it can list the time it grabs each frame (-hide_banner -h filter=metadata printed nothing within 5 s)'
      : 'this ffmpeg cannot list the time it grabs each frame (its metadata filter has no direct option, which ffmpeg 4.3 added)';
  // LBA-REQ-142 (#251): rebuild the machine SBOM only once nothing can refuse the Start any more, before anything is
  // launched. A refused Start would otherwise make the previous run's record stale. A failure leaves it absent and never
  // stops Start.
  output.appendLine('Machine SBOM: rebuilding it with the VIPM CLI.');
  const subjects = await readDrsPinIdentity(drsPaths(context).packageDirectory).then(
    (drs): MachineSubject[] => [
      { name: 'labview-benchmark-actor', version: extensionVersion(context) },
      { name: 'diadem-reviewer-station', version: drs.version, sha256: drs.sha256 },
    ],
    () => 'the pinned DRS version could not be read from the extension package',
  );
  const machineSbom = await regenerateMachineSbom({
    file: machineSbomPath(), copies: captureCfg<unknown>('machineSbomCopies', []), installer: ecosystemInstallerFiles(), subjects,
  });
  output.appendLine(machineSbom.status === 'present'
    ? `Machine SBOM: sha256:${machineSbom.sha256} (VIPM ${machineSbom.vipmEdition}; the SBOM stays on this machine).`
    : `Machine SBOM: absent (${machineSbom.reason}); issue filing is refused until a capture Start writes it.`);
  const resourcesFile = path.join(dir, 'resources.jsonl');
  const captureMetadata = captureMetadataForPlatform(process.platform, sessionType);
  captureMetadata.workload = workload;
  if (frameIntervalSeconds !== undefined) captureMetadata.frameIntervalSeconds = frameIntervalSeconds;
  if (maxFps !== undefined) captureMetadata.framesPerSecond = maxFps;
  // Only a workspace-level value classifies a run; a User-settings value would classify every workspace.
  const classificationSetting = vscode.workspace.getConfiguration('labviewBenchmarkActor').inspect<string>('runClassification');
  captureMetadata.runClassification = runClassificationSetting(classificationSetting?.workspaceValue);
  captureMetadata.machineSbom = machineSbom;
  output.appendLine(`Run classification: ${captureMetadata.runClassification} (labviewBenchmarkActor.runClassification in workspace settings; only a test or benchmark classification can be filed as an issue).`);
  writeFileSync(
    path.join(dir, 'capture-meta.json'),
    `${JSON.stringify(captureMetadata, null, 2)}\n`,
  );
  // Handoff beacon: mark the capture in flight so the agent's poll knows one is running (LBA-REQ-055).
  const startClock = new Date();
  const startedAt = startClock.toISOString();
  const utcOffsetMinutes = captureOffsetAtBoundary(process.platform, startClock);
  const capturingBeacon = writeCaptureStatusBeacon(context.extensionUri, dir, (b) => b.buildCapturingStatus({ runDir: dir, startedAt }), output);
  // LBA-REQ-116: ffmpeg's frames are counted as they arrive, against a stall threshold of ten frame periods (one frame
  // period is 1 / the maximum frame rate, or the desktop interval), at least 5 s. The GNOME recorder's frames are taken
  // from its video at Stop, so only its exit is watched.
  const framePeriodSeconds = desktop ? frameIntervalSeconds ?? 60 : 1 / (maxFps ?? DEFAULT_CAPTURE_MAX_FPS);
  const frameSource = trackFrameSource(
    context.extensionUri,
    dir,
    startedAt,
    capturingBeacon,
    waylandCapture ? null : frameSourceStallMs(framePeriodSeconds),
    waylandCapture ? 'the GNOME Shell recorder' : 'ffmpeg',
    output
  );

  // 1) Capture the operator-visible desktop: direct ffmpeg on Windows/Xorg, GNOME Shell recorder on Wayland.
  let recorder: ChildProcess;
  let recorderClosed: Promise<RecorderExit>;
  let recorderKind: ActiveCapture['recorderKind'] = 'frame-sequence';
  let videoFile: string | undefined;
  let ring: CaptureRing | undefined;
  let tdms: CaptureTdmsSink | undefined;
  let frameStamper: FrameGrabStamper | undefined;
  // A capture that fails to start finishes its TDMS worker and replaces its capturing beacon with a failed one: the
  // agent's poll must not wait on a capture that never started. That beacon, like its frame source, has no TDMS.
  const failStart = async (step: string, err: unknown): Promise<void> => {
    frameSource.end();
    frameStamper?.close();
    if (tdms) await finishCaptureTdms(tdms, output);
    const message = err instanceof Error ? err.message : String(err);
    await frameSource.written();
    await writeCaptureStatusBeacon(context.extensionUri, dir, (b) => b.buildFailedStatus({ runDir: dir, startedAt, stoppedAt: new Date().toISOString(), error: message }), output);
    reportUiError(output, `Capture LabVIEW Launch (${step})`, err);
  };
  try {
    if (waylandCapture) {
      const started = await startGnomeScreencast(path.join(dir, 'visible-desktop'), output, maxFps ?? DEFAULT_CAPTURE_MAX_FPS);
      recorder = started.recorder;
      recorderClosed = started.closed;
      recorderKind = 'gnome-video';
      videoFile = started.videoFile;
      output.appendLine(`Wayland session detected; recording the operator-visible desktop through GNOME Shell -> ${videoFile}`);
    } else {
      if (tdmsOn) {
        // LBA-REQ-128: a stop, a stall and a return to writing each rewrite the capturing beacon with TDMS as it is.
        try {
          const sink = new CaptureTdmsSink(dir, {
            minFreeBytes: captureMinFreeBytes(captureCfg<unknown>('captureMinFreeGiB', DEFAULT_CAPTURE_MIN_FREE_GIB)),
            onStop: (error, code) => {
              output.appendLine(`TDMS: stopped (${code}): ${error.message}`);
              void vscode.window.showWarningMessage(`TDMS stopped: ${error.message}. The PNG capture goes on.`);
              frameSource.rewrite();
            },
            onStateChange: (state) => {
              // Once Stop has started, the stop beacon tells how TDMS ended; a reply landing before it is not reported.
              if (frameSource.ended()) return;
              output.appendLine(tdmsStateLine(state));
              frameSource.rewrite();
            },
            backlog: () => ring?.backlogFraction() ?? 0,
          });
          tdms = sink;
          frameSource.setTdms(() => sink.status());
        } catch (error) {
          // TDMS is a copy for review: a worker that cannot start leaves the PNG capture as it is.
          const message = error instanceof Error ? error.message : String(error);
          output.appendLine(`TDMS: could not start: ${message}`);
          void vscode.window.showWarningMessage(`TDMS could not start: ${message}. The PNG capture goes on.`);
          // Built at each read, so its updatedAt is when the beacon read it, as the sink's status is.
          frameSource.setTdms(() => tdmsStartFailureStatus(message));
        }
      }
      const tdmsSink = tdms;
      // LBA-REQ-117: each frame is timed by the grab time ffmpeg lists in the run folder, or by its arrival from the
      // first grab time that cannot be trusted.
      const stamper = grabTimes
        ? new FrameGrabStamper(new FrameGrabTimesReader(path.join(dir, FRAME_GRAB_TIMES_FILE)), {
          maxAgeMs: frameGrabMaxAgeMs(framePeriodSeconds),
          onFallback: (state) => output.appendLine(frameClockFallbackLine(state)),
        })
        : undefined;
      frameStamper = stamper;
      const frameRing = new CaptureRing(dir, ringBytes, {
        onError: (error) => {
          output.appendLine(`capture ring: ${error.message}`);
          void vscode.window.showErrorMessage(`Capture frames are not reaching ${dir}: ${error.message}. Stop the capture and check the drive.`);
        },
        ...(tdmsSink
          ? {
            onFrameWritten: (packet, bytes, stream) => tdmsSink.offer(packet, bytes, stream),
            onFrameArrived: (packet) => tdmsSink.arrived(packet),
            onBacklogChange: () => tdmsSink.updateBacklog(),
          }
          : {}),
        ...(stamper ? { frameTime: (frameIndex, arrivalEpochMs) => stamper.frameTime(frameIndex, arrivalEpochMs) } : {}),
      });
      ring = frameRing;
      // ffmpeg runs in the run folder, where it writes FRAME_GRAB_TIMES_FILE (LBA-REQ-117); resolveFfmpegCommand has
      // already made a configured path absolute.
      const ffmpegProcess = spawn(ffmpeg, ffmpegArgs, { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      recorder = ffmpegProcess;
      // An ffmpeg that already stopped reading fails the quit request with EPIPE, an 'error' on the stream, not a throw.
      ffmpegProcess.stdin?.on('error', (error) => output.appendLine(`ffmpeg could not be asked to quit (${error.message}); Stop waits for it to close.`));
      ffmpegProcess.stdout?.on('data', (chunk: Buffer) => {
        frameRing.write(chunk);
        frameSource.watch.frames(frameRing.stats().framesReceived);
      });
      // Read stderr so ffmpeg never blocks on a full pipe; keep the end for an unexpected exit (LBA-REQ-116).
      let stderrTail = '';
      ffmpegProcess.stderr?.on('data', (data: Buffer) => { stderrTail = (stderrTail + data.toString()).slice(-4000); });
      recorderClosed = new Promise<RecorderExit>((resolve) => {
        ffmpegProcess.on('close', (code, signal) => resolve({ code, signal, stderrTail }));
      });
      // An ffmpeg that cannot start emits 'error' instead of throwing: wait for 'spawn', so that failure ends here too.
      await new Promise<void>((resolve, reject) => {
        const started = (): void => {
          ffmpegProcess.off('error', failed);
          resolve();
        };
        const failed = (error: Error): void => {
          ffmpegProcess.off('spawn', started);
          reject(new Error(`ffmpeg failed to start (${error.message}). Install ffmpeg or set labviewBenchmarkActor.ffmpegPath.`));
        };
        ffmpegProcess.once('spawn', started);
        ffmpegProcess.once('error', failed);
      });
    }
  } catch (err) {
    await failStart('screen recorder', err);
    return;
  }
  // LBA-REQ-116: an exit before Stop stops the frame source; at Stop or after a failed start the watch is stopped first.
  void recorderClosed.then((exit) => frameSource.watch.recorderExited(exit));
  recorder.on('error', (e) => {
    output.appendLine(`ffmpeg error: ${e.message}. Set "labviewBenchmarkActor.ffmpegPath" to ffmpeg.exe.`);
    void vscode.window.showErrorMessage(
      `ffmpeg failed to start (${e.message}). Install ffmpeg or set labviewBenchmarkActor.ffmpegPath.`
    );
  });

  // The recorder, ring and TDMS worker are running, and Stop reaches them only once the capture is handed over below:
  // until then, a step that throws stops what has started and fails the start.
  let sampler: ChildProcess | undefined;
  let gpuSampler: GpuSampler | undefined;
  let status: vscode.StatusBarItem | undefined;
  let captureOwner: ActiveCapture;
  try {
    // 2) CPU/RAM/disk sampler.
    const samplerCommand = resourceSamplerCommand(process.platform, resourcesFile);
    const samplerProcess = spawn(samplerCommand.command, samplerCommand.args,
      samplerCommand.windowsHide ? { windowsHide: true, stdio: 'ignore' } : { stdio: 'ignore' });
    sampler = samplerProcess;
    // Like ffmpeg, a sampler that cannot start (no powershell or bash) emits 'error' instead of throwing: wait for
    // 'spawn', so that failure fails the start; a later error is logged.
    await new Promise<void>((resolve, reject) => {
      let started = false;
      samplerProcess.once('spawn', () => {
        started = true;
        resolve();
      });
      samplerProcess.on('error', (error) => {
        if (started) output.appendLine(`resource sampler error: ${error.message}`);
        else reject(new Error(`the CPU/RAM/disk sampler (${samplerCommand.command}) failed to start (${error.message})`));
      });
    });

    // 2b) GPU sampler: one-shot nvidia-smi per sample at the same cadence, stamped by nvidia-smi's own timestamp
    // on the same epoch-ms axis; no nvidia-smi => gpu.json says why (never zeros).
    gpuSampler = startGpuSampler({ dir, run: nvidiaSmiRunner() });
    // A gpu.json that cannot be written at start rejects `ready` long before Stop awaits it: say so now. Stop reports it
    // again, as gpu.json not finished.
    gpuSampler.ready.catch((error: unknown) => output.appendLine(
      `GPU series: gpu.json could not be written (${error instanceof Error ? error.message : String(error)}); the capture goes on without GPU samples`));

    // 3) launch LabVIEW itself.
    if (labview) {
      try {
        // A file that cannot be run (EACCES) is reported as an 'error' after spawn returns, not as a throw.
        const labviewProcess = spawn(labview, [], { detached: true, stdio: 'ignore' });
        labviewProcess.on('error', (error) => output.appendLine(`LabVIEW launch error: ${error.message}`));
        labviewProcess.unref();
      } catch (err) {
        output.appendLine(`LabVIEW launch error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    status.text = desktop ? '$(debug-stop) Stop Desktop Capture' : '$(debug-stop) Stop LabVIEW Capture';
    status.tooltip = 'Stop the LabVIEW-launch capture and open the frame correlator';
    status.command = 'labviewBenchmarkActor.stopCapture';
    status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    status.show();

    captureOwner = {
      runId,
      workload,
      source: String(captureMetadata.source),
      plane: process.platform === 'win32' ? 'WIN' : 'LINUX',
      dir,
      recorder,
      recorderClosed,
      recorderKind,
      ffmpegCommand: ffmpeg,
      framePattern,
      maxFps,
      videoFile,
      ring,
      tdms,
      frameSource,
      frameStamper,
      arrivalClockReason,
      sampler,
      gpuSampler,
      status,
      startedAt,
      utcOffsetMinutes,
      traceInbox: traceArmedRunId === runId,
    };
    activeCapture = captureOwner;
  } catch (err) {
    // Each step is tried on its own; the recorder stops first, so the ring and TDMS worker are finished with every
    // frame it sent. The recorder's exit is then not one of the frame source's.
    frameSource.watch.stop();
    status?.dispose();
    try {
      sampler?.kill();
    } catch {
      /* ignore */
    }
    await gpuSampler?.stop().catch(() => undefined);
    try {
      if (recorderKind === 'gnome-video') recorder.kill('SIGINT');
      else recorder.stdin?.write('q\n');
    } catch {
      /* stopRecorder kills it */
    }
    await stopRecorder(recorder, recorderClosed).catch(() => undefined);
    await ring?.finish().catch((error: unknown) => output.appendLine(`capture ring: ${error instanceof Error ? error.message : String(error)}`));
    await failStart('capture start', err);
    return;
  }
  writeCaptureSessionState(captureOwner, 'capturing', undefined, output);
  frameSource.watch.start();
  const rate = desktop ? `one frame every ${frameIntervalSeconds} s` : `up to ${maxFps} fps`;
  output.appendLine(`capture started: ${dir} (${captureOwner.source} ${rate}${passthrough.length > 0 ? `, ${passthrough.join(' ')}` : ''} + CPU/RAM/disk; ${desktop ? 'desktop' : 'LabVIEW launching'})${ring ? ` through a ${ringBytes / 1024 ** 2} MiB RAM ring` : ''}`);
  if (frameStamper?.state().clock === 'recorder') output.appendLine(`frame times: when ffmpeg grabbed each frame, as it lists them in ${path.join(dir, FRAME_GRAB_TIMES_FILE)} (LBA-REQ-117)`);
  else if (arrivalClockReason) output.appendLine(`frame times: when each frame arrives, because ${arrivalClockReason} (LBA-REQ-117)`);
  // A Stop asked for while starting stops it next (captureLaunchCommand): there is nothing to offer a Stop for.
  if (captureStopRequested) return;
  void vscode.window
    .showInformationMessage(
      desktop ? `Recording the desktop every ${frameIntervalSeconds} seconds.` : `Capturing the visible LabVIEW launch at up to ${maxFps} fps, as many frames as this computer takes in. Interact with LabVIEW to create benchmark variations, then click "Stop LabVIEW Capture" in the status bar.`,
      'Stop now'
    )
    .then((a) => {
      if (a === 'Stop now') void vscode.commands.executeCommand('labviewBenchmarkActor.stopCapture');
    });
}

async function stopCaptureCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const cap = activeCapture;
  if (!cap) {
    if (captureStarting) {
      captureStopRequested = true;
      void vscode.window.showInformationMessage('The LabVIEW capture is still starting. It stops as soon as it has started.');
      return;
    }
    void vscode.window.showInformationMessage(captureFinalizing ? 'The LabVIEW capture is already stopping.' : 'No LabVIEW capture is running.');
    return;
  }
  activeCapture = undefined;
  captureFinalizing = true;
  try {
    await finalizeCapture(context, output, cap);
  } finally {
    captureFinalizing = false;
  }
}

async function finalizeCapture(context: vscode.ExtensionContext, output: vscode.OutputChannel, cap: ActiveCapture): Promise<void> {
  // Stop first ends the measurement at its boundary, so the wait for the trace inbox lock below never lengthens it.
  const stopUtcOffsetMinutes = captureOffsetAtBoundary(process.platform, new Date());
  // LBA-REQ-116: from here the recorder ends because Stop asked. One that exited before was reported then, and Stop
  // keeps the frames it sent instead of failing for that exit.
  const exitedBeforeStop = cap.frameSource.watch.state === 'stopped';
  cap.frameSource.watch.stop();
  // LBA-REQ-128: TDMS may still stop while it finishes; the stop or failed beacon holds that, and no capturing beacon
  // is written after it. Ending the beacons writes nothing.
  cap.frameSource.end();
  try {
    cap.sampler.kill();
  } catch {
    /* ignore */
  }
  // The GPU sampler is asked to stop now and awaited below, with nothing awaited before it.
  const gpuStopped = cap.gpuSampler.stop();
  // The recorder is asked to finish now: its frames are assembled only after it has closed (below).
  try {
    if (cap.recorderKind === 'gnome-video') cap.recorder.kill('SIGINT');
    else cap.recorder.stdin?.write('q\n');
  } catch {
    /* stopRecorder kills it */
  }
  // LBA-REQ-141: the traces are pending before anything advertises the stopped run; Stop does not wait for them. A
  // host that ends before this leaves its run armed, and the next resume takes it over as pending.
  if (cap.traceInbox) markTracesPending(context, output, cap.runId);
  writeCaptureSessionState(cap, 'finalizing', undefined, output);
  cap.status.dispose();
  // A GPU series that cannot be finished is a warning: the recorder, ring and TDMS worker are still stopped below, as
  // Stop has already let go of the capture.
  try {
    const gpuHeader = await gpuStopped;
    output.appendLine(`GPU series: ${JSON.stringify({ available: gpuHeader.available, reason: gpuHeader.reason, gpus: gpuHeader.gpus, sampleCount: gpuHeader.sampleCount, queryFallback: gpuHeader.queryFallback })}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`GPU series: gpu.json could not be finished (${message}); the capture stops without it`);
    void vscode.window.showWarningMessage(`The GPU series (gpu.json) could not be finished: ${message}. The capture stops without it.`);
  }
  // Finalize the active recorder before assembling its frames: the ring is finished only after the recorder has
  // closed, so every frame it wrote to its stdout is in the ring (LBA-REQ-109).
  let recorderStopFailure: unknown;
  try {
    const outcome = await stopRecorder(cap.recorder, cap.recorderClosed);
    const ffmpegRecorder = cap.recorderKind === 'frame-sequence';
    recorderStopFailure = exitedBeforeStop ? undefined : recorderExitFailure(ffmpegRecorder ? 'ffmpeg' : 'the GNOME Shell recorder', await cap.recorderClosed, outcome, ffmpegRecorder);
  } catch (error) {
    recorderStopFailure = error;
  }
  // The frame source's last capturing beacon is written before the stopped or failed one.
  await cap.frameSource.written();
  if (cap.recorderKind === 'gnome-video') {
    try {
      if (recorderStopFailure !== undefined) throw recorderStopFailure;
      if (!cap.videoFile || !existsSync(cap.videoFile)) throw new Error('GNOME Shell did not produce a visible-desktop recording');
      // LBA-REQ-112: GNOME records a video at the maximum rounded up. Stop keeps at most one of its frames in each
      // 1/maximum, with no copy added, and times each frame kept by its own timestamp in the recording.
      const waylandFps = cap.maxFps ?? DEFAULT_CAPTURE_MAX_FPS;
      const passthrough = ffmpegPassthroughArgs(ffmpegVersionText(cap.ffmpegCommand));
      const timesFile = path.join(cap.dir, WAYLAND_FRAME_TIMES_FILE);
      let frameTimes: number[];
      try {
        await execFileAsync(cap.ffmpegCommand, waylandFrameExtractionArgs(cap.videoFile, cap.framePattern, waylandFps, passthrough), {
          cwd: cap.dir,
          timeout: 120000,
          windowsHide: true,
        });
        frameTimes = waylandFrameTimes(readFileSync(timesFile, 'utf8'));
      } finally {
        rmSync(timesFile, { force: true });
      }
      const frames = frameFilesInSequence(readdirSync(cap.dir));
      if (frames.length !== frameTimes.length) {
        throw new Error(`ffmpeg took ${frames.length} frame(s) from the GNOME recording but timed ${frameTimes.length}`);
      }
      const startSeconds = Date.parse(cap.startedAt) / 1000;
      frames.forEach((name, index) => {
        const timestamp = startSeconds + frameTimes[index];
        utimesSync(path.join(cap.dir, name), timestamp, timestamp);
      });
    } catch (error) {
      const stoppedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      writeCaptureSessionState(cap, 'failed', stoppedAt, output);
      await writeCaptureStatusBeacon(context.extensionUri, cap.dir, (b) => b.buildFailedStatus({ runDir: cap.dir, startedAt: cap.startedAt, stoppedAt, error: message, frameSource: cap.frameSource.watch.status(), tdms: cap.frameSource.tdmsStatus() }), output);
      reportUiError(output, 'Finalize visible Wayland capture', error);
      return;
    }
  }

  const stoppedAt = new Date().toISOString();
  try {
    let ringFailure: unknown;
    if (cap.ring) {
      try {
        const ring = await cap.ring.finish().finally(() => (cap.tdms ? finishCaptureTdms(cap.tdms, output) : undefined));
        const mib = (bytes: number): string => (bytes / 1024 ** 2).toFixed(1);
        output.appendLine(
          `capture ring: ${ring.framesWritten} of ${ring.framesReceived} frame(s) written, ${ring.framesDeferred} deferred (ring full); `
          + `peak ${mib(ring.peakUsedBytes)} of ${mib(ring.ringBytes)} MiB; drain ${ring.drainMBps ?? 0} MB/s, slowest frame ${ring.maxFrameWriteMs} ms`,
        );
      } catch (error) {
        ringFailure = error;
      }
    }
    recordFrameClock(cap, output, stopUtcOffsetMinutes);
    // The frames that did arrive are on the drive; a recorder that failed or never closed still fails the stop,
    // and names its own cause beside a ring failure it may have caused.
    const failures = [recorderStopFailure, ringFailure].filter((failure) => failure !== undefined);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new Error(failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join('; '));
    const record = await assembleCapture(context, cap.dir);
    // Handoff beacon FIRST: the rich stop status (which resolves the agent's await poll) also tells us the
    // peak-write frame, so the correlator opens THERE -- the human + agent land on the evidence, not frame 0.
    const samples = readResourceSamples(cap.dir);
    const status = await writeCaptureStatusBeacon(context.extensionUri, cap.dir, (b) => b.buildCaptureStatus(record, samples, { runDir: cap.dir, startedAt: cap.startedAt, stoppedAt, frameSource: cap.frameSource.watch.status(), tdms: cap.frameSource.tdmsStatus() }), output);
    writeCaptureSessionState(cap, 'stopped', stoppedAt, output);
    const peakIndex = peakFrameIndexOf(status);
    await openCorrelatorForCapture(context, output, cap.dir, record, peakIndex);
    const achieved = achievedFramesPerSecond(record.frames.map((frame) => Number(frame.tMs)));
    const rate = `${achieved === null ? 'rate unknown' : `${achieved.toFixed(2)} fps achieved`}${cap.maxFps === undefined ? '' : ` (maximum ${cap.maxFps} fps)`}`;
    output.appendLine(`capture stopped: ${record.frameCount} frames, ${rate} -> correlator @ frame ${peakIndex + 1} (peak write; beacon written)`);
    if (cap.traceInbox) void presentPendingTraces(context, output, cap.runId);
    else startTraceGuide(context, output, cap.dir, cap.runId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeCaptureSessionState(cap, 'failed', stoppedAt, output);
    await writeCaptureStatusBeacon(context.extensionUri, cap.dir, (b) => b.buildFailedStatus({ runDir: cap.dir, startedAt: cap.startedAt, stoppedAt, error: message, frameSource: cap.frameSource.watch.status(), tdms: cap.frameSource.tdmsStatus() }), output);
    reportUiError(output, 'Assemble LabVIEW capture', err);
    if (cap.traceInbox) void presentPendingTraces(context, output, cap.runId);
  }
}

/** LBA-REQ-117: the Output line for a capture whose frames are timed by their arrival from `state.frame` on. */
function frameClockFallbackLine(state: FrameClockState): string {
  return `frame times: from frame ${state.frame} on, each frame is timed by its arrival instead of by when ffmpeg grabbed it, because ${state.reason} (LBA-REQ-117)`;
}

/**
 * LBA-REQ-117: once every frame has arrived, records in capture-meta.json, which assembly copies into capture.json's
 * `meta`, what the frame times are (see CaptureFrameClock) and, for arrival times, why and from which frame.
 */
function recordFrameClock(cap: ActiveCapture, output: vscode.OutputChannel, stopUtcOffsetMinutes: number | undefined): void {
  cap.frameStamper?.close();
  let clock: Pick<CaptureMetadata, 'frameClock' | 'frameClockReason' | 'frameClockFallbackFrame'>;
  const state = cap.frameStamper?.state();
  if (cap.recorderKind === 'gnome-video') clock = { frameClock: 'recording' };
  else if (state === undefined) clock = { frameClock: 'arrival', frameClockReason: cap.arrivalClockReason };
  else if (state.clock === 'recorder') clock = { frameClock: 'recorder' };
  else clock = { frameClock: 'arrival', frameClockReason: state.reason, frameClockFallbackFrame: state.frame };
  const metaFile = path.join(cap.dir, 'capture-meta.json');
  try {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    const offsets = captureOffsetPair(cap.utcOffsetMinutes, stopUtcOffsetMinutes);
    writeFileSync(metaFile, `${JSON.stringify({ ...meta, ...clock, ...offsets }, null, 2)}\n`);
  } catch (error) {
    output.appendLine(`frame times: capture-meta.json could not record them as ${clock.frameClock} (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** LBA-REQ-110: finish the capture's TDMS series and tell the reviewer where to open each stream's series (LBA-REQ-111). */
async function finishCaptureTdms(sink: CaptureTdmsSink, output: vscode.OutputChannel): Promise<void> {
  const tdms = await sink.finish();
  const mib = (tdms.bytesWritten / 1024 ** 2).toFixed(1);
  output.appendLine(
    `TDMS: ${tdms.framesWritten} frame(s) (one per second per stream), ${tdms.streams.length} stream(s), ${tdms.splits} split(s), ${mib} MiB in ${tdms.dir}; `
    + `${tdms.framesSkippedBusy} skipped while the writer was busy, ${tdms.framesSkippedBacklog} while PNG frames waited for the drive, `
    + `${tdms.framesSkippedRam} to stay within its RAM`
    + (tdms.stopped === null ? '' : `; stopped early: ${tdms.stopped}`),
  );
  // The path index.json lists first: a series recovered without its first split names the split it kept.
  for (const stream of tdms.streams.filter((s) => s.frames > 0 && s.firstSplitPath !== null)) {
    output.appendLine(
      `TDMS: review ${stream.firstSplitPath} (stream ${stream.stream}, ${stream.width}x${stream.height}) in Measurement Data Viewer (VS Code extension wovalab.tdms-viewer).`,
    );
  }
  for (const line of tdmsFailureLines(tdms, sink.summaryError)) output.appendLine(line);
}

async function assembleCapture(context: vscode.ExtensionContext, dir: string): Promise<LaunchCaptureRecord> {
  const builder = await loadCaptureBuilder(context.extensionUri);
  const grab = (await importEsm(mediaEsmUrl(context.extensionUri, 'markerImageGrab.mjs'))).resolveMarkerImageGrab as MarkerImageGrabFn;
  return assembleCaptureFromDir(dir, builder, {
    grab,
    gpuCue: {
      utilThresholdPct: captureCfg<number>('gpuCueThresholdPct', 10),
      memoryRiseMb: captureCfg<number>('gpuCueMemoryRiseMb', 100)
    }
  });
}

async function openCorrelatorForCapture(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  dir: string,
  record: LaunchCaptureRecord,
  initialIndex = 0
): Promise<void> {
  const correlator = await loadCorrelatorBuilder(context.extensionUri);
  const panel = vscode.window.createWebviewPanel(
    'lbaFrameCorrelator',
    'LabVIEW Launch Frame Correlator',
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [vscode.Uri.file(dir)] }
  );
  const framesModel = record.frames.map((f) =>
    buildCorrelatorFrame(f, panel.webview.asWebviewUri(vscode.Uri.file(path.join(dir, String(f.image)))).toString())
  );
  // Auto-jump to the beacon's peak-write frame (clamped inside buildCorrelatorModel): open on the evidence, not frame 0.
  const model = buildCorrelatorModel(framesModel, initialIndex, record.markers, record.diskNames, record);
  panel.webview.html = correlator.buildFrameCorrelatorHtml(model, getNonce(), panel.webview.cspSource);

  // Persist the correlator's marker edits into the capture metadata so they survive a reopen: an added marker
  // (LBA-REQ-114) and a removal or its Undo (LBA-REQ-115). Every one of them with a request number is answered,
  // because the correlator waits for each answer, and `failed` says why capture.json could not be read or written:
  // - an add (`add`) as frame-marker-add, with `failed` also when the marker is not an object, its label is refused
  //   or capture.json already holds an exact twin of it; with `failed` the correlator takes the marker off again;
  // - a removal (`removal`) as frame-marker-removal, with the index capture.json had the marker at, which Undo
  //   restores it to; null when no stored marker matched (or the posted one is not a marker); with `failed`
  //   capture.json still holds the marker;
  // - an Undo (`restore`) as frame-marker-restore, with the index capture.json got the marker back at; null when it
  //   already held it (or the posted one is not a marker); the correlator shows the marker again only without `failed`.
  // Other messages are ignored.
  const capturePath = path.join(dir, 'capture.json');
  panel.webview.onDidReceiveMessage(
    (msg: CorrelatorMarkerMessage | undefined) => {
      if (!msg || !CORRELATOR_MARKER_MESSAGES.has(String(msg.type))) {
        return;
      }
      const outcome: CorrelatorMarkerOutcome = msg.marker && typeof msg.marker === 'object'
        ? applyCorrelatorMarkerMessage(output, capturePath, msg)
        : { index: null, ...(msg.type === 'frame-marker' ? { failed: 'the marker is not an object' } : {}) };
      const failed = outcome.failed === undefined ? {} : { failed: outcome.failed };
      if (msg.type === 'frame-marker-removed' && typeof msg.removal === 'number') {
        void panel.webview.postMessage({ type: 'frame-marker-removal', removal: msg.removal, index: outcome.index, ...failed });
      } else if (msg.type === 'frame-marker-restored' && typeof msg.restore === 'number') {
        void panel.webview.postMessage({ type: 'frame-marker-restore', restore: msg.restore, index: outcome.index, ...failed });
      } else if (msg.type === 'frame-marker' && typeof msg.add === 'number') {
        void panel.webview.postMessage({ type: 'frame-marker-add', add: msg.add, ...failed });
      }
    },
    undefined,
    context.subscriptions
  );
  output.appendLine(`correlator opened for ${dir} (${framesModel.length} frames)`);
}

interface CorrelatorMarkerMessage {
  type?: string;
  marker?: unknown;
  index?: unknown;
  removal?: unknown;
  restore?: unknown;
  add?: unknown;
}
const CORRELATOR_MARKER_MESSAGES: ReadonlySet<string> = new Set(['frame-marker', 'frame-marker-removed', 'frame-marker-restored']);

/**
 * The index a removed marker had in capture.json, or a restored one got there (else null), and why capture.json
 * could not be read or written, or did not store an added marker.
 */
interface CorrelatorMarkerOutcome {
  index: number | null;
  failed?: string;
}

/** LBA-REQ-114/115: apply one correlator marker message to capture.json; the Output line names the marker. */
function applyCorrelatorMarkerMessage(output: vscode.OutputChannel, capturePath: string, msg: CorrelatorMarkerMessage): CorrelatorMarkerOutcome {
  const marker = msg.marker as { frameIndex?: unknown; label?: unknown };
  const frame = String(marker.frameIndex);
  try {
    if (msg.type === 'frame-marker-removed') {
      const removed = removeCaptureMarker(capturePath, marker);
      output.appendLine(
        removed
          ? `removed marker @frame ${frame} (index ${removed.index}) from ${capturePath}: ${JSON.stringify(removed.marker)}`
          : `frame-marker-removed: no stored marker matches, capture.json is unchanged: ${JSON.stringify(marker)}`
      );
      return { index: removed ? removed.index : null };
    }
    if (msg.type === 'frame-marker-restored') {
      const index = restoreCaptureMarker(capturePath, marker, msg.index);
      output.appendLine(
        index === null
          ? `frame-marker-restored: not restored (already stored, or not a marker), capture.json is unchanged: ${JSON.stringify(marker)}`
          : `restored marker @frame ${frame} at index ${index} in ${capturePath}: ${JSON.stringify(marker)}`
      );
      return { index };
    }
    let stored: unknown = marker;
    if (marker.label !== undefined) {
      try {
        stored = { ...marker, label: validateMarkerLabel(marker.label) };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        output.appendLine(`frame-marker refused (${reason}), capture.json is unchanged: ${JSON.stringify(marker)}`);
        return { index: null, failed: reason };
      }
    }
    // appendCaptureMarker skips an exact twin (#138) without a word; the correlator, which shows the marker, is told
    const held = (JSON.parse(readFileSync(capturePath, 'utf8')) as { markers?: unknown }).markers;
    if (Array.isArray(held) && held.some((existing) => isTwinMarker(existing, stored))) {
      output.appendLine(`frame-marker not stored (capture.json already holds an exact twin of it), capture.json is unchanged: ${JSON.stringify(marker)}`);
      return { index: null, failed: 'capture.json already holds an exact twin of it' };
    }
    const count = appendCaptureMarker(capturePath, stored);
    output.appendLine(`persisted frame-marker @frame ${frame} (${count} total) to ${capturePath}`);
  } catch (err) {
    output.appendLine(`failed to persist ${String(msg.type)}: ${String(err)}`);
    return { index: null, failed: err instanceof Error ? err.message : String(err) };
  }
  return { index: null };
}

interface MarkerPickItem extends vscode.QuickPickItem {
  index: number;
  instantMs: number;
}

/** One quick-pick row per stored marker: frame (from 1, as the correlator shows it), time, kind, label, index. */
function markerPickItem(marker: unknown, index: number, twin: boolean): MarkerPickItem {
  const m = (marker && typeof marker === 'object' ? marker : {}) as Record<string, unknown>;
  const timed = typeof m.instantMs === 'number' && Number.isFinite(m.instantMs);
  const frame = typeof m.frameIndex === 'number' ? `frame ${m.frameIndex + 1}` : 'no frame';
  const time = timed ? `t=${Math.round(m.instantMs as number)} ms` : 't=?';
  return {
    label: `${frame} \u00b7 ${time} \u00b7 ${typeof m.kind === 'string' ? m.kind : 'marker'}`,
    ...(typeof m.label === 'string' ? { description: m.label } : {}),
    detail: `index ${index}${typeof m.id === 'string' ? `, id ${m.id}` : ''}${twin ? ', exact twin of an earlier marker' : ''}`,
    picked: twin,
    index,
    instantMs: timed ? (m.instantMs as number) : Number.POSITIVE_INFINITY
  };
}

// LBA-REQ-115: remove markers from a capture on disk. The latest capture, or the one the user picks; every marker in a
// multi-select quick pick in time order, the later marker of each exact twin pair already selected; one write.
async function removeCaptureMarkersCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const captures = listCaptureDirs(capturesRoot(context));
    if (captures.length === 0) {
      void vscode.window.showInformationMessage('No LabVIEW capture yet. Run "Capture LabVIEW Launch" to record one.');
      return;
    }
    let capture = captures[0];
    if (captures.length > 1) {
      const pick = await vscode.window.showQuickPick(
        captures.map((c, i) => ({ label: c.runId, ...(i === 0 ? { description: 'latest' } : {}), capture: c })),
        { title: 'Remove Capture Markers', placeHolder: 'Pick the capture (the latest is first)' }
      );
      if (!pick) return;
      capture = pick.capture;
    }
    const capturePath = path.join(capture.dir, 'capture.json');
    const record = JSON.parse(readFileSync(capturePath, 'utf8')) as { markers?: unknown };
    const markers: unknown[] = Array.isArray(record.markers) ? record.markers : [];
    if (markers.length === 0) {
      void vscode.window.showInformationMessage(`Capture ${capture.runId} has no markers.`);
      return;
    }
    const items = markers
      .map((marker, index) => markerPickItem(marker, index, markers.slice(0, index).some((earlier) => isTwinMarker(earlier, marker))))
      .sort((a, b) => a.instantMs - b.instantMs || a.index - b.index);
    const chosen = await vscode.window.showQuickPick(items, {
      title: `Remove Capture Markers: capture ${capture.runId}`,
      placeHolder: 'Select the markers to remove (exact twins are already selected)',
      canPickMany: true
    });
    if (!chosen || chosen.length === 0) return;
    // The picked indexes are into the markers listed above; an agent may have changed capture.json meanwhile.
    const removed = removeCaptureMarkersAt(capturePath, chosen.map((item) => item.index), markers);
    for (const { marker, index } of removed) {
      const frame = String((marker as { frameIndex?: unknown } | null)?.frameIndex);
      output.appendLine(`removed marker @frame ${frame} (index ${index}) from ${capturePath}: ${JSON.stringify(marker)}`);
    }
    void vscode.window.showInformationMessage(`Removed ${removed.length} marker(s) from capture ${capture.runId}.`);
  } catch (err) {
    reportUiError(output, 'Remove Capture Markers', err);
  }
}

// #134 slice 1: export the frames between two markers of the latest local capture as an MP4 inside that capture's
// clips/ directory (the clip never leaves the machine). Options use the clip CLI's flags.
async function exportClipCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  try {
    const { dir, runId } = resolveCaptureDir(capturesRoot(context), 'latest');
    const spec = await vscode.window.showInputBox({
      title: 'Export Clip Between Markers',
      prompt: `Capture ${runId}: leave empty for the latest two markers (full frame), or give clip options`,
      placeHolder: '--from-marker 0 --to-marker 1 | --from-frame 10 --to-frame 40 [--crop x,y,w,h | --monitor 0]'
    });
    if (spec === undefined) return;
    const { options } = parseClipArgs(spec.split(/\s+/).filter((t) => t.length > 0));
    const receipt = await exportCaptureClip(dir, options, { ffmpeg: resolveFfmpegChecked() });
    const clip = receipt.clip as { file: string; sha256: string; durationMs: number };
    output.appendLine(`clip exported: ${path.join(dir, clip.file)} sha256=${clip.sha256} (${clip.durationMs} ms)`);
    void vscode.window.showInformationMessage(`Clip exported to ${clip.file} in capture ${runId} (${clip.durationMs} ms, sha256 ${clip.sha256.slice(0, 12)}\u2026).`);
  } catch (err) {
    reportUiError(output, 'Export Clip Between Markers', err);
  }
}

// Open the frame correlator for the most recent VM-local capture (or guide the user to record one).
async function openFrameCorrelatorCommand(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel
): Promise<void> {
  try {
    const root = capturesRoot(context);
    const runs = existsSync(root)
      ? readdirSync(root)
          .filter((d) => existsSync(path.join(root, d, 'capture.json')))
          .sort()
      : [];
    if (runs.length === 0) {
      const pick = await vscode.window.showInformationMessage(
        'No LabVIEW capture yet. Run "Capture LabVIEW Launch" to record one.',
        'Capture LabVIEW Launch'
      );
      if (pick === 'Capture LabVIEW Launch') {
        void vscode.commands.executeCommand('labviewBenchmarkActor.captureLaunch');
      }
      return;
    }
    const dir = path.join(root, runs[runs.length - 1]);
    const record = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as LaunchCaptureRecord;
    // If a capture-status beacon is present, open on its peak-write frame too (not just on a fresh stop).
    await openCorrelatorForCapture(context, output, dir, record, readPeakFrameIndex(dir));
  } catch (err) {
    reportUiError(output, 'Open Frame Correlator', err);
  }
}

// --- Extension-embedded AGENTS.md (issue #98) --------------------------------------------------------------
// The .vsix bundles media/AGENTS.md + media/agents.manifest.json (staged from extension-agents/ by
// scripts/stage-media.mjs). These commands let a user's coding agent pick up the version-pinned instructions,
// mirroring `lbabus agents` (print / --out / --check). The manifest sha256 (over the CANONICAL body) is the
// single integrity anchor -- no header parsing for the drift check.
const AGENTS_SCHEME = 'lba-agents';

// Canonical body: LF, no trailing whitespace, single trailing newline. MUST stay byte-identical to
// scripts/agentsManifest.mjs canonicalizeAgents so the sha256 matches on every plane (Windows CRLF included).
function canonicalizeAgents(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[\s\uFEFF]*$/, '') + '\n';
}

function agentsSha256(text: string): string {
  return createHash('sha256').update(canonicalizeAgents(text), 'utf8').digest('hex');
}

interface BundledAgents {
  body: string;
  version: string;
  sha256: string;
}

async function readBundledAgents(context: vscode.ExtensionContext): Promise<BundledAgents> {
  const mdUri = vscode.Uri.joinPath(context.extensionUri, 'media', 'AGENTS.md');
  const manifestUri = vscode.Uri.joinPath(context.extensionUri, 'media', 'agents.manifest.json');
  const body = Buffer.from(await vscode.workspace.fs.readFile(mdUri)).toString('utf8');
  const manifest = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(manifestUri)).toString('utf8'));
  return { body, version: String(manifest.version), sha256: String(manifest.sha256) };
}

function extensionVersion(context: vscode.ExtensionContext): string {
  return String(context.extension?.packageJSON?.version ?? 'unknown');
}

// Materialized file = a single-line provenance stamp + the canonical body. checkAgents strips the stamp before
// hashing, so the stamp never affects the drift check (the manifest sha256 is over the body only).
function stampedAgents(bundle: BundledAgents, extVersion: string): string {
  const header =
    `<!-- GENERATED: labview-benchmark-actor extension AGENTS.md v${bundle.version} ` +
    `(sha256:${bundle.sha256.slice(0, 12)}) - emitted by labview-benchmark-actor v${extVersion}. ` +
    `Regenerate with the "Write Agent Instructions" command; do not hand-edit this header. -->\n\n`;
  return header + canonicalizeAgents(bundle.body);
}

function stripAgentsStamp(text: string): string {
  return text.replace(/^<!-- GENERATED: labview-benchmark-actor extension AGENTS\.md[^\n]*-->\n\n?/, '');
}

async function uriExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

// A read-only virtual document serving the shipped canonical (stamped), for `showAgents` and the diff view.
class AgentsContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly context: vscode.ExtensionContext) {}

  async provideTextDocumentContent(): Promise<string> {
    const bundle = await readBundledAgents(this.context);
    return stampedAgents(bundle, extensionVersion(this.context));
  }
}

function agentsCanonicalUri(version: string): vscode.Uri {
  return vscode.Uri.parse(`${AGENTS_SCHEME}:AGENTS.md?v=${version}`);
}

async function writeAgentsCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage(
      'Open a folder first: "Write Agent Instructions" materializes AGENTS.md at the workspace root.'
    );
    return;
  }
  const bundle = await readBundledAgents(context);
  const target = vscode.Uri.joinPath(folder.uri, 'AGENTS.md');

  if (await uriExists(target)) {
    const choice = await vscode.window.showWarningMessage(
      `AGENTS.md already exists at the workspace root. Overwrite it with the extension's v${bundle.version}?`,
      { modal: true },
      'Overwrite',
      'Show Diff'
    );
    if (choice === 'Show Diff') {
      await vscode.commands.executeCommand(
        'vscode.diff',
        target,
        agentsCanonicalUri(bundle.version),
        `AGENTS.md (workspace) \u2194 extension v${bundle.version}`
      );
      return;
    }
    if (choice !== 'Overwrite') {
      return; // Cancel / dismissed
    }
  }

  const content = stampedAgents(bundle, extensionVersion(context));
  await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
  output.appendLine(`wrote ${target.fsPath} (extension AGENTS.md v${bundle.version})`);
  void vscode.window.showInformationMessage(`Wrote AGENTS.md (v${bundle.version}) to the workspace root.`);
}

async function showAgentsCommand(context: vscode.ExtensionContext): Promise<void> {
  const bundle = await readBundledAgents(context);
  const doc = await vscode.workspace.openTextDocument(agentsCanonicalUri(bundle.version));
  await vscode.languages.setTextDocumentLanguage(doc, 'markdown');
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function checkAgentsCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage(
      'Open a folder first: "Check Agent Instructions" verifies the workspace AGENTS.md.'
    );
    return;
  }
  const bundle = await readBundledAgents(context);
  const target = vscode.Uri.joinPath(folder.uri, 'AGENTS.md');
  if (!(await uriExists(target))) {
    void vscode.window.showWarningMessage('No AGENTS.md at the workspace root. Run "Write Agent Instructions" first.');
    return;
  }
  const workspaceText = Buffer.from(await vscode.workspace.fs.readFile(target)).toString('utf8');
  const actual = agentsSha256(stripAgentsStamp(workspaceText));
  if (actual === bundle.sha256) {
    output.appendLine(`AGENTS.md matches the shipped canonical (v${bundle.version} sha256:${bundle.sha256.slice(0, 12)}).`);
    void vscode.window.showInformationMessage(`AGENTS.md matches the shipped extension canonical (v${bundle.version}).`);
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    `AGENTS.md has DRIFTED from the extension canonical (v${bundle.version}).`,
    'Show Diff',
    'Rewrite'
  );
  if (choice === 'Show Diff') {
    await vscode.commands.executeCommand(
      'vscode.diff',
      target,
      agentsCanonicalUri(bundle.version),
      `AGENTS.md (workspace) \u2194 extension v${bundle.version}`
    );
  } else if (choice === 'Rewrite') {
    await vscode.workspace.fs.writeFile(target, Buffer.from(stampedAgents(bundle, extensionVersion(context)), 'utf8'));
    void vscode.window.showInformationMessage(`Rewrote AGENTS.md to the extension canonical (v${bundle.version}).`);
  }
}

// Create a cleanroom WORKER VM for cross-machine routing (the distributed-CI north-star): drives the reusable
// cloner experiments/multi-vm-topology/clone-cleanroom-worker.sh, which linked-clones the golden Ubuntu+LabVIEW
// base VM from its snapshot, assigns distinct NAT ports, provisions it (Node + the provider-delegation harness),
// and launches the worker as a PERSISTENT systemd unit -- so the host router can route capability-differentiated
// tasks across REAL VMs (proven by experiments/provider-delegation/prove-2vm-routing.mjs). The script uses
// VBoxManage + ssh + bash, so this is a Linux/macOS host operator tool; it runs in an integrated terminal so the
// operator watches the VM come up (and can answer any prompt). Inputs are validated to a safe charset + quoted,
// so nothing typed into the prompts can inject shell.
function cleanroomPortValidator(v: string): string | undefined {
  return /^\d{1,5}$/.test(v) && Number(v) > 0 && Number(v) < 65536 ? undefined : 'Enter a valid TCP port (1-65535)';
}

function cleanroomShellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function resolveCloneScript(context: vscode.ExtensionContext): string | undefined {
  const rel = path.join('experiments', 'multi-vm-topology', 'clone-cleanroom-worker.sh');
  const candidates: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.push(path.join(folder.uri.fsPath, rel));
  }
  candidates.push(path.join(context.extensionUri.fsPath, rel));
  return candidates.find((candidate) => existsSync(candidate));
}

async function createCleanroomCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  if (process.platform === 'win32') {
    void vscode.window.showErrorMessage(
      'Create Cleanroom Worker VM is a Linux/macOS host tool (it drives VBoxManage + ssh via a bash script).'
    );
    return;
  }
  const script = resolveCloneScript(context);
  if (!script) {
    void vscode.window.showErrorMessage(
      'Cleanroom cloner not found (experiments/multi-vm-topology/clone-cleanroom-worker.sh). Open the labview-benchmark-actor repo as a workspace folder.'
    );
    return;
  }
  const cloneName = await vscode.window.showInputBox({
    prompt: 'Cleanroom clone VM name',
    value: 'lba-cleanroom-clone-01',
    validateInput: (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? undefined : 'Use letters, digits, dot, dash, underscore only'),
  });
  if (!cloneName) {
    return;
  }
  const sshPort = await vscode.window.showInputBox({ prompt: 'Guest SSH host port', value: '2223', validateInput: cleanroomPortValidator });
  if (!sshPort) {
    return;
  }
  const workerPort = await vscode.window.showInputBox({ prompt: 'Worker host port', value: '7441', validateInput: cleanroomPortValidator });
  if (!workerPort) {
    return;
  }
  const actorId = await vscode.window.showInputBox({
    prompt: 'Worker actor id',
    value: 'cleanroom-clone',
    validateInput: (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? undefined : 'Use letters, digits, dot, dash, underscore only'),
  });
  if (!actorId) {
    return;
  }

  output.appendLine(`[createCleanroom] cloning -> ${cloneName} (ssh ${sshPort}, worker ${workerPort}, actor ${actorId})`);
  output.show(true);
  const terminal = vscode.window.createTerminal({ name: `LBA Create Cleanroom: ${cloneName}` });
  terminal.show(true);
  const args = [cloneName, sshPort, workerPort, actorId].map(cleanroomShellQuote).join(' ');
  terminal.sendText(`bash ${cleanroomShellQuote(script)} ${args}`);
}

// Bootstrap the LabVIEW AUTHORING LANE (labview_assistant + its DQMH dependency + the .vipb VI-Package build).
// WINDOWS ONLY: labview_assistant drives the LabVIEW IDE via ActiveX, so the lane runs on a Windows cleanroom,
// not the Linux host. This surfaces the committed PowerShell bootstrap (experiments/authoring-lane/
// bootstrap-authoring-lane.ps1) so it can be run against a Windows cleanroom that has LabVIEW + VIPM Community.
function resolveAuthoringLaneScript(context: vscode.ExtensionContext): string | undefined {
  const rel = path.join('experiments', 'authoring-lane', 'bootstrap-authoring-lane.ps1');
  const candidates: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.push(path.join(folder.uri.fsPath, rel));
  }
  candidates.push(path.join(context.extensionUri.fsPath, rel));
  return candidates.find((candidate) => existsSync(candidate));
}

async function bootstrapAuthoringLaneCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const script = resolveAuthoringLaneScript(context);
  if (!script) {
    void vscode.window.showErrorMessage(
      'Authoring-lane bootstrap not found (experiments/authoring-lane/bootstrap-authoring-lane.ps1). Open the labview-benchmark-actor repo as a workspace folder.'
    );
    return;
  }
  void vscode.window.showInformationMessage(
    'The LabVIEW authoring lane is Windows-only (labview_assistant drives LabVIEW via ActiveX). Run this on a Windows cleanroom with LabVIEW + VIPM Community activated.'
  );
  output.appendLine(`[bootstrapAuthoringLane] ${script} (Windows/pwsh: clones labview_assistant, installs DQMH, builds the .vipb)`);
  output.show(true);
  const terminal = vscode.window.createTerminal({ name: 'LBA Authoring Lane Bootstrap' });
  terminal.show(true);
  terminal.sendText(`pwsh -NoProfile -File "${script}"`);
}

// Resolve a repo-relative file from the open workspace folder(s), falling back to the bundled extension copy.
function resolveWorkspaceRepoFile(context: vscode.ExtensionContext, rel: string): string | undefined {
  const candidates: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.push(path.join(folder.uri.fsPath, rel));
  }
  candidates.push(path.join(context.extensionUri.fsPath, rel));
  return candidates.find((candidate) => existsSync(candidate));
}

// Actor Corroboration Grid (ADR-0014, LBA-REQ-023): run the whole grid end-to-end over the committed witnesses
// and print the release decision -- machine-corroborated across independence + quorum + attestation + mesh, then
// held at the human sign-off gate. Cross-platform (Node); reads only committed evidence.
async function runCorroborationGridCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const script = resolveWorkspaceRepoFile(context, path.join('experiments', 'acg-grid', 'grid-run-proof.mjs'));
  if (!script) {
    void vscode.window.showErrorMessage(
      'Corroboration grid runner not found (experiments/acg-grid/grid-run-proof.mjs). Open the labview-benchmark-actor repo as a workspace folder.'
    );
    return;
  }
  output.appendLine(`[runCorroborationGrid] node ${script}`);
  output.show(true);
  const terminal = vscode.window.createTerminal({ name: 'LBA Corroboration Grid' });
  terminal.show(true);
  terminal.sendText(`node "${script}"`);
}

// Verify-before-install (ADR-0022, LBA-REQ-031): verify a release's corroboration provenance -- every witness
// attestation must be enrolled-signed AND included in the signed transparency log -- running the same verifier
// the reviewer workstation runs before installing the .vsix. Cross-platform (Node).
async function verifyReleaseProvenanceCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  const script = resolveWorkspaceRepoFile(context, path.join('experiments', 'acg-transparency', 'verify-release-inclusion.mjs'));
  if (!script) {
    void vscode.window.showErrorMessage(
      'Release-provenance verifier not found (experiments/acg-transparency/verify-release-inclusion.mjs). Open the labview-benchmark-actor repo as a workspace folder.'
    );
    return;
  }
  output.appendLine(`[verifyReleaseProvenance] node ${script}`);
  output.show(true);
  const terminal = vscode.window.createTerminal({ name: 'LBA Verify Release Provenance' });
  terminal.show(true);
  terminal.sendText(`node "${script}"`);
}

// Throughput-to-disk LADDER (the benchmark-variation witness, operator direction 2026-08-04): run the C# `tpd`
// disk-throughput ladder via experiments/throughput-to-disk/run-ladder.mjs and record a
// throughput-ladder-receipt@v1. Best-effort reproducible -- the CROSS-WITNESS variation (compare-ladders.mjs) is
// the corroboration signal, NOT byte-identity; the timestamp differentiates each run. No LabVIEW. Linux/macOS
// host (the tpd + fsync measure the sustained to-disk rate); this is the extension's LINUX path.
async function runThroughputLadderCommand(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
  if (process.platform === 'win32') {
    void vscode.window.showErrorMessage(
      'Run Throughput-to-Disk Ladder is a Linux/macOS tool (the C# tpd + fsync measure sustained to-disk throughput).'
    );
    return;
  }
  const script = resolveWorkspaceRepoFile(context, path.join('experiments', 'throughput-to-disk', 'run-ladder.mjs'));
  if (!script) {
    void vscode.window.showErrorMessage(
      'Throughput ladder runner not found (experiments/throughput-to-disk/run-ladder.mjs). Open the labview-benchmark-actor repo as a workspace folder.'
    );
    return;
  }
  const plane = await vscode.window.showInputBox({
    prompt: 'Witness plane name (differentiates this witness in the corroboration)',
    value: 'REVIEWER-LINUX',
    validateInput: (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? undefined : 'Use letters, digits, dot, dash, underscore only'),
  });
  if (!plane) {
    return;
  }
  const rungs = await vscode.window.showInputBox({
    prompt: 'Ladder rungs (comma-separated, increasing disk load)',
    value: '256M,512M,1G',
    validateInput: (v) => (/^\s*\d+(\.\d+)?[KMG]?(\s*,\s*\d+(\.\d+)?[KMG]?)*\s*$/i.test(v) ? undefined : 'Comma-separated sizes, e.g. 256M,512M,1G'),
  });
  if (!rungs) {
    return;
  }
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(script);
  const outFile = path.join(folder, `throughput-ladder-${plane}.json`);
  output.appendLine(`[runThroughputLadder] node ${script} --plane ${plane} --rungs ${rungs} --out ${outFile}`);
  output.show(true);
  const terminal = vscode.window.createTerminal({ name: `LBA Throughput Ladder: ${plane}` });
  terminal.show(true);
  terminal.sendText(`node "${script}" --plane "${plane}" --rungs "${rungs}" --out "${outFile}"`);
}

// LBA-REQ-129: the trace guide of the last stopped capture, and the status bar item of the last trace check.
let traceGuide: { dispose(): void } | undefined;
let traceStatus: vscode.StatusBarItem | undefined;
// LBA-REQ-141 (ADR-0104): this extension host's trace inbox store, the run a starting capture armed, the active post-Stop
// collection guide (waiting on its choices, collecting, or asking the abandon reason), the newest guide's status bar
// item, and a Recheck asked for after a refused arm.
let traceAttachments: TraceAttachments | undefined;
let traceArmedRunId: string | undefined;
// LBA-REQ-141 (ADR-0104): the run folder a starting capture made before arming; removed while empty if not handed over.
let captureStartDir: string | undefined;
type PendingTraceRun = { runId: string; runFolder: string; remedy?: string; lost?: boolean };
let tracePending: { run: PendingTraceRun; phase: 'choices' | 'collecting' | 'reason' | 'dismissed'; dispose(): void; retire(): void } | undefined;
let tracePendingStatus: vscode.StatusBarItem | undefined;
let traceRecheckRequested = false;

function drsPaths(context: vscode.ExtensionContext): DrsPaths {
  return { packageDirectory: path.join(context.extensionUri.fsPath, 'drs'), storageDirectory: context.globalStorageUri.fsPath };
}

/**
 * LBA-REQ-129/141: checks one run's traces with the pinned station, passing capture-recorded UTC offsets when present.
 * Every check of a run goes through `traceChecks`: one at a time per run, and a request waits for a running check and
 * gets a fresh one. Output and the status bar get the verdict, the aggregates and each finding with its fix, from the
 * most recently started check only; never a path or trace content.
 */
async function checkRunTraces(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, runFolder: string, runId: string,
): Promise<TraceCheckOutcome> {
  return (await checkRunTracesRecorded(context, output, runFolder, runId)).outcome;
}

/** A check's outcome with the identity of the file set it read and its start number among the run's checks. */
interface TraceCheckRecord {
  outcome: TraceCheckOutcome;
  identity: string;
  started: number;
}

let traceChecksStarted = 0;
/** The start number of each run's most recently started check, by queue key. */
const latestTraceChecks = new Map<string, number>();

async function checkRunTracesRecorded(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, runFolder: string, runId: string,
): Promise<TraceCheckRecord> {
  const key = traceRunKey(runFolder);
  const result = await traceChecks.request(key, async () => {
    const started = ++traceChecksStarted;
    latestTraceChecks.set(key, started);
    const identity = traceSetIdentity(runFolder);
    const paths = drsPaths(context);
    let outcome: TraceCheckOutcome;
    try {
      const expectUtcOffset = captureUtcOffset(runFolder);
      outcome = await checkDrsTraces(paths, expectUtcOffset === undefined ? { runFolder } : { runFolder, expectUtcOffset });
    } catch (error) {
      outcome = { status: 'error', message: traceCheckFailure(error, { runFolder, others: [paths.packageDirectory, paths.storageDirectory] }) };
    }
    return { output, runId, outcome, identity, started };
  });
  return result;
}

/** LBA-REQ-129: writes a check's verdict to Output and the status bar. */
function showTraceOutcome({ output, runId, outcome }: { output: vscode.OutputChannel; runId: string; outcome: TraceCheckOutcome }): void {
  const label = `[Traces] run ${runId}`;
  if (outcome.status === 'unsupported') output.appendLine(`${label}: ${TRACE_CHECK_UNSUPPORTED}`);
  else if (outcome.status === 'error') output.appendLine(`${label}: the trace check did not run. ${outcome.message}`);
  else for (const line of traceCheckLines(outcome.check)) output.appendLine(`${label}: ${line}`);
  const status = traceStatus ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  const { text, tooltip } = traceStatusText(outcome);
  status.text = text;
  status.tooltip = `Run ${runId}\n${tooltip}`;
  status.command = { command: 'labviewBenchmarkActor.checkTracesForCapture', title: 'Check Traces for Capture', arguments: [runId] };
  status.show();
}

const traceChecks = new TraceCheckQueue<TraceCheckRecord & { output: vscode.OutputChannel; runId: string }>(showTraceOutcome);

/** LBA-REQ-129: tells the developer the verdict of a check they asked for. */
function notifyTraceOutcome(outcome: TraceCheckOutcome, runId: string): void {
  if (outcome.status === 'unsupported') {
    void vscode.window.showInformationMessage(TRACE_CHECK_UNSUPPORTED);
  } else if (outcome.status === 'error') {
    void vscode.window.showWarningMessage(`The traces of run ${runId} were not checked. ${outcome.message}`);
  } else if (outcome.check.verdict === 'pass') {
    void vscode.window.showInformationMessage(`The traces of run ${runId} pass the check (${traceInputsText(outcome.check)}).`);
  } else if (hasNoTraces(outcome.check)) {
    void vscode.window.showInformationMessage(`Run ${runId} has no traces in NITraces yet. Traces are optional; DIAdem opens the capture without them.`);
  } else {
    void vscode.window.showWarningMessage(`The traces of run ${runId} ${outcome.check.verdict === 'fail' ? 'fail' : 'have warnings in'} the check. ${traceFindingsText(outcome.check)}`);
  }
}

/**
 * LBA-REQ-129: after Stop, creates the run's NITraces folder and shows the "Save your traces" guide. While the guide is
 * open, LBA checks the traces each time their files stop changing. The guide closes when it is dismissed, when another
 * capture starts, or when the extension deactivates.
 */
function startTraceGuide(context: vscode.ExtensionContext, output: vscode.OutputChannel, runFolder: string, runId: string): void {
  if (process.platform !== 'win32') return;
  traceGuide?.dispose();
  const folder = path.join(runFolder, NITRACES_DIR);
  try {
    mkdirSync(folder, { recursive: true });
  } catch (error) {
    output.appendLine(`[Traces] run ${runId}: the NITraces folder was not created. ${traceCheckFailure(error, { runFolder, others: [] })}`);
    return;
  }
  const watcher = new TraceFolderWatcher({
    list: () => listTraceFiles(folder),
    check: async () => { await checkRunTraces(context, output, runFolder, runId); },
  });
  const timer = setInterval(() => watcher.tick(), TRACE_WATCH_POLL_MS);
  timer.unref?.();
  let open = true;
  const guide = {
    dispose(): void {
      open = false;
      clearInterval(timer);
      watcher.dispose();
      if (traceGuide === guide) traceGuide = undefined;
    },
  };
  traceGuide = guide;
  output.appendLine(`[Traces] run ${runId}: save DETT and NI I/O Trace into the run's NITraces folder; LBA checks them when their files stop changing`);
  void (async () => {
    while (open) {
      const choice = await vscode.window.showInformationMessage(
        TRACE_GUIDE_MESSAGE, 'Copy NITraces path', 'Reveal in File Explorer', 'Show steps', 'Check traces');
      if (!open) return;
      if (choice === 'Copy NITraces path') {
        await vscode.env.clipboard.writeText(folder);
      } else if (choice === 'Reveal in File Explorer') {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
      } else if (choice === 'Show steps') {
        const docs = await vscode.window.showInformationMessage(
          'Save your traces into NITraces', { modal: true, detail: TRACE_GUIDE_STEPS }, 'Open NI documentation');
        if (docs === 'Open NI documentation') await vscode.env.openExternal(vscode.Uri.parse(NI_TRACE_SAVE_URL));
      } else if (choice === 'Check traces') {
        notifyTraceOutcome(await checkRunTraces(context, output, runFolder, runId), runId);
      } else {
        guide.dispose();
      }
    }
  })().catch((error: unknown) => {
    guide.dispose();
    output.appendLine(`[Traces] run ${runId}: the guide closed. ${traceCheckFailure(error, { runFolder, others: [] })}`);
  });
}

/** LBA-REQ-141: the trace inbox store; its reservation lives in global storage, shared by every window of this VS Code. */
function traceStore(context: vscode.ExtensionContext, output: vscode.OutputChannel): TraceAttachments {
  return traceAttachments ??= new TraceAttachments({
    stateDir: path.join(context.globalStorageUri.fsPath, 'trace-inbox'),
    collect: collectTraces,
    spawn: spawnTraceCollector,
    // The one normal check of the published run copy, never of the inbox; Open in DIAdem still rechecks at launch.
    queueCheck: (runFolder, runId) => {
      void checkRunTraces(context, output, runFolder, runId).then((outcome) => notifyTraceOutcome(outcome, runId));
    },
  });
}

/**
 * LBA-REQ-141: at a Windows capture's Start, before anything is recorded. Without `%USERPROFILE%\NITraces` the capture
 * starts as before (ADR-0100). With it, an unresolved earlier run blocks the start, and the inbox is reserved for this
 * run only while it holds no earlier trace set; the operator then starts the NI writers and confirms. False: do not
 * start (a refused arm, or the operator cancelled); the caller releases what was armed.
 */
async function armTraceInbox(context: vscode.ExtensionContext, output: vscode.OutputChannel, runId: string, dir: string): Promise<boolean> {
  const store = traceStore(context, output);
  const inbox = traceInboxPath(process.platform, process.env);
  try {
    const unresolved = store.resume();
    if (unresolved) {
      output.appendLine(`[Traces] capture not started: the traces of run ${unresolved.runId} are pending`);
      void vscode.window.showWarningMessage(`The traces of run ${unresolved.runId} are pending. Select Traces saved or Abandon traces for it before another capture.`);
      showPendingTraces(context, output, { runId: unresolved.runId, runFolder: unresolved.runFolder, remedy: unresolved.remedy });
      return false;
    }
    const held = store.reservation();
    if (held && store.isMine(held) && held.state === 'armed' && activeCapture?.runId !== held.runId) store.disarm(held.runId);
    else if (held) {
      const message = store.reservedMessage(held);
      output.appendLine(`[Traces] capture not started: ${message}`);
      void vscode.window.showWarningMessage(message);
      return false;
    }
  } catch (error) {
    reportUiError(output, 'Capture (trace inbox)', error);
    return false;
  }
  if (!inbox || !existsSync(inbox)) return true;
  // The collection helper checks both folders as a collection would (drive, volume format, reparse points), so a run is
  // never armed for traces that no Retry could collect. A trace-enabled Start only; it takes about a second.
  const problem = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Checking the capture folder for trace collection…' },
    () => traceStartProblem(dir, inbox, checkTracePaths),
  );
  if (problem) {
    output.appendLine(`[Traces] capture not started: ${problem}`);
    void vscode.window.showWarningMessage(problem);
    return false;
  }
  const armed = store.arm({ runId, runFolder: dir, inbox });
  if (armed.status !== 'armed') {
    output.appendLine(`[Traces] capture not started: the trace inbox was not armed. ${armed.message}`);
    if (armed.status === 'stale') {
      const choice = await vscode.window.showWarningMessage(armed.message, { modal: true, detail: armed.detail }, 'Recheck');
      traceRecheckRequested = choice === 'Recheck';
    } else {
      void vscode.window.showWarningMessage(armed.message);
    }
    return false;
  }
  traceArmedRunId = runId;
  output.appendLine(`[Traces] run ${runId}: the trace inbox is armed; start NI I/O Trace logging and DETT, then start the capture`);
  const start = 'Start capture';
  const choice = await vscode.window.showInformationMessage(TRACE_INBOX_ARMED_MESSAGE, { modal: true, detail: TRACE_INBOX_ARMED_DETAIL }, start);
  if (choice !== start) {
    output.appendLine(`[Traces] run ${runId}: capture cancelled; the trace inbox is released`);
    return false;
  }
  return true;
}

/** LBA-REQ-141: at Stop, before the stopped run is advertised. A failure is reported; it never holds Stop up. */
function markTracesPending(context: vscode.ExtensionContext, output: vscode.OutputChannel, runId: string): void {
  try {
    if (traceStore(context, output).markPending(runId)) output.appendLine(`[Traces] run ${runId}: traces pending`);
    else output.appendLine(`[Traces] run ${runId}: this window no longer holds the trace inbox reservation; its traces are not collected`);
  } catch (error) {
    output.appendLine(`[Traces] run ${runId}: pending was not fully recorded; its traces stay required. ${error instanceof Error ? error.message : String(error)}`);
  }
}

const TRACE_LOST_REMEDY = 'this window does not hold its trace inbox reservation, so LBA does not collect into it. Abandon its traces with a reason.';

/**
 * LBA-REQ-141: shows the collection guide of this window's pending run (after Stop, a reload, or from the status bar):
 * 'shown', 'none' (no pending run of this window, or not `runId`), or 'error' when the reservation could not be read.
 */
function openPendingTraces(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, runId?: string,
): { status: 'shown' | 'none' } | { status: 'error'; message: string } {
  let pending;
  try {
    pending = traceStore(context, output).resume();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[Traces] the pending traces could not be read. ${message}`);
    return { status: 'error', message };
  }
  if (!pending || (runId !== undefined && pending.runId !== runId)) return { status: 'none' };
  showPendingTraces(context, output, { runId: pending.runId, runFolder: pending.runFolder, remedy: pending.remedy });
  return { status: 'shown' };
}

/**
 * LBA-REQ-141: `openPendingTraces`, with a read error shown with Retry (never as a lost run). When no pending run of this
 * window is returned and `unresumed` names a run, that run is labelled lost (it can only be abandoned) only when that is
 * verified: the reservation is gone or names another run. While the reservation names the run, the window holding it
 * is named instead, and an unreadable reservation is a read error. A lost label is never inherited: it is verified now.
 */
async function presentPendingTraces(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, runId?: string, unresumed?: () => PendingTraceRun | undefined,
): Promise<'shown' | 'none' | 'dismissed'> {
  for (;;) {
    const opened = openPendingTraces(context, output, runId);
    if (opened.status === 'shown') return 'shown';
    let problem = opened.status === 'error' ? opened.message : undefined;
    const run = opened.status === 'none' ? unresumed?.() : undefined;
    if (opened.status === 'none' && !run) return 'none';
    if (run) {
      const store = traceStore(context, output);
      const held = store.holder();
      if (held === 'free' || (held !== 'unreadable' && held.runId !== run.runId)) {
        showPendingTraces(context, output, { runId: run.runId, runFolder: run.runFolder, lost: true, remedy: TRACE_LOST_REMEDY });
        return 'shown';
      }
      if (held !== 'unreadable') {
        // A live or unverified other window keeps the run, or this window is still capturing it: say so, offer nothing.
        const message = store.isMine(held)
          ? `Run ${run.runId} is still being captured in this window. Stop it, then select Traces saved or Abandon traces.`
          : store.reservedMessage(held);
        output.appendLine(`[Traces] ${message}`);
        void vscode.window.showWarningMessage(message);
        return 'shown';
      }
      problem = 'The trace inbox reservation exists but could not be read.';
      output.appendLine(`[Traces] run ${run.runId}: ${problem}`);
    }
    const retry = 'Retry';
    const subject = runId ?? run?.runId;
    const choice = await vscode.window.showWarningMessage(
      `The pending traces${subject ? ` of run ${subject}` : ''} could not be read. ${problem ?? ''}`.trimEnd(), retry);
    if (choice !== retry) return 'dismissed';
  }
}

/**
 * LBA-REQ-141: the post-Stop guide. It names the operator's stop order; Traces saved (or Retry collection after a
 * refusal) runs the collector once, a refusal keeps the run pending with its remedy, and Abandon traces asks for a
 * reason. A run whose reservation is lost can only be abandoned. A dismissed guide (or one that closed on an error)
 * keeps its run with its status bar item until the run is resolved or a newer guide replaces it, so a click reopens the
 * run as verified then: a lost run with Abandon traces only, a run this window holds with its normal choices.
 * While the run's collection runs or its abandon reason is asked, its guide is kept, never replaced by a second guide
 * that would offer the run again. While the guide only waits on its choices (a hidden notification never answers), or
 * is dismissed, a new request shows them again: the waiting guide is retired, so its late answer does nothing, and the
 * new guide shows only what the request verified now (never an inherited lost label or remedy). A run already copied or
 * abandoned (its record, or the abandonment LBA stores while its folder is away) is offered nothing: that outcome is
 * shown and its guide retired. Each guide has its own status bar item, so a guide that ends never hides the item of a
 * newer one.
 */
function showPendingTraces(context: vscode.ExtensionContext, output: vscode.OutputChannel, request: PendingTraceRun): void {
  const active = tracePending?.run.runId === request.runId ? tracePending : undefined;
  if (active && (active.phase === 'collecting' || active.phase === 'reason')) {
    output.appendLine(`[Traces] run ${request.runId}: its collection guide is already open (${active.phase === 'collecting' ? 'its traces are being collected' : 'it asks why its traces are abandoned'})`);
    return;
  }
  const record = traceStore(context, output).attachment(request.runId, request.runFolder);
  if (record?.runId === request.runId && (record.state === 'copied' || record.state === 'abandoned')) {
    active?.retire();
    const message = record.state === 'copied'
      ? `The traces of run ${request.runId} are already copied into its NITraces.`
      : `The traces of run ${request.runId} are already abandoned (${record.reason ?? 'no reason recorded'}).`;
    output.appendLine(`[Traces] ${message}`);
    void vscode.window.showInformationMessage(message);
    return;
  }
  const run: PendingTraceRun = { ...request };
  if (active) output.appendLine(`[Traces] run ${run.runId}: showing its collection choices again`);
  const { runId, runFolder } = run;
  tracePending?.dispose();
  tracePendingStatus?.dispose();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1);
  tracePendingStatus = status;
  const idle = (): void => {
    status.text = '$(warning) Traces pending';
    status.tooltip = `Run ${runId}: traces pending. Select to collect or abandon them.`;
  };
  idle();
  status.command = 'labviewBenchmarkActor.showPendingTraces';
  status.show();
  let open = true;
  const guide: NonNullable<typeof tracePending> = {
    run,
    phase: 'choices',
    dispose(): void {
      open = false;
      if (tracePending === guide) tracePending = undefined;
    },
    retire(): void {
      guide.dispose();
      if (tracePendingStatus === status) tracePendingStatus = undefined;
      status.dispose();
    },
  };
  tracePending = guide;
  const resolved = (): void => guide.retire();
  // A dismissed guide (or one an error closed) offers nothing more, so a late answer does nothing, but it keeps its run
  // for its status bar item until the run is resolved or a newer guide replaces it.
  const park = (): void => {
    open = false;
    guide.phase = 'dismissed';
    idle();
  };
  output.appendLine(`[Traces] run ${runId}: ${TRACE_COLLECTION_GUIDE}`);
  void (async () => {
    while (open) {
      guide.phase = 'choices';
      const { remedy, lost } = run;
      const choice = lost
        ? await vscode.window.showWarningMessage(`Run ${runId}: ${remedy ?? 'its traces cannot be collected.'}`, ABANDON_TRACES)
        : remedy
          ? await vscode.window.showWarningMessage(`Run ${runId}: traces still pending. ${remedy}`, RETRY_COLLECTION, ABANDON_TRACES)
          : await vscode.window.showInformationMessage(`Run ${runId} stopped. ${TRACE_COLLECTION_GUIDE}`, TRACES_SAVED, ABANDON_TRACES);
      if (!open) return;
      if (choice === TRACES_SAVED || choice === RETRY_COLLECTION) {
        output.appendLine(`[Traces] run ${runId}: collecting the traces from the trace inbox`);
        guide.phase = 'collecting';
        status.text = '$(sync~spin) Collecting traces';
        const outcome = await traceStore(context, output).collect(runId);
        idle();
        if (outcome.status === 'copied') {
          const { files } = outcome.record;
          output.appendLine(`[Traces] run ${runId}: copied ${files?.dett ?? 0} DETT export and ${files?.iotrace ?? 0} NI I/O Trace XML file(s) into the run's NITraces; checking that copy (a copy is not a trace pass)`);
          if (outcome.leftovers?.length) output.appendLine(`[Traces] run ${runId}: left by an interrupted collection (check and remove): ${outcome.leftovers.join(', ')}`);
          resolved();
          return;
        }
        if (outcome.status === 'settled') {
          const { state, reason } = outcome.record;
          output.appendLine(state === 'copied'
            ? `[Traces] run ${runId}: its traces were already copied into the run's NITraces; the trace inbox is released and that copy is checked`
            : `[Traces] run ${runId}: its traces were already abandoned (${reason ?? 'no reason recorded'}); the trace inbox is released`);
          resolved();
          return;
        }
        if (outcome.status === 'pending') {
          run.remedy = outcome.remedy;
          output.appendLine(`[Traces] run ${runId}: still pending. ${outcome.remedy}`);
        } else if (outcome.status === 'lost') {
          run.lost = true;
          run.remedy = outcome.message;
          output.appendLine(`[Traces] run ${runId}: ${outcome.message}`);
        }
      } else if (choice === ABANDON_TRACES) {
        guide.phase = 'reason';
        const reason = await vscode.window.showInputBox({
          prompt: `Why are the traces of run ${runId} abandoned? The run then has incomplete trace evidence.`,
          validateInput: (value) => validateAbandonReason(value),
        });
        if (!open) return;
        if (reason === undefined || validateAbandonReason(reason)) continue;
        try {
          traceStore(context, output).abandon(runId, runFolder, reason);
        } catch (error) {
          void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
          continue;
        }
        output.appendLine(`[Traces] run ${runId}: traces abandoned (${reason.trim()}); the run has incomplete trace evidence and the trace inbox is free`);
        if (readTraceAttachment(runFolder)?.state !== 'abandoned') {
          output.appendLine(`[Traces] run ${runId}: its run folder could not take the record, so LBA keeps the abandonment and writes it there once the folder is back on this machine`);
        }
        resolved();
        return;
      } else {
        park();
        return;
      }
    }
  })().catch((error: unknown) => {
    park();
    output.appendLine(`[Traces] run ${runId}: the collection guide closed. ${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * LBA-REQ-141: no trace check or review launch while a run's traces are pending; an abandoned run opens only after the
 * operator confirms its incomplete trace evidence. Runs that never used the inbox pass unchanged (ADR-0100).
 */
async function traceAttachmentAllows(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, capture: { dir: string; runId: string }, action: 'check' | 'launch',
): Promise<boolean> {
  // The reservation exists only on Windows; while it names the run, a missing record still counts as pending.
  const record = process.platform === 'win32'
    ? traceStore(context, output).attachment(capture.runId, capture.dir)
    : readTraceAttachment(capture.dir);
  const policy = traceAttachmentPolicy(record);
  if (action === 'check' ? policy.check : policy.launch === 'open') return true;
  if (policy.launch === 'confirm') {
    const choice = await vscode.window.showWarningMessage(
      `The traces of run ${capture.runId} were abandoned, so its trace evidence is incomplete. Open the capture in DIAdem anyway?`,
      { modal: true, detail: record?.reason ? `Reason: ${record.reason}` : undefined }, 'Open anyway');
    if (choice !== 'Open anyway') output.appendLine(`[DIAdem] not started: the abandoned traces of run ${capture.runId} were not accepted`);
    return choice === 'Open anyway';
  }
  const message = `The traces of run ${capture.runId} are pending. Select Traces saved or Abandon traces first; ${action === 'check' ? 'LBA checks them once they are copied' : 'DIAdem opens the capture after that'}.`;
  output.appendLine(`[Traces] ${message}`);
  const show = 'Show pending traces';
  const choice = await vscode.window.showWarningMessage(message, show);
  if (choice === show) {
    await presentPendingTraces(context, output, capture.runId, () => ({ runId: capture.runId, runFolder: capture.dir }));
  }
  return false;
}

/** The capture a DIAdem or trace command acts on: an explicit run ID or "latest", the only capture, or the picked one. */
async function pickCapture(root: string, runId: unknown, placeHolder: string): Promise<{ dir: string; runId: string } | undefined> {
  const captures = listCaptureDirs(root);
  const first = captures[0];
  if (!first) throw new Error('No completed capture is available. Capture and stop a LabVIEW launch first.');
  if (runId !== undefined) {
    if (typeof runId !== 'string') throw new Error('Choose a capture run ID or "latest".');
    return resolveCaptureDir(root, runId);
  }
  if (captures.length === 1) return first;
  return vscode.window.showQuickPick(captures.map((item, index) => ({
    ...item, label: item.runId, description: index === 0 ? 'Latest capture' : '',
  })), { placeHolder });
}

/**
 * LBA-REQ-129: the trace check before Open Capture in DIAdem. A fail keeps DIAdem closed and shows the fixes, a warn
 * asks to open anyway, and a pass or a run without traces opens. A station that cannot check opens as before. The
 * verdict that opens DIAdem belongs to the files present at launch: `settle` resolves true only while the files are
 * those of the deciding check and no newer check of the run started; otherwise it checks again and applies the rule
 * to the new verdict, so an accepted warning never opens files that now fail. The gate settles before DIAdem's
 * preparation and again as `runDrs`'s `beforeLaunch`, immediately before the station starts, sharing one limit of
 * re-checks.
 */
function traceLaunchGate(
  context: vscode.ExtensionContext, output: vscode.OutputChannel, capture: { dir: string; runId: string },
): { settle: () => Promise<boolean> } {
  const key = traceRunKey(capture.dir);
  let record: TraceCheckRecord | undefined;
  let rechecks = 0;
  let announced = false;
  const current = (checked: TraceCheckRecord): boolean =>
    latestTraceChecks.get(key) === checked.started && traceSetIdentity(capture.dir) === checked.identity;
  async function settle(): Promise<boolean> {
    for (;;) {
      if (record) {
        const { outcome } = record;
        if (outcome.status === 'unsupported' || current(record)) {
          if (outcome.status === 'checked' && hasNoTraces(outcome.check) && !announced) {
            announced = true;
            output.appendLine(`[Traces] run ${capture.runId}: no traces were saved; traces are optional, so DIAdem opens the capture without them`);
          }
          return true;
        }
        if (rechecks >= TRACE_GATE_MAX_RECHECKS) {
          const message = 'DIAdem was not started: the traces kept changing while they were checked. Open the capture again once they are saved.';
          output.appendLine(`[DIAdem] ${message}`);
          void vscode.window.showWarningMessage(message);
          return false;
        }
        rechecks += 1;
        output.appendLine(`[Traces] run ${capture.runId}: the traces changed after their check; checking them again before DIAdem`);
      }
      record = await checkRunTracesRecorded(context, output, capture.dir, capture.runId);
      if (!await traceVerdictAllowsOpen(output, record.outcome)) return false;
    }
  }
  return { settle };
}

/** Applies the gate's rule to one verdict: fail blocks, a warn other than the lone no-traces one asks, the rest opens. */
async function traceVerdictAllowsOpen(output: vscode.OutputChannel, outcome: TraceCheckOutcome): Promise<boolean> {
  if (outcome.status === 'unsupported') return true;
  if (outcome.status === 'error') {
    const choice = await vscode.window.showWarningMessage(
      'LBA could not check the traces before DIAdem.',
      { modal: true, detail: `${outcome.message}\nOpen the capture without the check, or fix the cause and try again.` },
      'Open anyway');
    if (choice !== 'Open anyway') output.appendLine('[DIAdem] not started: the traces were not checked');
    return choice === 'Open anyway';
  }
  const { check } = outcome;
  const gate = traceGate(check);
  if (gate === 'block') {
    const message = 'DIAdem was not started: the traces fail the check. Fix them in the run\'s NITraces folder, then open the capture again.';
    output.appendLine(`[DIAdem] ${message}`);
    void vscode.window.showWarningMessage(`${message}\n${traceFindingsText(check, 'fail')}`);
    return false;
  }
  if (gate === 'open') return true;
  const choice = await vscode.window.showWarningMessage(
    'The traces have warnings. Open the capture in DIAdem anyway?', { modal: true, detail: traceFindingsText(check) }, 'Open anyway');
  if (choice !== 'Open anyway') output.appendLine('[DIAdem] not started: the trace warnings were not accepted');
  return choice === 'Open anyway';
}

/** How many times the gate checks again for traces that changed after their check before it gives up. */
const TRACE_GATE_MAX_RECHECKS = 5;

function registerDrsCommands(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  const paths = drsPaths(context);
  const key = 'labviewBenchmarkActor.diademAvailable';
  const available = Promise.resolve(vscode.commands.executeCommand('setContext', key, false))
    .then(() => detectDrs(paths))
    .then(async (value) => {
      await vscode.commands.executeCommand('setContext', key, value);
      return value;
    })
    .catch((error: unknown) => {
      output.appendLine(`[DIAdem detection] ${drsFailureMessage(error)}`);
      return false;
    });

  async function open(kind: 'capture' | 'requirements', runId?: unknown): Promise<void> {
    try {
      if (!await available) throw new Error('A supported 64-bit DIAdem installation was not detected. Reload after installing its prerequisites.');
      const root = capturesRoot(context);
      const config = vscode.workspace.getConfiguration('labviewBenchmarkActor');
      const options = {
        stationRoot: config.get<unknown>('drsStationRoot', ''),
        captureDirectories: activeCapture ? [activeCapture.dir] : [],
        captureRoots: [...new Set([
          root, path.join(context.globalStorageUri.fsPath, 'captures'),
          ...(activeCapture ? [path.dirname(activeCapture.dir)] : []),
        ])],
      };
      let message: string;
      if (kind === 'capture') {
        const capture = await pickCapture(root, runId, 'Capture to open in DIAdem Reviewer Station');
        if (!capture) return;
        if (!await traceAttachmentAllows(context, output, capture, 'launch')) return;
        const traces = traceLaunchGate(context, output, capture);
        if (!await traces.settle()) return;
        let review: string;
        try {
          review = await forgetReviewedStationRoot(paths.storageDirectory, capture.dir);
        } catch {
          throw new Error('DIAdem was not started: the record of this run\'s previous review could not be cleared, so findings could later be drafted against the wrong station root. Check the extension\'s global storage folder, then retry.');
        }
        const opened = await runDrs(paths, {
          ...options, kind, runFolder: capture.dir, beforeLaunch: traces.settle,
          // #205: File Findings from Run drafts only against the station root of this review.
          reviewed: (stationRoot) => recordReviewedStationRoot(paths.storageDirectory, capture.dir, stationRoot, review).catch(() => {
            output.appendLine('[DIAdem] The review opened, but its station root could not be recorded, so File Findings from Run will ask you to open the run again.');
          }),
        });
        if (opened === undefined) return;
        message = opened;
      } else {
        const opened = await runDrs(paths, { ...options, kind, snapshot: config.get<unknown>('requirementsSnapshot', '') });
        if (opened === undefined) return;
        message = opened;
      }
      output.appendLine(`[DIAdem] ${message}`);
      output.show(true);
    } catch (error) {
      const message = drsFailureMessage(error);
      output.appendLine(`[DIAdem] ${message}`);
      void vscode.window.showWarningMessage(message);
    }
  }

  async function checkTraces(runId?: unknown): Promise<void> {
    if (process.platform !== 'win32') {
      void vscode.window.showWarningMessage('Check Traces for Capture needs Windows, where DETT, NI I/O Trace and the DIAdem Reviewer Station run.');
      return;
    }
    let root: string;
    try {
      root = capturesRoot(context);
    } catch {
      // The rejected value may be a private path the redaction cannot recognize, so only the setting is named.
      const message = `${CAPTURE_STORAGE_ROOT_SETTING} is not an absolute folder path. Set it to one, or leave it empty for the extension's storage.`;
      output.appendLine(`[Traces] ${message}`);
      void vscode.window.showWarningMessage(message);
      return;
    }
    try {
      const capture = await pickCapture(root, runId, 'Capture whose traces to check');
      if (!capture) return;
      if (!await traceAttachmentAllows(context, output, capture, 'check')) return;
      notifyTraceOutcome(await checkRunTraces(context, output, capture.dir, capture.runId), capture.runId);
    } catch (error) {
      const message = traceCheckFailure(error, { runFolder: root, others: [paths.packageDirectory, paths.storageDirectory] });
      output.appendLine(`[Traces] ${message}`);
      void vscode.window.showWarningMessage(message);
    }
  }

  /**
   * LBA-REQ-134: drafts the run's findings with the pinned station and files the chosen ones, each after its own
   * preview and confirmation. Sign-in is asked for only once a draft and its target are chosen.
   */
  // One preview provider for every run of the command: its sequence keeps preview URIs unique, so VS Code never shows
  // a cached preview from an earlier run, and its queue shows one preview at a time across concurrent runs.
  let findingsConfirm: ReturnType<typeof createVsCodeConfirm> | undefined;
  async function fileFindings(runId?: unknown): Promise<void> {
    if (process.platform !== 'win32') {
      void vscode.window.showWarningMessage('File Findings from Run needs Windows, where the DIAdem Reviewer Station runs.');
      return;
    }
    let root: string;
    try {
      root = capturesRoot(context);
    } catch {
      const message = `${CAPTURE_STORAGE_ROOT_SETTING} is not an absolute folder path. Set it to one, or leave it empty for the extension's storage.`;
      output.appendLine(`[Findings] ${message}`);
      void vscode.window.showWarningMessage(message);
      return;
    }
    let label = '[Findings]';
    try {
      const capture = await pickCapture(root, runId, 'Run whose findings to file');
      if (!capture) return;
      label = `[Findings] run ${capture.runId}`;
      const recordedRun = async () => readRecordedRunClassification(capture.dir);
      let identity: Promise<FilingIdentity> | undefined;
      const result = await fileFindingsFromRun({
        // DRS's run_id and fingerprints use the run folder's name, run-<uuid>.
        runId: path.basename(capture.dir),
        recordedRun,
        lbaVersion: extensionVersion(context),
        draft: async () => {
          const stationRoot = await reviewedStationRoot(paths.storageDirectory, capture.dir);
          if (stationRoot === undefined) {
            throw new Error('This run has not been reviewed in DIAdem Reviewer Station from this VS Code. Open it there first '
              + '(Open Capture in DIAdem Reviewer Station); findings are drafted only against the station root of that review.');
          }
          const expectUtcOffset = captureUtcOffset(capture.dir);
          return draftDrsFindings(paths, {
            stationRoot,
            captureDirectories: activeCapture ? [activeCapture.dir] : [],
            captureRoots: [...new Set([
              root, path.join(context.globalStorageUri.fsPath, 'captures'),
              ...(activeCapture ? [path.dirname(activeCapture.dir)] : []),
            ])],
            runFolder: capture.dir,
            ...(expectUtcOffset === undefined ? {} : { expectUtcOffset }),
          });
        },
        ui: {
          pickDrafts: async (drafts) => (await vscode.window.showQuickPick(drafts.map((draft) => ({
            label: draft.title,
            description: `${draft.kind}${draft.verdict ? ` (${draft.verdict})` : ''}`,
            detail: [draft.evidence[0]?.absolute_time, draft.evidence[0]?.step_id, `fingerprint ${draft.fingerprint}`].filter(Boolean).join(' · '),
            picked: draft.preselected,
            draft,
          })), { canPickMany: true, placeHolder: 'Findings to file (each is previewed and confirmed on its own)', ignoreFocusOut: true }))?.map((item) => item.draft),
          pickTarget: async (draft, targets, proposed) => (await vscode.window.showQuickPick(
            [proposed, ...targets.filter((target) => target !== proposed)].map((target) => ({
              label: target, description: target === proposed ? 'proposed' : '',
            })),
            { placeHolder: `Repository for "${draft.title}" (Escape skips this finding)`, ignoreFocusOut: true },
          ))?.label,
        },
        file: async (request) => {
          identity ??= signInForFiling(vscode.authentication, (url, init) => fetch(url, init));
          const signedIn = await identity;
          findingsConfirm ??= createVsCodeConfirm(vscode, context);
          return fileWithConfirmation(request, {
            writer: new GitHubIssueWriter(signedIn.transport),
            account: signedIn.account,
            redaction: { userNames: [userInfo().username, path.basename(homedir())].filter(Boolean) },
            confirm: findingsConfirm,
            recordedRun,
            machineSbom: machineSbomProvider(readRecordedMachineSbom(capture.dir)),
            beforeWrite: () => signedIn.assertUnchanged(),
          });
        },
      });
      for (const line of findingsResultLines(result)) output.appendLine(`${label}: ${line}`);
      output.show(true);
      const summary = findingsResultLines(result)[0];
      const informational = result.status === 'no-findings' || result.status === 'nothing-selected'
        || (result.status === 'done' && result.outcomes.every((item) => item.outcome !== 'refused' && item.outcome !== 'unconfirmed'));
      void (informational
        ? vscode.window.showInformationMessage(summary) : vscode.window.showWarningMessage(summary));
    } catch (error) {
      const message = traceCheckFailure(error, { runFolder: root, others: [paths.packageDirectory, paths.storageDirectory] });
      output.appendLine(`${label}: nothing was filed. ${message}`);
      void vscode.window.showWarningMessage(`Nothing was filed. ${message}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.openCaptureInDIAdem', (runId?: unknown) => open('capture', runId)),
    vscode.commands.registerCommand('labviewBenchmarkActor.reviewEcosystemRequirementsInDIAdem', () => open('requirements')),
    vscode.commands.registerCommand('labviewBenchmarkActor.checkTracesForCapture', (runId?: unknown) => checkTraces(runId)),
    vscode.commands.registerCommand('labviewBenchmarkActor.fileFindingsFromRun', (runId?: unknown) => fileFindings(runId)),
    // LBA-REQ-141: internal (the pending-traces status bar item); not contributed to the Command Palette.
    vscode.commands.registerCommand('labviewBenchmarkActor.showPendingTraces', async () => {
      // A run this window no longer holds is not resumed, but its waiting or dismissed guide is shown again, as verified
      // now.
      const opened = await presentPendingTraces(context, output, undefined, () => tracePending?.run);
      if (opened !== 'none') return;
      tracePendingStatus?.dispose();
      tracePendingStatus = undefined;
      void vscode.window.showInformationMessage('No traces are pending in this window.');
    }),
    {
      dispose: () => {
        traceGuide?.dispose();
        traceStatus?.dispose();
        traceStatus = undefined;
        tracePending?.dispose();
        tracePendingStatus?.dispose();
        tracePendingStatus = undefined;
        traceAttachments = undefined;
      },
    },
  );
  // LBA-REQ-141: a reload resumes a pending run (or one whose window has gone); Linux never reads a Windows profile.
  if (process.platform === 'win32') void presentPendingTraces(context, output);
}

export function activate(context: vscode.ExtensionContext): void {
  const output = getOutput(context);
  context.subscriptions.push(registerHumanTasks(context));
  registerDrsCommands(context, output);

  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.showCapabilities', () =>
      runCli(output, ['capabilities'], 15000)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.pollBus', () => {
      const { netLog } = busConfig();
      const args = ['net', 'poll', ...(netLog ? ['--log', netLog] : []), '--tail', '10'];
      return runCli(output, args, 30000);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.postNote', async () => {
      const message = await vscode.window.showInputBox({
        prompt: 'Coordination note (ASCII only)',
        placeHolder: 'NOTE ...',
      });
      if (!message) {
        return;
      }
      const { netHosts } = busConfig();
      const args = ['net', 'send', ...(netHosts ? ['--hosts', netHosts] : ['--skip-if-no-peer']), '--type', 'NOTE', '--message', message];
      await runCli(output, args, 20000);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.openViewer', () => {
      const panel = vscode.window.createWebviewPanel(
        'labviewBenchmarkActorViewer',
        'Benchmark Viewer',
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
        }
      );
      panel.webview.html = viewerHtml(panel.webview, context.extensionUri);
    })
  );

  // Real benchmark UI surfaces (LBA-REQ-004/005): render the shipped LabVIEW launch record + 5-run trend and
  // the vertical-line frame correlator, all fed by the real committed fixtures the local gates re-validate.
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.openBenchmarkRun', () =>
      openBenchmarkRunCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openBenchmarkTrend', () =>
      openBenchmarkTrendCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openFrameCorrelator', () =>
      openFrameCorrelatorCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openCrossPlaneTrend', () =>
      openCrossPlaneTrendCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openResourceProfile', () =>
      openResourceProfileCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openCrossPlaneResource', () =>
      openCrossPlaneResourceCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openMeshCalibration', () =>
      openMeshCalibrationCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.openMeshBoard', () =>
      openMeshBoardCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.captureLaunch', () =>
      captureLaunchCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.captureDesktop', () =>
      captureLaunchCommand(context, output, 'desktop-capture')
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.captureLaunchMprr', () =>
      captureLaunchMprrCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.stopCapture', () =>
      stopCaptureCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.exportClip', () =>
      exportClipCommand(context, output)
    ),
    vscode.commands.registerCommand('labviewBenchmarkActor.removeCaptureMarkers', () =>
      removeCaptureMarkersCommand(context, output)
    )
  );

  // Handoff Beacon agent->human request barrier (LBA-REQ-056, ADR-0036): watch handoff/requests/ and surface the
  // agent's asks as in-VM notifications; the "Mark step done" / "Skip" actions (also palette commands) write the
  // op-done beacon the agent awaits.
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.markStepDone', () => markStepDoneCommand(context, output)),
    vscode.commands.registerCommand('labviewBenchmarkActor.skipStep', () => skipStepCommand(context, output)),
    vscode.commands.registerCommand('labviewBenchmarkActor.renderReviewerVerdict', () => renderReviewerVerdictCommand(context, output))
  );
  startHandoffWatcher(context, output);

  // Extension-embedded AGENTS.md (issue #98): read-only canonical provider + materialize/show/check commands.
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(AGENTS_SCHEME, new AgentsContentProvider(context))
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.writeAgents', () => writeAgentsCommand(context, output)),
    vscode.commands.registerCommand('labviewBenchmarkActor.showAgents', () => showAgentsCommand(context)),
    vscode.commands.registerCommand('labviewBenchmarkActor.checkAgents', () => checkAgentsCommand(context, output))
  );

  // Cross-machine cleanroom creation (distributed CI): clone a capability-differentiated worker VM from the
  // golden snapshot and launch its bus worker, so the host router can route across REAL VMs.
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.createCleanroom', () => createCleanroomCommand(context, output))
  );

  // LabVIEW authoring lane (Windows/ActiveX): bootstrap labview_assistant + its DQMH dependency + the .vipb
  // VI-Package build so it can be tested on a Windows cleanroom.
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.bootstrapAuthoringLane', () => bootstrapAuthoringLaneCommand(context, output))
  );

  // Actor Corroboration Grid (ADR-0014 / ADR-0022): surface the end-to-end grid run and the verify-before-install
  // provenance check to the operator, running the same committed engines the local gates re-derive.
  context.subscriptions.push(
    vscode.commands.registerCommand('labviewBenchmarkActor.runCorroborationGrid', () => runCorroborationGridCommand(context, output)),
    vscode.commands.registerCommand('labviewBenchmarkActor.verifyReleaseProvenance', () => verifyReleaseProvenanceCommand(context, output)),
    vscode.commands.registerCommand('labviewBenchmarkActor.runThroughputLadder', () => runThroughputLadderCommand(context, output))
  );

  // Model Context Protocol surface (VS Code 1.101+): expose this extension's own tools (host capabilities,
  // the deterministic benchmark series, the coordination bus) to Copilot agent mode via a bundled stdio
  // JSON-RPC server. No-op on hosts predating the stable MCP API.
  registerBenchmarkActorMcpServerProvider(context);

  // Language-model tools (VS Code 1.101+): let a Copilot AGENT open the benchmark panels + summarize the
  // captured numbers directly from a prompt. No-op on older hosts.
  registerBenchmarkLanguageModelTools(context, output);
}

export function deactivate(): void {
  // Nothing to tear down: all disposables are registered on the extension context.
}
