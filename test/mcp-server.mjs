#!/usr/bin/env node
// Maintainer test for the labview-benchmark-actor MCP surface. Three legs, all deterministic and
// host-free (no real VS Code, no display, no `lbabus` needed):
//   1. PURE CORE   -- drive the compiled JSON-RPC handler with injected tool deps: initialize, tools/list,
//                     tools/call routing, and the -32601/-32602 error codes.
//   2. ACTIVATION  -- mock `vscode` (incl. the 1.101 `lm` MCP API) and assert activate() registers the MCP
//                     provider with the SAME id the manifest contributes, launching the bundled stdio entry.
//   3. STDIO       -- spawn the real server entrypoint and round-trip initialize + tools/list + tools/call
//                     (get_benchmark_series is deterministic and needs no CLI) over newline-delimited JSON-RPC.
// Run after `npm run compile`. Usage: node test/mcp-server.mjs
import Module, { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const root = join(here, '..');

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
}

const corePath = join(root, 'out', 'mcp', 'benchmarkActorMcpServer.js');
const extPath = join(root, 'out', 'extension.js');
const serverPath = join(root, 'out', 'mcp', 'runBenchmarkActorMcpServer.js');
for (const p of [corePath, extPath, serverPath]) {
  assert(existsSync(p), `${p} not found -- run \`npm run compile\` first.`);
}

// ---- 1. PURE CORE: protocol dispatch with injected tool implementations ----
const core = require(corePath);
const fakeResult = (text) => ({ content: [{ type: 'text', text }] });
const deps = {
  serverVersion: '9.9.9',
  getHostCapabilities: async () => fakeResult('caps'),
  getServerInfo: async () => fakeResult('info'),
  listCaptures: async () => fakeResult('captures'),
  getBenchmarkSeries: async () => fakeResult('{"points":3}'),
  pollCoordinationBus: async ({ tail }) => fakeResult(`poll tail=${tail}`),
  postCoordinationNote: async ({ message }) => fakeResult(`posted ${message}`),
};

const init = await core.handleBenchmarkActorMcpMessage({ id: 1, method: 'initialize' }, deps);
assert(init.result.protocolVersion === '2025-06-18', 'initialize returns protocol 2025-06-18');
assert(
  init.result.serverInfo.name === 'labview-benchmark-actor' && init.result.serverInfo.version === '9.9.9',
  'initialize serverInfo carries the server name + the injected version'
);
assert(init.result.capabilities && init.result.capabilities.tools, 'initialize advertises the tools capability');
assert(
  init.result.instructions === core.BENCHMARK_ACTOR_MCP_INSTRUCTIONS,
  'initialize carries the instructions for the client model, with nothing appended when no limit is given'
);
const initLimited = await core.handleBenchmarkActorMcpMessage({ id: 1, method: 'initialize' }, { ...deps, limits: ['Limit one.', 'Limit two.'] });
assert(
  initLimited.result.instructions === `${core.BENCHMARK_ACTOR_MCP_INSTRUCTIONS}\nLimit one.\nLimit two.`,
  'initialize appends one line per launch limit after the instructions'
);
assert(
  !/[A-Za-z]:[\\/]|\/home\/|\/Users\//.test(core.BENCHMARK_ACTOR_MCP_INSTRUCTIONS) && /get_host_capabilities/.test(core.BENCHMARK_ACTOR_MCP_INSTRUCTIONS),
  'the instructions name the first tool to call and carry no local path'
);
// Found through Nigel (3.4.0): the client shows a tool's description on its approval card and the model answers
// from it; asked for the captures it dropped the remedy that the error text carries. The instructions and the
// description of the capture listing therefore tell the model to quote an error verbatim.
assert(/quote such a text verbatim/.test(core.BENCHMARK_ACTOR_MCP_INSTRUCTIONS), 'the instructions tell the model to quote a tool error verbatim');

const listed = await core.handleBenchmarkActorMcpMessage({ id: 2, method: 'tools/list' }, deps);
assert(
  /quote it verbatim/.test(listed.result.tools.find((t) => t.name === 'list_captures').description),
  'the list_captures description tells the model to quote an error verbatim'
);
const names = listed.result.tools.map((t) => t.name);
assert(names.length === 9, 'tools/list publishes 9 tools');
for (const n of ['get_host_capabilities', 'get_server_info', 'list_captures', 'get_benchmark_series', 'poll_coordination_bus', 'post_coordination_note', 'export_capture_clip', 'add_capture_marker', 'remove_capture_marker']) {
  assert(names.includes(n), `tools/list includes ${n}`);
}
// Found through Nigel (3.4.0): a model that is asked for the server version or the list of captures needs a
// tool for each; both take no argument and route to their injected implementation.
for (const [tool, text] of [['get_server_info', 'info'], ['list_captures', 'captures']]) {
  const called = await core.handleBenchmarkActorMcpMessage({ id: 20, method: 'tools/call', params: { name: tool, arguments: {} } }, deps);
  assert(called.result.content[0].text === text && !called.result.isError, `tools/call ${tool} routes to its implementation`);
  assert(
    listed.result.tools.find((t) => t.name === tool)?.inputSchema.additionalProperties === false,
    `${tool} takes no argument (its schema closes additional properties)`
  );
}
for (const t of listed.result.tools) {
  assert(
    typeof t.description === 'string' && t.description.length > 0 && t.inputSchema && t.inputSchema.type === 'object',
    `tool ${t.name} has a description + an object inputSchema`
  );
}

const notif = await core.handleBenchmarkActorMcpMessage({ method: 'notifications/initialized' }, deps);
assert(notif === null, 'notifications get no response');

