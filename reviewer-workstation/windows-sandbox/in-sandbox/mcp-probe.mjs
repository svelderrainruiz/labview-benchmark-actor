// mcp-probe.mjs -- runs INSIDE the Windows Sandbox only (exercise.ps1 -Suite tc, TC-10). Starts the installed
// extension's stdio MCP server (out/mcp/runBenchmarkActorMcpServer.js) with node, initializes it, lists its tools and
// calls get_benchmark_series, then prints one JSON summary: the tool names, their count and whether the series call
// returned content without an error. No network: the server speaks newline-delimited JSON-RPC over stdio.
//   node mcp-probe.mjs <extension folder> [lbabus.exe]
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const [extensionDir, lbabus] = process.argv.slice(2);
if (!extensionDir) { console.error('usage: node mcp-probe.mjs <extension folder> [lbabus.exe]'); process.exit(2); }
const env = { ...process.env };
if (lbabus) env.LBA_LBABUS_PATH = lbabus;
const server = spawn(process.execPath, [join(extensionDir, 'out', 'mcp', 'runBenchmarkActorMcpServer.js')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let buffer = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id !== undefined && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  }
});
let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const summary = { tools: [], count: 0, seriesOk: false, error: null };
try {
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lba-sandbox-mcp-probe', version: '1' } });
  if (init.error) throw new Error(`initialize: ${init.error.message}`);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await request('tools/list', {});
  if (list.error) throw new Error(`tools/list: ${list.error.message}`);
  summary.tools = list.result.tools.map((t) => t.name).sort();
  summary.count = summary.tools.length;
  const call = await request('tools/call', { name: 'get_benchmark_series', arguments: {} });
  summary.seriesOk = !call.error && call.result?.isError !== true && Array.isArray(call.result?.content) && call.result.content.length > 0;
  if (!summary.seriesOk) summary.error = `get_benchmark_series: ${JSON.stringify(call.error ?? call.result).slice(0, 300)}`;
} catch (e) {
  summary.error = e.message;
} finally {
  server.kill();
}
console.log(JSON.stringify(summary));
process.exit(summary.error ? 1 : 0);
