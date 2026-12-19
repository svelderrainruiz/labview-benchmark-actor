import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Host integration capabilities (LBA-REQ-144). This module is free of `vscode` and of the LabVIEW
 * Benchmark Actor's own tooling: it reads facts about the host and derives, per purpose, the ordered
 * execution environments that the host unlocks for integration work. It takes no action on the host:
 * no container mode is switched, nothing is started or installed, and no work is routed to an
 * environment (instance routing stays with the capability-aware router, ADR-0029).
 * The count of CPU threads the host offers is a detected capability too (the operator's instruction of
 * 19 December 2026, "CPU threads to appear on DIAdem"): a consumer that shows the host's facts, such as the
 * DIAdem reviewer station, reads it from the plan.
 */

/** What the host offers, read by {@link probeHost} or written by a test. */
export interface HostProbe {
  /** `process.platform` of the host (`win32`, `linux`, ...). */
  readonly platform: string;
  /** A container engine answers `docker version`. */
  readonly containerEngine: boolean;
  /** Docker Desktop is the engine's host application (it can run Windows and Linux containers). */
  readonly dockerDesktop: boolean;
  /** The operating system of the containers the engine runs now (`windows` or `linux`); null without an engine. */
  readonly containerOs: 'windows' | 'linux' | null;
  /** A user session with a desktop is attached to the host (a UI can be shown). */
  readonly interactiveSession: boolean;
  /** Names of the VM providers found on the host (`vagrant`, `virtualbox`, `vmware`), in that order. */
  readonly vmProviders: readonly string[];
  /** LabVIEW 64-bit is installed (Windows hosts only; false elsewhere). */
  readonly labview64: boolean;
  /** LabVIEW 32-bit is installed (Windows hosts only; false elsewhere). */
  readonly labview32: boolean;
  /** The count of logical CPU threads the host offers this process (`os.availableParallelism()`); 0 when the host exposes no count. */
  readonly cpuThreads: number;
}

/** An execution environment the host unlocks for integration work, with its place in the preference order. */
export interface IntegrationEnvironment {
  /** `windows-container`, `linux-container`, `host` or `vm`. */
  readonly kind: 'windows-container' | 'linux-container' | 'host' | 'vm';
  /** 1 is the first choice of the host. */
  readonly rank: number;
  /** The purpose this environment serves first (the operator's order of 19 December 2026). */
  readonly purpose: string;
  /** Why the host unlocks it, in terms of the probe. */
  readonly reason: string;
}

/** An environment the host withholds, with the capability it lacks. */
export interface WithheldEnvironment {
  readonly kind: IntegrationEnvironment['kind'];
  readonly missingCapability: string;
}

export interface HostIntegrationPlan {
  readonly detected: readonly string[];
  readonly unlocked: readonly IntegrationEnvironment[];
  readonly withheld: readonly WithheldEnvironment[];
}

/** Reads one command of the host; returns its first output line or null when it fails. */
export type CommandProbe = (command: string, args: readonly string[]) => Promise<string | null>;