const callOk = await core.handleBenchmarkActorMcpMessage(
  { id: 3, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { tail: 5 } } },
  deps
);
assert(callOk.result.content[0].text === 'poll tail=5', 'tools/call routes validated args to the tool');

const unknownTool = await core.handleBenchmarkActorMcpMessage(
  { id: 4, method: 'tools/call', params: { name: 'nope' } },
  deps
);
assert(unknownTool.error && unknownTool.error.code === -32602, 'unknown tool -> -32602 invalid params');

// An argument error (core, folded or grid tool) rides inside the result envelope with isError, so an agent
// whose client hides JSON-RPC error messages reads the reason and corrects the call (Nigel finding E10).
const badArgText = (res, pattern) => !res.error && res.result && res.result.isError === true && pattern.test(res.result.content[0].text);
const badArg = await core.handleBenchmarkActorMcpMessage(
  { id: 5, method: 'tools/call', params: { name: 'post_coordination_note', arguments: {} } },
  deps
);
assert(badArgText(badArg, /^Tool error: "message" must be a non-empty string\.$/), 'missing required arg -> an isError tool result naming the argument');

const unknownMethod = await core.handleBenchmarkActorMcpMessage({ id: 6, method: 'foo/bar' }, deps);
assert(unknownMethod.error && unknownMethod.error.code === -32601, 'unknown method -> -32601 method not found');

// A genuine tool-execution fault (a dep that THROWS a non-argument error) is NOT masked as -32602: it
// propagates out of the handler so the transport layer logs it, rather than being silently swallowed.
const throwingDeps = { ...deps, getHostCapabilities: async () => { throw new Error('tool exploded'); } };
let rethrew = null;
try {
  await core.handleBenchmarkActorMcpMessage({ id: 60, method: 'tools/call', params: { name: 'get_host_capabilities' } }, throwingDeps);
} catch (e) {
  rethrew = e;
}
assert(rethrew instanceof Error && /tool exploded/.test(rethrew.message), 'a non-argument tool failure propagates (rethrown), not masked as an invalid-params error');

// Remaining handler branches, all via the INJECTED fake deps (deterministic, no real CLI, no side effects):
const ping = await core.handleBenchmarkActorMcpMessage({ id: 7, method: 'ping' }, deps);
assert(ping.result && typeof ping.result === 'object', 'ping -> empty success result');
const cancelled = await core.handleBenchmarkActorMcpMessage({ method: 'notifications/cancelled' }, deps);
assert(cancelled === null, 'notifications/cancelled gets no response');
const noName = await core.handleBenchmarkActorMcpMessage({ id: 8, method: 'tools/call', params: { name: 123 } }, deps);
assert(noName.error && noName.error.code === -32602, 'tools/call with a non-string name -> -32602');
const noParams = await core.handleBenchmarkActorMcpMessage({ id: 81, method: 'tools/call' }, deps);
assert(noParams.error && noParams.error.code === -32602, 'tools/call without params -> -32602');
const pollDefault = await core.handleBenchmarkActorMcpMessage(
  { id: 9, method: 'tools/call', params: { name: 'poll_coordination_bus' } },
  deps
);
assert(pollDefault.result.content[0].text === 'poll tail=10', 'poll_coordination_bus without args defaults tail to 10');
const badTail = await core.handleBenchmarkActorMcpMessage(
  { id: 10, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { tail: 999 } } },
  deps
);
assert(badArgText(badTail, /^Tool error: "tail" must be an integer between 1 and 100\.$/), 'poll_coordination_bus with an out-of-range tail -> an isError tool result naming the bound');
const caps = await core.handleBenchmarkActorMcpMessage(
  { id: 11, method: 'tools/call', params: { name: 'get_host_capabilities' } },
  deps
);
assert(caps.result.content[0].text === 'caps', 'get_host_capabilities routes to the injected dep');
const series = await core.handleBenchmarkActorMcpMessage(
  { id: 12, method: 'tools/call', params: { name: 'get_benchmark_series' } },
  deps
);
assert(series.result.content[0].text === '{"points":3}', 'get_benchmark_series routes to the injected dep');
const posted = await core.handleBenchmarkActorMcpMessage(
  { id: 13, method: 'tools/call', params: { name: 'post_coordination_note', arguments: { message: 'hi' } } },
  deps
);
assert(posted.result.content[0].text === 'posted hi', 'post_coordination_note routes a validated message to the injected dep');

// parseTail / parseMessage boundary branches (all via the fake deps; an argument error short-circuits before any dep runs).
const tailNonObj = await core.handleBenchmarkActorMcpMessage({ id: 14, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: 'nope' } }, deps);
assert(badArgText(tailNonObj, /arguments must be an object/), 'poll with non-object arguments -> an isError tool result');
const tailAbsentKey = await core.handleBenchmarkActorMcpMessage({ id: 15, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { other: 1 } } }, deps);
assert(tailAbsentKey.result.content[0].text === 'poll tail=10', 'poll with an object lacking a tail key defaults tail to 10');
const tailFloat = await core.handleBenchmarkActorMcpMessage({ id: 16, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { tail: 2.5 } } }, deps);
assert(badArgText(tailFloat, /"tail" must be an integer between 1 and 100/), 'poll with a non-integer tail -> an isError tool result');
const tailLow = await core.handleBenchmarkActorMcpMessage({ id: 17, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { tail: 0 } } }, deps);
assert(badArgText(tailLow, /"tail" must be an integer between 1 and 100/), 'poll with tail below 1 -> an isError tool result');
const msgNonObj = await core.handleBenchmarkActorMcpMessage({ id: 18, method: 'tools/call', params: { name: 'post_coordination_note', arguments: 'hi' } }, deps);
assert(badArgText(msgNonObj, /arguments must be an object with a "message" string/), 'post with non-object arguments -> an isError tool result');
const msgBlank = await core.handleBenchmarkActorMcpMessage({ id: 19, method: 'tools/call', params: { name: 'post_coordination_note', arguments: { message: '   ' } } }, deps);
assert(badArgText(msgBlank, /"message" must be a non-empty string/), 'post with a blank (whitespace-only) message -> an isError tool result');

