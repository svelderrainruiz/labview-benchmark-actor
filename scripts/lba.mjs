#!/usr/bin/env node
// lba — agent-facing governance + verification helper for labview-benchmark-actor.
//
// ============================================================================================
//  THIS TOOL IS DESIGNED TO BE ITERATIVELY REFINED.
//  Every agent that works in this repo should LEAVE THIS TOOL BETTER THAN THEY FOUND IT:
//  add a subcommand, add a governance surface, or tighten a check — then BUMP `ITERATION`.
//  The next agent expects the same. The `agent-tooling-selftest` gate keeps it working across
//  refinements, so extend freely and let the gate catch regressions.
// ============================================================================================
//
// WHY: the repetitive, error-prone parts of landing a change here are (1) the regen+verify pipeline
// (generate the derived views, then run correspondences + the full gate suite) and (2) confirming a new
// requirement is wired into EVERY governance surface. This tool collapses both into one command each.
//
// HOW TO EXTEND (extension points — keep everything dependency-free):
//   • Add a subcommand:        add an entry to COMMANDS. Each is { desc, run(args) }.
//   • Add a pipeline step:     add an entry to PIPELINE ([label, scriptRelPath]).
//   • Add a governance surface: add an entry to GOVERNANCE_SURFACES ({ label, file, has(id, text) }).
//                               `govern-check` and `selftest` pick it up automatically.
//   • Tighten the selftest:    add a case to SELFTEST.
//
// SUBCOMMANDS:
//   verify                       regen the derived views, then run correspondences + the full gate suite
//   regen                        (re)write the generated views only (traceability, test report, scorecard)
//   govern-check <LBA-REQ-NNN>   report which governance surfaces already contain a requirement id
//   next-ids                     print the next free requirement id and ADR id
//   init                         plan (or --run) the one-command First Win golden-VM onboarding (LBA-REQ-033)
//   mesh-run                     agent-drive one mesh run: ingest a live dispatch + returned receipts, then cross-plane corroborate + compare
//   release-preflight <X.Y.Z>    release doctor: node major + version + CHANGELOG + the publish agreement gates
//   release <X.Y.Z>             resumable status driver: per-phase completion + the exact next actionable step (#409)
//   release <X.Y.Z> --dry-run    print the full governed-release phase plan (ordering + deps + the 2 signings) + preflight
//   release-verify-published <X.Y.Z>  confirm the VS Code Marketplace listing shows the version live after publish (#412)
//   release-cut-github <X.Y.Z> --run <id>  verify the publish-workflow run artifact + cut the immutable ext-v* release (#412)
//   signing-status               discover + report an enrolled visual or quorum key + where each sign-off runs
//   capture-preflight            report native LabVIEW launch-capture readiness + selected Linux display mode
//   actor-service-check          run the signed protocol + persistent service + lbabus daemon selftests
//   actor-n3-decide              reduce signed actor responses to a fail-closed N>=3 consume decision
//   provision-linux-actor       install one persistent autonomous actor through verified SSH access
//   provision-windows-actor     install one native PowerShell 5 actor from an elevated Windows guest console
//   selftest                     self-check this tool (run by the `agent-tooling-selftest` gate)

import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { capacityWeightedPartition } from '../experiments/parallel/parallelWorkload.mjs';
import { describeFlow, analyzeFlow } from '../experiments/first-win/firstWinOnboarding.mjs';
import { ingestRun, readReturned } from '../experiments/mesh-fulfillment/meshIngest.mjs';
import { corroborateRun } from '../experiments/mesh-fulfillment/meshCorroborate.mjs';
import { assembleLiveN2 } from '../experiments/mesh-fulfillment/driveLiveN2.mjs';
import { stagedOk } from '../reviewer-workstation/release-with-review-drive.mjs';
import { buildReleaseStage } from '../reviewer-workstation/record-release-stage.mjs';
import { enrolledReviewerPublicKeys } from '../experiments/handoff-beacon/reviewerVerdict.mjs';
import { validateLbabusProvisioningPin } from './verify-ubuntu-golden-box.mjs';
import { reviewedVsixSha256 } from './verify-published-vsix.mjs';
import { canonicalRepo, ghApiArgs, ghRepoArgs } from './canonical-repo.mjs';
import { decideAutonomousN3 } from '../experiments/mesh-fulfillment/autonomousN3Controller.mjs';

export const ITERATION = 37; // bump when you refine this tool (see the banner above)

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '..');
const read = (rel) => (existsSync(join(repoRoot, rel)) ? readFileSync(join(repoRoot, rel), 'utf8') : null);

// ---- the land-a-PR pipeline (the exact sequence agents run before committing) -------------------
export const PIPELINE = [
  ['regen traceability matrix', 'experiments/reqs-coverage/generate-traceability.mjs'],
  ['regen test & assurance report', 'experiments/reqs-coverage/generate-test-report.mjs'],
  ['regen benchmark grid', 'experiments/benchmark-grid/generate-benchmark-grid.mjs'],
  ['regen benchmark observatory', 'experiments/benchmark-observatory/generate-benchmark-observatory.mjs'],
  ['regen compliance scorecard', 'experiments/compliance/verify-compliance-posture.mjs'],
  ['verify correspondences', 'experiments/reqs-coverage/verify-correspondences.mjs'],
  ['verify local gates', 'experiments/verify-local-gates.mjs'],
];

export const AUTONOMOUS_ACTOR_SELFTESTS = [
  'experiments/mesh-fulfillment/autonomousActorProtocol.selftest.mjs',
  'experiments/mesh-fulfillment/autonomousActorService.selftest.mjs',
  'experiments/mesh-fulfillment/autonomousActorDaemon.selftest.mjs',
  'experiments/mesh-fulfillment/autonomousActorPowerShell.selftest.mjs',
  'experiments/mesh-fulfillment/autonomousN3Controller.selftest.mjs',
];

// ---- the governance surfaces a Proven requirement must appear in ---------------------------------
// Each `has(id, text)` answers: does this surface already wire in requirement `id`?
export const GOVERNANCE_SURFACES = [
  { label: 'SRS register row', file: 'docs/requirements/srs.md', has: (id, t) => new RegExp(`^\\| ${id} \\|.*shall`, 'm').test(t) },
  { label: 'SRS requirement section', file: 'docs/requirements/srs.md', has: (id, t) => t.includes(`### ${id}:`) },
  { label: 'SRS traceability row', file: 'docs/requirements/srs.md', has: (id, t) => new RegExp(`^\\| ${id} \\|[^\\n]*\\| T-\\d+ \\|`, 'm').test(t) },
  { label: 'RTM row', file: 'docs/requirements/rtm.csv', has: (id, t) => new RegExp(`^${id},`, 'm').test(t) },
  { label: 'test plan item', file: 'docs/testing/test-plan.md', has: (id, t) => t.includes(`| ${id} |`) },
  { label: 'architecture view (overview.md)', file: 'docs/architecture/overview.md', has: (id, t) => t.includes(id) },
  { label: 'traceability matrix', file: 'docs/requirements/traceability-matrix.md', has: (id, t) => new RegExp(`^\\| ${id} \\|`, 'm').test(t) },
];

