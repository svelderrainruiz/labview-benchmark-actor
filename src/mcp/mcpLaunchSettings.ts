/**
 * Launch settings of the standalone MCP entrypoint (LBA-REQ-019).
 *
 * The extension launches the server with a process environment built from its settings
 * (`busEnvFromConfig`). An MCP client that can pass only a command and its arguments had no way to give the
 * server a capture root, a bus configuration, an ffmpeg path or an lbabus executable, so from such a client
 * the capture tools and the capture resources could not work. Each switch below sets the environment
 * variable the server already reads; the switch wins over a variable that is already set. The module is
 * pure string handling: parsing returns settings or an error, applying writes environment variables.
 */

export interface McpLaunchSettings {
  lbabusPath?: string;
  captureRoot?: string;
  ffmpegPath?: string;
  netHosts?: string;
  netLog?: string;
  uiRoot?: string;
  /** `--verbose`: print the ready line on stderr (a client shows a server's stderr in its error text). */
  verbose?: boolean;
}

/** The environment variable of `--verbose`. */
export const MCP_VERBOSE_ENV = 'LBA_MCP_VERBOSE';

/** The switch that turns verbosity on; it takes no value. */
export const MCP_VERBOSE_SWITCH = '--verbose';

export interface McpLaunchSwitch {
  readonly switch: string;
  /** The setting the switch carries (every one but `verbose`, which takes no value). */
  readonly key: Exclude<keyof McpLaunchSettings, 'verbose'>;
  readonly env: string;
  /** The extension setting the variable is normally built from. */
  readonly setting: string;
}

export const MCP_LAUNCH_SWITCHES: readonly McpLaunchSwitch[] = [
  { switch: '--lbabus', key: 'lbabusPath', env: 'LBA_LBABUS_PATH', setting: 'resolveLbabusExecutable()' },
  { switch: '--capture-root', key: 'captureRoot', env: 'LBA_CAPTURE_ROOT', setting: 'labviewBenchmarkActor.captureStorageRoot (else the extension Global Storage)' },
  { switch: '--ffmpeg', key: 'ffmpegPath', env: 'LBA_FFMPEG_PATH', setting: 'labviewBenchmarkActor.ffmpegPath' },
  { switch: '--net-hosts', key: 'netHosts', env: 'COLLAB_NET_HOSTS', setting: 'labviewBenchmarkActor.busNetHosts' },
  { switch: '--net-log', key: 'netLog', env: 'COLLAB_NET_LOG', setting: 'labviewBenchmarkActor.busNetLog' },
  { switch: '--ui-root', key: 'uiRoot', env: 'LBA_ECOSYSTEM_UI_ROOT', setting: 'labviewBenchmarkActor.ecosystemUiRoot' }
];

export type McpLaunchParseResult =
  | { readonly ok: true; readonly help: boolean; readonly settings: McpLaunchSettings }
  | { readonly ok: false; readonly error: string };

const SWITCH_PREFIX = '--';

function fail(error: string): McpLaunchParseResult {
  return { ok: false, error };
}

/** Parse the command-line arguments of the standalone entrypoint. A switch takes exactly one value (the next
 *  argument, which may not itself be a switch), is accepted once, and `--help` prints the usage. */
export function parseMcpLaunchArgs(argv: readonly string[]): McpLaunchParseResult {
  const settings: McpLaunchSettings = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      return { ok: true, help: true, settings: {} };
    }
    if (token === MCP_VERBOSE_SWITCH) {
      if (settings.verbose) {
        return fail(`${MCP_VERBOSE_SWITCH} is given more than once`);
      }
      settings.verbose = true;
      continue;
    }
    const spec = MCP_LAUNCH_SWITCHES.find((candidate) => candidate.switch === token);
    if (!spec) {
      return fail(`unknown argument "${token}"`);
    }
    if (settings[spec.key] !== undefined) {
      return fail(`${spec.switch} is given more than once`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith(SWITCH_PREFIX)) {
      return fail(`${spec.switch} needs a value`);
    }
    if (value.trim().length === 0) {
      return fail(`${spec.switch} needs a non-empty value`);
    }
    settings[spec.key] = value.trim();
    i++;
  }
  return { ok: true, help: false, settings };
}

/** Write the given settings into the environment as the variables the server reads. */
export function applyMcpLaunchSettings(settings: McpLaunchSettings, env: NodeJS.ProcessEnv = process.env): void {
  for (const spec of MCP_LAUNCH_SWITCHES) {
    const value = settings[spec.key];
    if (value !== undefined) {
      env[spec.env] = value;
    }
  }
  if (settings.verbose) {
    env[MCP_VERBOSE_ENV] = '1';
  }
}

export const MCP_LAUNCH_USAGE = [
  'Usage: node runBenchmarkActorMcpServer.js [switches]',
  'Each switch takes one value and sets the environment variable the extension passes at launch:',
  ...MCP_LAUNCH_SWITCHES.map((spec) => `  ${spec.switch.padEnd(14)} ${spec.env}  (${spec.setting})`),
  `  ${MCP_VERBOSE_SWITCH.padEnd(14)} ${MCP_VERBOSE_ENV} (prints the ready line on stderr)`,
  'A switch is accepted once and replaces a variable that is already set. Without a switch the server',
  'reads the environment only: no capture root means the capture tools answer with an error.'
].join('\n');
