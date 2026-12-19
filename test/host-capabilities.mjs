#!/usr/bin/env node
// Maintainer test for the host integration capability plan (LBA-REQ-144): the ordered execution
// environments a host unlocks for integration work, derived from what the host offers. Deterministic and
// host-free: every host is a fixture written here, and `probeHost` runs against a stand-in command probe;
// the real host is read by the extension command and the MCP tool, not here.
// Run after `npm run compile`. Usage: node test/host-capabilities.mjs
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, '..');
const { probeHost, planHostIntegration, formatHostIntegrationPlan } = require(join(root, 'out', 'hostCapabilities.js'));

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
}

const kinds = (plan) => plan.unlocked.map((environment) => `${environment.rank}:${environment.kind}`).join(' ');
const withheldKinds = (plan) => plan.withheld.map((environment) => environment.kind).join(' ');

function host(overrides) {
  return {
    platform: 'win32',
    containerEngine: true,
    dockerDesktop: true,
    containerOs: 'windows',
    interactiveSession: true,
    vmProviders: [],
    labview64: true,
    labview32: false,
    cpuThreads: 16,
    ...overrides,
  };
}

// a. Windows with Docker Desktop and a VM provider: the Windows container first, the host for verification,
//    the VM for long-term CI/CD (the operator's example).
const a = planHostIntegration(host({ vmProviders: ['virtualbox'] }));
assert(kinds(a) === '1:windows-container 2:host 3:vm', `a: unlocked order is ${kinds(a)}`);
assert(a.unlocked[1].purpose === 'verification' && a.unlocked[2].purpose.includes('continuous integration'), 'a: purposes');
assert(a.withheld.length === 0, `a: nothing withheld (${withheldKinds(a)})`);
assert(a.detected.join(' ').includes('Docker Desktop'), 'a: Docker Desktop is named among the detected facts');

// b. The same host without a VM provider: the VM is withheld with the missing capability.
const b = planHostIntegration(host());
assert(kinds(b) === '1:windows-container 2:host' && withheldKinds(b) === 'vm', `b: ${kinds(b)} / withheld ${withheldKinds(b)}`);
assert(b.withheld[0].missingCapability.includes('VM provider'), 'b: the missing capability names a VM provider');

// c. Docker Desktop switched to Linux containers: the Windows container stays first; the switch is the operator's.
const c = planHostIntegration(host({ containerOs: 'linux' }));
assert(kinds(c) === '1:windows-container 2:host', `c: ${kinds(c)}`);
assert(c.unlocked[0].reason.includes("operator's act"), 'c: the reason names the mode switch as the operator\'s act');

// d. A Windows host with an engine that runs Linux containers only: the Linux container first.
const d = planHostIntegration(host({ dockerDesktop: false, containerOs: 'linux' }));
assert(kinds(d) === '1:linux-container 2:host' && d.unlocked[0].kind === 'linux-container', `d: ${kinds(d)}`);

// e. An Ubuntu host with Docker and an interactive session: Docker first, the host for UI-related actions.
const e = planHostIntegration(host({ platform: 'linux', dockerDesktop: false, labview64: false }));
assert(kinds(e) === '1:linux-container 2:host' && e.unlocked[1].purpose === 'UI-related actions', `e: ${kinds(e)}`);

// f. The same Ubuntu host without a session: the host is withheld for UI-related actions.
const f = planHostIntegration(host({ platform: 'linux', dockerDesktop: false, labview64: false, interactiveSession: false }));
assert(kinds(f) === '1:linux-container' && withheldKinds(f) === 'host vm', `f: ${kinds(f)} / withheld ${withheldKinds(f)}`);
assert(f.unlocked.every((environment) => environment.rank !== 2), 'f: the withheld host leaves place 2 empty');

// g. No container engine on a Windows host: the container is withheld and its place stays empty; the host
//    verifies at its own place (2): a rank never depends on what was withheld before it.
const g = planHostIntegration(host({ containerEngine: false, dockerDesktop: false, containerOs: null }));
assert(kinds(g) === '2:host' && withheldKinds(g) === 'windows-container vm', `g: ${kinds(g)} / withheld ${withheldKinds(g)}`);
assert(g.unlocked.every((environment) => environment.rank !== 1), 'g: the withheld container leaves place 1 empty');