// ---- id helpers ---------------------------------------------------------------------------------
function maxNum(text, re) {
  let max = 0;
  for (const m of (text || '').matchAll(re)) max = Math.max(max, Number(m[1]));
  return max;
}
export function nextRequirementId() {
  const n = maxNum(read('docs/requirements/rtm.csv'), /^LBA-REQ-(\d+),/gm);
  return `LBA-REQ-${String(n + 1).padStart(3, '0')}`;
}
export function nextAdrId() {
  let max = 0;
  for (const f of readdirSync(join(repoRoot, 'docs/architecture/adr'))) {
    const m = f.match(/^ADR-(\d{4}).*\.md$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `ADR-${String(max + 1).padStart(4, '0')}`;
}

// This host's execution capabilities (for capability-aware distributed routing, ADR-0029): `node` always,
// `labview` iff LabVIEWCLI is installed. rg-free so it is safe in the gated selftest.
export function hostCapabilities() {
  const caps = ['node'];
  if (existsSync('/usr/local/bin/LabVIEWCLI')) caps.push('labview');
  return caps.sort();
}

export function capturePreflight({ platform, sessionType, display, binaries = {}, labviewPresent = false } = {}) {
  const linux = platform === 'linux';
  const xorg = linux && String(sessionType).toLowerCase() === 'x11';
  const mode = !linux ? 'windows-gdigrab' : xorg ? 'xorg-active-display' : 'wayland-visible-gnome';
  const checks = [
    { label: 'ffmpeg', ok: binaries.ffmpeg === true },
    { label: 'LabVIEW 2026', ok: labviewPresent === true },
  ];
  if (linux) {
    if (xorg) {
      checks.push({ label: 'xdpyinfo (x11-utils)', ok: binaries.xdpyinfo === true });
      checks.push({ label: 'active DISPLAY', ok: Boolean(String(display || '').trim()) });
    }
    else checks.push({ label: 'gjs (GNOME visible recorder)', ok: binaries.gjs === true });
  }
  return { ok: checks.every((check) => check.ok), mode, checks };
}

export function goldenActivationHandoffCommands({ vm = 'actor1', hostname = vm, ip = '192.168.56.11' } = {}) {
  const cycle = 'cleanroom/ubuntu-labview/golden-activation-cycle.ps1';
  const identity = `-ActorId golden -ActorHostname ${hostname} -ActorIp ${ip}`;
  return [
    `pwsh -File ${cycle} -Vm ${vm} -Mode Provision`,
    `pwsh -File ${cycle} -Vm ${vm} -Mode ConsoleReady -OperatorDesktopConfirmed ${identity}`,
    `pwsh -File ${cycle} -Vm ${vm} -Mode Handoff ${identity}`,
    `pwsh -File ${cycle} -Vm ${vm} -Mode Confirm ${identity}`,
    `pwsh -File ${cycle} -Vm ${vm} -Mode Package ${identity}`,
    `node experiments/activation/registerMeshActor.mjs --receipt cleanroom/ubuntu-labview/mesh/.vagrant/golden-${vm}-activation-receipt.json --registry cleanroom/ubuntu-labview/mesh-actors.csv --vm ${vm} --vagrant-root cleanroom/ubuntu-labview/mesh`,
  ];
}

export function sourceGoldenCompletionCommands({ vm = process.env.VM_NAME || 'lba-ubuntu2404-labview2026-scratch' } = {}) {
  return [
    `VBoxManage startvm ${vm} --type gui`,
    `# In ${vm}'s console, run provision-guest.sh and provision-lbabus-fromsource.sh before activation.`,
    '# The operator activates LabVIEW and VIPM only in that VM console, then snapshots the activated state.',
    `VBoxManage snapshot ${vm} take labview2026-activated-ready`,
    `vagrant package --base ${vm} --output labview-ubuntu2404-production.box`,
    'vagrant box add actor/ubuntu2404-labview labview-ubuntu2404-production.box --force',
  ];
}

// ---- governance completeness for one requirement id ----------------------------------------------
export function governCheck(id) {
  const results = GOVERNANCE_SURFACES.map((s) => ({ label: s.label, file: s.file, present: !!s.has(id, read(s.file) || '') }));
  const missing = results.filter((r) => !r.present);
  return { id, results, ok: missing.length === 0, missing };
}

// ---- release preflight (release doctor) ---------------------------------------------------------
// The extension publish plane is node 24 (extension-release.yml `setup-node '24'`). LESSON FROM 1.1.0: the
// .vsix is byte-reproducible ONLY WITHIN a node major -- a node-22 build has a different sha256 than a node-24
// build, so a review/candidate captured on node 22 fails the reviewed==shipped gate (verify-published-vsix).
// These pure, deterministic checks catch that (+ version/CHANGELOG drift) BEFORE a publish; the `release-preflight`
// command layers the live publish agreement gates on top.
function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function releasePreflightStatic({ version, nodeVersion, pkgVersion, changelog, nvmrc, compositeVersion }) {
  const major = Number(String(nodeVersion).replace(/^v/, '').split('.')[0]);
  const escaped = escapeRegExp(version);
  const localNode = String(nodeVersion).replace(/^v/, '');
  const pinned = (nvmrc == null || String(nvmrc).trim() === '') ? null : String(nvmrc).trim().replace(/^v/, '');
  const checks = [];
  // node identity (#408): when a repo-root .nvmrc pins an EXACT release node version, assert the local node
  // EQUALS it (the .vsix is byte-reproducible only within a node version); otherwise fall back to major==24.
  if (pinned) {
    checks.push({ label: `node version == .nvmrc (${pinned}); .vsix repro is node-version-bound`, ok: localNode === pinned, note: `node ${nodeVersion}` });
  } else {
    checks.push({ label: 'node major is 24 (the CI publish plane; .vsix repro is node-major-bound)', ok: major === 24, note: `node ${nodeVersion}` });
  }
  checks.push({ label: `package.json version == ${version}`, ok: pkgVersion === version, note: `package.json ${pkgVersion}` });
  checks.push({ label: `CHANGELOG has a [${version}] section`, ok: new RegExp(`^## \\[${escaped}\\]`, 'm').test(changelog || ''), note: '' });
  // composite receipt is the single source of truth for the enforced version (#416): the committed receipt's
  // candidate.version must equal the release version, else the publish gates enforce a stale/mismatched version.
  if (compositeVersion !== undefined) {
    checks.push({ label: `composite receipt candidate.version == ${version}`, ok: compositeVersion === version, note: `receipt ${compositeVersion}` });
  }
  return checks;
}

// ---- release plan (#409): the full governed-release phase plan (ordering + dependencies + the 2 signings) ------
// A governed extension release is ~13 phases with an easy-to-miss ordering; missing/mis-ordering any one fails a
// downstream gate (often only at publish). `releasePlan` is the PURE, deterministic phase graph: each phase names
// its kind (auto = agent-runnable deterministically; operator = needs the enrolled reviewer / WIN station / the
// operator's standing at an irreversible step. The approval of every deployment is a local model's, as
// docs/release/release-runbook.md states; no plan kind changes for it, and this driver does not read that approval)
// and the earlier phases it dependsOn. The composite-assembly phase (#410) depends on ALL FIVE of
// its bound inputs (candidate build, machine attestation, quorum sign-off, WIN stage, visual verdict) -- encoding
// the cross-gate binding the composite receipt enforces. `--dry-run` renders this plan + the current static
// preflight so the operator sees the whole sequence and the two irreducible Ed25519 signings up front.
export function releasePlan(version) {
  const v = String(version);
  const repo = (() => { try { return canonicalRepo(); } catch { return '<owner/repo>'; } })();
  const phases = [
    { id: 1, key: 'cut-branch', kind: 'auto', exec: 'auto', dependsOn: [], title: `cut release/${v} from develop`, command: `git checkout -b release/${v} develop` },
    { id: 2, key: 'bump', kind: 'auto', exec: 'auto', dependsOn: [1], title: 'bump package.json + stamp CHANGELOG', command: `npm version ${v} --no-git-tag-version  +  stamp CHANGELOG.md [${v}]` },
    { id: 3, key: 'build-vsix', kind: 'auto', exec: 'auto', dependsOn: [2], title: 'build the node-24 candidate .vsix + capture its sha256', command: 'npm run package  +  sha256sum labview-benchmark-actor.vsix' },
    { id: 4, key: 'dispatch-corroboration', kind: 'auto', exec: 'ci', dependsOn: [3], title: 'dispatch acg-cross-plane-corroboration.yml at the candidate commit', command: `gh workflow run acg-cross-plane-corroboration.yml --repo ${repo} --ref <candidate-commit>` },
    { id: 5, key: 'build-attestation', kind: 'auto', exec: 'auto', dependsOn: [4], title: 'build the machine attestation from the run witnesses', command: 'node experiments/acg-quorum/cross-plane-attestation.mjs  (from the corroboration run artifacts)' },
    { id: 6, key: 'quorum-signoff', kind: 'operator', exec: 'operator', signing: true, dependsOn: [5], title: 'Ed25519 quorum sign-off over the attestation (enrolled key)', command: 'lba signing-status  ->  reviewer-workstation/render-quorum.sh all --version ' + v + ' (#415)' },
    { id: 7, key: 'stage-benchmark', kind: 'operator', exec: 'operator', dependsOn: [3], title: 'stage the candidate on the WIN VM (net DONE frame) and set the evidence-bound review target', command: 'lba release-stage-win ' + v + ' --vm <reviewer-vm> --commit <candidate> --vsix <candidate.vsix> --attestation ~/lba-vm-share/attestation-' + v + '.json (#73)  ->  ~/lba-vm-share/staged-frame-WIN-' + v + '.json' },
    { id: 8, key: 'visual-verdict', kind: 'operator', exec: 'operator', signing: true, dependsOn: [7], title: 'signed reviewer visual verdict of the built candidate (Ed25519)', command: 'run "Render Reviewer Verdict" in the VM  ->  render-verdict.sh collect' },
    { id: 9, key: 'assemble-composite', kind: 'auto', exec: 'auto', dependsOn: [3, 5, 6, 7, 8], title: 'assemble the composite-release-decision receipt (binds all pieces to one candidate)', command: 'node reviewer-workstation/assemble-composite.mjs --component extension --version ' + v + ' … --out reviewer-workstation/composite-release-decision-receipt.json (#410)' },
    { id: 10, key: 'record-agreement', kind: 'auto', exec: 'auto', dependsOn: [9], title: 'record WIN+LINUX agreed + visualReview in release-agreement.json', command: 'node tools/release-governance/record-release-agreement.mjs … (#419)' },
    { id: 11, key: 'merge-main', kind: 'auto', exec: 'irreversible', dependsOn: [10], title: `merge release/${v} -> main (--no-ff)`, command: `gh pr merge <n> --repo ${repo} --merge  (release/${v} -> main, --no-ff)` },
    { id: 12, key: 'cut-gh-release', kind: 'operator', exec: 'irreversible', dependsOn: [11], title: 'tag + workflow_dispatch extension-release.yml + cut the immutable GitHub Release', command: `gh workflow run extension-release.yml --repo ${repo}  ->  lba release-cut-github ${v} --run <id> --create (#412)` },
    { id: 13, key: 'publish-backmerge', kind: 'operator', exec: 'irreversible', dependsOn: [12], title: 'publish to the stable Marketplace channel + back-merge to develop (--no-ff), then confirm the Marketplace', command: `vsce publish --packagePath <canonical-release.vsix>  ->  git merge --no-ff release/${v} into develop (#417)  ->  lba release-verify-published ${v} (#412)` },
  ];
  return { version: v, phases };
}

// Fail-closed structural check over a release plan: unique ids, every dependency references an EARLIER phase (so
// the array is a valid topological order), and exactly the two Ed25519 signings (quorum + visual) are present.
// Returns an array of problems -- empty iff the plan is well-formed.
export function releasePlanIssues(plan) {
  const problems = [];
  const phases = plan?.phases ?? [];
  const ids = new Set();
  for (const p of phases) {
    if (ids.has(p.id)) problems.push(`duplicate phase id ${p.id}`);
    ids.add(p.id);
  }
  for (const p of phases) {
    for (const d of p.dependsOn ?? []) {
      if (!ids.has(d)) problems.push(`phase ${p.id} (${p.key}) names an unknown dependency ${d}`);
      else if (d >= p.id) problems.push(`phase ${p.id} (${p.key}) has a forward dependency ${d} (a dependency must precede its dependent)`);
    }
  }
  const signings = phases.filter((p) => p.signing);
  if (signings.length !== 2) problems.push(`expected exactly 2 Ed25519 signings (quorum + visual), found ${signings.length}`);
  return problems;
}

// Pure renderer: the phase plan as a readable, numbered checklist with a kind legend + a per-phase command. No I/O.
export function renderReleasePlan(plan) {
  const badge = { auto: 'auto    ', operator: 'OPERATOR' };
  const lines = [];
  lines.push(`governed release plan for ${plan.version}  (${plan.phases.length} phases; the 2 Ed25519 signings are the irreducible human gates)`);
  lines.push('  legend: [auto] agent-runnable deterministically   [OPERATOR] needs the enrolled reviewer / WIN station / release token   (*) Ed25519 signing');
  for (const p of plan.phases) {
    const deps = (p.dependsOn ?? []).length ? ` (after ${p.dependsOn.join(', ')})` : '';
    lines.push(`  ${String(p.id).padStart(2)}. [${badge[p.kind] ?? p.kind}]${p.signing ? ' *' : '  '} ${p.title}${deps}`);
    lines.push(`        ${p.command}`);
  }
  return lines.join('\n');
}

// ---- release orchestrator status (#409): resumable per-phase completion + the exact next actionable step --------
// `lba release X.Y.Z` (no --dry-run) is the RESUMABLE driver: it probes which phases are already complete (from the
// committed receipts / git / the ~/lba-vm-share) and renders the annotated plan + the NEXT command. Idempotent --
// re-run to refresh. It deliberately does NOT auto-run the IRREVERSIBLE shared actions (merge to main, cut the
// immutable release, publish) or the operator signings; those are surfaced as hand-offs. The safe deterministic
// phases reuse the landed helpers (#410 assemble-composite, #419 record-agreement, ...).
const PHASE_PROBE = {
  'cut-branch': 'branchExists', bump: 'versionBumped', 'build-vsix': 'vsixBuilt',
  'dispatch-corroboration': 'attestationReady', 'build-attestation': 'attestationReady',
  'quorum-signoff': 'quorumSigned', 'stage-benchmark': 'staged', 'visual-verdict': 'visualSigned',
  'assemble-composite': 'compositeSealed', 'record-agreement': 'agreementRecorded',
  'merge-main': 'mergedToMain', 'cut-gh-release': 'ghReleaseCut', 'publish-backmerge': 'publishedAndBackMerged',
};

// Pure: annotate each phase with done/next/pending from the probe facts; the FIRST not-done phase is `next`.
export function releaseStatus({ version, probes = {} } = {}) {
  const plan = releasePlan(version);
  let nextTaken = false;
  const phases = plan.phases.map((p) => {
    const done = probes[PHASE_PROBE[p.key]] === true;
    let status = 'pending';
    if (done) status = 'done';
    else if (!nextTaken) { status = 'next'; nextTaken = true; }
    return { ...p, done, status };
  });
  const next = phases.find((p) => p.status === 'next') ?? null;
  return { version: plan.version, phases, next, complete: !next, doneCount: phases.filter((p) => p.done).length };
}

// Pure renderer: the plan annotated with completion + the next actionable step (classified auto / ci / operator / confirm).
export function renderReleaseStatus(status) {
  const mark = { done: '\u2713', next: '\u25b6', pending: '\u25cb' };
  const badge = { auto: 'auto    ', ci: 'ci      ', operator: 'OPERATOR', irreversible: 'CONFIRM ' };
  const lines = [`release ${status.version} \u2014 status (${status.doneCount}/${status.phases.length} phases done; resumable, re-run to refresh):`];
  for (const p of status.phases) {
    lines.push(`  ${mark[p.status]} ${String(p.id).padStart(2)}. [${badge[p.exec] ?? p.kind}]${p.signing ? ' *' : '  '} ${p.title}`);
  }
  if (status.complete) { lines.push('\n\u2713 all phases complete \u2014 release published.'); return lines.join('\n'); }
  const n = status.next;
  const how = n.exec === 'operator' ? 'OPERATOR hand-off (enrolled key / WIN station)'
    : n.exec === 'irreversible' ? 'IRREVERSIBLE / shared \u2014 confirm before running'
    : n.exec === 'ci' ? 'dispatches CI' : 'safe to run';
  lines.push(`\n\u25b6 NEXT \u2014 phase ${n.id} (${how}):\n    ${n.command}`);
  return lines.join('\n');
}

export function isStagedReleaseFrame(staged, version) {
  const candidate = staged?.candidate;
  return candidate?.component === 'extension'
    && candidate?.version === String(version)
    && stagedOk(staged, candidate);
}

export function isReleaseMergedTo(version, targetRef, isAncestor) {
  const v = String(version);
  return [`ext-v${v}`, `origin/release/${v}`, `release/${v}`].some((ref) => isAncestor(ref, targetRef));
}

export function isReleaseMergedToMain(version, isAncestor) {
  return isReleaseMergedTo(version, 'origin/main', isAncestor);
}

export function isReleaseBackMergedToDevelop(version, isAncestor) {
  return isReleaseMergedTo(version, 'origin/develop', isAncestor);
}

export const MARKETPLACE_VERIFICATION_SCHEMA = 'labview-benchmark-actor/marketplace-verification@1';

export function marketplaceVerificationPath(share, version) {
  return join(share, `marketplace-verification-${String(version)}.json`);
}

export function buildMarketplaceVerificationReceipt({ extension, version, result, artifact, verifiedAt = new Date().toISOString() } = {}) {
  return {
    schema: MARKETPLACE_VERIFICATION_SCHEMA,
    extension: String(extension),
    version: String(version),
    verifiedAt,
    observed: { latest: result?.latest ?? null, versions: Array.isArray(result?.versions) ? result.versions.map(String) : [] },
    artifact: {
      reviewedSha256: artifact?.reviewedSha256 ?? null,
      marketplaceSha256: artifact?.marketplaceSha256 ?? null,
      githubReleaseSha256: artifact?.githubReleaseSha256 ?? null,
    },
    verdict: {
      published: result?.ok === true && result?.live === true,
      reviewedMatchesShipped: artifact?.ok === true,
    },
  };
}

// A version counts as published only when the listing showed it live AND the VSIX the Marketplace serves is the
// reviewed artifact (#71); a receipt without that identity proof does not count.
export function isMarketplaceVerificationReceipt(receipt, { extension, version } = {}) {
  const sha = (value) => /^[0-9a-f]{64}$/.test(String(value ?? ''));
  return receipt?.schema === MARKETPLACE_VERIFICATION_SCHEMA
    && receipt.extension === String(extension)
    && receipt.version === String(version)
    && receipt.verdict?.published === true
    && receipt.verdict?.reviewedMatchesShipped === true
    && sha(receipt.artifact?.reviewedSha256)
    && receipt.artifact.marketplaceSha256 === receipt.artifact.reviewedSha256
    && receipt.artifact.githubReleaseSha256 === receipt.artifact.reviewedSha256
    && Array.isArray(receipt.observed?.versions)
    && receipt.observed.versions.map(String).includes(String(version));
}

// Impure live probes: best-effort, never throws. Reads git / package.json / CHANGELOG / the ~/lba-vm-share receipts /
// the committed composite receipt + agreement / gh -- to detect which phases are already complete for `version`.
export function liveReleaseProbes(version, { env = process.env } = {}) {
  const v = String(version);
  const share = env.LBA_VM_SHARE || (env.HOME ? join(env.HOME, 'lba-vm-share') : '');
  const tryGit = (args) => { try { execFileSync('git', args, { stdio: 'pipe' }); return true; } catch { return false; } };
  const pkg = (() => { try { return JSON.parse(read('package.json')); } catch { return {}; } })();
  const composite = (() => { try { return JSON.parse(read('reviewer-workstation/composite-release-decision-receipt.json')); } catch { return null; } })();
  const agreement = (() => { try { return read('tools/release-governance/release-agreement.json'); } catch { return null; } })();
  const shareHas = (name) => !!share && existsSync(join(share, name));
  const compositeSealed = !!composite && composite.candidate?.version === v && composite.verdict?.compositeReleaseProven === true;
  const stagedFrame = (() => { if (!share) return null; try { return JSON.parse(readFileSync(join(share, `staged-frame-WIN-${v}.json`), 'utf8')); } catch { return null; } })();
  const extensionId = pkg.publisher && pkg.name ? `${pkg.publisher}.${pkg.name}` : '';
  const marketplaceReceipt = (() => {
    if (!share || !extensionId) return null;
    try { return JSON.parse(readFileSync(marketplaceVerificationPath(share, v), 'utf8')); } catch { return null; }
  })();
  const mergedToMain = isReleaseMergedToMain(v, (ref, main) => tryGit(['merge-base', '--is-ancestor', ref, main]));
  const backMergedToDevelop = isReleaseBackMergedToDevelop(v, (ref, develop) => tryGit(['merge-base', '--is-ancestor', ref, develop]));
  // Once a release has a sealed composite or is merged to main, it got PAST the early scaffolding (branch cut,
  // version bumped, vsix built, attestation ready) even if the release branch was later deleted -- so those
  // transient probes read done. A sealed composite also implies the quorum + visual + staging were completed.
  const progressed = compositeSealed || mergedToMain;
  return {
    branchExists: progressed || tryGit(['rev-parse', '--verify', '--quiet', `release/${v}`]),
    versionBumped: progressed || (pkg.version === v && new RegExp(`^## \\[${escapeRegExp(v)}\\]`, 'm').test(read('CHANGELOG.md') || '')),
    vsixBuilt: progressed || (existsSync(join(repoRoot, 'labview-benchmark-actor.vsix')) && pkg.version === v),
    attestationReady: progressed || shareHas(`attestation-${v}.json`),
    quorumSigned: compositeSealed || shareHas(`quorum-signoff-${v}.json`),
    staged: compositeSealed || isStagedReleaseFrame(stagedFrame, v),
    visualSigned: compositeSealed || shareHas(`visual-verdict-${v}.json`),
    compositeSealed,
    agreementRecorded: !!agreement && agreement.includes(v),
    mergedToMain,
    ghReleaseCut: (() => { try { execFileSync('gh', ghRepoArgs(['release', 'view', `ext-v${v}`], canonicalRepo(pkg)), { stdio: 'pipe' }); return true; } catch { return false; } })(),
    published: isMarketplaceVerificationReceipt(marketplaceReceipt, { extension: extensionId, version: v }),
    backMergedToDevelop,
    publishedAndBackMerged: isMarketplaceVerificationReceipt(marketplaceReceipt, { extension: extensionId, version: v }) && backMergedToDevelop,
  };
}

// ---- release-verify-published (#412): confirm the Marketplace listing shows the released version live ----------
// The last mile of a release is off-CI + easy to get subtly wrong; after `vsce publish` nothing confirmed the
// PUBLIC Marketplace listing actually shows the new version. `assertPublished` is a PURE check over a gallery
// extensionquery result; the fetch is the command's live leg. Fails closed unless the queried extension matches the
// expected publisher+name AND lists the target version.
export function assertPublished(queryResult, { publisher, name, version } = {}) {
  const ext = queryResult?.results?.[0]?.extensions?.[0] ?? null;
  if (!ext) return { ok: false, live: false, versions: [], latest: null, reason: 'no extension in the Marketplace query result' };
  const reasons = [];
  const pub = ext.publisher?.publisherName ?? ext.publisher?.publisherId ?? '';
  const nm = ext.extensionName ?? '';
  if (publisher && String(pub).toLowerCase() !== String(publisher).toLowerCase()) reasons.push(`publisher "${pub}" != "${publisher}"`);
  if (name && String(nm).toLowerCase() !== String(name).toLowerCase()) reasons.push(`extension "${nm}" != "${name}"`);
  const versions = Array.isArray(ext.versions) ? ext.versions.map((v) => String(v.version)) : [];
  const live = versions.includes(String(version));
  if (!live) reasons.push(`version ${version} is not live on the Marketplace (latest: ${versions[0] ?? 'none'})`);
  return { ok: reasons.length === 0, live, versions, latest: versions[0] ?? null, reason: reasons.join('; ') };
}

// The live listing's links come from the published manifest, and VS Code's extension page shows them (Issues is
// Links.Support), so a published version must advertise the canonical repository (#56). Pure check over the same
// extensionquery result; fails closed on a missing version, a missing link, or a link to any other repository.
export function assertListingLinks(queryResult, { version, repositoryUrl, bugsUrl } = {}) {
  const key = (url) => String(url ?? '').trim().replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
  const repo = key(repositoryUrl);
  const issues = key(bugsUrl);
  const ext = queryResult?.results?.[0]?.extensions?.[0] ?? null;
  const entry = (Array.isArray(ext?.versions) ? ext.versions : []).find((v) => String(v.version) === String(version));
  if (!entry) return { ok: false, links: {}, reason: `version ${version} has no listing entry to check` };
  const links = {};
  for (const prop of Array.isArray(entry.properties) ? entry.properties : []) {
    const match = /^Microsoft\.VisualStudio\.Services\.Links\.(.+)$/.exec(String(prop.key ?? ''));
    if (match) links[match[1]] = String(prop.value ?? '');
  }
  const reasons = [];
  if (!repo || issues !== `${repo}/issues`) reasons.push(`the expected issues URL ${bugsUrl} is not ${repositoryUrl}/issues`);
  for (const name of ['Support', 'Source', 'GitHub', 'Learn', 'Getstarted']) {
    if (!links[name]) reasons.push(`listing has no Links.${name}`);
  }
  for (const [name, value] of Object.entries(links)) {
    const link = key(value);
    const ok = name === 'Support' ? link === issues : link === repo || link.startsWith(`${repo}#`) || link.startsWith(`${repo}/`);
    if (!ok) reasons.push(`listing Links.${name} ${value} does not point to ${name === 'Support' ? bugsUrl : repositoryUrl}`);
  }
  return { ok: reasons.length === 0, links, reason: reasons.join('; ') };
}

// ---- release-verify-published (#71): the VSIX the Marketplace serves must be the reviewed artifact -------------
// The listing can be live with the right links and still serve a different file. The reviewed hash is the signed
// visual-verdict target in release-agreement.json (reviewedVsixSha256, the same rule verify-published-vsix.mjs
// applies before publishing); the Marketplace package and the immutable GitHub Release asset must both equal it.
export function marketplaceVsixUrl({ publisher, name, version } = {}) {
  return `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/${encodeURIComponent(publisher)}/vsextensions/${encodeURIComponent(name)}/${encodeURIComponent(version)}/vspackage`;
}

export function githubReleaseVsixUrl({ repositoryUrl, name, version } = {}) {
  const repo = String(repositoryUrl ?? '').trim().replace(/^git\+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(repo)) throw new Error(`not a GitHub repository URL: ${repositoryUrl}`);
  return `${repo}/releases/download/ext-v${version}/${name}-${version}.vsix`;
}

// The gallery may serve the package gzip-compressed without saying so; a VSIX is a ZIP archive ("PK").
export function vsixBytesFromDownload(bytes) {
  let buffer = Buffer.from(bytes);
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) buffer = gunzipSync(buffer);
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4b)) throw new Error('the download is not a VSIX (ZIP) archive');
  return buffer;
}