// Folded EXTRA tools: the ACG corroboration-grid surface is injected at runtime; a mock here proves the pure
// handler PUBLISHES the injected tools in tools/list, ROUTES a call to dispatchExtraTool and wraps its result,
// rides a folded-tool argument error in the isError envelope, and rides a genuine folded-tool failure there too.
const extraTool = { name: 'demo_grid_tool', description: 'demo', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
const extraDeps = {
  ...deps,
  extraTools: [extraTool],
  dispatchExtraTool: (name, args) => {
    if (args && args.bad) { throw new core.McpArgumentError('bad demo arg'); }
    if (args && args.boom) { throw new Error('grid tool exploded'); }
    return { ok: true, echo: args ?? null };
  },
};
const extraList = await core.handleBenchmarkActorMcpMessage({ id: 20, method: 'tools/list' }, extraDeps);
assert(extraList.result.tools.length === 10 && extraList.result.tools.some((t) => t.name === 'demo_grid_tool'), 'tools/list folds injected extra tools alongside the 9 core tools');
const extraCall = await core.handleBenchmarkActorMcpMessage({ id: 21, method: 'tools/call', params: { name: 'demo_grid_tool', arguments: { x: 1 } } }, extraDeps);
assert(JSON.parse(extraCall.result.content[0].text).ok === true, 'tools/call routes a folded tool to dispatchExtraTool and wraps its plain result');
const alreadyWrappedDeps = {
  ...extraDeps,
  dispatchExtraTool: () => ({ content: [{ type: 'text', text: 'already wrapped' }] }),
};
const alreadyWrapped = await core.handleBenchmarkActorMcpMessage({ id: 211, method: 'tools/call', params: { name: 'demo_grid_tool' } }, alreadyWrappedDeps);
assert(alreadyWrapped.result.content[0].text === 'already wrapped', 'folded tools preserve an existing MCP result envelope');
const extraBad = await core.handleBenchmarkActorMcpMessage({ id: 22, method: 'tools/call', params: { name: 'demo_grid_tool', arguments: { bad: true } } }, extraDeps);
assert(badArgText(extraBad, /^Tool error: bad demo arg\.$/), 'a folded-tool argument error rides isError in the result envelope');
const extraBoom = await core.handleBenchmarkActorMcpMessage({ id: 23, method: 'tools/call', params: { name: 'demo_grid_tool', arguments: { boom: true } } }, extraDeps);
assert(extraBoom.result && extraBoom.result.isError === true, 'a folded-tool execution failure rides isError in the result envelope');
const extraStringBoom = await core.handleBenchmarkActorMcpMessage({
  id: 231,
  method: 'tools/call',
  params: { name: 'demo_grid_tool' },
}, { ...extraDeps, dispatchExtraTool: () => { throw 'string failure'; } });
assert(extraStringBoom.result.isError === true && /string failure/.test(extraStringBoom.result.content[0].text), 'non-Error folded-tool failures remain agent-readable');

// loadAcgGridTools folds the REAL bundled grid tools (out/acg-mcp-bundle/) into a deps object, and degrades
// quietly when the bundle is absent -- exercised in-process for determinism + coverage of the runtime loader.
const runner = require(serverPath);
const gridDeps = { ...deps };
await runner.loadAcgGridTools(gridDeps, root);
assert(
  Array.isArray(gridDeps.extraTools) && gridDeps.extraTools.length === 9 && typeof gridDeps.dispatchExtraTool === 'function',
  'loadAcgGridTools folds the 9 ACG grid tools into the server deps from the staged bundle'
);
const gridList = await core.handleBenchmarkActorMcpMessage({ id: 30, method: 'tools/list' }, gridDeps);
assert(gridList.result.tools.length === 18, 'the folded deps publish all 18 tools (9 core + 9 grid)');
const gridOk = await core.handleBenchmarkActorMcpMessage({ id: 31, method: 'tools/call', params: { name: 'spin_up_witness', arguments: { plane: 'WIN' } } }, gridDeps);
assert(JSON.parse(gridOk.result.content[0].text).plane === 'WIN', 'a folded grid tool executes via the loaded deps');
const gridBad = await core.handleBenchmarkActorMcpMessage({ id: 32, method: 'tools/call', params: { name: 'run_quorum', arguments: {} } }, gridDeps);
assert(badArgText(gridBad, /Tool error: /), "a folded grid tool's argument error rides isError in the result envelope");
const degradeDeps = { ...deps };
await runner.loadAcgGridTools(degradeDeps, join(root, 'no-such-acg-bundle-root-xyz'));
assert(degradeDeps.extraTools === undefined, 'loadAcgGridTools degrades quietly (no extra tools) when the bundle is absent');
const malformedGridRoot = join(tmpdir(), 'lba-malformed-grid-xyz');
rmSync(malformedGridRoot, { recursive: true, force: true });
mkdirSync(join(malformedGridRoot, 'out', 'acg-mcp-bundle', 'acg-mcp'), { recursive: true });
writeFileSync(join(malformedGridRoot, 'out', 'acg-mcp-bundle', 'acg-mcp', 'grid-tools.mjs'), 'export const ACG_GRID_TOOLS = {}; export const dispatchGridTool = null;');
const malformedDeps = { ...deps };
await runner.loadAcgGridTools(malformedDeps, malformedGridRoot);
assert(malformedDeps.extraTools === undefined, 'loadAcgGridTools ignores a malformed bundle surface');
rmSync(malformedGridRoot, { recursive: true, force: true });
console.log('mcp-core: PASS -- protocol dispatch + 4 tools + folded extra-tool routing + -32601/-32602 error codes');

// ---- 2. ACTIVATION: the extension registers the MCP provider (manifest id == runtime id) ----
const captured = [];
class McpStdioServerDefinition {
  constructor(label, command, args, env, version) {
    Object.assign(this, { label, command, args, env, version });
  }
}
const mockVscode = {
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    showInputBox: async () => undefined,
    showErrorMessage: () => undefined,
  },
  ViewColumn: { Active: -1 },
  Uri: {
    joinPath: (b, ...p) => ({ path: [b && b.path ? b.path : '', ...p].join('/') }),
    parse: (s) => ({ toString: () => s, path: s, scheme: String(s).split(':')[0] }),
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }), workspaceFolders: [], getConfiguration: () => ({ get: (_k, d) => d }) },
  languages: { setTextDocumentLanguage: async (d) => d },
  lm: {
    registerMcpServerDefinitionProvider: (id, provider) => {
      captured.push({ id, provider });
      return { dispose() {} };
    },
  },
  McpStdioServerDefinition,
};
const childProcessMock = {
  execFile: (_f, _a, ob, mc) => {
    const cb = typeof ob === 'function' ? ob : mc;
    cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  },
};
const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'vscode') return mockVscode;
  if (request === 'node:child_process' || request === 'child_process') return childProcessMock;
  return originalLoad.call(this, request, parent, isMain);
};

