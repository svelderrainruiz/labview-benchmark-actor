#!/usr/bin/env node
// Maintainer activation test for the labview-benchmark-actor extension (LBA-REQ-001): mock the `vscode`
// module, load the COMPILED extension, and assert activate() registers its full command surface and that
// deactivate() is callable -- proving the extension activates without a real VS Code host or a display.
// Run after `npm run compile` (needs out/extension.js). A re-runnable proof; the full install-activation on
// a published .vsix (Codespace / golden VM) is the maintainer step.
//
// Usage: npm test   (== npm run compile && node test/extension-activation.mjs)

import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, statSync, copyFileSync, chmodSync, utimesSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, dirname, join, posix, relative as relativePath, resolve as resolvePath, sep, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { silentHelper, unstartableHelper, volumeHelper, VOLUME_REFUSAL } from './helpers/trace-helper-fake.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const require = createRequire(import.meta.url);
// Cross-platform temp roots (never rely on a literal POSIX /tmp -- these tests also run on windows-latest CI):
// a (real) global-storage root the correlator fixture is written under, plus two guaranteed-nonexistent roots
// used to prove graceful degradation on a corrupt/missing install.
const gsRoot = join(tmpdir(), 'lba-test-globalstorage-nonexistent-xyz');
const brokenExtRoot = join(tmpdir(), 'lba-nonexistent-ext-xyz');
const brokenGsRoot = join(tmpdir(), 'lba-nonexistent-gs2-xyz');
// LBA-REQ-141: a Windows host's own %USERPROFILE%\NITraces would switch the capture tests to the trace inbox, so they
// run under a synthetic profile without one (the T-141 test below creates its own).
if (process.platform === 'win32') process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'lba-test-profile-'));
// LBA-REQ-142: every capture Start rebuilds %LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json, so the
// tests use a synthetic LOCALAPPDATA and never touch the host's machine SBOM.
if (process.platform === 'win32') process.env.LOCALAPPDATA = mkdtempSync(join(tmpdir(), 'lba-test-localappdata-'));

const compiled = join(here, '..', 'out', 'extension.js');
if (!existsSync(compiled)) {
  console.error('out/extension.js not found -- run `npm run compile` first.');
  process.exit(1);
}

// Deterministically drive `process.platform` so both the Windows-only capture body and the non-Windows
// guard (issue #423) are exercised on any CI host -- including the Linux coverage runner, where the real
// platform would otherwise skip one branch and drop coverage. Returns a restore fn.
function setPlatform(value) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  return () => Object.defineProperty(process, 'platform', original);
}

// Mock the `vscode` module (host-provided at runtime; unavailable in plain node).
const registered = [];
const registeredTools = [];
const panels = [];
const errorMessages = [];
const infoMessages = [];
const infoResponseQueue = [];
const executedCommands = [];
const contextUpdates = [];
const warnMessages = [];
const warnResponseQueue = [];
const sentCommands = [];
const inputQueue = [];
// LBA-REQ-115: each showQuickPick call is recorded; the queued answer is a function of the items (undefined cancels).
const quickPickCalls = [];
const quickPickQueue = [];
const errorResponseQueue = [];
const openedExternal = [];
// LBA-REQ-129: every message with its options and buttons, the commands with their arguments, the clipboard and the
// status bar items, so the trace guide and gate can be followed.
const infoCalls = [];
const warnCalls = [];
const commandCalls = [];
const clipboardWrites = [];
const statusBarItems = [];
// LBA-REQ-110: what the extension tells the reviewer in its Output channel.
const outputLines = [];
// The host's free disk space must not decide unrelated capture tests; the LBA-REQ-108 tests set their own minimum.
// Captures use the smallest RAM ring (16 MiB) so each test capture does not commit the 256 MiB default.
const configStore = { captureMinFreeGiB: 0, captureRingMiB: 16 };
// User-settings values: get() falls back to them; inspect() reports them as globalValue.
const userConfigStore = {};
const taskProviders = [];
let agentsContentProvider = null;
let githubSession;
const mockVscode = {
  window: {
    createOutputChannel: () => ({ append() {}, appendLine(line) { outputLines.push(String(line)); }, show() {}, dispose() {} }),
    showInputBox: async (options) => {
      const value = inputQueue.shift();
      if (options && typeof options.validateInput === 'function' && value !== undefined) {
        const validationError = options.validateInput(value);
        if (validationError) {
          return undefined; // invalid input -> VS Code blocks OK; simulate the user cancelling
        }
      }
      return value;
    },
    showInformationMessage: (message, ...rest) => {
      infoMessages.push(message);
      infoCalls.push({ message, rest });
      return Promise.resolve(infoResponseQueue.length ? infoResponseQueue.shift() : undefined);
    },
    showQuickPick: async (items, options) => {
      const resolved = await items;
      quickPickCalls.push({ items: resolved, options });
      const answer = quickPickQueue.shift();
      return typeof answer === 'function' ? answer(resolved) : answer;
    },
    withProgress: async (_options, task) => task({ report() {} }),
    showWarningMessage: (message, ...rest) => {
      warnMessages.push(message);
      warnCalls.push({ message, rest });
      return warnResponseQueue.length ? warnResponseQueue.shift() : undefined;
    },
    showTextDocument: async () => undefined,
    createStatusBarItem: () => {
      const item = { visible: false, disposed: false, show() { item.visible = true; }, dispose() { item.disposed = true; } };
      statusBarItems.push(item);
      return item;
    },
    createTerminal: (options) => ({
      name: options && options.name,
      show() {},
      sendText: (command) => { sentCommands.push(command); },
    }),
    showErrorMessage: (message) => {
      errorMessages.push(message);
      return Promise.resolve(errorResponseQueue.length ? errorResponseQueue.shift() : undefined);
    },
    createWebviewPanel: (viewType, title) => {
      const panel = {
        viewType,
        title,
        webview: {
          _html: '',
          _msgHandler: null,
          _posted: [],
          postMessage(message) {
            this._posted.push(message);
            return Promise.resolve(true);
          },
          asWebviewUri: (u) => ({ toString: () => `vscode-resource://${u && u.path ? u.path : u}` }),
          cspSource: 'vscode-webview:',
          onDidReceiveMessage(handler, _thisArg, disposables) {
            this._msgHandler = handler;
            const d = { dispose() {} };
            if (Array.isArray(disposables)) { disposables.push(d); }
            return d;
          },
          set html(v) {
            this._html = v;
          },
          get html() {
            return this._html;
          },
        },
      };
      panels.push(panel);
      return panel;
    },
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ThemeColor: class { constructor(id) { this.id = id; } },
  ViewColumn: { Active: -1 },
  ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
  Uri: {
    joinPath: (base, ...parts) => {
      const joined = [base && (base.fsPath || base.path) ? (base.fsPath || base.path) : '', ...parts].join('/');
      return { path: joined, fsPath: joined, toString: () => joined };
    },
    parse: (s) => ({ toString: () => s, path: s, scheme: String(s).split(':')[0] }),
    file: (p) => ({ path: p, fsPath: p, scheme: 'file', toString: () => p }),
    from: ({ scheme, path }) => ({ scheme, path, toString: () => `${scheme}:${path}` }),
  },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  // LBA-REQ-131: no GitHub session unless a test provides one.
  authentication: { getSession: async (...args) => githubSession?.(...args) },
  commands: {
    registerCommand: (id, handler) => {
      registered.push({ id, handler });
      return { dispose() {} };
    },
    executeCommand: async (id, ...args) => {
      executedCommands.push(id);
      commandCalls.push({ id, args });
      if (id === 'setContext') contextUpdates.push(args);
      return undefined;
    },
  },
  tasks: {
    registerTaskProvider: (type, provider) => {
      taskProviders.push({ type, provider });
      return { dispose() {} };
    },
  },
  TaskScope: { Workspace: 1 },
  TaskRevealKind: { Always: 1 },
  TaskPanelKind: { Dedicated: 2 },
  ProcessExecution: class {
    constructor(process, args, options) { this.process = process; this.args = args; this.options = options; }
  },
  Task: class {
    constructor(definition, scope, name, source, execution) {
      Object.assign(this, { definition, scope, name, source, execution });
    }
  },
  env: {
    openExternal: (uri) => { openedExternal.push(uri && uri.toString ? uri.toString() : String(uri)); return Promise.resolve(true); },
    clipboard: { writeText: async (text) => { clipboardWrites.push(text); } },
  },
  workspace: {
    registerTextDocumentContentProvider: (scheme, provider) => {
      if (scheme !== 'lba-filing-preview') agentsContentProvider = provider;
      return { dispose() {} };
    },
    getConfiguration: () => ({
      get: (key, dflt) => (Object.prototype.hasOwnProperty.call(configStore, key) ? configStore[key]
        : Object.prototype.hasOwnProperty.call(userConfigStore, key) ? userConfigStore[key] : dflt),
      inspect: (key) => ({ key, globalValue: userConfigStore[key], workspaceValue: configStore[key] }),
    }),
    workspaceFolders: [{ uri: { path: repoRoot, fsPath: repoRoot } }],
    fs: {
      stat: async (uri) => {
        const p = (uri && (uri.fsPath || uri.path)) || '';
        if (!existsSync(p)) {
          throw Object.assign(new Error('ENOENT'), { code: 'FileNotFound' });
        }
        return { type: 1, size: statSync(p).size };
      },
      readFile: async (uri) => readFileSync((uri && (uri.fsPath || uri.path)) || ''),
      writeFile: async (uri, content) => {
        writeFileSync((uri && (uri.fsPath || uri.path)) || '', content);
      },
    },
    openTextDocument: async () => ({}),
  },
  languages: { setTextDocumentLanguage: async (doc) => doc },
  lm: {
    registerTool: (name, tool) => {
      registeredTools.push({ name, tool });
      return { dispose() {} };
    },
  },
  LanguageModelToolResult: class {
    constructor(parts) {
      this.content = parts;
    }
  },
  LanguageModelTextPart: class {
    constructor(value) {
      this.value = value;
    }
  },
};

// Mock `node:child_process` so the CLI-backed commands exercise the prerequisite-absent branch
// deterministically -- execFile always fails with ENOENT (as if `lbabus` is not installed), regardless
// of whether the coordination CLI happens to be on the test host's PATH.
// captureLaunchMprr spawns a real `node` run of the mprr runner; this mock lets the test drive its
// success / non-zero-exit / spawn-error branches deterministically (the test sets `spawnMode`).
let spawnMode = { code: 0 };
const spawnCalls = [];
// An 'error' a mocked child or its stdin emits with no listener: Node would crash the extension host with it.
const unhandledErrors = [];
// LBA-REQ-109: what a recorder started with `-f image2pipe` writes to its stdout (PNG bytes, in these reads).
let pipeChunks = [];
// How a piped recorder ends (its exit code) and what it writes to stderr; with `ignoresQuit` it sends its frames and
// closes only when killed.
let pipeExit = { code: 0, stderr: [] };
let execFileHandler = () => {
  throw Object.assign(new Error('spawn lbabus ENOENT'), { code: 'ENOENT' });
};
let spawnSyncHandler = (...args) => realChildProcess.spawnSync(...args);
// spawnSync stays REAL (captured before the Module._load patch below): resolveFfmpegChecked/ffmpegRunnable probe
// `<ffmpeg> -version` to detect ENOENT, and the ffmpeg pre-flight test wants that genuine spawn behaviour.
const realChildProcess = require('node:child_process');
const execFileMock = (_file, _args, optionsOrCallback, maybeCallback) => {
  const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
  try {
    const result = execFileHandler(_file, _args);
    callback(null, result.stdout ?? '', result.stderr ?? '');
  } catch (error) {
    callback(error);
  }
};
execFileMock[Symbol.for('nodejs.util.promisify.custom')] = async (file, args, options) => execFileHandler(file, args, options);
const childProcessMock = {
  spawnSync: (...args) => spawnSyncHandler(...args),
  execFile: execFileMock,
  spawn: (_file, _args, opts) => {
    const streamOutput = _file === 'gjs' ? `READY:${_args.at(-1)}.mp4\n` : '[mprr] run\n';
    const piped = Array.isArray(_args) && _args.includes('image2pipe');
    if (piped && spawnMode.throwPiped) throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
    // With `throwSampler`, the resource sampler (bash or powershell) throws as spawn can (EMFILE), after the recorder started.
    if ((_file === 'bash' || _file === 'powershell') && spawnMode.throwSampler) throw Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' });
    const mkStream = (chunks) => ({ on(event, cb) { if (event === 'data') { for (const chunk of chunks) cb(chunk); } return this; } });
    const handlers = {};
    const emitClose = (signal = null) => { if (handlers.close) handlers.close(signal ? null : piped ? pipeExit.code : spawnMode.code, signal); };
    // LBA-REQ-109: a piped recorder writes its frames only when asked to quit, just before it closes, so a Stop
    // that finished the ring without waiting for the close would lose them.
    let flushPiped = () => {};
    const pipedStream = (chunks) => ({ on(event, cb) { if (event === 'data') flushPiped = () => { for (const chunk of chunks) cb(chunk); }; return this; } });
    const ignoresQuit = piped && pipeExit.ignoresQuit === true;
    const emitError = (on, error) => { if (on.error) on.error(error); else unhandledErrors.push(error); };
    // With `epipeStdin`, the quit request fails the way a write to an ffmpeg that stopped reading does: an 'error' on stdin.
    const stdinHandlers = {};
    const proc = {
      stdout: piped ? pipedStream(pipeChunks) : mkStream([Buffer.from(streamOutput)]), stderr: mkStream(piped ? pipeExit.stderr : [Buffer.from(streamOutput)]),
      stdin: {
        on(event, cb) { stdinHandlers[event] = cb; return this; },
        write() {
          if (spawnMode.epipeStdin) setImmediate(() => emitError(stdinHandlers, Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
          if (!ignoresQuit) setImmediate(() => { flushPiped(); emitClose(); });
        },
      },
      killed: false,
      // Sends the frames at once, as a recorder that keeps grabbing does; it then has none left to send when it quits.
      sendFrames() {
        const send = flushPiped;
        flushPiped = () => {};
        send();
      },
      on(event, cb) { handlers[event] = cb; return this; },
      once(event, cb) { handlers[event] = cb; return this; },
      off(event, cb) { if (handlers[event] === cb) delete handlers[event]; return this; },
      kill(signal) {
        this.killed = true; this.signal = signal;
        setImmediate(() => { if (ignoresQuit) { flushPiped(); emitClose(signal ?? 'SIGTERM'); } else emitClose(); });
        return true;
      },
      unref() { return this; },
    };
    spawnCalls.push({ file: _file, args: _args, opts, proc });
    // A piped recorder announces that it started; with `errorPiped` it fails the way Node reports a binary that cannot
    // start: an 'error' event, then a close, never a throw. With `holdPiped` (a function) it announces only when the
    // test calls the function it is given.
    const announce = () => {
      if (spawnMode.errorPiped) {
        handlers.error?.(Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }));
        handlers.close?.(-4058, null);
      } else handlers.spawn?.();
    };
    if (piped) {
      if (typeof spawnMode.holdPiped === 'function') spawnMode.holdPiped(announce);
      else setImmediate(announce);
    }
    // The resource sampler announces that it started too; with `errorSampler` it fails as a missing shell does.
    if (_file === 'bash' || _file === 'powershell') setImmediate(() => {
      if (spawnMode.errorSampler) {
        emitError(handlers, Object.assign(new Error(`spawn ${_file} ENOENT`), { code: 'ENOENT' }));
        handlers.close?.(-4058, null);
      } else handlers.spawn?.();
    });
    // With `errorLabview`, the detached LabVIEW fails as a file that cannot be run does: an 'error' after spawn returns.
    if (opts?.detached && spawnMode.errorLabview) setImmediate(() => emitError(handlers, Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
    if (_file === 'node') setImmediate(() => {
      if (spawnMode.error) { if (handlers.error) { handlers.error(new Error('spawn node ENOENT')); } return; }
      const outTrend = opts && opts.env && opts.env.LBA_OUT;
      if (spawnMode.code === 0 && outTrend) {
        writeFileSync(outTrend, spawnMode.invalidTrend
          ? '{bad'
          : JSON.stringify({ schema: 'labview-benchmark-actor/workload-trend@1', plane: 'LINUX', n: 3, verdict: 'PASS', latest: 1919, stats: { mean: 1866.3 } }));
      }
      emitClose();
    });
    return proc;
  },
};

// LBA-REQ-110: with `workerThrows`, starting the TDMS worker throws, as `new Worker()` can (ERR_WORKER_INIT_FAILED).
let workerThrows = false;
const realWorkerThreads = require('node:worker_threads');
const workerThreadsMock = new Proxy(realWorkerThreads, {
  get(target, key) {
    if (key === 'Worker' && workerThrows) {
      return class { constructor() { throw Object.assign(new Error('Worker initialization failure'), { code: 'ERR_WORKER_INIT_FAILED' }); } };
    }
    return Reflect.get(target, key);
  },
});

let drsDetection = async () => false;
let drsLaunchError;
const drsLaunches = [];
// The station's preparation (root validation, package verification) before runDrs calls its beforeLaunch hook.
let drsPrepare;
// LBA-REQ-129: the fake station trace check. By default the fake station cannot check traces, as DRS v0.1.0 could not.
let drsTraceCheck = async () => ({ status: 'unsupported' });
const drsTraceChecks = [];
// LBA-REQ-134: the fake station findings draft.
let drsFindingsDraft = async () => ({ status: 'unsupported' });
const drsFindingsDrafts = [];
// LBA-REQ-141: the fake trace collector (the real one runs a Windows PowerShell helper on the trace inbox).
let traceCollector = async () => ({ status: 'io-error', message: 'no trace collection expected' });
const traceCollections = [];
// LBA-REQ-141 (round 15): Start's helper check of the capture folder and the inbox. No trace-enabled Start runs before
// the T-141 block, which runs the real protocol client against a scripted helper.
let tracePathCheck = async () => { throw new Error('no trace path check expected'); };
const tracePathChecks = [];
let realTraceCollect;
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') {
    return mockVscode;
  }
  if (request === 'node:child_process' || request === 'child_process') {
    return childProcessMock;
  }
  if (request === 'node:worker_threads') {
    return workerThreadsMock;
  }
  if (request === './traceCollect' && parent?.filename === compiled) {
    realTraceCollect = originalLoad.call(this, request, parent, isMain);
    return {
      ...realTraceCollect,
      collectTraces: async (collection) => {
        traceCollections.push(collection);
        return traceCollector(collection);
      },
      checkTracePaths: async (request) => {
        tracePathChecks.push(request);
        return tracePathCheck(request);
      },
    };
  }
  if (request === './drsRuntime' && parent?.filename === compiled) {
    return {
      ...originalLoad.call(this, request, parent, isMain),
      detectDrs: (...args) => drsDetection(...args),
      runDrs: async (paths, request) => {
        await drsPrepare?.(request);
        if (request.beforeLaunch && !await request.beforeLaunch()) return undefined;
        drsLaunches.push({ paths, request });
        if (drsLaunchError) throw drsLaunchError;
        return request.kind === 'capture' ? 'DRS Review opened' : 'DRS Requirements opened';
      },
      checkDrsTraces: async (paths, request) => {
        drsTraceChecks.push({ paths, request });
        return drsTraceCheck(paths, request);
      },
      draftDrsFindings: async (paths, request) => {
        drsFindingsDrafts.push({ paths, request });
        return drsFindingsDraft(paths, request);
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
}

try {
  const ext = require(compiled);
  assert(typeof ext.activate === 'function', 'the extension exports activate()');
  assert(typeof ext.deactivate === 'function', 'the extension exports deactivate()');
  // LBA-REQ-129: the fake station's trace check result, written as drs-trace-check@1 and read by LBA's own parser.
  const { parseTraceCheck, TRACE_CHECK_UNSUPPORTED, TRACE_GUIDE_MESSAGE, TRACE_GUIDE_STEPS, NI_TRACE_SAVE_URL } = require(join(dirname(compiled), 'traceCheck.js'));
  const { TRACE_INBOX_ARMED_MESSAGE, TRACE_INBOX_ARMED_DETAIL, TRACE_COLLECTION_GUIDE } = require(join(dirname(compiled), 'traceLifecycle.js'));
  const allTraces = { dettDet: true, dettTxt: true, ioTraceCapture: true, ioTraceExport: true };
  const stationCheck = (verdict, findings, inputs = allTraces) => ({
    status: 'checked',
    check: parseTraceCheck(`${JSON.stringify({ code: 0, check: {
      schema: 'drs-trace-check@1', verdict, inputs, utcOffset: { minutes: 60, source: 'dett-pair' }, capture: { spanS: 12.5 },
      dett: { events: 40, firstS: 0.5, lastS: 11 }, ioTrace: { calls: 1000, firstS: 3, lastS: 12 }, findings,
    } })}\n`),
  });
  const traceFinding = (id, level, message, fix) => ({ id, level, reason: null, message, fix });

  const subscriptions = [];
  ext.activate({ subscriptions, extensionUri: { path: repoRoot, fsPath: repoRoot }, globalStorageUri: { fsPath: gsRoot }, extension: { packageJSON: { version: '0.1.0' } } });

  const expected = [
    'labviewBenchmarkActor.showCapabilities',
    'labviewBenchmarkActor.pollBus',
    'labviewBenchmarkActor.postNote',
    'labviewBenchmarkActor.openViewer',
    'labviewBenchmarkActor.openBenchmarkRun',
    'labviewBenchmarkActor.openBenchmarkTrend',
    'labviewBenchmarkActor.openFrameCorrelator',
    'labviewBenchmarkActor.openCaptureInDIAdem',
    'labviewBenchmarkActor.reviewEcosystemRequirementsInDIAdem',
    'labviewBenchmarkActor.checkTracesForCapture',
    'labviewBenchmarkActor.fileFindingsFromRun',
    'labviewBenchmarkActor.openCrossPlaneTrend',
    'labviewBenchmarkActor.openResourceProfile',
    'labviewBenchmarkActor.openCrossPlaneResource',
    'labviewBenchmarkActor.openMeshCalibration',
    'labviewBenchmarkActor.openMeshBoard',
    'labviewBenchmarkActor.writeAgents',
    'labviewBenchmarkActor.showAgents',
    'labviewBenchmarkActor.checkAgents',
    'labviewBenchmarkActor.exportClip',
    'labviewBenchmarkActor.removeCaptureMarkers',
  ];
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  // Issue #88: VS Code caches the MCP definition per workspace and the agent host launches it without activating
  // the extension, so after an upgrade a stale path is used until the provider re-registers on startup.
  assert(
    Array.isArray(manifest.activationEvents) && manifest.activationEvents.includes('onStartupFinished'),
    'package.json activationEvents must include onStartupFinished so the MCP provider refreshes its cached path after an upgrade (issue #88)',
  );
  const contributedCommands = manifest.contributes.commands;
  const generatedAgents = readFileSync(join(repoRoot, 'media', 'AGENTS.md'), 'utf8');
  for (const contribution of contributedCommands) {
    assert(
      generatedAgents.includes(`| \`${contribution.title}\` |`),
      `generated AGENTS.md documents contributed command: ${contribution.title}`,
    );
  }
  const governedComponents = JSON.parse(readFileSync(join(repoRoot, 'release-components.json'), 'utf8'));
  assert(
    generatedAgents.includes(`exactly \`${governedComponents.lbabus}\` for this extension build`),
    'generated AGENTS.md pins the governed lbabus prerequisite',
  );
  for (const prerequisite of [
    /Node\.js[^]*24\.19\.0/,
    /\.NET runtime[^]*>=8\.0/,
    /Git \/ Git for Windows[^]*>=2\.30/,
    /Vagrant 2\.4\.9/,
    /VirtualBox 7\.2\.8/,
  ]) {
    assert(prerequisite.test(generatedAgents), `generated AGENTS.md pins next-agent prerequisite ${prerequisite}`);
  }
  const ids = registered.map((r) => r.id);
  for (const cmd of expected) {
    assert(ids.includes(cmd), `activate() registers command ${cmd}`);
  }
  assert(taskProviders.length === 1 && taskProviders[0].type === 'labviewBenchmarkActor', 'activate() registers the human task provider');
  const humanTasks = await taskProviders[0].provider.provideTasks();
  assert(
    JSON.stringify(humanTasks.map((task) => task.name)) === JSON.stringify([
      'LBA: Agent Preflight',
      'LBA: Governance Review',
      'LBA: Reviewer Mesh Readiness (compound)',
      'LBA: Release Candidate Check (compound)',
    ]),
    'human task provider exposes the four governed shortcuts',
  );
  assert(humanTasks.every((task) => task.execution.options.env.ELECTRON_RUN_AS_NODE === '1'), 'human tasks use the bundled VS Code Node runtime');
  assert(humanTasks.every((task) => task.detail === 'Governed human task bundle v1.0.7'), 'human tasks expose bundle version 1.0.7');
  assert(humanTasks.every((task) => typeof task.execution.options.env.LBA_LBABUS_PATH === 'string'), 'human tasks pass the resolved lbabus executable');
  assert(humanTasks.every((task) => task.execution.options.env.LBA_TASK_EVIDENCE_ROOT === join(gsRoot, 'task-runs')), 'human tasks retain receipts under extension global storage');
  assert(humanTasks.every((task) => task.presentationOptions.showReuseMessage === false), 'human tasks suppress the terminal reuse prompt');
  assert(humanTasks.every((task) => task.presentationOptions.panel === mockVscode.TaskPanelKind.Dedicated), 'human tasks use dedicated non-confusing terminals');
  const resolvedTask = taskProviders[0].provider.resolveTask({ definition: { task: 'agent-preflight' } });
  assert(resolvedTask && resolvedTask.name === 'LBA: Agent Preflight', 'human task provider resolves a governed task');
  assert(taskProviders[0].provider.resolveTask({ definition: { task: 'unknown' } }) === undefined, 'human task provider rejects unknown task ids');
  assert(
    subscriptions.length >= expected.length,
    'activate() pushes a disposable per command onto context.subscriptions'
  );
  assert(registered.every((r) => typeof r.handler === 'function'), 'each registered command has a handler');

  // T-118/T-119/T-120: extension wiring only; no DIAdem, network, or real capture is opened.
  await registered.find((r) => r.id === 'labviewBenchmarkActor.openCaptureInDIAdem').handler();
  assert(drsLaunches.length === 0 && /not detected/.test(warnMessages.at(-1)), 'an unavailable station cannot be invoked programmatically');
  assert(contextUpdates.at(-1)?.[1] === false, 'an unavailable station stays hidden and disabled');
  const drsTestRoot = realpathSync(mkdtempSync(join(tmpdir(), 'lba-drs-command-')));
  const drsContext = {
    subscriptions: [], extensionUri: { path: repoRoot, fsPath: repoRoot },
    globalStorageUri: { fsPath: drsTestRoot }, extension: { packageJSON: { version: '0.1.0' } },
  };
  try {
    configStore.drsStationRoot = join(drsTestRoot, 'station');
    configStore.requirementsSnapshot = join(drsTestRoot, 'local-snapshot.json');
    drsDetection = async () => true;
    const firstCommand = registered.length;
    ext.activate(drsContext);
    const commands = registered.slice(firstCommand);
    const capture = commands.find((r) => r.id === 'labviewBenchmarkActor.openCaptureInDIAdem').handler;
    const requirements = commands.find((r) => r.id === 'labviewBenchmarkActor.reviewEcosystemRequirementsInDIAdem').handler;
    await requirements();
    assert(drsLaunches.at(-1).request.captureRoots?.includes(join(drsTestRoot, 'captures')),
      'the captures root is protected before any completed capture exists');
    const runIds = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const runDirs = runIds.map((id) => join(drsTestRoot, 'captures', `run-${id}`));
    const checkTraces = commands.find((r) => r.id === 'labviewBenchmarkActor.checkTracesForCapture').handler;
    const restoreNoCapture = setPlatform('win32');
    try {
      const checksBefore = drsTraceChecks.length;
      await checkTraces();
      assert(drsTraceChecks.length === checksBefore && /No completed capture is available/.test(warnMessages.at(-1)),
        'Check Traces for Capture needs a completed capture');
    } finally {
      restoreNoCapture();
    }
    for (const [i, dir] of runDirs.entries()) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'capture.json');
      writeFileSync(file, '{}');
      utimesSync(file, i + 1, i + 1);
      if (i === 0) {
        const restoreOneCapture = setPlatform('win32');
        try {
          const picksBefore = quickPickCalls.length;
          await checkTraces();
          assert(quickPickCalls.length === picksBefore && drsTraceChecks.at(-1).request.runFolder === dir
            && drsTraceChecks.at(-1).request.expectUtcOffset === undefined && infoMessages.at(-1) === TRACE_CHECK_UNSUPPORTED,
          'the only capture is checked without a picker, and a pinned station without the check says so');
        } finally {
          restoreOneCapture();
        }
      }
    }
    quickPickQueue.push((items) => items.find((item) => item.runId === runIds[0]));
    await capture();
    assert(contextUpdates.at(-1)?.[1] === true, 'successful metadata detection enables the station');
    assert(drsLaunches.at(-1).request.runFolder === runDirs[0], 'the picker opens the selected capture, not the newest');
    assert(drsLaunches.at(-1).request.captureRoots.includes(join(drsTestRoot, 'captures')),
      'capture protection covers the whole storage root, not only completed picker entries');
    assert(drsLaunches.at(-1).request.stationRoot === configStore.drsStationRoot, 'the configured station root reaches the launcher');
    const picks = quickPickCalls.length;
    await capture('latest');
    assert(quickPickCalls.length === picks && drsLaunches.at(-1).request.runFolder === runDirs[1], 'latest bypasses the picker and selects the newest capture');
    const launched = drsLaunches.length;
    quickPickQueue.push(undefined);
    await capture();
    await capture('missing-capture');
    assert(drsLaunches.length === launched && /not found/.test(warnMessages.at(-1)), 'cancellation and an unknown run never launch a different capture');
    await requirements();
    assert(drsLaunches.at(-1).request.snapshot === configStore.requirementsSnapshot, 'requirements entry preserves the local snapshot setting');
    // T-134 (LBA-REQ-134): File Findings from Run checks the recorded classification before the station drafts,
    // offers the drafts with DRS's preselection and the run's plugin repository first, and files through the pipeline.
    {
      const fileFindings = commands.find((r) => r.id === 'labviewBenchmarkActor.fileFindingsFromRun').handler;
      const restoreFindings = setPlatform('win32');
      try {
        const draftsBefore = drsFindingsDrafts.length;
        await fileFindings('latest');
        assert(drsFindingsDrafts.length === draftsBefore && /runClassification/.test(warnMessages.at(-1)),
          'an unclassified run is refused before the station drafts anything');
        const latestFile = join(runDirs[1], 'capture.json');
        writeFileSync(latestFile, JSON.stringify({ meta: { runClassification: 'labview-icon-editor-test' } }));
        utimesSync(latestFile, 2, 2);
        const draftsBeforeReview = drsFindingsDrafts.length;
        await fileFindings('latest');
        assert(drsFindingsDrafts.length === draftsBeforeReview && /has not been reviewed/.test(warnMessages.at(-1)),
          'a run never reviewed in the station is refused before drafting');
        // #205: the root the station confirmed for this run's review is the one the draft uses, not today's setting.
        // Opened, recorded and read under the same platform, as in a real host (the record key folds case on Windows).
        await capture('latest');
        const review = drsLaunches.at(-1);
        assert(review.request.runFolder === runDirs[1], 'the run is opened for review');
        const reviewRoot = join(drsTestRoot, 'reviewed-station');
        mkdirSync(reviewRoot, { recursive: true });
        await review.request.reviewed(reviewRoot);
        await fileFindings('latest');
        const asked = drsFindingsDrafts.at(-1)?.request;
        assert(asked?.runFolder === runDirs[1] && asked.stationRoot === reviewRoot && asked.stationRoot !== configStore.drsStationRoot
          && /cannot draft findings/.test(warnMessages.at(-1)), 'a station without the draft entry says so and files nothing');
        const runId = `run-${runIds[1]}`;
        const locator = 'group:0|channel:1|sample:4';
        const fingerprint = createHash('sha256').update(`drs-finding/v1|${runId}|timing-gap|${locator}`).digest('hex').slice(0, 16);
        const draft = {
          schema: 'drs-findings-draft@1', run_id: runId, kind: 'timing-gap', title: 'Timing gap in group 0, channel 1',
          body_markdown: 'A sampled interval exceeded twice the median interval for this channel.',
          proposed_target: 'svelderrainruiz/labview-benchmark-actor', preselected: true, locator, fingerprint,
          evidence: [{ kind: 'timing-gap', relative_time_s: 1.5, absolute_time: '2026-12-10T12:00:01.500000000Z', duration_s: 0.2 }],
          environment: { labview: '2025 Q3 64-bit', os: 'Windows', commit: '' },
        };
        drsFindingsDraft = async () => ({ status: 'drafted', drafts: [draft], drsVersion: 'v0.3.0' });
        quickPickQueue.push(() => []);
        await fileFindings('latest');
        assert(/no finding was selected/.test(infoMessages.at(-1)), 'deselecting every draft files nothing');
        let offered;
        let targets;
        quickPickQueue.push((items) => { offered = items; return items.filter((item) => item.picked); }, (items) => { targets = items; return items[0]; });
        await fileFindings('latest');
        assert(offered?.length === 1 && offered[0].picked === true && targets?.[0].label === 'labview-benchmark-actor-plugins/labview-icon-editor'
          && targets[0].description === 'proposed' && targets.length === 4,
        'the preselected draft is checked and the run\'s plugin repository is proposed first among the allowed targets');
        assert(/1 refused/.test(warnMessages.at(-1)) && outputLines.some((line) => line.includes(fingerprint) && /refused: Issue filing refused: sign in to GitHub/.test(line)),
          'without a VS Code GitHub session the finding is refused, with its fingerprint in Output');
        // #242: signed in, the SBOM record of this run's capture Start decides whether anything reaches GitHub.
        {
          const savedLad = process.env.LOCALAPPDATA;
          const savedFetch = globalThis.fetch;
          const { showInformationMessage, showWarningMessage } = mockVscode.window;
          process.env.LOCALAPPDATA = mkdtempSync(join(tmpdir(), 'lba-test-filing-lad-'));
          const sbomDir = join(process.env.LOCALAPPDATA, 'VITechnologies', 'ecosystem', 'sbom');
          mkdirSync(sbomDir, { recursive: true });
          const sbomBytes = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', metadata: {}, components: [{ type: 'library', name: 'oglib' }] });
          writeFileSync(join(sbomDir, 'machine.cdx.json'), sbomBytes);
          const digest = createHash('sha256').update(sbomBytes).digest('hex');
          const ie = 'labview-benchmark-actor-plugins/labview-icon-editor';
          const requests = [];
          globalThis.fetch = async (url, init) => {
            requests.push({ url, method: init.method, body: init.body, auth: init.headers.Authorization });
            const { pathname } = new URL(url);
            const body = init.method === 'GET'
              ? (pathname.endsWith('/issues') ? [] : { full_name: pathname.replace('/repos/', ''), permissions: { push: true } })
              : { number: 77, html_url: `https://github.com/${ie}/issues/77`, labels: (JSON.parse(init.body).labels ?? []).map((name) => ({ name })) };
            return { status: init.method === 'GET' ? 200 : 201, json: async () => body };
          };
          githubSession = async () => ({ accessToken: 'test-token', account: { id: '7', label: 'octo-dev' } });
          mockVscode.window.showInformationMessage = (message, ...rest) => (/^Read the whole preview/.test(message)
            ? Promise.resolve('Review complete') : showInformationMessage(message, ...rest));
          mockVscode.window.showWarningMessage = (message, ...rest) => (rest[0]?.modal && /^File this issue on /.test(message)
            ? Promise.resolve(`File issue on ${ie}`) : showWarningMessage(message, ...rest));
          const fileWithRecord = async (machineSbom) => {
            const meta = { runClassification: 'labview-icon-editor-test', ...(machineSbom ? { machineSbom } : {}) };
            writeFileSync(join(runDirs[1], 'capture.json'), JSON.stringify({ meta }));
            utimesSync(join(runDirs[1], 'capture.json'), 2, 2);
            requests.length = 0;
            quickPickQueue.push((items) => items.filter((item) => item.picked), (items) => items[0]);
            await fileFindings('latest');
          };
          try {
            for (const [record, why] of [[undefined, 'no record'], [{ status: 'absent', reason: 'VIPM Pro not found' }, 'an absent record'],
              [{ status: 'present', sha256: 'b'.repeat(64) }, 'a stale record']]) {
              const lines = outputLines.length;
              await fileWithRecord(record);
              assert(requests.length === 0 && /1 refused/.test(warnMessages.at(-1))
                && outputLines.slice(lines).some((line) => line.includes(fingerprint) && /no valid SBOM exists for this machine/.test(line)),
              `${why} refuses with zero GitHub requests`);
            }
            await fileWithRecord({ status: 'present', sha256: digest });
            const posts = requests.filter((r) => r.method === 'POST');
            assert(posts.length === 1 && posts[0].url === `https://api.github.com/repos/${ie}/issues`
              && JSON.parse(posts[0].body).body.includes(`LBA machine SBOM: sha256:${digest}`)
              && requests.every((r) => r.auth === 'Bearer test-token') && /1 filed/.test(infoMessages.at(-1)),
            'the matching record files one issue as the signed-in account, carrying the recorded SBOM digest');
          } finally {
            githubSession = undefined;
            globalThis.fetch = savedFetch;
            Object.assign(mockVscode.window, { showInformationMessage, showWarningMessage });
            if (savedLad === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLad;
          }
        }
        // #205: reopening the run clears the earlier review's root before the station starts; this fake station records
        // no new root, so the earlier one can no longer be used.
        await capture('latest');
        assert(drsLaunches.at(-1).request.runFolder === runDirs[1], 'the run is reviewed again');
        const draftsBeforeReopen = drsFindingsDrafts.length;
        await fileFindings('latest');
        assert(drsFindingsDrafts.length === draftsBeforeReopen && /has not been reviewed/.test(warnMessages.at(-1)),
          'a new review without a recorded root leaves no earlier root usable');
      } finally {
        drsFindingsDraft = async () => ({ status: 'unsupported' });
        writeFileSync(join(runDirs[1], 'capture.json'), '{}');
        utimesSync(join(runDirs[1], 'capture.json'), 2, 2);
        restoreFindings();
      }
    }
    drsLaunchError = new Error('Station refused the request');
    await capture(runIds[0]);
    assert(/Station refused the request/.test(warnMessages.at(-1)), 'station refusal is surfaced to the user');
    // #194: a run refused for its missing DETT pair gets the DETT export step, not the --utc-offset the entry cannot pass.
    drsLaunchError = Object.assign(new Error('Command failed'), {
      stderr: 'The run was not converted: Capture.xml holds local times of day and the run has no UTC offset: add the DETT .det '
        + 'and .txt pair to <NITraces>, or pass --utc-offset <+hh:mm> (ADR-0005). Select a finished LBA run folder and check '
        + 'the station root; DIAdem was not contacted.\r\n',
    });
    await capture(runIds[0]);
    for (const shown of [warnMessages.at(-1), outputLines.at(-1)]) {
      assert(/File > Export \(Ctrl\+E\)/.test(shown) && /NITraces/.test(shown) && !/utc-offset|station settings/i.test(shown),
        `a missing DETT pair gives the DETT export step and no --utc-offset (got ${JSON.stringify(shown)})`);
    }
    // T-129 (LBA-REQ-129): Open Capture in DIAdem checks the traces first. DIAdem stays closed on fail, a warn asks,
    // and a pass or a run without traces opens. The fake station check follows drs-trace-check@1.
    drsLaunchError = undefined;
    const traceLines = () => outputLines.filter((line) => line.startsWith('[Traces]'));
    const startMs = Date.UTC(2025, 11, 7, 8, 0, 0);
    writeFileSync(join(runDirs[0], 'capture.json'), JSON.stringify({ startMs, meta: { utcOffsetMinutes: 345, stopUtcOffsetMinutes: 345 } }));
    utimesSync(join(runDirs[0], 'capture.json'), 1, 1);
    const offsetMinutes = 345;
    const expectedOffset = `${offsetMinutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')}:${String(Math.abs(offsetMinutes) % 60).padStart(2, '0')}`;
    drsTraceCheck = async () => stationCheck('fail', [
      traceFinding('dett-txt', 'fail', 'The DETT .txt export has relative times, not absolute times of day.', 'Export the .txt again with an absolute time of day.'),
      traceFinding('dett-before-start', 'warn', 'DETT starts 4 s before the capture.', 'Start DETT closer to the capture.'),
    ]);
    const beforeGate = drsLaunches.length;
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate, 'a fail verdict never starts DIAdem');
    assert(/DIAdem was not started/.test(warnMessages.at(-1)) && /relative times/.test(warnMessages.at(-1))
      && /absolute time of day/.test(warnMessages.at(-1)) && !/4 s before/.test(warnMessages.at(-1)),
    `a fail shows its fail findings with their fixes (got ${JSON.stringify(warnMessages.at(-1))})`);
    assert(drsTraceChecks.at(-1).request.runFolder === runDirs[0] && drsTraceChecks.at(-1).request.expectUtcOffset === expectedOffset,
      'the check reads the chosen run and expects its capture-recorded UTC offset, not the review host timezone');
    assert(traceLines().some((line) => line.includes('fail dett-txt: The DETT .txt export has relative times') && line.includes('Fix: Export the .txt again'))
      && traceLines().some((line) => /verdict fail: DETT \.det and \.txt, NI I\/O Trace \.nitrace and export; DETT 40 event\(s\) from 0\.5 s to 11 s/.test(line)),
    'Output gives the verdict, the aggregates and each finding with its fix');
    assert(statusBarItems.at(-1).visible && statusBarItems.at(-1).text === '$(error) Traces: fail (2)'
      && statusBarItems.at(-1).command.command === 'labviewBenchmarkActor.checkTracesForCapture', 'the status bar shows the verdict and re-checks on click');
    drsTraceCheck = async () => stationCheck('warn', [traceFinding('iotrace-history-depth', 'warn',
      'The I/O Trace export holds exactly 1000 calls and starts late.', 'Raise Call history depth before the next capture.')]);
    await capture(runIds[0]);
    const warnModal = warnCalls.at(-1);
    assert(drsLaunches.length === beforeGate && warnModal.rest[0]?.modal === true && warnModal.rest.includes('Open anyway')
      && /1000 calls/.test(warnModal.rest[0].detail) && /Call history depth/.test(warnModal.rest[0].detail),
    'a warn asks with its findings and fixes, and declining keeps DIAdem closed');
    warnResponseQueue.push('Open anyway');
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 1 && drsLaunches.at(-1).request.runFolder === runDirs[0], 'Open anyway opens the capture after a warn');
    let asked = warnCalls.length;
    drsTraceCheck = async () => stationCheck('pass', []);
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 2 && warnCalls.length === asked, 'a pass opens without asking');
    drsTraceCheck = async () => stationCheck('warn', [traceFinding('no-traces', 'warn',
      'The run has no DETT or NI I/O Trace files, so the review has no trace channels.', 'Continue without traces.')],
    { dettDet: false, dettTxt: false, ioTraceCapture: false, ioTraceExport: false });
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 3 && warnCalls.length === asked && /traces are optional/.test(traceLines().at(-1)),
      'a run without traces opens without asking and says that traces are optional');
    drsTraceCheck = async () => ({ status: 'unsupported' });
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 4 && warnCalls.length === asked && traceLines().at(-1).includes('The pinned station cannot check traces'),
      'a pinned station without the trace check says so and opens the capture as before');
    drsTraceCheck = async () => {
      throw Object.assign(new Error('Command failed'), { code: 4, stderr: `The folder ${runDirs[0]} is not a finished LBA run. Select a finished run.\r\n` });
    };
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 4 && warnCalls.at(-1).rest.includes('Open anyway') && warnCalls.length === asked + 1,
      'a check that cannot run asks before opening, and declining keeps DIAdem closed');
    warnResponseQueue.push('Open anyway');
    await capture(runIds[0]);
    assert(drsLaunches.length === beforeGate + 5, 'Open anyway opens the capture when the check could not run');
    assert(traceLines().some((line) => line.includes('The folder <run folder> is not a finished LBA run')) && statusBarItems.at(-1).text === '$(warning) Traces: check failed',
      'a check that cannot run is reported without the run folder');
    // The verdict that opens DIAdem belongs to the files present at launch: a warning accepted for traces that changed
    // or were checked again meanwhile never opens DIAdem on its own; the current verdict decides.
    {
      const traces = join(runDirs[0], 'NITraces');
      mkdirSync(traces, { recursive: true });
      writeFileSync(join(traces, 'trace.det'), 'det');
      const lateExport = async () => stationCheck('warn', [traceFinding('iotrace-history-depth', 'warn', 'The export starts late.', 'Raise Call history depth.')]);
      const nowFails = async () => stationCheck('fail', [traceFinding('dett-txt', 'fail', 'The new .txt is relative.', 'Export the .txt again.')]);
      const savedWarn = mockVscode.window.showWarningMessage;
      let onModal;
      let modals = 0;
      mockVscode.window.showWarningMessage = (message, ...rest) => {
        const answer = savedWarn(message, ...rest);
        if (!rest[0]?.modal) return answer;
        modals += 1;
        return onModal(modals);
      };
      try {
        drsTraceCheck = lateExport;
        onModal = () => {
          writeFileSync(join(traces, 'trace.det'), 'det, saved again');
          drsTraceCheck = nowFails;
          return 'Open anyway';
        };
        const launches = drsLaunches.length;
        await capture(runIds[0]);
        assert(modals === 1 && drsLaunches.length === launches, 'accepting a warning for traces that now fail does not open DIAdem');
        assert(/DIAdem was not started: the traces fail the check/.test(warnMessages.at(-1)) && /The new \.txt is relative/.test(warnMessages.at(-1)),
          `the current fail is shown instead (got ${JSON.stringify(warnMessages.at(-1))})`);
        drsTraceCheck = lateExport;
        modals = 0;
        onModal = (count) => {
          if (count === 1) writeFileSync(join(traces, 'trace.det'), 'det, saved a third time');
          return 'Open anyway';
        };
        await capture(runIds[0]);
        assert(modals === 2 && drsLaunches.length === launches + 1, 'a change that keeps the same warning asks once again, and accepting then opens');
        drsTraceCheck = lateExport;
        modals = 0;
        // The queue key is lower-cased on win32 only, so the gate and the newer check must share the platform.
        onModal = async () => {
          drsTraceCheck = nowFails;
          await checkTraces(runIds[0]);
          return 'Open anyway';
        };
        const restorePlatform = setPlatform('win32');
        try {
          await capture(runIds[0]);
        } finally {
          restorePlatform();
        }
        assert(modals === 1 && drsLaunches.length === launches + 1 && /DIAdem was not started: the traces fail the check/.test(warnMessages.at(-1)),
          'a newer check of the run during the warning decides instead of the accepted warning');
        // The station's preparation awaits work after the gate; traces replaced meanwhile are judged right before launch.
        const pass = async () => stationCheck('pass', []);
        drsTraceCheck = pass;
        modals = 0;
        drsPrepare = () => {
          writeFileSync(join(traces, 'trace.det'), 'det, replaced during preparation');
          drsTraceCheck = nowFails;
        };
        let checks = drsTraceChecks.length;
        await capture(runIds[0]);
        assert(drsTraceChecks.length === checks + 2 && modals === 0 && drsLaunches.length === launches + 1
          && /DIAdem was not started: the traces fail the check/.test(warnMessages.at(-1)) && /The new \.txt is relative/.test(warnMessages.at(-1)),
        'traces replaced during the station\'s preparation that now fail do not open DIAdem');
        assert(/^\[DIAdem\] DIAdem was not started: the traces fail/.test(outputLines.at(-1)), 'a launch declined before the station starts is not reported as opened');
        for (const [answer, opened] of [['Open anyway', 1], [undefined, 0]]) {
          drsTraceCheck = pass;
          modals = 0;
          drsPrepare = () => {
            writeFileSync(join(traces, 'trace.det'), `det, replaced during preparation (${answer})`);
            drsTraceCheck = lateExport;
          };
          onModal = () => answer;
          const before = drsLaunches.length;
          await capture(runIds[0]);
          assert(modals === 1 && drsLaunches.length === before + opened,
            `traces replaced during preparation that now warn ask again; ${answer ? 'accepting opens once' : 'cancelling opens none'}`);
        }
        drsPrepare = undefined;
        drsTraceCheck = pass;
        modals = 0;
        checks = drsTraceChecks.length;
        const before = drsLaunches.length;
        await capture(runIds[0]);
        assert(drsLaunches.length === before + 1 && drsTraceChecks.length === checks + 1 && modals === 0,
          'traces unchanged during preparation open DIAdem once with a single check');
      } finally {
        drsPrepare = undefined;
        mockVscode.window.showWarningMessage = savedWarn;
        rmSync(traces, { recursive: true, force: true });
      }
    }
    const restoreTracePlatform = setPlatform('win32');
    try {
      drsTraceCheck = async () => stationCheck('pass', []);
      await checkTraces('latest');
      assert(drsTraceChecks.at(-1).request.runFolder === runDirs[1] && /pass the check/.test(infoMessages.at(-1)) && statusBarItems.at(-1).text === '$(pass) Traces: pass',
        'Check Traces for Capture checks the chosen run and reports a pass');
      drsTraceCheck = async () => stationCheck('warn', [traceFinding('no-traces', 'warn', 'The run has no traces.', 'Continue without traces.')],
        { dettDet: false, dettTxt: false, ioTraceCapture: false, ioTraceExport: false });
      await checkTraces('latest');
      assert(/has no traces in NITraces yet\. Traces are optional/.test(infoMessages.at(-1)) && statusBarItems.at(-1).text === '$(info) Traces: none',
        'Check Traces for Capture says that a run without traces is fine');
      drsTraceCheck = async () => stationCheck('warn', [traceFinding('iotrace-history-depth', 'warn', 'The export starts late.', 'Raise Call history depth.')]);
      await checkTraces('latest');
      assert(/have warnings in the check\. The export starts late\. Raise Call history depth\./.test(warnMessages.at(-1)),
        'Check Traces for Capture shows each warning with its fix');
      drsTraceCheck = async () => { throw Object.assign(new Error('Command failed'), { code: 2, stderr: `Cannot read ${runDirs[1]}.\r\n` }); };
      await checkTraces('latest');
      assert(/were not checked\. Cannot read <run folder>\./.test(warnMessages.at(-1)) && !warnMessages.at(-1).includes(drsTestRoot),
        'Check Traces for Capture reports a check that cannot run without its path');
      await checkTraces(42);
      assert(/Choose a capture run ID or "latest"/.test(warnMessages.at(-1)), 'Check Traces for Capture refuses a run ID that is not text');
      drsTraceCheck = async () => stationCheck('fail', [traceFinding('iotrace-no-calls', 'fail', 'The I/O Trace export holds no calls.', 'Export the .csv again.')]);
      quickPickQueue.push((items) => items.find((item) => item.runId === runIds[0]));
      await checkTraces();
      assert(drsTraceChecks.at(-1).request.runFolder === runDirs[0] && /fail the check/.test(warnMessages.at(-1)) && /Export the \.csv again/.test(warnMessages.at(-1)),
        'Check Traces for Capture picks a run and shows each fail with its fix');
      asked = drsTraceChecks.length;
      quickPickQueue.push(undefined);
      await checkTraces();
      assert(drsTraceChecks.length === asked, 'cancelling the picker checks nothing');
      // F1: a pre-open check while another check of the run is in flight waits for it, then runs a fresh check, and
      // the older result never replaces the newer status.
      const pauseTick = () => new Promise((resolve) => setImmediate(resolve));
      let releaseOlder;
      drsTraceCheck = () => new Promise((resolve) => {
        releaseOlder = () => resolve(stationCheck('fail', [traceFinding('dett-txt', 'fail', 'The old .txt is relative.', 'Export it again.')]));
      });
      const checksBefore = drsTraceChecks.length;
      const launchesBefore = drsLaunches.length;
      const older = checkTraces(runIds[0]);
      for (let i = 0; i < 50 && drsTraceChecks.length === checksBefore; i += 1) await pauseTick();
      drsTraceCheck = async () => stationCheck('pass', []);
      const gated = capture(runIds[0]);
      for (let i = 0; i < 20; i += 1) await pauseTick();
      assert(drsTraceChecks.length === checksBefore + 1, 'the pre-open check waits for the check in flight');
      releaseOlder();
      await Promise.all([older, gated]);
      assert(drsTraceChecks.length === checksBefore + 2 && drsLaunches.length === launchesBefore + 1,
        'the pre-open check is a fresh check of the current files, and its pass opens DIAdem');
      assert(statusBarItems.at(-1).text === '$(pass) Traces: pass', 'the older result does not replace the newer status');
      asked = drsTraceChecks.length;
      // An invalid captureStorageRoot is reported by the setting's name, never its value, without the command rejecting.
      const savedStorageRoot = configStore.captureStorageRoot;
      try {
        for (const [invalid, secret] of [['\\Private Captures', 'Private Captures'], ['C:relative\\x', 'relative'], ['rel\\dir', 'rel\\dir']]) {
          configStore.captureStorageRoot = invalid;
          const warnsBefore = warnMessages.length;
          const linesBefore = outputLines.length;
          const rejected = await checkTraces('latest').then(() => false, () => true);
          assert(!rejected, `Check Traces for Capture does not reject on the invalid captureStorageRoot ${JSON.stringify(invalid)}`);
          const diagnostic = outputLines.slice(linesBefore).find((line) => line.startsWith('[Traces] '));
          assert(diagnostic && diagnostic.includes('labviewBenchmarkActor.captureStorageRoot is not an absolute folder path')
            && !outputLines.slice(linesBefore).some((line) => line.includes(secret)),
          `the invalid captureStorageRoot ${JSON.stringify(invalid)} is named by its setting, not its value (got ${JSON.stringify(diagnostic)})`);
          assert(warnMessages.length === warnsBefore + 1 && warnMessages.at(-1) === diagnostic.slice('[Traces] '.length)
            && !warnMessages.at(-1).includes(secret), `the invalid captureStorageRoot ${JSON.stringify(invalid)} shows its warning without its value`);
          assert(drsTraceChecks.length === asked, 'an invalid captureStorageRoot checks nothing');
        }
      } finally {
        if (savedStorageRoot === undefined) delete configStore.captureStorageRoot;
        else configStore.captureStorageRoot = savedStorageRoot;
      }
    } finally {
      restoreTracePlatform();
    }
    const restoreLinux = setPlatform('linux');
    try {
      await checkTraces('latest');
      assert(drsTraceChecks.length === asked && /needs Windows/.test(warnMessages.at(-1)), 'Check Traces for Capture explains that it needs Windows');
    } finally {
      restoreLinux();
    }
    assert(!traceLines().some((line) => line.includes(drsTestRoot)), 'no [Traces] Output line holds a path');
    drsTraceCheck = async () => ({ status: 'unsupported' });
    drsDetection = async () => { throw new Error('Metadata probe refused'); };
    ext.activate(drsContext);
    await registered.findLast((r) => r.id === 'labviewBenchmarkActor.openCaptureInDIAdem').handler();
    assert(contextUpdates.at(-1)?.[1] === false && outputLines.some((line) => line.includes('Metadata probe refused')),
      'a failed reprobe clears availability and records its cause');
  } finally {
    for (const subscription of drsContext.subscriptions) subscription?.dispose?.();
    drsDetection = async () => false;
    drsLaunchError = undefined;
    drsTraceCheck = async () => ({ status: 'unsupported' });
    delete configStore.drsStationRoot;
    delete configStore.requirementsSnapshot;
    rmSync(drsTestRoot, { recursive: true, force: true });
  }

  // Invoke openViewer -> it must build a CSP-safe webview that loads media/viewer.js + seeds the series data
  // (LBA-REQ-004). The cursor math itself is the shipped viewerCursor.mjs, proven separately by
  // verify-viewer-cursor.mjs; here we prove the extension wires a strict, nonce-scoped viewer surface.
  const openViewer = registered.find((r) => r.id === 'labviewBenchmarkActor.openViewer');
  assert(openViewer, 'openViewer command is registered');
  openViewer.handler();
  assert(panels.length === 1, 'openViewer creates exactly one webview panel');
  const html = panels[0].webview.html;
  assert(/Content-Security-Policy/.test(html), 'viewer HTML sets a Content-Security-Policy');
  assert(/default-src 'none'/.test(html), "viewer CSP is default-src 'none' (no ambient sources)");
  const nonceMatch = /script-src 'nonce-([A-Za-z0-9]{32})'/.exec(html);
  assert(nonceMatch, 'viewer CSP allows scripts only via a 32-char nonce');
  const nonce = nonceMatch[1];
  assert(
    new RegExp(`<script type="module" nonce="${nonce}" src="[^"]*viewer\\.js"`).test(html),
    'viewer HTML loads media/viewer.js as a nonce-scoped module'
  );
  assert(/id="lba-series"/.test(html) && /"t":0/.test(html), 'viewer HTML seeds the benchmark series data block');
  assert(/<svg id="chart"/.test(html), 'viewer HTML renders the chart svg surface');

  // Capabilities remain useful when lbabus is absent: the extension falls back to a read-only native probe.
  const showCapabilities = registered.find((r) => r.id === 'labviewBenchmarkActor.showCapabilities');
  assert(showCapabilities, 'showCapabilities command is registered');
  const warningsBeforeCapabilities = warnMessages.length;
  await showCapabilities.handler();
  assert(errorMessages.length === 0, 'missing lbabus does not turn the read-only capabilities command into an error');
  assert(warnMessages.length === warningsBeforeCapabilities + 1, 'the capabilities fallback surfaces one actionable warning');
  assert(
    /built-in fallback/.test(warnMessages.at(-1)) && /install lbabus/i.test(warnMessages.at(-1)),
    'the warning explains the fallback and how to enable coordination commands'
  );
  // Cover the native fallback's present-tool branches while lbabus itself remains absent.
  execFileHandler = (file) => {
    if (file === 'lbabus') throw Object.assign(new Error('spawn lbabus ENOENT'), { code: 'ENOENT' });
    const outputs = {
      docker: 'windows/amd64 engine 29.4.3',
      vagrant: 'Vagrant 2.4.9',
      VBoxManage: '7.2.8r173730',
      vmrun: 'Total running VMs: 1\nvm.vmx',
      'where.exe': 'C:\\tools\\LabVIEWCLI.exe\n',
    };
    return { stdout: outputs[file] ?? '', stderr: '' };
  };
  const restoreCapabilitiesPlatform = setPlatform('win32');
  try {
    await showCapabilities.handler();
  } finally {
    restoreCapabilitiesPlatform();
  }
  // A healthy lbabus command covers stdout/stderr forwarding; a non-Error rejection covers conservative folding.
  execFileHandler = () => ({ stdout: 'capabilities ok\n', stderr: 'diagnostic\n' });
  await showCapabilities.handler();
  execFileHandler = () => { throw 'bare failure'; };
  await registered.find((r) => r.id === 'labviewBenchmarkActor.pollBus').handler();
  execFileHandler = () => {
    throw Object.assign(new Error('spawn lbabus ENOENT'), { code: 'ENOENT' });
  };

  // Create Cleanroom Worker VM (LBA distributed CI): the cloner drives VBoxManage + ssh via a bash script, so
  // it is a Linux/macOS HOST tool. Prove BOTH host branches independently of the CI OS by faking
  // process.platform: on win32 it must refuse with actionable guidance and send no command; on a POSIX host it
  // resolves the cloner, exercises the input validators + safe shell-quoting, and drives an integrated terminal.
  // (Faking makes this test OS-independent -- asserting the cloner drive unconditionally failed on windows-latest.)
  const createCleanroom = registered.find((r) => r.id === 'labviewBenchmarkActor.createCleanroom');
  assert(createCleanroom, 'createCleanroom command is registered');
  const realPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const errsBefore = errorMessages.length;
    const cmdsBefore = sentCommands.length;
    await createCleanroom.handler();
    assert(
      errorMessages.slice(errsBefore).some((m) => /Linux\/macOS host tool/.test(m)),
      'createCleanroom refuses on a Windows host with Linux/macOS-host-tool guidance'
    );
    assert(sentCommands.length === cmdsBefore, 'createCleanroom sends no cloner command on a Windows host');

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    inputQueue.push('lba-cleanroom-clone-01', '2223', '7441', 'cleanroom-clone');
    await createCleanroom.handler();
    const cloneCmd = sentCommands.find((c) => /clone-cleanroom-worker\.sh/.test(c));
    assert(cloneCmd, 'createCleanroom drives the cloner script in an integrated terminal on a POSIX host');
    assert(
      /'lba-cleanroom-clone-01' '2223' '7441' 'cleanroom-clone'/.test(cloneCmd),
      'createCleanroom passes the validated, shell-quoted args (no injection)'
    );
  } finally {
    Object.defineProperty(process, 'platform', realPlatformDesc);
  }

  // Bootstrap LabVIEW Authoring Lane (Windows/ActiveX): resolves the .ps1, surfaces the Windows-only note,
  // and runs it via pwsh in a terminal.
  const bootstrapLane = registered.find((r) => r.id === 'labviewBenchmarkActor.bootstrapAuthoringLane');
  assert(bootstrapLane, 'bootstrapAuthoringLane command is registered');
  await bootstrapLane.handler();
  assert(
    sentCommands.some((c) => /pwsh -NoProfile -File .*bootstrap-authoring-lane\.ps1/.test(c)),
    'bootstrapAuthoringLane runs the ps1 via pwsh'
  );
  assert(infoMessages.some((m) => /Windows-only/.test(m)), 'bootstrapAuthoringLane surfaces the Windows-only note');

  // Actor Corroboration Grid surface (ADR-0014 / ADR-0022): runCorroborationGrid runs the end-to-end grid proof
  // and verifyReleaseProvenance runs the verify-before-install verifier, each via node in an integrated terminal.
  const runGridCmd = registered.find((r) => r.id === 'labviewBenchmarkActor.runCorroborationGrid');
  assert(runGridCmd, 'runCorroborationGrid command is registered');
  await runGridCmd.handler();
  assert(
    sentCommands.some((c) => /node .*acg-grid[/\\]grid-run-proof\.mjs/.test(c)),
    'runCorroborationGrid runs grid-run-proof.mjs via node in a terminal'
  );
  const verifyProvCmd = registered.find((r) => r.id === 'labviewBenchmarkActor.verifyReleaseProvenance');
  assert(verifyProvCmd, 'verifyReleaseProvenance command is registered');
  await verifyProvCmd.handler();
  assert(
    sentCommands.some((c) => /node .*acg-transparency[/\\]verify-release-inclusion\.mjs/.test(c)),
    'verifyReleaseProvenance runs verify-release-inclusion.mjs via node in a terminal'
  );

  // Throughput-to-Disk Ladder (benchmark-variation witness): a Linux/macOS host tool (the C# tpd + fsync). Fake
  // process.platform to prove BOTH branches -- win32 refuses + sends nothing; a POSIX host resolves run-ladder.mjs,
  // prompts for the plane + rungs, and drives node in a terminal.
  const runLadderCmd = registered.find((r) => r.id === 'labviewBenchmarkActor.runThroughputLadder');
  assert(runLadderCmd, 'runThroughputLadder command is registered');
  const realPlatDescLadder = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const errsBeforeLadder = errorMessages.length;
    const cmdsBeforeLadder = sentCommands.length;
    await runLadderCmd.handler();
    assert(errorMessages.slice(errsBeforeLadder).some((m) => /Linux\/macOS tool/.test(m)), 'runThroughputLadder refuses on a Windows host');
    assert(sentCommands.length === cmdsBeforeLadder, 'runThroughputLadder sends no command on a Windows host');

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    inputQueue.push('bad plane!');
    await runLadderCmd.handler();
    inputQueue.push('TEST-PLANE', 'bad rungs!');
    await runLadderCmd.handler();
    inputQueue.push('TEST-PLANE', '256M,512M');
    await runLadderCmd.handler();
    const ladderCmd = sentCommands.find((c) => /node .*throughput-to-disk[/\\]run-ladder\.mjs/.test(c));
    assert(ladderCmd, 'runThroughputLadder drives run-ladder.mjs via node in a terminal on a POSIX host');
    assert(/--plane "TEST-PLANE"/.test(ladderCmd) && /--rungs "256M,512M"/.test(ladderCmd), 'runThroughputLadder passes the validated plane + rungs');
  } finally {
    Object.defineProperty(process, 'platform', realPlatDescLadder);
  }

  // Agent instructions commands (issue #98): the extension bundles media/AGENTS.md + manifest and
  // materializes/verifies a workspace AGENTS.md. These are pure read/hash/compare/write flows (no cleanroom).
  // Drive them against a REAL temp workspace so the write / exists-overwrite / match / drift branches all run.
  {
    const agentsCmd = (id) => registered.find((r) => r.id === `labviewBenchmarkActor.${id}`).handler;
    const agentsWs = join(tmpdir(), 'lba-test-agents-ws-xyz');
    rmSync(agentsWs, { recursive: true, force: true });
    mkdirSync(agentsWs, { recursive: true });
    const savedFolders = mockVscode.workspace.workspaceFolders;
    mockVscode.workspace.workspaceFolders = [{ uri: { path: agentsWs, fsPath: agentsWs } }];
    const writtenAgents = join(agentsWs, 'AGENTS.md');
    try {
      // showAgents: opens the shipped canonical (stamped) as a markdown preview; also exercise the registered
      // content provider that serves it.
      await agentsCmd('showAgents')();
      assert(agentsContentProvider && typeof agentsContentProvider.provideTextDocumentContent === 'function', 'showAgents registers an AGENTS content provider');
      const served = await agentsContentProvider.provideTextDocumentContent();
      assert(/GENERATED: labview-benchmark-actor extension AGENTS\.md/.test(served), 'the content provider serves the stamped canonical AGENTS.md');

      // checkAgents on an empty workspace (folder present, no AGENTS.md yet) -> warns rather than proceeding.
      const warnBeforeAbsent = warnMessages.length;
      await agentsCmd('checkAgents')();
      assert(warnMessages.slice(warnBeforeAbsent).some((m) => /No AGENTS\.md at the workspace root/.test(m)), 'checkAgents warns when the workspace AGENTS.md is absent');

      // writeAgents on an empty workspace -> materializes AGENTS.md (no overwrite prompt).
      await agentsCmd('writeAgents')();
      assert(existsSync(writtenAgents), 'writeAgents materializes AGENTS.md at the workspace root');

      // checkAgents on the freshly-written file -> matches the shipped canonical (stamp stripped before hashing).
      const infoBeforeMatch = infoMessages.length;
      await agentsCmd('checkAgents')();
      assert(infoMessages.slice(infoBeforeMatch).some((m) => /matches the shipped/i.test(m)), 'checkAgents reports a match for the freshly-written AGENTS.md');

      // Drift: corrupt the workspace copy, then checkAgents detects drift and (Show Diff) opens vscode.diff.
      writeFileSync(writtenAgents, '# drifted agents\n');
      const execBeforeDrift = executedCommands.length;
      warnResponseQueue.push('Show Diff');
      await agentsCmd('checkAgents')();
      assert(warnMessages.some((m) => /DRIFTED/.test(m)), 'checkAgents flags a drifted AGENTS.md');
      assert(executedCommands.slice(execBeforeDrift).includes('vscode.diff'), 'checkAgents (Show Diff) opens the diff view');

      // writeAgents when the file EXISTS: overwrite prompt -> Show Diff opens the diff and returns.
      warnResponseQueue.push('Show Diff');
      await agentsCmd('writeAgents')();
      assert(executedCommands.filter((c) => c === 'vscode.diff').length >= 2, 'writeAgents (Show Diff) opens the diff view');
      await agentsCmd('writeAgents')(); // dismissed overwrite prompt leaves the existing file unchanged

      // writeAgents exists -> Overwrite rewrites the canonical.
      warnResponseQueue.push('Overwrite');
      await agentsCmd('writeAgents')();
      const infoBeforeRecheck = infoMessages.length;
      await agentsCmd('checkAgents')();
      assert(infoMessages.slice(infoBeforeRecheck).some((m) => /matches the shipped/i.test(m)), 'the Overwrite-rewritten AGENTS.md matches the canonical again');
      writeFileSync(writtenAgents, '# drifted again\n');
      warnResponseQueue.push('Rewrite');
      await agentsCmd('checkAgents')();
      assert(/GENERATED:/.test(readFileSync(writtenAgents, 'utf8')), 'checkAgents Rewrite restores the canonical');
    } finally {
      mockVscode.workspace.workspaceFolders = savedFolders;
      rmSync(agentsWs, { recursive: true, force: true });
    }

    // No-folder branches: both commands warn (rather than throw) when no workspace folder is open.
    const savedFolders2 = mockVscode.workspace.workspaceFolders;
    mockVscode.workspace.workspaceFolders = undefined;
    const warnBeforeNoFolder = warnMessages.length;
    await agentsCmd('writeAgents')();
    await agentsCmd('checkAgents')();
    assert(warnMessages.length >= warnBeforeNoFolder + 2, 'writeAgents + checkAgents warn when no workspace folder is open');
    mockVscode.workspace.workspaceFolders = savedFolders2;
  }

  // Capture ASSEMBLY + CIM sampler SCRIPT: pure/file logic extracted from the cleanroom-gated ffmpeg CAPTURE, so
  // they are unit-testable directly (the ffmpeg gdigrab + PowerShell spawns that PRODUCE the frames stay live-
  // proven in the cleanroom, never faked). assembleCaptureFromDir gathers the frame PNGs + resource samples into
  // a launch-capture record; samplerScript emits the PowerShell PerformanceCounter sampler.
  {
    const capBuilder = await import(pathToFileURL(join(repoRoot, 'media', 'launch-capture.mjs')).href);
    const capDir = join(tmpdir(), 'lba-test-capture-assemble-xyz');
    rmSync(capDir, { recursive: true, force: true });
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, 'frame-00000.png'), 'x'.repeat(120));
    writeFileSync(join(capDir, 'frame-00001.png'), 'x'.repeat(140));
    utimesSync(join(capDir, 'frame-00000.png'), 1_700_000_000, 1_700_000_000);
    utimesSync(join(capDir, 'frame-00001.png'), 1_700_000_001, 1_700_000_001);
    // resources.jsonl: two valid samples (incl per-physical-disk throughput) + a blank line + a partial
    // (unparseable) line the assembler must skip.
    writeFileSync(
      join(capDir, 'resources.jsonl'),
      '{"ms":1700000000000000000,"cpuPct":10,"ramMb":2000,"diskPct":1,"disks":[{"name":"0 C:","writeMBs":0,"readMBs":0}]}\n\n{bad partial line\n{"ms":1700000001000000000,"cpuPct":12,"ramMb":2010,"diskPct":2,"disks":[{"name":"0 C:","writeMBs":11.4,"readMBs":0.2}]}\n'
    );
    writeFileSync(
      join(capDir, 'capture-meta.json'),
      '{"workload":"labview-launch","plane":"LINUX","source":"gnome-shell-screencast"}\n',
    );
    const rec = ext.assembleCaptureFromDir(capDir, capBuilder);
    assert(Array.isArray(rec.frames) && rec.frames.length === 2, `assembleCaptureFromDir builds a 2-frame record, got ${rec.frames && rec.frames.length}`);
    assert(existsSync(join(capDir, 'capture.json')), 'assembleCaptureFromDir writes capture.json alongside the frames');
    assert(Array.isArray(rec.diskNames) && rec.diskNames.includes('0 C:'), 'assembleCaptureFromDir exposes the per-physical-disk names');
    assert(rec.frames[0].cpuPct === 10 && rec.frames[1].cpuPct === 12, 'assembleCaptureFromDir normalizes legacy Linux nanoseconds and correlates distinct resource samples');
    assert(rec.frames[1].disks && rec.frames[1].disks[0].writeMBs === 11.4, 'assembleCaptureFromDir carries per-disk write throughput onto frames');
    assert(rec.plane === 'LINUX' && rec.source === 'gnome-shell-screencast', 'assembleCaptureFromDir preserves the visible GNOME capture source');
    assert(!('gpu' in rec) && !('markers' in rec) && rec.frames.every((f) => !('gpus' in f)), 'a capture without gpu.json assembles exactly as before (#134 is additive)');

    // #134 slices 2-3: the GPU series rides on capture.json + frames, and its two edges become agent cues.
    const grab = (await import(pathToFileURL(join(repoRoot, 'media', 'markerImageGrab.mjs')).href)).resolveMarkerImageGrab;
    const gpuReading = (util, mem) => [{ index: 0, utilizationPct: util, memoryUsedMb: mem, powerW: 5 }];
    writeFileSync(join(capDir, 'gpu.json'), JSON.stringify({ schema: 'labview-benchmark-actor/gpu-series@v1', source: 'nvidia-smi', available: false, reason: 'nvidia-smi not found on PATH', gpus: [] }));
    const unavailableRec = ext.assembleCaptureFromDir(capDir, capBuilder, { grab });
    assert(unavailableRec.gpu.available === false && /not found/.test(unavailableRec.gpu.reason) && !('markers' in unavailableRec), 'an unavailable GPU series is persisted with its reason and adds no cues');
    writeFileSync(join(capDir, 'gpu.json'), JSON.stringify({ schema: 'labview-benchmark-actor/gpu-series@v1', source: 'nvidia-smi', available: true, gpus: [{ index: 0, name: 'NVIDIA Test GPU' }] }));
    writeFileSync(join(capDir, 'gpu.jsonl'), [
      { ms: 1_700_000_000_000, gpus: gpuReading(0, 45) },
      { ms: 1_700_000_000_400, gpus: gpuReading(0, 2045) },
      { ms: 1_700_000_000_990, gpus: gpuReading(55, 2045) }
    ].map((sample) => JSON.stringify(sample)).join('\n'));
    const noGrabRec = ext.assembleCaptureFromDir(capDir, capBuilder);
    assert(noGrabRec.gpu.available && noGrabRec.gpu.samples.length === 3 && !('markers' in noGrabRec), 'without the shared grab the GPU series is attached but no cue is derived');
    const gpuRec = ext.assembleCaptureFromDir(capDir, capBuilder, { grab, gpuCue: { utilThresholdPct: 10, memoryRiseMb: 100 } });
    assert(gpuRec.frames[0].gpus[0].memoryUsedMb === 45 && gpuRec.frames[1].gpus[0].utilizationPct === 55, 'each frame carries the nearest GPU sample');
    assert(gpuRec.markers.length === 2 && gpuRec.markers.every((m) => m.kind === 'agent-cue' && m.imageGrab && typeof m.imageGrab.admitted === 'boolean'), 'the GPU edges become agent-cue markers with the shared image grab');
    assert(gpuRec.markers[0].label === 'GPU memory rose >100 MiB above start (model load)' && gpuRec.markers[0].instantMs === 400 && gpuRec.markers[0].imageGrab.admitted === false, 'the VRAM rise is the model-load cue at its sample instant');
    assert(gpuRec.markers[1].label === 'GPU rose above 10% (compute, util lags 0.18-0.38 s)' && gpuRec.markers[1].frameIndex === 1 && gpuRec.markers[1].imageGrab.deltaMs === 10 && gpuRec.markers[1].source.utilizationLag.platform === 'linux', 'the utilization rise is the compute cue, labelled with the measured Linux lag');
    assert(JSON.parse(readFileSync(join(capDir, 'capture.json'), 'utf8')).markers.length === 2, 'the automatic cues are persisted in capture.json');
    const quietRec = ext.assembleCaptureFromDir(capDir, capBuilder, { grab, gpuCue: { utilThresholdPct: 90, memoryRiseMb: 5000 } });
    assert(quietRec.gpu.available && !('markers' in quietRec), 'a GPU series with no edge over the thresholds adds no cue');

    // empty dir -> fails closed (no frames were captured).
    const capEmpty = join(tmpdir(), 'lba-test-capture-empty-xyz');
    rmSync(capEmpty, { recursive: true, force: true });
    mkdirSync(capEmpty, { recursive: true });
    let capThrew = false;
    try { ext.assembleCaptureFromDir(capEmpty, capBuilder); } catch { capThrew = true; }
    assert(capThrew, 'assembleCaptureFromDir throws when no frames were captured');
    rmSync(capDir, { recursive: true, force: true });
    rmSync(capEmpty, { recursive: true, force: true });

    // LBA-REQ-107: past frame 99,999 ffmpeg's `frame-%05d.png` writes frame-100000.png, which a text sort puts
    // before frame-99998.png. Frames keep their numeric order, so index and tMs rise together across it.
    assert(
      JSON.stringify(ext.frameFilesInSequence(['frame-100000.png', 'notes.txt', 'frame-10001.png', 'frame-1.png', 'frame-99999.png', 'frame-x.png', 'frame-00001.png', 'frame-10000.png']))
        === JSON.stringify(['frame-00001.png', 'frame-1.png', 'frame-10000.png', 'frame-10001.png', 'frame-99999.png', 'frame-100000.png']),
      'frameFilesInSequence orders frame-<n>.png by n, skips other names and breaks equal numbers by name'
    );
    const capOrder = join(tmpdir(), 'lba-test-capture-order-xyz');
    rmSync(capOrder, { recursive: true, force: true });
    mkdirSync(capOrder, { recursive: true });
    const boundary = ['frame-99998.png', 'frame-99999.png', 'frame-100000.png', 'frame-100001.png'];
    boundary.forEach((name, i) => {
      writeFileSync(join(capOrder, name), 'x'.repeat(100 + i));
      utimesSync(join(capOrder, name), 1_700_000_000 + i, 1_700_000_000 + i);
    });
    const orderRec = ext.assembleCaptureFromDir(capOrder, capBuilder);
    assert(
      orderRec.frames.map((f) => f.image).join(',') === boundary.join(',')
        && orderRec.frames.every((f, i) => f.index === i && f.tMs === i * 1000),
      `frames across 99,999 -> 100,000 assemble in capture order, got ${orderRec.frames.map((f) => `${f.image}@${f.tMs}`).join(',')}`
    );
    rmSync(capOrder, { recursive: true, force: true });

    // PerformanceCounter sampler script: CPU %, used RAM (TotalVisible - Available), disk % busy, AND
    // per-physical-disk write/read throughput; plus a single-quote-escaped out path (no injection).
    const script = ext.samplerScript("C:\\lba\\res'ources.jsonl");
    assert(
      /% Processor Time/.test(script) && /TotalVisibleMemorySize/.test(script) && /Available MBytes/.test(script) && /% Disk Time/.test(script),
      'samplerScript emits the CPU + RAM + disk% counters'
    );
    assert(
      /Disk Write Bytes\/sec/.test(script) && /Disk Read Bytes\/sec/.test(script) && /""disks""/.test(script),
      'samplerScript emits per-physical-disk read/write throughput'
    );
    assert(/res''ources\.jsonl/.test(script), 'samplerScript single-quote-escapes the out path (no injection)');
  }

  // Coverage: the staged Handoff Beacon capture-status builder (media/captureStatus.mjs is under the c8 floor)
  // exercised across every lifecycle state + defensive branch (LBA-REQ-055 / ADR-0035).
  {
    const cs = await import(pathToFileURL(join(repoRoot, 'media', 'captureStatus.mjs')).href);
    const startMs = 1_700_000_000_000;
    const rec = {
      schema: 'labview-benchmark-actor/launch-capture@1', startMs, frameCount: 4, durationMs: 250, diskNames: ['0 C:'],
      frames: [0, 1, 2, 3].map((i) => ({ index: i, tMs: Math.round((i * 1000) / 12), ms: startMs + Math.round((i * 1000) / 12) })),
    };
    const samples = [
      { ms: startMs, disks: [{ name: '0 C:', writeMBs: 0, readMBs: 0 }] },
      { ms: startMs + 100, disks: [{ name: '0 C:', writeMBs: 12, readMBs: 1 }] },
      { ms: startMs + 200, disks: [{ name: '0 C:', writeMBs: 5, readMBs: 0 }] },
      { ms: startMs + 300, disks: [{ name: '0 C:', writeMBs: 8, readMBs: 0 }, { name: '0 C:', writeMBs: null }] },
      { ms: startMs + 400 }, // no disks -> continue branch
      null,                  // null sample -> skip branch
    ];
    const capturing = cs.buildCapturingStatus({ runDir: 'C:\\run', startedAt: 'x' });
    assert(capturing.state === 'capturing' && capturing.runDir === 'C:\\run', 'capturing beacon');
    assert(cs.buildCapturingStatus({}).runDir === null, 'capturing beacon null defaults');
    const stopped = cs.buildCaptureStatus(rec, samples, { runDir: 'C:\\run', startedAt: 'a', stoppedAt: 'b' });
    assert(stopped.state === 'stopped' && stopped.wroteToDisk === true && stopped.peak.writeMBs === 12 && stopped.peak.disk === '0 C:', 'stopped beacon peak');
    assert(stopped.peak.frameIndex === 1 && stopped.perDisk[0].peakReadMBs === 1, 'stopped beacon frame + per-disk read');
    assert(cs.buildCaptureStatus(rec, samples, { writeMinSamples: 10 }).wroteToDisk === false, 'wroteToDisk threshold branch');
    assert(cs.buildCaptureStatus(rec, [{ ms: startMs, disks: [{ name: '0 C:', writeMBs: 0.5, readMBs: 0 }] }]).peak.frameIndex === 0, 'a tiny write maps the peak to the nearest frame');
    const empty = cs.buildCaptureStatus({}, []);
    assert(empty.frameCount === 0 && empty.peak.frameIndex === null && Array.isArray(empty.perDisk) && empty.perDisk.length === 0, 'empty capture defaults + null peak frame');
    const withNullDisk = cs.buildCaptureStatus(rec, [{ ms: startMs + 100, disks: [{ name: '0 C:', writeMBs: 4 }, { name: null, writeMBs: 999 }, { writeMBs: 5 }] }]);
    assert(withNullDisk.peak.writeMBs === 4 && withNullDisk.perDisk.length === 1, 'disks with a null/absent name are skipped');
    const noStartMs = cs.buildCaptureStatus({ frames: [{ index: 0, tMs: 0, ms: 5000 }, { index: 1, tMs: 83, ms: 5083 }] }, [{ ms: 5083, disks: [{ name: '0 C:', writeMBs: 9 }] }]);
    assert(noStartMs.peak.frameIndex === 1, 'startMs falls back to the first frame ms when the record omits it');
    const failed = cs.buildFailedStatus({ runDir: 'C:\\run', error: 'boom' });
    assert(failed.state === 'failed' && /boom/.test(failed.error), 'failed beacon');
    assert(cs.buildFailedStatus({}).error === 'unknown', 'failed beacon default error');
    assert(cs.validateCaptureStatus(stopped).ok && cs.validateCaptureStatus(capturing).ok && cs.validateCaptureStatus(failed).ok, 'validate admits good beacons');
    assert(!cs.validateCaptureStatus({ schema: 'nope', state: 'stopped' }).ok, 'validate rejects bad schema');
    assert(!cs.validateCaptureStatus({ schema: cs.CAPTURE_STATUS_SCHEMA, state: 'bogus' }).ok, 'validate rejects bad state');
    assert(!cs.validateCaptureStatus({ schema: cs.CAPTURE_STATUS_SCHEMA, state: 'stopped' }).ok, 'validate rejects stopped w/o payload');
    assert(!cs.validateCaptureStatus({ schema: cs.CAPTURE_STATUS_SCHEMA, state: 'failed' }).ok, 'validate rejects failed w/o error');
    assert(!cs.validateCaptureStatus(null).ok, 'validate rejects null');
    // LBA-REQ-128: the tdms object each builder carries, and what validate refuses in it.
    const tdms = { state: 'stopped', code: 'TDMS_LOW_SPACE', reason: 'low', framesWritten: 3, lastFrameAt: '2026-01-01T00:00:00.000Z', stallThresholdMs: 20000, updatedAt: '2026-01-01T00:00:01.000Z' };
    assert(cs.validateCaptureStatus(cs.buildCapturingStatus({ tdms })).ok && cs.buildFailedStatus({ error: 'e', tdms }).tdms.code === 'TDMS_LOW_SPACE'
      && cs.buildCaptureStatus(rec, samples, { tdms }).tdms.framesWritten === 3, 'each beacon carries tdms');
    const loose = cs.buildCapturingStatus({ tdms: { state: 'writing' } }).tdms;
    assert(loose.framesWritten === 0 && loose.code === null && loose.lastFrameAt === null && loose.stallThresholdMs === null, 'tdms fields default to 0 or null');
    assert(!('tdms' in cs.buildCapturingStatus({ tdms: 'writing' })), 'a tdms that is not an object is left out');
    const bad = (t) => cs.validateCaptureStatus({ ...capturing, tdms: t }).errors;
    assert(bad(null).some((e) => /tdms\.state/.test(e)) && bad({}).some((e) => /tdms\.code is required/.test(e)), 'validate refuses a tdms with no state or fields');
    const wrong = bad({ ...tdms, code: 1, reason: 2, framesWritten: -1, lastFrameAt: 'later', stallThresholdMs: 'x', updatedAt: 3 });
    assert(['tdms.code must', 'tdms.reason must', 'framesWritten must', 'lastFrameAt must', 'stallThresholdMs must', 'updatedAt must', 'stopped tdms needs'].every((m) => wrong.some((e) => e.includes(m))),
      `validate refuses each tdms field of the wrong type (got ${JSON.stringify(wrong)})`);
    assert(bad({ ...tdms, lastFrameAt: 5 }).some((e) => e.includes('lastFrameAt must')), 'validate refuses a lastFrameAt that is not a string');
    assert(bad({ ...tdms, state: 'stalled' }).some((e) => e.includes('stalled tdms')) && bad({ ...tdms, state: 'stalled', code: null, reason: null }).some((e) => e.includes('stalled tdms'))
      && bad({ ...tdms, state: 'writing' }).some((e) => e.includes('writing tdms')) && bad({ ...tdms, state: 'writing', code: null }).some((e) => e.includes('writing tdms'))
      && bad({ ...tdms, state: 'stalled', code: null }).length === 0 && bad({ ...tdms, state: 'writing', code: null, reason: null, lastFrameAt: null }).length === 0,
    'validate holds each tdms state to its code and reason');
    console.log('capture-status-beacon-coverage: PASS -- media/captureStatus.mjs exercised across all states + branches');
  }

  // Coverage + behavior: the correlator auto-jump helpers (PR2, LBA-REQ-055) -- the correlator opens on the
  // beacon's peak-write frame so the human + agent land on the evidence.
  {
    assert(ext.peakFrameIndexOf({ peak: { frameIndex: 5 } }) === 5, 'peakFrameIndexOf reads a valid frame');
    assert(ext.peakFrameIndexOf({ peak: { frameIndex: -1 } }) === 0, 'peakFrameIndexOf clamps a negative to 0');
    assert(ext.peakFrameIndexOf({ peak: { frameIndex: 'x' } }) === 0, 'peakFrameIndexOf rejects a non-number');
    assert(ext.peakFrameIndexOf({ peak: {} }) === 0, 'peakFrameIndexOf handles a missing frameIndex');
    assert(ext.peakFrameIndexOf(undefined) === 0, 'peakFrameIndexOf handles an absent beacon');
    const pdir = join(tmpdir(), 'lba-test-peakframe-xyz');
    rmSync(pdir, { recursive: true, force: true });
    mkdirSync(pdir, { recursive: true });
    assert(ext.readPeakFrameIndex(pdir) === 0, 'readPeakFrameIndex returns 0 with no beacon');
    writeFileSync(join(pdir, 'capture-status.json'), JSON.stringify({ schema: 'labview-benchmark-actor/capture-status@1', state: 'stopped', peak: { frameIndex: 7 } }));
    assert(ext.readPeakFrameIndex(pdir) === 7, 'readPeakFrameIndex reads the beacon peak frame');
    writeFileSync(join(pdir, 'capture-status.json'), '{bad json');
    assert(ext.readPeakFrameIndex(pdir) === 0, 'readPeakFrameIndex returns 0 on a bad beacon');
    rmSync(pdir, { recursive: true, force: true });
    assert(ext.clampFrameIndex(2, 5) === 2 && ext.clampFrameIndex(99, 5) === 0 && ext.clampFrameIndex(-1, 5) === 0 && ext.clampFrameIndex(0, 0) === 0, 'clampFrameIndex bounds the auto-jump target into [0,count)');
    const cm = ext.buildCorrelatorModel([{ index: 0 }, { index: 1 }, { index: 2 }], 2, [{ frameIndex: 1 }], ['0 C:']);
    assert(cm.selectedIndex === 2 && cm.frames.length === 3 && cm.markers.length === 1 && cm.diskNames[0] === '0 C:' && cm.fps === 12, 'buildCorrelatorModel builds the model + clamps to the auto-jump index');
    assert(cm.maxMarkerLabelLength === 80, 'LBA-REQ-114: the correlator model carries the shared 80-character marker label limit');
    const desktopModel = ext.buildCorrelatorModel([], 0, [], [], { workload: 'desktop-capture', fps: 1 / 60 });
    assert(desktopModel.title === 'Desktop capture' && desktopModel.fps === 1 / 60, 'desktop correlator retains its actual workload and capture cadence');
    assert(ext.buildCorrelatorModel([], 0, [], [], { fps: Infinity }).fps === 12, 'nonfinite correlator cadence cannot reach the viewer');
    assert(ext.buildCorrelatorModel(null, 99, null, undefined).selectedIndex === 0 && ext.buildCorrelatorModel(null, 0, null, undefined).frames.length === 0, 'buildCorrelatorModel tolerates non-array frames/markers');
    const queryFallback = { fields: ['temperature.gpu', 'memory.total'], reason: 'rejected' };
    assert(ext.buildCorrelatorModel([], 0, [], [], { gpu: { available: true, queryFallback } }).gpuQueryFallback === queryFallback, 'LBA-REQ-113: the correlator model carries the GPU query fallback');
    assert(!('gpuQueryFallback' in cm) && !('gpuQueryFallback' in ext.buildCorrelatorModel([], 0, [], [], { gpu: { available: true } })) && !('gpuQueryFallback' in ext.buildCorrelatorModel([], 0, [], [], { gpu: 'x' })), 'a capture without a GPU fallback adds none to the model');
    const seriesModel = ext.buildCorrelatorModel([], 0, [], [], { gpu: { available: true, samples: [{ gpus: [{ index: 0, utilizationPct: null, temperatureC: 50, memoryTotalMb: 8151 }] }] } });
    assert(JSON.stringify(seriesModel.gpuSeries) === JSON.stringify([{ index: 0, reported: ['temperatureC', 'memoryTotalMb'], memoryTotalMb: 8151 }]), 'LBA-REQ-113: the correlator model carries what each GPU reported over all its samples');
    assert(!('gpuSeries' in cm) && !('gpuSeries' in ext.buildCorrelatorModel([], 0, [], [], { gpu: { available: true, samples: [] } })) && !('gpuSeries' in ext.buildCorrelatorModel([], 0, [], [], { gpu: 'x' })), 'a capture without GPU samples adds no gpuSeries to the model');
    const fr = ext.buildCorrelatorFrame({ index: 3, tMs: 250, cpuPct: 10, ramMb: 200, diskPct: 5, disks: [{ name: '0 C:' }], counters: { a: 1 } }, 'vscode-webview://img.png');
    assert(fr.index === 3 && fr.tMs === 250 && fr.cpuPct === 10 && fr.ramMb === 200 && fr.diskPct === 5 && fr.imageSrc === 'vscode-webview://img.png' && fr.disks[0].name === '0 C:' && fr.counters.a === 1, 'buildCorrelatorFrame maps a capture frame + webview image src');
    const rdir = join(tmpdir(), 'lba-test-resamples-xyz');
    rmSync(rdir, { recursive: true, force: true });
    mkdirSync(rdir, { recursive: true });
    assert(ext.readResourceSamples(rdir).length === 0, 'readResourceSamples returns [] with no resources.jsonl');
    writeFileSync(join(rdir, 'resources.jsonl'), '{"ms":1,"cpuPct":10}\n\n  \n{bad json\n{"ms":2,"cpuPct":20}\n');
    const rsamples = ext.readResourceSamples(rdir);
    assert(rsamples.length === 2 && rsamples[0].ms === 1 && rsamples[1].cpuPct === 20, 'readResourceSamples parses valid lines + skips blank/partial');
    rmSync(rdir, { recursive: true, force: true });
    console.log('correlator-autojump-helpers: PASS -- peakFrameIndexOf + readPeakFrameIndex + clampFrameIndex + buildCorrelatorModel + buildCorrelatorFrame + readResourceSamples across all branches');
  }

  // Coverage: the staged media/handoffRequest.mjs (agent<->human request payloads, PR3, LBA-REQ-056), exercised
  // across every builder/validator/selector branch (the extension loads this at runtime; media/** is c8-covered).
  {
    const hr = await import(pathToFileURL(join(repoRoot, 'media', 'handoffRequest.mjs')).href);
    const req = hr.buildAgentRequest({ id: 'r1', title: 'Run the VI', body: 'then Stop', createdAt: 't0' });
    assert(req.schema === hr.AGENT_REQUEST_SCHEMA && req.kind === 'step' && req.body === 'then Stop', 'agent-request defaults');
    assert(hr.buildAgentRequest({ id: 'x', title: 't', kind: 'ack' }).kind === 'ack' && hr.buildAgentRequest({ id: 'x', title: 't', kind: 'bad' }).kind === 'step', 'agent-request kind branch');
    assert(hr.buildAgentRequest({}).id === null && hr.buildAgentRequest({}).body === '', 'agent-request null/empty defaults');
    const done = hr.buildOpDone({ requestId: 'r1', outcome: 'done', note: 'ok', doneAt: 't1' });
    assert(done.schema === hr.OP_DONE_SCHEMA && done.id === 'r1' && done.note === 'ok', 'op-done defaults its id to requestId');
    assert(hr.buildOpDone({ requestId: 'r' }).outcome === 'done' && hr.buildOpDone({ requestId: 'r', outcome: 'skipped' }).outcome === 'skipped' && hr.buildOpDone({ requestId: 'r', outcome: 'z' }).outcome === 'done', 'op-done outcome branch');
    assert(hr.buildOpDone({ requestId: 'r', note: '' }).note === null, 'op-done empty note -> null');
    assert(hr.validateAgentRequest(req).ok && !hr.validateAgentRequest({ schema: 'no', id: 'a', title: 't' }).ok, 'validateAgentRequest schema');
    assert(!hr.validateAgentRequest({ schema: hr.AGENT_REQUEST_SCHEMA, id: '', title: 't' }).ok && !hr.validateAgentRequest({ schema: hr.AGENT_REQUEST_SCHEMA, id: 'a', title: '' }).ok, 'validateAgentRequest id/title');
    assert(!hr.validateAgentRequest({ schema: hr.AGENT_REQUEST_SCHEMA, id: 'a', title: 't', kind: 'bad' }).ok && !hr.validateAgentRequest(null).ok, 'validateAgentRequest kind/null');
    assert(hr.validateOpDone(done).ok && !hr.validateOpDone({ schema: 'no', requestId: 'a', outcome: 'done' }).ok, 'validateOpDone schema');
    assert(!hr.validateOpDone({ schema: hr.OP_DONE_SCHEMA, requestId: '', outcome: 'done' }).ok && !hr.validateOpDone({ schema: hr.OP_DONE_SCHEMA, requestId: 'a', outcome: 'z' }).ok && !hr.validateOpDone(null).ok, 'validateOpDone requestId/outcome/null');
    const reqs = [hr.buildAgentRequest({ id: 'a', title: 't', createdAt: '1' }), hr.buildAgentRequest({ id: 'b', title: 't', createdAt: '2' }), { schema: 'no', id: 'bad', title: 'x' }];
    assert(hr.selectPendingRequest(reqs, []).id === 'b' && hr.selectPendingRequest(reqs, ['b']).id === 'a' && hr.selectPendingRequest(reqs, ['a', 'b']) === null, 'selectPendingRequest newest-unanswered');
    assert(hr.selectPendingRequest([hr.buildAgentRequest({ id: 'a', title: 't', createdAt: '1' }), hr.buildAgentRequest({ id: 'b', title: 't', createdAt: '1' })], []).id === 'b', 'selectPendingRequest id tie-break on equal createdAt');
    assert(hr.selectPendingRequest('x', 'y') === null && hr.selectPendingRequest([], []) === null, 'selectPendingRequest non-array/empty');
    console.log('handoff-request-media-coverage: PASS -- media/handoffRequest.mjs exercised across all branches');
  }

  // Coverage + behavior: the extension's Handoff Beacon fs helpers (PR3, LBA-REQ-056).
  {
    const hp = ext.handoffPaths(join('gs', 'root'));
    assert(hp.root.endsWith('handoff') && hp.requestsDir.endsWith(join('handoff', 'requests')) && hp.doneDir.endsWith(join('handoff', 'done')), 'handoffPaths derives requests/ + done/ under handoff/');
    const hdir = join(tmpdir(), 'lba-test-handoff-xyz');
    rmSync(hdir, { recursive: true, force: true });
    mkdirSync(join(hdir, 'requests'), { recursive: true });
    mkdirSync(join(hdir, 'done'), { recursive: true });
    assert(ext.readJsonDir(join(hdir, 'requests')).length === 0, 'readJsonDir empty on an empty dir');
    assert(ext.readJsonDir(join(hdir, 'missing')).length === 0, 'readJsonDir returns [] for a missing dir');
    writeFileSync(join(hdir, 'requests', 'r1.json'), JSON.stringify({ schema: 'labview-benchmark-actor/agent-request@1', id: 'r1', title: 'do a thing' }));
    writeFileSync(join(hdir, 'requests', 'note.txt'), 'ignored');
    writeFileSync(join(hdir, 'requests', 'bad.json'), '{oops');
    const jreqs = ext.readJsonDir(join(hdir, 'requests'));
    assert(jreqs.length === 1 && jreqs[0].id === 'r1', 'readJsonDir parses valid *.json + skips non-json/partial');
    writeFileSync(join(hdir, 'done', 'r1.json'), JSON.stringify({ schema: 'labview-benchmark-actor/op-done@1', requestId: 'r1', outcome: 'done' }));
    writeFileSync(join(hdir, 'done', 'nokey.json'), JSON.stringify({ foo: 1 }));
    const answered = ext.answeredRequestIds(join(hdir, 'done'));
    assert(answered.length === 1 && answered[0] === 'r1', 'answeredRequestIds returns the request ids that have an op-done');
    rmSync(hdir, { recursive: true, force: true });
    console.log('handoff-request-helpers: PASS -- handoffPaths + readJsonDir + answeredRequestIds across all branches');
  }

  // createCleanroom input VALIDATION: an invalid name/port/actor is rejected by the validators and aborts the
  // command early (each `if (!x) return`). The mock treats a validation failure as the user cancelling (VS Code
  // blocks OK on an invalid value), so no cloner command is sent.
  {
    const cc = registered.find((r) => r.id === 'labviewBenchmarkActor.createCleanroom').handler;
    const sentBeforeInvalid = sentCommands.length;
    inputQueue.push('bad name!'); // cloneName invalid -> reject + early return
    await cc();
    inputQueue.push('ok-name', '99999'); // sshPort out of range -> reject + early return
    await cc();
    inputQueue.push('ok-name', '2223', 'not-a-port'); // workerPort invalid -> reject + early return
    await cc();
    inputQueue.push('ok-name', '2223', '7441', 'bad actor!'); // actorId invalid -> reject + early return
    await cc();
    assert(sentCommands.length === sentBeforeInvalid, 'createCleanroom aborts (sends no cloner command) when any input fails validation');
  }

  // captureLaunch unsupported-platform guard: Linux has a native x11grab path; macOS still redirects to the
  // cross-platform mprr VM capture.
  {
    const restorePlatform = setPlatform('darwin');
    try {
      const errsBeforeCapture = errorMessages.length;
      const executedBeforeCapture = executedCommands.length;
      errorResponseQueue.push('Run mprr capture');
      await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
      assert(
        errorMessages.slice(errsBeforeCapture).some((m) => /not supported on darwin/.test(m) && /mprr/.test(m)),
        'captureLaunch redirects unsupported hosts to the mprr capture command'
      );
      assert(
        executedCommands.slice(executedBeforeCapture).includes('labviewBenchmarkActor.captureLaunchMprr'),
        'captureLaunch can jump directly to captureLaunchMprr from the non-Windows guard'
      );
      // ...and the dismissed branch does NOT jump to mprr.
      const executedBeforeDismiss = executedCommands.length;
      await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
      assert(
        !executedCommands.slice(executedBeforeDismiss).includes('labviewBenchmarkActor.captureLaunchMprr'),
        'captureLaunch unsupported-platform guard does nothing when the redirect prompt is dismissed'
      );
    } finally {
      restorePlatform();
    }
  }

  // lmTextResult fallback: when the host predates the LanguageModelToolResult/TextPart classes, the tools return
  // a plain { content:[{type,value}] } shape instead of the API objects.
  {
    const savedResult = mockVscode.LanguageModelToolResult;
    const savedPart = mockVscode.LanguageModelTextPart;
    mockVscode.LanguageModelToolResult = undefined;
    mockVscode.LanguageModelTextPart = undefined;
    const summaryTool = registeredTools.find((x) => x.name === 'lba-benchmark-summary');
    const res = await summaryTool.tool.invoke({}, {});
    assert(
      res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].value === 'string',
      'lmTextResult falls back to a plain content shape when the LM API classes are absent'
    );
    mockVscode.LanguageModelToolResult = savedResult;
    mockVscode.LanguageModelTextPart = savedPart;
  }

  // Benchmark panel commands (LBA-REQ-004/005): each renders a webview from the STAGED fixtures. Invoking them
  // covers the extension.ts panel wiring (loadPanelBuilders + loadBenchmarkJson + makeBenchmarkPanel) on the
  // real render path -- the panel builders themselves are proven separately by panels-render.mjs.
  const panelCommands = [
    'labviewBenchmarkActor.openBenchmarkRun',
    'labviewBenchmarkActor.openBenchmarkTrend',
    'labviewBenchmarkActor.openCrossPlaneTrend',
    'labviewBenchmarkActor.openResourceProfile',
    'labviewBenchmarkActor.openCrossPlaneResource',
    'labviewBenchmarkActor.openMeshCalibration',
    'labviewBenchmarkActor.openMeshBoard',
  ];
  const panelsBefore = panels.length;
  for (const id of panelCommands) {
    const cmd = registered.find((r) => r.id === id);
    assert(cmd, `${id} command is registered`);
    await cmd.handler();
  }
  assert(
    panels.length === panelsBefore + panelCommands.length,
    'each benchmark panel command renders a webview from the staged fixtures'
  );
  assert(
    panels.slice(panelsBefore).every((p) => typeof p.webview.html === 'string' && p.webview.html.length > 0),
    'each benchmark panel sets non-empty HTML (fixtures loaded -- the real render path, not the error path)'
  );
  // the mesh-stress calibration panel specifically renders the script-free analysis view (LBA-REQ-032, VW-1).
  assert(
    panels.slice(panelsBefore).some((p) => /Mesh-Stress Calibration &mdash; Analysis view/.test(p.webview.html) && /script-src 'none'/.test(p.webview.html)),
    'openMeshCalibration renders the inert mesh calibration analysis view from the staged live-ladder receipt'
  );
  // the concurrent mesh board panel renders the inert live-snapshot board (LBA-REQ-032, VW-1).
  assert(
    panels.slice(panelsBefore).some((p) => /Concurrent Mesh Board &mdash; who is stressed/.test(p.webview.html) && /script-src 'none'/.test(p.webview.html)),
    'openMeshBoard renders the inert concurrent mesh board from the staged concurrent-actors receipt'
  );
  // Cover the staged mesh view builders' DEFENSIVE branches directly: the extension only renders them on the
  // all-recovered happy path (openMeshCalibration/openMeshBoard), leaving the failing-invariant / not-recovered
  // / missing-field / no-cspSource branches uncovered under the media/** coverage scope. (Both builders are also
  // fully proven by meshBoardView.selftest / meshCalibrationView.selftest in verify-local-gates.)
  {
    const board = await import(pathToFileURL(join(repoRoot, 'media', 'meshBoardView.mjs')).href);
    const boardHtml = board.buildMeshBoardHtml({
      schema: '<x>', host: {}, measured: {}, concurrency: {}, invariants: { monotone: 0.5, separable: false, repeatable: false },
      actors: [{ actor: 'a', rung: null, cpuPoolPctMean: 150 }, { actor: 'b', rung: 'x', cpuPoolPctMean: -5 }],
      perActorInverseRead: [{ actor: 'a', inferredRung: null, correct: false }],
    }); // no cspSource -> the 'none' CSP fallback + the not-recovered / missing-field / failing-badge branches
    assert(/mb-mark no/.test(boardHtml) && /script-src 'none'/.test(boardHtml), 'mesh board renders the not-recovered + no-cspSource defensive branches');

    const cal = await import(pathToFileURL(join(repoRoot, 'media', 'meshCalibrationView.mjs')).href);
    const calHtml = cal.buildMeshCalibrationHtml({
      schema: 'x', host: {}, ladder: {}, cpuTotalPctMeanCurve: [], separability: [], salientDimensions: [],
      invariants: { monotone: 0.2, separable: false, repeatable: false }, inverseRead: {},
    }); // failing invariants + empty curve -> the 'no' badges + empty-SVG branches
    assert(/mc-badge no/.test(calHtml), 'mesh calibration renders the failing-invariant defensive branches');
  }

  // pollBus + postNote (CLI-backed): child_process is mocked to ENOENT, so both surface remediation via runCli.
  await registered.find((r) => r.id === 'labviewBenchmarkActor.pollBus').handler();
  inputQueue.push('NOTE test coordination note');
  await registered.find((r) => r.id === 'labviewBenchmarkActor.postNote').handler();
  execFileHandler = () => ({ stdout: '', stderr: '' });
  configStore.busNetLog = 'C:\\logs\\bus.jsonl';
  configStore.busNetHosts = '127.0.0.1:7420';
  await registered.find((r) => r.id === 'labviewBenchmarkActor.pollBus').handler();
  inputQueue.push('NOTE peer coordination note');
  await registered.find((r) => r.id === 'labviewBenchmarkActor.postNote').handler();
  delete configStore.busNetLog;
  delete configStore.busNetHosts;
  execFileHandler = () => {
    throw Object.assign(new Error('spawn lbabus ENOENT'), { code: 'ENOENT' });
  };

  // LM open-benchmark-panel tool: opens a panel (reusing a panel command) and returns descriptive text.
  const openPanelTool = registeredTools.find((t) => t.name === 'lba-open-benchmark-panel');
  assert(openPanelTool, 'the open-benchmark-panel LM tool is registered');
  const openResult = await openPanelTool.tool.invoke({ input: { panel: 'run' } }, {});
  const openText = openResult && openResult.content && openResult.content[0] && openResult.content[0].value;
  assert(typeof openText === 'string' && /panel/i.test(openText), 'the open-panel LM tool opens a panel + returns text');
  // Unknown panel input falls back to trend, and the host-provided LM result classes take the typed result path.
  mockVscode.LanguageModelTextPart = class { constructor(value) { this.value = value; } };
  mockVscode.LanguageModelToolResult = class { constructor(content) { this.content = content; } };
  const typedResult = await openPanelTool.tool.invoke({ input: { panel: 'unknown' } }, {});
  assert(typedResult instanceof mockVscode.LanguageModelToolResult, 'LM tools use host result classes when available');
  delete mockVscode.LanguageModelTextPart;
  delete mockVscode.LanguageModelToolResult;

  {
    const restorePlatform = setPlatform('win32');
    try {
      const desktopCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureDesktop');
      assert(desktopCommand, 'standalone desktop capture is registered');
      configStore.labviewPath = join(tmpdir(), 'lba-desktop-no-labview', 'LabVIEW.exe');
      configStore.ffmpegPath = process.execPath;
      configStore.desktopCaptureIntervalSeconds = 0;
      const errorsBefore = errorMessages.length;
      const spawnsBefore = spawnCalls.length;
      await desktopCommand.handler();
      assert(errorMessages.slice(errorsBefore).some((message) => /integer from 1 through 120/.test(message)), 'desktop cadence is validated before recording');
      assert(spawnCalls.length === spawnsBefore, 'invalid desktop cadence never starts a recorder');
      configStore.desktopCaptureIntervalSeconds = 60;
      const captureRoot = join(gsRoot, 'captures');
      const previous = new Set(existsSync(captureRoot) ? readdirSync(captureRoot) : []);
      await desktopCommand.handler();
      const desktopSpawns = spawnCalls.slice(spawnsBefore);
      const recorder = desktopSpawns.find((call) => call.args?.includes('gdigrab'));
      assert(recorder && recorder.args[recorder.args.indexOf('-framerate') + 1] === '1/60', 'desktop recording uses the configured bounded cadence');
      assert(!desktopSpawns.some((call) => call.args?.length === 0), 'desktop capture does not launch LabVIEW');
      const directory = join(captureRoot, readdirSync(captureRoot).find((name) => !previous.has(name)));
      const metadata = JSON.parse(readFileSync(join(directory, 'capture-meta.json'), 'utf8'));
      const beacon = JSON.parse(readFileSync(join(directory, 'active-capture-session.json'), 'utf8'));
      assert(metadata.workload === 'desktop-capture' && metadata.frameIntervalSeconds === 60, 'desktop metadata retains workload and cadence');
      assert(beacon.workload === 'desktop-capture' && beacon.state === 'capturing', 'desktop capture publishes an active pathless session');
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64');
      const { crc32 } = require('node:zlib');
      for (let offset = 8; offset + 12 <= image.length;) {
        const length = image.readUInt32BE(offset);
        image.writeUInt32BE(crc32(image.subarray(offset + 4, offset + 8 + length)), offset + 8 + length);
        offset += 12 + length;
      }
      writeFileSync(join(directory, 'frame-00001.png'), image);
      writeFileSync(join(directory, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      // T-129 (LBA-REQ-129): Stop creates the run's NITraces folder and shows the "Save your traces" guide. Its actions
      // copy the path, reveal the folder, show the steps with NI's page and check the traces. While it is open, a set of
      // saved traces is checked once its files stop changing; dismissing it closes it.
      const savedGuideInfo = mockVscode.window.showInformationMessage;
      const guideAnswers = ['Copy NITraces path', 'Reveal in File Explorer', 'Show steps', 'Check traces'];
      const guideShown = [];
      let releaseGuide;
      mockVscode.window.showInformationMessage = (message, ...rest) => {
        infoMessages.push(message);
        infoCalls.push({ message, rest });
        if (message !== TRACE_GUIDE_MESSAGE) return Promise.resolve(rest[0]?.modal ? 'Open NI documentation' : undefined);
        guideShown.push(rest);
        return guideAnswers.length ? Promise.resolve(guideAnswers.shift()) : new Promise((resolve) => { releaseGuide = resolve; });
      };
      const tracesBefore = drsTraceChecks.length;
      const traceOutputBefore = outputLines.length;
      drsTraceCheck = async () => stationCheck('pass', []);
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        for (let i = 0; i < 200 && !releaseGuide; i += 1) await pause(10);
        const traces = join(directory, 'NITraces');
        assert(releaseGuide && existsSync(traces) && statSync(traces).isDirectory(), 'Stop creates the run\'s NITraces folder and keeps the guide open');
        assert(guideShown[0].join('|') === 'Copy NITraces path|Reveal in File Explorer|Show steps|Check traces' && guideShown.length === 5,
          'the guide offers its four actions and shows again after each');
        assert(clipboardWrites.at(-1) === traces, 'Copy NITraces path copies the folder');
        assert(commandCalls.findLast((call) => call.id === 'revealFileInOS')?.args[0].fsPath === traces, 'Reveal in File Explorer reveals the folder');
        const steps = infoCalls.find((call) => call.rest[0]?.detail === TRACE_GUIDE_STEPS);
        assert(steps?.rest[0].modal && /Call history depth/.test(TRACE_GUIDE_STEPS) && /File > Export \(Ctrl\+E\)/.test(TRACE_GUIDE_STEPS)
          && openedExternal.at(-1) === NI_TRACE_SAVE_URL, 'Show steps lists the before-capture and save steps and opens NI\'s page');
        assert(drsTraceChecks.length === tracesBefore + 1 && drsTraceChecks.at(-1).request.runFolder === directory
          && /pass the check/.test(infoMessages.findLast((message) => /the check/.test(message))), 'Check traces checks the run and reports its verdict');
        writeFileSync(join(traces, 'trace.det'), 'det');
        writeFileSync(join(traces, 'trace.txt'), 'txt');
        for (let i = 0; i < 100 && drsTraceChecks.length === tracesBefore + 1; i += 1) await pause(100);
        assert(drsTraceChecks.length === tracesBefore + 2 && drsTraceChecks.at(-1).request.runFolder === directory,
          'while the guide is open, saved traces are checked automatically once their files stop changing');
        await pause(1500);
        assert(drsTraceChecks.length === tracesBefore + 2, 'an unchanged set of traces is checked once');
        releaseGuide(undefined);
        await pause(10);
        assert(guideShown.length === 5, 'dismissing the guide closes it');
        assert(!outputLines.slice(traceOutputBefore).some((line) => line.startsWith('[Traces]') && line.includes(directory)), 'the guide\'s Output lines hold no path');
      } finally {
        mockVscode.window.showInformationMessage = savedGuideInfo;
        drsTraceCheck = async () => ({ status: 'unsupported' });
      }
      const finalized = JSON.parse(readFileSync(join(directory, 'capture.json'), 'utf8'));
      const stopped = JSON.parse(readFileSync(join(directory, 'active-capture-session.json'), 'utf8'));
      assert(finalized.workload === 'desktop-capture' && finalized.fps === 1 / 60, 'desktop finalization preserves truthful workload and cadence');
      assert(stopped.state === 'stopped' && stopped.workload === 'desktop-capture', 'desktop capture uses the shared stop lifecycle');
      // T-129: the guide checks the run under the configured captureStorageRoot, the picker under its real path. With a
      // junction or a case-different spelling as the root, both routes still share the run's one check in flight.
      {
        const realStorage = realpathSync(mkdtempSync(join(tmpdir(), 'lba-trace-key-')));
        const spellings = [];
        try {
          symlinkSync(realStorage, `${realStorage}-alias`, 'junction');
          spellings.push(`${realStorage}-alias`);
        } catch (error) {
          console.log(`  skip  the junction spelling of captureStorageRoot: ${error.code ?? error.message}`);
        }
        if (sep === '\\') spellings.push(realStorage.toUpperCase());
        const checkTracesCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.checkTracesForCapture').handler;
        const savedRoot = configStore.captureStorageRoot;
        const savedInfo = mockVscode.window.showInformationMessage;
        try {
          for (const spelling of spellings) {
            configStore.captureStorageRoot = spelling;
            const captureRoot = join(spelling, 'captures');
            const previous = new Set(existsSync(captureRoot) ? readdirSync(captureRoot) : []);
            await desktopCommand.handler();
            const name = readdirSync(captureRoot).find((entry) => !previous.has(entry));
            writeFileSync(join(captureRoot, name, 'frame-00001.png'), image);
            writeFileSync(join(captureRoot, name, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
            let guideAnswered = false;
            let closeGuide;
            mockVscode.window.showInformationMessage = (message, ...rest) => {
              infoMessages.push(message);
              if (message !== TRACE_GUIDE_MESSAGE) return Promise.resolve(undefined);
              if (!guideAnswered) { guideAnswered = true; return Promise.resolve('Check traces'); }
              return new Promise((resolve) => { closeGuide = resolve; });
            };
            let releaseGuideCheck;
            drsTraceCheck = () => new Promise((resolve) => { releaseGuideCheck = () => resolve(stationCheck('pass', [])); });
            const checksBefore = drsTraceChecks.length;
            await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
            for (let i = 0; i < 200 && !releaseGuideCheck; i += 1) await pause(10);
            assert(releaseGuideCheck && drsTraceChecks.length === checksBefore + 1 && drsTraceChecks.at(-1).request.runFolder === join(captureRoot, name),
              `the guide checks the run under the configured spelling ${spelling === realStorage.toUpperCase() ? '(case-different)' : '(junction)'}`);
            drsTraceCheck = async () => stationCheck('pass', []);
            const picked = checkTracesCommand(name.replace(/^run-/, ''));
            await pause(50);
            assert(drsTraceChecks.length === checksBefore + 1,
              `the picker's check of the same run waits for the guide's check in flight (${spelling === realStorage.toUpperCase() ? 'case-different' : 'junction'} root)`);
            releaseGuideCheck();
            await picked;
            for (let i = 0; i < 200 && !closeGuide; i += 1) await pause(10);
            assert(drsTraceChecks.length === checksBefore + 2 && drsTraceChecks.at(-1).request.runFolder.toLowerCase() === join(realStorage, 'captures', name).toLowerCase(),
              'the picker then runs one fresh check under the real path');
            closeGuide?.(undefined);
            await pause(10);
          }
        } finally {
          mockVscode.window.showInformationMessage = savedInfo;
          drsTraceCheck = async () => ({ status: 'unsupported' });
          if (savedRoot === undefined) delete configStore.captureStorageRoot;
          else configStore.captureStorageRoot = savedRoot;
          rmSync(`${realStorage}-alias`, { force: true });
          rmSync(realStorage, { recursive: true, force: true });
        }
      }
      // T-141 (LBA-REQ-141): with %USERPROFILE%\NITraces present, Start reserves the inbox and asks for the NI writers
      // before it records; Stop records pending and shows the stop-order guide instead of the save guide; Traces saved
      // runs the collector once and queues one check of the run copy. A busy writer keeps the run pending, which blocks
      // its trace check, until its traces are abandoned with a reason. The inbox needs a drive path: Windows hosts only.
      if (sep === '\\') {
        const profile = realpathSync(mkdtempSync(join(tmpdir(), 'lba-trace-profile-')));
        const storage = realpathSync(mkdtempSync(join(tmpdir(), 'lba-trace-runs-')));
        const inbox = join(profile, 'NITraces');
        mkdirSync(inbox);
        const reservation = join(gsRoot, 'trace-inbox', 'reservation.json');
        const attachment = (dir) => JSON.parse(readFileSync(join(dir, 'trace-attachment.json'), 'utf8'));
        const stopCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture');
        const checkTracesCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.checkTracesForCapture').handler;
        const showPendingCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.showPendingTraces').handler;
        const savedProfile = process.env.USERPROFILE;
        const savedRoot = configStore.captureStorageRoot;
        const savedInfo = mockVscode.window.showInformationMessage;
        const savedWarn = mockVscode.window.showWarningMessage;
        const savedInput = mockVscode.window.showInputBox;
        const shown = [];
        let pendingAnswer;
        mockVscode.window.showInformationMessage = (message, ...rest) => {
          infoMessages.push(message);
          shown.push({ message, rest });
          if (message === TRACE_INBOX_ARMED_MESSAGE) return Promise.resolve('Start capture');
          return Promise.resolve(message.includes(TRACE_COLLECTION_GUIDE) ? 'Traces saved' : undefined);
        };
        mockVscode.window.showWarningMessage = (message, ...rest) => {
          warnMessages.push(message);
          shown.push({ message, rest });
          return /traces still pending/.test(message) ? new Promise((resolve) => { pendingAnswer = resolve; }) : Promise.resolve(undefined);
        };
        const reason = 'NI I/O Trace stopped responding';
        mockVscode.window.showInputBox = async (options) => (options.validateInput('') && !options.validateInput(reason) ? reason : undefined);
        const capture = async () => {
          const root = join(storage, 'captures');
          const previous = new Set(existsSync(root) ? readdirSync(root) : []);
          await desktopCommand.handler();
          const name = readdirSync(root).find((entry) => !previous.has(entry));
          writeFileSync(join(root, name, 'frame-00001.png'), image);
          writeFileSync(join(root, name, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          return { name, dir: join(root, name) };
        };
        try {
          process.env.USERPROFILE = profile;
          configStore.captureStorageRoot = storage;
          drsTraceCheck = async () => stationCheck('pass', []);
          traceCollector = async () => ({ status: 'collected', receipt: { members: [{ kind: 'dett' }, { kind: 'iotrace' }, { kind: 'iotrace' }] } });
          // Round 15: no Start before this block had an inbox, and none asked the collection helper to check its folders.
          // From here on, Start's check runs the real protocol client against a helper on an NTFS volume.
          assert(tracePathChecks.length === 0, 'a Start without %USERPROFILE%\\NITraces never runs the collection helper\'s path check');
          const ntfs = (request) => realTraceCollect.checkTracePaths({ ...request, spawn: volumeHelper('NTFS').spawn });
          tracePathCheck = ntfs;
          // Round 10: Start creates the run folder before it arms the inbox (on first use `captures` does not exist yet),
          // and a Start the operator cancels at its prompt disarms and removes that folder while it is still empty.
          {
            const answer = mockVscode.window.showInformationMessage;
            const savedLad = process.env.LOCALAPPDATA;
            const savedCopies = configStore.machineSbomCopies;
            const savedExecFileHandler = execFileHandler;
            const lad = realpathSync(mkdtempSync(join(tmpdir(), 'lba-refused-start-lad-')));
            const refusedSbomDir = join(lad, 'VITechnologies', 'ecosystem', 'sbom');
            mkdirSync(refusedSbomDir, { recursive: true });
            const refusedSbomFile = join(refusedSbomDir, 'machine.cdx.json');
            const refusedSbomBytes = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', metadata: {}, components: [{ type: 'library', name: 'oglib' }] });
            writeFileSync(refusedSbomFile, refusedSbomBytes);
            const previousRecord = { status: 'present', sha256: createHash('sha256').update(refusedSbomBytes).digest('hex') };
            const sbomCopy = join(lad, 'plugins', 'labview-icon-editor');
            const runnerVipc = join(sbomCopy, '.github', 'actions', 'apply-vipc', 'runner_dependencies.vipc');
            mkdirSync(dirname(runnerVipc), { recursive: true });
            writeFileSync(runnerVipc, 'synthetic VIPC');
            const vipmCalls = [];
            process.env.LOCALAPPDATA = lad;
            configStore.machineSbomCopies = [sbomCopy];
            execFileHandler = (file, args) => {
              if (file === 'vipm') vipmCalls.push(args);
              throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
            };
            let folderAtPrompt;
            mockVscode.window.showInformationMessage = (message, ...rest) => {
              if (message !== TRACE_INBOX_ARMED_MESSAGE) return answer(message, ...rest);
              const held = JSON.parse(readFileSync(reservation, 'utf8'));
              folderAtPrompt = held.state === 'armed' && existsSync(held.runFolder) && readdirSync(held.runFolder).length === 0 ? held.runFolder : null;
              return Promise.resolve(undefined);
            };
            const captures = join(storage, 'captures');
            assert(!existsSync(captures), 'a fresh capture root has no captures folder before its first Start');
            try {
              await desktopCommand.handler();
            } finally {
              mockVscode.window.showInformationMessage = answer;
              execFileHandler = savedExecFileHandler;
              if (savedCopies === undefined) delete configStore.machineSbomCopies;
              else configStore.machineSbomCopies = savedCopies;
              if (savedLad === undefined) delete process.env.LOCALAPPDATA;
              else process.env.LOCALAPPDATA = savedLad;
            }
            assert(typeof folderAtPrompt === 'string', 'the run folder exists (empty) when Start arms the inbox and asks for the NI writers');
            assert(!existsSync(reservation) && !existsSync(folderAtPrompt) && readdirSync(captures).length === 0,
              'a cancelled Start disarms the inbox and removes its empty run folder, so it never becomes the latest run');
            assert(vipmCalls.length === 0 && existsSync(refusedSbomFile) && readFileSync(refusedSbomFile, 'utf8') === refusedSbomBytes,
              'a Start cancelled at the NI-writer confirmation makes no VIPM calls and leaves the previous SBOM bytes unchanged (#251)');
            const { machineSbomProvider } = require('../out/machineSbom.js');
            assert((await machineSbomProvider(previousRecord, refusedSbomFile)()).sha256 === previousRecord.sha256,
              'the previous run\'s SBOM record still passes machineSbomProvider after a cancelled Start (#251)');
            rmSync(lad, { recursive: true, force: true });
          }
          // Round 14: a capture storage root reached through a junction (`mklink /J`) is refused before the inbox is armed,
          // as the collector would refuse every collection of the run, and the run folder Start made is removed.
          {
            const alias = `${storage}-junction`;
            symlinkSync(storage, alias, 'junction');
            const warningsBefore = warnMessages.length;
            const spawnsBefore = spawnCalls.length;
            configStore.captureStorageRoot = alias;
            try {
              await desktopCommand.handler();
            } finally {
              configStore.captureStorageRoot = storage;
              rmSync(alias, { force: true });
            }
            assert(warnMessages.slice(warningsBefore).some((message) => message.startsWith(`Trace collection cannot use ${alias}: it is a junction or symbolic link.`)
              && message.includes('no junction, symbolic link, SUBST drive or mapped network drive'))
              && !existsSync(reservation) && readdirSync(join(storage, 'captures')).length === 0 && spawnCalls.length === spawnsBefore,
            'Start refuses a capture storage root reached through a junction before it arms the inbox, and removes its run folder');
          }
          // Round 15: Start asks the collection helper itself to open both folders, so a capture volume every Retry would
          // refuse (exFAT or FAT, as many new USB drives are formatted) never starts armed; a helper that cannot answer, or
          // answers too late, refuses Start too. Each is refused before the NI writers are asked for, and the run folder goes.
          {
            const unchecked = 'Trace collection could not check this capture folder and %USERPROFILE%\\NITraces, so the capture did not start. ';
            const cases = [
              ['exFAT', volumeHelper('exFAT'), {}, `Trace collection cannot use this capture folder or %USERPROFILE%\\NITraces. ${VOLUME_REFUSAL} `],
              ['FAT32', volumeHelper('FAT32'), {}, `Trace collection cannot use this capture folder or %USERPROFILE%\\NITraces. ${VOLUME_REFUSAL} `],
              ['a helper that cannot start', unstartableHelper(), {}, `${unchecked}The trace collection helper (Windows PowerShell) could not be started.`],
              ['a helper that never answers', silentHelper(), { timeoutMs: 50, exitGraceMs: 50 }, `${unchecked}The trace collection helper timed out.`],
            ];
            for (const [label, helper, limits, expected] of cases) {
              const warningsBefore = warnMessages.length;
              const spawnsBefore = spawnCalls.length;
              const checksBefore = tracePathChecks.length;
              const shownBefore = shown.length;
              tracePathCheck = (request) => realTraceCollect.checkTracePaths({ ...request, spawn: helper.spawn, ...limits });
              try {
                await desktopCommand.handler();
              } finally {
                tracePathCheck = ntfs;
              }
              const checked = tracePathChecks.slice(checksBefore);
              const warning = warnMessages.slice(warningsBefore).find((message) => message.startsWith(expected));
              assert(warning && (label.startsWith('a helper') || /on an NTFS or ReFS volume \(not exFAT or FAT/.test(warning))
                && checked.length === 1 && checked[0].inbox === inbox && dirname(checked[0].runFolder) === join(storage, 'captures')
                && helper.calls.length === 1 && !existsSync(reservation) && readdirSync(join(storage, 'captures')).length === 0
                && spawnCalls.length === spawnsBefore && !shown.slice(shownBefore).some((call) => call.message === TRACE_INBOX_ARMED_MESSAGE),
              `Start refuses ${label} before it arms the inbox or asks for the NI writers, and removes its run folder`);
            }
          }
          const checksBefore = drsTraceChecks.length;
          const spawnsAtFirst = spawnCalls.length;
          const itemsAtFirst = statusBarItems.length;
          const first = await capture();
          assert(JSON.stringify(tracePathChecks.at(-1)) === JSON.stringify({ inbox, runFolder: first.dir }),
            'Start asks the collection helper to check the inbox and the new run folder before it arms the inbox');
          const armed = shown.find((call) => call.message === TRACE_INBOX_ARMED_MESSAGE);
          assert(armed?.rest[0]?.modal && armed.rest[0].detail === TRACE_INBOX_ARMED_DETAIL && armed.rest[1] === 'Start capture'
            && JSON.parse(readFileSync(reservation, 'utf8')).state === 'armed', 'Start reserves the trace inbox and asks for the NI writers before it records');
          // Round 13: Stop ends the measurement (the resource sampler, then the recorder) while the reservation is still
          // armed, so a wait for its lock never lengthens the measurement, and the run is pending before the capture's
          // status bar item goes.
          const stopOrder = [];
          {
            const started = spawnCalls.slice(spawnsAtFirst);
            const seams = [
              ['sampler', started.find((call) => call.file === 'powershell')?.proc, 'kill'],
              ['recorder', started.find((call) => call.args?.includes('gdigrab'))?.proc.stdin, 'write'],
              ['status', statusBarItems.slice(itemsAtFirst).find((item) => item.text === '$(debug-stop) Stop Desktop Capture'), 'dispose'],
            ];
            for (const [name, target, method] of seams) {
              const call = target[method];
              target[method] = function (...args) {
                stopOrder.push(`${name}:${JSON.parse(readFileSync(reservation, 'utf8')).state}`);
                return call.apply(this, args);
              };
            }
          }
          await stopCommand.handler();
          assert(stopOrder.join() === 'sampler:armed,recorder:armed,status:pending',
            `Stop ends the measurement before it records the traces pending, and records them before its status goes (got ${stopOrder.join()})`);
          for (let i = 0; i < 200 && drsTraceChecks.length === checksBefore; i += 1) await pause(10);
          const guide = shown.find((call) => call.message.includes(TRACE_COLLECTION_GUIDE));
          assert(guide?.rest.join('|') === 'Traces saved|Abandon traces'
            && guide.message.includes('LBA Stop (already done), then stop NI I/O Trace logging, then stop DETT and finish its File » Export, then select Traces saved'),
          'Stop shows the stop-order guide with Traces saved');
          assert(!shown.some((call) => call.message === TRACE_GUIDE_MESSAGE) && !existsSync(join(first.dir, 'NITraces')),
            'an inbox run gets no save guide, and LBA creates no NITraces folder in it');
          assert(traceCollections.length === 1 && traceCollections[0].inbox === inbox && traceCollections[0].runFolder === first.dir,
            'Traces saved collects the inbox into the run once');
          assert(drsTraceChecks.length === checksBefore + 1 && drsTraceChecks.at(-1).request.runFolder === first.dir, 'one trace check is queued, on the run copy');
          const copied = attachment(first.dir);
          assert(copied.state === 'copied' && copied.files.dett === 1 && copied.files.iotrace === 2 && !existsSync(reservation),
            'a collected run records copied and frees the inbox');
          traceCollector = async () => ({ status: 'busy', message: 'NI I/O Trace is still writing. Stop NI I/O Trace logging, then retry collection.' });
          const second = await capture();
          await stopCommand.handler();
          for (let i = 0; i < 200 && !pendingAnswer; i += 1) await pause(10);
          const retry = shown.find((call) => /traces still pending/.test(call.message));
          assert(pendingAnswer && traceCollections.length === 2 && attachment(second.dir).state === 'pending' && retry.rest.join('|') === 'Retry collection|Abandon traces'
            && JSON.parse(readFileSync(reservation, 'utf8')).state === 'pending', 'a busy writer keeps the run pending with Retry collection');
          const checksPending = drsTraceChecks.length;
          await checkTracesCommand(second.name.replace(/^run-/, ''));
          assert(drsTraceChecks.length === checksPending && /are pending/.test(warnMessages.at(-1)), 'no trace check runs while the traces are pending');
          pendingAnswer('Abandon traces');
          for (let i = 0; i < 200 && existsSync(reservation); i += 1) await pause(10);
          const abandoned = attachment(second.dir);
          assert(abandoned.state === 'abandoned' && abandoned.reason === reason && !existsSync(reservation) && traceCollections.length === 2,
            'Abandon traces records the reason and frees the inbox without collecting');
          // #227: a click on the status item while the run's collection runs keeps its guide (a second guide would offer
          // Traces saved for a run being copied), and a guide that ends never hides the status item of a newer guide.
          let finish;
          let lostAnswer;
          const guidePrompts = [];
          traceCollector = () => new Promise((resolve) => { finish = resolve; });
          mockVscode.window.showInformationMessage = (message, ...rest) => {
            infoMessages.push(message);
            shown.push({ message, rest });
            if (message === TRACE_INBOX_ARMED_MESSAGE) return Promise.resolve('Start capture');
            if (!message.includes(TRACE_COLLECTION_GUIDE)) return Promise.resolve(undefined);
            guidePrompts.push(message);
            // The first prompt is answered; any later one stays open, as an operator who has not answered yet.
            return guidePrompts.length === 1 ? Promise.resolve('Traces saved') : new Promise(() => {});
          };
          mockVscode.window.showWarningMessage = (message, ...rest) => {
            warnMessages.push(message);
            shown.push({ message, rest });
            if (/are pending\. Select Traces saved or Abandon traces first/.test(message)) return Promise.resolve('Show pending traces');
            if (/does not hold its trace inbox reservation/.test(message)) return new Promise((resolve) => { lostAnswer = resolve; });
            return Promise.resolve(undefined);
          };
          const third = await capture();
          await stopCommand.handler();
          for (let i = 0; i < 200 && !finish; i += 1) await pause(10);
          const collecting = statusBarItems.filter((item) => item.text === '$(sync~spin) Collecting traces' && !item.disposed);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.showPendingTraces').handler();
          await pause(20);
          assert(finish && collecting.length === 1 && collecting[0].text === '$(sync~spin) Collecting traces' && guidePrompts.length === 1,
            'a click on the status item while the collection runs keeps its guide and offers nothing again');
          const firstId = first.name.replace(/^run-/, '');
          writeFileSync(join(first.dir, 'trace-attachment.json'), JSON.stringify({ ...attachment(first.dir), state: 'pending' }));
          await checkTracesCommand(firstId);
          for (let i = 0; i < 200 && !lostAnswer; i += 1) await pause(10);
          const lostItem = statusBarItems.find((item) => !item.disposed && item.tooltip?.startsWith(`Run ${firstId}:`));
          finish({ status: 'collected', receipt: { members: [{ kind: 'dett' }, { kind: 'iotrace' }] } });
          for (let i = 0; i < 200 && existsSync(reservation); i += 1) await pause(10);
          assert(attachment(third.dir).state === 'copied' && !existsSync(reservation) && traceCollections.length === 3 && guidePrompts.length === 1,
            'the kept guide copies the run once');
          assert(lostAnswer && lostItem?.visible && !lostItem.disposed,
            'a guide that ends leaves the status bar item of a newer guide (a lost run\'s) alone');
          // WORK 36: a click on the lost run's item while its guide waits on its choice (a hidden notification never
          // answers) shows that choice again, and the waiting prompt's late answer does nothing.
          const lostWaiting = lostAnswer;
          lostAnswer = undefined;
          await showPendingCommand();
          for (let i = 0; i < 200 && !lostAnswer; i += 1) await pause(10);
          const lostAgain = statusBarItems.filter((item) => !item.disposed && item.tooltip?.startsWith(`Run ${firstId}:`));
          assert(lostAnswer && lostItem.disposed && lostAgain.length === 1 && lostAgain[0].visible,
            'a click on a lost run\'s waiting guide shows its choice again, with one status bar item');
          lostWaiting('Abandon traces');
          await pause(20);
          assert(attachment(first.dir).state === 'pending', 'the waiting prompt\'s late answer does nothing');
          lostAnswer(undefined);
          // Round 13: a dismissed lost run's guide keeps its run with its status bar item, so a click reopens Abandon
          // traces (verified now), never "No traces are pending".
          await pause(20);
          lostAnswer = undefined;
          const shownBeforeClick = shown.length;
          const infosBeforeClick = infoMessages.length;
          await showPendingCommand();
          for (let i = 0; i < 200 && !lostAnswer; i += 1) await pause(10);
          const reopened = shown.slice(shownBeforeClick).filter((call) => /does not hold its trace inbox reservation/.test(call.message));
          const lostItems = statusBarItems.filter((item) => !item.disposed && item.tooltip?.startsWith(`Run ${firstId}:`));
          assert(lostAnswer && reopened.length === 1 && reopened[0].rest.join('|') === 'Abandon traces' && lostItems.length === 1 && lostItems[0].visible
            && !infoMessages.slice(infosBeforeClick).includes('No traces are pending in this window.'),
          'a click on a dismissed lost run\'s status bar item offers Abandon traces again');
          lostAnswer(undefined);
          // WORK 36: while the guide only waits on its choices, a click on its status item shows them again and the
          // waiting prompt's late answer does nothing; while it collects, or asks the abandon reason, a click shows no
          // second guide.
          const answers = [];
          const remedies = [];
          let reasonAnswer;
          let finishFourth;
          traceCollector = () => new Promise((resolve) => { finishFourth = resolve; });
          mockVscode.window.showInformationMessage = (message, ...rest) => {
            infoMessages.push(message);
            shown.push({ message, rest });
            if (message === TRACE_INBOX_ARMED_MESSAGE) return Promise.resolve('Start capture');
            if (!message.includes(TRACE_COLLECTION_GUIDE)) return Promise.resolve(undefined);
            return new Promise((resolve) => { answers.push(resolve); });
          };
          mockVscode.window.showWarningMessage = (message, ...rest) => {
            warnMessages.push(message);
            shown.push({ message, rest });
            return /traces still pending/.test(message) ? new Promise((resolve) => { remedies.push(resolve); }) : Promise.resolve(undefined);
          };
          mockVscode.window.showInputBox = () => new Promise((resolve) => { reasonAnswer = resolve; });
          const fourth = await capture();
          const fourthId = fourth.name.replace(/^run-/, '');
          const fourthItems = () => statusBarItems.filter((item) => !item.disposed && item.tooltip?.startsWith(`Run ${fourthId}:`));
          const collectionsBefore = traceCollections.length;
          await stopCommand.handler();
          for (let i = 0; i < 200 && answers.length === 0; i += 1) await pause(10);
          const waitingItem = fourthItems()[0];
          await showPendingCommand();
          await pause(20);
          assert(answers.length === 2 && waitingItem?.disposed && fourthItems().length === 1 && fourthItems()[0].visible,
            'a click while the guide waits on its choices shows them again, with one status bar item');
          answers[0]('Traces saved');
          await pause(20);
          assert(traceCollections.length === collectionsBefore && answers.length === 2 && attachment(fourth.dir).state === 'pending',
            'the waiting prompt\'s late answer does nothing');
          answers[1]('Traces saved');
          for (let i = 0; i < 200 && !finishFourth; i += 1) await pause(10);
          await showPendingCommand();
          await pause(20);
          assert(finishFourth && traceCollections.length === collectionsBefore + 1 && answers.length === 2 && fourthItems().length === 1
            && fourthItems()[0].text === '$(sync~spin) Collecting traces', 'a click while the collection runs shows no second guide');
          finishFourth({ status: 'busy', message: 'DETT is still exporting. Finish its File » Export, then retry collection.' });
          for (let i = 0; i < 200 && remedies.length === 0; i += 1) await pause(10);
          remedies[0]('Abandon traces');
          for (let i = 0; i < 200 && !reasonAnswer; i += 1) await pause(10);
          await showPendingCommand();
          await pause(20);
          assert(reasonAnswer && remedies.length === 1 && answers.length === 2 && fourthItems().length === 1,
            'a click while the abandon reason is asked shows no second guide');
          reasonAnswer(reason);
          for (let i = 0; i < 200 && existsSync(reservation); i += 1) await pause(10);
          assert(attachment(fourth.dir).state === 'abandoned' && attachment(fourth.dir).reason === reason && fourthItems().length === 0,
            'the kept guide abandons the run, and its status bar item ends');
          // WORK 37: a pending read that fails (another window holds the transition lock past the wait) is shown with
          // Retry, never as a lost run; a later read shows the full choices (no lost label is inherited), and a run whose
          // record is already copied when its choices would be shown again is offered nothing.
          const fifthPrompts = [];
          const readErrors = [];
          mockVscode.window.showInformationMessage = (message, ...rest) => {
            infoMessages.push(message);
            shown.push({ message, rest });
            if (message === TRACE_INBOX_ARMED_MESSAGE) return Promise.resolve('Start capture');
            if (!message.includes(TRACE_COLLECTION_GUIDE)) return Promise.resolve(undefined);
            fifthPrompts.push(rest.join('|'));
            return new Promise(() => {});
          };
          mockVscode.window.showWarningMessage = (message, ...rest) => {
            warnMessages.push(message);
            shown.push({ message, rest });
            if (/are pending\. Select Traces saved or Abandon traces first/.test(message)) return Promise.resolve('Show pending traces');
            if (/could not be read/.test(message)) return new Promise((resolve) => { readErrors.push({ message, rest, resolve }); });
            // A lost run's prompt, like any guide prompt, stays open until the operator answers it.
            return /does not hold its trace inbox reservation/.test(message) ? new Promise(() => {}) : Promise.resolve(undefined);
          };
          const fifth = await capture();
          const fifthId = fifth.name.replace(/^run-/, '');
          const fifthItems = () => statusBarItems.filter((item) => !item.disposed && item.tooltip?.startsWith(`Run ${fifthId}:`));
          await stopCommand.handler();
          for (let i = 0; i < 200 && fifthPrompts.length === 0; i += 1) await pause(10);
          // A live process that is not this host holds the lock, so every read of the reservation waits it out and fails.
          const lockFile = join(gsRoot, 'trace-inbox', 'reservation.lock');
          const holdLock = () => writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, token: 'another-window' }));
          const warningsBefore = warnMessages.length;
          holdLock();
          const checking = checkTracesCommand(fifthId);
          for (let i = 0; i < 400 && readErrors.length === 0; i += 1) await pause(10);
          assert(readErrors.length === 1 && readErrors[0].rest.join('|') === 'Retry'
            && readErrors[0].message.startsWith(`The pending traces of run ${fifthId} could not be read. Another VS Code window is updating`)
            && !warnMessages.slice(warningsBefore).some((message) => /does not hold its trace inbox reservation/.test(message))
            && fifthPrompts.length === 1 && fifthItems().length === 1,
          'a pending read that fails is shown with Retry, never as a lost run');
          readErrors[0].resolve(undefined);
          await checking;
          rmSync(lockFile, { force: true });
          await showPendingCommand();
          await pause(20);
          assert(fifthPrompts.length === 2 && fifthPrompts[1] === 'Traces saved|Abandon traces' && fifthItems().length === 1,
            'a later click whose read succeeds shows the full choices');
          holdLock();
          const clicking = showPendingCommand();
          for (let i = 0; i < 400 && readErrors.length < 2; i += 1) await pause(10);
          rmSync(lockFile, { force: true });
          readErrors[1]?.resolve('Retry');
          await clicking;
          await pause(20);
          assert(readErrors.length === 2 && fifthPrompts.length === 3 && fifthPrompts[2] === 'Traces saved|Abandon traces' && fifthItems().length === 1,
            'Retry reads the reservation again and shows the full choices');
          const infosBefore = infoMessages.length;
          writeFileSync(join(fifth.dir, 'trace-attachment.json'), JSON.stringify({ ...attachment(third.dir), runId: fifthId }));
          await showPendingCommand();
          await pause(20);
          assert(fifthPrompts.length === 3 && fifthItems().length === 0 && !existsSync(reservation)
            && infoMessages.slice(infosBefore).includes(`The traces of run ${fifthId} are already copied into its NITraces.`),
          'a run whose record is already copied is offered nothing: that outcome is shown and its guide ends');
        } finally {
          mockVscode.window.showInformationMessage = savedInfo;
          mockVscode.window.showWarningMessage = savedWarn;
          mockVscode.window.showInputBox = savedInput;
          drsTraceCheck = async () => ({ status: 'unsupported' });
          traceCollector = async () => ({ status: 'io-error', message: 'no trace collection expected' });
          tracePathCheck = async () => { throw new Error('no trace path check expected'); };
          if (savedProfile === undefined) delete process.env.USERPROFILE;
          else process.env.USERPROFILE = savedProfile;
          if (savedRoot === undefined) delete configStore.captureStorageRoot;
          else configStore.captureStorageRoot = savedRoot;
          rmSync(profile, { recursive: true, force: true });
          rmSync(storage, { recursive: true, force: true });
        }
      } else {
        console.log('  skip  the trace inbox lifecycle: %USERPROFILE%\\NITraces needs a Windows drive path');
      }
      // #134 slice 2: no nvidia-smi (execFile is mocked to ENOENT) => the GPU series is unavailable WITH the reason.
      assert(finalized.gpu && finalized.gpu.available === false && /nvidia-smi not found/.test(finalized.gpu.reason) && finalized.gpu.samples.length === 0, 'a capture without nvidia-smi records an unavailable GPU series with the reason, never zeros');
      assert(finalized.frames.every((frame) => frame.gpus === undefined), 'an unavailable GPU series adds no GPU readings to frames');
      // #134 slice 1: Export Clip Between Markers on the capture just recorded (receipt only; ffmpeg via execFile).
      const exportClip = registered.find((command) => command.id === 'labviewBenchmarkActor.exportClip');
      const fakePng = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0);
      fakePng.write('IHDR', 12, 'latin1');
      fakePng.writeUInt32BE(64, 16);
      fakePng.writeUInt32BE(48, 20);
      writeFileSync(join(directory, 'frame-00001.png'), fakePng);
      // Inputs an earlier test left unconsumed on this host (on Windows the clone-port prompt returns early) are
      // set aside so the Export Clip prompts read their own answers, then restored for the tests that follow.
      const pendingInputs = inputQueue.splice(0);
      let clipErrors = errorMessages.length;
      inputQueue.push('');
      await exportClip.handler();
      assert(errorMessages.slice(clipErrors).some((message) => /has 0 marker\(s\)/.test(message)), `Export Clip defaults to the latest two markers and explains when there are none (got ${JSON.stringify(errorMessages.slice(clipErrors))})`);
      clipErrors = errorMessages.length;
      await exportClip.handler();
      assert(errorMessages.length === clipErrors, 'cancelling the Export Clip option box does nothing');
      inputQueue.push('--from-frame 0 --to-frame 0');
      await exportClip.handler();
      assert(errorMessages.slice(clipErrors).some((message) => /labviewBenchmarkActor\.ffmpegPath/.test(message)), 'Export Clip names the ffmpegPath setting when ffmpeg cannot run');
      const savedClipHandler = execFileHandler;
      const clipCalls = [];
      execFileHandler = (file, args) => {
        clipCalls.push([file, ...args]);
        if (!args.includes('-version')) writeFileSync(args.at(-1), 'mp4');
        return { stdout: '', stderr: '' };
      };
      try {
        const infoBefore = infoMessages.length;
        inputQueue.push(' --from-frame 0  --to-frame 0 ');
        await exportClip.handler();
        assert(infoMessages.slice(infoBefore).some((message) => /Clip exported to clips\/clip-0-0\.mp4/.test(message)), 'Export Clip reports the clip written inside the capture');
        assert(clipCalls.length === 2 && clipCalls[1][0] === process.execPath && clipCalls[1].includes('libx264'), 'Export Clip runs the configured ffmpeg with an argument array');
        const clipReceipt = JSON.parse(readFileSync(join(directory, 'clips', 'clip-0-0.json'), 'utf8'));
        assert(clipReceipt.frameRange.count === 1 && clipReceipt.timing.realDurationMs === 60000 && clipReceipt.crop.width === 64, 'a desktop clip holds the frame for its real 60 s interval');
      } finally {
        execFileHandler = savedClipHandler;
        inputQueue.push(...pendingInputs);
      }

      // A GPU series that cannot be finished (gpu.json turned into a folder) warns, and Stop still ends the capture.
      const beforeGpuRun = new Set(readdirSync(captureRoot));
      await desktopCommand.handler();
      const gpuRun = join(captureRoot, readdirSync(captureRoot).find((name) => !beforeGpuRun.has(name)));
      for (let waited = 0; !existsSync(join(gpuRun, 'gpu.json')) && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      rmSync(join(gpuRun, 'gpu.json'));
      mkdirSync(join(gpuRun, 'gpu.json'));
      writeFileSync(join(gpuRun, 'frame-00001.png'), image);
      writeFileSync(join(gpuRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      const warningsBeforeGpu = warnMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      const gpuWarnings = warnMessages.slice(warningsBeforeGpu);
      assert(gpuWarnings.some((message) => /^The GPU series \(gpu\.json\) could not be finished: EISDIR.*\. The capture stops without it\.$/.test(message)),
        `a GPU series that cannot be finished warns (got ${JSON.stringify(gpuWarnings)})`);
      assert(outputLines.some((line) => /^GPU series: gpu\.json could not be finished \(EISDIR.*\); the capture stops without it$/.test(line)), 'and says so in the Output channel');
      const gpuBeacon = JSON.parse(readFileSync(join(gpuRun, 'active-capture-session.json'), 'utf8'));
      const gpuRecord = JSON.parse(readFileSync(join(gpuRun, 'capture.json'), 'utf8'));
      assert(gpuBeacon.state === 'stopped' && /gpu\.json unreadable/.test(gpuRecord.gpu.reason) && gpuRecord.frameCount === 1,
        `the capture is still stopped and assembled, with the GPU series marked unreadable (got ${JSON.stringify([gpuBeacon.state, gpuRecord.gpu])})`);
      const infosBeforeSecondStop = infoMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(infoMessages.slice(infosBeforeSecondStop).includes('No LabVIEW capture is running.'), 'a second Stop finds no capture left running');

      // A gpu.json that cannot be written when the capture starts (here a folder made where it goes before nvidia-smi
      // answers) is reported then, not left as an unhandled rejection until Stop: the capture goes on without GPU
      // samples, and Stop ends it as above.
      const savedGpuHandler = execFileHandler;
      const beforeGpuStart = new Set(readdirSync(captureRoot));
      const linesBeforeGpuStart = outputLines.length;
      const gpuStartLine = /^GPU series: gpu\.json could not be written \(EISDIR.*\); the capture goes on without GPU samples$/;
      execFileHandler = (file, args) => {
        if (file === 'nvidia-smi') {
          const starting = readdirSync(captureRoot).find((name) => !beforeGpuStart.has(name));
          mkdirSync(join(captureRoot, starting, 'gpu.json'), { recursive: true });
        }
        return savedGpuHandler(file, args);
      };
      let gpuStartRun;
      try {
        await desktopCommand.handler();
        gpuStartRun = join(captureRoot, readdirSync(captureRoot).find((name) => !beforeGpuStart.has(name)));
        for (let waited = 0; !outputLines.slice(linesBeforeGpuStart).some((line) => gpuStartLine.test(line)) && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        execFileHandler = savedGpuHandler;
      }
      assert(outputLines.slice(linesBeforeGpuStart).some((line) => gpuStartLine.test(line)),
        `a gpu.json that cannot be written at start is reported while the capture runs (got ${JSON.stringify(outputLines.slice(linesBeforeGpuStart))})`);
      writeFileSync(join(gpuStartRun, 'frame-00001.png'), image);
      writeFileSync(join(gpuStartRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(JSON.parse(readFileSync(join(gpuStartRun, 'capture.json'), 'utf8')).frameCount === 1, 'the capture still stops and is assembled');

      // LBA-REQ-113: an nvidia-smi that rejects temperature.gpu falls back to the base query, and the Output channel
      // and capture.json say which fields were not sampled and why.
      const savedFallbackHandler = execFileHandler;
      const rejection = 'Field "temperature.gpu" is not a valid field to query.';
      execFileHandler = (file, args) => {
        if (file !== 'nvidia-smi') return savedFallbackHandler(file, args);
        if (args[0] === '--query-gpu=index,name') return { stdout: '0, NVIDIA Test GPU\n' };
        if (args[0].includes('temperature.gpu')) throw new Error(rejection);
        return { stdout: '2026/12/02 18:29:58.813, 7, 400, 9.15\n' };
      };
      try {
        const beforeFallbackRun = new Set(readdirSync(captureRoot));
        await desktopCommand.handler();
        const fallbackRun = join(captureRoot, readdirSync(captureRoot).find((name) => !beforeFallbackRun.has(name)));
        writeFileSync(join(fallbackRun, 'frame-00001.png'), image);
        writeFileSync(join(fallbackRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
        const outputBeforeFallback = outputLines.length;
        await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        const expected = { fields: ['temperature.gpu', 'memory.total'], reason: rejection };
        const gpuLine = outputLines.slice(outputBeforeFallback).find((line) => line.startsWith('GPU series: '));
        assert(gpuLine && JSON.stringify(JSON.parse(gpuLine.slice('GPU series: '.length)).queryFallback) === JSON.stringify(expected),
          `the Output channel's GPU series line names the fields nvidia-smi rejected and why (got ${gpuLine})`);
        const fallbackRecord = JSON.parse(readFileSync(join(fallbackRun, 'capture.json'), 'utf8'));
        assert(fallbackRecord.gpu.available && JSON.stringify(fallbackRecord.gpu.queryFallback) === JSON.stringify(expected) && fallbackRecord.gpu.samples[0].gpus[0].memoryUsedMb === 400 && !('temperatureC' in fallbackRecord.gpu.samples[0].gpus[0]),
          `capture.json keeps the base samples and the fallback (got ${JSON.stringify(fallbackRecord.gpu)})`);
      } finally {
        execFileHandler = savedFallbackHandler;
      }
    } finally {
      delete configStore.labviewPath;
      delete configStore.ffmpegPath;
      delete configStore.desktopCaptureIntervalSeconds;
      restorePlatform();
    }
  }
  {
    const restorePlatform = setPlatform('linux');
    try {
      const before = errorMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.captureDesktop').handler();
      assert(errorMessages.slice(before).some((message) => /desktop capture currently requires Windows/.test(message)), 'standalone desktop capture does not silently select a different platform');
    } finally { restorePlatform(); }
  }

  // LBA-REQ-108 (#3 slice 1): captureStorageRoot holds every run folder, and the storage guard runs before any
  // capture process starts.
  {
    const storageMod = require(join(repoRoot, 'out', 'captureStorage.js'));
    const GiB = 1024 ** 3;
    const gs = join(tmpdir(), 'lba-gs');
    const unset = storageMod.resolveCaptureStorage('  ', gs);
    assert(unset.root === gs && unset.capturesDir === join(gs, 'captures') && unset.configured === false, 'an empty captureStorageRoot keeps captures in the extension global storage');
    const someRoot = join(tmpdir(), 'lba-root');
    const set = storageMod.resolveCaptureStorage(` ${someRoot} `, gs);
    assert(set.root === someRoot && set.capturesDir === join(someRoot, 'captures') && set.configured === true, 'a configured root holds the captures folder');
    let relative = '';
    try { storageMod.resolveCaptureStorage('lba-captures', gs); } catch (error) { relative = error.message; }
    assert(/labviewBenchmarkActor\.captureStorageRoot must be an absolute path/.test(relative), `a relative root is refused (got ${relative})`);
    assert(storageMod.resolveCaptureStorage('D:', gs, win32).root === 'D:\\', 'a bare drive letter is read as that drive\'s root');
    for (const named of ['D:\\lba-captures', 'd:/lba-captures', '\\\\server\\share\\lba', '//server/share/lba', '\\\\?\\D:\\lba']) {
      assert(storageMod.resolveCaptureStorage(named, gs, win32).root === named, `${named} names its drive or share and is accepted on Windows`);
    }
    for (const driveless of ['\\lba-captures', '/lba-captures', '\\\\server']) {
      let message = '';
      try { storageMod.resolveCaptureStorage(driveless, gs, win32); } catch (error) { message = error.message; }
      assert(/captureStorageRoot must name its drive/.test(message) && message.includes('would follow the current drive'), `${driveless} omits the drive and is refused on Windows (got ${message})`);
    }
    assert(/must be an absolute path/.test((() => { try { storageMod.resolveCaptureStorage('D:lba-captures', gs, win32); return ''; } catch (error) { return error.message; } })()), 'a drive-relative path is refused on Windows');
    assert(storageMod.resolveCaptureStorage('/lba-captures', gs, posix).root === '/lba-captures', 'a rooted path is a full path outside Windows');
    assert(storageMod.resolveCaptureStorage(undefined, gs).configured === false, 'an unset captureStorageRoot keeps the global storage');
    for (const bad of [null, 5, false, ['D:\\'], {}]) {
      let message = '';
      try { storageMod.resolveCaptureStorage(bad, gs); } catch (error) { message = error.message; }
      assert(/captureStorageRoot must be a path in quotes/.test(message), `a ${JSON.stringify(bad)} captureStorageRoot is refused instead of falling back to global storage (got ${message})`);
    }
    for (const bad of [-1, '50', Number.NaN, Infinity, null]) {
      let message = '';
      try { storageMod.captureMinFreeBytes(bad); } catch (error) { message = error.message; }
      assert(/captureMinFreeGiB must be a number of GiB, 0 or more/.test(message), `captureMinFreeGiB ${String(bad)} is refused`);
    }
    assert(storageMod.captureMinFreeBytes(0) === 0 && storageMod.captureMinFreeBytes(50) === 50 * GiB, 'captureMinFreeGiB is read in GiB');
    const preflight = (storage, minFreeGiB, fake) => {
      const calls = [];
      const probe = {
        kind: (dir) => { calls.push(['kind', dir]); if (fake.kindError) throw fake.kindError; return fake.kind ?? 'dir'; },
        ensureDir: (dir) => { calls.push(['ensureDir', dir]); },
        probeWrite: (dir) => { calls.push(['probeWrite', dir]); if (fake.writeError) throw fake.writeError; },
        freeBytes: (dir) => { calls.push(['freeBytes', dir]); if (fake.freeError) throw fake.freeError; return fake.free ?? 100 * GiB; },
      };
      try {
        return { check: storageMod.preflightCaptureStorage(storage, minFreeGiB, probe), message: '', ops: calls.map(([op]) => op) };
      } catch (error) {
        return { check: undefined, message: error.message, ops: calls.map(([op]) => op) };
      }
    };
    let result = preflight(set, 50, { kind: 'missing' });
    assert(/does not exist/.test(result.message) && !result.ops.includes('ensureDir') && !result.ops.includes('probeWrite'), 'a missing configured root is refused and never created');
    result = preflight(unset, 50, {});
    assert(result.message === '' && result.ops[0] === 'ensureDir', 'the default global storage is created as before');
    result = preflight(set, 50, { kind: 'other' });
    assert(/is not a directory/.test(result.message) && !result.ops.includes('probeWrite'), 'a file given as the root is refused');
    result = preflight(set, 50, { kindError: Object.assign(new Error('denied'), { code: 'EACCES' }) });
    assert(/cannot be checked \(EACCES\)/.test(result.message) && !/does not exist/.test(result.message) && !result.ops.includes('probeWrite'), `a root that cannot be read is reported with its error, not as missing (got ${result.message})`);
    result = preflight(set, 50, { writeError: Object.assign(new Error('denied'), { code: 'EACCES' }) });
    assert(/is not writable \(EACCES\)/.test(result.message) && !result.ops.includes('freeBytes'), 'an unwritable root is refused');
    result = preflight(set, 50, { free: 49.9 * GiB });
    assert(/has 49\.9 GiB free, less than labviewBenchmarkActor\.captureMinFreeGiB \(50\.0 GiB\)/.test(result.message), `a root below the minimum is refused with both numbers (got ${result.message})`);
    assert(/less than/.test(preflight(set, 50, { free: 50 * GiB - 1 }).message), 'one byte under the minimum is refused');
    result = preflight(set, 50, { free: 50 * GiB });
    assert(result.check && result.check.freeBytes === 50 * GiB && result.check.minFreeBytes === 50 * GiB, 'exactly the minimum is admitted');
    result = preflight(set, 0, { freeError: Object.assign(new Error('statfs unsupported'), { code: 'ENOSYS' }) });
    assert(result.message === '' && result.check.freeBytes === null && result.ops.includes('probeWrite'), `with captureMinFreeGiB 0 a drive that cannot report free space is still admitted after the write check (got ${result.message})`);
    assert(/statfs unsupported/.test(preflight(set, 1, { freeError: new Error('statfs unsupported') }).message), 'with a minimum set, a free-space query that fails refuses the capture');
    result = preflight(set, 0, { free: 0 });
    assert(result.message === '' && result.check.freeBytes === 0, 'with captureMinFreeGiB 0 a full drive is admitted and its free space still reported');
    result = preflight(set, 0, { kind: 'other' });
    assert(/is not a directory/.test(result.message), 'captureMinFreeGiB 0 keeps the directory check');

    const realRoot = mkdtempSync(join(tmpdir(), 'lba-storage-root-'));
    const restorePlatform = setPlatform('win32');
    const gsCaptures = join(gsRoot, 'captures');
    const gsRunsBefore = existsSync(gsCaptures) ? readdirSync(gsCaptures).length : 0;
    try {
      const probe = storageMod.nodeCaptureStorageProbe;
      probe.probeWrite(realRoot);
      assert(readdirSync(realRoot).length === 0, 'the write probe leaves nothing behind');
      assert(probe.freeBytes(realRoot) > 0, 'statfs reports the root\'s free space');
      writeFileSync(join(realRoot, 'not-a-dir'), '');
      assert(probe.kind(realRoot) === 'dir' && probe.kind(join(realRoot, 'not-a-dir')) === 'other' && probe.kind(join(realRoot, 'absent')) === 'missing', 'the probe tells folders, files and missing paths apart');
      let unreadable = '';
      try { probe.kind(join(realRoot, 'bad\0name')); } catch (error) { unreadable = error.code ?? error.message; }
      assert(unreadable !== '' && unreadable !== 'ENOENT', `the probe passes on failures other than a missing path (got ${unreadable})`);
      rmSync(join(realRoot, 'not-a-dir'));

      const desktopCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureDesktop');
      const launchCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch');
      configStore.ffmpegPath = process.execPath;
      configStore.desktopCaptureIntervalSeconds = 60;
      const refused = async (command, pattern, label) => {
        const errorsBefore = errorMessages.length;
        const spawnsBefore = spawnCalls.length;
        await command.handler();
        const errors = errorMessages.slice(errorsBefore);
        assert(errors.some((message) => pattern.test(message)), `${label} (got ${JSON.stringify(errors)})`);
        assert(spawnCalls.length === spawnsBefore, `${label}: no process is started`);
      };
      const unplugged = join(realRoot, 'unplugged');
      configStore.captureStorageRoot = unplugged;
      await refused(desktopCommand, /^Capture Desktop failed: Capture storage root .*unplugged does not exist/, 'a missing root refuses the desktop capture');
      assert(!existsSync(unplugged), 'a missing root is not created');
      configStore.captureStorageRoot = 'relative-captures';
      await refused(desktopCommand, /must be an absolute path/, 'a relative root refuses the desktop capture');
      configStore.captureStorageRoot = realRoot;
      configStore.captureMinFreeGiB = 1e6;
      await refused(desktopCommand, /less than labviewBenchmarkActor\.captureMinFreeGiB \(1000000\.0 GiB\)/, 'a root below captureMinFreeGiB refuses the desktop capture');
      configStore.labviewPath = join(realRoot, 'no-labview', 'LabVIEW.exe');
      await refused(launchCommand, /^Capture LabVIEW Launch failed: .*less than labviewBenchmarkActor\.captureMinFreeGiB/, 'the storage guard runs before LabVIEW is resolved');
      assert(!existsSync(join(realRoot, 'captures')), 'a refused capture leaves no run folder');

      configStore.captureMinFreeGiB = 0;
      const spawnsBefore = spawnCalls.length;
      await desktopCommand.handler();
      const runs = existsSync(join(realRoot, 'captures')) ? readdirSync(join(realRoot, 'captures')) : [];
      assert(runs.length === 1 && /^run-/.test(runs[0]) && spawnCalls.slice(spawnsBefore).some((call) => call.args?.includes('gdigrab')), 'the configured root receives the run folder');
      assert((existsSync(gsCaptures) ? readdirSync(gsCaptures).length : 0) === gsRunsBefore, 'a configured root keeps the run out of global storage');
      const runDir = join(realRoot, 'captures', runs[0]);
      const drsSubscriptions = [];
      try {
        drsDetection = async () => true;
        ext.activate({
          subscriptions: drsSubscriptions, extensionUri: { path: repoRoot, fsPath: repoRoot },
          globalStorageUri: { fsPath: gsRoot }, extension: { packageJSON: {} },
        });
        configStore.captureStorageRoot = join(realRoot, 'changed storage');
        await registered.findLast((command) => command.id === 'labviewBenchmarkActor.reviewEcosystemRequirementsInDIAdem').handler();
        const protectedRequest = drsLaunches.at(-1).request;
        assert(protectedRequest.captureRoots.includes(join(realRoot, 'captures'))
          && protectedRequest.captureDirectories.includes(runDir),
        'a live, incomplete capture remains protected after the capture storage setting changes');
        assert(protectedRequest.captureRoots.includes(join(configStore.captureStorageRoot, 'captures')),
          'the new empty capture storage is protected too');
      } finally {
        for (const subscription of drsSubscriptions) subscription?.dispose?.();
        configStore.captureStorageRoot = realRoot;
        drsDetection = async () => false;
      }
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64');
      const { crc32 } = require('node:zlib');
      for (let offset = 8; offset + 12 <= image.length;) {
        const length = image.readUInt32BE(offset);
        image.writeUInt32BE(crc32(image.subarray(offset + 4, offset + 8 + length)), offset + 8 + length);
        offset += 12 + length;
      }
      writeFileSync(join(runDir, 'frame-00001.png'), image);
      writeFileSync(join(runDir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(existsSync(join(runDir, 'capture.json')), 'a capture under the configured root finalizes in place');
      const pendingInputs = inputQueue.splice(0);
      const clipErrors = errorMessages.length;
      inputQueue.push('');
      try {
        await registered.find((command) => command.id === 'labviewBenchmarkActor.exportClip').handler();
      } finally {
        inputQueue.splice(0);
        inputQueue.push(...pendingInputs);
      }
      assert(errorMessages.slice(clipErrors).some((message) => message.includes(runs[0].slice('run-'.length)) && /has 0 marker\(s\)/.test(message)), 'Export Clip reads the latest capture from the configured root');
    } finally {
      delete configStore.captureStorageRoot;
      delete configStore.labviewPath;
      delete configStore.ffmpegPath;
      delete configStore.desktopCaptureIntervalSeconds;
      configStore.captureMinFreeGiB = 0;
      restorePlatform();
      rmSync(realRoot, { recursive: true, force: true });
    }
  }

  // LBA-REQ-109 (#3 slice 2): ffmpeg streams PNG frames into a RAM ring; the extension writes each frame to the
  // drive, stamped with its time (its arrival unless the frameTime option of LBA-REQ-117 says when ffmpeg grabbed it),
  // and defers (never corrupts) frames when the ring is full.
  {
    const ringMod = require(join(repoRoot, 'out', 'captureRing.js'));
    const platformMod = require(join(repoRoot, 'out', 'capturePlatform.js'));
    const { crc32, deflateSync } = require('node:zlib');
    const MiB = 1024 ** 2;
    const pngChunk = (type, data) => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, 'latin1');
      data.copy(out, 8);
      out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
      return out;
    };
    // A valid grayscale PNG whose pixels depend on `seed`; `text` adds a tEXt chunk before the image data.
    const png = (seed, size = 8, text) => {
      const header = Buffer.alloc(13);
      header.writeUInt32BE(size, 0);
      header.writeUInt32BE(size, 4);
      header[8] = 8;
      const raw = Buffer.alloc(size * (size + 1));
      for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) raw[y * (size + 1) + 1 + x] = (seed * 31 + x * 7 + y * 13) & 0xff;
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', header),
        ...(text ? [pngChunk('tEXt', Buffer.from(text, 'latin1'))] : []),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
    };
    const reads = (buffer, size) => {
      const out = [];
      for (let offset = 0; offset < buffer.length; offset += size) out.push(buffer.subarray(offset, offset + size));
      return out;
    };

    const frames = [png(1), png(2, 8, 'Comment\0IEND inside the text'), png(3, 32)];
    const stream = Buffer.concat(frames);
    for (const size of [1, 7, 13, 64, stream.length]) {
      const splitter = new ringMod.PngStreamSplitter();
      const out = [];
      const formats = [];
      let current = [];
      for (const read of reads(stream, size)) {
        for (const piece of splitter.push(read)) {
          current.push(piece.bytes);
          if (piece.end) { out.push(Buffer.concat(current)); formats.push(piece.format); current = []; }
        }
      }
      assert(out.length === 3 && out.every((frame, i) => frame.equals(frames[i])) && current.length === 0, `the PNG splitter recovers every frame, by chunk length, from ${size}-byte reads`);
      // LBA-REQ-111: the last piece of each frame carries the IHDR fields that put it in a stream.
      assert(JSON.stringify(formats) === JSON.stringify([8, 8, 32].map((side) => ({ width: side, height: side, bitDepth: 8, colourType: 0, interlace: 0 }))),
        `the PNG splitter reads the IHDR of each frame, even across ${size}-byte reads (got ${JSON.stringify(formats)})`);
    }
    let notPng = '';
    try { new ringMod.PngStreamSplitter().push(Buffer.from('[mprr] run\n')); } catch (error) { notPng = error.message; }
    assert(/not a PNG stream \(bad signature at byte 0\)/.test(notPng), `a non-PNG stream is refused (got ${notPng})`);
    let suffixError;
    try { new ringMod.PngStreamSplitter().push(Buffer.concat([frames[0], Buffer.from('[mprr] run\n')])); } catch (error) { suffixError = error; }
    assert(suffixError instanceof ringMod.PngStreamError && suffixError.pieces.length === 1 && suffixError.pieces[0].end && suffixError.pieces[0].bytes.equals(frames[0])
      && new RegExp(`bad signature at byte ${frames[0].length}\\)`).test(suffixError.message),
      `a bad byte after a whole frame in the same read still returns that frame (got ${suffixError?.message})`);
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const [bytes, expected, framesBefore] of [
      [Buffer.concat([signature, pngChunk('tEXt', Buffer.from('x')), png(1).subarray(8)]), '(the first chunk is "tEXt" of 1 bytes, not a 13-byte IHDR, at byte 8)', 0],
      [Buffer.concat([signature, pngChunk('IHDR', Buffer.alloc(12)), png(1).subarray(33)]), '(the first chunk is "IHDR" of 12 bytes, not a 13-byte IHDR, at byte 8)', 0],
      [Buffer.concat([png(1), signature, pngChunk('IDAT', Buffer.alloc(2))]), `(the first chunk is "IDAT" of 2 bytes, not a 13-byte IHDR, at byte ${png(1).length + 8})`, 1],
    ]) {
      let refused;
      try { new ringMod.PngStreamSplitter().push(bytes); } catch (error) { refused = error; }
      assert(refused instanceof ringMod.PngStreamError && refused.message === `ffmpeg output is not a PNG stream ${expected}`
        && refused.pieces.filter((piece) => piece.end).length === framesBefore,
        `a frame that does not start with a 13-byte IHDR is refused, keeping the ${framesBefore} whole frame(s) before it (got ${refused?.message}, ${refused?.pieces?.length} piece(s))`);
    }

    const clock = () => {
      let ticks = 0n;
      return { now: () => { ticks += 833_333n; return { ticks, epochMs: 1_700_000_000_000 + Number(ticks) / 10_000 }; } };
    };
    // A drive whose writes can be held (a stall) or fail; it records what each frame file received.
    const drive = () => {
      const files = new Map();
      let held = false;
      let waiting = null;
      let failure = null;
      return {
        files,
        hold() { held = true; },
        async release() {
          held = false;
          const resume = waiting;
          waiting = null;
          resume?.();
          await new Promise((resolve) => setImmediate(resolve));
        },
        failWith(error) { failure = error; },
        writer: {
          async write(file, data, epochMs) {
            if (held) await new Promise((resolve) => { waiting = resolve; });
            if (failure) throw failure;
            files.set(basename(file), { data: Buffer.from(data), epochMs });
          },
        },
      };
    };
    const ringDir = mkdtempSync(join(tmpdir(), 'lba-ring-'));
    try {
      const sized = [1, 2, 3, 4, 5, 6].map((seed) => png(seed, 10));
      const capacity = Math.ceil(sized[0].length + sized[1].length + sized[2].length / 2);
      const disk = drive();
      const errors = [];
      const ring = new ringMod.CaptureRing(ringDir, capacity, { clock: clock(), writer: disk.writer, onError: (error) => errors.push(error) });
      disk.hold();
      for (const read of reads(Buffer.concat(sized.slice(0, 3)), 5)) ring.write(read);
      const held = ring.stats();
      assert(held.framesReceived === 3 && held.framesDeferred === 1 && held.usedBytes === sized[0].length + sized[1].length,
        `while frame 1 is being written its bytes stay pinned, so frame 3 does not fit and is deferred (got ${JSON.stringify(held)})`);
      await disk.release();
      for (const frame of sized.slice(3)) {
        for (const read of reads(frame, 11)) ring.write(read);
        await new Promise((resolve) => setImmediate(resolve));
      }
      const summary = await ring.finish();
      const written = [1, 2, 4, 5, 6];
      assert(written.every((n) => disk.files.get(`frame-0000${n}.png`)?.data.equals(sized[n - 1])) && !disk.files.has('frame-00003.png'),
        'every frame that fit reaches its own file byte for byte, and the deferred frame has none');
      assert(written.reduce((sum, n) => sum + sized[n - 1].length, 0) > capacity, 'the frames written wrap around the ring');
      const [ringStream, ...packets] = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert(packets.length === 6 && packets.map((p) => p.frameIndex).join() === '1,2,3,4,5,6' && packets.every((p) => p.stream === 0),
        'every frame has a short packet in stream 0, deferred ones included');
      // LBA-REQ-111: the stream header comes first, before the stream's first packet.
      const header10 = { record: 'stream', stream: 0, width: 10, height: 10, bitDepth: 8, colourType: 0, interlace: 0, firstFrameIndex: 1, firstEpochMs: packets[0].epochMs };
      assert(JSON.stringify(ringStream) === JSON.stringify(header10), `frames.jsonl starts with the stream header (got ${JSON.stringify(ringStream)})`);
      assert(packets[2].file === null && packets[2].written === false && packets[2].deferred === 'ring-full' && packets[2].bytes === sized[2].length,
        'the deferred frame keeps its time and size');
      assert(packets.every((p, i) => p.timingTicks64 === String(833_333n * BigInt(i + 1))), 'each packet carries its arrival in 100 ns ticks');
      assert(written.every((n) => disk.files.get(`frame-0000${n}.png`).epochMs === packets[n - 1].epochMs), 'each frame file is stamped with its packet\'s time, here its arrival');
      const ringJson = JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8'));
      assert(ringJson.schema === 'labview-benchmark-actor/capture-ring@1' && summary.framesReceived === 6 && summary.framesWritten === 5
        && summary.framesDeferred === 1 && summary.framesLost === 0 && summary.truncatedTailBytes === 0 && summary.peakUsedBytes <= capacity
        && ringJson.framesWritten === 5 && errors.length === 0, `ring.json reports what happened (got ${JSON.stringify(summary)})`);
      const { record: _record, ...stream10 } = header10;
      assert(JSON.stringify(ringJson.streams) === JSON.stringify([{ ...stream10, framesReceived: 6, framesWritten: 5 }]),
        `ring.json counts the frames of each stream (got ${JSON.stringify(ringJson.streams)})`);

      // The deferred frame leaves a gap in the frame numbers. Assembly keeps every frame after it, at its arrival
      // time, and a clip shows the frame before the gap until the next frame arrived.
      const gapDir = mkdtempSync(join(tmpdir(), 'lba-ring-gap-'));
      try {
        for (const n of written) await ringMod.nodeFrameFileWriter.write(join(gapDir, packets[n - 1].file), sized[n - 1], packets[n - 1].epochMs);
        const gapBuilder = await import(pathToFileURL(join(repoRoot, 'media', 'launch-capture.mjs')).href);
        const gapRecord = ext.assembleCaptureFromDir(gapDir, gapBuilder);
        assert(gapRecord.frames.map((f) => f.image).join() === written.map((n) => packets[n - 1].file).join()
          && gapRecord.frames.map((f) => f.tMs).join() === '0,83,250,333,417',
          `the frames after a deferred frame are assembled in order at their arrival times (got ${JSON.stringify(gapRecord.frames.map((f) => [f.image, f.tMs]))})`);
        const gapClip = require(join(repoRoot, 'out', 'captureClip.js')).planClip(gapRecord, gapDir, { fromFrame: 0, toFrame: 4 });
        assert(gapClip.images.length === 5 && gapClip.durationsMs.slice(0, 4).join() === '83,167,83,84',
          `a clip across the gap holds frame 2 until frame 4 arrived (got ${gapClip.durationsMs.join()})`);
        assert(gapRecord.dualPacket.authoritative === true && gapRecord.dualPacket.frameCount === 5,
          'without frames.jsonl nothing says a frame is missing, so every frame on disk is authoritative');

        // With the ring's frames.jsonl beside the frames, the dual-packet receipt counts the deferred frame's short
        // packet as a missing long payload (mprr: short continuity before long completeness), while frames[] and its
        // positional index stay as they were.
        copyFileSync(join(ringDir, 'frames.jsonl'), join(gapDir, 'frames.jsonl'));
        const { framesWithoutPayload } = require(join(repoRoot, 'out', 'captureAssemble.js'));
        assert(framesWithoutPayload(gapDir).join() === '3', `frames.jsonl names frame 3 as the one without a PNG (got ${framesWithoutPayload(gapDir).join()})`);
        const ringRecord = ext.assembleCaptureFromDir(gapDir, gapBuilder);
        const receipt = ringRecord.dualPacket;
        assert(ringRecord.frameCount === 5 && ringRecord.frames.map((f) => f.index).join() === '0,1,2,3,4'
          && ringRecord.frames.map((f) => f.tMs).join() === '0,83,250,333,417',
          `frames[] still holds the five frames with an image at their positions (got ${JSON.stringify(ringRecord.frames.map((f) => [f.index, f.tMs]))})`);
        assert(receipt.authoritative === false && receipt.outcome === 'degraded-long-deferred' && receipt.frameCount === 6 && receipt.authoritativeFrames === 5
          && receipt.frames.map((f) => f.frameIndex).join() === '0,1,2,3,4,5'
          && receipt.frames[2].longBytes === 0 && receipt.frames[2].driftClass === 'missing-long-payload'
          && receipt.frames[3].longBytes === sized[3].length && receipt.frames[3].outcome === 'authoritative',
          `the receipt covers all six short packets and marks frame 3 missing (got ${JSON.stringify(receipt)})`);
        writeFileSync(join(gapDir, 'frames.jsonl'), [
          '{"record":"stream","stream":0}',
          '{"frameIndex":1,"file":"frame-00001.png","written":true}',
          '',
          '{"frameIndex":2,"file":null,"written":false,"deferred":"drain-failed"}',
          '{"frameIndex":0,"file":null}',
          '{"frameIndex":7,"file":nu',
        ].join('\n'));
        assert(framesWithoutPayload(gapDir).join() === '2',
          `only whole short packets of numbered frames without a PNG count; headers, written frames and a cut-off tail do not (got ${framesWithoutPayload(gapDir).join()})`);
      } finally {
        rmSync(gapDir, { recursive: true, force: true });
      }

      const failing = drive();
      const failures = [];
      const broken = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: failing.writer, onError: (error) => failures.push(error) });
      failing.failWith(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }));
      broken.write(Buffer.concat([sized[0], sized[1].subarray(0, 20)]));
      let failed = '';
      try { await broken.finish(); } catch (error) { failed = error.message; }
      assert(/failed after 0 frame\(s\): EIO: i\/o error, write; 1 frame\(s\) held in RAM were not written; ffmpeg output ended 20 byte\(s\) into frame 2, so that frame is missing$/.test(failed) && failures.length === 1,
        `a drive that fails is reported once and at stop, beside the frame the stream cut off (got ${failed})`);
      const lost = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const brokenJson = JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8'));
      assert(lost.length === 2 && lost[0].record === 'stream' && lost[1].deferred === 'drain-failed' && brokenJson.framesLost === 1 && brokenJson.truncatedTailBytes === 20,
        'the unwritten frame and the partial frame at stop are both recorded');

      // A stream that ends inside a frame fails the stop, because that frame is missing; the frames before it are kept.
      const cutDrive = drive();
      const cutErrors = [];
      const cut = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: cutDrive.writer, onError: (error) => cutErrors.push(error) });
      cut.write(Buffer.concat([sized[0], sized[1].subarray(0, 20)]));
      let cutOff = '';
      try { await cut.finish(); } catch (error) { cutOff = error.message; }
      const cutPackets = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const cutJson = JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8'));
      assert(cutOff === 'ffmpeg output ended 20 byte(s) into frame 2, so that frame is missing' && cutErrors.length === 0,
        `a stream that ends inside a frame fails the stop (got ${cutOff})`);
      assert(cutPackets.length === 2 && cutPackets[0].record === 'stream' && cutPackets[1].written && cutDrive.files.get('frame-00001.png')?.data.equals(sized[0])
        && cutJson.framesWritten === 1 && cutJson.truncatedTailBytes === 20, 'the frame before the cut is written and the cut bytes are counted');
      // A stream refused inside a frame names that cause only.
      const refused = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: drive().writer });
      refused.write(sized[1].subarray(0, 33));
      refused.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x44, 0x41, 0x54]));
      let refusedMessage = '';
      try { await refused.finish(); } catch (error) { refusedMessage = error.message; }
      assert(/^The capture stopped taking frames after 0 frame\(s\): ffmpeg output is not a PNG stream \(chunk length 4294967295 at byte 33\)$/.test(refusedMessage)
        && JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8')).truncatedTailBytes === 33,
        `a stream refused inside a frame is not also reported as cut off (got ${refusedMessage})`);

      const garbage = [];
      const confused = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: drive().writer, onError: (error) => garbage.push(error) });
      confused.write(Buffer.from('[mprr] run\n'));
      confused.write(sized[0]);
      let garbled = '';
      try { await confused.finish(); } catch (error) { garbled = error.message; }
      assert(garbage.length === 1 && /not a PNG stream/.test(garbled), 'a non-PNG stream stops the ring and fails the stop');

      // A malformed suffix stops the intake only: the frames before it are kept whatever the read boundaries,
      // and frames already in RAM still reach the drive.
      for (const [label, split] of [['one read', false], ['separate reads', true]]) {
        const slow = drive();
        const suffixErrors = [];
        const tail = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: slow.writer, onError: (error) => suffixErrors.push(error) });
        slow.hold();
        const bytes = [sized[0], sized[1], Buffer.from('[mprr] run\n')];
        if (split) for (const read of bytes) tail.write(read);
        else tail.write(Buffer.concat(bytes));
        tail.write(sized[2]);
        await slow.release();
        let stopped = '';
        try { await tail.finish(); } catch (error) { stopped = error.message; }
        const kept = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
        assert(/^The capture stopped taking frames after 2 frame\(s\): ffmpeg output is not a PNG stream \(bad signature/.test(stopped) && suffixErrors.length === 1,
          `${label}: a malformed suffix fails the stop after the frames before it (got ${stopped})`);
        assert(kept.length === 3 && kept[0].record === 'stream' && kept.slice(1).every((p) => p.written) && slow.files.get('frame-00001.png')?.data.equals(sized[0]) && slow.files.get('frame-00002.png')?.data.equals(sized[1]),
          `${label}: the frames before the malformed bytes are written and recorded (got ${JSON.stringify(kept)})`);
      }

      // frames.jsonl grows while the capture runs, so RAM holds only the packets behind a frame still being written.
      const live = drive();
      rmSync(join(ringDir, 'frames.jsonl'), { force: true });
      const streaming = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: live.writer });
      for (const frame of sized.slice(0, 2)) streaming.write(frame);
      let onDisk = [];
      // The appended lines can be read before appendFile's promise settles and the ring counts them as written.
      for (let tries = 0; tries < 400 && (onDisk.length < 3 || streaming.stats().packetsWaiting > 0); tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        onDisk = existsSync(join(ringDir, 'frames.jsonl')) ? readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
      }
      assert(onDisk.map((r) => (r.record === 'stream' ? 'stream' : r.frameIndex)).join() === 'stream,1,2' && streaming.stats().packetsWaiting === 0,
        `written frames reach frames.jsonl, after their stream header, before stop (got ${JSON.stringify(onDisk)}, ${streaming.stats().packetsWaiting} waiting)`);
      await streaming.finish();

      // A drive that stops keeping up cannot grow RAM: at the metadata budget the ring stops taking frames.
      const stalled = drive();
      const budgetErrors = [];
      const bounded = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: stalled.writer, metadataBudget: 3, onError: (error) => budgetErrors.push(error) });
      stalled.hold();
      for (const frame of sized.slice(0, 5)) bounded.write(frame);
      const full = bounded.stats();
      assert(full.framesReceived === 3 && full.packetsWaiting === 3 && budgetErrors.length === 1 && /3 short packets are waiting in RAM for frames\.jsonl \(budget 3\)/.test(budgetErrors[0].message),
        `the third waiting packet stops the intake (got ${JSON.stringify(full)}, ${budgetErrors[0]?.message})`);
      await stalled.release();
      let exhausted = '';
      try { await bounded.finish(); } catch (error) { exhausted = error.message; }
      const budgeted = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert(/^The capture stopped taking frames after 3 frame\(s\): 3 short packets are waiting/.test(exhausted) && budgeted.map((p) => (p.record === 'stream' ? 'stream' : p.frameIndex)).join() === 'stream,1,2,3',
        `a used-up budget fails the stop and keeps the packets it held (got ${exhausted})`);
      // The packets in a frames.jsonl append that has not completed still count against the budget.
      const appending = drive();
      let releaseAppend;
      const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
      let appends = 0;
      const slowLog = new ringMod.CaptureRing(ringDir, 4096, {
        clock: clock(), writer: appending.writer, metadataBudget: 3, onError: () => {},
        openLog: async () => ({ async appendFile() { appends += 1; if (appends === 1) await appendGate; }, async close() {} }),
      });
      const settled = async (count) => { for (let tries = 0; tries < 400 && slowLog.stats().framesWritten < Math.min(count, slowLog.stats().framesReceived); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
      for (const [n, frame] of sized.slice(0, 5).entries()) {
        slowLog.write(frame);
        await settled(n + 1);
      }
      const inFlight = slowLog.stats();
      assert(inFlight.framesReceived === 3 && inFlight.packetsWaiting === 3, `a stalled append keeps its packets counted (got ${JSON.stringify(inFlight)})`);
      releaseAppend();
      try { await slowLog.finish(); } catch { /* the used-up budget fails the stop */ }

      assert(ringMod.captureMetadataBudget(16 * MiB) === 16384 && ringMod.captureMetadataBudget(8192 * MiB) === 2 * MiB,
        'the default budget is one packet per 4 KiB of ring, and at least 16384');

      // Each picture format's stream stays in RAM until Stop: the first frame of a format past the limit stops the
      // intake, is not taken, and the frames before it, of formats already taken, still reach the drive.
      const formats = drive();
      const formatErrors = [];
      const capped = new ringMod.CaptureRing(ringDir, 4096, { clock: clock(), writer: formats.writer, maxStreams: 2, onError: (error) => formatErrors.push(error) });
      for (const frame of [png(1, 8), png(2, 10), png(3, 8), png(4, 12), png(5, 8)]) capped.write(frame);
      // Finish puts the ring's head back at the frame start anyway: the refused frame's bytes must be gone before it.
      for (let tries = 0; tries < 400 && capped.stats().framesWritten < 3; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const usedAfterRefusal = capped.stats().usedBytes;
      let tooMany = '';
      try { await capped.finish(); } catch (error) { tooMany = error.message; }
      const cappedLog = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const cappedSummary = JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8'));
      assert(tooMany === 'The capture stopped taking frames after 3 frame(s): frame 4 is 12x12 in a new picture format, and a capture takes at most 2 formats, each kept in RAM until Stop'
        && formatErrors.length === 1 && formatErrors[0].message === tooMany.replace(/^.*?: /, ''),
        `a frame of one format more stops the intake (got ${tooMany}, ${formatErrors.map((e) => e.message)})`);
      assert(cappedLog.map((p) => (p.record === 'stream' ? `stream${p.stream}` : `${p.frameIndex}${p.written ? '' : '?'}`)).join() === 'stream0,1,stream1,2,3'
        && [...formats.files.keys()].sort().join() === 'frame-00001.png,frame-00002.png,frame-00003.png'
        && cappedSummary.framesReceived === 3 && cappedSummary.truncatedTailBytes === 0 && cappedSummary.streams.map((s) => s.width).join() === '8,10'
        && usedAfterRefusal === 0,
        `the frames of the formats taken are written, and the refused one leaves no packet, file, stream or byte in the ring (got ${JSON.stringify(cappedLog)}, ${JSON.stringify(cappedSummary.streams)}, ${usedAfterRefusal} bytes used)`);

      // Stop finishes the ring only after the recorder has closed: ask, then kill, then SIGKILL, then fail.
      const recorderThat = (closesOn) => {
        let close;
        const closed = new Promise((resolve) => { close = resolve; });
        const kills = [];
        if (closesOn === 'ask') close();
        return { closed, kills, kill(signal) { kills.push(signal ?? 'TERM'); if ((closesOn === 'kill' && kills.length === 1) || (closesOn === 'SIGKILL' && signal === 'SIGKILL')) close(); return true; } };
      };
      for (const [closesOn, expected, kills] of [['ask', 'quit', ''], ['kill', 'killed', 'TERM'], ['SIGKILL', 'killed', 'TERM,SIGKILL']]) {
        const recorder = recorderThat(closesOn);
        const outcome = await ringMod.stopRecorder(recorder, recorder.closed, 5);
        assert(outcome === expected && recorder.kills.join() === kills, `a recorder that closes on ${closesOn} is ${expected} (got ${outcome}, kills ${recorder.kills.join()})`);
      }
      const stuck = recorderThat('never');
      let neverClosed = '';
      try { await ringMod.stopRecorder(stuck, stuck.closed, 5); } catch (error) { neverClosed = error.message; }
      assert(/did not close within 0\.015 s of Stop, even when killed/.test(neverClosed) && stuck.kills.join() === 'TERM,SIGKILL',
        `a recorder that never closes fails the stop (got ${neverClosed})`);
      assert(ringMod.recorderExitFailure('ffmpeg', { code: 0, signal: null }, 'quit') === undefined
        && ringMod.recorderExitFailure('the GNOME Shell recorder', { code: 1, signal: null }, 'quit', false) === undefined
        && /^ffmpeg ended with signal SIGSEGV instead of quitting when Stop asked, so the recording is incomplete$/.test(ringMod.recorderExitFailure('ffmpeg', { code: null, signal: 'SIGSEGV', stderrTail: ' \n' }, 'quit')?.message ?? ''),
        'only a recorder that quits with exit code 0 when asked ended as asked; the GNOME recorder\'s exit code is not checked');
      for (const [name, checkExit] of [['ffmpeg', true], ['the GNOME Shell recorder', false]]) {
        const killedFailure = ringMod.recorderExitFailure(name, { code: null, signal: 'SIGTERM' }, 'killed', checkExit)?.message ?? '';
        assert(killedFailure === `${name} did not quit within 4 s of Stop and was killed, so the frames it had not sent yet are missing`,
          `a recorder that Stop had to kill fails the stop once, as a kill (got ${killedFailure})`);
      }

      // LBA-REQ-117 (#19): with the frameTime option, asked once per frame in order with the frame's arrival, each frame's
      // time is the one it returns (when ffmpeg grabbed the frame): the packet, its stream's header, the frame file's
      // mtime and what onFrameWritten hands to TDMS follow it, while timingTicks64 stays the arrival. A time that is not
      // a number, or a frameTime that throws, leaves that frame at its arrival.
      const timedDisk = drive();
      const asked = [];
      const offered = [];
      const grabbed = (frameIndex) => 1_600_000_000_000 + frameIndex * 100.25;
      rmSync(join(ringDir, 'frames.jsonl'), { force: true });
      const timed = new ringMod.CaptureRing(ringDir, 4096, {
        clock: clock(),
        writer: timedDisk.writer,
        frameTime: (frameIndex, arrivalEpochMs) => {
          asked.push([frameIndex, arrivalEpochMs]);
          if (frameIndex === 4) return Number.NaN;
          if (frameIndex === 5) throw new Error('no grab time');
          return grabbed(frameIndex);
        },
        onFrameWritten: (packet, _bytes, header) => offered.push([packet.frameIndex, packet.epochMs, header.firstEpochMs]),
      });
      for (const frame of [sized[0], sized[1], png(7, 12), sized[3], sized[4]]) timed.write(frame);
      await timed.finish();
      const arrivedAt = (n) => 1_700_000_000_000 + Number(833_333n * BigInt(n)) / 10_000;
      const frameTimes = [grabbed(1), grabbed(2), grabbed(3), arrivedAt(4), arrivedAt(5)];
      const timedRecords = readFileSync(join(ringDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const timedPackets = timedRecords.filter((r) => r.record !== 'stream');
      assert(JSON.stringify(asked) === JSON.stringify([1, 2, 3, 4, 5].map((n) => [n, arrivedAt(n)])),
        `frameTime is asked once per frame, in order, with the frame's arrival (got ${JSON.stringify(asked)})`);
      assert(JSON.stringify(timedPackets.map((p) => p.epochMs)) === JSON.stringify(frameTimes)
        && timedPackets.every((p, i) => p.timingTicks64 === String(833_333n * BigInt(i + 1))),
        `each packet carries the frame's time, and its arrival in 100 ns ticks (got ${JSON.stringify(timedPackets)})`);
      assert(JSON.stringify(timedRecords.filter((r) => r.record === 'stream').map((h) => [h.stream, h.firstFrameIndex, h.firstEpochMs])) === JSON.stringify([[0, 1, grabbed(1)], [1, 3, grabbed(3)]])
        && JSON.stringify(JSON.parse(readFileSync(join(ringDir, 'ring.json'), 'utf8')).streams.map((s) => s.firstEpochMs)) === JSON.stringify([grabbed(1), grabbed(3)]),
        `each stream starts at its first frame's time (got ${JSON.stringify(timedRecords.filter((r) => r.record === 'stream'))})`);
      assert([1, 2, 3, 4, 5].every((n) => timedDisk.files.get(`frame-0000${n}.png`)?.epochMs === frameTimes[n - 1]),
        'each frame file is stamped with the frame\'s time');
      assert(JSON.stringify(offered) === JSON.stringify([1, 2, 3, 4, 5].map((n) => [n, frameTimes[n - 1], n === 3 ? grabbed(3) : grabbed(1)])),
        `onFrameWritten, which feeds TDMS, gets each frame at its time (got ${JSON.stringify(offered)})`);

      const frameFile = join(ringDir, 'frame-00001.png');
      await ringMod.nodeFrameFileWriter.write(frameFile, sized[0], 1_700_000_123_456.5);
      assert(readFileSync(frameFile).equals(sized[0]) && !existsSync(`${frameFile}.tmp`), 'the drive writer leaves the whole frame and no temporary file');
      assert(Math.abs(statSync(frameFile).mtimeMs - 1_700_000_123_456.5) < 1, `the frame file's mtime is the frame's time it is given (got ${statSync(frameFile).mtimeMs})`);
    } finally {
      rmSync(ringDir, { recursive: true, force: true });
    }

    for (const bad of [15, 8193, 256.5, '256', null]) {
      let message = '';
      try { ringMod.captureRingBytes(bad); } catch (error) { message = error.message; }
      assert(/captureRingMiB must be a whole number of MiB from 16 through 8192/.test(message), `captureRingMiB ${String(bad)} is refused`);
    }
    assert(ringMod.captureRingBytes(256) === 256 * MiB, 'captureRingMiB is read in MiB');
    ringMod.admitCaptureRing(256 * MiB, 512 * MiB);
    let tight = '';
    try { ringMod.admitCaptureRing(256 * MiB, 511 * MiB); } catch (error) { tight = error.message; }
    assert(/needs 256 MiB of RAM plus the same again as headroom, but only 511 MiB is free/.test(tight), `a ring that would leave less than its own size free is refused (got ${tight})`);
    assert(JSON.stringify(platformMod.ffmpegPipeCaptureArgsForPlatform('win32', {}, undefined, 60))
      === JSON.stringify(['-y', '-f', 'gdigrab', '-framerate', '1/60', '-i', 'desktop', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1']),
      'the capture argv streams PNG frames to stdout instead of naming files');

    const root = mkdtempSync(join(tmpdir(), 'lba-ring-root-'));
    const os = require('node:os');
    const realFreemem = os.freemem;
    const restorePlatform = setPlatform('win32');
    try {
      const desktopCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureDesktop');
      configStore.ffmpegPath = process.execPath;
      configStore.desktopCaptureIntervalSeconds = 60;
      configStore.captureStorageRoot = root;
      for (const [setting, freeBytes, pattern, tdms] of [
        [8, 64 * 1024 * MiB, /^Capture Desktop failed: labviewBenchmarkActor\.captureRingMiB must be a whole number/],
        [256, 300 * MiB, /^Capture Desktop failed: The capture ring needs 256 MiB of RAM plus the same again as headroom and 256 MiB for TDMS, but only 300 MiB is free\. Lower labviewBenchmarkActor\.captureRingMiB, turn off labviewBenchmarkActor\.captureTdms or close other programs\.$/],
        [128, 300 * MiB, /^Capture Desktop failed: The capture ring needs 128 MiB of RAM plus the same again as headroom and 256 MiB for TDMS, but only 300 MiB is free/],
        [256, 300 * MiB, /^Capture Desktop failed: The capture ring needs 256 MiB of RAM plus the same again as headroom, but only 300 MiB is free\. Lower labviewBenchmarkActor\.captureRingMiB or close other programs\.$/, false],
      ]) {
        configStore.captureRingMiB = setting;
        if (tdms !== undefined) configStore.captureTdms = tdms;
        os.freemem = () => freeBytes;
        const errorsBefore = errorMessages.length;
        const spawnsBefore = spawnCalls.length;
        await desktopCommand.handler();
        delete configStore.captureTdms;
        assert(errorMessages.slice(errorsBefore).some((message) => pattern.test(message)), `captureRingMiB ${setting} with ${freeBytes / MiB} MiB free is refused (got ${JSON.stringify(errorMessages.slice(errorsBefore))})`);
        assert(spawnCalls.length === spawnsBefore && !existsSync(join(root, 'captures')), 'a refused ring starts nothing and creates no run folder');
      }
      os.freemem = realFreemem;
      configStore.captureRingMiB = 16;

      const piped = [png(7, 16), png(8, 24)];
      pipeChunks = reads(Buffer.concat(piped), 9);
      const spawnsBefore = spawnCalls.length;
      const realTimezoneOffset = Date.prototype.getTimezoneOffset;
      try {
        Date.prototype.getTimezoneOffset = () => -345;
        await desktopCommand.handler();
      } finally {
        Date.prototype.getTimezoneOffset = realTimezoneOffset;
      }
      pipeChunks = [];
      const recorder = spawnCalls.slice(spawnsBefore).find((call) => call.args?.includes('gdigrab'));
      assert(recorder && recorder.args.slice(-9).join(' ') === '-i desktop -vsync passthrough -f image2pipe -c:v png pipe:1' && recorder.opts.stdio[1] === 'pipe',
        `Capture Desktop reads PNG frames from ffmpeg stdout, without duplicates (got ${recorder?.args.join(' ')})`);
      const runDir = join(root, 'captures', readdirSync(join(root, 'captures'))[0]);
      writeFileSync(join(runDir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      try {
        Date.prototype.getTimezoneOffset = () => -300;
        await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      } finally {
        Date.prototype.getTimezoneOffset = realTimezoneOffset;
      }
      const streamed = (n) => existsSync(join(runDir, `frame-0000${n}.png`)) && readFileSync(join(runDir, `frame-0000${n}.png`)).equals(piped[n - 1]);
      assert(streamed(1) && streamed(2), 'stopping waits for the ring to write every streamed frame to the drive');
      const records = readFileSync(join(runDir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert(records.map((r) => (r.record === 'stream' ? `stream ${r.width}x${r.height}` : r.frameIndex)).join() === 'stream 16x16,1,stream 24x24,2',
        `a frame of a new size opens a new stream, announced before its first packet (got ${JSON.stringify(records)})`);
      const packets = records.filter((r) => r.record !== 'stream');
      const record = JSON.parse(readFileSync(join(runDir, 'capture.json'), 'utf8'));
      const ringJson = JSON.parse(readFileSync(join(runDir, 'ring.json'), 'utf8'));
      assert(record.frameCount === 2 && ringJson.ringBytes === 16 * MiB && ringJson.framesWritten === 2 && packets.length === 2, 'the capture assembles the frames the ring wrote');
      assert(packets.every((packet) => Math.abs(statSync(join(runDir, packet.file)).mtimeMs - packet.epochMs) < 1), 'each streamed frame carries its packet\'s time as its mtime');
      // LBA-REQ-117: this ffmpeg (node) prints no metadata filter help, so it has not said it can list grab times: the
      // frames are timed by their arrival, and capture-meta.json says so and why.
      const desktopMeta = JSON.parse(readFileSync(join(runDir, 'capture-meta.json'), 'utf8'));
      assert(desktopMeta.utcOffsetMinutes === 345 && desktopMeta.stopUtcOffsetMinutes === 300
        && record.meta?.utcOffsetMinutes === 345 && record.meta?.stopUtcOffsetMinutes === 300,
      'T-141: Start and Stop independently observe the capture clock and assembly preserves both, including a change');
      const unanswered = 'ffmpeg did not say whether it can list the time it grabs each frame (-hide_banner -h filter=metadata printed nothing within 5 s)';
      assert(desktopMeta.frameClock === 'arrival' && desktopMeta.frameClockReason === unanswered && record.meta?.frameClock === 'arrival'
        && record.meta?.frameClockReason === unanswered && !recorder.args.includes('-copyts'),
        `a desktop capture records that its frames are timed by their arrival, and that ffmpeg did not answer (got ${JSON.stringify(desktopMeta)})`);

      // An ffmpeg that fails after sending frames fails the stop with its exit code and stderr, after its frames are on the drive.
      const runsBefore = readdirSync(join(root, 'captures'));
      pipeChunks = reads(Buffer.concat(piped), 9);
      pipeExit = { code: 1, stderr: [Buffer.from('[gdigrab @ 0x1] Failed to capture image (error 6)\n')] };
      await desktopCommand.handler();
      pipeChunks = [];
      const failedDir = join(root, 'captures', readdirSync(join(root, 'captures')).find((name) => !runsBefore.includes(name)));
      const errorsBeforeStop = errorMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      pipeExit = { code: 0, stderr: [] };
      const stopErrors = errorMessages.slice(errorsBeforeStop);
      assert(stopErrors.some((message) => /ffmpeg ended with exit code 1 instead of quitting when Stop asked, so the recording is incomplete \(ffmpeg said: \[gdigrab @ 0x1\] Failed to capture image \(error 6\)\)/.test(message)),
        `a failed ffmpeg fails the stop with its exit code and stderr (got ${JSON.stringify(stopErrors)})`);
      assert(readFileSync(join(failedDir, 'frame-00002.png')).equals(piped[1]) && JSON.parse(readFileSync(join(failedDir, 'ring.json'), 'utf8')).framesWritten === 2
        && !existsSync(join(failedDir, 'capture.json')), 'the frames a failed ffmpeg sent reach the drive, and no capture is assembled from them');

      // An ffmpeg that ignores the ask is killed after 4 s, and that fails the stop too, because the frames it had not
      // sent yet are missing; the frames it did send still reach the drive.
      const runsBeforeKill = readdirSync(join(root, 'captures'));
      pipeChunks = reads(Buffer.concat(piped), 9);
      pipeExit = { code: 0, stderr: [Buffer.from('[gdigrab @ 0x2] still grabbing\n')], ignoresQuit: true };
      const spawnsBeforeKill = spawnCalls.length;
      await desktopCommand.handler();
      pipeChunks = [];
      const killedRecorder = spawnCalls.slice(spawnsBeforeKill).find((call) => call.args?.includes('gdigrab'));
      const killedDir = join(root, 'captures', readdirSync(join(root, 'captures')).find((name) => !runsBeforeKill.includes(name)));
      const errorsBeforeKill = errorMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      pipeExit = { code: 0, stderr: [] };
      const killErrors = errorMessages.slice(errorsBeforeKill);
      assert(killedRecorder?.proc.killed === true
        && killErrors.some((message) => /ffmpeg did not quit within 4 s of Stop and was killed, so the frames it had not sent yet are missing \(ffmpeg said: \[gdigrab @ 0x2\] still grabbing\)/.test(message)),
        `an ffmpeg that Stop had to kill fails the stop (got ${JSON.stringify(killErrors)})`);
      assert(readFileSync(join(killedDir, 'frame-00002.png')).equals(piped[1]) && JSON.parse(readFileSync(join(killedDir, 'ring.json'), 'utf8')).framesWritten === 2
        && !existsSync(join(killedDir, 'capture.json')), 'the frames a killed ffmpeg sent reach the drive, and no capture is assembled from them');

      // An ffmpeg that quits when asked but whose output ends inside a frame fails the stop too: that frame is missing.
      const runsBeforeCut = readdirSync(join(root, 'captures'));
      pipeChunks = reads(Buffer.concat([piped[0], piped[1].subarray(0, 20)]), 9);
      await desktopCommand.handler();
      pipeChunks = [];
      const cutDir = join(root, 'captures', readdirSync(join(root, 'captures')).find((name) => !runsBeforeCut.includes(name)));
      const errorsBeforeCut = errorMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      const cutStopErrors = errorMessages.slice(errorsBeforeCut);
      const cutRing = JSON.parse(readFileSync(join(cutDir, 'ring.json'), 'utf8'));
      assert(cutStopErrors.some((message) => /ffmpeg output ended 20 byte\(s\) into frame 2, so that frame is missing/.test(message)),
        `an ffmpeg output that ends inside a frame fails the stop (got ${JSON.stringify(cutStopErrors)})`);
      assert(readFileSync(join(cutDir, 'frame-00001.png')).equals(piped[0]) && !existsSync(join(cutDir, 'frame-00002.png'))
        && cutRing.framesWritten === 1 && cutRing.truncatedTailBytes === 20 && !existsSync(join(cutDir, 'capture.json')),
        'the frame before the cut reaches the drive, and no capture is assembled from them');

      // LBA-REQ-110/111: TDMS is on by default; the first frame of each second of each stream becomes a TDMS image in
      // that stream's series, for Measurement Data Viewer.
      const tdmsJson = JSON.parse(readFileSync(join(runDir, 'tdms.json'), 'utf8'));
      const tdmsDir = join(runDir, 'tdms', 'stream-0-16x16');
      const tdmsIndex = JSON.parse(readFileSync(join(tdmsDir, 'index.json'), 'utf8'));
      assert(tdmsJson.schema === 'labview-benchmark-actor/capture-tdms@1' && tdmsJson.framesOffered === 2 && tdmsJson.framesWritten === 2
        && tdmsJson.stopped === null && tdmsIndex.Frames.length === 1
        && JSON.stringify(tdmsJson.streams.map((s) => [s.stream, s.width, s.height, s.frames])) === '[[0,16,16,1],[1,24,24,1]]',
      `each stream writes its first frame as TDMS, in a series of its own (got ${JSON.stringify(tdmsJson)})`);
      assert(tdmsIndex.Frames[0].CaptureMs === Math.floor(packets[0].epochMs) && tdmsIndex.Frames[0].Width === 16 && tdmsIndex.Frames[0].Height === 16
        && statSync(join(tdmsDir, 'images-00001.tdms')).size === tdmsIndex.Splits[0].ByteSize, 'the TDMS image is the first frame, at the frame\'s time');
      for (const [n, size] of [[0, 16], [1, 24]]) {
        const line = `TDMS: review ${join(runDir, 'tdms', `stream-${n}-${size}x${size}`, 'images-00001.tdms')} (stream ${n}, ${size}x${size}) in Measurement Data Viewer (VS Code extension wovalab.tdms-viewer).`;
        assert(outputLines.includes(line), `the Output channel names the split of stream ${n} to open in Measurement Data Viewer (got ${JSON.stringify(outputLines.filter((l) => l.startsWith('TDMS')))})`);
      }

      const runs = () => new Set(readdirSync(join(root, 'captures')));
      const capture = async (chunks, { stop = true } = {}) => {
        const before = runs();
        pipeChunks = chunks;
        await desktopCommand.handler();
        pipeChunks = [];
        const dir = join(root, 'captures', [...runs()].find((name) => !before.has(name)));
        if (stop) {
          writeFileSync(join(dir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        }
        return dir;
      };

      configStore.captureTdms = false;
      const off = await capture(reads(Buffer.concat(piped), 9));
      delete configStore.captureTdms;
      assert(existsSync(join(off, 'frame-00002.png')) && !existsSync(join(off, 'tdms')) && !existsSync(join(off, 'tdms.json')),
        'with labviewBenchmarkActor.captureTdms off, the capture writes PNG frames only');
      const offStatus = JSON.parse(readFileSync(join(off, 'capture-status.json'), 'utf8'));
      assert(offStatus.state === 'stopped' && !('tdms' in offStatus), `LBA-REQ-128: a capture without TDMS has no tdms in its status (got ${JSON.stringify(offStatus)})`);

      // LBA-REQ-112 (#8): Capture LabVIEW Launch takes as many frames as the host ingests, up to captureMaxFps
      // (default 12, at least 1 with no upper limit, fractions allowed), and ffmpeg writes only the frames it grabbed.
      {
        const launchCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch');
        configStore.labviewPath = process.execPath;
        for (const bad of [0.99, 0, '12', true]) {
          configStore.captureMaxFps = bad;
          const errorsBefore = errorMessages.length;
          const spawnsBefore = spawnCalls.length;
          const runsBefore = runs().size;
          await launchCommand.handler();
          assert(errorMessages.slice(errorsBefore).some((message) => /^Capture LabVIEW Launch failed: labviewBenchmarkActor\.captureMaxFps must be a number of frames per second of at least 1, such as 12, 12\.5 or 1\.3$/.test(message)),
            `captureMaxFps ${JSON.stringify(bad)} is refused (got ${JSON.stringify(errorMessages.slice(errorsBefore))})`);
          assert(spawnCalls.length === spawnsBefore && runs().size === runsBefore, `captureMaxFps ${JSON.stringify(bad)} starts nothing and makes no run folder`);
        }
        const launch = async (maxFps, versionText) => {
          if (maxFps === undefined) delete configStore.captureMaxFps; else configStore.captureMaxFps = maxFps;
          spawnSyncHandler = (command, args, options) => (args?.[0] === '-version' ? { stdout: versionText, stderr: '', status: 0 } : realChildProcess.spawnSync(command, args, options));
          const before = runs();
          const spawnsBefore = spawnCalls.length;
          const linesBefore = outputLines.length;
          const infoBefore = infoMessages.length;
          pipeChunks = [png(9, 16), png(10, 16)];
          try {
            await launchCommand.handler();
          } finally {
            pipeChunks = [];
            spawnSyncHandler = (...args) => realChildProcess.spawnSync(...args);
          }
          const dir = join(root, 'captures', [...runs()].find((name) => !before.has(name)));
          writeFileSync(join(dir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
          return {
            args: spawnCalls.slice(spawnsBefore).find((call) => call.args?.includes('gdigrab'))?.args.join(' '),
            meta: JSON.parse(readFileSync(join(dir, 'capture-meta.json'), 'utf8')),
            record: JSON.parse(readFileSync(join(dir, 'capture.json'), 'utf8')),
            lines: outputLines.slice(linesBefore),
            info: infoMessages.slice(infoBefore),
          };
        };
        const modern = await launch(12.5, 'ffmpeg version 8.1.2-full_build-www.gyan.dev Copyright (c) 2000-2025 the FFmpeg developers\n');
        assert(modern.args === '-y -f gdigrab -framerate 12.5 -i desktop -fps_mode passthrough -f image2pipe -c:v png pipe:1',
          `ffmpeg 8.1 grabs at the maximum and writes only the frames it grabbed (got ${modern.args})`);
        assert(modern.meta.framesPerSecond === 12.5 && modern.record.fps === 12.5 && modern.record.frameCount === 2, 'capture-meta.json and capture.json record the maximum');
        assert(modern.lines.some((line) => /^capture started: .+ \(ffmpeg-gdigrab up to 12\.5 fps, -fps_mode passthrough \+ CPU\/RAM\/disk; LabVIEW launching\)/.test(line)),
          `the Output names the maximum and the passthrough option (got ${JSON.stringify(modern.lines.filter((line) => line.startsWith('capture started')))})`);
        const [firstMs, secondMs] = modern.record.frames.map((frame) => Number(frame.tMs));
        const achievedText = secondMs > firstMs ? `${(1000 / (secondMs - firstMs)).toFixed(2)} fps achieved` : 'rate unknown';
        assert(modern.lines.some((line) => line.startsWith(`capture stopped: 2 frames, ${achievedText} (maximum 12.5 fps) -> correlator @ frame `)),
          `the Output reports the rate achieved by capture.json's frame times (${achievedText}) beside the maximum (got ${JSON.stringify(modern.lines.filter((line) => line.startsWith('capture stopped')))})`);
        assert(modern.info.some((message) => message.startsWith('Capturing the visible LabVIEW launch at up to 12.5 fps, as many frames as this computer takes in.')),
          `the operator is told the capture takes up to the maximum (got ${JSON.stringify(modern.info)})`);
        const ubuntu2204 = await launch(1.3, 'ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers\n');
        assert(ubuntu2204.args === '-y -f gdigrab -framerate 1.3 -i desktop -vsync passthrough -f image2pipe -c:v png pipe:1' && ubuntu2204.meta.framesPerSecond === 1.3,
          `ffmpeg 4.4, which has no -fps_mode, takes -vsync passthrough (got ${ubuntu2204.args})`);
        // LBA-REQ-133: Start records labviewBenchmarkActor.runClassification; an unknown value records none.
        assert(modern.meta.runClassification === 'none' && modern.record.meta.runClassification === 'none'
          && modern.lines.some((line) => line.startsWith('Run classification: none (labviewBenchmarkActor.runClassification in workspace settings;')),
          `unset, the capture records none (got ${JSON.stringify(modern.record.meta)})`);
        // LBA-REQ-142: with no plugins copies configured, Start still captures and records the machine SBOM as absent.
        assert(modern.meta.machineSbom?.status === 'absent' && modern.record.meta.machineSbom?.status === 'absent' && modern.meta.machineSbom.sha256 === undefined
          && modern.lines.some((line) => line.startsWith('Machine SBOM: absent (') && line.endsWith('issue filing is refused until a capture Start writes it.')),
          `without copies, the machine SBOM is recorded absent (got ${JSON.stringify(modern.record.meta.machineSbom)})`);
        configStore.runClassification = 'actor-framework-benchmark';
        const high = await launch(240, 'ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers\n');
        assert(high.meta.runClassification === 'actor-framework-benchmark' && high.record.meta.runClassification === 'actor-framework-benchmark',
          `the capture records the workspace's classification (got ${JSON.stringify(high.record.meta)})`);
        configStore.runClassification = 'Actor-Framework-Benchmark';
        assert(high.args === '-y -f gdigrab -framerate 240 -i desktop -fps_mode passthrough -f image2pipe -c:v png pipe:1' && high.meta.framesPerSecond === 240 && high.record.fps === 240,
          `a maximum above 30 is accepted and recorded, since the maximum has no upper limit (got ${high.args})`);
        const unset = await launch(undefined, '');
        assert(unset.record.meta.runClassification === 'none', 'an unknown classification records none');
        delete configStore.runClassification;
        userConfigStore.runClassification = 'actor-framework-benchmark';
        const userLevel = await launch(undefined, '');
        delete userConfigStore.runClassification;
        assert(userLevel.record.meta.runClassification === 'none',
          `a User-settings classification does not classify the run (got ${JSON.stringify(userLevel.record.meta)})`);
        assert(unset.args === '-y -f gdigrab -framerate 12 -i desktop -vsync passthrough -f image2pipe -c:v png pipe:1' && unset.meta.framesPerSecond === 12 && unset.record.fps === 12,
          `with captureMaxFps unset the maximum is 12, and an ffmpeg that names no version takes -vsync (got ${unset.args})`);
        delete configStore.labviewPath;
      }

      // LBA-REQ-117 (#19): an ffmpeg whose metadata filter has the direct option lists the time it grabbed each frame in
      // frame-grab-times.txt, in the run folder it runs in, and each frame's time is that grab time. An ffmpeg that
      // cannot, or a grab time that cannot be trusted when its frame arrives, times the frames by their arrival from
      // then on; capture-meta.json and capture.json say which clock the frames use and why.
      {
        const launchCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch');
        configStore.labviewPath = process.execPath;
        configStore.captureMaxFps = 12;
        const metadataHelp = (direct) => [
          'Filter metadata',
          '  Manipulate video frame metadata.',
          'metadata AVOptions:',
          '   file              <string>     ..FV....... set file where to print metadata information',
          ...(direct ? ['   direct            <boolean>    ..FV....... reduce buffering when printing to user-set file or pipe (default false)'] : []),
          '',
        ].join('\n');
        // What ffmpeg lists for frames grabbed at these epoch milliseconds: from frame 0, an integer pts in microseconds.
        const grabList = (times) => times.map((ms, k) => `frame:${String(k).padEnd(4)} pts:${String(ms * 1000).padEnd(7)} pts_time:${(ms / 1000).toFixed(6)}\nlba_frame=1\n`).join('');
        const timedLaunch = async ({ direct, listed, capture = launchCommand }) => {
          spawnSyncHandler = (command, args, options) => {
            if (args?.[0] === '-version') return { stdout: 'ffmpeg version 8.1.2-full_build-www.gyan.dev Copyright (c) 2000-2025 the FFmpeg developers\n', stderr: '', status: 0 };
            if (args?.includes('filter=metadata')) return { stdout: metadataHelp(direct), stderr: '', status: 0 };
            return realChildProcess.spawnSync(command, args, options);
          };
          const before = runs();
          const spawnsBefore = spawnCalls.length;
          const linesBefore = outputLines.length;
          pipeChunks = [png(15, 16), png(16, 16), png(17, 16)];
          try {
            await capture.handler();
          } finally {
            pipeChunks = [];
            spawnSyncHandler = (...args) => realChildProcess.spawnSync(...args);
          }
          const dir = join(root, 'captures', [...runs()].find((name) => !before.has(name)));
          const recorder = spawnCalls.slice(spawnsBefore).find((call) => call.args?.includes('gdigrab'));
          // This ffmpeg sends its frames when Stop asks it to quit; it lists their grab times before, as ffmpeg does.
          const grabMs = listed?.();
          if (grabMs) writeFileSync(join(recorder.opts.cwd, 'frame-grab-times.txt'), grabList(grabMs));
          writeFileSync(join(dir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          const stopAt = Date.now();
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
          return {
            dir,
            recorder,
            grabMs,
            stopAt,
            packets: readFileSync(join(dir, 'frames.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((r) => r.record !== 'stream'),
            mtimes: [1, 2, 3].map((n) => statSync(join(dir, `frame-0000${n}.png`)).mtimeMs),
            meta: JSON.parse(readFileSync(join(dir, 'capture-meta.json'), 'utf8')),
            record: JSON.parse(readFileSync(join(dir, 'capture.json'), 'utf8')),
            lines: outputLines.slice(linesBefore),
          };
        };
        const grabArgs = '-copyts -vf settb=1/1000000,metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:direct=1:file=frame-grab-times.txt -enc_time_base 1/1000000';
        const frameTimeLines = (run) => JSON.stringify(run.lines.filter((line) => /^(frame times|capture stopped)/.test(line)));
        try {
          // Three frames grabbed 83 ms apart, the first 3 s before they reach the extension.
          const grabbed = await timedLaunch({ direct: true, listed: () => { const first = Date.now() - 3000; return [first, first + 83, first + 166]; } });
          assert(grabbed.recorder.args.join(' ') === `-y -f gdigrab -framerate 12 -i desktop -fps_mode passthrough ${grabArgs} -f image2pipe -c:v png pipe:1`
            && grabbed.recorder.opts.cwd === grabbed.dir,
            `an ffmpeg that can list grab times lists them in the run folder it runs in (got ${grabbed.recorder.args.join(' ')} in ${grabbed.recorder.opts.cwd})`);
          assert(JSON.stringify(grabbed.packets.map((p) => p.epochMs)) === JSON.stringify(grabbed.grabMs)
            && grabbed.mtimes.every((ms, i) => Math.abs(ms - grabbed.grabMs[i]) < 1)
            && grabbed.record.frames.map((f) => f.tMs).join() === '0,83,166',
            `each frame's time is when ffmpeg grabbed it, not its arrival 3 s later (got ${JSON.stringify(grabbed.packets.map((p) => p.epochMs))} for ${JSON.stringify(grabbed.grabMs)}, tMs ${grabbed.record.frames.map((f) => f.tMs).join()})`);
          assert(grabbed.meta.frameClock === 'recorder' && grabbed.record.meta?.frameClock === 'recorder' && !('frameClockReason' in grabbed.meta)
            && !('frameClockFallbackFrame' in grabbed.meta) && existsSync(join(grabbed.dir, 'frame-grab-times.txt')),
            `capture-meta.json and capture.json say the frames are timed by ffmpeg, whose list stays in the run folder (got ${JSON.stringify(grabbed.meta)})`);
          // Stop closes the list it read (seen where the process lists its open files).
          if (existsSync('/proc/self/fd')) {
            const list = realpathSync(join(grabbed.dir, 'frame-grab-times.txt'));
            const open = readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === list; } catch { return false; } });
            assert(open.length === 0, `Stop closes frame-grab-times.txt (still open as fd ${open.join(', ')})`);
          }
          assert(grabbed.lines.includes(`frame times: when ffmpeg grabbed each frame, as it lists them in ${join(grabbed.dir, 'frame-grab-times.txt')} (LBA-REQ-117)`)
            && grabbed.lines.some((line) => line.startsWith('capture stopped: 3 frames, 12.05 fps achieved (maximum 12 fps)')),
            `the Output names the list, and the rate achieved comes from the grab times (got ${frameTimeLines(grabbed)})`);

          // The list is missing when the first frame arrives: every frame is timed by its arrival, and the capture finishes.
          const unlisted = await timedLaunch({ direct: true });
          assert(unlisted.recorder.args.join(' ').includes(grabArgs) && unlisted.record.frameCount === 3
            && unlisted.meta.frameClock === 'arrival' && unlisted.meta.frameClockFallbackFrame === 1 && unlisted.record.meta?.frameClock === 'arrival'
            && /^frame-grab-times\.txt could not be read \(ENOENT/.test(unlisted.meta.frameClockReason),
            `a missing list times every frame by its arrival and says why (got ${JSON.stringify(unlisted.meta)})`);
          assert(unlisted.packets.every((p, i) => p.epochMs >= unlisted.stopAt - 1000 && Math.abs(unlisted.mtimes[i] - p.epochMs) < 1),
            `the frames are timed by their arrival, after Stop asked ffmpeg to quit (got ${JSON.stringify(unlisted.packets.map((p) => p.epochMs))}, Stop at ${unlisted.stopAt})`);
          assert(unlisted.lines.some((line) => /^frame times: from frame 1 on, each frame is timed by its arrival instead of by when ffmpeg grabbed it, because frame-grab-times\.txt could not be read \(ENOENT.*\) \(LBA-REQ-117\)$/.test(line)),
            `the Output says from which frame and why (got ${frameTimeLines(unlisted)})`);

          // A grab time later than the wall clock cannot be when the frame was grabbed: that frame and the ones after it
          // are timed by their arrival, and the frame before it keeps its grab time.
          const ahead = await timedLaunch({ direct: true, listed: () => { const first = Date.now() - 3000; return [first, Date.now() + 600_000, first + 166]; } });
          assert(ahead.meta.frameClock === 'arrival' && ahead.meta.frameClockFallbackFrame === 2
            && /^the frame's grab time is \d+\.\d ms after the wall clock$/.test(ahead.meta.frameClockReason)
            && ahead.packets[0].epochMs === ahead.grabMs[0] && ahead.packets.slice(1).every((p) => p.epochMs >= ahead.stopAt - 1000 && p.epochMs < ahead.grabMs[1])
            && ahead.record.frameCount === 3,
            `a grab time in the future sends that frame and the later ones to their arrival (got ${JSON.stringify(ahead.meta)}, ${JSON.stringify(ahead.packets.map((p) => p.epochMs))})`);
          assert(ahead.lines.some((line) => line.startsWith('frame times: from frame 2 on, each frame is timed by its arrival')),
            `the Output says from which frame (got ${frameTimeLines(ahead)})`);

          // Capture Desktop takes one frame a minute here, and its encoder hands a frame back only when the next one is
          // grabbed, so a grab time may be more than a minute old when its frame arrives: up to a minute and two intervals.
          configStore.desktopCaptureIntervalSeconds = 60;
          const slow = await timedLaunch({ direct: true, capture: desktopCommand, listed: () => { const first = Date.now() - 100_000; return [first, first + 30_000, first + 60_000]; } });
          assert(slow.recorder.args.join(' ') === `-y -f gdigrab -framerate 1/60 -i desktop -fps_mode passthrough ${grabArgs} -f image2pipe -c:v png pipe:1`
            && slow.meta.frameClock === 'recorder' && JSON.stringify(slow.packets.map((p) => p.epochMs)) === JSON.stringify(slow.grabMs)
            && slow.record.frames.map((f) => f.tMs).join() === '0,30000,60000',
            `a desktop frame grabbed 100 s before it arrives keeps its grab time (got ${slow.recorder.args.join(' ')}, ${JSON.stringify(slow.meta)}, ${JSON.stringify(slow.packets.map((p) => p.epochMs))})`);

          // An ffmpeg whose metadata filter has no direct option (before 4.3) keeps the arguments it had and lists
          // nothing, so a list found in the run folder is not read.
          const old = await timedLaunch({ direct: false, listed: () => { const first = Date.now() - 3000; return [first, first + 83, first + 166]; } });
          const noGrabTimes = 'this ffmpeg cannot list the time it grabs each frame (its metadata filter has no direct option, which ffmpeg 4.3 added)';
          assert(old.recorder.args.join(' ') === '-y -f gdigrab -framerate 12 -i desktop -fps_mode passthrough -f image2pipe -c:v png pipe:1'
            && old.meta.frameClock === 'arrival' && old.meta.frameClockReason === noGrabTimes && !('frameClockFallbackFrame' in old.meta)
            && old.record.meta?.frameClockReason === noGrabTimes && old.packets.every((p) => p.epochMs >= old.stopAt - 1000),
            `an ffmpeg that cannot list grab times times the frames by their arrival (got ${old.recorder.args.join(' ')}, ${JSON.stringify(old.meta)})`);
          assert(old.lines.includes(`frame times: when each frame arrives, because ${noGrabTimes} (LBA-REQ-117)`), `the Output says why (got ${frameTimeLines(old)})`);
        } finally {
          delete configStore.captureMaxFps;
          delete configStore.labviewPath;
        }
      }

      // LBA-REQ-116 (#17): a frame source that stalls or exits during a capture is told once, in a warning, the Output
      // and capture-status.json; Stop keeps the frames it sent, and no watch timer is left running.
      {
        const watchMod = require(join(repoRoot, 'out', 'frameSourceWatch.js'));
        const RealWatch = watchMod.FrameSourceWatch;
        const watches = [];
        let shortStallMs = 60;
        // The threshold and the tick are shortened here; the threshold the extension asked for is kept to check.
        watchMod.FrameSourceWatch = class extends RealWatch {
          constructor(options) {
            super({ ...options, stallMs: options.stallMs === null ? null : shortStallMs, tickMs: 15 });
            this.asked = options.stallMs;
            watches.push(this);
          }
        };
        const stopCommand = registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture');
        const statusOf = (dir) => JSON.parse(readFileSync(join(dir, 'capture-status.json'), 'utf8'));
        const until = async (condition) => {
          for (let waited = 0; !condition() && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        };
        const sourceWarnings = (from) => warnMessages.slice(from).filter((message) => /^The capture('s frame source stopped| has had no frame)/.test(message));
        const sourceLines = (from) => outputLines.slice(from).filter((line) => line.startsWith('capture frame source'));
        const sent = [png(13, 16), png(14, 16)];
        try {
          // ffmpeg sends nothing for longer than the threshold: one warning however long that lasts, and the status says so.
          const warningsBefore = warnMessages.length;
          const linesBefore = outputLines.length;
          const errorsBefore = errorMessages.length;
          pipeExit = { code: 0, stderr: [Buffer.from('[gdigrab @ 0x3] Failed to capture image (error 6)\n')], ignoresQuit: true };
          const spawnsBefore = spawnCalls.length;
          const dir = await capture(reads(Buffer.concat(sent), 9), { stop: false });
          const recorder = spawnCalls.slice(spawnsBefore).find((call) => call.args?.includes('gdigrab'));
          const watch = watches.at(-1);
          assert(watch.asked === 600000 && watch.watching, `a capture of one frame every 60 s is stalled after ten frame periods, watched from the handover (got ${watch.asked})`);
          await until(() => sourceWarnings(warningsBefore).length > 0);
          await new Promise((resolve) => setTimeout(resolve, 150));
          const stalled = statusOf(dir);
          assert(sourceWarnings(warningsBefore).length === 1
            && sourceWarnings(warningsBefore)[0] === 'The capture has had no frame for more than 0.06 s, before any frame. It goes on, and the Output says when frames come back; Stop it to keep the frames taken so far.',
          `a stall is warned of once, however many ticks it lasts (got ${JSON.stringify(warnMessages.slice(warningsBefore))})`);
          assert(stalled.state === 'capturing' && stalled.frameSource?.state === 'stalled' && stalled.frameSource.frames === 0 && stalled.frameSource.lastFrameAt === null
            && stalled.frameSource.stalls === 1 && stalled.frameSource.reason === 'no frame for more than 0.06 s' && stalled.runDir === dir,
          `capture-status.json records the stall while capturing (got ${JSON.stringify(stalled)})`);
          assert(JSON.stringify(sourceLines(linesBefore)) === JSON.stringify(['capture frame source stalled: no frame for more than 0.06 s, before any frame']),
            `the Output says the source stalled, once (got ${JSON.stringify(sourceLines(linesBefore))})`);

          // It then sends its two frames and dies of a signal: one warning, the Output names the signal and stderr, and the
          // status keeps the frames, the last frame's time and the exit.
          recorder.proc.kill('SIGSEGV');
          await until(() => sourceWarnings(warningsBefore).length > 1 && statusOf(dir).frameSource?.state === 'stopped');
          const exited = statusOf(dir).frameSource;
          const taken = `ffmpeg exited with signal SIGSEGV during the capture, after 2 frame(s), the last at ${exited.lastFrameAt}`;
          assert(exited.frames === 2 && exited.signal === 'SIGSEGV' && exited.exitCode === null && exited.stalls === 1
            && exited.reason === 'ffmpeg exited with signal SIGSEGV during the capture' && exited.stderrTail === '[gdigrab @ 0x3] Failed to capture image (error 6)'
            && Math.abs(Date.parse(exited.lastFrameAt) - Date.now()) < 5000 && !watch.watching,
          `an exit during the capture is recorded with its frames, the last frame's time, the signal and stderr, and ends the watch (got ${JSON.stringify(exited)})`);
          assert(sourceWarnings(warningsBefore)[1] === `The capture's frame source stopped: ${taken}. It is not restarted; Stop the capture to keep the frames taken so far.`
            && sourceLines(linesBefore)[1] === `capture frame source stopped: ${taken}; it is not restarted. It said:\n[gdigrab @ 0x3] Failed to capture image (error 6)`,
          `the exit is warned of and logged with its signal and stderr (got ${JSON.stringify([sourceWarnings(warningsBefore), sourceLines(linesBefore)])})`);

          // Stop assembles the frames that were sent, instead of failing for an exit already reported, and says no more.
          writeFileSync(join(dir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await stopCommand.handler();
          const final = statusOf(dir);
          assert(JSON.parse(readFileSync(join(dir, 'capture.json'), 'utf8')).frameCount === 2 && readFileSync(join(dir, 'frame-00002.png')).equals(sent[1])
            && errorMessages.length === errorsBefore && final.state === 'stopped' && final.frameSource?.state === 'stopped' && final.frameSource.frames === 2
            && final.frameSource.signal === 'SIGSEGV' && final.frameSource.lastFrameAt === exited.lastFrameAt,
          `Stop keeps the frames sent before the exit and the stop beacon keeps the frame source (got ${JSON.stringify([final, errorMessages.slice(errorsBefore)])})`);
          assert(sourceWarnings(warningsBefore).length === 2 && sourceLines(linesBefore).length === 2 && !watch.watching, 'Stop reports nothing more about the frame source');
          pipeExit = { code: 0, stderr: [] };

          // An ffmpeg that ends with an exit code when Stop asks fails Stop (LBA-REQ-109); its frame source did not stop
          // during the capture, and the failed beacon counts the frames it sent at Stop.
          shortStallMs = 600000;
          const atStopWarnings = warnMessages.length;
          const atStopLines = outputLines.length;
          const atStopErrors = errorMessages.length;
          pipeExit = { code: 1, stderr: [Buffer.from('[gdigrab @ 0x4] Failed to capture image (error 6)\n')] };
          const atStop = await capture(reads(Buffer.concat(sent), 9));
          pipeExit = { code: 0, stderr: [] };
          const atStopStatus = statusOf(atStop);
          assert(errorMessages.slice(atStopErrors).some((message) => /ffmpeg ended with exit code 1 instead of quitting when Stop asked/.test(message))
            && sourceWarnings(atStopWarnings).length === 0 && sourceLines(atStopLines).length === 0 && atStopStatus.state === 'failed'
            && atStopStatus.frameSource?.state === 'running' && atStopStatus.frameSource.frames === 2 && atStopStatus.frameSource.exitCode === null && !watches.at(-1).watching,
          `an exit at Stop is Stop's failure, not a frame source report (got ${JSON.stringify([atStopStatus, sourceWarnings(atStopWarnings)])})`);

          // A capture whose frames keep coming is reported running, and Stop clears its timer.
          const normalWarnings = warnMessages.length;
          const normal = statusOf(await capture(reads(Buffer.concat(sent), 9)));
          assert(normal.state === 'stopped' && normal.frameSource?.state === 'running' && normal.frameSource.frames === 2 && normal.frameSource.stalls === 0
            && normal.frameSource.reason === null && typeof normal.frameSource.lastFrameAt === 'string' && sourceWarnings(normalWarnings).length === 0 && !watches.at(-1).watching,
          `a capture whose frames keep coming ends with its frame source running (got ${JSON.stringify(normal)})`);
          assert(normal.tdms?.state === 'writing' && normal.tdms.code === null && normal.tdms.reason === null && normal.tdms.framesWritten >= 1
            && typeof normal.tdms.lastFrameAt === 'string' && normal.tdms.stallThresholdMs === 20000,
          `LBA-REQ-128: a capture whose TDMS kept up ends with TDMS writing (got ${JSON.stringify(normal.tdms)})`);

          // Capture LabVIEW Launch at 1.3 fps: ten frame periods are 7.693 s.
          configStore.labviewPath = process.execPath;
          configStore.captureMaxFps = 1.3;
          pipeChunks = [png(15, 16)];
          await registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch').handler();
          pipeChunks = [];
          await stopCommand.handler();
          assert(watches.at(-1).asked === 7693 && !watches.at(-1).watching, `the launch capture's threshold is ten periods of its maximum frame rate (got ${watches.at(-1).asked})`);

          // A start that fails after the recorder started stops the watch before the recorder: its exit is not reported.
          spawnMode.throwSampler = true;
          const failedWarnings = warnMessages.length;
          const failedLines = outputLines.length;
          const failedRun = await capture([png(9, 16)], { stop: false });
          spawnMode.throwSampler = false;
          const failedWatch = watches.at(-1);
          assert(statusOf(failedRun).state === 'failed' && statusOf(failedRun).frameSource === undefined && failedWatch.state === 'running' && !failedWatch.watching
            && sourceWarnings(failedWarnings).length === 0 && sourceLines(failedLines).length === 0,
          `a failed start reports no frame source and leaves no watch timer (got ${JSON.stringify([statusOf(failedRun), sourceWarnings(failedWarnings)])})`);
        } finally {
          watchMod.FrameSourceWatch = RealWatch;
          pipeExit = { code: 0, stderr: [] };
          pipeChunks = [];
          spawnMode.throwSampler = false;
          delete configStore.captureMaxFps;
          delete configStore.labviewPath;
        }
      }

      // A frame TDMS cannot take (a palette PNG) stops TDMS with a warning; the PNG capture goes on.
      const paletteHeader = Buffer.alloc(13);
      paletteHeader.writeUInt32BE(16, 0);
      paletteHeader.writeUInt32BE(16, 4);
      paletteHeader[8] = 8;
      paletteHeader[9] = 3;
      const palette = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', paletteHeader),
        pngChunk('PLTE', Buffer.alloc(256 * 3, 0x80)),
        pngChunk('IDAT', deflateSync(Buffer.alloc(16 * 17))),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
      const warningsBefore = warnMessages.length;
      const stopped = await capture([palette, png(9, 16)]);
      const stoppedJson = JSON.parse(readFileSync(join(stopped, 'tdms.json'), 'utf8'));
      assert(warnMessages.slice(warningsBefore).some((message) => /^TDMS stopped: PNG is 16x16, 8-bit colour type 3, interlace 0; .+\. The PNG capture goes on\.$/.test(message)),
        `a frame TDMS cannot decode warns once (got ${JSON.stringify(warnMessages.slice(warningsBefore))})`);
      assert(stoppedJson.stoppedCode === 'TDMS_WRITE' && stoppedJson.framesWritten === 0 && existsSync(join(stopped, 'frame-00002.png'))
        && JSON.parse(readFileSync(join(stopped, 'capture.json'), 'utf8')).frameCount === 2,
      `the PNG capture keeps both frames after TDMS stops (got ${JSON.stringify(stoppedJson)})`);
      // LBA-REQ-128: the stop, with its code, is in the Output and in the stop beacon.
      const stoppedTdms = JSON.parse(readFileSync(join(stopped, 'capture-status.json'), 'utf8')).tdms;
      assert(stoppedTdms?.state === 'stopped' && stoppedTdms.code === 'TDMS_WRITE' && stoppedTdms.reason === stoppedJson.stopped && stoppedTdms.framesWritten === 0
        && stoppedTdms.lastFrameAt === null && outputLines.includes(`TDMS: stopped (TDMS_WRITE): ${stoppedJson.stopped}`),
      `capture-status.json says TDMS stopped, with its code (got ${JSON.stringify(stoppedTdms)})`);

      // A tdms.json that cannot be written after TDMS stopped for another reason (here the palette frame) is reported
      // on a line of its own, and the reason TDMS stopped is kept.
      const linesBeforeSummary = outputLines.length;
      const summaryRun = await capture([palette, png(9, 16)], { stop: false });
      // LBA-REQ-128: TDMS that stops during the capture rewrites the capturing beacon at once.
      spawnCalls.filter((call) => call.args?.includes('image2pipe')).at(-1).proc.sendFrames();
      for (let waited = 0; JSON.parse(readFileSync(join(summaryRun, 'capture-status.json'), 'utf8')).tdms?.state !== 'stopped' && waited < 5000; waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const capturingStop = JSON.parse(readFileSync(join(summaryRun, 'capture-status.json'), 'utf8'));
      assert(capturingStop.state === 'capturing' && capturingStop.tdms?.state === 'stopped' && capturingStop.tdms.code === 'TDMS_WRITE' && /^PNG is 16x16/.test(capturingStop.tdms.reason),
        `the capturing beacon says TDMS stopped, with its code, while the capture goes on (got ${JSON.stringify(capturingStop)})`);
      mkdirSync(join(summaryRun, 'tdms.json'));
      writeFileSync(join(summaryRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      const summaryLines = outputLines.slice(linesBeforeSummary);
      // tdms.json is renamed into place, which fails over a folder with EISDIR on Linux and EPERM on Windows.
      assert(summaryLines.some((line) => /^TDMS: 0 frame\(s\) .*; stopped early: PNG is 16x16, 8-bit colour type 3/.test(line))
        && summaryLines.some((line) => /^TDMS: tdms\.json could not be written: (EISDIR|EPERM)\b/.test(line)),
      `both why TDMS stopped and why tdms.json could not be written are in the Output channel (got ${JSON.stringify(summaryLines.filter((line) => line.startsWith('TDMS')))})`);

      // A series whose index.json cannot be written at Stop is named in the Output channel and in tdms.json, and its
      // journal stays for recovery. The recorder sends its frames when asked to stop, so the series folder is made
      // first, with a folder where index.json goes.
      const unpublishedRun = await capture([png(9, 16)], { stop: false });
      const unpublishedStream = join(unpublishedRun, 'tdms', 'stream-0-16x16');
      const unpublishedJournal = join(unpublishedStream, 'index.journal.jsonl');
      mkdirSync(join(unpublishedStream, 'index.json'), { recursive: true });
      writeFileSync(join(unpublishedRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      // Renaming the new index.json over a folder fails with EISDIR on Linux and EPERM on Windows.
      const unpublishedLine = outputLines.find((line) => line.startsWith(`TDMS: index.json could not be written in ${unpublishedStream} (`)
        && /^\((EISDIR|EPERM)\b/.test(line.slice(`TDMS: index.json could not be written in ${unpublishedStream} `.length)));
      const unpublishedJson = JSON.parse(readFileSync(join(unpublishedRun, 'tdms.json'), 'utf8'));
      assert(unpublishedLine?.endsWith('); any index.journal.jsonl there is left in place for recovery.') && unpublishedJson.unpublished[0]?.dir === unpublishedStream
        && existsSync(unpublishedJournal),
      `a series left unpublished is named with its journal kept (got ${JSON.stringify([unpublishedLine, unpublishedJson.unpublished])})`);

      // ffmpeg that cannot be started still closes the TDMS worker and leaves its summary.
      spawnMode.throwPiped = true;
      const errorsBeforeSpawn = errorMessages.length;
      const unstarted = await capture([], { stop: false });
      spawnMode.throwPiped = false;
      assert(errorMessages.slice(errorsBeforeSpawn).some((message) => /spawn EPERM/.test(message)), 'a recorder that cannot start is reported');
      assert(JSON.parse(readFileSync(join(unstarted, 'tdms.json'), 'utf8')).framesOffered === 0, 'the TDMS worker is finished when the recorder cannot start');

      // Node reports most start failures (a missing ffmpeg) as an 'error' event, not a throw: the capture ends the same way.
      spawnMode.errorPiped = true;
      const errorsBeforeEvent = errorMessages.length;
      const evented = await capture([], { stop: false });
      spawnMode.errorPiped = false;
      assert(errorMessages.slice(errorsBeforeEvent).some((message) => /^Capture LabVIEW Launch \(screen recorder\) failed: ffmpeg failed to start \(spawn ffmpeg ENOENT\)\. Install ffmpeg or set labviewBenchmarkActor\.ffmpegPath\.$/.test(message)),
        `an ffmpeg that emits 'error' instead of starting is reported (got ${JSON.stringify(errorMessages.slice(errorsBeforeEvent))})`);
      assert(JSON.parse(readFileSync(join(evented, 'tdms.json'), 'utf8')).framesOffered === 0, 'the TDMS worker is finished when ffmpeg emits error');
      // LBA-REQ-110: a capture that never started does not leave its capturing beacon behind for the agent's poll to wait on.
      for (const [failedRun, cause] of [[unstarted, /spawn EPERM/], [evented, /^ffmpeg failed to start \(spawn ffmpeg ENOENT\)/]]) {
        const status = JSON.parse(readFileSync(join(failedRun, 'capture-status.json'), 'utf8'));
        assert(status.state === 'failed' && cause.test(status.error) && status.runDir === failedRun && typeof status.stoppedAt === 'string',
          `a capture that failed to start publishes a failed beacon (got ${JSON.stringify(status)})`);
      }
      const afterEvent = await capture([png(9, 16)]);
      assert(existsSync(join(afterEvent, 'frame-00001.png')), 'the failed start left no capture active, so the next capture starts');

      // A step that throws after the recorder started (the resource sampler's spawn) stops the recorder, so its frame
      // reaches the ring and TDMS, fails the start with a failed beacon, and leaves nothing running that Stop cannot reach.
      spawnMode.throwSampler = true;
      const errorsBeforeSampler = errorMessages.length;
      const infosBeforeSampler = infoMessages.length;
      const samplerFailed = await capture([png(9, 16)], { stop: false });
      spawnMode.throwSampler = false;
      const samplerStatus = JSON.parse(readFileSync(join(samplerFailed, 'capture-status.json'), 'utf8'));
      assert(errorMessages.slice(errorsBeforeSampler).some((message) => /^Capture LabVIEW Launch \(capture start\) failed: spawn EMFILE/.test(message))
        && samplerStatus.state === 'failed' && /spawn EMFILE/.test(samplerStatus.error),
      `a start that fails after the recorder started is reported with a failed beacon (got ${JSON.stringify([errorMessages.slice(errorsBeforeSampler), samplerStatus])})`);
      assert(existsSync(join(samplerFailed, 'frame-00001.png')) && JSON.parse(readFileSync(join(samplerFailed, 'ring.json'), 'utf8')).framesWritten === 1
        && JSON.parse(readFileSync(join(samplerFailed, 'tdms.json'), 'utf8')).framesWritten === 1 && !existsSync(join(samplerFailed, 'capture.json')),
      'the recorder is stopped and the ring and TDMS worker are finished with its frame');
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(infoMessages.slice(infosBeforeSampler).includes('No LabVIEW capture is running.'), 'no capture is left half-started');
      const afterSampler = await capture([png(9, 16)]);
      assert(existsSync(join(afterSampler, 'frame-00001.png')), 'and the next capture starts');

      // A sampler that cannot start (no powershell) emits 'error' instead of throwing: the start fails the same way.
      spawnMode.errorSampler = true;
      const errorsBeforeSamplerEvent = errorMessages.length;
      const samplerEvented = await capture([png(9, 16)], { stop: false });
      spawnMode.errorSampler = false;
      const samplerEventStatus = JSON.parse(readFileSync(join(samplerEvented, 'capture-status.json'), 'utf8'));
      assert(errorMessages.slice(errorsBeforeSamplerEvent).includes('Capture LabVIEW Launch (capture start) failed: the CPU/RAM/disk sampler (powershell) failed to start (spawn powershell ENOENT)')
        && samplerEventStatus.state === 'failed' && unhandledErrors.length === 0
        && JSON.parse(readFileSync(join(samplerEvented, 'tdms.json'), 'utf8')).framesWritten === 1,
      `a sampler that emits 'error' fails the start with a failed beacon (got ${JSON.stringify([errorMessages.slice(errorsBeforeSamplerEvent), samplerEventStatus, unhandledErrors.map((e) => e.message)])})`);

      // A quit request to an ffmpeg that stopped reading fails with EPIPE on its stdin: logged, and Stop still waits for it.
      spawnMode.epipeStdin = true;
      const linesBeforeEpipe = outputLines.length;
      const epiped = await capture([png(9, 16)]);
      spawnMode.epipeStdin = false;
      assert(outputLines.slice(linesBeforeEpipe).includes('ffmpeg could not be asked to quit (write EPIPE); Stop waits for it to close.')
        && unhandledErrors.length === 0 && existsSync(join(epiped, 'capture.json')),
      `an EPIPE on ffmpeg's stdin is logged and the capture completes (got ${JSON.stringify([outputLines.slice(linesBeforeEpipe), unhandledErrors.map((e) => e.message)])})`);

      // A LabVIEW file that cannot be run emits 'error' after spawn returns: it is logged like a throw, and the capture goes on.
      configStore.labviewPath = process.execPath;
      spawnMode.errorLabview = true;
      const linesBeforeLabview = outputLines.length;
      const launchRunsBefore = runs();
      try {
        pipeChunks = [png(9, 16)];
        await registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch').handler();
        pipeChunks = [];
        const launched = join(root, 'captures', [...runs()].find((name) => !launchRunsBefore.has(name)));
        writeFileSync(join(launched, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
        await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        assert(outputLines.slice(linesBeforeLabview).includes('LabVIEW launch error: spawn EACCES') && unhandledErrors.length === 0
          && existsSync(join(launched, 'capture.json')),
        `a LabVIEW that emits 'error' is logged and the capture completes (got ${JSON.stringify([outputLines.slice(linesBeforeLabview), unhandledErrors.map((e) => e.message)])})`);
      } finally {
        spawnMode.errorLabview = false;
        pipeChunks = [];
        delete configStore.labviewPath;
      }

      // LBA-REQ-110: a second Capture while the first is still starting (ffmpeg not yet spawned) is refused, not started twice.
      let announce;
      spawnMode.holdPiped = (release) => { announce = release; };
      const runsBeforeHeld = runs();
      const spawnsBeforeHeld = spawnCalls.length;
      const warningsBeforeHeld = warnMessages.length;
      let first;
      try {
        pipeChunks = [png(9, 16)];
        first = desktopCommand.handler();
        for (let waited = 0; announce === undefined && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        assert(typeof announce === 'function', 'the first capture reaches its recorder spawn');
        await desktopCommand.handler();
        await registered.find((command) => command.id === 'labviewBenchmarkActor.captureLaunch').handler();
        assert(warnMessages.slice(warningsBeforeHeld).filter((message) => message === 'A LabVIEW capture is already running. Stop it first.').length === 2,
          `both captures started while the first is starting are refused (got ${JSON.stringify(warnMessages.slice(warningsBeforeHeld))})`);
      } finally {
        delete spawnMode.holdPiped;
        announce?.();
        await first;
        pipeChunks = [];
      }
      const heldRuns = [...runs()].filter((name) => !runsBeforeHeld.has(name));
      assert(heldRuns.length === 1 && spawnCalls.slice(spawnsBeforeHeld).filter((call) => call.args?.includes('image2pipe')).length === 1,
        `only the first capture made a run folder and a recorder (got ${JSON.stringify(heldRuns)})`);
      const heldDir = join(root, 'captures', heldRuns[0]);
      writeFileSync(join(heldDir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(existsSync(join(heldDir, 'frame-00001.png')) && JSON.parse(readFileSync(join(heldDir, 'capture.json'), 'utf8')).frameCount === 1,
        'the first capture runs and stops as usual');
      const afterHeld = await capture([png(9, 16)]);
      assert(existsSync(join(afterHeld, 'frame-00001.png')), 'once it has started, the guard no longer refuses captures');

      // LBA-REQ-110: a Stop while a capture is starting (its recorder spawned, the capture not yet handed over) is not
      // lost: it is recorded, and the capture stops as soon as it has started, with nothing left running.
      let release;
      spawnMode.holdPiped = (go) => { release = go; };
      const runsBeforeEarlyStop = runs();
      const infosBeforeEarlyStop = infoMessages.length;
      const linesBeforeEarlyStop = outputLines.length;
      let starting;
      let earlyDir;
      try {
        pipeChunks = [png(9, 16)];
        starting = desktopCommand.handler();
        for (let waited = 0; release === undefined && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        assert(typeof release === 'function', 'the capture reaches its recorder spawn');
        earlyDir = join(root, 'captures', [...runs()].find((name) => !runsBeforeEarlyStop.has(name)));
        writeFileSync(join(earlyDir, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
        await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        assert(infoMessages.slice(infosBeforeEarlyStop).includes('The LabVIEW capture is still starting. It stops as soon as it has started.')
          && !infoMessages.slice(infosBeforeEarlyStop).includes('No LabVIEW capture is running.'),
        `a Stop while the capture is starting says it is recorded (got ${JSON.stringify(infoMessages.slice(infosBeforeEarlyStop))})`);
      } finally {
        delete spawnMode.holdPiped;
        release?.();
        await starting;
        pipeChunks = [];
      }
      assert(outputLines.slice(linesBeforeEarlyStop).includes('capture: Stop was asked for while the capture was starting; stopping it now')
        && JSON.parse(readFileSync(join(earlyDir, 'capture.json'), 'utf8')).frameCount === 1
        && !infoMessages.slice(infosBeforeEarlyStop).some((message) => message.startsWith('Recording the desktop')),
      `the capture stops once it has started, with its frame, and offers no Stop (got ${JSON.stringify([outputLines.slice(linesBeforeEarlyStop), infoMessages.slice(infosBeforeEarlyStop)])})`);
      const infosAfterEarlyStop = infoMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(infoMessages.slice(infosAfterEarlyStop).includes('No LabVIEW capture is running.'), 'nothing is left running after it');

      // A TDMS worker that cannot start leaves the PNG capture as it is.
      workerThrows = true;
      const warningsBeforeWorker = warnMessages.length;
      const noWorker = await capture([png(9, 16), png(10, 16)], { stop: false });
      workerThrows = false;
      // LBA-REQ-128: its TDMS_START status is read as each beacon is written, as a running sink's is, so the stop beacon
      // says when Stop read it, not when TDMS failed to start.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const afterStartFailure = Date.now();
      writeFileSync(join(noWorker, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(warnMessages.slice(warningsBeforeWorker).includes('TDMS could not start: Worker initialization failure. The PNG capture goes on.'),
        `a worker that cannot start warns (got ${JSON.stringify(warnMessages.slice(warningsBeforeWorker))})`);
      assert(outputLines.includes('TDMS: could not start: Worker initialization failure') && existsSync(join(noWorker, 'frame-00002.png'))
        && !existsSync(join(noWorker, 'tdms.json')) && JSON.parse(readFileSync(join(noWorker, 'capture.json'), 'utf8')).frameCount === 2,
      'the PNG capture keeps both frames without TDMS');
      const noWorkerTdms = JSON.parse(readFileSync(join(noWorker, 'capture-status.json'), 'utf8')).tdms;
      assert(noWorkerTdms?.state === 'stopped' && noWorkerTdms.code === 'TDMS_START' && noWorkerTdms.reason === 'Worker initialization failure'
        && noWorkerTdms.framesWritten === 0 && noWorkerTdms.lastFrameAt === null,
      `LBA-REQ-128: a TDMS sink that cannot start is a TDMS_START stop in capture-status.json (got ${JSON.stringify(noWorkerTdms)})`);
      assert(Date.parse(noWorkerTdms.updatedAt) >= afterStartFailure,
        `LBA-REQ-128: the TDMS_START status in the stop beacon is dated when Stop read it (got ${noWorkerTdms.updatedAt}, Stop after ${new Date(afterStartFailure).toISOString()})`);

      // LBA-REQ-128: frames that keep coming while TDMS commits none for longer than its threshold (20 s, on a clock
      // that moves 30 s each time TDMS reads it) stall it: the Output says so, the capturing beacon says so, and a stall
      // that lasts until Stop is in the stop beacon. A commit makes TDMS write again, in the Output and the beacons.
      {
        const tdmsMod = require(join(repoRoot, 'out', 'captureTdms.js'));
        const RealSink = tdmsMod.CaptureTdmsSink;
        let held = Infinity;
        // With `buffering`, the worker's frame replies wait until Stop asks TDMS to finish, as a reply still on its way
        // when Stop starts does.
        let buffering = false;
        const buffered = [];
        let deliver;
        tdmsMod.CaptureTdmsSink = class extends RealSink {
          constructor(dir, options) {
            let clock = Date.now();
            const backend = (data, onMessage, onError) => {
              deliver = onMessage;
              return tdmsMod.workerTdmsBackend(data, (message) => (buffering && message.type === 'frame' ? buffered.push(message) : onMessage(message)), onError);
            };
            super(dir, { ...options, now: () => (clock += 30000), backlog: () => (held > 0 ? 0.5 : 0), backend });
          }

          offer(...args) {
            super.offer(...args);
            held -= 1;
          }

          finish() {
            for (const message of buffered.splice(0)) deliver(message);
            return super.finish();
          }
        };
        const beacon = (dir) => {
          try {
            return JSON.parse(readFileSync(join(dir, 'capture-status.json'), 'utf8'));
          } catch {
            return {};
          }
        };
        const waitFor = async (condition) => {
          for (let waited = 0; !condition() && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        };
        const sendFrames = () => spawnCalls.filter((call) => call.args?.includes('image2pipe')).at(-1).proc.sendFrames();
        const stallLine = 'TDMS: stalled: no TDMS frame committed for more than 20 s while frames arrived, after 0 frame(s); the PNG capture goes on';
        try {
          const stallLines = outputLines.length;
          const stalledRun = await capture([png(9, 16), png(10, 16)], { stop: false });
          sendFrames();
          await waitFor(() => beacon(stalledRun).tdms?.state === 'stalled');
          const capturing = beacon(stalledRun);
          assert(capturing.state === 'capturing' && capturing.tdms?.state === 'stalled' && capturing.tdms.code === null
            && capturing.tdms.reason === 'no TDMS frame committed for more than 20 s while frames arrived' && capturing.tdms.framesWritten === 0
            && capturing.tdms.lastFrameAt === null && capturing.tdms.stallThresholdMs === 20000,
          `the capturing beacon says TDMS stalled while frames still arrive (got ${JSON.stringify(capturing)})`);
          writeFileSync(join(stalledRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
          const stalledStop = beacon(stalledRun);
          assert(stalledStop.state === 'stopped' && stalledStop.tdms?.state === 'stalled' && stalledStop.tdms.framesWritten === 0
            && outputLines.slice(stallLines).filter((line) => line.startsWith('TDMS: stalled') || line.startsWith('TDMS: writing again')).join('\n') === stallLine,
          `a stall that lasts until Stop is in the stop beacon, and the Output says it once (got ${JSON.stringify([stalledStop.tdms, outputLines.slice(stallLines)])})`);

          held = 2;
          const recoveryLines = outputLines.length;
          const recovered = await capture([png(9, 16), png(10, 16), png(11, 16)], { stop: false });
          sendFrames();
          await waitFor(() => outputLines.slice(recoveryLines).some((line) => line.startsWith('TDMS: writing again')) && beacon(recovered).tdms?.framesWritten === 1);
          const tdmsLines = outputLines.slice(recoveryLines).filter((line) => line.startsWith('TDMS: stalled') || line.startsWith('TDMS: writing again'));
          const again = beacon(recovered).tdms;
          assert(tdmsLines.length === 2 && tdmsLines[0] === stallLine && tdmsLines[1] === `TDMS: writing again: 1 frame(s), the last at ${again?.lastFrameAt}`
            && again?.state === 'writing' && again.framesWritten === 1 && beacon(recovered).state === 'capturing',
          `a commit after a stall is told in the Output and the capturing beacon (got ${JSON.stringify([tdmsLines, again])})`);
          writeFileSync(join(recovered, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
          const recoveredStop = beacon(recovered);
          assert(recoveredStop.state === 'stopped' && recoveredStop.tdms?.state === 'writing' && recoveredStop.tdms.framesWritten === 1,
            `TDMS that wrote again ends writing (got ${JSON.stringify(recoveredStop.tdms)})`);

          // A commit that ends a stall once Stop has started, here a reply still on its way, is not told in the Output:
          // the stop beacon says TDMS ended writing.
          held = 2;
          buffering = true;
          const lateRun = await capture([png(9, 16), png(10, 16), png(11, 16)], { stop: false });
          sendFrames();
          await waitFor(() => beacon(lateRun).tdms?.state === 'stalled' && buffered.length === 1);
          assert(beacon(lateRun).tdms?.state === 'stalled' && buffered.length === 1,
            `TDMS is stalled with its commit still on its way when Stop starts (got ${JSON.stringify([beacon(lateRun).tdms, buffered.length])})`);
          const lateLines = outputLines.length;
          writeFileSync(join(lateRun, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
          await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
          const lateStop = beacon(lateRun);
          const lateTdmsLines = outputLines.slice(lateLines).filter((line) => line.startsWith('TDMS: stalled') || line.startsWith('TDMS: writing again'));
          assert(lateTdmsLines.length === 0 && lateStop.state === 'stopped' && lateStop.tdms?.state === 'writing' && lateStop.tdms.framesWritten === 1,
            `a commit during Stop is not told, and the stop beacon has TDMS as it ended (got ${JSON.stringify([lateTdmsLines, lateStop.tdms])})`);
        } finally {
          buffering = false;
          tdmsMod.CaptureTdmsSink = RealSink;
        }
      }

      // LBA-REQ-128: a capturing beacon asked for just before Stop (here by TDMS stopping) is not written once Stop has
      // started, whether it was still queued or already waiting for the beacon builder: Stop's beacon is the only one
      // written after it.
      {
        const tdmsMod = require(join(repoRoot, 'out', 'captureTdms.js'));
        const RealSink = tdmsMod.CaptureTdmsSink;
        let sink;
        tdmsMod.CaptureTdmsSink = class extends RealSink {
          constructor(dir, options) {
            super(dir, options);
            sink = this;
          }
        };
        const fs = require('node:fs');
        const realWriteFileSync = fs.writeFileSync;
        try {
          for (const [when, yieldFirst] of [['still queued', false], ['waiting for the beacon builder', true]]) {
            const run = await capture([png(9, 16)], { stop: false });
            spawnCalls.filter((call) => call.args?.includes('image2pipe')).at(-1).proc.sendFrames();
            for (let waited = 0; !(JSON.parse(readFileSync(join(run, 'capture-status.json'), 'utf8')).frameSource?.frames === 1 && sink.status().framesWritten === 1) && waited < 5000; waited += 10) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
            writeFileSync(join(run, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
            const statusFile = join(run, 'capture-status.json');
            const written = [];
            fs.writeFileSync = function recorded(file, data, ...rest) {
              if (typeof file === 'string' && resolvePath(file) === resolvePath(statusFile)) written.push(JSON.parse(String(data)).state);
              return realWriteFileSync.call(this, file, data, ...rest);
            };
            try {
              sink.stop('a test stop', 'TDMS_TEST');
              if (yieldFirst) await Promise.resolve();
              await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
            } finally {
              fs.writeFileSync = realWriteFileSync;
            }
            const final = JSON.parse(readFileSync(statusFile, 'utf8'));
            assert(JSON.stringify(written) === JSON.stringify(['stopped']) && final.tdms?.state === 'stopped' && final.tdms.code === 'TDMS_TEST',
              `a capturing beacon ${when} when Stop starts is not written (got ${JSON.stringify([written, final.tdms])})`);
          }
        } finally {
          fs.writeFileSync = realWriteFileSync;
          tdmsMod.CaptureTdmsSink = RealSink;
        }
      }

      // LBA-SYS-REQ-005: TDMS asks the capture's own ring how far the PNG frames are behind, and gives way to them.
      const realBacklog = ringMod.CaptureRing.prototype.backlogFraction;
      const sinkProto = require(join(repoRoot, 'out', 'captureTdms.js')).CaptureTdmsSink.prototype;
      const realUpdate = sinkProto.updateBacklog;
      let updates = 0;
      ringMod.CaptureRing.prototype.backlogFraction = () => 0.5;
      sinkProto.updateBacklog = function counted() { updates += 1; return realUpdate.call(this); };
      let behind;
      try {
        behind = await capture([png(9, 16), png(10, 16)]);
      } finally {
        ringMod.CaptureRing.prototype.backlogFraction = realBacklog;
        sinkProto.updateBacklog = realUpdate;
      }
      const behindJson = JSON.parse(readFileSync(join(behind, 'tdms.json'), 'utf8'));
      assert(updates > behindJson.framesOffered, `the ring tells TDMS its backlog as frames arrive and leave it, not only when one is offered (got ${updates} updates for ${behindJson.framesOffered} frames)`);
      assert(behindJson.framesOffered === 2 && behindJson.framesSkippedBacklog === 2 && behindJson.framesWritten === 0
        && JSON.parse(readFileSync(join(behind, 'capture.json'), 'utf8')).frameCount === 2,
      `TDMS skips the frames offered while the PNG frames wait for the drive (got ${JSON.stringify(behindJson)})`);
      assert(outputLines.some((line) => line.startsWith('TDMS: 0 frame(s)') && line.endsWith('0 skipped while the writer was busy, 2 while PNG frames waited for the drive, 0 to stay within its RAM')),
        `the Output channel counts the frames TDMS gave way on (got ${JSON.stringify(outputLines.filter((l) => l.startsWith('TDMS: 0')))})`);

      // LBA-REQ-110: Stop takes the capture off the status bar at once, but while it is still finishing (here its TDMS)
      // a Capture is refused, not run beside it on the same drive, and a second Stop says it is already stopping.
      // The Output then names the first split each series lists, which is not images-00001 once recovery left it out.
      const realFinish = sinkProto.finish;
      // The gate is made before Stop starts and entry to the hook is tracked on its own, so a finish that enters late
      // still finds a gate the clean-up releases: a slow run fails, it never hangs the suite.
      let releaseFinish;
      const finishGate = new Promise((resolve) => { releaseFinish = resolve; });
      let finishEntered = false;
      sinkProto.finish = async function held() {
        finishEntered = true;
        const summary = await realFinish.call(this);
        await finishGate;
        return { ...summary, streams: summary.streams.map((s) => ({ ...s, firstSplitPath: join(s.dir, 'images-00002.tdms') })) };
      };
      let finalizing;
      let stopping;
      const warningsBeforeFinalizing = warnMessages.length;
      const infosBeforeFinalizing = infoMessages.length;
      try {
        finalizing = await capture([png(9, 16)], { stop: false });
        writeFileSync(join(finalizing, 'resources.jsonl'), `${JSON.stringify({ ms: Date.now(), cpuPct: 1, ramMb: 1, diskPct: 0, disks: [] })}\n`);
        stopping = registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
        for (let waited = 0; !finishEntered && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        assert(finishEntered, 'Stop reaches the TDMS finish');
        const runsWhileFinalizing = runs();
        const spawnsWhileFinalizing = spawnCalls.length;
        // A Capture that is not refused would wait for frames that never come: fail within 5 s instead of hanging.
        const LATE = Symbol('late');
        const within = async (pending, what) => {
          let timer;
          const result = await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(resolve, 5000, LATE); })]);
          clearTimeout(timer);
          assert(result !== LATE, `${what} returns within 5 s; a capture started beside the one that is stopping waits for frames that never come`);
        };
        await within(desktopCommand.handler(), 'a Capture while the last one is stopping');
        await within(registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler(), 'a second Stop');
        assert(warnMessages.slice(warningsBeforeFinalizing).includes('The last LabVIEW capture is still stopping. Capture again once it has stopped.')
          && runs().size === runsWhileFinalizing.size && spawnCalls.length === spawnsWhileFinalizing,
        `a Capture while the last one is stopping is refused and starts nothing (got ${JSON.stringify(warnMessages.slice(warningsBeforeFinalizing))})`);
        assert(infoMessages.slice(infosBeforeFinalizing).includes('The LabVIEW capture is already stopping.'),
          `a second Stop while the first is finishing says so (got ${JSON.stringify(infoMessages.slice(infosBeforeFinalizing))})`);
      } finally {
        releaseFinish();
        try {
          if (stopping) {
            let cleanupTimer;
            try {
              const completed = await Promise.race([
                stopping.then(() => true),
                new Promise((resolve) => { cleanupTimer = setTimeout(resolve, 5000, false); }),
              ]);
              assert(completed, 'the finishing Stop settles within 5 s during test cleanup');
            } finally {
              clearTimeout(cleanupTimer);
            }
          }
        } finally {
          sinkProto.finish = realFinish;
        }
      }
      const secondSplit = `TDMS: review ${join(finalizing, 'tdms', 'stream-0-16x16', 'images-00002.tdms')} (stream 0, 16x16) in Measurement Data Viewer (VS Code extension wovalab.tdms-viewer).`;
      assert(outputLines.includes(secondSplit), `the Output names the first split the series lists (got ${JSON.stringify(outputLines.filter((l) => l.startsWith('TDMS: review')).slice(-2))})`);
      const afterFinalizing = await capture([png(9, 16)]);
      assert(existsSync(join(afterFinalizing, 'frame-00001.png')), 'once the last capture has stopped, Capture starts again');
      const idleInfos = infoMessages.length;
      await registered.find((command) => command.id === 'labviewBenchmarkActor.stopCapture').handler();
      assert(infoMessages.slice(idleInfos).includes('No LabVIEW capture is running.'), 'with nothing stopping, Stop says no capture is running');
    } finally {
      os.freemem = realFreemem;
      pipeChunks = [];
      pipeExit = { code: 0, stderr: [] };
      delete configStore.captureStorageRoot;
      delete configStore.ffmpegPath;
      delete configStore.desktopCaptureIntervalSeconds;
      configStore.captureRingMiB = 16;
      restorePlatform();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // captureLaunch Windows body: with no resolvable LabVIEW it short-circuits at resolveLabview with the
  // "LabVIEW.exe not found" guard BEFORE spawning ffmpeg. Force win32 so the Windows body runs on any CI host;
  // labviewPath points at a guaranteed-nonexistent file so this is hermetic even on a host that HAS LabVIEW 2026.
  {
    const restorePlatform = setPlatform('win32');
    try {
      const errsBeforeNoLv = errorMessages.length;
      configStore.labviewPath = join(tmpdir(), 'lba-no-labview-here-xyz', 'LabVIEW.exe');
      await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
      delete configStore.labviewPath;
      assert(
        errorMessages.slice(errsBeforeNoLv).some((m) => /LabVIEW\.exe not found/.test(m)),
        'captureLaunch reports missing LabVIEW (resolveLabview -> null) and returns before spawning ffmpeg'
      );
    } finally {
      delete configStore.labviewPath;
      restorePlatform();
    }
    // Linux body reaches its native LabVIEW resolution guard instead of redirecting to the VM-only mprr command.
    {
      const restorePlatform = setPlatform('linux');
      try {
        const errsBeforeNoLv = errorMessages.length;
        const executedBeforeNoLv = executedCommands.length;
        configStore.labviewPath = join(tmpdir(), 'lba-no-linux-labview-here-xyz', 'labview');
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        delete configStore.labviewPath;
        assert(
          errorMessages.slice(errsBeforeNoLv).some((m) => /LabVIEW not found/.test(m) && /Linux executable/.test(m)),
          'captureLaunch reports a missing Linux LabVIEW executable',
        );
        assert(
          !executedCommands.slice(executedBeforeNoLv).includes('labviewBenchmarkActor.captureLaunchMprr'),
          'native Linux capture does not redirect to the VM-only mprr command',
        );
      } finally {
        delete configStore.labviewPath;
        restorePlatform();
      }
    }
    {
      const restorePlatform = setPlatform('linux');
      const savedDisplay = process.env.DISPLAY;
      const savedSessionType = process.env.XDG_SESSION_TYPE;
      const savedExecFileHandler = execFileHandler;
      try {
        process.env.DISPLAY = ':0';
        process.env.XDG_SESSION_TYPE = 'wayland';
        configStore.labviewPath = process.execPath;
        configStore.ffmpegPath = process.execPath;
        // LBA-REQ-107: the GNOME recording's frames cross 99,999 -> 100,000, so the re-time must follow the number.
        // LBA-REQ-112: GNOME records only when the screen changes, so each frame keeps its own time in the recording.
        const waylandBoundary = ['frame-99998.png', 'frame-99999.png', 'frame-100000.png', 'frame-100001.png'];
        const waylandTimesFile = 'wayland-frame-times.txt';
        const timesListing = (times) => times.map((t, i) => `frame:${i}    pts:${Math.round(t * 1e6)}    pts_time:${t}\nlba_frame=1\n`).join('');
        // What ffmpeg does with the extraction arguments: writes the frames to the pattern and lists their times in the
        // times file, a name relative to the folder it runs in.
        const waylandExtractor = (frameNames, times, seen) => (file, args, options) => {
          if (file === 'xdpyinfo') return { stdout: '  dimensions:    1280x800 pixels (338x211 millimeters)\n' };
          if (Array.isArray(args) && args.some((arg) => typeof arg === 'string' && arg.startsWith("select='"))) {
            seen.push({ args, cwd: options?.cwd });
            for (const name of frameNames) writeFileSync(join(dirname(args.at(-1)), name), 'x');
            const listed = /:file=([^,:]+)$/.exec(args[args.indexOf('-vf') + 1])?.[1];
            if (options?.cwd && listed) writeFileSync(join(options.cwd, listed), timesListing(times));
          }
          return { stdout: '' };
        };
        const waylandRuns = [];
        execFileHandler = waylandExtractor(waylandBoundary, [0, 0.1, 0.35, 0.4], waylandRuns);
        const captureRoot = join(gsRoot, 'captures');
        const dirsBefore = existsSync(captureRoot) ? readdirSync(captureRoot).length : 0;
        const spawnsBefore = spawnCalls.length;
        const errorsBefore = errorMessages.length;
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        let dirsAfter = existsSync(captureRoot) ? readdirSync(captureRoot).length : 0;
        const waylandSpawns = spawnCalls.slice(spawnsBefore);
        const gnomeRecorderSpawn = waylandSpawns.find((call) => call.file === 'gjs');
        const xvfbSpawn = waylandSpawns.find((call) => call.file === 'Xvfb');
        const ffmpegSpawn = waylandSpawns.find((call) => call.file === process.execPath && Array.isArray(call.args) && call.args.includes('x11grab'));
        const labviewSpawn = waylandSpawns.find((call) => call.file === process.execPath && Array.isArray(call.args) && call.args.length === 0);
        assert(
          !errorMessages.slice(errorsBefore).some((m) => /requires an Xorg session/.test(m)),
          'native Linux capture no longer rejects a Wayland host',
        );
        assert(dirsAfter === dirsBefore + 1, 'Wayland capture creates one capture directory');
        assert(gnomeRecorderSpawn && gnomeRecorderSpawn.args.includes('-c'), 'Wayland capture starts the persistent GNOME Shell recorder');
        assert(!xvfbSpawn, 'Wayland capture never starts a hidden Xvfb display');
        assert(!ffmpegSpawn, 'Wayland capture does not x11grab the incomplete rootless Xwayland display');
        assert(labviewSpawn?.opts?.env === undefined, 'LabVIEW inherits the operator-visible Wayland session');
        const waylandVideo = `${gnomeRecorderSpawn.args.at(-1)}.mp4`;
        writeFileSync(waylandVideo, 'mp4');
        await registered.find((r) => r.id === 'labviewBenchmarkActor.stopCapture').handler();
        assert(gnomeRecorderSpawn.proc.killed === true && gnomeRecorderSpawn.proc.signal === 'SIGINT', 'stopping capture asks GNOME Shell to finalize the visible recording');
        const waylandDir = dirname(waylandVideo);
        const waylandTimes = waylandBoundary.map((name) => statSync(join(waylandDir, name)).mtimeMs);
        assert(
          [0, 100, 350, 400].every((ms, i) => Math.abs(waylandTimes[i] - waylandTimes[0] - ms) < 1),
          `Wayland frames 99,998 to 100,001 keep their own times in the recording in numeric order, got ${waylandTimes.map((t) => (t - waylandTimes[0]).toFixed(1)).join(',')}`,
        );
        const [waylandRun] = waylandRuns;
        assert(waylandRuns.length === 1 && waylandRun.cwd === waylandDir && !existsSync(join(waylandDir, waylandTimesFile)),
          `ffmpeg runs in the run folder, where it lists the frame times, and the list is removed after use (got ${JSON.stringify(waylandRun?.cwd)})`);
        const waylandFilter = waylandRun.args[waylandRun.args.indexOf('-vf') + 1];
        assert(waylandFilter.includes('t*12') && !/(^|,)fps=/.test(waylandFilter) && waylandRun.args.slice(-3).join(' ') === `-vsync passthrough ${waylandRun.args.at(-1)}`,
          `the recording's frames are selected at most one per 1/12 s, never resampled, and written with no copy added (got ${JSON.stringify(waylandRun.args)})`);

        // LBA-REQ-112: GNOME Shell takes whole frame rates, so a 12.5 fps maximum records at 13 and keeps at most one
        // frame per 1/12.5 s; with ffmpeg 5.1 or later the frames are written with -fps_mode passthrough.
        configStore.captureMaxFps = 12.5;
        const fractionalBoundary = ['frame-00001.png', 'frame-00002.png', 'frame-00003.png'];
        const fractionalRuns = [];
        execFileHandler = waylandExtractor(fractionalBoundary, [0, 0.16, 0.24], fractionalRuns);
        spawnSyncHandler = (command, args, options) => (args?.[0] === '-version' ? { stdout: 'ffmpeg version 8.1.2-essentials_build-www.gyan.dev\n', stderr: '', status: 0 } : realChildProcess.spawnSync(command, args, options));
        const fractionalSpawnsBefore = spawnCalls.length;
        let fractionalRecorder;
        try {
          await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
          fractionalRecorder = spawnCalls.slice(fractionalSpawnsBefore).find((call) => call.file === 'gjs');
          assert(fractionalRecorder?.args.some((arg) => arg.includes('framerate: new GLib.Variant("i", 13)')), 'GNOME Shell records at the maximum rounded up to a whole frame rate');
          writeFileSync(`${fractionalRecorder.args.at(-1)}.mp4`, 'mp4');
          await registered.find((r) => r.id === 'labviewBenchmarkActor.stopCapture').handler();
        } finally {
          spawnSyncHandler = (...args) => realChildProcess.spawnSync(...args);
          delete configStore.captureMaxFps;
        }
        const extraction = fractionalRuns[0]?.args ?? [];
        const extractionFilter = extraction[extraction.indexOf('-vf') + 1] ?? '';
        assert(extractionFilter.includes('round(t*12.5)') && !/(^|,)fps=/.test(extractionFilter) && extraction.slice(-3).join(' ') === `-fps_mode passthrough ${extraction.at(-1)}`,
          `the recording keeps at most one frame per 1/12.5 s, written with -fps_mode passthrough (got ${JSON.stringify(extraction)})`);
        const fractionalDir = dirname(fractionalRecorder.args.at(-1));
        const fractionalTimes = fractionalBoundary.map((name) => statSync(join(fractionalDir, name)).mtimeMs);
        assert([0, 160, 240].every((ms, i) => Math.abs(fractionalTimes[i] - fractionalTimes[0] - ms) < 1),
          `frames kept below the 12.5 fps maximum keep their own times (got ${fractionalTimes.map((t) => (t - fractionalTimes[0]).toFixed(1)).join(',')})`);
        assert(JSON.parse(readFileSync(join(fractionalDir, 'capture-meta.json'), 'utf8')).framesPerSecond === 12.5, 'the Wayland capture records its 12.5 fps maximum');
        // LBA-REQ-117: the Wayland frames are timed by their timestamps in the GNOME recording, from the capture's start.
        const fractionalRecord = JSON.parse(readFileSync(join(fractionalDir, 'capture.json'), 'utf8'));
        const fractionalMeta = JSON.parse(readFileSync(join(fractionalDir, 'capture-meta.json'), 'utf8'));
        assert(fractionalMeta.frameClock === 'recording' && fractionalRecord.meta?.frameClock === 'recording' && !('frameClockReason' in fractionalMeta)
          && !existsSync(join(fractionalDir, 'frame-grab-times.txt')),
          `capture-meta.json and capture.json say the Wayland frames are timed by the recording (got ${JSON.stringify(fractionalMeta)})`);
        const fractionalMs = fractionalRecord.frames.map((frame) => Number(frame.tMs));
        assert(fractionalMs.length === 3
          && outputLines.some((line) => line.startsWith('capture stopped: 3 frames, 8.33 fps achieved (maximum 12.5 fps) -> correlator @ frame ')),
        `the Output reports the 8.33 fps the recording gave, not the maximum (got ${JSON.stringify(outputLines.filter((line) => line.startsWith('capture stopped')).slice(-1))})`);

        // LBA-REQ-112: a frame ffmpeg wrote but did not time cannot be placed, so Stop fails the capture.
        const untimedRuns = [];
        execFileHandler = waylandExtractor(['frame-00001.png', 'frame-00002.png', 'frame-00003.png'], [0, 0.1], untimedRuns);
        const untimedSpawnsBefore = spawnCalls.length;
        const untimedErrors = errorMessages.length;
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        const untimedRecorder = spawnCalls.slice(untimedSpawnsBefore).find((call) => call.file === 'gjs');
        writeFileSync(`${untimedRecorder.args.at(-1)}.mp4`, 'mp4');
        await registered.find((r) => r.id === 'labviewBenchmarkActor.stopCapture').handler();
        const untimedDir = dirname(untimedRecorder.args.at(-1));
        const untimedStatus = JSON.parse(readFileSync(join(untimedDir, 'capture-status.json'), 'utf8'));
        assert(untimedRuns.length === 1 && untimedStatus.state === 'failed'
          && untimedStatus.error === 'ffmpeg took 3 frame(s) from the GNOME recording but timed 2'
          && errorMessages.slice(untimedErrors).some((m) => /Finalize visible Wayland capture/.test(m) && /timed 2/.test(m))
          && !existsSync(join(untimedDir, waylandTimesFile)) && !existsSync(join(untimedDir, 'capture.json')),
        `untimed Wayland frames fail the capture (got ${JSON.stringify(untimedStatus)} / ${JSON.stringify(errorMessages.slice(untimedErrors))})`);

        // LBA-REQ-116: GNOME's frames are seen only in its recording at Stop, so nothing is timed; its exit during the
        // capture is warned of and recorded, and Stop still takes the frames from what it recorded.
        execFileHandler = waylandExtractor(['frame-00001.png', 'frame-00002.png'], [0, 0.1], []);
        const exitedSpawnsBefore = spawnCalls.length;
        const exitedWarnings = warnMessages.length;
        const exitedErrors = errorMessages.length;
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        const exitedRecorder = spawnCalls.slice(exitedSpawnsBefore).find((call) => call.file === 'gjs');
        const exitedDir = dirname(exitedRecorder.args.at(-1));
        writeFileSync(`${exitedRecorder.args.at(-1)}.mp4`, 'mp4');
        exitedRecorder.proc.kill();
        const gnomeExit = () => JSON.parse(readFileSync(join(exitedDir, 'capture-status.json'), 'utf8')).frameSource;
        for (let waited = 0; gnomeExit()?.state !== 'stopped' && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        const exitedSource = gnomeExit();
        assert(exitedSource?.state === 'stopped' && exitedSource.reason === 'the GNOME Shell recorder exited with exit code 0 during the capture' && exitedSource.exitCode === 0
          && exitedSource.frames === null && exitedSource.stallThresholdMs === null && exitedSource.lastFrameAt === null && /^READY:/.test(exitedSource.stderrTail ?? '')
          && warnMessages.slice(exitedWarnings).includes("The capture's frame source stopped: the GNOME Shell recorder exited with exit code 0 during the capture. It is not restarted; Stop the capture to keep the frames taken so far."),
        `a GNOME recorder that exits during the capture is warned of and recorded, with no frame count or threshold (got ${JSON.stringify([exitedSource, warnMessages.slice(exitedWarnings)])})`);
        await registered.find((r) => r.id === 'labviewBenchmarkActor.stopCapture').handler();
        const exitedStatus = JSON.parse(readFileSync(join(exitedDir, 'capture-status.json'), 'utf8'));
        assert(exitedStatus.state === 'stopped' && exitedStatus.frameCount === 2 && exitedStatus.frameSource?.state === 'stopped'
          && errorMessages.length === exitedErrors && warnMessages.length === exitedWarnings + 1,
        `Stop still takes the GNOME recording's frames after its recorder exited (got ${JSON.stringify([exitedStatus, errorMessages.slice(exitedErrors)])})`);
        dirsAfter = readdirSync(captureRoot).length;

        delete process.env.DISPLAY;
        process.env.XDG_SESSION_TYPE = 'x11';
        const x11FailureSpawnsBefore = spawnCalls.length;
        const missingDisplayErrors = errorMessages.length;
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        assert(
          errorMessages.slice(missingDisplayErrors).some((m) => /requires DISPLAY/.test(m)),
          'native Linux capture validates DISPLAY before creating a capture beacon',
        );
        assert((existsSync(captureRoot) ? readdirSync(captureRoot).length : 0) === dirsAfter, 'missing DISPLAY leaves no stale capture directory');

        process.env.DISPLAY = ':0';
        execFileHandler = () => { throw 'xdpyinfo unavailable'; };
        const xdpyErrors = errorMessages.length;
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        assert(
          errorMessages.slice(xdpyErrors).some((m) => /Unable to resolve the full X11 desktop dimensions/.test(m)),
          'native Linux capture reports xdpyinfo failure before creating a capture beacon',
        );
        assert((existsSync(captureRoot) ? readdirSync(captureRoot).length : 0) === dirsAfter, 'xdpyinfo failure leaves no stale capture directory');
        assert(spawnCalls.length === x11FailureSpawnsBefore, 'all X11 preflight failures occur before child process launch');

        execFileHandler = () => { throw new Error('xdpyinfo failed'); };
        await registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();
        assert((existsSync(captureRoot) ? readdirSync(captureRoot).length : 0) === dirsAfter, 'Error-shaped xdpyinfo failure also leaves no stale capture directory');
      } finally {
        delete configStore.labviewPath;
        delete configStore.ffmpegPath;
        execFileHandler = savedExecFileHandler;
        if (savedDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = savedDisplay;
        if (savedSessionType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = savedSessionType;
        restorePlatform();
      }
    }
  }
  await registered.find((r) => r.id === 'labviewBenchmarkActor.stopCapture').handler();
  assert(
    infoMessages.some((m) => /No LabVIEW capture is running/.test(m)),
    'stopCapture reports no active capture'
  );

  // ffmpeg pre-flight (v1.0.0 "spawn ffmpeg.exe ENOENT" fix, LBA-REQ-009): resolveFfmpegChecked returns null unless
  // ffmpeg is a spawnable binary, so the capture fails FAST with an actionable prompt instead of a raw spawn error.
  {
    assert(ext.ffmpegRunnable(process.execPath) === true, 'ffmpegRunnable detects a spawnable binary (node stands in)');
    assert(ext.ffmpegRunnable(join(tmpdir(), 'no-such-ffmpeg-xyz')) === false, 'ffmpegRunnable is false for a missing binary');
    spawnSyncHandler = () => { throw new Error('probe failed'); };
    assert(ext.ffmpegRunnable('ffmpeg') === false, 'ffmpegRunnable contains a thrown probe failure');
    spawnSyncHandler = () => ({ error: Object.assign(new Error('spawnSync ffmpeg ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
    assert(ext.ffmpegRunnable('ffmpeg') === true, 'ffmpegRunnable counts a probe that timed out as spawned (a first start slowed by a scan)');
    spawnSyncHandler = () => ({ error: Object.assign(new Error('spawnSync ffmpeg EACCES'), { code: 'EACCES' }) });
    assert(ext.ffmpegRunnable('ffmpeg') === false, 'ffmpegRunnable is false for a probe that could not start');
    spawnSyncHandler = (...args) => realChildProcess.spawnSync(...args);
    configStore.ffmpegPath = process.execPath;
    assert(ext.resolveFfmpegChecked() === process.execPath, 'resolveFfmpegChecked returns a configured runnable ffmpeg');
    // A GNOME Stop runs ffmpeg in the run folder (LBA-REQ-112), so a configured relative path is made absolute first.
    configStore.ffmpegPath = ` ${relativePath(process.cwd(), process.execPath)} `;
    assert(ext.resolveFfmpegChecked() === resolvePath(process.execPath), `resolveFfmpegChecked makes a configured relative path absolute (got ${ext.resolveFfmpegChecked()})`);
    const savedPathBare = process.env.PATH;
    process.env.PATH = dirname(process.execPath);
    configStore.ffmpegPath = basename(process.execPath);
    try {
      assert(ext.resolveFfmpegChecked() === basename(process.execPath), 'resolveFfmpegChecked leaves a configured bare command for PATH to find');
    } finally {
      process.env.PATH = savedPathBare;
    }
    configStore.ffmpegPath = join(tmpdir(), 'no-such-ffmpeg-xyz');
    assert(ext.resolveFfmpegChecked() === null, 'resolveFfmpegChecked rejects a configured-but-unspawnable ffmpeg');
    delete configStore.ffmpegPath;
    const ladRoot = join(tmpdir(), 'lba-test-localappdata-' + Date.now());
    mkdirSync(join(ladRoot, 'lba'), { recursive: true });
    writeFileSync(join(ladRoot, 'lba', 'ffmpeg.exe'), '');
    const savedLad = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = ladRoot;
    assert(ext.resolveFfmpegChecked() === join(ladRoot, 'lba', 'ffmpeg.exe'), 'resolveFfmpegChecked honours the staged %LOCALAPPDATA%\\lba\\ffmpeg.exe');
    rmSync(ladRoot, { recursive: true, force: true });
    if (savedLad === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLad;
    // issue #405: a winget-installed ffmpeg (the "Install ffmpeg (winget)" button) symlinks ffmpeg.exe under
    // %LOCALAPPDATA%\Microsoft\WinGet\Links and adds that dir to the USER PATH; the extension-host process keeps the
    // PRE-install PATH (Reload Window does NOT refresh it), so resolveFfmpegChecked must find the freshly installed
    // ffmpeg via the stable winget Links location EVEN WHEN it is not on this process's (stale) PATH.
    const wgRoot = join(tmpdir(), 'lba-test-winget-links-' + Date.now());
    const wgLinks = join(wgRoot, 'Microsoft', 'WinGet', 'Links');
    mkdirSync(wgLinks, { recursive: true });
    const wgFfmpeg = join(wgLinks, 'ffmpeg.exe');
    copyFileSync(process.execPath, wgFfmpeg); // a real spawnable binary (node stands in) so ffmpegRunnable passes
    try { chmodSync(wgFfmpeg, 0o755); } catch { /* no-op on Windows */ }
    const savedPathWg = process.env.PATH;
    const savedLadWg = process.env.LOCALAPPDATA;
    process.env.PATH = join(tmpdir(), 'lba-no-ffmpeg-here-xyz'); // ffmpeg NOT on this (stale) process PATH
    process.env.LOCALAPPDATA = wgRoot;
    try {
      assert(ext.resolveFfmpegChecked() === wgFfmpeg, 'resolveFfmpegChecked finds a winget-installed ffmpeg (WinGet\\Links) not on the stale PATH (issue #405)');
    } finally {
      process.env.PATH = savedPathWg;
      if (savedLadWg === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLadWg;
      rmSync(wgRoot, { recursive: true, force: true });
    }
    // Some WinGet package managers do not create the optional Links shim. Gyan.FFmpeg still lives under the
    // package store, so detect its real bin\ffmpeg.exe without relying on a new terminal PATH.
    const wgPackageRoot = join(tmpdir(), 'lba-test-winget-package-' + Date.now());
    const wgPackageBin = join(wgPackageRoot, 'Microsoft', 'WinGet', 'Packages', 'Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe', 'ffmpeg-9.0-full_build', 'bin');
    mkdirSync(wgPackageBin, { recursive: true });
    const wgPackageFfmpeg = join(wgPackageBin, 'ffmpeg.exe');
    copyFileSync(process.execPath, wgPackageFfmpeg);
    try { chmodSync(wgPackageFfmpeg, 0o755); } catch { /* no-op on Windows */ }
    const savedPathPackage = process.env.PATH;
    const savedLadPackage = process.env.LOCALAPPDATA;
    process.env.PATH = join(tmpdir(), 'lba-no-ffmpeg-here-xyz');
    process.env.LOCALAPPDATA = wgPackageRoot;
    try {
      assert(ext.resolveFfmpegChecked() === wgPackageFfmpeg, 'resolveFfmpegChecked finds Gyan.FFmpeg in the WinGet package store when Links is absent');
    } finally {
      process.env.PATH = savedPathPackage;
      if (savedLadPackage === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLadPackage;
      rmSync(wgPackageRoot, { recursive: true, force: true });
    }
    // absent everywhere: clear PATH *and* point %LOCALAPPDATA% at a staged-ffmpeg-free dir so the `ffmpeg` probe
    // ENOENTs even on a host that HAS ffmpeg on PATH or staged under %LOCALAPPDATA%\lba\ffmpeg.exe (the reviewer WIN VM).
    const savedPath = process.env.PATH;
    const savedLadAbsent = process.env.LOCALAPPDATA;
    process.env.PATH = join(tmpdir(), 'lba-no-ffmpeg-here-xyz');
    process.env.LOCALAPPDATA = join(tmpdir(), 'lba-no-localappdata-ffmpeg-xyz');
    try {
      assert(ext.resolveFfmpegChecked() === null, 'resolveFfmpegChecked returns null when ffmpeg is absent everywhere');
    } finally {
      process.env.PATH = savedPath;
      if (savedLadAbsent === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLadAbsent;
    }
  }

  // ffmpeg pre-flight remediation flow (v1.0.0 ENOENT complaint): with LabVIEW present but ffmpeg absent,
  // captureLaunch prompts Install/download/set-path and aborts BEFORE creating any capture. Force win32 so the
  // Windows body runs deterministically on any CI host.
  {
    const restorePlatform = setPlatform('win32');
    const savedPath = process.env.PATH;
    const savedLadPrompt = process.env.LOCALAPPDATA;
    try {
      process.env.PATH = join(tmpdir(), 'lba-no-ffmpeg-here-xyz'); // force ffmpeg-absent (the dev host may have ffmpeg)
      process.env.LOCALAPPDATA = join(tmpdir(), 'lba-no-localappdata-ffmpeg-xyz'); // ...and no %LOCALAPPDATA%\lba\ffmpeg.exe (the reviewer WIN VM stages one)
      configStore.labviewPath = process.execPath; // resolveLabview -> non-empty -> passes the LabVIEW guard
      const cap = () => registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunch').handler();

      const n0 = errorMessages.length;
      const s0 = sentCommands.length;
      const i0 = infoMessages.length;
      errorResponseQueue.push('Install ffmpeg (winget)');
      await cap();
      assert(errorMessages.slice(n0).some((m) => /ffmpeg is required/i.test(m)), 'captureLaunch prompts when ffmpeg is missing');
      assert(sentCommands.slice(s0).some((c) => /winget install/i.test(c)), 'the Install button runs winget');
      assert(
        infoMessages.slice(i0).some((m) => /fully close every VS Code window/i.test(m)),
        'the Install button explains the required full VS Code restart',
      );
      const restartErrorCount = errorMessages.length;
      const restartCommandCount = sentCommands.length;
      await cap();
      assert(
        errorMessages.slice(restartErrorCount).some((m) => /do not reinstall ffmpeg/i.test(m)),
        'a second capture in the same extension session requires restart instead of offering reinstall',
      );
      assert(
        sentCommands.length === restartCommandCount,
        'the restart-required guard does not launch a duplicate winget install',
      );
      const retryExternalCount = openedExternal.length;
      errorResponseQueue.push('Retry ffmpeg setup\u2026');
      errorResponseQueue.push('Download ffmpeg\u2026');
      await cap();
      assert(
        openedExternal.slice(retryExternalCount).some((u) => /ffmpeg/i.test(u)),
        'a failed or cancelled winget install can reopen the ffmpeg setup choices',
      );
      ext.resetFfmpegInstallPendingForTest();

      const e0 = openedExternal.length;
      errorResponseQueue.push('Download ffmpeg\u2026');
      await cap();
      assert(openedExternal.slice(e0).some((u) => /ffmpeg/i.test(u)), 'the Download button opens the ffmpeg builds page');

      const c0 = executedCommands.length;
      errorResponseQueue.push('Set ffmpeg path\u2026');
      await cap();
      assert(executedCommands.slice(c0).some((x) => /openSettings/i.test(x)), 'the Set-ffmpeg-path button opens the ffmpegPath setting');

      await cap(); // no button chosen -> aborts cleanly (covers the no-choice branch)
    } finally {
      delete configStore.labviewPath;
      process.env.PATH = savedPath;
      if (savedLadPrompt === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLadPrompt;
      restorePlatform();
    }
  }

  // captureLaunchMprr (cross-platform mprr capture, LBA-REQ-009): drive the FULL command with a mocked `node`
  // spawn of the mprr runner -- success (trend written -> info + Open Trend JSON), the info-dismissed branch, a
  // non-zero exit, a spawn error, and the runner-missing / no-workspace guards. The real capture runs live
  // against a VM (proven separately); only the extension glue is exercised here.
  {
    const mprr = () => registered.find((r) => r.id === 'labviewBenchmarkActor.captureLaunchMprr').handler();
    configStore.mprrSshPort = '';
    configStore.mprrVncPort = '';
    configStore.mprrTargetVm = 'actor';
    spawnMode = { code: 0 };
    infoResponseQueue.push('Open Trend JSON');
    const infoBefore = infoMessages.length;
    await mprr();
    assert(
      infoMessages.slice(infoBefore).some((m) => /launchMs mean 1866/.test(m)),
      'captureLaunchMprr reports the captured launchMs trend on success + offers Open Trend JSON'
    );
    spawnMode = { code: 0 }; // success again, info dismissed -> the open-doc branch is skipped
    await mprr();
    spawnMode = { code: 0, invalidTrend: true };
    await mprr();
    spawnMode = { code: 1 };
    const errBefore = errorMessages.length;
    await mprr();
    assert(
      errorMessages.slice(errBefore).some((m) => /mprr capture failed \(exit 1\)/.test(m)),
      'captureLaunchMprr surfaces a non-zero exit as an error'
    );
    spawnMode = { error: true };
    const errBefore2 = errorMessages.length;
    await mprr();
    assert(
      errorMessages.slice(errBefore2).some((m) => /mprr capture failed to start/.test(m)),
      'captureLaunchMprr surfaces a spawn error'
    );
    const savedFoldersMprr = mockVscode.workspace.workspaceFolders;
    mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: tmpdir(), path: tmpdir() } }];
    const errBefore3 = errorMessages.length;
    await mprr();
    assert(
      errorMessages.slice(errBefore3).some((m) => /mprr runner not found/.test(m)),
      'captureLaunchMprr guards on a workspace missing the mprr runner'
    );
    mockVscode.workspace.workspaceFolders = undefined;
    const errBefore4 = errorMessages.length;
    await mprr();
    assert(
      errorMessages.slice(errBefore4).some((m) => /needs the labview-benchmark-actor repo open/.test(m)),
      'captureLaunchMprr guards on no workspace folder'
    );
    mockVscode.workspace.workspaceFolders = savedFoldersMprr;

    // LBA-REQ-108: the mprr command runs the same storage guard and writes LBA_OUT under the configured root.
    const mprrRoot = mkdtempSync(join(tmpdir(), 'lba-mprr-root-'));
    try {
      const runnerStarts = () => spawnCalls.filter((call) => call.file === 'node').length;
      const refusedMprr = async (pattern, label) => {
        const errorsBefore = errorMessages.length;
        const startsBefore = runnerStarts();
        await mprr();
        const errors = errorMessages.slice(errorsBefore);
        assert(errors.some((message) => pattern.test(message)), `${label} (got ${JSON.stringify(errors)})`);
        assert(runnerStarts() === startsBefore, `${label}: the mprr runner is not started`);
      };
      configStore.captureStorageRoot = join(mprrRoot, 'unplugged');
      await refusedMprr(/^Capture LabVIEW Launch \(mprr\) failed: Capture storage root .*unplugged does not exist/, 'a missing root refuses the mprr capture');
      assert(!existsSync(join(mprrRoot, 'unplugged')), 'the mprr capture does not create a missing root');
      configStore.captureStorageRoot = mprrRoot;
      configStore.captureMinFreeGiB = 1e6;
      await refusedMprr(/less than labviewBenchmarkActor\.captureMinFreeGiB \(1000000\.0 GiB\)/, 'a root below captureMinFreeGiB refuses the mprr capture');
      assert(!existsSync(join(mprrRoot, 'captures')), 'a refused mprr capture leaves no output folder');
      configStore.captureMinFreeGiB = 0;
      spawnMode = { code: 0 };
      const callsBefore = spawnCalls.length;
      await mprr();
      const outTrend = spawnCalls.slice(callsBefore).find((call) => call.file === 'node')?.opts?.env?.LBA_OUT ?? '';
      assert(
        outTrend.startsWith(join(mprrRoot, 'captures') + sep) && /mprr-\d+[\\/]trend\.json$/.test(outTrend) && existsSync(outTrend),
        `the configured root receives the mprr LBA_OUT trend (got ${outTrend})`
      );
    } finally {
      delete configStore.captureStorageRoot;
      configStore.captureMinFreeGiB = 0;
      rmSync(mprrRoot, { recursive: true, force: true });
    }
    delete configStore.mprrSshPort;
    delete configStore.mprrVncPort;
    delete configStore.mprrTargetVm;
  }

  // Open Frame Correlator, three ways. First with NO captures on disk (a clean nonexistent dir): it guides
  // the user to run Capture LabVIEW Launch (the empty-captures branch).
  rmSync(gsRoot, { recursive: true, force: true });
  await registered.find((r) => r.id === 'labviewBenchmarkActor.openFrameCorrelator').handler();
  assert(
    infoMessages.some((m) => /No LabVIEW capture yet/.test(m)),
    'openFrameCorrelator with no captures guides the user to Capture LabVIEW Launch'
  );
  // ...and when the user clicks the guidance button, it dispatches the capture command.
  infoResponseQueue.push('Capture LabVIEW Launch');
  await registered.find((r) => r.id === 'labviewBenchmarkActor.openFrameCorrelator').handler();
  assert(
    executedCommands.includes('labviewBenchmarkActor.captureLaunch'),
    'picking the guidance button dispatches labviewBenchmarkActor.captureLaunch'
  );
  // ...and with a real VM-local capture on disk, it loads the latest capture.json and RENDERS the frame
  // correlator webview (openCorrelatorForCapture: the staged frame-correlator.mjs builder + per-frame webview
  // URIs). A minimal launch-capture@1 fixture under the (real) globalStorage captures dir drives it.
  const captureRunDir = join(gsRoot, 'captures', 'run-20260731');
  mkdirSync(captureRunDir, { recursive: true });
  writeFileSync(join(captureRunDir, 'capture.json'), JSON.stringify({
    frameCount: 2,
    counterKeys: ['cpuTotalPct', 'memAvailableMb'],
    frames: [
      { index: 0, tMs: 0, cpuPct: 10, ramMb: 2000, diskPct: 1, counters: { cpuTotalPct: 10, memAvailableMb: 4000 }, image: 'frame-00000.png' },
      { index: 1, tMs: 83, cpuPct: 12, ramMb: 2010, diskPct: 2, counters: { cpuTotalPct: 12, memAvailableMb: 3990 }, image: 'frame-00001.png' },
    ],
  }));
  const panelsBeforeCorrelator = panels.length;
  await registered.find((r) => r.id === 'labviewBenchmarkActor.openFrameCorrelator').handler();
  assert(panels.length === panelsBeforeCorrelator + 1, 'openFrameCorrelator renders a webview panel from the latest capture on disk');
  assert(/fc-root|Content-Security-Policy/.test(panels[panels.length - 1].webview.html), 'the frame-correlator webview HTML is built from the capture record');
  // v2: the capture's per-frame counters{} flow through openCorrelatorForCapture into the webview model island.
  {
    const island = JSON.parse(panels[panels.length - 1].webview.html.match(/<script id="fc-model"[^>]*>([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<'));
    assert(island.frames[0].counters && island.frames[0].counters.cpuTotalPct === 10, 'the correlator passes the capture v2 counters{} through to the webview');
  }
  // a CLICK marker posted by the webview is persisted into the capture metadata ("mouse click -> label in
  // metadata"); unrelated / empty messages are ignored; reopening the correlator seeds the persisted markers.
  const corrPanel = panels[panels.length - 1];
  corrPanel.webview._msgHandler(undefined); // ignored (!msg)
  corrPanel.webview._msgHandler({ type: 'noise' }); // ignored (type mismatch)
  corrPanel.webview._msgHandler({ type: 'frame-marker' }); // ignored (!marker)
  corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-83-1', instantMs: 83, frameIndex: 1, kind: 'user-click', imageGrab: { admitted: true, deltaMs: 0 } } });
  corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-0-2', instantMs: 0, frameIndex: 0, kind: 'user-click', imageGrab: { admitted: true, deltaMs: 0 } } });
  const persisted = JSON.parse(readFileSync(join(captureRunDir, 'capture.json'), 'utf8'));
  assert(
    Array.isArray(persisted.markers) && persisted.markers.length === 2 && persisted.markers[0].frameIndex === 1,
    'posted frame-markers are appended to capture.json metadata (unrelated/empty messages ignored)'
  );
  assert(corrPanel.webview._posted.length === 0, 'a marker added without a request number is not answered');
  await registered.find((r) => r.id === 'labviewBenchmarkActor.openFrameCorrelator').handler();
  assert(/m-83-1/.test(panels[panels.length - 1].webview.html), 'reopening the correlator seeds the persisted markers back into the webview');
  // LBA-REQ-114: a labelled marker is stored with its label trimmed; a label the shared check refuses (over 80
  // characters, or only spaces) is not stored and capture.json is not written. Each add with a request number is
  // answered, with why capture.json did not store it.
  {
    const capturePath = join(captureRunDir, 'capture.json');
    const storedMarkers = () => JSON.parse(readFileSync(capturePath, 'utf8')).markers;
    let linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-83-3', instantMs: 83, frameIndex: 1, kind: 'user-marker', label: '  dialog opens  ', imageGrab: { admitted: true, deltaMs: 0 } }, add: 1 });
    assert(storedMarkers().length === 3 && storedMarkers()[2].label === 'dialog opens' && storedMarkers()[2].kind === 'user-marker', 'a labelled user-marker is stored with its label trimmed');
    assert(outputLines.slice(linesBefore).some((l) => /^persisted frame-marker @frame 1 \(3 total\) to /.test(l)), 'the Output channel names the stored marker');
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-add","add":1}', 'the stored add is answered with its request number');
    corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-0-4', instantMs: 0, frameIndex: 0, kind: 'user-marker', label: ` ${'y'.repeat(80)} ` }, add: 2 });
    assert(storedMarkers().length === 4 && storedMarkers()[3].label === 'y'.repeat(80), 'an 80-character label (after trimming) is stored');
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-add","add":2}', 'that add is answered too');
    for (const [label, reason] of [['z'.repeat(81), 'label must be at most 80 characters'], ['   ', 'label must be a non-empty string']]) {
      const bytes = readFileSync(capturePath, 'utf8');
      linesBefore = outputLines.length;
      corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-0-9', instantMs: 0, frameIndex: 0, kind: 'user-marker', label }, add: 3 });
      assert(readFileSync(capturePath, 'utf8') === bytes, `a marker label of ${label.length} characters is refused; capture.json is unchanged`);
      assert(outputLines.slice(linesBefore).some((l) => /^frame-marker refused \(label must be (at most 80 characters|a non-empty string)\), capture\.json is unchanged: \{"id":"m-0-9"/.test(l)), `the refusal is named in the Output channel (got ${JSON.stringify(outputLines.slice(linesBefore))})`);
      assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === JSON.stringify({ type: 'frame-marker-add', add: 3, failed: reason }), `the refused add is answered with the refusal (got ${JSON.stringify(corrPanel.webview._posted.at(-1))})`);
    }
    // #138: an exact twin of a stored marker is not stored, and the correlator, which shows it, is told so
    {
      const bytes = readFileSync(capturePath, 'utf8');
      linesBefore = outputLines.length;
      corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-83-5', instantMs: 83, frameIndex: 1, kind: 'user-click' }, add: 4 });
      assert(readFileSync(capturePath, 'utf8') === bytes, 'an exact twin of a stored marker is not stored; capture.json is byte-identical');
      assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-add","add":4,"failed":"capture.json already holds an exact twin of it"}', `the twin's add is answered as not stored (got ${JSON.stringify(corrPanel.webview._posted.at(-1))})`);
      assert(outputLines.slice(linesBefore).some((l) => /^frame-marker not stored \(capture\.json already holds an exact twin of it\), capture\.json is unchanged: \{"id":"m-83-5"/.test(l)), `the twin is named in the Output channel (got ${JSON.stringify(outputLines.slice(linesBefore))})`);
      // the twin check compares the label as it would be stored, trimmed
      corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-83-7', instantMs: 83, frameIndex: 1, kind: 'user-marker', label: ' dialog opens ' }, add: 8 });
      assert(readFileSync(capturePath, 'utf8') === bytes && JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-add","add":8,"failed":"capture.json already holds an exact twin of it"}',
        `a twin whose label only differs by spaces around it is not stored either (got ${JSON.stringify(corrPanel.webview._posted.at(-1))})`);
    }
    // LBA-REQ-115: a removal names the stored marker (id, kind, instantMs and frameIndex); Undo puts it back at its index.
    const before = readFileSync(capturePath, 'utf8');
    const removedMarker = storedMarkers()[1];
    linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: removedMarker, removal: 7 });
    assert(JSON.stringify(storedMarkers().map((m) => m.id)) === JSON.stringify(['m-83-1', 'm-83-3', 'm-0-4']), 'frame-marker-removed removes exactly the stored marker it names');
    assert(outputLines.slice(linesBefore).some((l) => /^removed marker @frame 0 \(index 1\) from .*capture\.json: \{"id":"m-0-2"/.test(l)), `the removal is named in the Output channel (got ${JSON.stringify(outputLines.slice(linesBefore))})`);
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-removal","removal":7,"index":1}', 'the removal is answered with the index capture.json had the marker at, for Undo');
    const afterRemoval = readFileSync(capturePath, 'utf8');
    const answered = corrPanel.webview._posted.length;
    linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: removedMarker, removal: 8 });
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: { ...removedMarker, kind: 'user-marker' } });
    assert(readFileSync(capturePath, 'utf8') === afterRemoval, 'a removal that matches no stored marker leaves capture.json byte-identical');
    assert(outputLines.slice(linesBefore).filter((l) => /^frame-marker-removed: no stored marker matches, capture\.json is unchanged/.test(l)).length === 2, 'a removal that matches nothing is named in the Output channel');
    assert(corrPanel.webview._posted.length === answered + 1 && JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-removal","removal":8,"index":null}',
      'a removal that matches nothing is answered with no index; one without a request number is not answered');
    linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker: removedMarker, index: 1, restore: 10 });
    assert(readFileSync(capturePath, 'utf8') === before, 'frame-marker-restored puts the marker back at its index: capture.json is as before the removal');
    assert(corrPanel.webview._posted.length === answered + 2 && JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-restore","restore":10,"index":1}',
      `the restore is answered with its request number and the index capture.json got the marker back at (got ${JSON.stringify(corrPanel.webview._posted.at(-1))})`);
    assert(outputLines.slice(linesBefore).some((l) => /^restored marker @frame 0 at index 1 in .*capture\.json: \{"id":"m-0-2"/.test(l)), 'the restore is named in the Output channel');
    linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker: removedMarker, index: 0, restore: 11 });
    assert(readFileSync(capturePath, 'utf8') === before, 'restoring a marker that is already stored changes nothing');
    assert(outputLines.slice(linesBefore).some((l) => /^frame-marker-restored: not restored \(already stored, or not a marker\), capture\.json is unchanged/.test(l)), 'a refused restore is named in the Output channel');
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-restore","restore":11,"index":null}', 'a restore of a marker capture.json already holds is answered with no index');
    const beforeUnnumbered = corrPanel.webview._posted.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: storedMarkers()[0], restore: 18, add: 19 });
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker: JSON.parse(before).markers[0], index: 'x', removal: 16, add: 17 });
    assert(JSON.stringify(storedMarkers().map((m) => m.id)) === JSON.stringify(['m-0-2', 'm-83-3', 'm-0-4', 'm-83-1']), 'a restore without a valid index appends the marker');
    assert(corrPanel.webview._posted.length === beforeUnnumbered, 'a removal or a restore without its own request number is not answered, even with another kind of request number');
    // capture.json cannot be written (a directory where its atomic write stages the file): an add, a removal and a
    // restore are each answered with why, and capture.json is unchanged
    const staging = `${capturePath}.${process.pid}.tmp`;
    const unwritten = readFileSync(capturePath, 'utf8');
    mkdirSync(staging);
    linesBefore = outputLines.length;
    corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-83-6', instantMs: 83, frameIndex: 1, kind: 'user-marker', label: 'unwritten' }, add: 5 });
    const addReply = corrPanel.webview._posted.at(-1);
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: storedMarkers()[0], removal: 13 });
    const removalReply = corrPanel.webview._posted.at(-1);
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker: { id: 'm-0-7', instantMs: 0, frameIndex: 0, kind: 'user-marker', label: 'unwritten' }, index: 0, restore: 12 });
    const restoreReply = corrPanel.webview._posted.at(-1);
    rmSync(staging, { recursive: true, force: true });
    assert(readFileSync(capturePath, 'utf8') === unwritten, 'capture.json that cannot be written is unchanged');
    assert(addReply.type === 'frame-marker-add' && addReply.add === 5 && typeof addReply.failed === 'string' && addReply.failed.length > 0 && Object.keys(addReply).join() === 'type,add,failed',
      `an add capture.json could not store is answered with why (got ${JSON.stringify(addReply)})`);
    assert(removalReply.type === 'frame-marker-removal' && removalReply.removal === 13 && removalReply.index === null && typeof removalReply.failed === 'string' && removalReply.failed.length > 0,
      `a removal capture.json could not store is answered with why (got ${JSON.stringify(removalReply)})`);
    assert(restoreReply.type === 'frame-marker-restore' && restoreReply.restore === 12 && restoreReply.index === null && typeof restoreReply.failed === 'string' && restoreReply.failed.length > 0,
      `a restore capture.json could not store is answered with no index and why, so the correlator keeps the marker removed (got ${JSON.stringify(restoreReply)})`);
    assert(outputLines.slice(linesBefore).filter((l) => /^failed to persist frame-marker(-removed|-restored)?: /.test(l)).length === 3, `each failure is named in the Output channel (got ${JSON.stringify(outputLines.slice(linesBefore))})`);
  }
  // a persist failure is swallowed (corrupt capture.json -> the try/catch logs, never throws into the webview)
  writeFileSync(join(captureRunDir, 'capture.json'), 'not json{');
  corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-x', frameIndex: 3 } });
  corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker: { id: 'm-x', frameIndex: 3 }, removal: 9 });
  {
    const reply = corrPanel.webview._posted.at(-1);
    assert(reply.type === 'frame-marker-removal' && reply.removal === 9 && reply.index === null && typeof reply.failed === 'string' && reply.failed.length > 0,
      `a removal that fails to persist is answered with no index and why, so the correlator puts the marker back (got ${JSON.stringify(reply)})`);
    corrPanel.webview._msgHandler({ type: 'frame-marker', marker: { id: 'm-x', frameIndex: 3 }, add: 6 });
    const addReply = corrPanel.webview._posted.at(-1);
    assert(addReply.type === 'frame-marker-add' && addReply.add === 6 && typeof addReply.failed === 'string' && addReply.failed.length > 0,
      `an add capture.json cannot be read for is answered with why, so the correlator takes the marker off (got ${JSON.stringify(addReply)})`);
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker: { id: 'm-x', frameIndex: 3 }, index: 0, restore: 13 });
    const restoreReply = corrPanel.webview._posted.at(-1);
    assert(restoreReply.type === 'frame-marker-restore' && restoreReply.restore === 13 && restoreReply.index === null && typeof restoreReply.failed === 'string' && restoreReply.failed.length > 0,
      `a restore capture.json cannot be read for is answered with no index and why (got ${JSON.stringify(restoreReply)})`);
  }
  // a removal whose marker is not an object is still answered (the correlator's Undo waits for every answer), and so
  // are an add (as not stored) and a restore (with no index)
  for (const marker of [null, 'm-x']) {
    corrPanel.webview._msgHandler({ type: 'frame-marker-removed', marker, removal: 12 });
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-removal","removal":12,"index":null}', `a removal of ${JSON.stringify(marker)} is answered with no index`);
    corrPanel.webview._msgHandler({ type: 'frame-marker', marker, add: 7 });
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-add","add":7,"failed":"the marker is not an object"}', `an add of ${JSON.stringify(marker)} is answered as not stored`);
    corrPanel.webview._msgHandler({ type: 'frame-marker-restored', marker, index: 0, restore: 14 });
    assert(JSON.stringify(corrPanel.webview._posted.at(-1)) === '{"type":"frame-marker-restore","restore":14,"index":null}', `a restore of ${JSON.stringify(marker)} is answered with no index`);
  }
  assert(readFileSync(join(captureRunDir, 'capture.json'), 'utf8') === 'not json{', 'messages with a marker that is not an object write nothing');
  // LBA-REQ-115: Remove Capture Markers… removes markers from a capture on disk. run-20260731 is not a run-<uuid>
  // capture, so at first there is none to pick.
  {
    const removeCommand = registered.find((r) => r.id === 'labviewBenchmarkActor.removeCaptureMarkers');
    const capturesDir = join(gsRoot, 'captures');
    const latestId = '22222222-2222-4222-8222-222222222222';
    const olderId = '11111111-1111-4111-8111-111111111111';
    let infosBefore = infoMessages.length;
    let picksBefore = quickPickCalls.length;
    await removeCommand.handler();
    assert(infoMessages.slice(infosBefore).some((m) => /^No LabVIEW capture yet/.test(m)) && quickPickCalls.length === picksBefore, 'with no capture on disk the command says so and asks nothing');
    const writeCapture = (runId, markers, when) => {
      const dir = join(capturesDir, `run-${runId}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'capture.json'), `${JSON.stringify({ frameCount: 8, frames: [], markers }, null, 2)}\n`);
      utimesSync(join(dir, 'capture.json'), when, when);
      return join(dir, 'capture.json');
    };
    // 1.6.7 recorded a click twice (two identical user-click markers): indexes 2 and 4 are the later twins.
    const latestPath = writeCapture(latestId, [
      { id: 'm-500-1', instantMs: 500, frameIndex: 6, kind: 'user-click' },
      { id: 'm-83-2', instantMs: 83, frameIndex: 1, kind: 'user-click' },
      { id: 'm-500-3', instantMs: 500, frameIndex: 6, kind: 'user-click' },
      { id: 'm-83-4', instantMs: 83, frameIndex: 1, kind: 'agent-cue', label: 'GPU busy' },
      { id: 'm-83-5', instantMs: 83, frameIndex: 1, kind: 'user-click' },
      { id: 'm-200-6', instantMs: 200, frameIndex: 2, kind: 'user-marker', label: 'dialog opens' },
    ], new Date('2026-02-01T00:00:00Z'));
    const olderPath = writeCapture(olderId, [], new Date('2026-01-01T00:00:00Z'));
    const latestBytes = readFileSync(latestPath, 'utf8');
    // cancelling the capture pick changes nothing
    picksBefore = quickPickCalls.length;
    infosBefore = infoMessages.length;
    let errorsBefore = errorMessages.length;
    quickPickQueue.push(undefined);
    await removeCommand.handler();
    const capturePick = quickPickCalls[picksBefore];
    assert(quickPickCalls.length === picksBefore + 1 && capturePick.options.title === 'Remove Capture Markers', 'with two captures the command asks which one');
    assert(JSON.stringify(capturePick.items.map((i) => [i.label, i.description])) === JSON.stringify([[latestId, 'latest'], [olderId, undefined]]), `the latest capture is first and named so (got ${JSON.stringify(capturePick.items.map((i) => [i.label, i.description]))})`);
    assert(readFileSync(latestPath, 'utf8') === latestBytes && infoMessages.length === infosBefore && errorMessages.length === errorsBefore, 'cancelling the capture pick changes nothing and reports nothing');
    // the marker pick: every marker in time order, the later twin of each pair already selected
    quickPickQueue.push((items) => items[0], undefined);
    await removeCommand.handler();
    const markerPick = quickPickCalls[quickPickCalls.length - 1];
    assert(markerPick.options.canPickMany === true && markerPick.options.title === `Remove Capture Markers: capture ${latestId}`, 'the markers are offered in a multi-select pick titled with the capture');
    assert(JSON.stringify(markerPick.items.map((i) => i.index)) === JSON.stringify([1, 3, 4, 5, 0, 2]), `the markers are listed in time order, stored order at one instant (got ${JSON.stringify(markerPick.items.map((i) => i.index))})`);
    assert(JSON.stringify(markerPick.items.filter((i) => i.picked).map((i) => i.index)) === JSON.stringify([4, 2]), `exactly the later marker of each exact twin pair is preselected (got ${JSON.stringify(markerPick.items.filter((i) => i.picked).map((i) => i.index))})`);
    const twinRow = markerPick.items.find((i) => i.index === 2);
    const labelledRow = markerPick.items.find((i) => i.index === 5);
    assert(twinRow.label === 'frame 7 \u00b7 t=500 ms \u00b7 user-click' && twinRow.detail === 'index 2, id m-500-3, exact twin of an earlier marker', `a twin row names its frame, time, kind, index and id (got ${JSON.stringify(twinRow)})`);
    assert(labelledRow.description === 'dialog opens' && labelledRow.detail === 'index 5, id m-200-6' && labelledRow.picked === false, 'a labelled marker shows its label and is not preselected');
    assert(readFileSync(latestPath, 'utf8') === latestBytes && errorMessages.length === errorsBefore, 'cancelling the marker pick changes nothing and reports nothing');
    // an empty selection changes nothing and says nothing
    infosBefore = infoMessages.length;
    quickPickQueue.push((items) => items[0], () => []);
    await removeCommand.handler();
    assert(readFileSync(latestPath, 'utf8') === latestBytes && infoMessages.length === infosBefore, 'an empty selection changes nothing');
    // accepting the preselection removes the twins in one write and names each removal
    let linesBefore = outputLines.length;
    quickPickQueue.push((items) => items[0], (items) => items.filter((i) => i.picked));
    await removeCommand.handler();
    assert(JSON.stringify(JSON.parse(readFileSync(latestPath, 'utf8')).markers.map((m) => m.id)) === JSON.stringify(['m-500-1', 'm-83-2', 'm-83-4', 'm-200-6']), 'the selected markers are removed from capture.json and the rest stay in order');
    const removalLines = outputLines.slice(linesBefore).filter((l) => /^removed marker @frame /.test(l));
    assert(removalLines.length === 2 && /^removed marker @frame 6 \(index 2\) from .*capture\.json: \{"id":"m-500-3"/.test(removalLines[0]) && /^removed marker @frame 1 \(index 4\) from .*capture\.json: \{"id":"m-83-5"/.test(removalLines[1]), `each removal is named in the Output channel (got ${JSON.stringify(removalLines)})`);
    assert(infoMessages.at(-1) === `Removed 2 marker(s) from capture ${latestId}.`, `the command reports how many markers it removed (got ${infoMessages.at(-1)})`);
    // an agent removes a marker while the pick is open: the picked index now names another marker, so none is removed
    const beforeAgent = readFileSync(latestPath, 'utf8');
    const afterAgent = `${JSON.stringify({ ...JSON.parse(beforeAgent), markers: JSON.parse(beforeAgent).markers.slice(1) }, null, 2)}\n`;
    errorsBefore = errorMessages.length;
    infosBefore = infoMessages.length;
    quickPickQueue.push((items) => items[0], (items) => {
      writeFileSync(latestPath, afterAgent);
      return items.filter((i) => i.index === 1);
    });
    await removeCommand.handler();
    assert(readFileSync(latestPath, 'utf8') === afterAgent && infoMessages.length === infosBefore, 'markers changed during the pick are left as the agent left them');
    assert(errorMessages.slice(errorsBefore).some((m) => /^Remove Capture Markers failed: .*changed after they were listed, so none was removed/.test(m)), `the user is told to list the markers again (got ${JSON.stringify(errorMessages.slice(errorsBefore))})`);
    writeFileSync(latestPath, beforeAgent);
    // a capture without markers, and a capture that cannot be read
    quickPickQueue.push((items) => items[1]);
    await removeCommand.handler();
    assert(infoMessages.at(-1) === `Capture ${olderId} has no markers.`, 'a capture without markers is reported');
    writeFileSync(olderPath, 'not json{');
    utimesSync(olderPath, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    errorsBefore = errorMessages.length;
    quickPickQueue.push((items) => items[1]);
    await removeCommand.handler();
    assert(errorMessages.slice(errorsBefore).some((m) => /^Remove Capture Markers failed: /.test(m)), 'an unreadable capture.json is reported, not thrown');
    // one capture: no capture pick
    rmSync(join(capturesDir, `run-${olderId}`), { recursive: true, force: true });
    picksBefore = quickPickCalls.length;
    linesBefore = outputLines.length;
    quickPickQueue.push((items) => items.filter((i) => i.index === 0));
    await removeCommand.handler();
    assert(quickPickCalls.length === picksBefore + 1 && quickPickCalls[picksBefore].options.canPickMany === true, 'with one capture the command goes straight to its markers');
    assert(JSON.stringify(JSON.parse(readFileSync(latestPath, 'utf8')).markers.map((m) => m.id)) === JSON.stringify(['m-83-2', 'm-83-4', 'm-200-6']), 'the one capture loses the chosen marker');
    assert(quickPickQueue.length === 0, 'every queued quick-pick answer was used');
  }
  rmSync(gsRoot, { recursive: true, force: true });

  // Error-path coverage: re-activate against an extensionUri that lacks media/ so the panel fixture loads throw
  // -> each command's catch -> reportUiError (graceful degradation on a corrupt/missing install, not a crash).
  // Route the second activation's registrations to a separate list so the primary command surface stays clean.
  const second = [];
  const secondTools = [];
  const savedRegisterCommand = mockVscode.commands.registerCommand;
  const savedRegisterTool = mockVscode.lm.registerTool;
  mockVscode.commands.registerCommand = (id, handler) => { second.push({ id, handler }); return { dispose() {} }; };
  mockVscode.lm.registerTool = (name, tool) => { secondTools.push({ name, tool }); return { dispose() {} }; };
  ext.activate({ subscriptions: [], extensionUri: { path: brokenExtRoot, fsPath: brokenExtRoot }, globalStorageUri: { fsPath: brokenGsRoot }, extension: { packageJSON: { version: '0.1.0' } } });
  mockVscode.commands.registerCommand = savedRegisterCommand;
  mockVscode.lm.registerTool = savedRegisterTool;
  const errBefore = errorMessages.length;
  for (const id of ['openBenchmarkRun', 'openBenchmarkTrend', 'openCrossPlaneTrend', 'openResourceProfile', 'openCrossPlaneResource', 'openMeshCalibration', 'openMeshBoard']) {
    await second.find((r) => r.id === `labviewBenchmarkActor.${id}`).handler();
  }
  assert(
    errorMessages.length >= errBefore + 7,
    'each panel command reports a UI error (reportUiError) when the staged fixtures are unreadable (graceful degradation, not a crash)'
  );

  // openViewer on the broken install: loadSeries cannot read media/mprr-series.json, so it falls back to the
  // built-in demo series (the viewer always renders a valid series).
  const panelsBeforeBrokenViewer = panels.length;
  second.find((r) => r.id === 'labviewBenchmarkActor.openViewer').handler();
  assert(panels.length === panelsBeforeBrokenViewer + 1, 'openViewer still renders on a broken install (loadSeries demo-series fallback)');
  const brokenSummary = await secondTools.find((tool) => tool.name === 'lba-benchmark-summary').tool.invoke({ input: null }, {});
  assert(/Open a panel/.test(brokenSummary.content[0].value), 'summary remains useful when every staged evidence fixture is missing');
  // Malformed-but-readable evidence exercises summary field-level fallbacks rather than the file-missing path.
  const summaryRoot = join(tmpdir(), 'lba-summary-fallbacks-xyz');
  const summaryTools = [];
  rmSync(summaryRoot, { recursive: true, force: true });
  mkdirSync(join(summaryRoot, 'media'), { recursive: true });
  for (const [name, value] of Object.entries({
    'labview-launch-record.json': { spans: 'bad', frames: 'bad', sourceDetail: null },
    'labview-launch-trend.json': { stats: null, n: 'bad', verdict: null },
    'cross-plane-trend-receipt.json': { witness: null, linux: null, win: null },
    'labview-launch-resource-correlation.json': { headline: null },
    'resource-cross-plane-receipt.json': { metrics: null },
  })) {
    writeFileSync(join(summaryRoot, 'media', name), JSON.stringify(value));
  }
  mockVscode.lm.registerTool = (name, tool) => { summaryTools.push({ name, tool }); return { dispose() {} }; };
  ext.activate({
    subscriptions: [],
    extensionUri: { path: summaryRoot, fsPath: summaryRoot },
    globalStorageUri: {},
    extension: { packageJSON: {} },
  });
  mockVscode.lm.registerTool = savedRegisterTool;
  const fallbackSummary = await summaryTools.find((tool) => tool.name === 'lba-benchmark-summary').tool.invoke({}, {});
  assert(/\?/.test(fallbackSummary.content[0].value), 'summary uses explicit unknown markers for malformed evidence fields');
  rmSync(summaryRoot, { recursive: true, force: true });

  // Script-resolution guards + the postNote empty-input abort, on the broken install with NO workspace folder:
  // createCleanroom + bootstrapAuthoringLane can resolve no script -> each surfaces its "not found" guidance,
  // and postNote with no message entered aborts before the CLI.
  const savedFoldersBroken = mockVscode.workspace.workspaceFolders;
  mockVscode.workspace.workspaceFolders = undefined;
  const errBeforeScripts = errorMessages.length;
  // createCleanroom refuses on a Windows host BEFORE resolving the script; fake a POSIX host so it reaches the
  // cloner-not-found guard regardless of the CI OS.
  const brokenPlatDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    await second.find((r) => r.id === 'labviewBenchmarkActor.createCleanroom').handler();
  } finally {
    Object.defineProperty(process, 'platform', brokenPlatDesc);
  }
  await second.find((r) => r.id === 'labviewBenchmarkActor.bootstrapAuthoringLane').handler();
  assert(errorMessages.slice(errBeforeScripts).some((m) => /Cleanroom cloner not found/.test(m)), 'createCleanroom reports the cloner-not-found guard when no script resolves');
  assert(errorMessages.slice(errBeforeScripts).some((m) => /Authoring-lane bootstrap not found/.test(m)), 'bootstrapAuthoringLane reports the bootstrap-not-found guard when no script resolves');
  await second.find((r) => r.id === 'labviewBenchmarkActor.runCorroborationGrid').handler();
  await second.find((r) => r.id === 'labviewBenchmarkActor.verifyReleaseProvenance').handler();
  assert(errorMessages.slice(errBeforeScripts).some((m) => /Corroboration grid runner not found/.test(m)), 'runCorroborationGrid reports the runner-not-found guard when no script resolves');
  assert(errorMessages.slice(errBeforeScripts).some((m) => /Release-provenance verifier not found/.test(m)), 'verifyReleaseProvenance reports the verifier-not-found guard when no script resolves');
  // runThroughputLadder refuses on win32 BEFORE resolving; fake a POSIX host so it reaches the runner-not-found guard.
  const ladderPlatDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    await second.find((r) => r.id === 'labviewBenchmarkActor.runThroughputLadder').handler();
  } finally {
    Object.defineProperty(process, 'platform', ladderPlatDesc);
  }
  assert(errorMessages.slice(errBeforeScripts).some((m) => /Throughput ladder runner not found/.test(m)), 'runThroughputLadder reports the runner-not-found guard when no script resolves');
  await second.find((r) => r.id === 'labviewBenchmarkActor.postNote').handler(); // empty inputQueue -> no message -> abort before the CLI
  mockVscode.workspace.workspaceFolders = savedFoldersBroken;

  ext.deactivate(); // must not throw

  // Language-model tools (Copilot agent mode): activate() registers the two agent-facing tools, and the
  // summary tool returns text (invoked here to exercise the path).
  const toolNames = registeredTools.map((t) => t.name);
  assert(toolNames.includes('lba-open-benchmark-panel'), 'activate() registers the open-benchmark-panel LM tool');
  assert(toolNames.includes('lba-benchmark-summary'), 'activate() registers the benchmark-summary LM tool');
  const summaryTool = registeredTools.find((t) => t.name === 'lba-benchmark-summary');
  const summaryResult = await summaryTool.tool.invoke({ input: {} }, {});
  const summaryText = summaryResult && summaryResult.content && summaryResult.content[0] && summaryResult.content[0].value;
  assert(typeof summaryText === 'string' && /LabVIEW Benchmark Actor/.test(summaryText), 'the summary LM tool returns text');

  // Handoff Beacon agent->human flow (PR3, LBA-REQ-056): a pending request surfaces via refreshHandoffRequests
  // as a notification whose action writes the op-done beacon. Deterministic + ISOLATED -- awaits
  // refreshHandoffRequests directly and stubs the notification/input responses inline (no shared queue, no
  // fs.watch race) so it is stable on every CI runner. Covers refreshHandoffRequests + mark/skip + writeOpDoneBeacon.
  {
    const mkOut = () => ({ appendLine() {}, show() {}, dispose() {} });
    const ctxFor = (gs) => ({ globalStorageUri: { fsPath: gs }, extensionUri: { path: repoRoot, fsPath: repoRoot } });
    const seedReq = (gs, id, title, createdAt, body = '') => {
      rmSync(gs, { recursive: true, force: true });
      mkdirSync(join(gs, 'handoff', 'requests'), { recursive: true });
      writeFileSync(join(gs, 'handoff', 'requests', `${id}.json`), JSON.stringify({ schema: 'labview-benchmark-actor/agent-request@1', id, title, body, kind: 'step', createdAt }));
    };
    const savedInfo = mockVscode.window.showInformationMessage;
    const savedInput = mockVscode.window.showInputBox;

    // (1) "Mark step done" with a note -> op-done { done, note }.
    const gsDone = join(tmpdir(), 'lba-test-handoff-done-xyz');
    seedReq(gsDone, 'req-done', 'Run the streaming VI, then Stop', '2026-08-03T00:00:00Z');
    mockVscode.window.showInformationMessage = () => 'Mark step done';
    mockVscode.window.showInputBox = async () => 'ran VI #3';
    await ext.refreshHandoffRequests(ctxFor(gsDone), mkOut());
    const opDone = JSON.parse(readFileSync(join(gsDone, 'handoff', 'done', 'req-done.json'), 'utf8'));
    assert(opDone.requestId === 'req-done' && opDone.outcome === 'done' && opDone.note === 'ran VI #3', `handoff: op-done records done + the note (got ${JSON.stringify(opDone)})`);

    // (2) "Skip" -> op-done { skipped, note:null }.
    const gsSkip = join(tmpdir(), 'lba-test-handoff-skip-xyz');
    seedReq(gsSkip, 'req-skip', 'Activate LabVIEW', '2026-08-03T00:05:00Z');
    mockVscode.window.showInformationMessage = () => 'Skip';
    await ext.refreshHandoffRequests(ctxFor(gsSkip), mkOut());
    const opSkip = JSON.parse(readFileSync(join(gsSkip, 'handoff', 'done', 'req-skip.json'), 'utf8'));
    assert(opSkip.outcome === 'skipped' && opSkip.note === null, 'handoff: op-done records skipped');

    // (3) A dismissed notification (no action chosen) writes no answer.
    const gsDismiss = join(tmpdir(), 'lba-test-handoff-dismiss-xyz');
    seedReq(gsDismiss, 'req-dismiss', 'Some step', '2026-08-03T00:07:00Z', 'with details');
    mockVscode.window.showInformationMessage = () => undefined;
    await ext.refreshHandoffRequests(ctxFor(gsDismiss), mkOut());
    await ext.refreshHandoffRequests(ctxFor(gsDismiss), mkOut()); // same id: duplicate notification is suppressed
    assert(!existsSync(join(gsDismiss, 'handoff', 'done', 'req-dismiss.json')), 'handoff: a dismissed notification writes no op-done');
    mockVscode.window.showInformationMessage = savedInfo;
    mockVscode.window.showInputBox = savedInput;

    // (4) No pending: refresh with an empty requests dir clears the active request; the mark/skip commands no-op.
    const gsEmpty = join(tmpdir(), 'lba-test-handoff-empty-xyz');
    rmSync(gsEmpty, { recursive: true, force: true });
    mkdirSync(join(gsEmpty, 'handoff', 'requests'), { recursive: true });
    await ext.refreshHandoffRequests(ctxFor(gsEmpty), mkOut());
    await registered.find((r) => r.id === 'labviewBenchmarkActor.markStepDone').handler();
    await registered.find((r) => r.id === 'labviewBenchmarkActor.skipStep').handler();
    console.log('handoff-request-flow: PASS -- refreshHandoffRequests -> Mark done/Skip/dismiss -> op-done beacon (+ no-pending no-op)');
  }

  // Reviewer VISUAL VERDICT (PR4, LBA-REQ-057): the staged media/reviewerVerdict.mjs + the extension helpers +
  // the Render Reviewer Verdict command that Ed25519-signs a verdict IN the VM.
  const rv = await import(pathToFileURL(join(repoRoot, 'media', 'reviewerVerdict.mjs')).href);
  const rvKeys = rv.generateEnrolledKeypair();
  {
    const target = { component: 'extension', version: '0.5.0', commit: 'a'.repeat(40), vsixSha256: 'b'.repeat(64) };
    const reviewer = 'rev@x';
    const allow = { [reviewer]: rvKeys.publicKeyPem };
    const v = rv.buildReviewerVerdict({ target, verdict: 'pass', reviewer, station: 'WINDOWS_VM', notes: 'ok', evidence: [{ kind: 'capture', ref: 'run-1' }, { kind: 'x' }], renderedAt: 't' });
    assert(v.schema === rv.REVIEWER_VERDICT_SCHEMA && v.verdict === 'pass' && v.evidence.length === 1, 'buildReviewerVerdict builds + drops evidence without a ref');
    assert(rv.buildReviewerVerdict({}).verdict === 'fail' && rv.buildReviewerVerdict({ verdict: 'z' }).station === 'WINDOWS_VM', 'reviewer-verdict verdict/station defaults');
    assert(rv.validateReviewerVerdict(v).ok && !rv.validateReviewerVerdict({ ...v, verdict: 'z' }).ok && !rv.validateReviewerVerdict({ ...v, target: { version: '', commit: '' } }).ok && !rv.validateReviewerVerdict({ ...v, reviewer: '' }).ok && !rv.validateReviewerVerdict({ ...v, station: 'MARS' }).ok && !rv.validateReviewerVerdict(null).ok, 'validateReviewerVerdict fail-closed');
    const s = rv.signReviewerVerdict(v, { privateKeyPem: rvKeys.privateKeyPem, reviewer, station: 'WINDOWS_VM' });
    assert(s.schema === rv.SIGNOFF_SCHEMA && s.decision === 'approve' && s.subject.verdictDigest === rv.reviewerVerdictDigest(v), 'signReviewerVerdict -> acg-human-signoff-v1 bound to the digest');
    const ubuntuVerdict = rv.buildReviewerVerdict({ target, verdict: 'pass', reviewer, station: 'UBUNTU_VM' });
    const ubuntuSignOff = rv.signReviewerVerdict(ubuntuVerdict, { privateKeyPem: rvKeys.privateKeyPem, reviewer });
    assert(ubuntuSignOff.station === 'UBUNTU_VM', 'signReviewerVerdict derives the sign-off station from the verdict');
    let stationThrew = false; try { rv.signReviewerVerdict(ubuntuVerdict, { privateKeyPem: rvKeys.privateKeyPem, reviewer, station: 'WINDOWS_VM' }); } catch { stationThrew = true; }
    assert(stationThrew, 'signReviewerVerdict rejects a station that differs from the verdict');
    assert(rv.signReviewerVerdict(rv.buildReviewerVerdict({ target, verdict: 'fail', reviewer }), { privateKeyPem: rvKeys.privateKeyPem, reviewer }).decision === 'reject', 'a fail verdict -> reject');
    assert(rv.verifyReviewerVerdict(v, s, { reviewerAllowlist: allow }).ok, 'verifyReviewerVerdict verifies a good sign-off');
    assert(!rv.verifyReviewerVerdict(v, { ...s, station: 'UBUNTU_VM' }, { reviewerAllowlist: allow }).ok, 'verifyReviewerVerdict rejects a mismatched sign-off station');
    assert(!rv.verifyReviewerVerdict({ ...v, notes: 'x' }, s, { reviewerAllowlist: allow }).ok && !rv.verifyReviewerVerdict(v, s, { reviewerAllowlist: {} }).ok && !rv.verifyReviewerVerdict(v, { schema: 'no' }, { reviewerAllowlist: allow }).ok, 'verifyReviewerVerdict fail-closed');
    assert(rv.gateVisualReview({ verdict: v, signOffs: [s], reviewerAllowlist: allow, minReviewers: 1 }).publish === true, 'gateVisualReview publishes on pass + approval');
    assert(rv.gateVisualReview({ verdict: v, signOffs: [], reviewerAllowlist: allow }).publish === false && rv.gateVisualReview({ verdict: { ...v, verdict: 'fail' }, signOffs: [s], reviewerAllowlist: allow }).publish === false, 'gateVisualReview fail-closed');
    let threw = false; try { rv.signReviewerVerdict(v, { reviewer }); } catch { threw = true; }
    assert(threw, 'signReviewerVerdict requires a private key');
    assert(rv.buildVerdictBusPost({ verdict: v, signOff: s }).type === 'RESOLVED' && rv.buildVerdictBusPost({ verdict: v, signOff: s }).task === 'extension-release-0.5.0' && rv.buildVerdictBusPost({ verdict: v, signOff: s }).priority === 'P2', 'buildVerdictBusPost: pass -> RESOLVED for the release task');
    assert(rv.buildVerdictBusPost({ verdict: { ...v, verdict: 'changes' } }).type === 'REFINE' && rv.buildVerdictBusPost({ verdict: { ...v, verdict: 'fail' } }).type === 'BLOCKED' && rv.buildVerdictBusPost(null).type === 'BLOCKED', 'buildVerdictBusPost: semantic type + fail-safe default');
    console.log('reviewer-verdict-media-coverage: PASS -- media/reviewerVerdict.mjs exercised across all branches');
  }

  {
    assert(ext.verdictsDir(join('g', 'r')).endsWith(join('handoff', 'verdicts')), 'verdictsDir is handoff/verdicts');
    const vt = join(tmpdir(), 'lba-test-verdict-target-xyz');
    rmSync(vt, { recursive: true, force: true });
    mkdirSync(join(vt, 'handoff'), { recursive: true });
    assert(ext.readReviewTarget(vt, '9.9.9').version === '9.9.9' && ext.readReviewTarget(vt, '9.9.9').commit === null, 'readReviewTarget defaults when the file is absent');
    writeFileSync(join(vt, 'handoff', 'review-target.json'), JSON.stringify({ component: 'extension', version: '0.5.0', commit: 'c'.repeat(40), vsixSha256: 'd'.repeat(64), evidence: [{ kind: 'capture', ref: 'run-x' }] }));
    const t1 = ext.readReviewTarget(vt, '9.9.9');
    assert(t1.version === '0.5.0' && t1.commit.length === 40 && t1.evidence.length === 1, 'readReviewTarget reads the target file');
    const vmIdentity = { provider: 'oracle', machineId: '1'.repeat(32), productName: 'VirtualBox' };
    const readStation = (target = t1, identity = vmIdentity) => ext.readReviewerStationMarker(vt, target, identity);
    let markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires an explicit staged marker');
    markerThrew = false; try { readStation({ ...t1, commit: null }); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires a complete exact target');
    markerThrew = false; try { readStation({ ...t1, vsixSha256: null }); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires an exact VSIX digest');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), '{bad');
    markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker rejects unreadable JSON');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
    }));
    markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires marker target identity');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
      target: { component: t1.component, version: t1.version },
    }));
    markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires marker commit identity');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
      target: { component: t1.component, version: t1.version, commit: t1.commit },
    }));
    markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker requires marker VSIX identity');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
      target: { component: t1.component, version: t1.version, commit: 'f'.repeat(40), vsixSha256: t1.vsixSha256 },
    }));
    markerThrew = false; try { readStation(); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker rejects a marker for another target');
    writeFileSync(join(vt, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
      target: { component: t1.component, version: t1.version, commit: t1.commit, vsixSha256: t1.vsixSha256 },
      virtualization: vmIdentity,
    }));
    assert(readStation() === 'UBUNTU_VM', 'readReviewerStationMarker accepts an exact target-bound Ubuntu marker');
    markerThrew = false; try { readStation(t1, { ...vmIdentity, machineId: '2'.repeat(32) }); } catch { markerThrew = true; }
    assert(markerThrew, 'readReviewerStationMarker rejects a marker copied from another VM');
    writeFileSync(join(vt, 'handoff', 'review-target.json'), JSON.stringify({
      component: 1,
      version: null,
      commit: 2,
      vsixSha256: false,
      evidence: {},
    }));
    const typedFallback = ext.readReviewTarget(vt, '');
    assert(
      typedFallback.component === 'extension'
        && typedFallback.version === '0.0.0'
        && typedFallback.commit === null
        && typedFallback.vsixSha256 === null
        && typedFallback.evidence.length === 0,
      'readReviewTarget falls back field-by-field on malformed target values',
    );
    writeFileSync(join(vt, 'handoff', 'review-target.json'), '{bad');
    assert(ext.readReviewTarget(vt, '9.9.9').version === '9.9.9', 'readReviewTarget tolerates bad json');
    const signed = ext.buildSignedVerdict(rv, { target: t1, verdict: 'pass', reviewer: 'rev@x', station: 'WINDOWS_VM', notes: 'ok', evidence: t1.evidence, privateKeyPem: rvKeys.privateKeyPem, renderedAt: 't' });
    assert(signed.verdict.verdict === 'pass' && signed.signOff.decision === 'approve', 'buildSignedVerdict builds + signs a verdict');
    let threw = false; try { ext.buildSignedVerdict(rv, { target: { version: '' }, verdict: 'pass', reviewer: 'r', station: 'WINDOWS_VM', notes: '', evidence: [], privateKeyPem: rvKeys.privateKeyPem, renderedAt: 't' }); } catch { threw = true; }
    assert(threw, 'buildSignedVerdict throws on an invalid verdict');
    // LBA-REQ-066 (off-Discussions step 7, net-only): busSendArgs builds the `lbabus net send` argv for the verdict over TCP.
    const bs = ext.busSendArgs({ type: 'RESOLVED', task: 'extension-release-0.5.0' }, '/tmp/v.json', '10.0.2.2');
    assert(bs[0] === 'net' && bs[1] === 'send' && bs.includes('--hosts') && bs.includes('10.0.2.2') && bs.includes('--type') && bs.includes('RESOLVED') && bs.includes('--task') && bs.includes('extension-release-0.5.0') && bs.includes('--message-file') && bs.includes('/tmp/v.json'), 'busSendArgs builds the lbabus net send argv');
    const bsNoPeer = ext.busSendArgs({ type: 'BLOCKED', task: 't' }, '/tmp/v.json', '');
    assert(!bsNoPeer.includes('--hosts') && bsNoPeer.includes('--skip-if-no-peer'), 'busSendArgs uses --skip-if-no-peer (graceful no-op) when no peer is configured');
    assert(typeof ext.busPostArgs === 'undefined', 'the Discussion busPostArgs builder is removed (net-only)');
    rmSync(vt, { recursive: true, force: true });
    console.log('reviewer-verdict-helpers: PASS -- verdictsDir + readReviewTarget + buildSignedVerdict + busSendArgs (net-only)');
  }

  {
    const restoreVerdictPlatform = setPlatform('win32');
    const savedInfo = mockVscode.window.showInformationMessage;
    const savedInput = mockVscode.window.showInputBox;
    const savedCfg = mockVscode.workspace.getConfiguration;
    const render = registered.find((r) => r.id === 'labviewBenchmarkActor.renderReviewerVerdict').handler;
    const reviewer = 'reviewer@vm';
    const keyFile = join(tmpdir(), 'lba-test-reviewer-key-xyz.pem');
    writeFileSync(keyFile, rvKeys.privateKeyPem);

    // (1) no reviewerId/keyPath configured -> warns, no verdict.
    warnMessages.length = 0;
    await render();
    assert(warnMessages.some((m) => /reviewerId/.test(m)), 'renderReviewerVerdict warns without config');

    // (2) configured but the key path is missing -> errors.
    errorMessages.length = 0;
    mockVscode.workspace.getConfiguration = () => ({ get: (k, d) => (k === 'reviewerId' ? reviewer : k === 'reviewerKeyPath' ? join(tmpdir(), 'lba-no-such-key-xyz.pem') : d) });
    await render();
    assert(errorMessages.some((m) => /key not found/i.test(m)), 'renderReviewerVerdict errors on a missing key');

    // (3) configured + a Pass choice + notes -> a signed verdict written that verifies against the enrolled key.
    mockVscode.workspace.getConfiguration = () => ({ get: (k, d) => (k === 'reviewerId' ? reviewer : k === 'reviewerKeyPath' ? keyFile : d) });
    mkdirSync(join(gsRoot, 'handoff'), { recursive: true });
    writeFileSync(join(gsRoot, 'handoff', 'review-target.json'), JSON.stringify({
      component: 'extension',
      version: '9.9.9',
      commit: 'e'.repeat(40),
      vsixSha256: 'f'.repeat(64),
      evidence: [],
    }));
    const versionErrors = errorMessages.length;
    await render();
    assert(
      errorMessages.slice(versionErrors).some((m) => /does not match active extension version/.test(m)),
      'renderReviewerVerdict rejects a target for a different active extension version',
    );
    const liveTarget = { component: 'extension', version: '0.1.0', commit: 'e'.repeat(40), vsixSha256: 'f'.repeat(64), evidence: [{ kind: 'capture', ref: 'run-live' }] };
    writeFileSync(join(gsRoot, 'handoff', 'review-target.json'), JSON.stringify(liveTarget));
    writeFileSync(join(gsRoot, 'handoff', 'reviewer-station.json'), JSON.stringify({
      schema: 'labview-benchmark-actor/reviewer-station@1',
      station: 'UBUNTU_VM',
      target: {
        component: liveTarget.component,
        version: liveTarget.version,
        commit: liveTarget.commit,
        vsixSha256: liveTarget.vsixSha256,
      },
    }));
    mockVscode.window.showInformationMessage = () => 'Pass';
    mockVscode.window.showInputBox = async () => 'looks right end to end';
    const savedPath = process.env.PATH;
    process.env.PATH = ''; // the command's best-effort lbabus bus post must not shell a REAL post during the test
    await render();
    process.env.PATH = savedPath;
    const verdictFile = join(gsRoot, 'handoff', 'verdicts', 'extension-0.1.0.json');
    assert(existsSync(verdictFile), 'renderReviewerVerdict wrote the signed verdict');
    const rec = JSON.parse(readFileSync(verdictFile, 'utf8'));
    assert(rec.verdict.verdict === 'pass' && rec.verdict.target.version === '0.1.0' && rec.signOff.schema === rv.SIGNOFF_SCHEMA && rec.signOff.decision === 'approve' && rec.signOff.reviewer === reviewer, 'the signed verdict records pass + approve + the reviewer');
    assert(rv.verifyReviewerVerdict(rec.verdict, rec.signOff, { reviewerAllowlist: { [reviewer]: rvKeys.publicKeyPem } }).ok, 'the extension-signed verdict verifies against the enrolled key');

    // (4) Request changes with dismissed notes and a bare bus failure -> conservative signed reject, no throw.
    mockVscode.window.showInformationMessage = () => 'Request changes';
    mockVscode.window.showInputBox = async () => undefined;
    execFileHandler = () => { throw 'bus unavailable'; };
    await render();
    const changesRecord = JSON.parse(readFileSync(verdictFile, 'utf8'));
    assert(changesRecord.verdict.verdict === 'changes' && changesRecord.signOff.decision === 'reject', 'request changes signs a reject verdict with optional empty notes');

    // (5) Fail with a successful bus post covers stdout/stderr announcement forwarding.
    mockVscode.window.showInformationMessage = () => 'Fail';
    mockVscode.window.showInputBox = async () => 'blocking issue';
    execFileHandler = () => ({ stdout: 'sent\n', stderr: 'notice\n' });
    await render();
    const failRecord = JSON.parse(readFileSync(verdictFile, 'utf8'));
    assert(failRecord.verdict.verdict === 'fail' && failRecord.signOff.decision === 'reject', 'Fail choice signs a rejecting verdict');

    // (6) a dismissed choice -> no throw.
    mockVscode.window.showInformationMessage = () => undefined;
    await render();
    execFileHandler = () => {
      throw Object.assign(new Error('spawn lbabus ENOENT'), { code: 'ENOENT' });
    };

    mockVscode.window.showInformationMessage = savedInfo;
    mockVscode.window.showInputBox = savedInput;
    mockVscode.workspace.getConfiguration = savedCfg;
    restoreVerdictPlatform();
    rmSync(keyFile, { force: true });
    console.log('reviewer-verdict-command: PASS -- Render Reviewer Verdict -> Ed25519-signed verdict written + verifies');
  }

  // LanguageModelTool API host-compatibility branches: no API is a no-op; registration faults are contained.
  {
    const savedLm = mockVscode.lm;
    const compactContext = {
      subscriptions: [],
      extensionUri: { path: repoRoot, fsPath: repoRoot },
      globalStorageUri: { fsPath: gsRoot },
      extension: undefined,
    };
    mockVscode.lm = undefined;
    ext.activate(compactContext);
    const fallbackVersionTasks = await taskProviders.at(-1).provider.provideTasks();
    assert(fallbackVersionTasks.every((task) => task.execution.options.env.LBA_EXTENSION_VERSION === ''), 'human tasks tolerate a missing extension version');
    mockVscode.lm = { registerTool() { throw 'registration unavailable'; } };
    ext.activate({ ...compactContext, subscriptions: [] });
    mockVscode.lm = savedLm;
  }
} finally {
  Module._load = originalLoad;
}

console.log(
  `extension-activation: PASS -- activate() registered ${registered.length} commands + ${registeredTools.length} LM tools ` +
    `(${registered.map((r) => r.id).join(', ')}); prerequisite-remediation surfaced; deactivate() clean.`
);
process.exit(0);