// h. probeHost against a stand-in probe: the facts come from the commands it answers and from the session
//    variables it is given (with and without a session); nothing else is read or written.
const answers = new Map([
  ['docker version --format {{.Server.Os}}', 'linux'],
  ['docker version --format {{.Client.Platform}}', 'Docker Desktop 4.3'],
  ['vagrant --version', 'Vagrant 2.4'],
]);
const fakeProbe = async (command, args) => answers.get(`${command} ${args.join(' ')}`) ?? null;
// The session variables are passed as objects written here: process.env is neither read nor changed by the test.
const probed = await probeHost(fakeProbe, 'win32', { SESSIONNAME: 'Console' });
assert(probed.containerEngine && probed.dockerDesktop && probed.containerOs === 'linux', 'h: the docker facts');
assert(probed.vmProviders.join() === 'vagrant' && probed.interactiveSession === true, 'h: providers and session');
assert((await probeHost(fakeProbe, 'win32', {})).interactiveSession === false, 'h: no SESSIONNAME on Windows is no session');
assert((await probeHost(fakeProbe, 'win32', { SESSIONNAME: '' })).interactiveSession === false, 'h: an empty SESSIONNAME is no session');
assert((await probeHost(fakeProbe, 'linux', {})).interactiveSession === false, 'h: no DISPLAY on Linux is no session');
assert((await probeHost(fakeProbe, 'linux', { WAYLAND_DISPLAY: 'wayland-0' })).interactiveSession === true, 'h: WAYLAND_DISPLAY on Linux is a session');
assert((await probeHost(fakeProbe, 'linux', { DISPLAY: ':0' })).interactiveSession === true, 'h: DISPLAY on Linux is a session');
assert(kinds(planHostIntegration(probed)) === '1:windows-container 2:host 3:vm', 'h: the plan of the probed host');

// i. The lines of the plan name the order, the withheld environments and the rule that nothing is acted on.
const lines = formatHostIntegrationPlan(b);
assert(lines[0].startsWith('host integration plan — detected: host win32'), 'i: the first line names the detected facts');
assert(lines.some((line) => line.includes('[unlocked 1] windows-container — integration work')), 'i: an unlocked line');
assert(lines.some((line) => line.includes('[withheld] vm — missing:')), 'i: a withheld line');
assert(lines.at(-1).includes('takes no action on the host'), 'i: the last line states the rule');

// j. The count of CPU threads the host offers is a detected fact of the plan (the operator's instruction of
//    19 December 2026, CPU threads to appear on DIAdem): named when the host offers a count, named as absent
//    when it offers none; probeHost reports the count it is given, whole and not below zero.
const j = planHostIntegration(host());
assert(j.detected.includes('cpu threads offered: 16'), `j: the detected facts name the count (${j.detected.join('; ')})`);
assert(formatHostIntegrationPlan(j)[0].includes('cpu threads offered: 16'), 'j: the first line of the plan carries the count');
assert(planHostIntegration(host({ cpuThreads: 0 })).detected.includes('cpu threads offered: none (the host exposes no count)'), 'j: a host without a count');
assert((await probeHost(fakeProbe, 'win32', {}, 8)).cpuThreads === 8, 'j: probeHost reports the count it is given');
assert((await probeHost(fakeProbe, 'linux', {}, 0)).cpuThreads === 0, 'j: a count of 0 stays 0');
assert((await probeHost(fakeProbe, 'linux', {}, 2.9)).cpuThreads === 2, 'j: a fractional count is floored');
assert((await probeHost(fakeProbe, 'linux', {}, Number.NaN)).cpuThreads === 0, 'j: a count that is not a number reads as 0');
assert((await probeHost(fakeProbe, 'linux', {}, -4)).cpuThreads === 0, 'j: a negative count reads as 0');

console.log('host capabilities: PASS (a to j)');