const ext = require(extPath);
const subscriptions = [];
const activationStorage = mkdtempSync(join(tmpdir(), 'lba-mcp-activation-'));
ext.activate({
  subscriptions,
  extensionPath: '/ext',
  extensionUri: { path: '/ext', fsPath: '/ext' },
  globalStorageUri: { fsPath: activationStorage },
  extension: { packageJSON: { version: '0.1.1' } },
});
ext.activate({
  subscriptions,
  extensionUri: { path: '/uri-only', fsPath: '/uri-only' },
  globalStorageUri: { fsPath: activationStorage },
  extension: { packageJSON: {} },
});
Module._load = originalLoad;

assert(captured.length === 2, 'activate() registers one MCP server definition provider per activation context');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifestId = manifest.contributes.mcpServerDefinitionProviders[0].id;
assert(
  captured[0].id === manifestId,
  `runtime provider id (${captured[0].id}) must match the manifest contribution id (${manifestId})`
);
const defs = captured[0].provider.provideMcpServerDefinitions();
assert(Array.isArray(defs) && defs.length === 1, 'the provider yields exactly one server definition');
assert(defs[0].command === process.execPath, 'the server launches with the editor Node (process.execPath)');
assert(defs[0].env.LBA_CAPTURE_ROOT === join(activationStorage, 'captures'), 'the provider passes the private Global Storage capture root to stdio');
assert(
  /out[\\/]+mcp[\\/]+runBenchmarkActorMcpServer\.js$/.test(defs[0].args[0]),
  'the server arg is the bundled stdio entrypoint (out/mcp/runBenchmarkActorMcpServer.js)'
);
const uriOnlyDefs = captured[1].provider.provideMcpServerDefinitions();
assert(uriOnlyDefs[0].args[0].includes('uri-only'), 'provider falls back to extensionUri when extensionPath is absent');