export function assertShippedArtifact({ agreement, component = 'extension', version, marketplaceSha256, githubReleaseSha256 } = {}) {
  const reasons = [];
  let reviewed = null;
  try { reviewed = reviewedVsixSha256(agreement, component, version); } catch (e) { reasons.push(e.message); }
  if (reviewed && marketplaceSha256 !== reviewed) reasons.push(`the Marketplace VSIX ${marketplaceSha256} is not the reviewed artifact ${reviewed}`);
  if (reviewed && githubReleaseSha256 !== reviewed) reasons.push(`the GitHub Release VSIX ${githubReleaseSha256} is not the reviewed artifact ${reviewed}`);
  return { ok: reasons.length === 0, reviewedSha256: reviewed, marketplaceSha256, githubReleaseSha256, reason: reasons.join('; ') };
}

export async function downloadVsixSha256(url, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  return createHash('sha256').update(vsixBytesFromDownload(new Uint8Array(await res.arrayBuffer()))).digest('hex');
}

// Live leg: POST the VS Code Marketplace gallery extensionquery for one extension. `fetchImpl` is injectable so the
// pure path stays testable; defaults to the global fetch (Node 18+).
export async function queryMarketplaceExtension({ publisher, name, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${publisher}.${name}` }] }], flags: 914 }),
  });
  if (!res.ok) throw new Error(`Marketplace query failed: HTTP ${res.status}`);
  return res.json();
}

// ---- release-cut-github (#412): turn a green extension-release.yml run artifact into the immutable GH release ----
// The publish workflow uploads the signed .vsix + its sigstore bundle (+ the reviewer verdict) as a run ARTIFACT --
// it does not push the ext-v* tag; after a local model approves the release (every LBA deployment needs it, as
// docs/release/release-runbook.md states; this driver does not check it) a
// maintainer cuts the immutable release locally. verifyReleaseAssets is a PURE fail-closed check that the downloaded artifact set is
// COMPLETE before cutting; the gh download + gh release create are the command's live/operator legs.
export function verifyReleaseAssets(fileNames, { version } = {}) {
  const base = (fileNames || []).map((f) => String(f).split('/').pop());
  const reasons = [];
  const vsix = base.filter((f) => /\.vsix$/i.test(f));
  if (vsix.length === 0) reasons.push('no signed .vsix in the artifact');
  const hasSigstore = base.some((f) => /\.sigstore(\.json)?$/i.test(f)) || (base.some((f) => /\.pem$/i.test(f)) && base.some((f) => /\.sig$/i.test(f)));
  if (!hasSigstore) reasons.push('no sigstore bundle (.sigstore/.sigstore.json, or .pem + .sig)');
  const hasVerdict = base.some((f) => /verdict.*\.json$/i.test(f));
  if (!hasVerdict) reasons.push('no reviewer verdict (*verdict*.json)');
  return { ok: reasons.length === 0, reasons, vsix: vsix[0] ?? null, tag: version ? `ext-v${version}` : null };
}

// A release carries its attestation as an asset (the operator's decision of 20 December 2026), and a published release
// of this repository is immutable on GitHub: no asset can be added after publication, and the tag of a deleted immutable
// release never carries a release again (GitHub keeps the name; hit live on ext-v3.2.0 on 20 December 2026, cut
// without its attestation). So the cut creates the release as a DRAFT with every asset, the attestation among them,
// checks the draft's assets against the local files and publishes the draft last. cutPlan is PURE: the asset
// paths in order and the gh argument vectors of the three legs; nothing runs here.
export function cutPlan(fileNames, { version, attestation, notesFile } = {}) {
  const tag = `ext-v${version}`;
  const reasons = [];
  const base = String(attestation ?? '').split(/[\\/]/).pop();
  if (!new RegExp(`^attestation-${String(version).replaceAll('.', '\\.')}\\.json$`).test(base)) {
    reasons.push(`the attestation is not the file attestation-${version}.json (given: ${base || 'none'})`);
  }
  // One asset per name. The attestation named by --attestation (the default lives beside, not inside, the artifact
  // dir) is the asset; a copy of it inside the dir is the same asset, and GitHub refuses a second asset of a name.
  const baseOf = (f) => String(f).split(/[\\/]/).pop();
  const attested = reasons.length ? [] : [String(attestation)];
  const assets = [...attested, ...(fileNames || []).filter((f) => /\.(vsix|sigstore|sigstore\.json|json|pem|sig)$/i.test(String(f)) && !attested.some((a) => baseOf(a) === baseOf(f)))];
  const notes = notesFile ? ['--notes-file', notesFile] : ['--notes', `Immutable release ${version}.`];
  const commands = [
    ['gh', ['release', 'create', tag, ...assets, '--verify-tag', '--target', 'main', '--draft', '--title', tag, ...notes]],
    ['gh', ghApiArgs('releases?per_page=100')],
    ['gh', ['release', 'edit', tag, '--draft=false']],
  ];
  return { ok: reasons.length === 0, reasons, tag, assets, commands };
}

// The draft's assets must equal the local files, by name and by sha256, before the draft is published: the release
// is immutable once published, so a missing or changed asset cannot be corrected afterwards.
export function draftMatches(draft, assets, sha256Of) {
  const reasons = [];
  const byName = new Map((draft?.assets ?? []).map((a) => [a.name, a]));
  for (const path of assets) {
    const name = String(path).split(/[\\/]/).pop();
    const asset = byName.get(name);
    if (!asset) { reasons.push(`${name} is not among the draft's assets`); continue; }
    const local = sha256Of(path);
    const digest = String(asset.digest ?? '').replace(/^sha256:/, '');
    if (local && digest && local !== digest) reasons.push(`${name} in the draft has sha256 ${digest}, the local file ${local}`);
  }
  return { ok: reasons.length === 0, reasons };
}

// A tag must carry at most one release, and it is the checked draft: GitHub keeps a draft and a published release of
// one tag_name apart (a draft is invisible to `gh release view <tag>`), so the push-triggered run of 3.2.1 published
// its own release beside the local cut's draft, and `gh release edit <tag> --draft=false` then resolved the tag to
// that other release. The cut refuses before it creates a draft, and after the publish it reads the tag back.
export function publishedIsDraft(published, draft) {
  const reasons = [];
  if (!published) reasons.push('no release resolves the tag');
  if (published?.draft !== false) reasons.push('the release that resolves the tag is not published');
  if (published && draft && String(published.id) !== String(draft.id)) reasons.push(`the tag resolves to release ${published.id}, not the checked draft ${draft.id}`);
  return { ok: reasons.length === 0, reasons };
}

// The notes of a release an agent cut say that a local model approved the deployment (docs/release/release-runbook.md,
// "Approval of every deployment"). The cut does not leave that statement to the agent's memory: it takes the approval
// as --approval <comment id>, reads the comment back and writes the section of the notes itself. The comment must hold
// one line that starts with `VERDICT: APPROVE` and names the approved commit, the sha256 of the package among the
// assets and the destination `GitHub release <tag>`. The approved commit may differ from the tag's commit: the judge
// judges the built candidate, the tag is cut at the merge that holds it, so the approved commit must be that commit
// or an ancestor of it; mergeBase is the sha GitHub names as the merge base of the two (equal to the approved
// commit exactly when it is the tag's commit or an ancestor of it). approvalSection is PURE.
export const APPROVAL_STATEMENT = 'A local model approved this deployment before the cut';
export function approvalSection({ body, url, tag, tagCommit, mergeBase, sha256 }) {
  const reasons = [];
  const line = String(body ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('VERDICT: APPROVE ')) ?? '';
  const commit = (line.match(/\b[0-9a-f]{40}\b/) ?? [])[0];
  if (!line) reasons.push('the comment holds no line that starts with VERDICT: APPROVE');
  else {
    if (!commit) reasons.push('its APPROVE line names no 40-character commit');
    if (!line.includes(`package sha256 ${sha256}`)) reasons.push(`its APPROVE line does not name package sha256 ${sha256}`);
    if (!new RegExp(`destination GitHub release ${tag.replaceAll('.', '\\.')}(?:\\s|$)`).test(line)) reasons.push(`its APPROVE line does not name the destination GitHub release ${tag}`);
  }
  if (commit && mergeBase !== commit) reasons.push(`the approved commit ${commit} is neither the tag's commit ${tagCommit} nor an ancestor of it (merge base ${mergeBase ?? 'none'})`);
  const section = [
    '## Approval of this deployment',
    '',
    `${APPROVAL_STATEMENT}: commit \`${commit ?? 'none'}\`, package sha256 \`${sha256}\`, destination \`GitHub release ${tag}\`. `
      + 'The agent signed, the local judge judged, and no person reviewed the panels.',
    '',
    `The record of the approval: ${url}.`,
  ].join('\n');
  return { ok: reasons.length === 0, reasons, section, commit };
}

// ---- signing status (#414): discover + report WHERE each release sign-off must run ---------------
// The two operator Ed25519 sign-offs run WHERE the enrolled reviewer key lives. The VISUAL verdict is always
// signed IN the reviewer VM by the extension (it reads labviewBenchmarkActor.reviewerKeyPath there). The QUORUM
// sign-off is a CLI (sign-release-quorum.mjs) that needs an explicit --key <path>; if the enrolled key lives in
// the VM (the common case), the quorum sign-off MUST run in the VM too, not on the host. Surfacing that binding
// stops a release from stalling at "I don't know my enrolled key on this host" (hit live in 1.1.1). The pure
// functions below are deterministic + selftestable; the private key material is NEVER read or printed -- only
// its path + existence + (optionally) the enrollment of its PUBLIC key.
export const STATIONS = { VM: 'WINDOWS_VM', HOST: 'HOST', UNKNOWN: 'UNKNOWN' };

// The enrolled reviewer allowlist (reviewer id -> Ed25519 SPKI public-key PEM). Only PUBLIC material.
export function readReviewerAllowlist() {
  try {
    const raw = JSON.parse(read('tools/release-governance/reviewer-allowlist.json') || '{}');
    const out = {};
    const validKey = (key) => typeof key === 'string'
      ? key.trim() !== ''
      : key && typeof key === 'object' && !Array.isArray(key)
        && typeof key.publicKeyPem === 'string' && key.publicKeyPem.trim() !== ''
        && typeof key.validFrom === 'string' && typeof key.validThrough === 'string'
        && Array.isArray(key.purposes) && key.purposes.length > 0;
    for (const [k, v] of Object.entries(raw)) {
      if (
        k !== '_comment'
        && (
          validKey(v)
          || (Array.isArray(v) && v.length > 0 && v.every(validKey))
        )
      ) out[k] = v;
    }
    return out;
  } catch { return {}; }
}

