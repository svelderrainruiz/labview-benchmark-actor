#!/usr/bin/env node
// Launch switches of the standalone MCP entrypoint (LBA-REQ-019). An MCP client that can pass only a command
// and its arguments (no environment) gives the server its settings with switches; before them, such a client
// could not use the capture tools at all. Pure parse/apply checks on the compiled module, then the REAL
// entrypoint spawned with switches: a malformed argument ends the process before anything is read, a capture
// root given as a switch reaches the capture tool, and the switch wins over an environment variable.
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const root = join(here, '..');
const launchPath = join(root, 'out', 'mcp', 'mcpLaunchSettings.js');
const serverPath = join(root, 'out', 'mcp', 'runBenchmarkActorMcpServer.js');
for (const p of [launchPath, serverPath]) {
  assert(existsSync(p), `${p} not found -- run \`npm run compile\` first.`);
}
const launch = require(launchPath);

// ---- 1. PURE PARSE: every switch, trimmed values, and each malformed shape as its own message ----
const parsed = launch.parseMcpLaunchArgs([
  '--capture-root', ' C:\\captures ',
  '--lbabus', 'C:\\tools\\lbabus.exe',
  '--ffmpeg', 'ffmpeg.exe',
  '--net-hosts', '10.0.0.2:7420',
  '--net-log', 'C:\\logs\\bus.jsonl',
  '--ui-root', 'C:\\ui'
]);
assert(parsed.ok && parsed.help === false, 'six switches with a value each parse');
assert(
  parsed.settings.captureRoot === 'C:\\captures' &&
    parsed.settings.lbabusPath === 'C:\\tools\\lbabus.exe' &&
    parsed.settings.ffmpegPath === 'ffmpeg.exe' &&
    parsed.settings.netHosts === '10.0.0.2:7420' &&
    parsed.settings.netLog === 'C:\\logs\\bus.jsonl' &&
    parsed.settings.uiRoot === 'C:\\ui',
  'each switch fills its own setting with the trimmed value'
);
const malformed = [
  [['--bogus', 'x'], 'unknown argument "--bogus"'],
  [['value-without-switch'], 'unknown argument "value-without-switch"'],
  [['--capture-root'], '--capture-root needs a value'],
  [['--capture-root', '--lbabus', 'x'], '--capture-root needs a value'],
  [['--capture-root', '   '], '--capture-root needs a non-empty value'],
  [['--capture-root', 'a', '--capture-root', 'b'], '--capture-root is given more than once'],
  [['--lbabus', 'x', '--bogus'], 'unknown argument "--bogus"']
];
for (const [argv, expected] of malformed) {
  const result = launch.parseMcpLaunchArgs(argv);
  assert(!result.ok && result.error === expected, `parse rejects ${JSON.stringify(argv)} with "${expected}"`);
}
const help = launch.parseMcpLaunchArgs(['--help']);
assert(help.ok && help.help === true && Object.keys(help.settings).length === 0, '--help is a request for the usage, with no setting');
assert(launch.parseMcpLaunchArgs(['-h']).help === true, '-h is the short form of --help');
const none = launch.parseMcpLaunchArgs([]);
assert(none.ok && none.help === false && Object.keys(none.settings).length === 0, 'no argument is no setting: the environment is read as before');
// --verbose takes no value (found through Nigel, 3.4.0: a client folds stderr into its error text).
const verbose = launch.parseMcpLaunchArgs(['--verbose', '--capture-root', 'C:\\captures']);
assert(verbose.ok && verbose.settings.verbose === true && verbose.settings.captureRoot === 'C:\\captures', '--verbose is a flag beside the switches with a value');
assert(launch.parseMcpLaunchArgs(['--verbose', '--verbose']).error === '--verbose is given more than once', '--verbose is accepted once');
assert(
  launch.MCP_LAUNCH_USAGE.includes('--verbose') && launch.MCP_LAUNCH_USAGE.includes(launch.MCP_VERBOSE_ENV),
  'the usage lists --verbose with its environment variable'
);