// provider field-builder + registration fallback branches (module is cached with the mock vscode binding).
const providerMod = require(join(root, 'out', 'mcp', 'benchmarkActorMcpServerProvider.js'));
const fExplicit = providerMod.buildBenchmarkActorMcpServerDefinitionFields({ extensionPath: '/x', execPath: '/node', scriptPath: '/explicit/server.js' });
assert(fExplicit.args[0] === '/explicit/server.js' && fExplicit.version === undefined, 'buildFields honors an explicit scriptPath and an absent version');
// LBA-REQ-066 (off-Discussions step 7, net-only): busEnvFromConfig maps only the net bus config to the MCP server's env.
const envNet = providerMod.busEnvFromConfig({ netHosts: '10.0.2.2', netLog: '/tmp/bus.jsonl' });
assert(
  envNet.COLLAB_NET_HOSTS === '10.0.2.2'
    && envNet.COLLAB_NET_LOG === '/tmp/bus.jsonl'
    && typeof envNet.LBA_LBABUS_PATH === 'string'
    && !('COLLAB_TRANSPORT' in envNet),
  'busEnvFromConfig maps net hosts + log + resolved lbabus to env (net-only, no transport env)',
);
const envNone = providerMod.busEnvFromConfig({ netHosts: '', netLog: '' });
assert(
  Object.keys(envNone).length === 1 && typeof envNone.LBA_LBABUS_PATH === 'string',
  'busEnvFromConfig still passes the resolved lbabus path when the net bus is unconfigured',
);
const envCapture = providerMod.busEnvFromConfig({ netHosts: '', netLog: '' }, '/private/global-storage/captures');
assert(envCapture.LBA_CAPTURE_ROOT === '/private/global-storage/captures', 'busEnvFromConfig passes the capture root only as a private child-process environment value');
assert(envCapture.LBA_FFMPEG_PATH === undefined, 'busEnvFromConfig omits LBA_FFMPEG_PATH when the ffmpegPath setting is empty');
const envFfmpeg = providerMod.busEnvFromConfig({ netHosts: '', netLog: '' }, '', '/opt/ffmpeg/bin/ffmpeg');
assert(envFfmpeg.LBA_FFMPEG_PATH === '/opt/ffmpeg/bin/ffmpeg' && envFfmpeg.LBA_CAPTURE_ROOT === undefined, 'busEnvFromConfig passes the configured ffmpegPath to the MCP server for export_capture_clip');
// LBA-REQ-108: the MCP capture tools read the same captures folder as the capture commands.
const storageRoot = join(root, 'capture-drive');
const gsDir = join(root, 'global-storage');
assert(providerMod.mcpCaptureRoot('', gsDir) === join(gsDir, 'captures'), 'mcpCaptureRoot keeps global storage when captureStorageRoot is empty');
assert(providerMod.mcpCaptureRoot(storageRoot, gsDir) === join(storageRoot, 'captures') && providerMod.mcpCaptureRoot(storageRoot, undefined) === join(storageRoot, 'captures'), 'mcpCaptureRoot follows captureStorageRoot');
assert(providerMod.mcpCaptureRoot('relative', gsDir) === '' && providerMod.mcpCaptureRoot('', undefined) === '', 'mcpCaptureRoot gives no root for an invalid setting or a host without global storage');
assert(providerMod.mcpCaptureRoot(null, gsDir) === '' && providerMod.mcpCaptureRoot(5, gsDir) === '', 'mcpCaptureRoot gives no root, not global storage, for a non-string setting');
const fDefault = providerMod.buildBenchmarkActorMcpServerDefinitionFields({ extensionPath: '/x', execPath: '/node', version: '1.2.3' });
assert(fDefault.args[0] === providerMod.resolveBenchmarkActorMcpServerScriptPath('/x') && fDefault.version === '1.2.3', 'buildFields resolves the default script path + carries the version');
const capturedDirect = [];
mockVscode.lm.registerMcpServerDefinitionProvider = (id, provider) => { capturedDirect.push({ id, provider }); return { dispose() {} }; };
const dispFallback = providerMod.registerBenchmarkActorMcpServerProvider({ subscriptions: [], extensionUri: { fsPath: '/via-uri' } });
assert(dispFallback && capturedDirect.length === 1, 'registerProvider without extensionPath falls back to extensionUri.fsPath and registers');
assert(/via-uri[\\/]+out[\\/]+mcp/.test(capturedDirect[0].provider.provideMcpServerDefinitions()[0].args[0]), 'the fallback definition resolves the script under the extensionUri fsPath');
mockVscode.lm.registerMcpServerDefinitionProvider = undefined; // simulate a host predating the MCP API
const noop = providerMod.registerBenchmarkActorMcpServerProvider({ subscriptions: [] });
assert(noop === undefined, 'registerProvider is a no-op (undefined) when the host lacks the MCP definition-provider API');

for (const subscription of subscriptions) subscription?.dispose?.();
rmSync(activationStorage, { recursive: true, force: true });
console.log('mcp-activation: PASS -- provider registered, manifest id == runtime id, bundled stdio launch');

// ---- 3. STDIO: real newline-delimited JSON-RPC round-trip against the spawned server ----
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const got = new Map();
  let parseErr = null;
  const want = [1, 2, 3, 4, 5, 6];
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error('stdio round-trip timed out'));
  }, 15000);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.id !== null) got.set(msg.id, msg);
        else if (msg.error && msg.error.code === -32700) parseErr = msg;
      }
      i = buf.indexOf('\n');
    }
    if (!want.every((id) => got.has(id))) return;
    clearTimeout(timer);
    try {
      assert(got.get(1).result.protocolVersion === '2025-06-18', '[stdio] initialize protocol version');
      assert(got.get(1).result.serverInfo.name === 'labview-benchmark-actor', '[stdio] initialize serverInfo name');
      const stdioTools = got.get(2).result.tools.map((t) => t.name);
      assert(stdioTools.length === 18, '[stdio] tools/list folds the 9 core + 9 ACG grid tools (18 total)');
      for (const g of ['run_quorum', 'verify_attestation', 'verify_inclusion', 'verify_before_install', 'spin_up_witness']) {
        assert(stdioTools.includes(g), `[stdio] tools/list includes the folded grid tool ${g}`);
      }
      const env = JSON.parse(got.get(3).result.content[0].text);
      assert(
        env.schema === 'labview-benchmark-actor/benchmark-series@v1' &&
          typeof env.seriesHash === 'string' &&
          Array.isArray(env.series),
        '[stdio] get_benchmark_series returns the deterministic hashed series envelope'
      );
      assert(got.get(4).error && got.get(4).error.code === -32602, '[stdio] unknown tool -> -32602');
      assert(
        got.get(5).result && got.get(5).result.content && typeof got.get(5).result.content[0].text === 'string',
        '[stdio] get_host_capabilities returns a content result (runLbabus success or a soft ENOENT isError)'
      );
      assert(parseErr && parseErr.error.code === -32700, '[stdio] a malformed line yields a -32700 parse error (id null)');
      const grid6 = JSON.parse(got.get(6).result.content[0].text);
      assert(grid6.executed === false && /gh codespace create/.test(grid6.command), '[stdio] a folded grid tool (spin_up_witness) executes in the single shipped server binary');
    } catch (e) {
      child.kill();
      reject(e);
      return;
    }
    child.stdin.end();
    child.on('close', () => resolve());
  });
  child.stderr.on('data', () => {}); // ready banner + diagnostics; ignore
  child.on('error', reject);

  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_benchmark_series' } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope' } });
  child.stdin.write('this is not valid json\n');
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_host_capabilities' } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'spin_up_witness', arguments: { plane: 'CODESPACE' } } });
});
console.log('mcp-stdio: PASS -- spawned server round-trips initialize + tools/list + tools/call over stdio');