// The exact quorum + visual sign commands, BOUND to the station where the key lives.
export function signingCommands({ station, reviewerId, reviewerKeyPath, version, purpose = 'quorum' } = {}) {
  const ver = version || 'X.Y.Z';
  const id = reviewerId || '<reviewer-id>';
  const keyPath = purpose === 'visual' ? '<enrolled-quorum-key.pem>' : reviewerKeyPath || '<enrolled-quorum-key.pem>';
  // The visual verdict is ALWAYS rendered + signed in the VM (the extension reads reviewerKeyPath there).
  const visual = `Use the evidence-bound target from lba release-stage-win ${ver}  →  run "Render Reviewer Verdict" in the VM  →  reviewer-workstation/render-verdict.sh collect --version ${ver} --out ~/lba-vm-share/visual-verdict-${ver}.json`;
  let quorum;
  if (station === STATIONS.VM) {
    // Key lives in the VM -> sign IN the VM. Invoke via `cmd /c` from the repo clone so guestcontrol does not
    // eat node's argv[0] as the main module (the MODULE_NOT_FOUND gotcha to be wrapped by render-quorum.sh, #415).
    quorum = `VBoxManage guestcontrol actor --username vagrant --passwordfile <(printf %s "$LBA_VM_PASS") run --exe 'C:\\Windows\\System32\\cmd.exe' --wait-stdout --wait-stderr -- cmd /c "cd /d C:\\lba-validate\\repo && node reviewer-workstation\\sign-release-quorum.mjs --key ${keyPath} --reviewer ${id} --station WINDOWS_VM --quorum <attestation-${ver}.json> --out <quorum-signoff-${ver}.json>"`;
  } else {
    // Key lives on this host -> sign on the host directly.
    quorum = `node reviewer-workstation/sign-release-quorum.mjs --key ${keyPath} --reviewer ${id} --station LINUX_CODESPACE --quorum ~/lba-vm-share/attestation-${ver}.json --out ~/lba-vm-share/quorum-signoff-${ver}.json`;
  }
  return { visual, quorum };
}

// Pure signing-status report: given the discovered {reviewerId, reviewerKeyPath, keyExists, station} + the
// enrolled public key (from the allowlist) and optionally the presented public key, decide fail-closed problems.
export function signingStatus({ reviewerId, reviewerKeyPath, keyExists, station, enrolledPublicKey, presentedPublicKey, version, purpose = 'quorum' } = {}) {
  const problems = [];
  const id = String(reviewerId || '').trim();
  const st = station || STATIONS.UNKNOWN;
  const selectedPurpose = purpose === 'visual' ? 'visual' : 'quorum';
  const enrolledKeys = enrolledReviewerPublicKeys(enrolledPublicKey, { version, purpose: selectedPurpose })
    .filter((key) => typeof key === 'string' && key.trim());
  const enrolled = enrolledKeys.length > 0;
  const norm = (k) => String(k || '').replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
  let keyMatch = 'unknown';
  if (presentedPublicKey != null && enrolled) {
    keyMatch = enrolledKeys.some((key) => norm(presentedPublicKey) === norm(key)) ? 'match' : 'mismatch';
  }

  if (!id) problems.push('no reviewerId configured (set labviewBenchmarkActor.reviewerId in the reviewer VM)');
  if (st === STATIONS.UNKNOWN) problems.push('could not locate the signing station or the enrolled key (VM not reachable and no host key configured)');
  else if (keyExists === false) problems.push(`enrolled key not found at ${reviewerKeyPath || '<unset>'} on ${st}`);
  if (id && !enrolled) problems.push(`reviewer ${id} has no ${selectedPurpose} key enrolled for version ${version || '<missing>'}`);
  if (enrolled && keyExists === true && presentedPublicKey == null) problems.push('configured key public identity could not be verified');
  if (keyMatch === 'mismatch') problems.push(`the presented public key does not match the enrolled allowlist entry for ${id}`);

  const commands = signingCommands({ station: st, reviewerId: id, reviewerKeyPath, version, purpose: selectedPurpose });
  return {
    reviewerId: id,
    reviewerKeyPath: reviewerKeyPath || null,
    keyExists: keyExists === undefined ? null : keyExists,
    station: st,
    purpose: selectedPurpose,
    enrolled,
    keyMatch,
    commands,
    problems,
    ok: problems.length === 0,
  };
}

// Impure discovery: find the enrolled key + its station. Best-effort + fail-soft (never throws): host env first
// (LBA_REVIEWER_ID + LBA_REVIEWER_KEY for a host-resident key), then the reviewer VM's VS Code settings.json via
// `VBoxManage guestcontrol` when LBA_VM_PASS is set + the VM is reachable. Reads only the key PATH, never the key.
// Runs a command with stdout captured through a file: VBoxManage guestcontrol cannot write guest output into Node's
// socket pipes ("Error getting stdout handle: VERR_NOT_IMPLEMENTED"), which would leave stdout empty.
function runCapturingStdout(file, args) {
  const dir = mkdtempSync(join(tmpdir(), 'lba-run-'));
  const outPath = join(dir, 'stdout');
  const out = openSync(outPath, 'w');
  try {
    const r = spawnSync(file, args, { stdio: ['ignore', out, 'ignore'] });
    if (r.status !== 0) throw new Error(`${file} exited ${r.status ?? r.error?.message}`);
    return readFileSync(outPath, 'utf8');
  } finally {
    closeSync(out);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function discoverSigningStation({ env = process.env, run } = {}) {
  const vm = env.LBA_VM_NAME || 'actor';
  const user = env.LBA_VM_USER || 'vagrant';
  const pass = env.LBA_VM_PASS;
  const exec = run || runCapturingStdout;
  // 1) explicit host config: an enrolled key that lives on THIS host.
  const hostId = String(env.LBA_REVIEWER_ID || '').trim();
  const hostKey = String(env.LBA_REVIEWER_KEY || '').trim();
  if (hostId && hostKey) {
    const keyExists = existsSync(hostKey);
    let presentedPublicKey = null;
    if (keyExists) {
      try {
        presentedPublicKey = createPublicKey(createPrivateKey(readFileSync(hostKey))).export({
          type: 'spki',
          format: 'pem',
        });
      } catch { /* fail closed in signingStatus */ }
    }
    return { reviewerId: hostId, reviewerKeyPath: hostKey, keyExists, presentedPublicKey, station: STATIONS.HOST, source: 'host env (LBA_REVIEWER_ID + LBA_REVIEWER_KEY)' };
  }
  // 2) the reviewer VM: read its VS Code settings.json for reviewerId + reviewerKeyPath, then probe the key.
  if (pass) {
    // VBoxManage gets the password as a private file, never on its command line (visible to every local user).
    const secretDir = mkdtempSync(join(tmpdir(), 'lba-vm-'));
    const passwordFile = join(secretDir, 'vm-pass');
    writeFileSync(passwordFile, pass, { mode: 0o600 });
    try {
      const settings = `C:\\Users\\${user}\\AppData\\Roaming\\Code\\User\\settings.json`;
      const ps = (inner) => exec('VBoxManage', [
        'guestcontrol', vm, '--username', user, '--passwordfile', passwordFile,
        'run', '--exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        '--wait-stdout', '--wait-stderr', '--',
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inner,
      ]);
      const psLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`;
      const cfg = JSON.parse(ps(`Get-Content -LiteralPath ${psLiteral(settings)} -Raw`));
      const reviewerId = String(cfg['labviewBenchmarkActor.reviewerId'] || '').trim();
      const reviewerKeyPath = String(cfg['labviewBenchmarkActor.reviewerKeyPath'] || '').trim();
      let keyExists = null;
      let presentedPublicKey = null;
      if (reviewerKeyPath) {
        try {
          keyExists = /(^|\s)YES(\s|$)/.test(ps(
            `if (Test-Path -LiteralPath ${psLiteral(reviewerKeyPath)}) { 'YES' } else { 'NO' }`,
          ));
        } catch { keyExists = null; }
        if (keyExists) {
          try {
            const publicOut = 'C:\\Windows\\Temp\\lba-reviewer-public.pem';
            const nodeScript = "const fs=require('fs'),c=require('crypto');fs.writeFileSync(process.argv[2],c.createPublicKey(c.createPrivateKey(fs.readFileSync(process.argv[1]))).export({type:'spki',format:'pem'}))";
            presentedPublicKey = ps(
              `$env:ELECTRON_RUN_AS_NODE='1'; $out=${psLiteral(publicOut)}; `
              + `& 'C:\\Program Files\\Microsoft VS Code\\Code.exe' -e ${psLiteral(nodeScript)} ${psLiteral(reviewerKeyPath)} $out; `
              + `if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
              + `$pem=Get-Content -LiteralPath $out -Raw; Remove-Item -LiteralPath $out -Force; $pem`,
            ).trim() || null;
          } catch { presentedPublicKey = null; }
        }
      }
      return { reviewerId, reviewerKeyPath: reviewerKeyPath || null, keyExists, presentedPublicKey, station: STATIONS.VM, source: `reviewer VM "${vm}" VS Code settings.json` };
    } catch { /* VM not reachable / VBoxManage absent -> fall through to UNKNOWN */ } finally {
      rmSync(secretDir, { recursive: true, force: true });
    }
  }
  return { reviewerId: '', reviewerKeyPath: null, keyExists: null, station: STATIONS.UNKNOWN, source: 'none (set LBA_VM_PASS for the VM, or LBA_REVIEWER_ID + LBA_REVIEWER_KEY for a host key)' };
}

// ---- agent-driven mesh run: chain the governed stages over one dispatch + returned receipts -------
// dispatch (LBA-REQ-074) + returned receipts (agent handoff) --ingest(LBA-REQ-091)--> run-bound collection
//   --corroborate(LBA-REQ-092)--> cross-plane verdict + compare. Pure: chains the governed engines, adds no gating.
export function driveMeshRun({ dispatch, returned, benchmarkId } = {}) {
  const ingest = ingestRun({ dispatch, returned });
  const cor = corroborateRun({ collection: ingest.collection, benchmarkId: benchmarkId || dispatch?.benchmarkId });
  const findings = [...ingest.findings.map((f) => `ingest: ${f}`), ...cor.findings.map((f) => `corroborate: ${f}`)];
  return { ok: ingest.ok && cor.ok, findings, ingest, corroboration: cor.corroboration, comparison: cor.comparison, report: cor.report };
}

// ---- subcommands --------------------------------------------------------------------------------
function runScript(label, rel) {
  process.stdout.write(`\n▶ ${label}  (${rel})\n`);
  execFileSync(process.execPath, [join(repoRoot, rel)], { stdio: 'inherit' });
}