export const defaultProbe: CommandProbe = async (command, args) => {
  try {
    const { stdout } = await execFileAsync(command, args, { timeout: 10000, windowsHide: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

const VM_PROVIDER_COMMANDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['vagrant', ['--version']],
  ['VBoxManage', ['--version']],
  ['vmrun', ['list']],
];

/** The session variables of a process (`SESSIONNAME` on Windows; `DISPLAY` or `WAYLAND_DISPLAY` on Linux). */
export type SessionEnvironment = Readonly<Record<string, string | undefined>>;

/** Reads the host through the given probe (the real one by default) and the given session variables (the
 *  process's own by default) and the given count of CPU threads (the host's own by default, as
 *  `os.availableParallelism()` reports it; a non-finite or negative count reads as 0). Reads only: no process
 *  outlives the probe and nothing is written anywhere. */
export async function probeHost(
  probe: CommandProbe = defaultProbe,
  platform: string = process.platform,
  session: SessionEnvironment = process.env,
  cpuThreads: number = availableParallelism(),
): Promise<HostProbe> {
  const threads = Number.isFinite(cpuThreads) ? Math.max(0, Math.floor(cpuThreads)) : 0;
  const dockerVersion = await probe('docker', ['version', '--format', '{{.Server.Os}}']);
  const dockerClient = await probe('docker', ['version', '--format', '{{.Client.Platform}}']);
  const providerResults = await Promise.all(VM_PROVIDER_COMMANDS.map(([command, args]) => probe(command, args)));
  const isWindows = platform === 'win32';
  const labview = (folder: string): boolean => existsSync(`${folder}\\National Instruments\\LabVIEW 2026\\LabVIEW.exe`);
  return {
    platform,
    containerEngine: dockerVersion !== null,
    dockerDesktop: /Docker Desktop/i.test(dockerClient ?? ''),
    containerOs: dockerVersion === 'windows' ? 'windows' : dockerVersion === 'linux' ? 'linux' : null,
    interactiveSession: isWindows
      ? Boolean(session.SESSIONNAME)
      : Boolean(session.DISPLAY || session.WAYLAND_DISPLAY),
    vmProviders: VM_PROVIDER_COMMANDS.filter((_, index) => providerResults[index] !== null).map(([command]) => command),
    labview64: isWindows && labview('C:\\Program Files'),
    labview32: isWindows && labview('C:\\Program Files (x86)'),
    cpuThreads: threads,
  };
}

function isDockerDesktopOnWindows(probe: HostProbe): boolean {
  return probe.platform === 'win32' && probe.containerEngine && probe.dockerDesktop;
}

/** The container that fills place 1. One case per host state:
 *  - Docker Desktop on a Windows host: the Windows container (Docker Desktop runs it, whatever it runs now);
 *  - any host with an engine that is not Docker Desktop (such an engine on Windows runs Linux containers only):
 *    the Linux container;
 *  - a Windows host with no engine: the Windows container, withheld for want of an engine;
 *  - any other host without an engine: the Linux container, withheld for want of an engine. */
function preferredContainerKind(
  probe: HostProbe,
  windowsHost: boolean,
  dockerDesktopOnWindows: boolean,
): IntegrationEnvironment['kind'] {
  if (dockerDesktopOnWindows) {
    return 'windows-container';
  }
  if (probe.containerEngine) {
    return 'linux-container';
  }
  return windowsHost ? 'windows-container' : 'linux-container';
}

/** The places of the preference order, fixed per environment: a withheld environment leaves its place empty. */
const RANK = { container: 1, host: 2, vm: 3 } as const;

/** One environment of the fixed list, with the facts that decide whether the host unlocks it. */
interface EnvironmentCandidate {
  readonly kind: IntegrationEnvironment['kind'];
  readonly rank: number;
  readonly purpose: string;
  readonly available: boolean;
  readonly reason: string;
  readonly missingCapability: string;
}

/** Derives the plan from the probe. The order follows the operator's approval of 19 December 2026: a
 *  Windows host with Docker Desktop prefers the Windows container, then the host for verification, then a
 *  VM for long-term continuous integration and continuous deployment; an Ubuntu host prefers Docker, then the
 *  host for UI-related actions; an environment the host lacks is withheld with the missing capability.
 *  Every host class yields the same three places (container 1, host 2, VM 3); the class of the host decides
 *  which container fills place 1 and what the host is for, so a rank never depends on a branch taken before it. */
export function planHostIntegration(probe: HostProbe): HostIntegrationPlan {
  const windowsHost = probe.platform === 'win32';
  const linuxHost = probe.platform === 'linux';
  const dockerDesktopOnWindows = isDockerDesktopOnWindows(probe) && probe.containerOs !== null;

  const detected: string[] = [
    `host ${probe.platform}`,
    probe.cpuThreads > 0 ? `cpu threads offered: ${probe.cpuThreads}` : 'cpu threads offered: none (the host exposes no count)',
    probe.containerEngine ? `container engine (${probe.containerOs} containers)` : 'no container engine',
  ];
  if (dockerDesktopOnWindows) {
    detected.push('Docker Desktop (switches between Windows and Linux containers)');
  } else if (windowsHost && probe.containerEngine) {
    detected.push('a container engine other than Docker Desktop');
  }
  if (windowsHost) {
    detected.push(`LabVIEW 2026 ${probe.labview64 ? '64-bit installed' : '64-bit absent'}, ${probe.labview32 ? '32-bit installed' : '32-bit absent'}`);
  }

  const containerKind = preferredContainerKind(probe, windowsHost, dockerDesktopOnWindows);
  const containerReason = !probe.containerEngine
    ? 'no container engine answers'
    : dockerDesktopOnWindows
      ? (probe.containerOs === 'windows'
        ? 'Docker Desktop on a Windows host runs Windows containers'
        : 'Docker Desktop on a Windows host can run Windows containers (it runs Linux containers now; the mode switch is the operator\'s act)')
      : linuxHost
        ? 'an Ubuntu host prefers Docker first'
        : windowsHost
          ? 'the engine of this Windows host runs Linux containers only'
          : 'the engine runs Linux containers';

  const candidates: readonly EnvironmentCandidate[] = [
    {
      kind: containerKind,
      rank: RANK.container,
      purpose: 'integration work',
      available: probe.containerEngine,
      reason: containerReason,
      missingCapability: 'a container engine',
    },
    windowsHost
      ? {
          kind: 'host',
          rank: RANK.host,
          purpose: 'verification',
          available: true,
          reason: dockerDesktopOnWindows
            ? 'the Windows host verifies what the Windows container built'
            : probe.containerEngine
              ? 'the Windows host verifies what the Linux container built'
              : 'no container is unlocked on this host',
          missingCapability: '',
        }
      : linuxHost
        ? {
            kind: 'host',
            rank: RANK.host,
            purpose: 'UI-related actions',
            available: probe.interactiveSession,
            reason: 'an interactive session exists on this host',
            missingCapability: 'an interactive session for UI-related actions',
          }
        : {
            kind: 'host',
            rank: RANK.host,
            purpose: 'verification',
            available: false,
            reason: '',
            missingCapability: 'a Windows or Ubuntu host (the two hosts this plan is written for)',
          },
    {
      kind: 'vm',
      rank: RANK.vm,
      purpose: 'long-term continuous integration and continuous deployment',
      available: probe.vmProviders.length > 0,
      reason: `VM providers found: ${probe.vmProviders.join(', ')}`,
      missingCapability: 'a VM provider (vagrant, VirtualBox or VMware)',
    },
  ];

  const unlocked: IntegrationEnvironment[] = candidates
    .filter((candidate) => candidate.available)
    .map((candidate) => ({ kind: candidate.kind, rank: candidate.rank, purpose: candidate.purpose, reason: candidate.reason }));
  const withheld: WithheldEnvironment[] = candidates
    .filter((candidate) => !candidate.available)
    .map((candidate) => ({ kind: candidate.kind, missingCapability: candidate.missingCapability }));

  return { detected, unlocked, withheld };
}
/** The plan as lines for the output channel or a tool result. */
export function formatHostIntegrationPlan(plan: HostIntegrationPlan): string[] {
  const lines = [`host integration plan — detected: ${plan.detected.join('; ')}`];
  for (const environment of plan.unlocked) {
    lines.push(`  [unlocked ${environment.rank}] ${environment.kind} — ${environment.purpose} (${environment.reason})`);
  }
  for (const withheld of plan.withheld) {
    lines.push(`  [withheld] ${withheld.kind} — missing: ${withheld.missingCapability}`);
  }
  lines.push('  the plan takes no action on the host (no mode switch, no start, no routing)');
  return lines;
}