// ---- 3b. STDIO lifecycle: the poll + post coordination-bus tools exercise the runLbabus arrows, and a FINAL
//          line WITHOUT a trailing newline proves the stream-end leftover-buffer flush. lbabus is deliberately
//          off-PATH so `post` degrades to a soft ENOENT and NEVER writes to the live coordination bus. ----
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: '/nonexistent-lba-path' }
  });
  let buf = '';
  let ended = false;
  const got = new Map();
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error('stdio lifecycle timed out'));
  }, 15000);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) {
        const m = JSON.parse(line);
        if (m.id !== undefined && m.id !== null) got.set(m.id, m);
      }
      i = buf.indexOf('\n');
    }
    if (got.has(20) && got.has(21) && !ended) {
      // poll(20) + post(21) answered; end the stream to flush the trailing no-newline line 22.
      ended = true;
      child.stdin.end();
      return;
    }
    if (!got.has(22)) return;
    clearTimeout(timer);
    try {
      assert(
        got.get(20).result && Array.isArray(got.get(20).result.content),
        '[stdio-life] poll_coordination_bus returns a content result (runLbabus soft ENOENT off-PATH)'
      );
      assert(
        got.get(21).result && Array.isArray(got.get(21).result.content),
        '[stdio-life] post_coordination_note returns a content result (soft ENOENT -- never touches the live bus)'
      );
      assert(
        got.get(22).result && got.get(22).result.protocolVersion === '2025-06-18',
        '[stdio-life] a final line WITHOUT a trailing newline is still dispatched on stream end (leftover-buffer flush)'
      );
    } catch (e) {
      child.kill();
      reject(e);
      return;
    }
    child.on('close', () => resolve());
  });
  child.stderr.on('data', () => {}); // ready banner + diagnostics; ignore
  child.on('error', reject);

  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'poll_coordination_bus', arguments: { tail: 3 } } });
  send({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'post_coordination_note', arguments: { message: 'lifecycle probe (off-PATH, discarded)' } } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'initialize' })); // NO trailing newline -> flushed on end
});
console.log('mcp-stdio-life: PASS -- poll/post coordination-bus arrows + stream-end leftover-buffer flush');