export const COMMANDS = {
  regen: {
    desc: 'regen the generated views only (traceability, test report, scorecard)',
    run: () => { for (const [label, rel] of PIPELINE.slice(0, 3)) runScript(label, rel); },
  },
  verify: {
    desc: 'regen the derived views, then run correspondences + the full gate suite',
    run: () => { for (const [label, rel] of PIPELINE) runScript(label, rel); console.log('\n✓ verify pipeline complete'); },
  },
  'govern-check': {
    desc: 'report which governance surfaces already contain a requirement id',
    run: (args) => {
      const id = args[0];
      if (!/^LBA-REQ-\d+$/.test(id || '')) { console.error('usage: lba govern-check LBA-REQ-NNN'); process.exit(2); }
      const r = governCheck(id);
      for (const s of r.results) console.log(`  ${s.present ? '✓' : '✗'} ${s.label}  (${s.file})`);
      console.log(r.ok ? `\n✓ ${id} is wired into all ${r.results.length} governance surfaces` : `\n✗ ${id} is MISSING from ${r.missing.length}: ${r.missing.map((m) => m.label).join(', ')}`);
      if (!r.ok) process.exit(1);
    },
  },
  'next-ids': {
    desc: 'print the next free requirement id and ADR id',
    run: () => { console.log(`next requirement: ${nextRequirementId()}`); console.log(`next ADR:         ${nextAdrId()}`); },
  },
  'release-preflight': {
    desc: 'release doctor: node major + version + CHANGELOG + the publish agreement gates for a target version',
    run: (args) => {
      const version = args[0];
      if (!/^\d+\.\d+\.\d+/.test(version || '')) { console.error('usage: lba release-preflight X.Y.Z'); process.exit(2); }
      const statics = releasePreflightStatic({
        version,
        nodeVersion: process.version,
        pkgVersion: JSON.parse(read('package.json')).version,
        changelog: read('CHANGELOG.md'),
        nvmrc: read('.nvmrc'),
        compositeVersion: (() => { try { return JSON.parse(read('reviewer-workstation/composite-release-decision-receipt.json')).candidate.version; } catch { return undefined; } })(),
      });
      const gates = [
        ['release-agreement WIN+LINUX agreed', 'tools/release-governance/verify-release-agreement.mjs'],
        ['signed reviewer visual verdict', 'tools/release-governance/verify-visual-review.mjs'],
        ['composite release decision', 'tools/release-governance/verify-composite-release.mjs'],
        ['reviewer infrastructure record', 'scripts/verify-reviewer-infrastructure.mjs'],
      ].map(([label, rel]) => {
        try {
          execFileSync(process.execPath, [join(repoRoot, rel), '--component', 'extension', version], { stdio: 'pipe' });
          return { label, ok: true };
        } catch (error) {
          return { label, ok: false, note: error.stderr?.toString().trim() || error.message };
        }
      });
      const all = [...statics, ...gates];
      for (const c of all) console.log(`  ${c.ok ? '\u2713' : '\u2717'} ${c.label}${c.note ? '  (' + c.note + ')' : ''}`);
      // signing readiness (#414): surface a missing/unknown enrolled key BEFORE the release stalls at sign-off.
      // A concrete key/enrollment problem fails preflight; an UNKNOWN station (no VM reachable on this host) is a
      // non-fatal warning (discovery is environment-dependent), not a hard fail.
      const disc = discoverSigningStation();
      const allow = readReviewerAllowlist();
      const signing = signingStatus({ ...disc, enrolledPublicKey: disc.reviewerId ? allow[disc.reviewerId] : null, version });
      // When the station can't be discovered on this host (no VM reachable, no host key), the whole signing block
      // is advisory -- surfaced as a warning, not a hard fail. Only a KNOWN station with a concrete key/enrollment
      // problem (key missing, reviewer not enrolled, public-key mismatch) fails preflight.
      const stationKnown = signing.station !== STATIONS.UNKNOWN;
      if (signing.ok) console.log(`  \u2713 signing key locatable + enrolled (${signing.reviewerId} @ ${signing.station})`);
      else if (stationKnown) console.log(`  \u2717 signing not ready: ${signing.problems.join('; ')}`);
      else console.log(`  \u26a0 signing station unknown on this host (run \`lba signing-status\` where the VM/key lives)`);
      const failed = all.filter((c) => !c.ok);
      const signingFail = stationKnown && !signing.ok;
      const total = failed.length + (signingFail ? 1 : 0);
      console.log(total ? `\n\u2717 release ${version} NOT ready (${total} check(s) failing)` : `\n\u2713 release ${version} preflight all green`);
      if (total) process.exit(1);
    },
  },
  release: {
    desc: 'resumable release driver: status + next step (default), or --dry-run for the full phase plan + preflight (#409)',
    run: (args) => {
      const version = args.find((a) => !a.startsWith('--'));
      if (!/^\d+\.\d+\.\d+/.test(version || '')) { console.error('usage: lba release X.Y.Z [--dry-run]'); process.exit(2); }
      const plan = releasePlan(version);
      const issues = releasePlanIssues(plan);
      if (issues.length) { console.error(`\u2717 internal: release plan malformed: ${issues.join('; ')}`); process.exit(1); }
      if (!args.includes('--dry-run')) {
        const probes = liveReleaseProbes(version);
        console.log(renderReleaseStatus(releaseStatus({ version, probes })));
        console.log(`\n(full plan: \`lba release ${version} --dry-run\`  |  gate doctor: \`lba release-preflight ${version}\`  |  Marketplace confirm: \`lba release-verify-published ${version}\`)`);
        return;
      }
      console.log(renderReleasePlan(plan));
      const statics = releasePreflightStatic({
        version,
        nodeVersion: process.version,
        pkgVersion: JSON.parse(read('package.json')).version,
        changelog: read('CHANGELOG.md'),
        nvmrc: read('.nvmrc'),
        compositeVersion: (() => { try { return JSON.parse(read('reviewer-workstation/composite-release-decision-receipt.json')).candidate.version; } catch { return undefined; } })(),
      });
      console.log(`\ncurrent static preflight (run \`lba release-preflight ${version}\` for the live agreement + signing gates):`);
      for (const c of statics) console.log(`  ${c.ok ? '\u2713' : '\u2717'} ${c.label}${c.note ? '  (' + c.note + ')' : ''}`);
      console.log('\nthe two irreducible human gates are phases 6 (quorum sign-off) + 8 (visual verdict); everything else is agent-runnable.');
    },
  },
  'release-verify-published': {
    desc: 'confirm X.Y.Z is live on the VS Code Marketplace with canonical links and ships the reviewed VSIX, then record resumable local evidence (#412, #56, #71)',
    run: async (args) => {
      const version = args.find((a) => !a.startsWith('--'));
      if (!/^\d+\.\d+\.\d+/.test(version || '')) { console.error('usage: lba release-verify-published X.Y.Z [--extension <publisher.name>]'); process.exit(2); }
      const extIdx = args.indexOf('--extension');
      const pkg = JSON.parse(read('package.json'));
      const extId = extIdx >= 0 && args[extIdx + 1] ? args[extIdx + 1] : `${pkg.publisher}.${pkg.name}`;
      const [publisher, name] = extId.split('.');
      try {
        const q = await queryMarketplaceExtension({ publisher, name });
        const r = assertPublished(q, { publisher, name, version });
        if (!r.ok) {
          console.error(`\u2717 ${extId} ${version} NOT confirmed live: ${r.reason}`);
          process.exitCode = 1;
          return;
        }
        const repositoryUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
        const linkCheck = assertListingLinks(q, { version, repositoryUrl, bugsUrl: pkg.bugs?.url });
        if (!linkCheck.ok) {
          console.error(`\u2717 ${extId} ${version} is live, but its listing links are wrong: ${linkCheck.reason}`);
          process.exitCode = 1;
          return;
        }
        console.log(`\u2713 listing Issues link: ${linkCheck.links.Support}`);
        const artifact = assertShippedArtifact({
          agreement: JSON.parse(read('tools/release-governance/release-agreement.json')),
          version,
          marketplaceSha256: await downloadVsixSha256(marketplaceVsixUrl({ publisher, name, version })),
          githubReleaseSha256: await downloadVsixSha256(githubReleaseVsixUrl({ repositoryUrl, name: pkg.name, version })),
        });
        if (!artifact.ok) {
          console.error(`\u2717 ${extId} ${version} is live, but it does not ship the reviewed artifact: ${artifact.reason}`);
          process.exitCode = 1;
          return;
        }
        console.log(`\u2713 Marketplace and GitHub Release VSIX are the reviewed artifact: ${artifact.reviewedSha256}`);
        const share = process.env.LBA_VM_SHARE || (process.env.HOME ? join(process.env.HOME, 'lba-vm-share') : '');
        if (!share) {
          console.error('\u2717 Marketplace verification succeeded but no local share is configured; set HOME or LBA_VM_SHARE to persist resumable evidence');
          process.exitCode = 1;
          return;
        }
        const receiptPath = marketplaceVerificationPath(share, version);
        const receipt = buildMarketplaceVerificationReceipt({ extension: extId, version, result: r, artifact });
        mkdirSync(share, { recursive: true });
        writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
        console.log(`\u2713 ${extId} ${version} is LIVE on the Marketplace (latest ${r.latest}; recent: ${r.versions.slice(0, 5).join(', ')})`);
        console.log(`  recorded resumable Marketplace verification: ${receiptPath}`);
      } catch (e) {
        console.error(`\u2717 Marketplace query error: ${e.message}`);
        process.exitCode = 1;
      }
    },
  },
  'release-stage-win': {
    desc: 'release phase 7: stage the candidate on the WIN reviewer VM, record staged-frame-WIN-X.Y.Z.json, and set the evidence-bound review target (#73)',
    run: async (args) => {
      try {
        const { main } = await import('../reviewer-workstation/release-stage-win.mjs');
        await main(args);
      } catch (error) {
        console.error(`\u2717 release-stage-win: ${error.message}`);
        process.exitCode = 1;
      }
    },
  },
  'release-cut-github': {
    desc: 'verify a green extension-release.yml run artifact + cut the immutable ext-v* GitHub Release as a draft with every asset, published last (#412)',
    run: (args) => {
      const version = args.find((a) => !a.startsWith('--'));
      if (!/^\d+\.\d+\.\d+/.test(version || '')) { console.error('usage: lba release-cut-github X.Y.Z (--run <id> | --dir <artifactdir>) [--attestation <path>] [--notes-file <path>] --approval <comment id> [--create]'); process.exit(2); }
      const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
      let dir = value('--dir');
      if (!dir) {
        const run = value('--run');
        if (!run) { console.error('provide --dir <artifactdir> or --run <run-id>'); process.exit(2); }
        dir = mkdtempSync(join(tmpdir(), 'lba-cut-'));
        try {
          execFileSync('gh', ghRepoArgs(['run', 'download', String(run), '--dir', dir]), { stdio: 'inherit' });
        } catch (error) {
          console.error(`\u2717 could not download the artifacts of run ${run} from ${canonicalRepo()}: ${String(error.message).split('\n')[0]}`);
          rmSync(dir, { recursive: true, force: true });
          process.exit(1);
        }
      }
      const files = readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))).filter((f) => statSync(f).isFile());
      const r = verifyReleaseAssets(files, { version });
      if (!r.ok) { console.error(`\u2717 artifact for ${version} is incomplete: ${r.reasons.join('; ')}`); process.exit(1); }
      const attestation = value('--attestation') ?? join(homedir(), 'lba-vm-share', `attestation-${version}.json`);
      const sha256Of = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
      // The approval of this cut by a local model is read back before anything is cut, and the notes carry its section.
      const sha256 = sha256Of(files.find((f) => String(f).split(/[\\/]/).pop() === String(r.vsix).split(/[\\/]/).pop()));
      const tag = `ext-v${version}`;
      const approval = value('--approval');
      if (!approval) {
        console.error(`\u2717 release ${tag} cannot be cut: the approval of this deployment by a local model is not named (--approval <comment id>: the comment on the release pull request that holds its VERDICT: APPROVE line)`);
        process.exit(1);
      }
      const readApi = (path) => {
        try { return JSON.parse(execFileSync('gh', ghApiArgs(path), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })); }
        catch (error) { console.error(`\u2717 release ${tag} cannot be cut: could not read ${path} from ${canonicalRepo()}: ${String(error.message).split('\n')[0]}`); process.exit(1); }
      };
      const comment = readApi(`issues/comments/${approval}`);
      const tagCommit = readApi(`commits/${tag}`).sha;
      const facts = { body: comment.body, url: comment.html_url, tag, tagCommit, sha256 };
      const first = approvalSection({ ...facts, mergeBase: undefined });
      const mergeBase = first.commit ? readApi(`compare/${first.commit}...${tagCommit}`).merge_base_commit?.sha : undefined;
      const approvalFacts = approvalSection({ ...facts, mergeBase });
      if (!approvalFacts.ok) {
        console.error(`\u2717 release ${tag} cannot be cut: comment ${approval} does not approve it: ${approvalFacts.reasons.join('; ')}`);
        process.exit(1);
      }
      console.log(`\u2713 approval read back: comment ${approval} approves commit ${approvalFacts.commit} (${approvalFacts.commit === tagCommit ? 'the tag commit' : `an ancestor of the tag commit ${tagCommit}`}), package sha256 ${sha256}, destination GitHub release ${tag}`);
      const givenNotes = value('--notes-file');
      const notesPath = join(mkdtempSync(join(tmpdir(), 'lba-cut-notes-')), `release-notes-${version}.md`);
      writeFileSync(notesPath, (givenNotes ? `${readFileSync(givenNotes, 'utf8').trimEnd()}\n\n` : '') + approvalFacts.section + '\n');
      const plan = cutPlan(files, { version, attestation, notesFile: notesPath });
      if (!plan.ok) { console.error(`\u2717 release ${plan.tag} cannot be cut: ${plan.reasons.join('; ')}`); process.exit(1); }
      if (!plan.assets.every((a) => existsSync(a))) { console.error(`\u2717 release ${plan.tag} cannot be cut: a file among its assets is missing on this machine (${plan.assets.filter((a) => !existsSync(a)).join(', ')})`); process.exit(1); }
      if (!args.includes('--create')) {
        console.log(`\u2713 artifact verified for ${plan.tag} (vsix ${String(r.vsix)}); ${plan.assets.length} assets, the attestation among them; the notes: ${givenNotes ? `${givenNotes} and ` : ''}the approval section (${notesPath}). DRY-RUN -- re-run with --create:`);
        for (const [tool, argv] of plan.commands) console.log(`  ${tool} ${argv.map((a) => /\s/.test(a) ? `'${a}'` : a).join(' ')}`);
        return;
      }
      const releases = () => JSON.parse(execFileSync('gh', ghApiArgs('releases?per_page=100'), { encoding: 'utf8' }));
      const taken = releases().find((release) => release.tag_name === plan.tag && release.draft === false);
      if (taken) {
        console.error(`\u2717 release ${plan.tag} cannot be cut: its tag already carries the published release ${taken.id} with ${String(taken.assets?.length ?? 0)} asset(s), and a published release of this repository takes no asset afterwards. The draft is not created.`);
        process.exit(1);
      }
      execFileSync('gh', ghRepoArgs(plan.commands[0][1]), { stdio: 'inherit' });
      const draft = releases().find((release) => release.tag_name === plan.tag && release.draft === true);
      const check = draftMatches(draft, plan.assets, sha256Of);
      if (!check.ok) {
        console.error(`\u2717 the draft ${plan.tag} does not hold the local assets: ${check.reasons.join('; ')}. The draft stays unpublished; delete it, fix the cause and cut again.`);
        process.exit(1);
      }
      execFileSync('gh', ghRepoArgs(plan.commands[2][1]), { stdio: 'inherit' });
      const published = JSON.parse(execFileSync('gh', ghApiArgs(`releases/tags/${plan.tag}`), { encoding: 'utf8' }));
      const own = publishedIsDraft(published, draft);
      const held = draftMatches(published, plan.assets, sha256Of);
      const stated = String(published.body ?? '').includes(APPROVAL_STATEMENT);
      if (!own.ok || !held.ok || !stated) {
        console.error(`\u2717 release ${plan.tag} was not cut by this draft: ${[...own.reasons, ...held.reasons, ...(stated ? [] : ['its notes do not hold the approval section'])].join('; ')}.`);
        process.exit(1);
      }
      console.log(`\u2713 cut ${plan.tag} with ${plan.assets.length} asset(s): the draft held every local asset, by name and sha256, before it was published.`);
    },
  },
  'signing-status': {
    desc: 'discover + report an enrolled reviewer key by purpose + WHERE each release sign-off must run (#414)',
    run: (args) => {
      const opt = {};
      for (let i = 0; i < args.length; i += 1) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[(i += 1)] : true;
      const version = typeof opt.version === 'string' ? opt.version : undefined;
      const purpose = typeof opt.purpose === 'string' ? opt.purpose : 'quorum';
      if (!['visual', 'quorum'].includes(purpose)) { console.error('usage: lba signing-status [--version X.Y.Z] [--purpose visual|quorum]'); process.exit(2); }
      const disc = discoverSigningStation();
      const allow = readReviewerAllowlist();
      const s = signingStatus({ ...disc, enrolledPublicKey: disc.reviewerId ? allow[disc.reviewerId] : null, version, purpose });
      console.log(`signing status (#414) — validating the ${purpose} key; sign-offs run WHERE their enrolled key lives:\n`);
      console.log(`  reviewerId    : ${s.reviewerId || '(none)'}`);
      console.log(`  reviewerKey   : ${s.reviewerKeyPath || '(unknown)'}`);
      console.log(`  keyExists     : ${s.keyExists === null ? '(unknown)' : s.keyExists}`);
      console.log(`  station       : ${s.station}  (${disc.source})`);
      console.log(`  purpose       : ${s.purpose}`);
      console.log(`  enrolled      : ${s.enrolled ? 'yes' : 'no'}${s.keyMatch !== 'unknown' ? ` (public-key ${s.keyMatch})` : ''}  [tools/release-governance/reviewer-allowlist.json]`);
      console.log(`\n  quorum sign-off (machine consensus) — run on ${s.station === STATIONS.VM ? 'the reviewer VM' : s.station === STATIONS.HOST ? 'this host' : 'the station where the key lives'}:\n    ${s.commands.quorum}`);
      console.log(`\n  visual verdict (human PASS) — always rendered + signed in the reviewer VM:\n    ${s.commands.visual}`);
      if (s.ok) { console.log(`\n\u2713 signing ready: ${s.reviewerId} enrolled, key present at ${s.reviewerKeyPath} on ${s.station}`); return; }
      console.log(`\n\u2717 signing NOT ready (${s.problems.length}):`);
      for (const p of s.problems) console.log(`  - ${p}`);
      process.exit(1);
    },
  },
  partition: {
    desc: 'deterministically split the self-test workload into N shards (for parallel/distributed runs)',
    run: (args) => {
      const n = Math.max(2, Number(args[0] || 2));
      const tasks = execFileSync('rg', ['--files', 'experiments'], { cwd: repoRoot, encoding: 'utf8' }).split(/\r?\n/).filter((l) => /\.selftest\.mjs$/.test(l));
      capacityWeightedPartition(tasks, Array.from({ length: n }, () => ({ weight: 1 }))).forEach((s, i) => console.log(`shard ${i}: ${s.length} tasks`));
      console.log(`(${tasks.length} self-tests over ${n} shards — run with experiments/parallel/runParallel.mjs)`);
    },
  },
  caps: {
    desc: "print this host's execution capabilities (labview iff LabVIEWCLI present, node)",
    run: () => console.log(hostCapabilities().join(', ')),
  },
  'capture-preflight': {
    desc: 'report native LabVIEW launch-capture readiness + selected Linux display mode',
    run: () => {
      const available = (name) => { try { execFileSync('which', [name], { stdio: 'ignore' }); return true; } catch { return false; } };
      const labviewPresent = [
        '/usr/local/natinst/LabVIEW-2026-64/labview',
        '/usr/local/natinst/LabVIEW-2026-64/labview64',
        '/usr/local/bin/labview64',
      ].some(existsSync);
      const result = capturePreflight({
        platform: process.platform,
        sessionType: process.env.XDG_SESSION_TYPE,
        display: process.env.DISPLAY,
        binaries: { ffmpeg: available('ffmpeg'), xdpyinfo: available('xdpyinfo'), gjs: available('gjs') },
        labviewPresent,
      });
      console.log(`native launch-capture mode: ${result.mode}`);
      for (const check of result.checks) console.log(`  ${check.ok ? '\u2713' : '\u2717'} ${check.label}`);
      console.log(result.ok ? '\n\u2713 host is ready for Capture LabVIEW Launch' : '\n\u2717 host is not capture-ready');
      if (!result.ok) process.exit(1);
    },
  },
  'actor-service-check': {
    desc: 'run the signed actor protocol + persistent service + lbabus daemon selftests',
    run: () => {
      for (const rel of AUTONOMOUS_ACTOR_SELFTESTS) runScript('autonomous actor', rel);
      console.log('\n✓ autonomous actor protocol + service + daemon checks complete');
    },
  },
  'actor-n3-decide': {
    desc: 'reduce signed actor responses to a fail-closed N>=3 consume decision',
    run: (args) => {
      const opt = {};
      for (let index = 0; index < args.length; index += 1) {
        if (args[index].startsWith('--')) opt[args[index].slice(2)] = args[index + 1] && !args[index + 1].startsWith('--') ? args[(index += 1)] : true;
      }
      const required = ['dispatch', 'responses', 'requester-keys', 'actor-keys', 'sealed'];
      const missing = required.filter((name) => typeof opt[name] !== 'string');
      if (missing.length > 0) {
        console.error('usage: lba actor-n3-decide --dispatch <json> --responses <json-array> --requester-keys <json> --actor-keys <json> --sealed <json> [--out <json>]');
        process.exit(2);
      }
      const load = (name) => JSON.parse(readFileSync(resolve(repoRoot, opt[name]), 'utf8'));
      const decision = decideAutonomousN3({
        dispatch: load('dispatch'),
        responses: load('responses'),
        requesterKeys: load('requester-keys'),
        actorKeys: load('actor-keys'),
        sealedCandidate: load('sealed'),
      });
      if (typeof opt.out === 'string') writeFileSync(resolve(repoRoot, opt.out), `${JSON.stringify(decision, null, 2)}\n`);
      console.log(JSON.stringify(decision, null, 2));
      if (!decision.consume) process.exitCode = 1;
    },
  },
  'provision-linux-actor': {
    desc: 'install one persistent autonomous Linux actor through verified SSH access',
    run: (args) => execFileSync('bash', [join(repoRoot, 'scripts/provision-autonomous-linux-actor.sh'), ...args], { stdio: 'inherit' }),
  },
  'provision-windows-actor': {
    desc: 'install one native PowerShell 5 actor from an elevated Windows guest console',
    run: (args) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repoRoot, 'scripts/provision-autonomous-windows-actor.ps1'), ...args], { stdio: 'inherit' }),
  },
  selftest: {
    desc: 'self-check this tool (run by the agent-tooling-selftest gate)',
    run: () => runSelftest(),
  },
  init: {
    desc: 'plan (or --run) the one-command First Win: personal golden-VM onboarding (LBA-REQ-033)',
    run: (args) => {
      const exists = (rel) => existsSync(join(repoRoot, rel));
      console.log(describeFlow(exists));
      const a = analyzeFlow(exists);
      if (!a.allResolved) { console.error(`\n\u2717 missing realizations: ${a.missing.join(', ')}`); process.exit(1); }
      if (!args.includes('--run')) { console.log('\n(plan only \u2014 re-run with `lba init --run` to provision; set ISO / VM_NAME / BASEFOLDER first)'); return; }
      console.log('\n\u25b6 provisioning the golden VM (cleanroom/ubuntu-labview/build-virtualbox.sh --run)\u2026');
      execFileSync('bash', [join(repoRoot, 'cleanroom/ubuntu-labview/build-virtualbox.sh'), '--run'], { stdio: 'inherit' });
      console.log('\nNEXT (hybrid): complete and package the original source golden before any Vagrant mesh clone exists:');
      sourceGoldenCompletionCommands().forEach((command) => console.log(`  ${command}`));
      console.log('\nOnly after the activated production box is installed and a Vagrant golden candidate exists, use the staged Provision -> ConsoleReady -> Handoff -> Confirm -> Package cycle from cleanroom/ubuntu-labview/ACTIVATION.md.');
    },
  },
  'mesh-run': {
    desc: 'agent-drive one mesh run: ingest a live dispatch + returned receipts, then cross-plane corroborate + compare',
    run: (args) => {
      const opt = {};
      for (let i = 0; i < args.length; i += 1) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[(i += 1)] : true;
      if (typeof opt.dispatch !== 'string' || typeof opt.returned !== 'string') {
        console.error('usage: lba mesh-run --dispatch <dispatch@1.json> --returned <returned-receipts-dir> [--out <report.json>]');
        console.error('  demo: lba mesh-run --dispatch experiments/mesh-fulfillment/mesh-run-dispatch-request.json --returned experiments/mesh-fulfillment/returned-demo');
        process.exit(2);
      }
      const dispatch = JSON.parse(readFileSync(resolve(repoRoot, opt.dispatch), 'utf8'));
      const returned = readReturned(resolve(repoRoot, opt.returned));
      const r = driveMeshRun({ dispatch, returned });
      if (typeof opt.out === 'string') writeFileSync(resolve(repoRoot, opt.out), `${JSON.stringify(r.report, null, 2)}\n`);
      if (!r.ok) { console.error(`\u2717 mesh-run FAILED (dispatch ${dispatch?.dispatchId})`); for (const f of r.findings) console.error(`  - ${f}`); process.exit(1); }
      const d = r.comparison?.deltas?.latest;
      console.log(`\u2713 mesh-run OK: dispatch ${dispatch.dispatchId} \u2014 ingested ${returned.length} receipt(s), cross-plane corroborated across [${r.report.planes.join(', ')}] (all PASS, identity-bound)`);
      if (d) console.log(`  compare: latest launch WIN\u2212LINUX = ${d.delta}ms (${d.pctOfLinux}% of LINUX baseline)`);
    },
  },
  'mesh-live': {
    desc: 'agent-drive the FULL live N=2: run BOTH plane trends, wrap receipts, then cross-plane corroborate + compare (needs both live actor VMs)',
    run: () => runScript('live N-actor mesh (run every rostered actor -> corroborate)', 'experiments/mesh-fulfillment/driveLiveN2.mjs'),
  },
};