// ---- 2. APPLY: a switch sets the variable the server reads, and nothing else ----
const env = { LBA_CAPTURE_ROOT: 'from-environment', PATH: 'keep' };
launch.applyMcpLaunchSettings({ captureRoot: 'from-switch', netHosts: '10.0.0.2:7420' }, env);
assert(env.LBA_CAPTURE_ROOT === 'from-switch', 'a switch replaces a variable that is already set');
assert(env.COLLAB_NET_HOSTS === '10.0.0.2:7420' && env.LBA_LBABUS_PATH === undefined && env.PATH === 'keep', 'a switch sets only its own variable');
const verboseEnv = {};
launch.applyMcpLaunchSettings({ verbose: true }, verboseEnv);
assert(verboseEnv[launch.MCP_VERBOSE_ENV] === '1', '--verbose sets its environment variable');
assert(launch.applyMcpLaunchSettings({}, {}) === undefined && Object.keys({}).length === 0, 'without --verbose nothing is set for it');
for (const spec of launch.MCP_LAUNCH_SWITCHES) {
  assert(launch.MCP_LAUNCH_USAGE.includes(spec.switch) && launch.MCP_LAUNCH_USAGE.includes(spec.env), `the usage lists ${spec.switch} with ${spec.env}`);
}

// ---- 3. THE REAL ENTRYPOINT, spawned with switches ----
const baseEnv = { ...process.env };
delete baseEnv.LBA_CAPTURE_ROOT;
delete baseEnv.COLLAB_NET_HOSTS;
function run(args, messages, envExtra = {}) {
  const input = `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`;
  return spawnSync(process.execPath, [serverPath, ...args], {
    input,
    env: { ...baseEnv, ...envExtra },
    encoding: 'utf8',
    timeout: 20000
  });
}
function responses(stdout) {
  return stdout.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line));
}
const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize' };
const latestClip = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'export_capture_clip', arguments: { runId: 'latest' } } };

const bad = run(['--bogus', 'x'], []);
assert(bad.status === 2 && bad.stdout.length === 0, 'a malformed argument ends the process with exit code 2 before anything is answered');
assert(/unknown argument "--bogus"/.test(bad.stderr) && /Usage: node runBenchmarkActorMcpServer\.js/.test(bad.stderr), 'the malformed argument and the usage are printed on stderr');
const helped = run(['--help'], []);
assert(helped.status === 0 && helped.stdout.length === 0 && /Usage: node runBenchmarkActorMcpServer\.js/.test(helped.stderr), '--help prints the usage on stderr and ends with exit code 0');