// ---- 3c. CORRUPT/RELOCATED install fault paths, unit-driven in-process on the REAL entrypoint module so the
//          graceful-degradation branches are proven (and instrumented): a missing package.json makes
//          readServerVersion fall back to 'unknown', and a missing bundled series makes getBenchmarkSeries a
//          soft isError. errorText folds non-Error throwables to a string. ----
const server = require(serverPath);
assert(
  server.readServerVersion('/nonexistent-lba-root') === 'unknown',
  'readServerVersion falls back to "unknown" when package.json is unreadable'
);
assert(server.readServerVersion().length > 0, 'readServerVersion reads the real bundled version by default');
const versionRoot = join(tmpdir(), 'lba-version-unknown-xyz');
rmSync(versionRoot, { recursive: true, force: true });
mkdirSync(versionRoot, { recursive: true });
writeFileSync(join(versionRoot, 'package.json'), JSON.stringify({ version: 3 }));
assert(server.readServerVersion(versionRoot) === 'unknown', 'readServerVersion rejects a non-string package version');
rmSync(versionRoot, { recursive: true, force: true });
const seriesFault = await server.getBenchmarkSeries('/nonexistent-lba-root');
assert(
  seriesFault.isError === true && /unavailable/i.test(seriesFault.content[0].text),
  `getBenchmarkSeries degrades to a soft isError when the bundled series is missing, got: ${JSON.stringify(seriesFault)}`
);
const seriesOk = await server.getBenchmarkSeries();
assert(!seriesOk.isError && /benchmark-series@v1/.test(seriesOk.content[0].text), 'getBenchmarkSeries reads the real bundled series by default');
assert(server.errorText('a bare string') === 'a bare string', 'errorText passes a non-Error throwable through as a string');
assert(server.errorText(new Error('boom')) === 'boom', 'errorText unwraps an Error to its message');
// A system error is named by its code, never by its message (which names the file by its path): a client's model
// quotes an error text verbatim (local judge, built commit of 3.5.0).
const unreadable = Object.assign(
  new Error("EPERM: operation not permitted, open 'C:\\Users\\someone\\captures\\run-1\\capture.json'"),
  { code: 'EPERM', errno: null }
);
assert(server.errorText(unreadable) === 'EPERM', 'errorText names a system error by its code');
let realSystem = null;
try {
  readFileSync(tmpdir());
} catch (error) {
  realSystem = error;
}
assert(
  realSystem && server.errorText(realSystem) === realSystem.code && !server.errorText(realSystem).includes(tmpdir()),
  `errorText names a real system error (${realSystem && realSystem.code}) by its code only, got: ${server.errorText(realSystem)}`
);
const unreadableResult = server.captureToolError(unreadable, tmpdir());
assert(
  !unreadableResult.content[0].text.includes('C:\\Users') && unreadableResult.content[0].text === 'Tool error: EPERM.',
  `captureToolError of a system error names no path, got: ${JSON.stringify(unreadableResult)}`
);
// A system error carries its code in its message, as Node writes it (also for a program that cannot be started,
// and inside a wrapped message); an error whose message does not carry its code keeps its message.
assert(server.errorText(Object.assign(new Error('spawn C:\\Users\\someone\\lbabus.exe ENOENT'), { code: 'ENOENT' })) === 'ENOENT', 'errorText names a program that cannot be started by its code');
assert(
  server.errorText(Object.assign(new Error('cannot read the capture: EPERM: operation not permitted, open C:\\Users\\someone\\capture.json'), { code: 'EPERM' })) === 'EPERM',
  'errorText names a wrapped system error by its code'
);
assert(
  server.errorText(Object.assign(new Error('Custom Error'), { code: 'CUSTOM' })) === 'Custom Error' &&
    server.errorText(Object.assign(new Error('Custom Error'), { code: 'random', errno: -1 })) === 'Custom Error' &&
    server.errorText(Object.assign(new Error('Custom logic failed'), { code: 'ERR_CUSTOM' })) === 'Custom logic failed' &&
    server.errorText(Object.assign(new Error('Custom Logic'), { code: 'UNKNOWN' })) === 'Custom Logic' &&
    server.errorText(Object.assign(new Error('Custom Error'), { code: 'C:\\Users\\someone' })) === 'Custom Error',
  'errorText names an error whose message does not carry its code by its message, whatever its code property'
);
const unreadableNoRoot = server.captureToolError(unreadable, '');
assert(/start the server with --capture-root/.test(unreadableNoRoot.content[0].text), 'captureToolError of a system error without a capture root still names the remedy');
// Found through Nigel (3.5.2): "capture latest unavailable: EPERM." named neither the capture nor the cause. The text
// names the capture by its run id, the cause by its class and two ways on; it carries no path.
const unreadableText = server.captureUnavailableText('357ce805-1111-4222-8333-444455556666', 'EPERM');
assert(
  unreadableText ===
    "capture 357ce805-1111-4222-8333-444455556666 unavailable: the server's user cannot read it (EPERM). " +
      'Ask for read access to that capture, or name a run id whose list_captures entry says readable true.',
  `captureUnavailableText names the capture, the cause and the remedy, got: ${unreadableText}`
);
const unreadableResultText = server.captureToolError(new Error(unreadableText), tmpdir());
assert(unreadableResultText.content[0].text === `Tool error: ${unreadableText}`, 'the unreadable-capture error is quoted once, with one period');
// Found through Nigel (3.5.3): `latest` was a capture the user could not read while a readable capture existed, and the
// answer named no way to that capture. With a readable capture the text ends with the newest one; without one it is unchanged.
const readableRunId = 'b6e0594b-f695-4697-9670-9deb7fa5afb9';
const unreadableWayOn = server.captureUnavailableText('357ce805-1111-4222-8333-444455556666', 'EPERM', readableRunId);
assert(
  unreadableWayOn === `${unreadableText} The newest capture that is readable now is ${readableRunId}.`,
  `captureUnavailableText ends with the newest readable capture when one is given, got: ${unreadableWayOn}`
);
assert(
  server.captureUnavailableText('x', 'EACCES', undefined) ===
    "capture x unavailable: the server's user cannot read it (EACCES). Ask for read access to that capture, or name a run id whose list_captures entry says readable true.",
  'without a readable capture the text names none'
);
assert(
  server.newestReadableCaptureRunId('') === undefined && server.newestReadableCaptureRunId(join(tmpdir(), 'no-such-capture-root')) === undefined,
  'no capture root, no readable capture'
);
assert(server.captureIsReadable(tmpdir()) === false, 'a directory without a capture record is not a readable capture');
assert(/readable says whether the server can read each capture/.test(core.BENCHMARK_ACTOR_MCP_TOOLS.find((t) => t.name === 'list_captures').description), 'the list_captures description tells the model what readable means');
// A CLI failure without output names its exit or its signal, never the command line (the spawn error repeats it).
const failedCli = Object.assign(new Error('Command failed: lbabus net poll --log C:\\Users\\someone\\net.log --tail 5'), { status: 3 });
assert(
  !server.cliFailureDetail(failedCli).includes('C:\\Users') && server.cliFailureDetail(failedCli) === 'the command failed (exit 3) without output',
  `cliFailureDetail names the exit without the command line, got: ${server.cliFailureDetail(failedCli)}`
);
assert(
  server.cliFailureDetail(Object.assign(new Error('Command failed: lbabus net poll'), { killed: true, signal: 'SIGTERM' })) === 'the command failed (stopped with SIGTERM) without output',
  'cliFailureDetail names the signal of a killed command'
);
assert(
  server.cliFailureDetail(Object.assign(new Error('Command failed: lbabus net poll'), { status: null, signal: null })) ===
    'the command failed (no exit status) without output',
  'cliFailureDetail names a failure with no exit status as such, never as "exit null"'
);
// ---- A coordination CLI answer carries no path of the host (found through Nigel on 23 December 2026: the capabilities
//          text named the install path of a program on the host). The wiring runs with node standing in for the CLI. ----
const savedLbabusPath = process.env.LBA_LBABUS_PATH;
process.env.LBA_LBABUS_PATH = process.execPath;
const capsLine = '  [yes] vmware       C:\\Program Files (x86)\\VMware\\VMware Workstation\\vmrun.exe — Total running VMs: 0';
const capsAnswer = await server.runLbabus(['-e', `console.log(${JSON.stringify(capsLine)})`], 15000);
const deniedAnswer = await server.runLbabus(['-e', `console.error(${JSON.stringify('open C:\\Users\\someone\\lba.log denied')}); process.exit(2)`], 15000);
if (savedLbabusPath === undefined) delete process.env.LBA_LBABUS_PATH; else process.env.LBA_LBABUS_PATH = savedLbabusPath;
assert(capsAnswer.content[0].text === '  [yes] vmware       <path> — Total running VMs: 0', `[stdio] the capabilities line names no path and keeps its data, got: ${capsAnswer.content[0].text}`);
assert(
  deniedAnswer.isError === true && deniedAnswer.content[0].text === 'Tool error: open <path>',
  `[stdio] the failure detail names no path, got: ${deniedAnswer.content[0].text}`
);
const longAnswer = server.redactHostPaths(`${'line\n'.repeat(600)}see C:\\runs\\a\\b`);
assert(longAnswer.endsWith('see <path>') && !longAnswer.includes('(truncated)'), 'redactHostPaths redacts a whole answer without cutting it');
// The words after a dash that follows a path stay only when the rest of the clause cannot hold any part of a path.
const keepTail = [
  ['C:\\tools - count: 3', '<path> - count: 3'],
  ['x C:\\tools – y: 1', 'x <path> – y: 1'],
  ['C:\\a — b — c', '<path> — b — c'],
  ['C:\\a — "x"', '<path> — "x"'],
  ['C:\\a—b c', '<path>'],
  ['see C:\\runs\\a — b\\log.txt', 'see <path>'],
  ['see C:\\runs\\a — ~user x', 'see <path>'],
  ['see C:\\runs\\a — ../x', 'see <path>']
];
for (const [input, expected] of keepTail) {
  assert(server.redactHostPaths(input) === expected, `redactHostPaths keeps the words after a dash only when they hold no path: ${input} -> ${server.redactHostPaths(input)}`);
}
console.log('mcp-redaction: PASS -- coordination CLI answers and failures carry no host path');
const savedNetHosts = process.env.COLLAB_NET_HOSTS;
const savedNetLog = process.env.COLLAB_NET_LOG;
process.env.COLLAB_NET_HOSTS = ' 127.0.0.1:7420 ';
process.env.COLLAB_NET_LOG = ' C:\\logs\\bus.jsonl ';
assert(server.pollBusArgs(4).includes('--log'), 'pollBusArgs includes a configured receive log');
assert(server.postNoteArgs('hello').includes('--hosts'), 'postNoteArgs includes configured peers');
if (savedNetHosts === undefined) delete process.env.COLLAB_NET_HOSTS; else process.env.COLLAB_NET_HOSTS = savedNetHosts;
if (savedNetLog === undefined) delete process.env.COLLAB_NET_LOG; else process.env.COLLAB_NET_LOG = savedNetLog;
// Without a receive log or a peer host at launch, both coordination tools answer a no-op in this server's terms,
// not the CLI's `[stderr]` hint naming settings the server does not read (found through Nigel on 24 December 2026).
delete process.env.COLLAB_NET_HOSTS;
delete process.env.COLLAB_NET_LOG;
{
  const unconfigured = server.createServerDeps();
  const unpolled = await unconfigured.pollCoordinationBus({ tail: 5 });
  const unposted = await unconfigured.postCoordinationNote({ message: 'E7 probe' });
  assert(unpolled.content[0].text === 'poll_coordination_bus: nothing to poll, because no receive log is configured for this server. Start the server with --net-log <receive log file>, then poll again.' && !unpolled.isError,
    `unconfigured poll answers the no-op in the server's terms (got: ${unpolled.content[0].text})`);
  assert(unposted.content[0].text === 'post_coordination_note: the note was not sent, because no peer host is configured for this server. Start the server with --net-hosts <hosts>, then post again.' && !unposted.isError,
    `unconfigured post answers the no-op in the server's terms (got: ${unposted.content[0].text})`);
}
if (savedNetHosts === undefined) delete process.env.COLLAB_NET_HOSTS; else process.env.COLLAB_NET_HOSTS = savedNetHosts;
if (savedNetLog === undefined) delete process.env.COLLAB_NET_LOG; else process.env.COLLAB_NET_LOG = savedNetLog;
console.log('mcp-unconfigured-bus: PASS -- poll and post without a log or a peer answer the no-op in the server\'s terms');
console.log('mcp-stdio-corrupt: PASS -- version=unknown fallback + soft series isError + errorText folding (graceful)');

// ---- 4. STDIO with lbabus ABSENT (broken PATH): get_host_capabilities degrades to a SOFT ENOENT isError,
//         not a transport crash -- the graceful-degradation path for an agent on a host without lbabus. ----
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: '/nonexistent-lba-path' },
  });
  let buf = '';
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error('stdio ENOENT round-trip timed out'));
  }, 15000);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      i = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== 7) continue;
      clearTimeout(timer);
      try {
        assert(msg.result && msg.result.isError === true, '[stdio-noenv] lbabus-absent get_host_capabilities is a soft isError, not a crash');
        assert(/not on PATH|lbabus/i.test(msg.result.content[0].text), `[stdio-noenv] the soft error names the missing lbabus CLI, got: ${msg.result.content[0].text}`);
      } catch (e) {
        child.kill();
        reject(e);
        return;
      }
      child.stdin.end();
      child.on('close', () => resolve());
    }
  });
  child.stderr.on('data', () => {}); // ready banner + diagnostics; ignore
  child.on('error', reject);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'initialize' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_host_capabilities' } })}\n`);
});
console.log('mcp-stdio-noenv: PASS -- lbabus-absent host capabilities degrades to a soft isError (no crash)');
console.log('mcp-server: PASS');