// ---- selftest (extend me) -----------------------------------------------------------------------
const SELFTEST = [
  ['every pipeline script exists', () => PIPELINE.every(([, rel]) => existsSync(join(repoRoot, rel)))],
  ['every autonomous-actor focused-check script exists', () => AUTONOMOUS_ACTOR_SELFTESTS.every((rel) => existsSync(join(repoRoot, rel)))],
  ['autonomous Linux actor ordering check is line-ending independent', () => {
    const provisioner = read('scripts/provision-autonomous-linux-actor.sh');
    const normalize = (text) => text.replace(/\r\n/g, '\n');
    const expected = 'After=network-online.target\nWants=network-online.target';
    const crlfFixture = expected.replaceAll('\n', '\r\n');
    return normalize(provisioner).includes(expected)
      && normalize(crlfFixture).includes(expected)
      && !normalize(provisioner).includes('After=network-online.target graphical.target');
  }],
  ['autonomous Linux actor exposes LabVIEWCLI shared writable state through its strict sandbox', () => {
    const provisioner = read('scripts/provision-autonomous-linux-actor.sh');
    return provisioner.includes('ProtectSystem=strict')
      && provisioner.includes('ReadWritePaths=/var/lib/lba-autonomous-actor /home/actor /tmp /usr/local/natinst/share/nilvcli')
      && !provisioner.includes('PrivateTmp=true');
  }],
  ['autonomous Windows actor requires native PowerShell 5 and never provisions Node', () => {
    const provisioner = read('scripts/provision-autonomous-windows-actor.ps1');
    return provisioner.includes("$PSVersionTable.PSEdition -ne 'Desktop'")
      && provisioner.includes('$PSVersionTable.PSVersion.Major -ne 5')
      && provisioner.includes('WindowsPowerShell\\v1.0\\powershell.exe')
      && !/node(?:\.exe)?/i.test(provisioner);
  }],
  ['LabVIEW known-answer adapter requires the validated activated verdict', () => read('experiments/mesh-fulfillment/runLabviewKnownAnswer.mjs').includes('if (!validation.activated)')],
  ['every governance-surface file exists', () => GOVERNANCE_SURFACES.every((s) => existsSync(join(repoRoot, s.file)))],
  ['Ubuntu golden lbabus source defaults match the cleanroom manifest and the released lbabus pin', () => validateLbabusProvisioningPin({
    manifest: JSON.parse(read('cleanroom/ubuntu-labview/cleanroom-manifest.json')),
    provisioner: read('cleanroom/ubuntu-labview/provision-lbabus-fromsource.sh'),
    components: JSON.parse(read('release-components.json')),
  }).ok],
  ['capture preflight selects an active Xorg display when all native dependencies exist', () => {
    const result = capturePreflight({ platform: 'linux', sessionType: 'x11', display: ':0', binaries: { ffmpeg: true, xdpyinfo: true }, labviewPresent: true });
    return result.ok && result.mode === 'xorg-active-display';
  }],
  ['capture preflight selects visible GNOME recording on Wayland and fails closed when gjs is absent', () => {
    const ready = capturePreflight({ platform: 'linux', sessionType: 'wayland', display: ':0', binaries: { ffmpeg: true, gjs: true }, labviewPresent: true });
    const missing = capturePreflight({ platform: 'linux', sessionType: 'wayland', display: ':0', binaries: { ffmpeg: true, gjs: false }, labviewPresent: true });
    return ready.ok && ready.mode === 'wayland-visible-gnome' && !missing.ok;
  }],
  ['next requirement id is greater than the current max', () => {
    const cur = maxNum(read('docs/requirements/rtm.csv'), /^LBA-REQ-(\d+),/gm);
    return Number(nextRequirementId().match(/(\d+)$/)[1]) === cur + 1;
  }],
  ['next ADR id is well-formed and unused', () => /^ADR-\d{4}$/.test(nextAdrId()) && !existsSync(join(repoRoot, 'docs/architecture/adr', `${nextAdrId()}.md`))],
  ['the Vagrant production cycle is staged and only registers after package evidence exists', () => {
    const commands = goldenActivationHandoffCommands();
    return commands.length === 6
      && commands[0].includes('golden-activation-cycle.ps1 -Vm actor1 -Mode Provision')
      && commands[1].includes('-Mode ConsoleReady -OperatorDesktopConfirmed -ActorId golden -ActorHostname actor1 -ActorIp 192.168.56.11')
      && commands[2].includes('golden-activation-cycle.ps1 -Vm actor1 -Mode Handoff')
      && commands[3].includes('-Mode Confirm -ActorId golden -ActorHostname actor1 -ActorIp 192.168.56.11')
      && commands[4].includes('-Mode Package -ActorId golden -ActorHostname actor1 -ActorIp 192.168.56.11')
      && commands[5].includes('golden-actor1-activation-receipt.json --registry cleanroom/ubuntu-labview/mesh-actors.csv --vm actor1')
      && !commands.some((command) => command.includes('probe-activation.sh'));
  }],
  ['lba init completes the original source golden before downstream Vagrant cloning', () => {
    const commands = sourceGoldenCompletionCommands({ vm: 'lba-golden' });
    return commands[0] === 'VBoxManage startvm lba-golden --type gui'
      && commands.some((command) => command.includes('labview2026-activated-ready'))
      && commands.some((command) => command.includes('vagrant package --base lba-golden'))
      && commands.some((command) => command.includes('vagrant box add actor/ubuntu2404-labview'));
  }],
  ['govern-check confirms a modern fully-governed requirement across all surfaces', () => governCheck('LBA-REQ-034').ok],
  ['govern-check fails closed for a non-existent requirement', () => governCheck('LBA-REQ-999').ok === false],
  ['release-preflight static checks pass for a consistent node-24 / version / CHANGELOG set', () => {
    const c = releasePreflightStatic({ version: '1.1.1', nodeVersion: 'v24.19.0', pkgVersion: '1.1.1', changelog: '## [1.1.1] - 2026-08-05\n' });
    return c.length === 3 && c.every((x) => x.ok);
  }],
  ['release-preflight static checks fail closed on a node-22 build + version + CHANGELOG mismatch', () => {
    const c = releasePreflightStatic({ version: '1.1.1', nodeVersion: 'v22.22.1', pkgVersion: '1.1.0', changelog: '## [1.1.0]\n' });
    return c.length === 3 && c.every((x) => !x.ok);
  }],
  ['release-preflight matches the CHANGELOG heading literally, so semver build metadata (+) is not a regex quantifier', () => {
    const base = { version: '1.1.1+b.1', nodeVersion: 'v24.19.0', pkgVersion: '1.1.1+b.1' };
    const exact = releasePreflightStatic({ ...base, changelog: '## [1.1.1+b.1]\n' })[2];
    const lookalike = releasePreflightStatic({ ...base, changelog: '## [1.1.11b.1]\n' })[2];
    return exact.ok === true && lookalike.ok === false;
  }],
  ['release-preflight pins the EXACT node version when .nvmrc is present (#408): equal clears, a different 24.x fails', () => {
    const base = { version: '1.1.1', pkgVersion: '1.1.1', changelog: '## [1.1.1]\n', nvmrc: '24.19.0\n' };
    const equal = releasePreflightStatic({ ...base, nodeVersion: 'v24.19.0' });
    const drift = releasePreflightStatic({ ...base, nodeVersion: 'v24.20.0' }); // a later 24.x minor
    return equal[0].ok === true && drift[0].ok === false && /node version == \.nvmrc/.test(equal[0].label);
  }],
  ['release-preflight enforces the committed composite receipt version == release version (#416)', () => {
    const base = { nodeVersion: 'v24.19.0', pkgVersion: '1.1.1', changelog: '## [1.1.1]\n', nvmrc: '24.19.0' };
    const match = releasePreflightStatic({ ...base, version: '1.1.1', compositeVersion: '1.1.1' });
    const stale = releasePreflightStatic({ ...base, version: '1.1.1', compositeVersion: '1.1.0' });
    return match.length === 4 && match.every((x) => x.ok) && stale[3].ok === false;
  }],
  ['release plan (#409) is well-formed: unique ids, deps precede dependents, exactly two Ed25519 signings', () => {
    const p = releasePlan('1.2.0');
    return releasePlanIssues(p).length === 0 && p.phases.filter((x) => x.signing).length === 2 && p.phases.length === 13;
  }],
  ['release plan (#409) orders the composite assembly after ALL FIVE of its bound inputs (candidate/attestation/quorum/stage/visual)', () => {
    const p = releasePlan('1.2.0');
    const comp = p.phases.find((x) => x.key === 'assemble-composite');
    return comp.dependsOn.length === 5 && comp.dependsOn.every((d) => d < comp.id);
  }],
  ['release plan (#409) fails closed on a forward/unknown dependency (releasePlanIssues catches mis-ordering)', () => {
    const p = releasePlan('1.2.0');
    p.phases[1].dependsOn = [99]; // unknown
    p.phases[2].dependsOn = [12]; // forward
    const problems = releasePlanIssues(p);
    return problems.some((f) => /unknown dependency/.test(f)) && problems.some((f) => /forward dependency/.test(f));
  }],
  ['release --dry-run render (#409) is pure + names the version, the OPERATOR signings, and the #410 assembler command', () => {
    const out = renderReleasePlan(releasePlan('1.2.0'));
    return /release\/1\.2\.0 from develop/.test(out) && /OPERATOR/.test(out) && /assemble-composite\.mjs/.test(out) && /Ed25519 signings/.test(out);
  }],
  ['release status (#409) is resumable: fresh -> next is cut-branch; mid -> the first unmet phase; all-probed -> complete', () => {
    const fresh = releaseStatus({ version: '1.2.0', probes: {} });
    const mid = releaseStatus({ version: '1.2.0', probes: { branchExists: true, versionBumped: true, vsixBuilt: true, attestationReady: true } });
    const all = {}; for (const k of Object.values(PHASE_PROBE)) all[k] = true;
    const done = releaseStatus({ version: '1.2.0', probes: all });
    return fresh.next.key === 'cut-branch' && mid.next.key === 'quorum-signoff' && done.complete === true && done.next === null && done.doneCount === 13;
  }],
  ['release status render (#409) marks done/pending + classifies the next step as an OPERATOR hand-off at the quorum signing', () => {
    const st = releaseStatus({ version: '1.2.0', probes: { branchExists: true, versionBumped: true, vsixBuilt: true, attestationReady: true } });
    const out = renderReleaseStatus(st);
    return /NEXT/.test(out) && /phase 6/.test(out) && /OPERATOR/.test(out) && out.includes('\u2713') && out.includes('\u25cb');
  }],
  ['release status accepts only a version-bound WIN DONE staging frame for phase 7', () => {
    const candidate = { component: 'extension', version: '1.2.0', commit: 'a'.repeat(40), vsixSha256: 'b'.repeat(64) };
    const staged = { matched: true, candidate, frame: { type: 'DONE', senderId: 'WIN', task: 'stage-1.2.0', payload: JSON.stringify({ schema: 'labview-benchmark-actor/release-stage@1', candidate }) } };
    const wrongPlane = { ...staged, frame: { ...staged.frame, senderId: 'LINUX' } };
    const wrongVersion = { ...staged, candidate: { ...staged.candidate, version: '1.2.1' } };
    const wrongCommit = { ...staged, frame: { ...staged.frame, payload: JSON.stringify({ schema: 'labview-benchmark-actor/release-stage@1', candidate: { ...candidate, commit: 'c'.repeat(40) } }) } };
    const wrongVsix = { ...staged, frame: { ...staged.frame, payload: JSON.stringify({ schema: 'labview-benchmark-actor/release-stage@1', candidate: { ...candidate, vsixSha256: 'd'.repeat(64) } }) } };
    const incomplete = { ...staged, matched: false };
    return isStagedReleaseFrame(staged, '1.2.0') && !isStagedReleaseFrame(wrongPlane, '1.2.0') && !isStagedReleaseFrame(wrongVersion, '1.2.0') && !isStagedReleaseFrame(wrongCommit, '1.2.0') && !isStagedReleaseFrame(wrongVsix, '1.2.0') && !isStagedReleaseFrame(incomplete, '1.2.0');
  }],
  ['release-stage producer normalizes a correlated WIN readback into the composite staging shape', () => {
    const candidate = { component: 'extension', version: '1.2.0', commit: 'a'.repeat(40), vsixSha256: 'b'.repeat(64) };
    const payload = JSON.stringify({ schema: 'labview-benchmark-actor/release-stage@1', candidate });
    const staged = buildReleaseStage({ candidate, readback: { matched: true, expected: { type: 'DONE', task: 'stage-1.2.0' }, reply: { senderId: 'WIN', type: 'DONE', task: 'stage-1.2.0', payload } } });
    return isStagedReleaseFrame(staged, '1.2.0') && staged.candidate.commit === candidate.commit && staged.candidate.vsixSha256 === candidate.vsixSha256;
  }],
  ['release status detects a merged release branch before the later ext-v tag exists', () => isReleaseMergedToMain('1.2.0', (ref, main) => ref === 'origin/release/1.2.0' && main === 'origin/main')],
  ['release status requires the release ancestry in develop before phase 13 is complete', () => {
    const backMerged = isReleaseBackMergedToDevelop('1.2.0', (ref, develop) => ref === 'origin/release/1.2.0' && develop === 'origin/develop');
    const publishedOnly = releaseStatus({ version: '1.2.0', probes: { branchExists: true, versionBumped: true, vsixBuilt: true, attestationReady: true, quorumSigned: true, staged: true, visualSigned: true, compositeSealed: true, agreementRecorded: true, mergedToMain: true, ghReleaseCut: true, published: true, publishedAndBackMerged: false } });
    return backMerged && publishedOnly.next?.key === 'publish-backmerge';
  }],
  ['gh calls name the canonical repository, never the one gh infers from git remotes (#59)', () => {
    const canonical = canonicalRepo();
    const fromGitUrl = canonicalRepo({ repository: { url: 'git+https://github.com/owner/name.git' } });
    let rejected = false;
    try { canonicalRepo({ repository: { url: 'https://gitlab.com/owner/name' } }); } catch { rejected = true; }
    const plan = releasePlan('1.2.0');
    const ghCommands = plan.phases.map((p) => p.command).filter((c) => /\bgh (workflow|pr|release|run) /.test(c));
    // Every gh process this tool or the composite assembler starts goes through ghRepoArgs, or through ghApiArgs
    // for a REST call (gh api takes no --repo flag).
    const unscoped = ['scripts/lba.mjs', 'reviewer-workstation/assemble-composite.mjs']
      .flatMap((file) => [...read(file).matchAll(/(?:execFileSync|spawnSync|spawn)\('gh',(?!\s*(?:ghRepoArgs|ghApiArgs)\()/g)].map(() => file));
    return canonical === 'svelderrainruiz/labview-benchmark-actor' && fromGitUrl === 'owner/name' && rejected
      && ghRepoArgs(['run', 'download', '42'], 'o/r').join(' ') === 'run download 42 --repo o/r'
      && ghApiArgs('releases', 'o/r').join(' ') === 'api repos/o/r/releases'
      && ghCommands.length >= 3 && ghCommands.every((c) => c.includes(`--repo ${canonical}`))
      && unscoped.length === 0;
  }],
  ['release-verify-published (#412) confirms a version present in the Marketplace query result', () => {
    const q = { results: [{ extensions: [{ publisher: { publisherName: 'pub' }, extensionName: 'ext', versions: [{ version: '1.2.0' }, { version: '1.1.1' }] }] }] };
    const r = assertPublished(q, { publisher: 'pub', name: 'ext', version: '1.2.0' });
    return r.ok === true && r.live === true && r.latest === '1.2.0';
  }],
  ['release-verify-published records only a matching successful Marketplace observation as resumable evidence', () => {
    const result = { ok: true, live: true, latest: '1.2.0', versions: ['1.2.0', '1.1.1'] };
    const sha = 'a'.repeat(64);
    const artifact = { ok: true, reviewedSha256: sha, marketplaceSha256: sha, githubReleaseSha256: sha };
    const receipt = buildMarketplaceVerificationReceipt({ extension: 'pub.ext', version: '1.2.0', result, artifact, verifiedAt: '2026-08-06T00:00:00.000Z' });
    const wrongVersion = { ...receipt, version: '1.2.1' };
    const noProof = buildMarketplaceVerificationReceipt({ extension: 'pub.ext', version: '1.2.0', result, verifiedAt: '2026-08-06T00:00:00.000Z' });
    const otherFile = { ...receipt, artifact: { ...receipt.artifact, marketplaceSha256: 'b'.repeat(64) } };
    return isMarketplaceVerificationReceipt(receipt, { extension: 'pub.ext', version: '1.2.0' })
      && !isMarketplaceVerificationReceipt(wrongVersion, { extension: 'pub.ext', version: '1.2.0' })
      && !isMarketplaceVerificationReceipt(noProof, { extension: 'pub.ext', version: '1.2.0' })
      && !isMarketplaceVerificationReceipt(otherFile, { extension: 'pub.ext', version: '1.2.0' });
  }],
  ['release-verify-published (#71) requires the Marketplace and GitHub Release VSIX to be the reviewed artifact', () => {
    const reviewed = 'c'.repeat(64);
    const agreement = { components: { extension: { releases: { '1.2.0': { visualReview: { verdict: { target: { vsixSha256: reviewed } } } } } } } };
    const check = (marketplaceSha256, githubReleaseSha256, version = '1.2.0') => assertShippedArtifact({ agreement, version, marketplaceSha256, githubReleaseSha256 });
    return check(reviewed, reviewed).ok === true
      && check('d'.repeat(64), reviewed).ok === false
      && check(reviewed, 'd'.repeat(64)).ok === false
      && check(reviewed, reviewed, '1.2.1').ok === false;
  }],
  ['release-verify-published (#71) reads a plain or gzip-wrapped VSIX download and rejects anything else', () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]);
    const plain = vsixBytesFromDownload(zip);
    const wrapped = vsixBytesFromDownload(gzipSync(zip));
    let rejected = false;
    try { vsixBytesFromDownload(Buffer.from('<html>not found</html>')); } catch { rejected = true; }
    return plain.equals(zip) && wrapped.equals(zip) && rejected
      && marketplaceVsixUrl({ publisher: 'pub', name: 'ext', version: '1.2.0' }).endsWith('/publishers/pub/vsextensions/ext/1.2.0/vspackage')
      && githubReleaseVsixUrl({ repositoryUrl: 'https://github.com/owner/ext.git', name: 'ext', version: '1.2.0' }) === 'https://github.com/owner/ext/releases/download/ext-v1.2.0/ext-1.2.0.vsix';
  }],
  ['release-verify-published (#412) fails closed on absent version / publisher mismatch / no extension', () => {
    const q = { results: [{ extensions: [{ publisher: { publisherName: 'pub' }, extensionName: 'ext', versions: [{ version: '1.1.1' }] }] }] };
    const absent = assertPublished(q, { publisher: 'pub', name: 'ext', version: '1.2.0' });
    const wrongPub = assertPublished(q, { publisher: 'other', name: 'ext', version: '1.1.1' });
    const noExt = assertPublished({ results: [{ extensions: [] }] }, { publisher: 'pub', name: 'ext', version: '1.1.1' });
    return absent.ok === false && absent.live === false && wrongPub.ok === false && noExt.ok === false;
  }],
  ['release-verify-published (#56) requires the live listing links to name the canonical repository', () => {
    const repositoryUrl = 'https://github.com/owner/ext';
    const listing = (links) => ({ results: [{ extensions: [{ publisher: { publisherName: 'pub' }, extensionName: 'ext', versions: [{
      version: '1.2.0',
      properties: Object.entries(links).map(([name, value]) => ({ key: `Microsoft.VisualStudio.Services.Links.${name}`, value })),
    }] }] }] });
    const good = {
      Support: `${repositoryUrl}/issues`, Source: `${repositoryUrl}.git`, GitHub: `${repositoryUrl}.git`,
      Learn: `${repositoryUrl}#readme`, Getstarted: `${repositoryUrl}.git`,
    };
    const expected = { version: '1.2.0', repositoryUrl, bugsUrl: `${repositoryUrl}/issues` };
    const ok = assertListingLinks(listing(good), expected);
    const retired = assertListingLinks(listing({ ...good, Support: 'https://github.com/old-owner/ext/issues' }), expected);
    const sibling = assertListingLinks(listing({ ...good, Source: 'https://github.com/owner/ext-fork.git' }), expected);
    const { Learn: _learn, ...withoutLearn } = good;
    const missing = assertListingLinks(listing(withoutLearn), expected);
    const otherVersion = assertListingLinks(listing(good), { ...expected, version: '1.2.1' });
    return ok.ok && !retired.ok && /Links\.Support/.test(retired.reason) && !sibling.ok && !missing.ok
      && /no Links\.Learn/.test(missing.reason) && !otherVersion.ok;
  }],
  ['release-cut-github (#412) verifyReleaseAssets passes a complete artifact set + names the tag', () => {
    const r = verifyReleaseAssets(['x/labview-benchmark-actor.vsix', 'x/labview-benchmark-actor.vsix.sigstore', 'x/extension-verdict.json'], { version: '1.2.0' });
    return r.ok === true && r.tag === 'ext-v1.2.0' && /\.vsix$/.test(r.vsix);
  }],
  ['release-cut-github (#412) fails closed on a missing vsix / sigstore / verdict; accepts a .pem+.sig bundle', () => {
    const noVsix = verifyReleaseAssets(['a.sigstore', 'x-verdict.json'], { version: '1.2.0' });
    const noSig = verifyReleaseAssets(['a.vsix', 'x-verdict.json'], { version: '1.2.0' });
    const noVerdict = verifyReleaseAssets(['a.vsix', 'a.sigstore'], { version: '1.2.0' });
    const pemSig = verifyReleaseAssets(['a.vsix', 'a.pem', 'a.sig', 'x-verdict.json'], { version: '1.2.0' });
    return noVsix.ok === false && noSig.ok === false && noVerdict.ok === false && pemSig.ok === true;
  }],
  ['release-cut-github (#412) cuts a draft with every asset and the attestation, checks the draft, publishes last', () => {
    const art = ['x/labview-benchmark-actor-1.2.0.vsix', 'x/labview-benchmark-actor-1.2.0.vsix.sigstore', 'x/reviewer-verdict-1.2.0.json'];
    const ok = cutPlan(art, { version: '1.2.0', attestation: '/home/op/lba-vm-share/attestation-1.2.0.json' });
    const none = cutPlan(art, { version: '1.2.0' });
    const other = cutPlan(art, { version: '1.2.0', attestation: '/home/op/lba-vm-share/attestation-1.1.9.json' });
    const create = ok.commands[0][1];
    const draft = { assets: [{ name: 'attestation-1.2.0.json', digest: 'sha256:' + 'a'.repeat(64) }] };
    const same = draftMatches(draft, ['/share/attestation-1.2.0.json'], () => 'a'.repeat(64));
    const moved = draftMatches(draft, ['/share/attestation-1.2.0.json'], () => 'b'.repeat(64));
    const missing = draftMatches(draft, ['/share/attestation-1.2.0.json', '/x/reviewer-verdict-1.2.0.json'], () => null);
    const copied = cutPlan([...art, 'x/attestation-1.2.0.json'], { version: '1.2.0', attestation: '/home/op/lba-vm-share/attestation-1.2.0.json' });
    const own = publishedIsDraft({ id: 7, draft: false }, { id: 7, draft: true });
    const beside = publishedIsDraft({ id: 8, draft: false }, { id: 7, draft: true });
    const unpublished = publishedIsDraft({ id: 7, draft: true }, { id: 7, draft: true });
    return ok.ok === true && ok.assets.length === 4 && ok.assets[0].endsWith('attestation-1.2.0.json')
      && copied.assets.length === 4 && copied.assets.filter((a) => a.endsWith('attestation-1.2.0.json')).length === 1
      && own.ok === true && beside.ok === false && beside.reasons[0].includes('release 8') && unpublished.ok === false
      && create.includes('--draft') && create.includes('--verify-tag') && create.includes('--target')
    && create[create.indexOf('--target') + 1] === 'main' && create.includes(ok.assets[0])
      && ok.commands[2][1].join(' ') === 'release edit ext-v1.2.0 --draft=false'
      && none.ok === false && other.ok === false
      && same.ok === true && moved.ok === false && missing.ok === false;
  }],
  ['release-cut-github: the approval section is written from the approval comment and fails closed (runbook, Approval of every deployment)', () => {
    const sha256 = 'a'.repeat(64);
    const line = `VERDICT: APPROVE commit ${'b'.repeat(40)} package sha256 ${sha256} destination GitHub release ext-v1.2.0`;
    const body = `## approval\n\n\`\`\`\njudge-deploy: measured lines\n${line}\n\`\`\``;
    const url = 'https://example.com/o/r/pull/7#issuecomment-1';
    const approved = { body, url, tag: 'ext-v1.2.0', tagCommit: 'c'.repeat(40), sha256, mergeBase: 'b'.repeat(40) };
    const ok = approvalSection(approved);
    const atTag = approvalSection({ ...approved, tagCommit: 'b'.repeat(40) });
    const unrelated = approvalSection({ ...approved, mergeBase: 'e'.repeat(40) });
    const noMergeBase = approvalSection({ ...approved, mergeBase: undefined });
    const otherPackage = approvalSection({ ...approved, sha256: 'd'.repeat(64) });
    const otherTag = approvalSection({ ...approved, tag: 'ext-v1.2.1' });
    const refused = approvalSection({ ...approved, body: body.replace('VERDICT: APPROVE', 'VERDICT: REFUSE') });
    const marketplace = approvalSection({ ...approved, body: body.replace('destination GitHub release ext-v1.2.0', 'destination VS Code Marketplace publication of ext-v1.2.0') });
    const noCommit = approvalSection({ ...approved, body: line.replace('b'.repeat(40), 'b'.repeat(39)) });
    return ok.ok === true && ok.commit === 'b'.repeat(40) && atTag.ok === true && unrelated.ok === false && noMergeBase.ok === false
      && ok.section.includes(APPROVAL_STATEMENT) && ok.section.includes(sha256) && ok.section.includes(url)
      && ok.section.includes('The agent signed, the local judge judged') && ok.section.includes('no person reviewed the panels')
      && unrelated.reasons.some((reason) => /neither the tag's commit/.test(reason))
      && otherPackage.ok === false && otherTag.ok === false && marketplace.ok === false && refused.ok === false
      && noCommit.ok === false && noCommit.reasons.some((reason) => /no 40-character commit/.test(reason));
  }],
  ['signing-status binds the QUORUM sign-off to the VM when the enrolled key lives there (#414), key never read', () => {
    const enrolled = readReviewerAllowlist()['reviewer@vi-tech.nl'];
    const presentedPublicKey = enrolledReviewerPublicKeys(enrolled, { version: '1.2.0', purpose: 'quorum' })[0];
    const s = signingStatus({ reviewerId: 'reviewer@vi-tech.nl', reviewerKeyPath: 'C:\\lba-review\\reviewer-vitech.pem', keyExists: true, station: STATIONS.VM, enrolledPublicKey: enrolled, presentedPublicKey, version: '1.2.0' });
    // ok, quorum command runs IN the VM (cmd /c from the repo clone), visual uses render-verdict.sh, and the
    // committed private-key PATH is echoed but never its material.
    return s.ok && s.station === STATIONS.VM && /cmd \/c .*sign-release-quorum\.mjs/.test(s.commands.quorum)
      && /render-verdict\.sh/.test(s.commands.visual) && s.commands.quorum.includes('reviewer-vitech.pem') && !/PRIVATE KEY/.test(s.commands.quorum);
  }],
  ['signing-status binds the QUORUM sign-off to the HOST (plain CLI, no cmd /c) when the key is host-resident (#414)', () => {
    const enrolled = readReviewerAllowlist()['reviewer@vi-tech.nl'];
    const presentedPublicKey = enrolledReviewerPublicKeys(enrolled, { version: '1.2.0', purpose: 'quorum' })[0];
    const s = signingStatus({ reviewerId: 'reviewer@vi-tech.nl', reviewerKeyPath: '/home/rev/enrolled.pem', keyExists: true, station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey, version: '1.2.0' });
    return s.ok && s.station === STATIONS.HOST && /^node reviewer-workstation\/sign-release-quorum\.mjs/.test(s.commands.quorum) && !/cmd \/c/.test(s.commands.quorum);
  }],
  ['signing-status fails closed on a missing key, an unenrolled reviewer, a public-key mismatch, and an unknown station (#414)', () => {
    const enrolled = readReviewerAllowlist()['reviewer@vi-tech.nl'];
    const missing = signingStatus({ reviewerId: 'reviewer@vi-tech.nl', reviewerKeyPath: 'C:\\lba-review\\reviewer-vitech.pem', keyExists: false, station: STATIONS.VM, enrolledPublicKey: enrolled, version: '1.2.0' });
    const unenrolled = signingStatus({ reviewerId: 'stranger@example.com', reviewerKeyPath: '/k.pem', keyExists: true, station: STATIONS.HOST, enrolledPublicKey: null });
    const mismatch = signingStatus({ reviewerId: 'reviewer@vi-tech.nl', reviewerKeyPath: '/k.pem', keyExists: true, station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: '-----BEGIN PUBLIC KEY-----\nDEADBEEF\n-----END PUBLIC KEY-----\n', version: '1.2.0' });
    const unknown = signingStatus({ station: STATIONS.UNKNOWN });
    return missing.ok === false && /not found/.test(missing.problems.join())
      && unenrolled.ok === false && /no quorum key enrolled/.test(unenrolled.problems.join())
      && mismatch.ok === false && mismatch.keyMatch === 'mismatch'
      && unknown.ok === false && /could not locate the signing station/.test(unknown.problems.join());
  }],
  ['signing-status confirms a public-key MATCH clears + reports enrolled (#414)', () => {
    const enrolled = readReviewerAllowlist()['reviewer@vi-tech.nl'];
    const selected = Array.isArray(enrolled) ? enrolled.at(-1) : enrolled;
    const presented = typeof selected === 'string' ? selected : selected.publicKeyPem;
    const selectedVersion = typeof selected === 'string' ? '1.2.0' : selected.validFrom;
    const s = signingStatus({ reviewerId: 'reviewer@vi-tech.nl', reviewerKeyPath: '/k.pem', keyExists: true, station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: presented, version: selectedVersion });
    return s.ok && s.enrolled === true && s.keyMatch === 'match';
  }],
  ['signing-status selects only the requested version and purpose key (#414)', () => {
    const quorum = '-----BEGIN PUBLIC KEY-----\nQUORUM\n-----END PUBLIC KEY-----\n';
    const visual = '-----BEGIN PUBLIC KEY-----\nVISUAL\n-----END PUBLIC KEY-----\n';
    const enrolled = [
      { publicKeyPem: visual, validFrom: '2.0.0', validThrough: '2.0.0', purposes: ['visual'] },
      { publicKeyPem: quorum, validFrom: '2.0.0', validThrough: '2.0.0', purposes: ['quorum'] },
    ];
    const good = signingStatus({
      reviewerId: 'reviewer@example.com', reviewerKeyPath: '/q.pem', keyExists: true,
      station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: quorum, version: '2.0.0',
    });
    const wrongPurpose = signingStatus({
      reviewerId: 'reviewer@example.com', reviewerKeyPath: '/v.pem', keyExists: true,
      station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: visual, version: '2.0.0',
    });
    const visualGood = signingStatus({
      reviewerId: 'reviewer@example.com', reviewerKeyPath: '/v.pem', keyExists: true,
      station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: visual, version: '2.0.0', purpose: 'visual',
    });
    const outOfRange = signingStatus({
      reviewerId: 'reviewer@example.com', reviewerKeyPath: '/q.pem', keyExists: true,
      station: STATIONS.HOST, enrolledPublicKey: enrolled, presentedPublicKey: quorum, version: '2.0.1',
    });
    const unverified = signingStatus({
      reviewerId: 'reviewer@example.com', reviewerKeyPath: '/q.pem', keyExists: true,
      station: STATIONS.HOST, enrolledPublicKey: enrolled, version: '2.0.0',
    });
    return good.ok && good.keyMatch === 'match'
      && !wrongPurpose.ok && wrongPurpose.keyMatch === 'mismatch'
      && visualGood.ok && visualGood.keyMatch === 'match' && visualGood.purpose === 'visual'
      && !outOfRange.ok && /no quorum key enrolled/.test(outOfRange.problems.join())
      && !unverified.ok && /public identity/.test(unverified.problems.join());
  }],
  ['signing-station discovery derives the host key public identity without exposing private material (#414)', () => {
    const root = join(repoRoot, '.lba', 'selftest-signing-key');
    mkdirSync(root, { recursive: true });
    const key = join(root, 'private.pem');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    try {
      const discovered = discoverSigningStation({
        env: { LBA_REVIEWER_ID: 'reviewer@example.com', LBA_REVIEWER_KEY: key },
      });
      return discovered.station === STATIONS.HOST
        && discovered.keyExists
        && /BEGIN PUBLIC KEY/.test(discovered.presentedPublicKey)
        && !/PRIVATE KEY/.test(discovered.presentedPublicKey);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }],
  ['signing-station discovery derives the VM key public identity through the guest runtime (#414)', () => {
    const publicKey = '-----BEGIN PUBLIC KEY-----\nVM-PUBLIC\n-----END PUBLIC KEY-----\n';
    const discovered = discoverSigningStation({
      env: { LBA_VM_PASS: 'test', LBA_VM_NAME: 'actor', LBA_VM_USER: 'vagrant' },
      run: (_file, args) => {
        const command = String(args.at(-1));
        if (command.includes('ELECTRON_RUN_AS_NODE')) {
          if (!command.includes('if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0)')) {
            throw new Error('guest derivation must tolerate an unset GUI-process LASTEXITCODE');
          }
          return publicKey;
        }
        if (command.includes('Get-Content -LiteralPath')) {
          return JSON.stringify({
            'labviewBenchmarkActor.reviewerId': 'reviewer@example.com',
            'labviewBenchmarkActor.reviewerKeyPath': 'C:\\lba-review\\reviewer.pem',
          });
        }
        if (command.includes('Test-Path -LiteralPath')) return 'YES';
        throw new Error(`unexpected guest command: ${command}`);
      },
    });
    return discovered.station === STATIONS.VM
      && discovered.keyExists
      && discovered.presentedPublicKey === publicKey.trim();
  }],
  ['capacity-weighted partition splits a task set disjointly, covers it, and honours weight', () => {
    // rg-free (CI runners have no ripgrep): a synthetic task set exercises the pure partitioner.
    const tasks = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const shards = capacityWeightedPartition(tasks, [{ weight: 3 }, { weight: 1 }]);
    const covered = new Set(shards.flat()).size === tasks.length && shards.reduce((a, s) => a + s.length, 0) === tasks.length;
    return covered && shards.length === 2 && shards[0].length > shards[1].length; // higher weight -> more tasks
  }],
  ['host capabilities always include node (labview iff LabVIEWCLI present)', () => hostCapabilities().includes('node')],
  ['first-win onboarding flow: every step realization resolves on disk (LBA-REQ-033)', () => analyzeFlow((rel) => existsSync(join(repoRoot, rel))).allResolved],
  ['mesh-run driver chains ingest + corroborate over the committed dispatch + returned-demo (LBA-REQ-091/092)', () => {
    const dispatch = JSON.parse(read('experiments/mesh-fulfillment/mesh-run-dispatch-request.json'));
    const returned = readReturned(join(repoRoot, 'experiments/mesh-fulfillment/returned-demo'));
    const r = driveMeshRun({ dispatch, returned });
    return r.ok && r.report.planes.join(',') === 'LINUX,WIN' && r.report.corroboration.crossPlane && r.comparison !== null;
  }],
  ['mesh-run driver corroborates the REAL live N=2 run (n2-live-run: LINUX vbox-vnc 1866ms + WIN vbox-sdk 6919ms, identity-bound)', () => {
    const dispatch = JSON.parse(read('experiments/mesh-fulfillment/n2-live-run/dispatch.json'));
    const returned = readReturned(join(repoRoot, 'experiments/mesh-fulfillment/n2-live-run/returned'));
    const r = driveMeshRun({ dispatch, returned });
    return r.ok && r.report.planes.join(',') === 'LINUX,WIN' && r.report.corroboration.allPass && r.report.corroboration.identityBound && r.comparison !== null;
  }],
  ['assembleLiveN2 wraps the two committed real plane trends into a cross-plane corroborated report (identity-bound, all PASS)', () => {
    const lin = JSON.parse(read('experiments/mesh-fulfillment/n2-live-run/returned/linux.json')).receipt;
    const win = JSON.parse(read('experiments/mesh-fulfillment/n2-live-run/returned/win.json')).receipt;
    const r = assembleLiveN2({ linuxTrend: lin, winTrend: win, dispatchId: 'selftest-live-n2' });
    return r.ok && r.report.planes.join(',') === 'LINUX,WIN' && r.report.corroboration.allPass && r.report.corroboration.identityBound && r.comparison !== null;
  }],
  ['mesh-run driver corroborates the REAL live N=3 run (n3-live-run: 2 LINUX actors clone-01+clone-02 + WIN actor -> quorum)', () => {
    const dispatch = JSON.parse(read('experiments/mesh-fulfillment/n3-live-run/dispatch.json'));
    const returned = readReturned(join(repoRoot, 'experiments/mesh-fulfillment/n3-live-run/returned'));
    const r = driveMeshRun({ dispatch, returned });
    return r.ok && r.report.planes.join(',') === 'LINUX,WIN' && r.report.corroboration.allPass && r.report.corroboration.identityBound
      && r.report.corroboration.quorum.perPlane.LINUX.count === 2 && r.comparison !== null;
  }],
  ['assembleLiveN2 accepts a multi-actor LINUX roster (quorum N>2) from the committed n3 trends', () => {
    const c01 = JSON.parse(read('experiments/mesh-fulfillment/n3-live-run/returned/linux-clone01.json')).receipt;
    const c02 = JSON.parse(read('experiments/mesh-fulfillment/n3-live-run/returned/linux-clone02.json')).receipt;
    const win = JSON.parse(read('experiments/mesh-fulfillment/n3-live-run/returned/win-actor.json')).receipt;
    const r = assembleLiveN2({ linuxActors: [{ actorId: 'clone-01', trend: c01 }, { actorId: 'clone-02', trend: c02 }], winActors: [{ actorId: 'actor', trend: win }], dispatchId: 'selftest-live-n3-roster' });
    return r.ok && r.report.corroboration.quorum.perPlane.LINUX.count === 2 && r.report.corroboration.allPass && r.comparison !== null;
  }],
];
function runSelftest() {
  let passed = 0;
  for (const [name, fn] of SELFTEST) {
    let ok = false;
    try { ok = !!fn(); } catch (e) { ok = false; console.log(`  ERR   ${name}: ${e.message}`); }
    if (ok) { console.log(`  PASS  ${name}`); passed += 1; } else { console.log(`  FAIL  ${name}`); }
  }
  console.log(`\nlba selftest (iteration ${ITERATION}): ${passed}/${SELFTEST.length} checks passed`);
  if (passed !== SELFTEST.length) process.exit(1);
}

// ---- CLI ----------------------------------------------------------------------------------------
const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(`lba — agent governance + verification helper (iteration ${ITERATION})\n\nsubcommands:`);
    for (const [name, c] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(14)} ${c.desc}`);
    process.exit(cmd ? 0 : 2);
  }
  const c = COMMANDS[cmd];
  if (!c) { console.error(`unknown subcommand: ${cmd} (try: lba help)`); process.exit(2); }
  await c.run(args);
}