const captureRoot = mkdtempSync(join(tmpdir(), 'lba-mcp-launch-'));
try {
  const plain = responses(run([], [initialize, latestClip]).stdout);
  assert(/No capture root was given at launch/.test(plain[0].result.instructions), 'without a capture root the initialize instructions tell the model so');
  assert(/No coordination-bus hosts/.test(plain[0].result.instructions), 'without bus hosts the initialize instructions tell the model so');
  assert(
    plain[1].result.isError === true && /does not exist\. To read captures, start the server with --capture-root/.test(plain[1].result.content[0].text),
    'without a capture root the capture tool answers the missing-root error, its own words ended with a period before the remedy'
  );
  assert(!/\s{2,}/.test(plain[1].result.content[0].text), 'the error text holds no double space between its sentences');
  assert(/--capture-root <directory>/.test(plain[1].result.content[0].text), 'the missing-root error names the switch that fixes it (the model has no other instruction to quote)');
  const quietRun = run([], [initialize]);
  assert(!/MCP server ready/.test(quietRun.stderr), 'by default the ready line is not printed on stderr (a client folds stderr into its error text)');
  const listMsg = { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_captures', arguments: {} } };
  const infoMsg = { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_server_info', arguments: {} } };
  const plainMore = responses(run([], [listMsg, infoMsg]).stdout);
  assert(
    plainMore[0].result.isError === true && /does not exist\. To read captures/.test(plainMore[0].result.content[0].text),
    'without a capture root list_captures answers the missing-root error'
  );
  const plainInfo = JSON.parse(plainMore[1].result.content[0].text);
  assert(
    plainInfo.version === require(join(root, 'package.json')).version && plainInfo.launch.captureRoot === 'missing' && !/[A-Za-z]:[\\/]/.test(plainMore[1].result.content[0].text),
    'get_server_info reports the package version and the settings as states, without a path'
  );
  const verboseRun = run(['--verbose'], [initialize]);
  assert(/labview-benchmark-actor MCP server ready/.test(verboseRun.stderr) && verboseRun.status === 0, 'with --verbose the ready line is printed on stderr');
  const switched = responses(run(['--capture-root', captureRoot, '--net-hosts', '10.0.0.2:7420'], [initialize, latestClip]).stdout);
  assert(
    !/No capture root was given at launch/.test(switched[0].result.instructions) &&
      !/No coordination-bus hosts/.test(switched[0].result.instructions),
    'a capture root and bus hosts given as switches remove the two limits from the instructions'
  );
  assert(
    switched[1].result.isError === true && /no assembled capture \(capture\.json\) under the capture root\.$/.test(switched[1].result.content[0].text),
    'with the switch the capture tool reads that root (an empty root is a different answer than a missing one; the error ends with a period)'
  );
  const switchedMore = responses(run(['--capture-root', captureRoot], [listMsg, infoMsg]).stdout);
  const switchedList = JSON.parse(switchedMore[0].result.content[0].text);
  assert(
    !switchedMore[0].result.isError && switchedList.count === 0 && switchedList.latest === null && switchedList.captures.length === 0,
    'with the switch list_captures reads that root (an empty root lists no capture)'
  );
  assert(JSON.parse(switchedMore[1].result.content[0].text).launch.captureRoot === 'present', 'get_server_info reports the capture root as present when the switch gave it');
  const overridden = responses(run(['--capture-root', captureRoot], [initialize], { LBA_CAPTURE_ROOT: join(captureRoot, 'not-the-root') }).stdout);
  assert(!/No capture root was given at launch/.test(overridden[0].result.instructions), 'a switch is applied whatever the environment already holds');
  const absentRoot = responses(run(['--capture-root', join(captureRoot, 'absent-root')], [listMsg]).stdout);
  assert(
    absentRoot[0].result.isError === true &&
      /does not exist\. To read captures/.test(absentRoot[0].result.content[0].text) &&
      /--capture-root <directory>/.test(absentRoot[0].result.content[0].text),
    'a capture root that is a path which does not exist answers the missing-root error with its remedy'
  );
  const givenCli = responses(
    run(['--lbabus', join(captureRoot, 'absent-lbabus.exe')], [
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_host_capabilities' } },
      infoMsg
    ]).stdout
  );
  const givenHosts = givenCli.find((message) => message.id === 3);
  assert(
    givenHosts.result.isError === true &&
      /not found at the path given for lbabus/.test(givenHosts.result.content[0].text) &&
      !givenHosts.result.content[0].text.includes('absent-lbabus.exe'),
    'an lbabus path given as a switch is the command the tools run, and a missing one is named without its path'
  );
  const givenInfo = givenCli.find((message) => message.id === 6);
  assert(JSON.parse(givenInfo.result.content[0].text).launch.lbabus === 'path given', 'get_server_info reports an lbabus path given as a switch as a state, not the path');
} finally {
  rmSync(captureRoot, { recursive: true, force: true });
}
console.log('mcp-launch-settings: PASS -- switches parsed, applied and honoured by the spawned entrypoint (capture root, bus hosts, lbabus path)');
