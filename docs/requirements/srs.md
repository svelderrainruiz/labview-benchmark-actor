# labview-benchmark-actor — Software Requirements Specification

> Standards baseline: `repo-standards-review` v0.15.0. Requirements follow
> ISO/IEC/IEEE 29148 §5 (requirement quality: verifiable, unambiguous,
> traceable). Requirement IDs are `LBA-REQ-NNN`; acceptance criteria are cited
> by position as `LBA-REQ-NNN.M`.

## Introduction

`labview-benchmark-actor` is a VS Code extension that extracts the hooking and
agentic infrastructure from `vi-history-suite` into a standalone, installable
package for **benchmarking**. It is installed on a **Codespace** or a **Vagrant
golden VM**, drives benchmark runs through its agentic infrastructure, and
presents results through a **time-cursor benchmark viewer**. Multiple Vagrant
VMs coordinate over a **TCP/UDP bus** rather than a GitHub Discussion.

Assumptions and constraints are marked as such; everything else is a normative
requirement. This is planning material — no implementation is claimed.

**System and software requirements:** this SRS holds the extension's software
requirements. What the system around the extension shall do (the host's RAM and
drives, ffmpeg, and the tools that read a capture) is in the
[System Requirements Specification](./syrs.md). Its `LBA-SYS-REQ` rows name, in
their CodeRef, the `LBA-REQ` rows that they allocate; LBA-REQ-108 to LBA-REQ-113
and LBA-REQ-118 to LBA-REQ-121 are allocated from it. Older rows that still state system-level obligations move
there under labview-benchmark-actor-plugins/labview-benchmark-actor#6.

**Absorbed model (self-owned):** captured pictures are stored via the **mprr**
ring-buffer model — its bounded-RAM dual-packet ring buffer (dual-packet policy
from mprr ADR-0024) and frozen TDMS-compatible `1.0` replay transport — inside each
VM cleanroom. This model is **absorbed in-repo as dependency-free mirrors** under
`experiments/mprr-ring/`; labview-benchmark-actor owns it and does not track the
external `svelderrainruiz/mprr` repository. The `mprr` name is retained for the local
model (see LBA-REQ-009, ADR-0005, ADR-0009).

The coordination bus carries **inter-actor communication only** (the
GitHub-Discussion replacement); run data never crosses it. Agents do not compare
runs across VMs — each reviews its own previous runs, and the operator
concentrates runs onto the host for an ollama comparison layer (LBA-REQ-010,
ADR-0006).

---

## Requirements (governed register)

### Release 3.1.0 ID reservations (not requirement definitions)

Epic [#202](https://github.com/svelderrainruiz/labview-benchmark-actor/issues/202)
reserves these IDs for their owning feature PRs. Their normative statements
and RTM rows are not introduced by the partial collector slice. LBA-REQ-141
therefore follows the existing reservation range without renumbering it.

| Reserved ID | Owning issue | Area |
| --- | --- | --- |
| LBA-REQ-131 | #204 | Preview, confirmation and identity |
| LBA-REQ-132 | #204 | Fingerprint and deduplication |
| LBA-REQ-133 | #204 | Public evidence safeguards |
| LBA-REQ-134 | #205 | Findings drafts |
| LBA-REQ-135 | #206 | Pinned step catalogue |
| LBA-REQ-136 | #206 | Guided runner |
| LBA-REQ-137 | #207 | Manual capture and step markers |
| LBA-REQ-138 | #208 | Procedure reports and failed-step issues |
| LBA-REQ-139 | #209 | Actor-framework benchmarks |
| LBA-REQ-140 | #210 | Linux CE environment |

Per the `repo-standards-review` requirement directive (ISO/IEC/IEEE 29148:2018
§5.2.5 Singular), each requirement is a single-`shall` row with a measurable Fit
Criterion and a Verification method, validated by
`scripts/requirements_quality_check.py`. The `### LBA-REQ-NNN` sections below
elaborate acceptance detail. Rows are migrated into this governed register
progressively.

| ID | Requirement | Rationale | Fit Criterion | Verification |
| --- | --- | --- | --- | --- |
| LBA-REQ-017 | The system shall record every LabVIEW authoring-lane dependency as a version-pinned entry in a governed dependency manifest. | The authoring lane (`labview_assistant` + its DQMH dependency + the `.vipb` VI-Package build) must build reproducibly on the Windows clean room, which requires every dependency pinned to a concrete, verifiable version rather than a floating reference. | `experiments/labview-authoring/dep-manifest.json` records each authoring dependency with a `pinStatus` of `resolved` (a concrete git SHA, pip version, or vipc) or `tbd-*`, and the verifier rejects a bad schema, a malformed SHA, an unknown plane, a missing python bitness, a bad `pinStatus`, or a `resolved` entry with an empty version. | Run `node experiments/labview-authoring/verify-dep-manifest.mjs` and `verify-dep-manifest.selftest.mjs`; both gated in `verify-local-gates`. |
| LBA-REQ-018 | The system shall delegate a validated uplift task to a capability-matched cleanroom AI provider over the coordination bus. | Uplift and documentation-drafting work runs where the licensed tooling and capability differentiation live (cleanroom actors running Ollama / Copilot CLI / Codex), so the host observes each cleanroom's gated outcome over the existing `lbabus` transport rather than hosting providers centrally. | `delegateUplift` validates an `lba-uplift-task@v1` spec, drives the provider through a provider-agnostic adapter seam, applies a deterministic acceptance gate (pass and fail), and writes an `lba-uplift-delegation-receipt@v1` announced as an ADR-0003 `DONE` frame; the registry routes a `CLAIM` only to a live capability-matched worker; the worker pool bounds concurrency; each uplift domain (coverage-lift, evidence, risky-test, VIPM credential + routing) gates fail-closed — all proven offline via the mock adapter. | Run the provider-delegation verify suite (`verify-provider-delegation`, `verify-registry`, `verify-claim-tasking`, `verify-worker-pool`, `verify-quality-gate`, `verify-vipm-routing`, `verify-vipm-gate`, `verify-coverage-lift`, `verify-evidence`, `verify-risky-test`); gated in `verify-local-gates`. |
| LBA-REQ-019 | The system shall expose the benchmark actor's tools to a coding agent through a Model Context Protocol server. | Coding agents consume tooling through MCP, and the actor already holds value an agent wants (host capabilities, the deterministic mprr benchmark series, and the `lbabus` coordination bus), so a standard MCP surface lets an agent discover and call them directly rather than through bespoke VS Code commands. | The compiled JSON-RPC 2.0 handler answers `initialize` / `tools/list` / `tools/call` over newline-delimited stdio, publishes exactly four tools (`get_host_capabilities`, `get_benchmark_series`, `poll_coordination_bus`, `post_coordination_note`), returns `-32601` / `-32602` for an unknown method / tool, and degrades a missing `lbabus` to a soft `isError` rather than a transport crash; the definition provider registers under the same id the manifest contributes; and `docs/mcp-tools.md` matches the published registry. | Run `npm test` (compiles, then runs `test/mcp-server.mjs` -- pure-core, activation, and stdio legs -- and `scripts/mcpToolDoc.mjs --check docs/mcp-tools.md`). |
| LBA-REQ-020 | The system shall block a component release from publishing until both the WIN and LINUX planes have recorded an agreed sign-off for that exact component version. | A shared release (the `collab-cli` bus binary or the VS Code extension `.vsix`) is co-owned by both planes, so letting either plane publish unilaterally would ship an unreviewed change; each component's release workflow therefore fails closed until both planes commit an explicit `agreed:true` sign-off for the exact version. | `verify-release-agreement.mjs` reads `tools/release-governance/release-agreement.json` (`release-agreement@v2`) and exits 0 only when every required plane (WIN, LINUX) records `agreed:true` for the `<component, version>`, exits 1 fail-closed on a missing / withheld / unparseable sign-off, and exits 2 on a usage error; `extension-release.yml` runs it before its publish job. | Run `node tools/release-governance/verify-release-agreement.mjs <version>` (and `--component extension <version>`); each release workflow gates its publish job on the gate's exit 0. |
| LBA-REQ-021 | The system shall reject any governed test file that does not correspond to at least one requirement in the traceability register. | A test that maps to no requirement is either an untraceable capability or dead weight; enforcing the test-to-requirement correspondence as a fail-closed gate keeps the 29119 test suite tied to the 29148 requirements and seeds the ISO/IEC/IEEE 42010 correspondence graph (ADR-0013) that later rules extend. | `verify-correspondences.mjs` enumerates the governed test set (`test/*.mjs`, `experiments/**/verify-*.mjs`, `*.selftest.mjs`, `*.playwright.{mjs,cjs}`, `playwright/*.mjs`, `tools/**/verify-*`) from the working tree and exits 1 listing any file absent from every RTM CodeRef (rule TR-1); it also enforces the ADR-to-requirement (AD-1) and requirement-to-view (VW-1) correspondence rules fail-closed after the ADR-0013 register reconciliation. | Run `node experiments/reqs-coverage/verify-correspondences.mjs`; gated in `verify-local-gates`. |
| LBA-REQ-022 | The system shall generate the requirement traceability matrix from the governed requirement, test, and decision sources. | Hand-maintaining the requirement-to-view-to-decision-to-test cross-references invites drift, so deriving one matrix from the canonical SRS, RTM, architecture description, and ADR register keeps the traceability view honest and current by construction (ADR-0013 correspondence graph, Stage 3). | `generate-traceability.mjs` reads the requirement ids and titles from `docs/requirements/srs.md`, the status / TestID / CodeRef count from `docs/requirements/rtm.csv`, the addressing architecture view from `docs/architecture/overview.md`, and the decisions from the ADR index, then writes `docs/requirements/traceability-matrix.md`; `--check` exits non-zero when the committed matrix is stale. | Run `node experiments/reqs-coverage/generate-traceability.mjs --check`; gated by `traceability-matrix-current` in `verify-local-gates`. |
| LBA-REQ-023 | The system shall gate each governed component release on an on-demand corroboration quorum in which a majority of independent witnesses across distinct environments agree on the release's deterministic anchors. | A single cleanroom is an unwitnessed single point of trust; requiring a majority of independent, distinct-environment witnesses to agree on the deterministic anchors raises release confidence and makes a drifted or forged witness detectable as a quorum divergence rather than a silent pass. | The Actor Corroboration Grid (ADR-0014) collects a signed receipt bundle from at least two of three heterogeneous witnesses (Codespace-Linux, VirtualBox-Linux, Windows) and passes only when a majority agree on the OS-independent anchors (viewer `seriesHash`, `lbabus` version + `sourceCommit`, gate-suite `verdict`); a sub-majority blocks the release and opens a divergence issue. | The Actor Corroboration Grid end-to-end gate (`experiments/acg-grid/grid.mjs`) composes every sub-engine -- independence + quorum + attestation + mesh + human sign-off -- into one release decision (self-test 6/6, gated by `acg-grid-e2e`); the real {codespace, host} grid corroborates through every machine stage, held only at the human sign-off (`acg-grid-run-live`). |
| LBA-REQ-024 | The system shall pass the release corroboration quorum only when a majority of participating witnesses agree on their applicable OS-independent anchors and the graded anchor-agreement fraction meets the configured threshold. | A single witness is an unwitnessed point of trust; grading agreement across a majority of heterogeneous witnesses tolerates one outage while still requiring genuine cross-environment corroboration (ADR-0015). | The quorum verdict is the fraction `matched / applicable` anchor dimensions under the tiered model; it passes on a >=2-of-3 majority meeting the threshold, and a sub-majority or below-threshold result blocks the release and opens a divergence issue naming the dissenting witness and anchor. | Run `node experiments/acg-quorum/compare-witnesses.selftest.mjs` (7/7) and `node experiments/acg-quorum/assemble-witness.selftest.mjs` (9/9); the tiered-anchor graded-majority compare and the fail-closed witness-bundle assembler that feeds it are gated by `acg-quorum-compare-witnesses` and `acg-quorum-assemble-witness` in `verify-local-gates`; a real codespace+host grid corroborates in committed evidence, re-derived by `acg-quorum-live-corroboration`. |
| LBA-REQ-025 | The system shall block consumption of a release artifact until its corroboration attestation chain verifies. | An unattested or tampered artifact must not be installed on the strength of a verdict alone; verifying the signed chain before consumption closes that gap (ADR-0016). | Each witness signs its receipt bundle (sigstore keyless where an OIDC identity exists, an enrolled key otherwise); the aggregated verdict, the release artifacts, and the human sign-off are attested and stored on the Release, in the repo, in a transparency log, and on the mesh ledger; a standalone verify tool and the reviewer-workstation install both verify the chain before install. | The verify-before-consume engine (`experiments/acg-provenance/attest.mjs`, self-test 10/10) is delivered, and the real enrolled-key chain is proven on the live grid -- the codespace and host each signed their own bundle, and verify-before-consume yields consume:true, re-derived by `acg-provenance-verify-before-consume`; the reviewer-workstation verify-before-install (LBA-REQ-031), the offline Merkle transparency log, and the mesh ledger have since shipped, and the sigstore-keyless + public-rekor tier is wired in `.github/workflows/acg-keyless-attest.yml` (cosign keyless sign-blob under an Actions OIDC identity, gated by `acg-keyless-attest-workflow-wired`); the provenance is now stored on the immutable prerelease `acg-attest-v0.0.2` (keyless-signed `.sigstore` bundle attached at creation; run 30703064254 -> public rekor logIndex 2312189991), completing all four storage locations. |
| LBA-REQ-026 | The system shall reject a corroboration quorum whose witnesses do not span distinct enrolled OS-planes. | N identical nodes -- and even N distinct contexts on the SAME OS -- are not N independent witnesses; a plane is the OS the extension runs in, so requiring distinct OS-planes (windows AND linux) prevents forging agreement with same-substrate witnesses (ADR-0068 corrects ADR-0017). | A valid quorum spans distinct enrolled OS-planes; a non-enrolled witness or one that duplicates an already-counted plane (same OS) does not count toward the majority, and each counted witness's identity is recorded in the provenance. | The witness-independence engine (`experiments/acg-independence/independence.mjs`, self-test 8/8) counts a witness only if its OS-plane is enrolled, its identity is recorded, and it does not duplicate an already-counted plane; gated by `acg-independence-quorum`, and the committed live grid is single-plane (linux) so the engine correctly WITHHOLDS corroboration, re-derived by `acg-independence-live` (cross-plane pending a windows witness). |
| LBA-REQ-027 | The system shall block a corroborated release from publishing until a recorded human sign-off accompanies the machine quorum verdict. | Machine corroboration establishes reproducibility, but a human still judges whether the result looks correct; requiring a recorded sign-off alongside the quorum keeps that judgment explicit and un-skippable (ADR-0018). | The human visual gate runs on either the Windows reviewer VM or a zero-install Linux browser codespace; a release publishes only when the machine quorum passes and the signed human sign-off is recorded, and the sign-off does not substitute for the quorum. | The sign-off gate (`experiments/acg-reviewer/sign-off.mjs`, self-test 10/10) blocks publish until a recorded, enrolled, approving Ed25519 human sign-off (from either station) accompanies the exact passing machine-quorum verdict; gated by `acg-reviewer-sign-off`, with the real corroborated release shown BLOCKED pending sign-off (`acg-reviewer-release-decision`). |
| LBA-REQ-028 | The system shall beacon each witness's corroboration verdict over the lbabus coordination mesh. | Verdicts already travel the bus via the gate-suite beacon, so collecting each witness's outcome over the existing mesh gives a live, distributed view without a new transport (ADR-0019). | Each witness joins the lbabus mesh and beacons its verdict (reusing the gate-suite verdict beacon and the mesh topology); a mesh ledger records the beaconed verdicts and feeds the provenance store. | The mesh verdict beacon (`experiments/acg-mesh/verdict-beacon.mjs`, self-test 8/8 incl. a real bus-msg@1 wire round-trip) builds a comms-only verdict NOTE + a tamper-evident MeshLedger and resolves beaconed witnesses to the quorum; gated by `acg-mesh-verdict-beacon`, with the live loopback proof (real {codespace, host} verdicts beaconed over 127.0.0.1 TCP -> ledger -> quorum pass) re-derived by `acg-mesh-loopback-evidence`. |
| LBA-REQ-029 | The system shall expose the corroboration grid's operations to agents through the Model Context Protocol tool surface. | Agents already consume actor tools through the MCP server (ADR-0012), so exposing the grid's operations on the same surface lets an agent orchestrate corroboration directly rather than through bespoke commands (ADR-0020). | The ADR-0012 MCP surface gains grid tools (`spin_up_witness`, `run_quorum`, `get_confidence`, `verify_attestation`, `teardown`); the surface is designed now and implemented in a later phase. | The ACG MCP surface (`experiments/acg-mcp/grid-tools.mjs` + `server.mjs`) exposes the grid tools over the same dependency-free JSON-RPC 2.0 contract as the ADR-0012 server; run_quorum/get_confidence/verify_attestation/check_independence/assemble_witness compose the engines, `verify_inclusion`/`verify_before_install` verify transparency-log inclusion (ADR-0022), and spin_up_witness/teardown return provisioning plans. Self-test 13/13 incl. a spawned stdio round-trip (initialize/tools/list/tools/call), gated by `acg-mcp-grid-surface`. |
| LBA-REQ-030 | The system shall require every non-release pull request to target the develop integration branch. | GitFlow makes develop the integration branch (ADR-0010), but stale main-based pull requests (#211 / #215 / #217) dumped integration content onto the release branch because no rule stated where feature work targets; codifying the base-branch rule prevents that class of error (ADR-0021). | Every non-release pull request targets develop; main receives only release/hotfix merges via a no-fast-forward merge; a pull request found on the wrong base is re-targeted or closed rather than merged. | The base-branch guard (`experiments/acg-governance/pr-base-branch-guard.mjs`, self-test 11/11) blocks any non-release head targeting main (develop and feature/authoring included), and the `.github/workflows/pr-base-branch-guard.yml` workflow enforces it on PRs targeting main; gated by `acg-governance-pr-base-branch` and `acg-governance-pr-base-branch-workflow-wired`. |
| LBA-REQ-031 | The system shall admit a component release for installation only after its corroboration attestation is proven included in the signed transparency log. | Provenance that lives only beside a verdict can be silently dropped or forged; recording each witness attestation in an append-only, Ed25519-signed Merkle transparency log makes an unattested or un-logged release refusable before install, with tamper-evident inclusion proofs (ADR-0022, extends ADR-0016). | Each witness attestation is a leaf in a signed Merkle log using RFC 6962 domain-separated hashing; the reviewer-workstation install plus a standalone verifier admit a release only when at least the quorum minimum of enrolled-witness attestations each carry an inclusion proof against the signed tree head; any missing or tampered proof blocks the install. | The transparency log `experiments/acg-transparency/transparency-log.mjs` (RFC 6962 inclusion + consistency + Ed25519 signed tree heads, self-test 26/26, gated by `acg-transparency-log`) records the real {codespace, host} attestations under one signed head (`acg-transparency-log-live`); the verifier `experiments/acg-transparency/verify-release-inclusion.mjs` admits the real bundle plus blocks a tampered one (`acg-transparency-verify-before-install`), wired fail-closed into `reviewer-workstation/provision.ps1` before the .vsix install (`acg-transparency-verify-before-install-wired`). |
| LBA-REQ-032 | The system shall calibrate a stress-ladder performance-signature curve from repeated per-rung benchmark signatures so an observed signature maps to an inferred stress level within the calibrated tolerance band. | The mesh-stress program re-verifies the maximum drop-free streaming ceiling under a stressed actor mesh (mesh-stress-signature@v1); calibrating each actor's 42-counter performance signature across a stress ladder turns raw per-actor counters into a monotone, separable, repeatable stress read for later ladder testing (design #272, builds on performance-counter-correlation@v2). | The signature extractor derives per-counter features (mean/std/percentiles/drift/periodicity) plus across-repeat stability (signature vs noise) plus MAD outliers plus cross-counter outlier co-occurrence from repeated runs; the calibration-curve fitter maps each per-rung signature to an expected value plus tolerance band, scores the monotone/separable/repeatable invariants, drops non-tracking features, and inverse-reads an observed signature to an inferred rung with a confidence; the stress orchestrator emits the monotone commanded ladder (per-actor VirtualBox throttle plus host/guest stress-ng) pinning each actor to a distinct level. | Run `node experiments/mesh-stress-signature/signatureExtractor.selftest.mjs` (5/5), `calibrationCurveFitter.selftest.mjs` (4/4), and `stressOrchestrator.selftest.mjs` (5/5); gated by `mesh-stress-signature-extractor` / `mesh-stress-signature-calibrator` / `mesh-stress-orchestrator` in `verify-local-gates`. |
| LBA-REQ-033 | The system shall provision a from-scratch Ubuntu 24.04 golden VM with activated LabVIEW 2026 Community Edition plus VIPM, confirming the activation with a headless probe VI before registering the VM as a mesh actor. | The single biggest gap is that a community member cannot yet get a reproducible LabVIEW benchmark environment from scratch; a one-command Ubuntu provisioner with functional activation confirmation and a locally-minted personal golden VM unlocks the Linux plane and community onboarding (ADR-0023, builds on the Windows golden box). | `lba init` provisions Ubuntu 24.04 Noble, installs `ni-labview-2026-community` plus `vipm` from the NI apt repo, and after the interactive activation a headless `LabVIEWCLI` `RunVI` probe emits an `activation-receipt@1` whose success gates minting the local golden VM plus its `mesh-actors.csv` registration; the confirmation is deterministically replayable offline from a committed receipt. | Proven: `lba init` (`scripts/lba.mjs`) composes the six First Win flow steps from their Proven slices; `firstWinOnboarding.mjs` gates that every step resolves to a committed realization and that activation was confirmed live on `lba-golden`. Run `node experiments/first-win/verify-first-win-onboarding.selftest.mjs` (7/7); gated by `first-win-onboarding`; tracked as T-033. |
| LBA-REQ-034 | The system shall keep the bounded ISO/IEC/IEEE 26514 information-for-users product set complete and command-covering, so a fail-closed gate blocks the build when a required user-information item is missing or a contributed command is undocumented. | The standards audit found user information was the repo's weakest, non-gated surface (a single user guide, no audience/task/navigation/reference), and non-gated conformance is where documentation drifts from the product; gating the bounded 26514 product set keeps user information current by construction (ADR-0024). | `verify-information-for-users.mjs` checks the 10 required items exist and are non-trivial, the command reference covers every `package.json` contributed command, the conformance boundary states a bounded product claim and disclaims full process conformance, and the navigation hub indexes the set; the self-test also proves an empty set fails closed. | Run `node experiments/information-for-users/verify-information-for-users.selftest.mjs` (2/2); gated by `information-for-users-26514` in `verify-local-gates`. |
| LBA-REQ-035 | The system shall generate the test report and configuration status-accounting record from the verification apparatus, so a fail-closed gate blocks the build when the committed record drifts from the gates, correspondence rules, requirements, and decisions it accounts for. | A deeper clause-level standards audit found the repo kept a test *plan* but no executed test *report* (ISO/IEC/IEEE 29119-3) and no *configuration status-accounting* record (ISO 10007); outcomes and controlled state were never governed information items. Generating them from the very apparatus CI enforces keeps them current by construction (ADR-0025). | `generate-test-report.mjs` derives the 29119-2 completion criteria, the fail-closed gate inventory, the correspondence rules, the coverage floors, and the requirement / ADR / test-item status accounting into `docs/testing/test-report.md`; `--check` fails closed on drift. | Run `node experiments/reqs-coverage/generate-test-report.selftest.mjs` (4/4); gated by `test-report-current` in `verify-local-gates`. |
| LBA-REQ-036 | The system shall keep the ISO/IEC/IEEE 15289 release procedure resolvable and invariant-complete, so a fail-closed gate blocks the build when the procedure cites a workflow or script that does not resolve or omits a required release invariant. | A deeper clause-level audit found the repo had a 12207 move/transition procedure but no *release* procedure information item; the signed, corroborated release flow was scattered across the CM plan's branch governance and the corroboration-grid requirements. A procedure that could silently cite a renamed workflow would mislead a releaser, so it is gated to stay resolvable by construction (ADR-0026). | `docs/release/release-procedure.md` gives the step-by-step signed, corroborated release; `verify-release-procedure.mjs` asserts every cited workflow/script/action path resolves and every required release invariant is named, failing closed otherwise. | Run `node experiments/release/verify-release-procedure.selftest.mjs` (3/3); gated by `release-procedure-references-resolve` in `verify-local-gates`. |
| LBA-REQ-037 | The system shall self-audit its five-lens standards posture at clause-evidence granularity, so a fail-closed gate blocks the build when any lens drops below its target score or a required information item, wired gate, or clause anchor is missing. | The standards audit's meta-finding (F4) was that non-gated conformance is where standards drift silently, and the coarse 25/25 was a point-in-time score rather than a continuously-verified guarantee. A generated, fail-closed self-audit that re-scores the repo against the repo-standards-review five-lens rubric on every change makes full compliance corroborated by construction (ADR-0027). | `verify-compliance-posture.mjs` encodes each lens's level-5 clause-evidence (real information items + wired gates + clause anchors) and scores REQ/ARCH/TEST/CM/DOC into `docs/compliance/compliance-posture.md`; `--check` fails closed below 25/25 or on scorecard drift. | Run `node experiments/compliance/verify-compliance-posture.selftest.mjs` (4/4); gated by `continuous-compliance-self-audit` in `verify-local-gates`. |
| LBA-REQ-038 | The system shall confirm LabVIEW activation with a headless known-answer probe VI, so a fail-closed gate refuses an install whose activation receipt does not show the probe executed and returned the known answer. | ADR-0023's onboarding hinges on confirming activation before minting a personal golden VM, and license-file parsing is brittle for Community Edition; a functional probe (`LabVIEWCLI RunVI` on the shipped `AddTwoNumbers.vi`) that must return the known answer is the robust signal and doubles as the benchmark-execution path. First delivered slice of the Planned LBA-REQ-033 umbrella, proven live on the reference host's activated LabVIEW 2026. | `probe-activation.sh` runs `LabVIEWCLI RunVI` headless (Xvfb) on the known-answer probe; `buildActivationReceipt.mjs` builds a deterministic `activation-receipt@1` (digest over verdict-bearing fields), and validation denies activation on a non-zero exit, wrong value, missing success line, or tampered receipt. The committed REAL capture replays offline in CI. | Run `node experiments/activation/buildActivationReceipt.selftest.mjs` (5/5); gated by `activation-receipt-confirms-activation` in `verify-local-gates`. |
| LBA-REQ-039 | The system shall register a golden VM as a mesh actor only after its activation receipt confirms LabVIEW is activated, so a fail-closed gate refuses registration for an unconfirmed or tampered receipt. | ADR-0023's onboarding invariant is that activation is confirmed before a VM joins the mesh; binding registration to the LBA-REQ-038 activation receipt enforces that an unactivated box cannot be enrolled as a benchmark actor — confirmation and enrollment are one fail-closed chain. | `registerGoldenActor` validates the `activation-receipt@1` (schema, digest, verdict) and only then composes the golden `mesh-actors.csv` row (idempotent by role+actor_id); an unactivated or tampered receipt is refused and the registry is left untouched. | Run `node experiments/activation/registerMeshActor.selftest.mjs` (4/4); gated by `mesh-actor-registration-requires-activation` in `verify-local-gates`. |
| LBA-REQ-040 | The system shall distribute an independent-task workload across a budget-capped pool of ripgrep-only instances proportional to each instance's capacity, so a fail-closed gate proves the shards ran disjointly on distinct instances with every task passing. | The North Star is on-demand distributed benchmark runs across planes with no central aggregation (docs/roadmap.md); a capacity-weighted executor that dynamically discovers a budget-capped pool (host + codespaces + local VMs) and runs disjoint shards concurrently — every instance searching with ripgrep only — is the first distributed-execution primitive and spreads load off the host (ADR-0028). | `discoverPool` enumerates host + codespaces + running VMs up to a conservative budget (default host + 2 remote); `capacityWeightedPartition` splits proportional to static per-type weights; per-type SSH adapters run the shards concurrently; `validateReceipt` fails closed unless the split re-derives disjoint distinct-instance rg-only shards with every task passing. | Run `node experiments/parallel/verify-parallel-workload.selftest.mjs` (4/4); gated by `distributed-parallel-workload` in `verify-local-gates`. Live: 42 self-tests split 25/9/8 across three instances. |
| LBA-REQ-041 | The system shall route each distributed task only to an instance advertising the capability the task requires, so a fail-closed gate proves every task ran on a capability-matching instance. | The distributed executor (ADR-0028) is heterogeneous, but LabVIEW lives only on capable instances (the host and LabVIEW VMs) — a VI task sent to a node-only codespace would fail. Capability-aware routing sends each task only where it can run (ADR-0029, operator directive). | `routeByCapability` groups tasks by required capability and capacity-weight-splits each group across only the advertising instances (throws if none can); host advertises `labview` iff LabVIEWCLI present, codespaces `node` only; `validateRouting` fails closed unless every task ran capability-matched, the re-route reproduces the shards, disjoint + covered + distinct + rg-only + all passed. | Run `node experiments/parallel/verify-capability-routing.selftest.mjs` (5/5); gated by `capability-aware-routing` in `verify-local-gates`. Live: LabVIEW probe -> host, 43 node tasks across 3 instances. |
| LBA-REQ-042 | The system shall confirm cross-plane LabVIEW liveness by running the known-answer activation probe on every LabVIEW plane, so a fail-closed gate proves at least two independent LabVIEW planes are activated and operational. | Real cross-plane comparison (the North Star) needs more than one activated LabVIEW plane; the capability router (ADR-0029) now reaches the host plus a LabVIEW VM (the Phase 1 golden VM, ADR-0023). Running the known-answer probe on each plane and asserting the answer proves independent, activated, operational planes to compare across (ADR-0030). | `runCrossPlaneLiveness.mjs` discovers LabVIEW planes (host + running VMs answering `ls LabVIEWCLI` over ssh), runs `LabVIEWCLI RunVI` on each concurrently; `validateLiveness` fails closed unless >= 2 distinct planes each returned the known answer and are activated. | Run `node experiments/activation/verify-cross-plane-liveness.selftest.mjs` (4/4); gated by `cross-plane-labview-liveness` in `verify-local-gates`. Live: host + Ubuntu golden VM, both LabVIEW 2026, 7+5=12. |
| LBA-REQ-043 | The system shall verify cross-plane benchmark determinism by comparing the same VI Analyzer config's deterministic resultHash across every LabVIEW plane, so a fail-closed gate proves the planes agree. | Cross-plane liveness (ADR-0030) proved >= 2 activated planes; the North Star is objective, reproducible cross-plane COMPARISON. LBA-REQ-015's resultHash is machine-independent, so running the same config on each plane and matching the hashes proves benchmark equivalence, not a subjective claim (ADR-0031). | `runCrossPlaneViAnalyzer.mjs` runs the shipped LabVIEWCLIExampleProject on each LabVIEW plane concurrently, computes each resultHash via `summarizeViAnalyzerReport` (LBA-REQ-015); `validateComparison` fails closed unless >= 2 distinct planes carry an identical resultHash. | Run `node experiments/vi-analyzer/verify-cross-plane-comparison.selftest.mjs` (4/4); gated by `cross-plane-vi-analyzer-determinism`. Live: host + Ubuntu golden VM, 69 tests, byte-identical resultHash. |
| LBA-REQ-044 | The system shall provision the from-scratch Ubuntu golden VM with a remotely automatable base before human login, preserve that proof in every production golden clone, then install both LabVIEW 2026 Community and VIPM, so fail-closed gates block the build when OpenSSH, Git, supported guest utilities, LabVIEW, or VIPM are omitted. | ADR-0023's golden VM is Ubuntu + LabVIEW + VIPM, but a clean Ubuntu clone required a 20+ minute graphical-login/manual-SSH bootstrap and later Git installation before maintained provisioning could begin. VirtualBox's supported unattended post-install hook makes the base remotely automatable without moving LabVIEW or activation into that early trust boundary; binding the receipt into production packaging prevents later clones from losing the proven base. | `build-virtualbox.sh` supplies the maintained `base-bootstrap.sh` post-install template, an explicit host-loopback-only NAT forward, and a credential file rather than a credential argument; the bootstrap installs/enables OpenSSH, Git, and `virtualbox-guest-utils`, then emits a first-boot receipt. The production golden Vagrantfile revalidates that receipt on each clone, and `golden-activation-cycle.ps1` binds it plus exact definition metadata into the package receipt before any halt or package mutation. The separate `provision-guest.sh` installs `ni-labview-2026-community` (NI apt, committed key) + VIPM from `packages.jki.net`. | Run `node test/ubuntu-base-bootstrap.mjs`, `node test/ubuntu-golden-box.mjs`, and `node experiments/provisioner/verify-provisioner-labview-vipm.selftest.mjs`; the tests fail closed on a missing package/service/hook, secret-bearing CLI value, non-loopback NAT rule, missing or stale receipt, definition drift, incomplete package guard, or omitted later install. |
| LBA-REQ-045 | The system shall provide a human-assisted terminal bridge to the golden VM that lets an automation agent drive the VM's interactive shell while a human types any password or token directly on the VM, so a fail-closed gate proves credentials never transit the agent. | Agent-driven golden-VM onboarding (ADR-0023) needs secrets -- LabVIEW and VIPM activation, sudo -- that must never pass through the agent or the model; a shared tmux session on the VM lets the agent drive while the human supplies credentials in-band, at the prompt (ADR-0032). | `tools/vm-bridge/vm-bridge.sh` is a shared tmux session on the VM; the agent drives via tmux send-keys/capture-pane over ssh (run/send/keys/read), `secret?` detects a credential prompt to hand off, `attach` prints the human's one-line attach; `checkVmBridge` fails closed unless the bridge is secret-safe (no --password/read -s/sshpass) and the receipt shows the agent detected but never answered a prompt. | Run `node experiments/vm-bridge/verify-vm-bridge.selftest.mjs` (4/4); gated by `vm-bridge-human-assisted-secret-safety`. Live: agent drove the scratch VM; a real `password:` prompt was detected (exit 42) + handed off, never answered. |
| LBA-REQ-046 | The system shall prove VIPM functionally installs a LabVIEW community package into the golden VM's LabVIEW package library, so a fail-closed gate blocks the claim unless the operator-designated self-test package installed cleanly with its files landing in vi.lib. | LBA-REQ-044 proves the provisioner installs the VIPM tool; the golden VM is "Ubuntu + LabVIEW + VIPM" (ADR-0023) only once VIPM WORKS to install a package. The operator designated g-cli (`wiresmith_technology_lib_g_cli`) as the VIPM self-test; installing it exercises real dependency resolution. | The operator installed g-cli via VIPM Desktop (Community Edition) on lba-golden; `validateVipmInstallReceipt` fails closed unless every package installed cleanly (No Errors, > 0 files), vi.lib gained files, the designated package is present, and the verdict-bearing digest is intact. | Run `node experiments/vipm-install/verify-vipm-package-install.selftest.mjs` (8/8); gated by `vipm-functional-package-install`. Live: VIPM 26.3.1-4000 installed g-cli 3.0.1.98 + deps -> 279 files in vi.lib. |
| LBA-REQ-047 | The system shall stream the golden VM live status and analyze a captured timeline for idle spans, so a fail-closed gate proves the committed idle-time analysis is correctly derived from the samples. | The human-assisted golden-VM workflow has long stretches of "dead time" invisible to both human and agent (e.g. LabVIEW idle while VIPM silently waits to connect); a live monitor plus a deterministic idle-time analysis surface and quantify that dead time (advances ADR-0023 Phase 1). | `vm-live-status.sh` streams overall CPU busy% + LabVIEW cpu/mem + vipm/Xvfb over the bridge and captures NDJSON series; `vmStatusAnalysis.mjs` derives idle vs busy spans, idle%, longest idle run; `validateStatusTimelineReceipt` fails closed unless the committed analysis re-derives from the samples and the digest is intact. | Run `node experiments/vm-live-status/verify-vm-live-status.selftest.mjs` (7/7); gated by `vm-live-status-idle-analysis`. Live: 44s capture on lba-golden, 63.6% idle, longest idle run 18s. |
| LBA-REQ-048 | The system shall benchmark the golden VM by mass-compiling the public icon-editor source with LabVIEWCLI, so a fail-closed gate proves the committed benchmark result is correctly derived and cross-plane comparable. | The golden VM exists to run objective, reproducible benchmarks (the North Star cross-plane comparison); a MassCompile of a pinned public source (ni/labview-icon-editor) is a real LabVIEW workload whose machine-independent result (VI count + bad count + success) is comparable across planes, with the compile time as the performance metric. Replaces the deferred VI Analyzer benchmark. | `LabVIEWCLI -OperationName MassCompile` compiles the icon-editor `resource/` source headless-as-actor; `massCompileBenchmark.mjs` records the result + a timing-invariant resultHash; `validateMassCompileReceipt` fails closed unless the resultHash re-derives, the verdict matches, the bad-VI list is consistent, and the digest is intact. | Run `node experiments/mass-compile/verify-mass-compile-benchmark.selftest.mjs` (7/7); gated by `mass-compile-benchmark`. Live: MassCompile of icon-editor resource/ on lba-golden = 307 VIs/CTLs, 0 bad, succeeded, 24s. |
| LBA-REQ-049 | The system shall verify the golden-VM provisioner installs every headless-LabVIEW prerequisite -- Xvfb, VI Server (TCP 3363) configuration for both LabVIEW executable basenames, quoted access lists, and the post-install reboot -- so a fail-closed gate proves a fresh one-command provision yields a headless-benchmark-ready VM. | The First Win is a one-command golden VM, but a fresh provision was NOT headless-ready until three fixes were applied by hand during bring-up (Xvfb, VI Server config for both `labview.conf` and `labviewcommunity.conf`, a post-install reboot); folding those into `provision-guest.sh` and gating the provisioner's completeness keeps that hard-won knowledge from silently regressing. | `provision-guest.sh` installs Xvfb, writes the VI Server config into both exe-basename config files with quoted access lists, and addresses the reboot; `provisionerReadiness.mjs` validates the committed receipt against the ACTUAL script text and fails closed if any prerequisite is missing, the ready verdict is forged, or the digest is tampered. | Run `node experiments/provisioner-readiness/verify-provisioner-readiness.selftest.mjs` (7/7); gated by `provisioner-headless-readiness`. Live: the hardened `provision-guest.sh` satisfies all 6 headless-readiness checks. |
| LBA-REQ-050 | The system shall unify the golden-VM LabVIEW benchmarks into a cross-plane grid that records, per benchmark, the machine-independent identity on each plane and the performance metric, so a fail-closed gate proves identities agree across planes and no determinism violation is admitted. | The golden VM exists to enable objective, reproducible cross-plane comparison (the North Star); a single generated grid that shows every benchmark's identity agreement across planes plus its performance is the artifact that comparison is for, and gating it fail-closed makes a cross-plane determinism violation impossible to merge. | `benchmarkGrid.mjs` assembles the committed per-benchmark cross-plane receipts into `cross-plane-benchmark-grid@1`, deriving per-benchmark identity agreement + consensus and rendering `docs/benchmarks/benchmark-grid.md`; `validateBenchmarkGrid` fails closed on a benchmark whose planes disagree, a forged agreement/verdict, or a tampered digest. | Run `node experiments/benchmark-grid/verify-benchmark-grid.selftest.mjs` (7/7); gated by `cross-plane-benchmark-grid`. Live: VI Analyzer (host + scratch VM) resultHash 0419a449; Mass Compile icon-editor resource/ resultHash bf722123 agrees across the OS axis -- host + lba-golden VM (Linux) + win-VITLT-SERGIO (Windows LabVIEW 2026), 3/3 planes; compile 39s host / 24s VM / 211s Windows. |
| LBA-REQ-051 | The system shall build the ni/labview-icon-editor Editor Packed Library inside the NI LabVIEW container as a benchmark, so a fail-closed gate proves the committed build result is correctly derived and cross-plane comparable. | The operator-directed 2-actor icon-editor grid reproduces the project's real CI (one actor builds the PPL, one runs the LUnit tests); the builder is the icon-editor's own Editor Packed Library build spec, which native LabVIEWCLI ExecuteBuildSpec runs in the NI LabVIEW container (nationalinstruments/labview:2026q1-linux) where LabVIEW is licensed + headless -- no g-cli required for the build. | `LabVIEWCLI -OperationName ExecuteBuildSpec` builds the Editor Packed Library from lv_icon_editor.lvproj -> lv_icon.lvlibp; `pplBuildBenchmark.mjs` records the machine-independent build identity + build time; `validatePplReceipt` fails closed unless the resultHash re-derives, the verdict matches, and the digest is intact. | Run `node experiments/ppl-build/verify-ppl-build-benchmark.selftest.mjs` (7/7); gated by `ppl-build-benchmark`. Live: the NI container built lv_icon.lvlibp (2.9 MB) from icon-editor @9545c48 in 59s, succeeded. |
| LBA-REQ-052 | The system shall build the g-cli launcher from its Rust source and prove it on this host, so a fail-closed gate confirms the committed round-trip is correctly derived and cross-plane comparable. | The 2-actor icon-editor grid's TESTER actor drives LUnit via g-cli; on Linux g-cli ships no prebuilt binary -- its launcher is the rust-proxy crate (G-CLI/G-CLI) that opens a TCP server, launches LabVIEW on the target VI, and streams args/output/exit code back. Building it from source and proving a real LabVIEW round-trip is the enabler for that actor. | `cargo build --release` builds the `g-cli` binary; `gcliProxyBenchmark.mjs` records the machine-independent proof identity (tool + version + source commit + operation + args in + echoed text + exit code + LabVIEW version/bitness); `validateGcliReceipt` fails closed unless the echo matches the args sent, the resultHash re-derives, the verdict matches, and the digest is intact. | Run `node experiments/g-cli-proxy/verify-g-cli-proxy-proof.selftest.mjs` (7/7); gated by `g-cli-proxy-proof`. Live: g-cli 3.0.1 built from Rust in 6.7s, then drove host LabVIEW 2026 (headless) to echo hello/from/host and exit 0. |
| LBA-REQ-053 | The system shall run the ni/labview-icon-editor LUnit suite via g-cli as a benchmark, so a fail-closed gate proves the committed test inventory is correctly derived and cross-plane comparable. | This is the TESTER actor of the 2-actor icon-editor grid (companion to the builder, LBA-REQ-051): the Rust-built g-cli (LBA-REQ-052) runs the project's real unit tests, with the LUnit framework from the CORRECT icon-editor-developer.vipc (NOT the CI-runner runner_dependencies.vipc). | `g-cli --lv-ver 2026 --arch 64 lunit -- -r <report.xml> lv_icon_editor.lvproj` discovers + runs the project's LUnit classes and emits a JUnit report; `lunitTestBenchmark.mjs` records the machine-independent test inventory (sorted class/case set + suite structure); `validateLunitReceipt` fails closed unless the inventory matches the total, the resultHash re-derives, the verdict matches, and the digest is intact. | Run `node experiments/lunit-test/verify-lunit-test-benchmark.selftest.mjs` (7/7); gated by `lunit-test-benchmark`. Live: g-cli lunit ran the suite on lba-golden -- 4 classes / 25 cases (10 passed, 2 failed, 8 errored headless, 5 setup), well-formed report. |
| LBA-REQ-054 | The system shall assemble every committed benchmark receipt into a benchmark-type x plane coverage matrix (the Benchmark Observatory), so a fail-closed gate proves the suite-wide determinism ledger and coverage are correctly derived. | As the suite grows along its axes (benchmark type x plane x OS x hardware), one governed artifact must map what has been measured where, whether it reproduces, and what to measure next -- above the per-benchmark grid. | `benchmarkObservatory.mjs` folds the VI Analyzer + Mass Compile + PPL build + LUnit test receipts into a coverage matrix + determinism ledger + frontier; `validateObservatory` fails closed on a determinism violation, a matrix that contradicts the receipts, a forged verdict, or a tampered digest; the generated `docs/benchmarks/benchmark-observatory.md` is drift-gated. | Run `node experiments/benchmark-observatory/verify-benchmark-observatory.selftest.mjs` (8/8); gated by `benchmark-observatory`. Derived: 4 benchmark types x 5 planes, 2 cross-plane-proven, 0 violations, 13-cell frontier. |
| LBA-REQ-055 | The system shall emit a machine-readable capture-status beacon for each LabVIEW-launch capture (capturing -> stopped/failed), so a fail-closed gate proves the rich stop payload (wroteToDisk, peak write throughput + its frame, per-disk breakdown) is correctly derived and an agent can await a human-in-the-loop step. | The reviewer/agentic flow has human-in-the-loop steps (run a VI, then Stop the capture); without a signal the agent guesses or re-asks. A capture-status beacon makes the human's Stop an awaited, machine-observable event that also carries a pointer straight to the evidence. | `captureStatus.mjs` derives the lifecycle beacon. The extension records the current Windows seat with ffmpeg `gdigrab` or the current Ubuntu Xorg seat with `x11grab` at up to `labviewBenchmarkActor.captureMaxFps` (default 12; LBA-REQ-112); Ubuntu resolves the full desktop dimensions with `xdpyinfo`, requires `DISPLAY`, samples `/proc` CPU/RAM and disk throughput/utilization, and labels the record `LINUX` / `ffmpeg-x11grab`. | Run the capture-status self-test plus `node test/capture-platform.mjs`; gated by `handoff-capture-status` and `ubuntu-native-labview-capture`. Live Ubuntu review must retain real full-size non-blank launch frames before verdict. |
| LBA-REQ-056 | The system shall surface an agent's request for a human step as an in-VM VS Code notification whose "Mark step done" / "Skip" actions emit a machine-readable op-done beacon, so a fail-closed gate proves the request/answer payloads are correctly derived and the agent can await a human-in-the-loop step it initiated. | The capture-status beacon (LBA-REQ-055) let the agent AWAIT a human step; the agent's own ASK ("run this VI", "activate LabVIEW") was invisible except via chat, so it re-asked. Making the ask a first-class, in-VM, machine-observable event (a reusable human-step barrier) lets the agent request a manual step and resume when the human answers. | `handoffRequest.mjs` derives `agent-request@1` + `op-done@1` (validated fail-closed) + `selectPendingRequest` (newest unanswered); the extension watches `handoff/requests/` and surfaces the ask as a notification with "Mark step done" (optional note) / "Skip" -- also palette commands -- writing `handoff/done/<id>.json`; `reviewer-workstation/request-step.sh` drops the request + polls the answer ONCE. | Run `node experiments/handoff-beacon/handoffRequest.selftest.mjs` (5/5); gated by `handoff-request`. Live: the agent asked the human in the reviewer VM + resumed on the op-done beacon. |
| LBA-REQ-057 | The system shall emit a signed reviewer visual verdict (`reviewer-verdict@1` mapping to `acg-human-signoff-v1`) for an extension release candidate, so a fail-closed gate proves the human's PASS/FAIL of the built candidate is Ed25519-signed by an enrolled reviewer and gates the release alongside the plane agreement. | The reviewer VM exists for the human's VISUAL PASS/FAIL of a candidate; that verdict was informal (chat / a hand-edited signoff). Making it a signed, candidate-bound artifact turns the human gate into a governed, verifiable release input, signable IN the actual Windows or Ubuntu reviewer VM without OIDC. | `reviewerVerdict.mjs` binds verdict/signature to one station; Codespaces minting is disabled until independent identity import exists. Ubuntu staging rejects unresolved Code wrappers, requires the actual product stopped, binds checkout/target/KPI/inventories/VM identity, verifies exact governed lbabus version/selfcheck/capabilities, and installs a freshly rehashed private VSIX copy before staging target/marker. Verdict rendering requires active-version equality and re-detects VM identity. Publication still requires verified approval, machine gate composition, scoped enrollment, and CI counter-signing. | Run `node experiments/handoff-beacon/reviewerVerdict.selftest.mjs` and `node reviewer-workstation/stage-ubuntu-vsix.selftest.mjs`; gated by `handoff-verdict` and `ubuntu-reviewer-candidate-staging`. Live evidence is rendered and signed inside the named reviewer station. |
| LBA-REQ-058 | The system shall announce a signed reviewer verdict on the `lbabus` coordination bus with a semantic message type (pass -> RESOLVED, changes -> REFINE, fail -> BLOCKED) carrying the full signed verdict, so a fail-closed gate proves the announcement is correctly derived and remote actors see the human's PASS/FAIL. | The reviewer's signed verdict (LBA-REQ-057) stayed local; the `lbabus` bus is how the planes coordinate, so a remote actor could not see that a human reviewed + PASSED a candidate. Announcing it makes the verdict a coordination event. | `buildVerdictBusPost` derives the semantic `lbabus` post (type/task/ref/priority) from a signed verdict record; the extension posts it from the VM after signing (best-effort) + the release CI posts it after `verify-visual-review`; the full signed verdict JSON is the message body. | Run `node experiments/handoff-beacon/reviewerVerdict.selftest.mjs` (7/7); gated by `handoff-verdict`. Live: the ext 0.5.0 PASS verdict maps to a RESOLVED post on the extension-release-0.5.0 task. |
| LBA-REQ-059 | The system shall close the host<->VM-agent coordination loop over the `lbabus net` TCP bus -- after driving the reviewer VM's Copilot agent, the host awaits the agent's reply frame correlated by task id (fail-closed on mismatch/timeout) and the signed reviewer verdict announces with a semantic net type (RESOLVED/REFINE/BLOCKED), so a fail-closed gate proves the read-back + the semantic types are correctly derived and coordination rides TCP, not a GitHub Discussion. | `drive-agent-chat.sh` drove the VM's chat fire-and-screenshot with no programmatic read-back, and the verdict announcement (LBA-REQ-058) rode a GitHub Discussion; an operator directive moves coordination onto the private TCP bus (`lbabus net`, LBA-REQ-007) and deprecates Discussions. | `await-agent-reply.mjs` runs `lbabus net listen` + correlates the VM agent's reply by task/type (fail-closed); `drive-agent-closed-loop.sh` composes inject (`drive-agent-chat.sh`) + await; the net type set gains RESOLVED/REFINE/BLOCKED (option A); guest->host proven in `provider-delegation/vm-run-evidence.json`. | Run `node reviewer-workstation/await-agent-reply.selftest.mjs` (7/7); gated by `closed-loop-readback`. Live: 3 drives from the reviewer VM (senderId WIN) -- loop, benchmark review (2604 ms/5 PASS), verdict RESOLVED -- all over TCP. |
| LBA-REQ-060 | The system shall provide a live-only net coordination read side -- a per-actor local receive-log written by `lbabus net listen --log` and read by `lbabus net poll` (filtered by type/task; fail-closed without a log) -- so a fail-closed gate proves post->log->poll round-trips over TCP and coordination reads no longer depend on a GitHub Discussion. | ADR-0039 moved the host<->VM-agent loop + verdict announcement onto net; an operator directive moves the REST of coordination off Discussions with a LIVE-ONLY model (no async store). The send side (`net send`) existed; the read side was missing. | `net listen --log <file>` appends received frames to a per-actor JSONL receive-log; `net poll` reads + filters it (BusWire.ToJson/FromJson); no central/async store -- an offline peer misses the frame (accepted). | Run `bash experiments/net-coordination/net-coordination-log-proof.sh`; gated by `net-coordination-log` (committed loopback receipt + Net.cs source). Loopback: post->log->poll round-trip + type filter + poll-without-log fails closed. |
| LBA-REQ-061 | The system shall let the extension select the coordination-bus transport -- GitHub Discussion (default) or the live-only `lbabus net` TCP bus (opt-in via busTransport/busNetHosts/busNetLog) -- so postNote/pollBus/the reviewer-verdict announcement ride `net send`/`net poll` when configured, and a fail-closed gate proves the switch + the Discussion-safe default. | ADR-0040 gave net a live-only model; the extension still shelled the GitHub-Discussion post/poll. Step 2 lets it select the transport WITHOUT breaking existing users (Discussion stays default). | `busConfig` reads the settings; `busSendArgs` builds the net send argv; postNote->net send, pollBus->net poll, the verdict->net send --message-file under net; Discussion default keeps busPostArgs/post + poll. | Extension tests (busSendArgs + activation) in test/extension-activation.mjs; gated by `bus-transport-select` (source + package.json config assertion; Discussion default). |
| LBA-REQ-062 | The system shall let the extension's MCP coordination tools select the transport -- the provider passes the bus-transport config as env (COLLAB_TRANSPORT/NET_HOSTS/NET_LOG) and the stdio server routes poll_coordination_bus/post_coordination_note to `net poll`/`net send` under net (Discussion default) -- so the agent tool surface coordinates over TCP when configured, proven by a fail-closed gate. | ADR-0041 migrated the extension commands; the MCP server (a separate stdio process) still shelled the Discussion poll/post. | `busEnvFromConfig` maps busTransport/busNetHosts/busNetLog -> env on the McpStdioServerDefinition; `pollBusArgs`/`postNoteArgs` route to net poll/send under net; Discussion default keeps poll/post. | test/mcp-server.mjs (busEnvFromConfig + stdio tools); gated by `mcp-net-transport` (src/mcp source assertion). |
| LBA-REQ-063 | The system shall let the reviewer-workstation verdict announcer (post-verdict.mjs) select the transport -- GitHub Discussion (default) or the live-only lbabus net TCP bus (opt-in via COLLAB_TRANSPORT/NET_HOSTS) -- so a signed verdict announces via `net send` with the same semantic type when configured, and a fail-closed gate proves the argv under both transports. | ADR-0041/0042 migrated the extension + MCP; post-verdict.mjs (used by the release CI + by hand) still built only the Discussion post argv. | post-verdict.mjs reads COLLAB_TRANSPORT/NET_HOSTS: net -> `net send --hosts --type --task --message-file`, else `post` (unchanged); --print-args honors it so the release CI is unchanged at the default. | Gated by `post-verdict-net-transport` (runs --print-args under both transports + asserts the argv). |
| LBA-REQ-064 | The system shall NOT announce the reviewer verdict to a GitHub Discussion from the release publish workflow -- the durable record of the human PASS is the committed signed verdict (release-agreement visualReview, keyless counter-signed); under the live-only net model CI has no bus peer -- so a fail-closed gate proves the publish workflow carries no GitHub-Discussion announce. | ADR-0038 had the release CI announce the verdict to a GitHub Discussion; under live-only (ADR-0040) CI has no net peer + the committed verdict is already durable, so the CI announce is dropped. | The Set up .NET + Announce steps are removed from extension-release.yml; the committed verdict (staged + keyless counter-signed) is the durable record; off-CI live announce stays via post-verdict.mjs/extension over net. | Gated by `release-no-discussion-announce` (the workflow carries no dotnet-run-LbaBus / announce step + keeps the keyless counter-sign). |
| LBA-REQ-065 | The system shall default the coordination-bus transport to the live-only `lbabus net` TCP bus (GitHub Discussion becomes a legacy opt-out) AND degrade gracefully when net is unconfigured -- `net poll` with no receive-log and `net send --skip-if-no-peer` with no peer both exit 0 with a hint (no error, no dead loopback) -- so a fresh install coordinates over TCP once a peer/log is set and does nothing quietly until then, proven by a gate. | Steps 1-5 (ADR-0040..0044) made net available everywhere but kept Discussion the default (opt-in net) during the transition; with the net loop proven live (ADR-0039) the last thing pinning Discussion is inertia. Flipping naively would error/hang an unconfigured install, so the flip is paired with a graceful no-op. | busTransport defaults to net across the extension/MCP/post-verdict; `net poll` no-log softened from fail-closed to graceful (exit 0); the send side passes --skip-if-no-peer so `net send` with no peer exits 0; Discussion is `busTransport: discussion` / COLLAB_TRANSPORT=discussion. | npm test (extension + MCP default flip) + the net-coordination-log receipt (graceful poll); gated by `net-default-graceful` (Net.cs graceful branches + net default in package.json/extension) + `bus-transport-select` (default === 'net'). |
| LBA-REQ-066 | The system shall coordinate over the live-only `lbabus net` TCP bus ONLY across its product surface (the extension commands + the MCP coordination tools + the reviewer verdict announcer) -- the GitHub-Discussion transport opt-out is removed (no `busTransport` selection, no consumer builds a Discussion `post`/`poll` argv) -- so a fail-closed gate proves the product surface is net-only. | Steps 1-6 (ADR-0040..0045) made net the default with Discussion a legacy opt-out, but the product still carried the Discussion arms (busPostArgs, the busTransport selection, COLLAB_TRANSPORT, the post/--priority branch). With net proven + default, the opt-out is dead weight on the surface users + agents touch. | Removed the busTransport setting; busConfig returns {netHosts,netLog}; pollBus->net poll, postNote/verdict->net send unconditionally; busEnvFromConfig maps only NET_HOSTS/NET_LOG; post-verdict.mjs is net send only. The graceful no-op (--skip-if-no-peer / net poll exit 0) is preserved. | npm test (extension + MCP net-only) + gates `bus-transport-select`/`mcp-net-transport`/`post-verdict-net-transport` (now net-only) + `net-default-graceful`. |
| LBA-REQ-067 | The system shall NOT expose a GitHub-Discussion coordination transport from the `lbabus` CLI -- the `init`/`post`/`poll`/`wait`/`delta` subcommands and the GraphQL Discussion client are removed (GitHubGraphQL keeps only the REST release-tag + issue-comment calls for `selfcheck`/`defect`), leaving the live-only `lbabus net` TCP bus as the sole coordination transport -- so a fail-closed gate proves the CLI carries no Discussion transport. | Step 7 (ADR-0046) made the product net-only, leaving the CLI's Discussion commands dead. Removing them + the GraphQL client completes the off-Discussions teardown; GitHubGraphQL was shared with selfcheck (release tags) + defect (issue comment), which stay on REST. | Program.cs drops init/post/poll/wait/delta + EnforceVersionOrNull + ParseAll/SeedBody/Eq/Dur; GitHubGraphQL is REST-only; Config drops Category/Title/AgentId/Counterpart/AddressesMe; the 12 discussion/version-guard ci cases are retired. | dotnet build + a CLI smoke test (removed cmds exit 1; net intact); gated by `cli-no-discussion-transport`. |
| LBA-REQ-068 | The system shall record, as a committed fail-closed receipt, that the host drove the reviewer VM's Copilot agent to run the RELEASED net-only `lbabus` (collab-cli 0.15.0, pulled from the immutable `collab-cli-v0.15.0` release) and the VM reported task-correlated results back over the `lbabus net` TCP bus -- the sole coordination path, since the released CLI rejects the retired `init`/`post`/`poll`/`wait`/`delta` Discussion commands -- so a fail-closed gate proves the end-to-end net-only drive loop is reproducible off any GitHub-Discussion dependency. | LBA-REQ-059 proved the read-back CORRELATION while the CLI still shipped the Discussion transport; the off-Discussions migration then completed (LBA-REQ-060..067) and collab-cli 0.15.0 shipped net-only, and the host drove the VM to install + validate that released binary over net -- proven live but ungoverned (receipts in /tmp). | A pure rg-free verifier (`net-only-live-drive.mjs`: schema + digest + build + validate) seals the real drives (senderId WIN) + the released-CLI net-only proof (collab-cli-v0.15.0 rejects init/post/poll/wait/delta, observed on the VM) into a committed receipt; the digest + verdict re-derive deterministically at gate time. | `node reviewer-workstation/net-only-live-drive.selftest.mjs` (7/7) + the committed receipt (digest re-derivation via the verifier main); gated by `net-only-live-drive`. |
| LBA-REQ-069 | The system shall record, as a committed fail-closed receipt, that ONE release-with-review loop is bound to a single candidate over the net-only bus -- the reviewer VM staged the candidate over `lbabus net`, a human Ed25519-signed a visual PASS/FAIL of THAT candidate (component/version/commit/vsixSha256), and the signed verdict announced over `net` with its semantic type -- so a fail-closed gate proves the staged, signed, and announced candidate are the SAME (no stage-one / sign-another / announce-a-third). | LBA-REQ-068 (stage over net), LBA-REQ-057 (signed visual verdict), and LBA-REQ-058 (bus announce) were each proven in isolation; nothing bound them to one candidate in one loop, so the staging, the signed verdict, and the announce could drift apart. `gateReleaseWithReview` composes visual review with the MACHINE gate, not with a net-staged candidate. | A pure rg-free verifier (`release-with-review-drive.mjs`) REUSES verifyReviewerVerdict/gateVisualReview/buildVerdictBusPost + adds the binding (staged WIN drive <-> verdict target <-> derived announce), sealing one real round (ext 0.5.0 staged over net, signed PASS, announced RESOLVED) into a committed receipt; the digest + verdict re-derive deterministically. | `node reviewer-workstation/release-with-review-drive.selftest.mjs` (7/7) + the committed receipt (binding + digest via the verifier main); gated by `release-with-review-drive`. |
| LBA-REQ-070 | The system shall record, as a committed fail-closed receipt, that a release candidate publishes ONLY when BOTH the machine corroboration gate (a quorum verdict + an enrolled sign-off over it, ADR-0018) AND the human visual gate (an enrolled signed PASS of the built candidate, LBA-REQ-057) pass, AND both name the SAME net-staged candidate (LBA-REQ-068/069) -- so a fail-closed gate proves the machine quorum, the human visual verdict, and the net stage all name one candidate (no machine-PASS-A + human-PASS-B). | `gateReleaseWithReview` already ANDs the machine + visual gates, but ANDs two INDEPENDENT decisions -- nothing checks that the machine quorum consensus, the visual verdict target, and the net-staged candidate are the SAME candidate, so a machine PASS of A could be published with a human PASS of B. | A pure rg-free verifier (`composite-release-decision.mjs`) REUSES gateReleaseWithReview + adds the cross-gate binding (quorum consensus.version/sourceCommit == candidate == visual target, staged over net by a WIN drive); seals one real round (ext 0.5.0: passing quorum + enrolled sign-off + signed visual PASS + net stage) into a committed receipt; digest + verdict re-derive deterministically. | `node reviewer-workstation/composite-release-decision.selftest.mjs` (7/7) + the committed receipt (both gates + binding + digest via the verifier main); gated by `composite-release-decision`. |
| LBA-REQ-071 | The extension release workflow shall block publishing a `.vsix` unless a committed composite release-decision proves BOTH gates pass for the tagged candidate version -- the `agreement` job runs `verify-composite-release.mjs` (fail-closed) and the publish `release` job depends on `agreement` -- so no extension release publishes without the bound composite decision (LBA-REQ-070). | LBA-REQ-070/ADR-0051 GOVERNED the composite decision as a committed receipt + a CI gate, but that only proved the pattern in the local-gate suite; nothing BLOCKED a real publish. extension-release.yml already enforces the plane agreement + the human visual verdict in its agreement job (release needs agreement); the composite decision was not yet in that chain. | `verify-composite-release.mjs` REUSES the gated composite `validateReceipt` to require the committed receipt to name the tagged candidate + be proven (exit 0 clear / 1 fail-closed); the extension-release.yml agreement job runs it after verify-visual-review; the release job `needs: [build, agreement]`. | The gate `composite-release-enforced` asserts (offline) the CLI clears ext 0.5.0 + fails closed for a version with no decision, and that extension-release.yml wires the CLI in the publish-gating agreement job. |
| LBA-REQ-072 | The system shall prove that a Linux and a Windows launch-to-ready benchmark receipt measure the SAME benchmark via a machine-independent launch identity (metric + workload + sample count) -- so their plane-specific timings are legitimately comparable -- and a fail-closed gate rejects an identity mismatch, a non-cross-plane pair, or a tampered receipt. | Cross-plane PARITY is governed for deterministic benchmarks whose value is plane-independent (mprr seriesHash LBA-REQ-014; VI Analyzer resultHash LBA-REQ-015/043), but the flagship exact-12-FPS launch-to-ready benchmark measures a plane-DEPENDENT quantity (~2604 ms Linux vs ~2410 ms Windows), so there is no identical series to anchor -- today's launch cross-plane receipts compare timing deltas as witnesses, proving nothing about whether the two planes ran the SAME benchmark. | `launchParity.mjs` anchors on the launch SPEC (`launchIdentity` = sha256 over metric + workload + n), records the plane-specific timing (mean/delta/faster-plane) as witnesses, and seals a committed `cross-plane-launch-parity-receipt@1` derived from the real committed launch trends; the gate re-derives it + checks it reflects the real trend means. | `node experiments/launch-parity/launchParity.selftest.mjs` (7/7) + the committed receipt (identity + digest via the verifier main, grounded in the committed fixtures experiments/launch-parity/fixtures/{linux,win}-launch-trend.json); gated by `cross-plane-launch-parity`. |
| LBA-REQ-073 | The system shall prove fulfillment of a DISPATCHED cross-plane benchmark run by validating that >= N distinct enrolled mesh actors from the requested planes each returned a valid plane-tagged receipt for the SAME benchmark identity -- so a fail-closed gate proves the mesh run was fulfilled by enough independent cross-plane actors, with no central results database (the returned receipts ARE the result). | The North Star is an actor mesh where a requester dispatches a cross-plane benchmark + independent volunteer golden-VM actors return plane-tagged receipts. The pieces exist (mesh-actor registration LBA-REQ-039; provider-delegation CLAIM/ACK/DONE LBA-REQ-018; cross-plane launch identity LBA-REQ-072) but nothing composed them into a FULFILLMENT proof -- the roadmap Phase 3 / section-8 mesh metric. | `meshFulfillment.mjs` REUSES the LBA-REQ-072 launch identity as the cross-actor agreement invariant + seals a committed `mesh-run-fulfillment-receipt@1`: a dispatched labview-ide-launch run fulfilled by 2 golden-VM actors (golden-linux LINUX + golden-win WIN) each returning its real plane-tagged launch-trend receipt. | `node experiments/mesh-fulfillment/meshFulfillment.selftest.mjs` (7/7) + the committed receipt (fulfillment + identity agreement + digest via the verifier main); gated by `mesh-run-cross-plane-fulfillment`. |
| LBA-REQ-074 | The system shall dispatch a cross-plane benchmark run GitHub-natively via a `repository_dispatch` event carrying a validated `mesh-run-dispatch@1` request bound to its fulfillment, and gate the returned receipts on cross-plane fulfillment -- so a fail-closed gate proves the dispatch->fulfill loop is wired with no central server (the repo IS the queue). | LBA-REQ-073 governs mesh-run FULFILLMENT, but the GitHub-native DISPATCH transport did not exist -- no repository_dispatch workflow, no committed dispatch-request contract binding a dispatch to its fulfillment (the roadmap Phase 3 GitHub-native queue). | `meshDispatch.mjs` validates a `mesh-run-dispatch@1` request (benchmarkId + spec + minActors + planes + dispatchId, carrying the LBA-REQ-072 identity) fail-closed; `.github/workflows/mesh-run.yml` triggers on `repository_dispatch[mesh-run]`, validates the dispatch, then gates `meshFulfillment`; the committed request binds to the LBA-REQ-073 fulfillment (same identity). | `node experiments/mesh-fulfillment/meshDispatch.selftest.mjs` (7/7) + the committed request (via the CLI) + the dispatch<->fulfillment binding + the mesh-run.yml wiring; gated by `mesh-run-dispatch-wired`. |
| LBA-REQ-075 | The system shall fold the governed mesh-run receipts (dispatch, fulfillment, cross-plane parity) into a coverage matrix + a consistency ledger -- which benchmarks x which planes x how many actors fulfilled, and whether each run's dispatch/fulfillment/parity name the SAME identity -- so a fail-closed gate proves the operator-facing mesh dashboard reflects the receipts it summarizes. | The mesh dispatch->fulfill loop is closed (LBA-REQ-072/073/074) but those receipts are three separate artifacts with no single governed view of which benchmarks are fulfilled, across which planes, by how many actors -- the roadmap Phase 3->4 cross-plane-comparison-at-scale dashboard (the benchmark observatory LBA-REQ-054 is the single-plane precedent). | `meshObservatory.mjs` folds the committed dispatch + fulfillment + parity receipts into a `mesh-coverage-observatory@1` matrix + ledger, re-derived byte-stably from the source receipts (currency) + grounded in the real fulfillment (identity + actors + planes). | `node experiments/mesh-fulfillment/meshObservatory.selftest.mjs` (7/7) + the committed observatory (via the CLI) + the re-fold currency + the grounding; gated by `mesh-coverage-observatory`. |
| LBA-REQ-076 | The system shall expand a validated mesh-run dispatch into per-plane actor tasking and validate the returned-receipt collection that feeds fulfillment, both identity-bound to the dispatch -- so a fail-closed gate proves every collected receipt provably descends from the dispatched tasks and ran the SAME benchmark. | The mesh dispatch->fulfill loop is governed at its ends (LBA-REQ-074 dispatch + LBA-REQ-073 fulfillment) but the MIDDLE -- how a dispatch tasks actors + how their receipts are collected -- was ungoverned, so an assembled receipt set could bypass the fan-out. The roadmap live fan-out needs an identity-bound tasking + collection contract. | `meshFanout.mjs` derives an `actor-tasking@1` set from the dispatch (one identity-bound task per requested plane) + validates a `receipt-collection@1` mapping returned receipts back to tasks; the committed tasking re-derives from the dispatch + the collection reconstructs the committed LBA-REQ-073 fulfillment; `.github/workflows/mesh-run.yml` runs the fan-out step. | `node experiments/mesh-fulfillment/meshFanout.selftest.mjs` (7/7) + the committed tasking + collection (via the CLI) + the tasking currency + the fulfillment reconstruction + the mesh-run.yml wiring; gated by `mesh-live-fanout-wired`. |
| LBA-REQ-077 | The system shall admit a returned mesh-actor receipt into a verified collection only when it carries a valid attestation from its declared, enrolled actor -- so a fail-closed gate proves each collected receipt provably came from a REAL enrolled actor (not a fabricated trend). | The fan-out (LBA-REQ-076) proves a receipt is identity-bound + structurally valid but not that it came from a real enrolled actor -- a rogue participant could fabricate a plausible trend. A public volunteer mesh needs each receipt cryptographically bound to the enrolled actor that produced it; the ADR-0016 enrolled-key engine already exists to reuse. | `meshVerifiedTier.mjs` REUSES acg-provenance `signBundle`/`verifyWitnessAttestation` (Ed25519, ADR-0016): each returned receipt is signed by the actor's enrolled key, and a `verified-receipt-collection@1` admits it only when the attestation verifies against the enrolled `mesh-actor-keys.json` allowlist; the committed verified collection re-verifies its attestations offline. | `node experiments/mesh-fulfillment/meshVerifiedTier.selftest.mjs` (7/7) + the committed verified collection (via the CLI) + every collected receipt attested by its declared enrolled actor + the mesh-run.yml wiring; gated by `mesh-verified-tier-attested`. |
| LBA-REQ-078 | The system shall admit a verified mesh-actor attestation only when it carries an inclusion proof against a transparency-log tree head signed by the enrolled log key -- so a fail-closed gate proves the mesh receipts are enrolled-signed AND publicly auditable (append-only, tamper-evident). | The verified tier (LBA-REQ-077) binds a receipt to its enrolled actor, but the set of attestations is not publicly auditable -- a compromised key could sign + nothing records the attestations in an append-only log. Release provenance already solved this (the ADR-0022 signed Merkle transparency log); the mesh should reuse it. | `meshTransparency.mjs` REUSES the acg-transparency engine (`recordRelease`/`verifyReleaseInclusion`, RFC-6962): each verified-tier attestation is recorded into a signed Merkle tree, and a `logged-verified-collection@1` admits it only when its inclusion proof reconstructs the enrolled-key-signed tree head; the committed logged collection re-verifies offline. | `node experiments/mesh-fulfillment/meshTransparency.selftest.mjs` (7/7) + the committed logged collection (via the CLI) + the signed tree head + every inclusion proof + the mesh-run.yml wiring; gated by `mesh-attestations-transparency-logged`. |
| LBA-REQ-079 | The system shall admit the mesh transparency log's current tree head only when a consistency proof proves it contains an earlier signed tree head unchanged -- so a fail-closed gate proves the log is APPEND-ONLY (no logged attestation removed or rewritten as it grew). | ADR-0059 records + proves INCLUSION of each attestation and calls the log append-only, but inclusion alone does not prove the log only GROWS -- a log operator could publish a head that silently drops an earlier entry. The RFC-6962 consistency proof (already in the acg-transparency engine) closes that. | `meshLogHistory.mjs` REUSES `consistencyProof`/`verifyConsistency` (ADR-0022): a `logged-collection-history@1` binds an earlier + the current signed tree head + a consistency proof, admitted only when the later tree provably contains the earlier unchanged + the current head matches the committed LBA-REQ-078 log root. | `node experiments/mesh-fulfillment/meshLogHistory.selftest.mjs` (7/7) + the committed history (via the CLI) + the strict growth + the consistency proof + the 078-log binding + the mesh-run.yml wiring; gated by `mesh-log-append-only`. |
| LBA-REQ-080 | The system shall decide a mesh run FULLY ATTESTED only when its fulfillment, cross-plane parity, verified-tier signatures, transparency inclusion, and append-only proof all hold and name the SAME run identity -- so a fail-closed gate gives a consumer ONE verdict to trust a mesh run end-to-end. | The mesh sub-proofs (LBA-REQ-072..079) are each a separate fail-closed gate, but a consumer wanting to trust a run had no single decision + had to confirm by hand that the receipts all refer to the same run. The composite-release-decision (LBA-REQ-071) is the pattern to mirror. | `meshAttested.mjs` REUSES every sub-verifier (`decideFulfillment`/`validateReceipt`(parity)/`validateVerifiedCollection`/`validateLoggedCollection`/`validateHistory`) + binds them to one identity, emitting a `mesh-run-attested@1` verdict; the committed decision re-derives from every source receipt (currency). | `node experiments/mesh-fulfillment/meshAttested.selftest.mjs` (7/7, one break per sub-proof) + the committed decision (via the CLI) + all five gates + the identity binding + the mesh-run.yml wiring; gated by `mesh-run-attested`. |
| LBA-REQ-081 | The system shall prove cross-plane VI Analyzer performance parity by validating that a LINUX and a WIN VI Analyzer run share the same benchmark identity and deterministic resultHash, so a fail-closed gate proves the planes ran the SAME benchmark and their run times are comparable performance witnesses. | Cross-plane parity (roadmap §8) was proven only for the launch benchmark (LBA-REQ-072); Phase 2 is the SUITE. VI Analyzer has real 2-plane evidence + governed determinism (LBA-REQ-043, the resultHash), but not performance parity (same identity -> comparable timing). The LBA-REQ-072 engine is benchmark-generic + should extend. | `viAnalyzerParity.mjs` REUSES the LBA-REQ-072 core (`launchIdentity`/`decideParity`/`planeSummary`/`performanceWitness`) via a `trendFromEvidence` adapter over the committed `vi-analyzer-trend-live-evidence@1` captures; a run is parity-proven only when the planes share the identity AND the resultHash. | `node experiments/vi-analyzer/viAnalyzerParity.selftest.mjs` (7/7) + the committed receipt (via the CLI, re-derived from the two evidence files) + identity + resultHash + cross-plane; gated by `cross-plane-vi-analyzer-parity`. |
| LBA-REQ-082 | The system shall fold the benchmark suite's cross-plane parity receipts into one coverage matrix, so a fail-closed gate proves which benchmark families have proven cross-plane parity and records their LINUX-vs-WIN timing. | The suite has two parity families (launch LBA-REQ-072 + VI Analyzer LBA-REQ-081), each a separate gate with its own schema, but no single view of which families are cross-plane parity-proven -- the roadmap Phase 2 capstone + Phase 4 (comparison at scale) bridge; the mesh observatory (LBA-REQ-075) is the pattern to mirror. | `suiteParityObservatory.mjs` folds the committed parity receipts into a `benchmark-suite-parity-observatory@1` coverage matrix (family + identity + parity flags + LINUX/WIN performance), re-derived byte-stably from the source receipts (currency); it EXTENDS with no new machinery as families land. | `node experiments/benchmark-suite/suiteParityObservatory.selftest.mjs` (7/7) + the committed observatory (via the CLI) + the re-fold currency + the grounding; gated by `benchmark-suite-parity-observatory`. |
| LBA-REQ-083 | The system shall fulfill the VI Analyzer benchmark through the mesh fulfillment engine as a benchmark distinct from launch, so a fail-closed gate proves the mesh carries more than one benchmark family (the engine is benchmark-generic). | The mesh (Phase 3) had only ever fulfilled the launch benchmark; the fulfillment engine (LBA-REQ-073) is written generically but nothing PROVED it carries the suite. VI Analyzer now has real 2-plane captures + a proven identity (LBA-REQ-081), so it is the natural 2nd family -- the Phase 2 <-> Phase 3 convergence. | `viAnalyzerMeshRun.mjs` REUSES `meshFulfillment` (073) + `trendFromEvidence` (081): two golden actors return their VI Analyzer trend from the real evidence, the 073 engine fulfills the run, and a `mesh-benchmark-family-run@1` proves it is a distinct family from launch. | `node experiments/mesh-fulfillment/viAnalyzerMeshRun.selftest.mjs` (7/7) + the committed run (via the CLI, re-derived from the evidence) + the fulfillment + the distinct-from-launch identity; gated by `mesh-benchmark-family-vi-analyzer`. |
| LBA-REQ-084 | The system shall assign each benchmark measurement a stress-quality weight from the mesh-stress calibration and discount a measurement captured on a stressed actor, so a fail-closed gate proves a cross-plane comparison down-weights results captured under contention. | Cross-plane comparison (LBA-REQ-072/081, grid LBA-REQ-050) treats each actor's result at face value, but the roadmap Phase 4 requires the mesh-stress calibration to DISCOUNT a result captured on a stressed actor -- a contended actor's timing is not a fair sample. The calibration exists (LBA-REQ-032, monotone/separable/repeatable ladder + independent per-actor stress recovery) but nothing turned it into a per-measurement discount. | `stressDiscountedComparison.mjs` folds the committed real ladder (calibration authority) + concurrent-actors capture (recovered per-actor stress) into a `stress-discounted-comparison@1`: each measurement gets a stress-quality weight (idle 1.0 .. saturate 0.0) + is discounted at/above heavy; grounded in the real captures. | `node experiments/mesh-stress-signature/stressDiscountedComparison.selftest.mjs` (7/7) + the committed comparison (via the CLI) + the idle-full/saturate-discounted grounding; gated by `stress-discounted-comparison`. |
| LBA-REQ-085 | The system shall pin every entry timestamp in the packaged `.vsix` to a fixed constant so that repackaging the same committed source yields a byte-identical artifact, so a fail-closed gate proves a reviewed `.vsix` sha256 can equal the shipped `.vsix` sha256. | The release-review chain binds an artifact by its `vsixSha256` (the reviewer signs a candidate's hash LBA-REQ-068/069; the composite decision blocks publish unless the tagged candidate's hash matches LBA-REQ-071), but `vsce package` (yazl) stamps each zip entry's mtime with the package wall-clock time and ignores `SOURCE_DATE_EPOCH`, so two builds of the SAME commit differ by ~72 timestamp bytes and hash differently -- the reviewed hash could never be proven equal to the shipped hash. | `scripts/normalize-vsix.mjs` (pure Node, no deps) walks the zip (EOCD -> each central-directory record -> its local header) and patches only the 2-byte DOS mod-time + mod-date to 1980-01-01, leaving names/order/compression/content untouched; `npm run package` runs it after `vsce package` so the shipped artifact depends only on the committed content, never the build time. | `node test/normalize-vsix.mjs` (two same-content zips with different mtimes normalize byte-identical + idempotent + epoch-pinned + fail-closed on a non-zip) run by `npm test`, plus the wiring + a synchronous behavioral re-proof; gated by `reproducible-vsix-normalizer`. |
| LBA-REQ-086 | The system shall package the `.vsix` byte-identically on the windows and linux planes -- pinning its OS-dependent zip metadata (entry timestamp, mode, version-made-by) and forcing LF on its packaged content -- so a fail-closed gate proves a windows build and a linux build of the same commit have the same sha256. | A plane is the OS the extension runs in (windows, linux); the human reviews on the windows plane and CI publishes on the linux plane, and a genuine corroboration needs a windows- AND a linux-plane witness to agree on ONE artifact. But `vsce`/`yazl` writes OS-dependent metadata (mtime from the clock, mode from `fs.stat`, a version-made-by host byte) and `tsc`/checkout can emit CRLF, so a Windows build and a Linux build of the same commit had different sha256 -- the reviewed artifact was never the shipped one, and two planes could not corroborate one identical artifact. | `scripts/normalize-vsix.mjs` pins every entry's timestamp (1980-01-01) + external attributes (regular file 0644) + version-made-by (Unix); `.gitattributes` forces LF on the packaged files (scoped past the Windows-captured fixtures) + `tsconfig.json` sets `newLine: lf`, so the packaged bytes depend only on the committed content, not the plane. | `.github/workflows/vsix-cross-plane-repro.yml` builds `npm run package` on ubuntu-latest AND windows-latest and asserts the two sha256 are identical (fail-closed); the offline gate `vsix-cross-plane-repro-workflow-wired` guards the workflow + prerequisites; `test/normalize-vsix.mjs` covers the mode/version pinning. |
| LBA-REQ-087 | The system shall produce a genuine witness on the windows plane and the linux plane and prove, in CI, that they cross-plane corroborate over the deterministic anchors, so a fail-closed gate blocks any claim of two-plane corroboration unless both planes actually agree. | ADR-0068 found the ACG's live corroboration single-plane (linux-only) -- genuine cross-plane was PENDING a windows-plane witness, and none was committed. But `windows-latest` CI is a genuine windows plane (the extension runs + the gate passes there), so a real windows witness can be produced automatically; the viewer `seriesHash` is deterministic DATA (identical on every plane), so a linux + windows witness carry the same OS-independent anchors. | `experiments/acg-quorum/produce-witness.mjs` emits an acg-witness-bundle-v1 from the current plane (os, version, sourceCommit, gate verdict, and the seriesHash projected from the committed mprr fixture by the shipped viewer code); pngSha256 is an optional Linux-only anchor. `.github/workflows/acg-cross-plane-corroboration.yml` runs it on a multi-substrate matrix -- ubuntu-22.04 + ubuntu-24.04 (linux plane) and windows-2022 + windows-2025 (windows plane), each after `npm test` -- and `corroborate-planes.mjs` corroborates ALL substrates (crossPlane), proving the anchor is substrate-independent. | `node experiments/acg-quorum/produce-witness.selftest.mjs` (a linux+windows pair corroborates; a single-plane, divergent, or non-pass pair fails closed) gated by `acg-cross-plane-corroboration`; the workflow drift gate `acg-cross-plane-corroboration-workflow-wired`; the live dual-OS corroborate job. |
| LBA-REQ-088 | The system shall capture the genuine cross-plane corroboration -- a real linux-plane witness and a real windows-plane witness produced in CI (LBA-REQ-087) -- as a committed, tamper-evident attestation that re-derives its os-plane quorum offline, so a fail-closed gate blocks any durable claim of two-plane corroboration unless both planes genuinely agree and a single-plane witness set (the 1.0.0 defect) fails closed. | ADR-0069 proves genuine cross-plane corroboration LIVE, but that proof is ephemeral (only inside a workflow run) -- nothing committed consumed a genuine windows-plane witness, so the ACG's committed evidence still had only the honest single-plane negative (ADR-0068) and the shipped 1.0.0 quorum (a LINUX witness + a VMware-Ubuntu witness -- both the linux plane) stayed a flagged defect. The ADR-0069 workflow (push: develop) produced a real os:linux + os:windows witness at one develop commit -- capturable durably. | `experiments/acg-quorum/cross-plane-attestation.mjs` (schema cross-plane-corroboration-attestation@1) embeds the two GENUINE CI witnesses + their run provenance, re-derives the os-plane quorum (compare-witnesses.mjs), and is corroborated only when it PASSES + spans both os-planes (crossPlane); a canonical digest makes it tamper-evident. The committed receipt captures ubuntu-latest + windows-latest at 2a0352c (run 30923501292). The HUMAN sign-off is deliberately not synthesized (the reviewer's local key). | `node experiments/acg-quorum/cross-plane-attestation.selftest.mjs` (the committed attestation validates; a single-plane set -- the 1.0.0 defect -- + a non-pass + a tampered witness/verdict/digest all fail closed) gated by `acg-cross-plane-attestation`. |
| LBA-REQ-089 | The system shall bind an enrolled human sign-off to the genuine cross-plane quorum -- the reviewer signs the crossPlane quorum digest with their local Ed25519 key -- so a fail-closed gate blocks any signed corroboration unless the quorum is genuinely cross-plane, passes, names the candidate, and carries a verified enrolled approval. | LBA-REQ-088 captured a genuine crossPlane machine quorum, but a quorum alone is not the machine corroboration GATE: ADR-0018 (gateReleasePublish) is the quorum PLUS a recorded enrolled human sign-off over that exact quorum. The shipped 1.0.0 had a sign-off but over the SINGLE-PLANE quorum; an honest re-seal needs the enrolled reviewer to sign over the genuine crossPlane quorum. The sign-off is signed with the reviewer's local Ed25519 key (never committed); the agent must not synthesize it. | `reviewer-workstation/sign-release-quorum.mjs` is a deterministic, offline signing helper (the reviewer signs the committed quorum's bundleDigest locally; the private key never leaves the reviewer). `experiments/acg-quorum/signed-cross-plane-corroboration.mjs` (schema signed-cross-plane-corroboration@1) REUSES gateReleasePublish + requires crossPlane + the consensus names the candidate; the committed receipt records extension 1.0.0 @ 2a0352c + the enrolled maintainer-role sign-off, verified against the committed allowlist. | `node experiments/acg-quorum/signed-cross-plane-corroboration.selftest.mjs` (7/7: a signed crossPlane quorum validates; a single-plane, non-pass, un-enrolled, forged, unnamed, or tampered receipt fails closed) + the committed-receipt check, gated by `acg-signed-cross-plane-corroboration`. |
| LBA-REQ-090 | The system shall re-seal the 1.0.0 composite release decision over the genuine cross-plane quorum -- binding the crossPlane machine corroboration (LBA-REQ-089) to a signed human visual PASS of the byte-reproducible candidate over one net-staged candidate -- so a fail-closed gate blocks the composite unless its machine quorum is genuinely cross-plane, both gates carry verified enrolled sign-offs, and all bind to one candidate. | LBA-REQ-089 re-sealed the MACHINE corroboration, but the shipped 1.0.0 COMPOSITE decision (ADR-0051, the capstone binding the machine gate to the human visual gate over one net-staged candidate) still stood on the single-plane quorum. The extension runtime (src/out/media) is byte-identical from the originally-reviewed 1.0.0 (1054b07) through the quorum commit (2a0352c), so the reviewer's original genuine review re-binds to the byte-reproducible, cross-plane candidate. | `reviewer-workstation/sign-visual-verdict.mjs` (deterministic offline visual-verdict signer). The genuine composite `reviewer-workstation/composite-release-decision-receipt.json` (collapsed to the crossPlane re-seal, ADR-0073) is assembled via the REUSED composite verifier from the crossPlane quorum (LBA-REQ-088) + the enrolled machine sign-off (LBA-REQ-089) + a signed WINDOWS_VM visual PASS (vsix 2ec7bd31 @ 2a0352c) + the genuine WIN staging -- all 5 bindings hold, quorum crossPlane, both gates signed by the enrolled sign-off identity (maintainer role). verify-composite-release now REQUIRES crossPlane. | `node reviewer-workstation/crossplane-composite-reseal.selftest.mjs` (the committed crossPlane composite validates as proven + its quorum is crossPlane; verify-composite-release clears it + rejects a single-plane variant) gated by `acg-crossplane-composite-reseal`. |
| LBA-REQ-091 | The system shall ingest a live mesh-run dispatch and the actors' returned plane-tagged receipts into a run-bound actor-tasking + receipt-collection bound to the dispatchId -- so a fail-closed gate blocks fulfillment unless every collected receipt provably ran the dispatched benchmark on a tasked plane. | The fan-out (LBA-REQ-076) validates COMMITTED tasking + collection fixtures, but a LIVE run must bind the actual dispatch (the workflow `client_payload`) + the actors' returned receipt artifacts into that contract; nothing governed that ingestion step, so an agent-driven live run could feed the fulfillment gate a receipt set assembled outside the real dispatch. | `meshIngest.mjs` reads a validated live dispatch (`requestOk` + identity self-consistency, LBA-REQ-074) + a folder of `returned-receipt@1` files and REUSES the LBA-REQ-076 fan-out (`deriveTasking` + `buildCollection` + `validateTasking` + `validateCollection`) to produce a run-bound tasking + collection bound to the `dispatchId`; fails closed on an uncovered plane, a declared/receipt plane mismatch, a receipt identity mismatch, an unbound task, a duplicate actor, a malformed dispatch, or a malformed returned receipt. | `node experiments/mesh-fulfillment/meshIngest.selftest.mjs` (8/8); gated by `mesh-run-ingest`. |
| LBA-REQ-092 | The system shall corroborate a run-bound receipt collection across its planes and compare the planes' benchmark metrics -- so a fail-closed gate blocks a cross-plane result unless the collected receipts span >= 2 distinct OS-planes, every plane's benchmark PASSED, and each re-derives the dispatched benchmark identity. | LBA-REQ-091 binds a live dispatch + returned receipts into a run-bound collection, but nothing consumed it to a single cross-plane verdict + comparison; "corroborated + compared" (the campaign milestone) was ungoverned over the ingested receipts. | `meshCorroborate.mjs` (`corroborateRun`) corroborates the collected plane receipts cross-plane (>= 2 planes, all PASS, each re-deriving `dispatchIdentity{metric,workload,n}` = the collection identity) + REUSES benchmark-store `compareRuns` (LBA-REQ-010) for the WIN-vs-LINUX delta, emitting a run-bound `mesh-cross-plane-report@1`; fails closed on a single-plane collection, a non-PASS plane, an identity mismatch, a malformed collection, a non-trend receipt, or a plane mismatch. | `node experiments/mesh-fulfillment/meshCorroborate.selftest.mjs` (8/8) + the committed two-plane collection corroborates; gated by `mesh-cross-plane-corroborate`. |
| LBA-REQ-093 | The system shall pin the exact Node.js version that packages the `.vsix` in a repo-root `.nvmrc` sourced by every release-path workflow, so a fail-closed gate proves the reviewed build and the CI publish build use the identical Node version and cannot drift across a Node minor. | LBA-REQ-085/086 make the `.vsix` byte-reproducible within a Node major, but the packaged bytes are reproducible only within an EXACT Node version -- a Node minor can perturb them -- and every release-path workflow pinned `node-version: '24'`, which floats to the latest 24.x in the runner cache, so a future minor could silently drift CI's sha from the reviewed sha and re-break the reviewed==shipped gate at publish, the most expensive place to find it. | A repo-root `.nvmrc` pins the exact version (`24.19.0`); `extension-release.yml`, `vsix-cross-plane-repro.yml`, and `acg-cross-plane-corroboration.yml` source it via `node-version-file: .nvmrc` (no floating literal); `lba release-preflight` asserts the local Node equals `.nvmrc`. | The gate `release-path-node-pinned` proves `.nvmrc` pins an exact version and every release-path workflow sources it (pinning no floating literal), and the `scripts/lba.mjs` selftest proves the exact-version preflight (an equal Node clears, a later 24.x fails). |
| LBA-REQ-094 | The extension shall contribute discoverable compound VS Code tasks for agent preflight, local standards governance, reviewer mesh readiness, and release-candidate verification, so human operators can execute the governed workflows without reconstructing command sequences. | Marketplace users do not receive repository `.vscode` tasks, and repeated manual command entry caused signed review failures. The release governance pass also depends on local access to `svelderrainruiz/repo-standards-review`, its published Linux-container workbench, and the local governed standards corpus. | A `labviewBenchmarkActor` TaskProvider launches a packaged runner with VS Code's Node runtime. The governance task requires a local standards checkout, the eight-PDF standards corpus, Docker Linux mode, and the published `assurance-workbench:main` release-gate profile; it mounts the corpus read-only and compound tasks stop on the first failure. | `npm test` proves the provider exposes all four named tasks and uses `ELECTRON_RUN_AS_NODE`; `human-task-shortcuts` in `verify-local-gates` proves the runner's local-checkout, standards-corpus, Linux-engine, workbench-image, and fail-closed wiring. |
| LBA-REQ-095 | The system shall bind extension, AGENTS, `lbabus`, and human-task SemVer to one release definition, emit deterministic noninteractive task receipts, and admit a stable Marketplace release only after its bytes match the canonical GitHub Release, so review chronology and released system identity cannot drift. | Signed 1.4.1 review rejected unindexed task output, ambiguous clocks, independent internal versions, and Marketplace-first publication. | `release-components.json` is checked by a repository precommit hook and local gate; tasks use dedicated terminals and indexed UTC/monotonic receipt events; the publish workflow requires and hashes the existing GitHub Release VSIX before stable `vsce publish`. | `test/human-task-runner.mjs`, `test/release-components.mjs`, and the `release-component-versioning` local gate prove clock/index receipts, drift rejection, final staged metadata, target-main release cutting, and GitHub-first stable publication. |
| LBA-REQ-096 | The generated agent contract shall preserve the exact standards-workbench score and conservatively overlay every `-` Missing Proof cell with evidence-counted candidate risk and artifact-dependent forward actions, so a static PASS cannot be mistaken for release readiness. | repo-standards-review correctly found the repository artifacts mature, but its six `-` cells did not represent human, hosted, cross-plane, immutable-release, Marketplace, or experiment-lifecycle proof. | `standards-score-baseline.json` and `release-risk-baseline.json` retain both score layers; a pure evaluator derives 12/28 BLOCKED, requires committed artifacts for present proof, and fails on drift; Governance Review and AGENTS expose all six risks/actions. | `test/release-risk.mjs` plus `standards-release-risk-baseline` prove score derivation, artifact resolution, gate completeness, exact workbench identity, AGENTS awareness, and receipt wiring. |
| LBA-REQ-097 | The system shall classify every experiment lifecycle and continuously verify before verdict that prohibited experiments do not reach production and the local CHANGELOG/system-version/test/gate/correspondence/package KPI is current, so prototypes cannot silently become active implementations. | Historical and exploratory directories outlive their learning; without lifecycle and production boundaries they can be reused accidentally, while end-loaded release checks allow incremental documentation drift. | RTM paths govern active experiments; an override manifest classifies the remainder; a pure verifier rejects gaps/references; quick/full local KPI scripts retain machine receipts and AGENTS states numeric targets. | `test/experiment-governance.mjs` plus `experiment-lifecycle-local-kpi` prove full inventory, prohibited-reference rejection, superseded replacement, KPI wiring, and agent guidance. |
| LBA-REQ-098 | The system shall gate autonomous actor benchmark execution through an enrolled-signer protocol that binds freshness, target plane, allowlisted workload, exact candidate identity, replay state, plus an actor-signed outcome to one request digest. | The governed mesh binds dispatch through fulfillment, but host-driven SSH and hypervisor controls cannot prove that an actor independently authorized the task or prevent a captured request from being replayed against another candidate. | `autonomousActorProtocol.mjs` builds and validates Ed25519-signed request/response envelopes over the existing bounded `bus-msg@1` transport, requiring a short expiry, requester nonce, candidate commit/tree/bundle SHA-256, local workload allowlist, one-task concurrency, content-addressed artifacts, and bounded failure codes. | `node experiments/mesh-fulfillment/autonomousActorProtocol.selftest.mjs` proves an authorized request plus signed success/BUSY outcomes while rejecting expiry, replay, unallowlisted work, tampering, un-enrolled requesters, request rebinding, and unbounded failures; gated by `mesh-autonomous-actor-protocol`. |
| LBA-REQ-099 | The system shall run each autonomous actor as a persistent cross-platform `lbabus` service that durably admits one fixed local workload per signed nonce, stores bounded artifacts in guest-local content-addressed storage, and retries cached actor-signed outcomes without re-execution. | A signed protocol alone does not own live delivery, restart state, one-task concurrency, constrained subprocess invocation, or response loss; SSH-per-task would retain the host as the execution plane. | Linux uses the Node 24 service/daemon with systemd; Windows uses a native Windows PowerShell 5 daemon, Startup persistence, fixed-path Git OpenSSL Ed25519, and a fixed PowerShell LabVIEWCLI workload. Both bind the same `bus-msg@1` metadata and signed protocol without request-derived commands. | `node scripts/lba.mjs actor-service-check` runs 31 protocol/service/daemon/PowerShell cases, including canonical JSON and digest parity with `attest.mjs`; live Windows evidence proves reboot persistence, enrolled request verification, fixed LabVIEW result `3`, and an actor-signed response accepted by `validateActorResponse`; gated by `mesh-autonomous-actor-service`. |
| LBA-REQ-100 | The system shall reduce a complete signed cross-plane autonomous actor response set of at least three distinct actors to one fail-closed candidate-bound consume decision. | The live N=3 proof required manual request/result correlation and decision assembly, so a missing, duplicated, forged, wrong-task, wrong-answer, or candidate-drifted response could be mishandled outside the actor protocol. | `autonomousN3Controller.mjs` builds one signed actor-bound request per roster entry and revalidates every requester envelope, actor signature, task, plane, exact candidate, unique response, `SUCCESS`, and fixed known answer before emitting `autonomous-n3-decision@1` with `consume:true`. | `node experiments/mesh-fulfillment/autonomousN3Controller.selftest.mjs` proves the complete N=3 path across ten cases; `lba actor-n3-decide` emits the same decision from explicit dispatch/response/key/sealed-descriptor files; gated by `mesh-autonomous-n3-controller`. |
| LBA-REQ-101 | The system shall expose the lifecycle and ordered evidence of a local active LabVIEW capture through a pathless, read-only MCP resource contract. | ProjectBuddy #250 needs timely frame/event reads while LBA capture remains active, but the separate stdio MCP server cannot access the extension process's in-memory `activeCapture` and host-specific storage paths are not a stable consumer interface. | `active-capture-session@1` assigns an opaque UUID and lifecycle (`capturing`, `finalizing`, `stopped`, `failed`) to each run. `resources/list` exposes only bounded metadata/session URIs; `resources/read` returns a session/batch or an explicitly requested frame resource. Batches preserve frame/sample sequence and capture timestamps, mark gaps/partial writes, enforce a per-frame size bound, and never expose absolute paths or frame bytes by default. Reads never mutate capture. | `test/active-capture-mcp.mjs` exercises fake Global Storage roots and spawned stdio MCP for pathless discovery, lifecycle, ordered batch cursors, explicit frame resources, and fail-closed malformed/partial/path-traversal cases; gated in `npm test`. |

| LBA-REQ-102 | The system shall record an explicitly requested Windows desktop workload at a bounded operator-selected cadence without locating or launching LabVIEW. | A standalone synthetic UI live proof must not depend on NI activation or inherit an unreviewable 12-fps inference queue. | A separate Capture Desktop command records `desktop-capture` with an integer interval of 1 through 120 seconds (default 60), emits the existing pathless lifecycle/resources, and uses the existing stop/finalization path; Capture LabVIEW Launch retains its own rate (up to `captureMaxFps`, LBA-REQ-112). | Host-free activation, argument, cadence, and lifecycle fixtures in `npm test`; Windows desktop execution remains a separate live-proof gate. |
| LBA-REQ-103 | The system shall publish the repository wiki as an Obsidian vault generated from `docs/` by the shared repo-standards-review generator, in which every requirement page links its test. | The operator could not open the wiki in Obsidian (1.5.2 Marketplace rejection, #64), and hand-maintained pages drift from the governed sources, so the wiki is derived from `docs/`; the ecosystem wiki standard and its registry export need the one shared generator. | `.repo-standards-review/wiki_generate.py` under `.wiki-generator.json` passes with no problem and writes one page per RTM requirement and per test-plan item, every requirement page lists its `TestID`, two runs are byte-identical, `.obsidian/app.json` and the open-in-Obsidian how-to are present, no aliased wikilink remains outside code in the generated wiki, `--out` refuses the member root, its parent and an unrelated non-empty directory, and three negative controls fail closed; after publishing, `--check` finds no drift in a fresh wiki clone. | The `wiki-vault` gate in `verify-local-gates` (T-103); the `wiki-publish` workflow verifies the published wiki with `--check`. |
| LBA-REQ-104 | The system shall verify a fork's wiki-submission issue against upstream's own test definitions, treating fork content strictly as data, and label it attested or not-attested, with a partner allow-list, held outside the repository, that rejects everything while unset or empty. | Only evidence that upstream re-verified without running fork code may be called attested (#112). | `scripts/wiki_submission.py` rejects an unlisted submitter first, then oversize, malformed, tampered, traversing or unknown-test submissions, and accepts a matching one, in offline fixtures; an unset or garbage allow-list rejects all, and a canary login never appears in any output or in the tree. | `node test/wiki-submission.mjs` (T-104). |
| LBA-REQ-105 | The system shall correlate a local capture's GPU samples, agent cues and screen frames on the capture's own time base and export the frames between two markers as a local clip, returning only metadata over MCP. | A local model needs the GPU load, its own cues and the screen between two instants on one clock, without screen pixels leaving the machine (#134). | GPU samples are taken from the nvidia-smi timestamp column at the existing cadence, or recorded unavailable with a reason; `add_capture_marker` and automatic GPU cues reuse the user-click nearest-frame grab; `export_capture_clip` and the Export Clip command write an H.264 MP4 and a receipt inside the capture. | Host-free parser, cue, clip-plan, CLI, MCP and viewer fixtures in `npm test`; a real nvidia-smi parse and a real ffmpeg clip are recorded on the PR. |
| LBA-REQ-106 | The system shall run one local-model loop without an editor: record a desktop or test-source capture in the extension's format with CPU/RAM and GPU samples, send a prompt to a local Ollama model through the MCP bridge, mark prompt sent, first token, response done and the GPU edges, export a clip around them, and print one metadata-only receipt. | The operator needs to see what a local model does to the GPU and the screen in one command on the machine that holds the screen, Windows first, without VS Code (#134 slice 4). | `node out/mcp/localModelLoop.js` writes `run-<uuid>/capture.json` with the extension's frames, samples and markers, three loop cues and the automatic GPU cues, `clips/clip-<from>-<to>.mp4` from the earliest of prompt sent and the first GPU cue minus 1 s to response done plus 1 s, and one JSON receipt; each prerequisite failure has its own message and exit code. | Host-free argument, planning, Ollama-stream, cue-order and receipt fixtures in `npm test`; a real run with a local Ollama, nvidia-smi and ffmpeg is recorded on the PR. |
| LBA-REQ-107 | The system shall order a capture's frames by the number in `frame-<n>.png`, never by the file name. | ffmpeg's `frame-%05d.png` is a minimum width, so frame 100,000 (8,333.25 s at 12 fps) is `frame-100000.png`; a text sort puts it before `frame-99998.png` and gives every later frame the wrong index and earlier frames negative `tMs` (#1). | A capture folder holding `frame-99998.png` to `frame-100001.png` assembles in that order with `index` 0 to 3 and rising `tMs`; other names are skipped and equal numbers fall back to the name. | Test (T-107) |
| LBA-REQ-108 | The extension shall write every capture's run folder under the configured capture storage root and refuse to start a capture when that root is missing, not writable or short of free space. | The operator records to a drive he chooses (for example a USB drive at `D:`) instead of the extension's global storage on the system drive, and a long capture can fill a drive, so the check runs before LabVIEW, ffmpeg or the sampler start (#3). | `labviewBenchmarkActor.captureStorageRoot` (absolute; empty keeps the global storage) receives `captures/run-<uuid>/`, and the correlator, clip export and MCP capture tools read the same folder; a missing configured root (never created), a file, an unwritable folder or less free space than `labviewBenchmarkActor.captureMinFreeGiB` (default 50) refuses the capture with the path and both numbers, leaving no run folder and starting no process. | Test (T-108) |
| LBA-REQ-109 | The extension shall stream every desktop and LabVIEW-launch capture through a fixed-size RAM ring before its frames reach the capture storage root, keeping every frame's time (LBA-REQ-117) even when the drive falls behind. | Frames are produced at the rate the host ingests, up to `captureMaxFps` (default 12, LBA-REQ-112), whatever the drive does; a USB drive that stalls for a moment must cost ring space, not frames or timing, and the mprr zero-copy ring (ADR-0005) is the store that absorbs it before the TDMS drain of #3. | ffmpeg pipes PNG frames into one preallocated `labviewBenchmarkActor.captureRingMiB` ring (default 256, admitted only when free RAM is at least twice the ring); each frame is stamped with its time (LBA-REQ-117) and its arrival tick and written from the ring to its file, which keeps that time as its mtime; a frame that does not fit is kept as a short packet in `frames.jsonl` with no file; each packet reaches `frames.jsonl` as soon as its frame is written or deferred, with a bounded number waiting in RAM; stop waits for the recorder to close and for the drain, writes `ring.json`, and fails when the drive, the stream or the recorder did. | Test (T-109) |
| LBA-REQ-110 | The extension shall write the first frame of each second of every desktop and LabVIEW-launch capture from the RAM ring into a TDMS image series in the run folder, in the wei05 layout, without ever slowing the ring or the PNG capture. | The operator reviews captures as TDMS in Measurement Data Viewer (`wovalab.tdms-viewer`), and converting after the capture with wei05 `build` doubles the work and the wait (#3 slice 3). | With `labviewBenchmarkActor.captureTdms` on (default), a worker thread writes each stream's `images-00001.tdms` and `.tdms_index`, whose image segments and their index entries are byte for byte what wei05 `build` writes (LBA-REQ-111), and its `index.json` in the wei05 layout that `pull` reads; admission keeps 256 MiB of RAM for it; a busy worker skips frames instead of holding the ring; low space, an unsupported PNG or a dead worker stops TDMS with a warning and the capture goes on, and a dead worker's series are recovered from their journals; stop writes `tdms.json` and names the split to open in Measurement Data Viewer. | Test (T-110) |
| LBA-REQ-111 | The extension shall separate the frames of every desktop and LabVIEW-launch capture into streams by PNG format and announce each stream with a short header before its first frame, in `frames.jsonl` and at the start of every TDMS split of that stream. | A capture can change resolution while it runs, and a viewer that depends on the resolution for display must know it before it reads an image (#3, operator steer). | Size, bit depth, colour type and interlace each start a new stream and a format seen before rejoins its stream; `frames.jsonl` holds each stream's header before its first packet and `ring.json` counts each stream; each stream has its own TDMS series in `tdms/stream-<n>-<W>x<H>/`, and every split starts with a metadata-only segment setting `Stream`, `Width`, `Height`, `PixelFormat` and `SourceFormat` on group `Images`, followed by image segments byte for byte as wei05 `build` writes them; the Output channel names each stream's split. | Test (T-111) |
| LBA-REQ-112 | The extension shall take as many frames of a LabVIEW-launch capture as the host ingests, up to the maximum frame rate set in `labviewBenchmarkActor.captureMaxFps`, and write no copy of a frame to reach that rate. | A fixed 12 fps made ffmpeg pad a slow host's capture with copies of frames, which cost the ring, the drive and TDMS without adding information, and gave the operator no way to keep the capture from starving the workload it measures (#8, operator steer). | `captureMaxFps` is a number of at least 1 with no upper limit (default 12; fractions such as 12.5 and 1.3 allowed), and any other value is refused before a run folder or process exists; ffmpeg grabs at `-framerate <maximum>` and writes only the frames it grabbed (`-fps_mode passthrough` from ffmpeg 5.1, `-vsync passthrough` before or when the version is unknown), for Capture Desktop as well; GNOME Wayland records at the maximum rounded up, and Stop keeps at most one of its frames in each 1/maximum slot, with no copy and no resampling, each timed by its own timestamp in the recording; `capture-meta.json` and `capture.json` record the maximum, and the Output channel names it, the passthrough option and the rate achieved. | Test (T-112) |
| LBA-REQ-113 | The extension shall record, in every GPU sample of a capture, each NVIDIA GPU's dedicated memory in use with the card's dedicated memory total and the card's temperature as the NVIDIA driver reports it, and say which of them a GPU or its driver did not give. | The operator reviews what a workload does to the GPU: how much of the card's own memory it fills and how hot the card runs, as the driver reports them; memory used without the total cannot show how full the card is, and the memory temperature is not what he asked for (#9, operator steer). | Each one-shot nvidia-smi sample asks for `temperature.gpu` and `memory.total` after `utilization.gpu`, `memory.used` and `power.draw` (never `temperature.memory`); `[N/A]` stays null, and at Stop each GPU in `gpu.json` lists in `neverReported` the sampled fields it never gave a number for; when nvidia-smi rejects a field of the full query (its `is not a valid field to query` line or exit code 2) but answers the base one, every later sample asks the base query and `queryFallback` names `temperature.gpu`, `memory.total` and nvidia-smi's reason, which `capture.json` and the Output channel carry, while any other failure is one failed sample and the next sample asks the full query again; the frame correlator shows each GPU's dedicated memory with the total in its label and the share beside the value, and the temperature in °C as its own curve, saying "not reported by this GPU" or "not sampled" instead of a number, judged from all of the GPU's samples, not only those nearest the frames. | Test (T-113) |
| LBA-REQ-114 | The extension shall add a frame-correlator marker only when the user asks for one, at the frame under the reference line, with the label the user typed. | A click on the timeline put a marker where the pointer was, with no label, and the field's double-click wrote two in 1.6.7; the person reviewing a capture places a marker on purpose and names it (#10). | The **Add marker** button, Enter in the label field, and M while the field does not have focus each add one `user-marker` at the reference-line frame, with that frame's `tMs` and image; the label is trimmed and at most 80 characters (the `validateMarkerLabel` check that agent cues use), a longer one is refused, and the field shows the characters left and clears after each marker; the host answers each add, and a marker `capture.json` did not store (it could not be read or written, the label was refused, or it holds an exact twin) leaves the page, with its label back in an empty field and a message saying why; while the field has focus every key edits the field only; a click, drag or double-click on the timeline only moves the reference line; markers stored as `user-click` stay readable. | Test (T-114) |
| LBA-REQ-115 | The extension shall let the user remove any marker of a capture, from the frame correlator with Undo or from a capture on disk, and let an agent remove one marker through MCP. | Nothing removed a marker: a stray click or a 1.6.7 double-click twin stayed in `capture.json` and in every clip, and an agent could not take back its own cue (#10). | The correlator lists every marker in time order (frame, time, kind, label, ×), twins as separate rows; a row or a pin selects its marker; ×, Delete and Backspace remove the selected marker at once and offer Undo; Undo and Ctrl+Z put back the latest removal first, with its id, label and place in `capture.json`, once the host has stored it again; an Undo the host could not store leaves the marker removed, says why and can be tried again; [ and ] go to the previous and next marker; the host removes the first stored marker with the same `id`, `kind`, `instantMs` and `frameIndex`, leaves `capture.json` unchanged when none matches, and names each removal and restore in the Output channel; **Remove Capture Markers…** lists the markers of the latest or a picked capture with exact twins preselected and removes the chosen ones in one write, or nothing when the markers changed while the pick was open; the MCP tool `remove_capture_marker` removes one marker by `id` or `markerIndex` and refuses an id that several markers have. | Test (T-115) |
| LBA-REQ-116 | The extension shall tell the user and record in `capture-status.json` when a capture's frame source stops or stops delivering frames, with the reason, the time of the last frame and the frame count. | ffmpeg that exited during a capture was only named in the Output channel, so nobody waiting on the capture knew that it had stopped taking frames, and a recorder that stops sending frames without exiting said nothing at all (#17, upstream #146). | A recorder that exits before Stop is named with its exit code or signal and the last lines of its stderr in the Output channel and in one warning, `capture-status.json` gets `frameSource` with state `stopped`, the reason, `lastFrameAt` and `frames`, the recorder is not restarted and Stop assembles the frames it sent; on the ffmpeg ring path no frame for longer than the larger of 5 s and 10 frame periods marks the source `stalled` with one warning and an Output line, and the next frame marks it `running` again; while capturing, `frames` and `lastFrameAt` are rewritten at most once a second and only when they changed, never once per frame; GNOME Wayland reports only an exit. | Test (T-116) |
| LBA-REQ-117 | The extension shall time each frame that ffmpeg records for a desktop or LabVIEW-launch capture by when ffmpeg grabbed it and, from the first grab time it cannot trust, by each frame's arrival for the rest of the capture, recording which clock it used and why. | A frame was timed when its PNG finished arriving on ffmpeg's stdout, behind ffmpeg's encode pipeline, so every frame, marker and frame-to-resource alignment was late by 0.35 to 0.9 s at a 12 fps maximum (the operator's 1.6.7 capture with a DETT trace: event → redraw p50 566.7 ms, p95 868.2 ms), while gdigrab and x11grab already stamp each frame with the wall clock when they grab it (#19). | When `<ffmpeg> -hide_banner -h filter=metadata` lists `direct`, ffmpeg runs in the run folder with `-copyts`, a metadata filter that lists each frame's grab time in `frame-grab-times.txt` and `-enc_time_base 1/1000000`, and each frame's packet `epochMs`, stream header, mtime, TDMS time and `capture.json` `tMs` follow that grab time; a grab time not listed when its frame arrives, not finite, equal to or earlier than the previous frame's, more than 50 ms after the wall clock or older than 60 s plus two frame periods times that frame and every later one by its arrival, with one Output line; `capture-meta.json` and `capture.json` `meta` record `frameClock` (`recorder`, `arrival`, or `recording` on GNOME Wayland) and, for `arrival`, the reason and the first frame; with a painted clock in the offline Windows Sandbox, frame time − painted time has p50 within ±20 ms and p95 of its absolute value at most 40 ms. | Test (T-117) |
| LBA-REQ-118 | The extension shall detect whether a 64-bit DIAdem release that the pinned DIAdem Reviewer Station supports is installed and set `labviewBenchmarkActor.diademAvailable`, without starting DIAdem or reading its license. | G25 brings the DIAdem Reviewer Station to DIAdem license holders through LBA 3.0.0, and DIAdem and the NI License Manager enforce the license, so LBA only detects DIAdem and offers the station where it can run (ADR-0097; ecosystem SYS-REQ-071, D13). | On Windows the extension reads only the 64-bit registry view: the registration of the `DIAdem.ToCommand` ProgID and the version of the DIAdem it registers, which it compares with the pinned station's `diadem-support.json`; it creates no `DIAdem.ToCommand` object and reads nothing of the license; the key is false on other platforms, when the registration is absent or unreadable and when the release is not supported; while it is false the two station commands are hidden and nothing prompts or warns. | Test (T-118) |
| LBA-REQ-119 | The extension shall offer **Open Capture in DIAdem Reviewer Station** for the latest or a picked capture, which converts the capture with the pinned station into `labviewBenchmarkActor.drsStationRoot` and opens it in DIAdem VIEW, writing nothing inside the capture's run folder. | A license holder reviews a capture's frames, curves and traces on one time base in DIAdem, and DRS ADR-0016 lets data flow only from LBA's files to the station's root (ADR-0097; ecosystem SYS-REQ-074, D13). | The command runs the pinned station's entry command with the run folder and the station root and reads back only its exit code and one line of cause; an empty or relative `drsStationRoot`, and one equal to or inside any run folder, is refused before the station runs, as DRS-REQ-014 refuses it; every file of the run folder keeps its name, size and SHA-256 and none is added; a refusal or a station failure gives a one-line cause and a fix hint in a warning and in the Output channel; no capture byte is sent over the network. | Test (T-119) |
| LBA-REQ-120 | The extension shall offer **Review Ecosystem Requirements in DIAdem**, which opens a requirements snapshot in the station's Ecosystem Review: the file named by `labviewBenchmarkActor.requirementsSnapshot` when it is set, else the latest ecosystem release asset `ecosystem-requirements.json` whose SHA-256 matches that release's `SHA256SUMS`. | G25 asks that a reviewer can see each ecosystem repository's requirements status and API confidence level; the ecosystem's CI builds a snapshot for each release and the concentrator builds a local one on the operator's laptop, and the station only shows it (ADR-0097; ecosystem SYS-REQ-067, SYS-REQ-070; DRS ADR-0018). | A set setting is read as a local file and nothing is downloaded; otherwise the asset of the latest release of github.com/svelderrainruiz/ecosystem is downloaded without credentials into the extension's global storage and used only when its SHA-256 matches its `SHA256SUMS` line; a mismatch, a missing asset, an unreadable file or a `schema` other than `ecosystem-requirements@1` is refused with a one-line cause before the station runs; the snapshot reaches the station unchanged, and every confidence is shown with its label (`heuristic` below L4). | Test (T-120) |
| LBA-REQ-121 | The extension shall carry one pinned DIAdem Reviewer Station release named by version and SHA-256 in `drs-pin.json` and refuse to run a station whose bytes do not match. | One install gives a license holder the station at a version tested with that LBA, while DRS keeps its own repository and releases (ADR-0097; ecosystem SYS-REQ-073, D14; DRS ADR-0016). | The VSIX holds the pinned DRS release archive, byte for byte as the DRS release published it, and `drs-pin.json` with the DRS repository, version, archive name and SHA-256; before each run the extension checks the archive against the pin and the station files it runs against the archive, and a changed byte is refused with a one-line cause; the VSIX holds no NI binary, help file, manual or licensed example. | Test (T-121) |
| LBA-REQ-122 | On a supported Windows host with `labviewBenchmarkActor.dettTrace` enabled, the extension shall record the workload interval of an opted-in LabVIEW run with DETT and save one `.det` trace and its `.txt` export under the run folder's `NITraces` directory. | NI documents DETT through its UI, not a supported automation API; a bounded, local trace pair lets DRS correlate DETT events with the same run without claiming that the trace measures LabVIEW cold-start time (ADR-0098; DRS ADR-0014). | LabVIEW is ready and its VI Server endpoint belongs to the process LBA launched before DETT connects; DETT is tracing before the workload/capture interval starts and stops after it ends; DETT-only `NITraces` contains exactly newly written `dett.det` and `dett.txt`, absolute-time, tab-delimited, with DRS-required columns; when `ioTrace` is also enabled, the directory additionally contains the two I/O Trace files required by LBA-REQ-126; metadata records the trace interval and whether it is complete, partial, overflowed or failed; DRS accepts the run folder (DRS-REQ-009). The preceding LabVIEW process startup is explicitly outside this trace interval. | Test (T-122) |
| LBA-REQ-123 | Before starting a DETT trace, the extension shall configure and read back the approved capture profile and export options. | DETT defaults include event types beyond the requested set and retain only 100,000 events by default, discarding the oldest; an unverified profile can omit required events or silently lose the beginning of a trace (ADR-0098; DRS ADR-0014). | The proposed profile selects Errors (Show all), Memory Allocations (threshold 1,000 bytes), Queues and Notifiers, Reference Leaks, User-Defined Trace Events and VI Execution; deselects Event Structures and User Events; sets VIs to Show all; sets Maximum Events to 1,000,000 with When Exceed Limit = Stop Tracing and logging off; and sets Absolute time and Tab delimiter. DETT is not started if any setting cannot be read back. Ecosystem discussion #25 D16 approved this profile for implementation; a live trace needs its own authorization. | Test (T-123) |
| LBA-REQ-124 | The extension shall refuse DETT tracing unless it can prove that the configured LabVIEW VI Server and DETT processes belong to this run and that the Windows session can be safely driven. | A port probe alone can reach another LabVIEW instance; UI automation of an unknown process or locked desktop is unsafe, and installed NI versions may use different VI Server ports (ADR-0098). | The runner reads the launched LabVIEW version's `LabVIEW.ini` for its VI Server port, requires the port to have been unused before launch and to be owned by the launched LabVIEW PID afterwards, and selects the exact instance in DETT rather than assuming auto-selection. It refuses an already-running DETT, unsupported DETT version, disabled or inaccessible VI Server, missing instance, locked/non-interactive session or unknown dialog with a distinct exit code and one cause line. It uses UI Automation control patterns only; it sends no synthetic keystrokes or mouse input and never stops processes it did not start or saves/discards LabVIEW files. | Test (T-124) |
| LBA-REQ-125 | The extension shall run an agent-supplied workload command inside a DETT-assisted capture and preserve the DETT pair, and the NI I/O Trace capture and export when enabled, when that command fails or times out. | An agent must receive the workload result separately from trace completeness, while partial trace evidence remains available for diagnosis without exposing run paths or trace contents over MCP (ADR-0098; ADR-0099; LBA-REQ-055). | The command is an argument vector with no shell and a finite timeout; normal exit, timeout and thrown failure all reach DETT Stop, Save and Export and, with I/O Trace enabled, its end marker, Stop Tracing, Close IO Trace and CSV export, followed by cleanup of processes started by the runner. `capture-status.json` records the workload exit/timeout/error separately from each trace's state (`complete`, `overflowed` for DETT, `partial` or `failed` with cause); MCP returns status and counts only, never paths, VI names or trace contents. | Test (T-125) |
| LBA-REQ-126 | On a supported Windows host with `labviewBenchmarkActor.ioTrace` and `labviewBenchmarkActor.dettTrace` enabled, the extension shall record NI I/O Trace over the same workload interval as DETT and save one `.nitrace` capture and its `.csv` export under the run folder's `NITraces` directory. | DRS ADR-0014 expects the I/O Trace capture beside the DETT pair in the same session. NI documents LabVIEW VIs that launch I/O Trace, log to a file, log a message, stop and close it, and documents export only in its UI; file logging keeps every call, unlike the 1,000-call capture window (ADR-0099). | The runner calls only NI's I/O Trace VIs, from a source-only helper VI that LabVIEW CLI `RunVI` runs in the LabVIEW process proven by LBA-REQ-124. Start Tracing (Capture to File, mode `create`) writes `iotrace.nitrace` and a begin marker before the workload/capture interval starts; an end marker, Stop Tracing and Close IO Trace follow its end. `iotrace.csv` is exported from the reopened `.nitrace` through File » Export (Comma Delimited). `NITraces` then holds exactly `dett.det`, `dett.txt`, `iotrace.nitrace` and `iotrace.csv`. The status is `complete` only when every helper call succeeded and both markers appear in the export. DRS accepts the run folder (DRS-REQ-009). | Test (T-126) |
| LBA-REQ-127 | The extension shall refuse any NI I/O Trace launch without a run-scoped safe-start confirmation, and refuse recording unless no NI I/O Trace instance runs before the run, no LabVIEW process other than the launched one runs, and the documented I/O Trace capture options read back as required. | NI allows one I/O Trace instance, and Launch IO Trace has no capture-off input: saved startup preferences can record or log before a post-launch check. I/O Trace records the NI API calls of other applications and slows the whole system; a pause-and-dialog error action would block an unattended run, Large buffer mode records up to 64 KB per buffer, and a split log adds a second `.nitrace` that DRS-REQ-009 refuses (ADR-0099). | Before each launch, including export, require confirmation from the operator or separately authorized setup executor that capture on launch and Log to File were verified off for this account/installation, I/O Trace was closed and preferences have not changed; it is valid only for this run. Before Start Tracing, read back without changing all five required options and cancel Options. An unexpected active capture or startup mismatch invalidates confirmation, stops/closes only the owned instance and reports failure with possible launch-time capture, not a prevented-capture claim. Each refusal has a distinct exit code and one cause line. The runner never prepares or writes I/O Trace preferences, deletes a previous destination's files, or stops a foreign process. `capture-status.json` marks the run `ioTraceActive`, so its timings are not taken for untraced ones. | Test (T-127) |
| LBA-REQ-128 | The extension shall record in `capture-status.json` when a capture's TDMS writer stops or commits no frame for longer than its stall threshold while frames still arrive, with the reason, the stop code, the frames written and the time of the last frame written. | A TDMS stop was only named in a warning and the Output channel, and its code reached only `tdms.json` at Stop. A live capture showed TDMS commits stalling while frames continued, with no stop event, so `capture-status.json` still read as a healthy capture to an agent polling it (#182). | `capture-status.json` gets an optional `tdms` object in the capturing beacons and the final `stopped` or `failed` beacon, with `state` (`writing`, `stalled` or `stopped`), `code` (the stop code, such as `TDMS_LOW_SPACE`, or `TDMS_START` when the sink could not start; null otherwise), `reason`, `framesWritten`, `lastFrameAt`, `stallThresholdMs` and `updatedAt`; a stop rewrites the capturing beacon at once with its code; frames that TDMS could take but does not hand over, while no TDMS frame has been committed for longer than `stallThresholdMs` (20 s, `TDMS_STALL_MS`), mark it `stalled` once, with an Output line and a rewrite, and its next commit marks it `writing` again; frames are seen as they arrive, so a PNG write that never completes does not hide a stall, and a frame the ring defers is not awaited as an offer; the first frame of each second of a stream to arrive is awaited with its arrival until it or a later frame of that second is offered or its second is taken, and a frame of a second already taken is not; the stall is measured from the oldest awaited frame's arrival or the last commit, whichever is later, and the wait ends only when none is awaited or in flight and none was skipped or deferred since the last commit; the ring's capacity bounds the frames awaited; every capturing rewrite reads TDMS as it is then, none is written once Stop starts and no stall or writing-again line is told then; the stop beacon's `framesWritten` and `lastFrameAt` (the capture time of the last frame) match `tdms.json`, recovered frames included; the schema id does not change and a capture without TDMS has no `tdms`. | Test (T-128) |
| LBA-REQ-129 | The extension shall guide the developer, when a capture stops, to save the manual DETT and NI I/O Trace files into the run's `NITraces` folder, check them with the pinned station's read-only trace check, and gate **Open Capture in DIAdem Reviewer Station** on the check's verdict. | Both 3.0.0 release checks went wrong at the manual trace step: the traces were saved in the wrong places (#191, #193), and a missing DETT `.txt` export surfaced only when the station refused the run (#194). The station's `drs-trace-check@1` (DRS-REQ-024) judges a run's traces read-only (#196; ADR-0100). | On Windows, Stop creates the run's `NITraces` folder and shows a guide with Copy NITraces path, Reveal in File Explorer, Show steps (a before-capture NI I/O Trace Call history depth step, then the DETT and NI I/O Trace save steps) and Check traces; while it is open, each set of trace files whose names and sizes stay stable is checked once, with capture-recorded UTC offsets when present (ADR-0102), never a reviewer-timezone fallback; **Check Traces for Capture** checks the latest or a picked run; before DIAdem, a `fail` keeps DIAdem closed and shows each fail with its fix, any other `warn` asks with Open anyway, and a `pass` or the lone `no-traces` warn opens; a pinned station without `tools/check-traces.ps1` is named and DIAdem opens as before; Output and the status bar get the verdict, the aggregates and each finding with its fix, and no path or trace content. | Test (T-129) |
| LBA-REQ-130 | The extension shall create issues and comments only on `labview-benchmark-actor-plugins/labview-icon-editor`, `labview-benchmark-actor-plugins/actor-framework`, `labview-benchmark-actor-plugins/diadem-reviewer-station` and `svelderrainruiz/labview-benchmark-actor`, and refuse every other target, including every `ni` repository, before sending any GitHub request that writes. | The plugins copies are frozen, permanent issue homes; a finding or report must never reach ni (#203, epic #202 decision 1; ADR-0101). | Exact case-insensitive owner/name matching; before each issue or comment POST resolve the current target with GET and require the same `full_name`; refuse malformed targets, foreign forks, renames, transfers and failed resolution with zero writes; disable redirects on writes too; read-only ni access remains possible. | Host-free fake-transport tests (T-130). |
| LBA-REQ-131 | The extension shall create an issue or comment, as the GitHub account signed in to VS Code, only after showing the developer its target, title, labels, body and every attachment and receiving the developer's explicit confirmation for that issue or comment. | Issues on the public copies are permanent and carry the developer's name (#204, epic #202 decision 2; ADR-0105). | Read-only preview document, a non-modal review-complete step, then one modal per issue; cancel or dismissal writes nothing; a frozen preview is what is written; the only credential is the VS Code `github` session (`public_repo`), prompting sign-in when absent, never a token from settings, environment, disk or the gh CLI; a changed account after preview refuses with zero writes. | Host-free fake-auth and fake-transport tests (T-131). |
| LBA-REQ-132 | The extension shall offer a comment on the open issue of the target repository that contains the visible line `LBA fingerprint: <fingerprint>`, instead of a new issue, whenever one exists; each issue it files ends with that line. | A finding or report already open is commented on, not filed again (#204, decision 3; ADR-0105). | 16 lowercase hex digits; a bounded scan of every open issue (pull requests excluded) for the exact whole line; a match offers only the comment or cancel; closed issues do not block; any failure or more than 1,000 open issues refuses before the preview; a duplicate that changed while the preview was open refuses with zero writes. | Host-free tests (T-132). |
| LBA-REQ-133 | The extension shall put in a filed issue or attachment only the evidence fields of operator decision 7, with local paths and user names redacted and screenshots limited to LabVIEW and icon editor or actor-framework windows, and only for runs whose capture recorded an icon editor or actor-framework test or benchmark run at Start, and only when a valid SBOM exists for the run's machine; any other run is refused for public repositories. | All four targets are public; decision 7 is a scoped exception to the metadata-only rule, and filing needs the machine's SBOM (operator, 10 Dec; ADR-0105). | Windows drive, UNC, forward-slash, drive-relative and home paths, POSIX absolute paths (from the path start to the line end), the OS user names and the GitHub login are replaced before preview; any run whose capture did not record a matching IE/AF test or benchmark classification at Start is refused before any request; the body is built only from decision 7's structured fields, with free text and unknown fields refused, one-line fields escaped to plain text, and titles over 256 and bodies over 65,536 characters refused; attachments are refused while #221 holds; no valid machine SBOM refuses before any request, and only its SHA-256 is public. | Host-free redaction corpus and refusal tests (T-133); the machine-SBOM provider is LBA-REQ-142; native acceptance pending. |
| LBA-REQ-134 | The extension shall file a finished run's findings only from the pinned station's `drs-findings-draft@1` drafts for that run, after the developer chooses each finding and its target repository, and only through the LBA-REQ-131 to LBA-REQ-133 pipeline. | DRS v0.3.0 drafts markers, timing gaps and failed or warned trace checks read-only with stable fingerprints; LBA owns the GitHub side, so a finding reaches a public repository only after the developer picks it, chooses its target and confirms its preview (#205, epic #233). | A run without an icon editor or actor-framework test or benchmark classification, a run without a recorded review root, a station refusal, a non-zero exit or any stderr output files nothing; the output is accepted only when it is exactly `drs-findings-draft@1` (known keys only, every draft for the run folder's name, fingerprints equal to the first 16 hex digits of SHA-256 of the draft's source line built from the run, the kind and the locator (DRS's vectors are the fixture), no duplicates, lengths within the schema), and anything else is refused with nothing filed; each chosen draft goes through the LBA-REQ-131 to LBA-REQ-133 pipeline and the Output channel lists each draft's outcome under a one-line summary. | Host-free refusal and acceptance tests with DRS's fingerprint vectors (T-134, `test/finding-drafts.mjs`), `test/drs-runtime.mjs` and `test/extension-activation.mjs`; native end-to-end filing not yet accepted. |
| LBA-REQ-141 | The extension shall attach the capture account's single DETT text export (one `.txt` of any name) and single contiguous NI I/O Trace XML family (`<base>.xml` and its `<base>.NNNNNN.xml` parts, any base name), discovered as DRS discovers them, to its reserved stopped run without changing source names or bytes, using verified no-overwrite publication. | Evidence belongs to one run, not the latest inbox contents (#215, ADR-0102). | Empty inbox reservation before writers; DRS-parity any-name discovery with competing, missing-base, `000000` and gap refusal; explicit post-Stop acknowledgement; stable safe-handle verification; atomic no-overwrite destination publication; durable separate attachment state/receipt and review gate; capture-clock offset pair; no NI preference changes. | Partial T-141 planner/metadata, collection-transaction and lifecycle tests; DRS v0.3.0 pinned (#216); VMware acceptance pending. |
| LBA-REQ-142 | The extension shall rebuild the machine SBOM `%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json` with the VIPM CLI at every capture Start, and give issue filing its lowercase SHA-256 only while that file is a CycloneDX 1.5 document whose digest is the one the run's capture Start recorded. | Filing is refused until a valid SBOM exists for the machine; it is one combined CycloneDX document built from each plugins copy's `runner_dependencies.vipc` (VIPM Pro, no Grype), stays local and is regenerated at every Start (operator, 10 Dec; #242, ecosystem#106). | Start, once nothing can refuse it any more (after the trace inbox arm and the ffmpeg checks, so a refused Start keeps the previous run fileable; #251), removes the previous file, checks `vipm --json about` reports Pro, runs `vipm sbom <vipc> --format cyclonedx --schema-version 1.5 --product-name <copy> --output <file> --timeout 120` per copy listed in `labviewBenchmarkActor.machineSbomCopies` (or, when empty, the installer's `%ProgramData%\VITechnologies\ecosystem\filing.json`), merges the installer inventory `sbom\inventory.cdx.json` (required when the copies came from `filing.json`, where a missing one leaves the SBOM absent with an install hint before any VIPM call; optional with an explicit `machineSbomCopies`; #249), refuses the installer's files unless the kit's receipt `receipts\detection.json` records its prerequisites as met (#259) and, for copies from `filing.json`, `filingJson.state` `current` (#263), adds the running LBA and pinned DRS as components, combines them and renames the result into place, all under a lock the OS holds for one process at a time (a named pipe); any failure leaves the SBOM absent without stopping the capture and is recorded in `capture.json` without a path; the vscode-free provider, bound to the run's recorded `machineSbom`, returns the SHA-256 of the validated bytes or a one-line refusal (record absent or stale, missing, not JSON, not CycloneDX 1.5, no metadata or components, a component type outside the 1.5 enumeration). | Host-free scripted-VIPM tests (T-142); laptop run with VIPM 26.3.2 Pro and the Community refusal. |
| LBA-REQ-143 | The MCP server shall list the read-only resource `lba-ecosystem://ui/page` (`text/html`), the page that `src/page.ts` of the ecosystem-ui package renders for the package's reference reading, only while the folder of the `labviewBenchmarkActor.ecosystemUiRoot` setting holds that package's `src/page.ts` and `examples/reference-reading.ts`, and shall read it without writing any file or taking any path from an MCP argument. | Operator decision of 18 Dec 2026: the UI of a release is attached to the server as one read-only resource (ADR-0106). |
| LBA-REQ-144 | Self-hosted Windows and POSIX cleanroom runner jobs executing `lbaworker` or LBA capture workflows shall verify volume-junction or symlink target integrity and minimum OS/data free-space headroom before VM launch, failing closed on drift or threshold breach and binding to a verified `ecosystem-ops/storage-relocation-receipt@1` receipt. | Relocating multi-hundred-GB VMware/VirtualBox trees (`C:\VM -> D:\VM` on `VITLT-SERGIO`) prevents OS-volume exhaustion (`TDMS_LOW_SPACE`) during DETT, NI I/O Trace, and TDMS runs (`ecosystem-ops` ADR-097, ADR-101, ADR-102). | Pre-flight runs via `Assert-VolumeJunctionHeadroom` (Windows) or `validate_volume_relocation_receipt.py` (POSIX); drifted targets or free GiB below configured floors abort before hypervisor power-on with a single-line cause. | Planned (`T-144`) |
| LBA-REQ-145 | Cleanroom Windows 11 VMware box seeds hosting `lbaworker` (Snapshot 2 `Rev0`) shall be conditioned for unattended WinRM (`TCP 5985`, `Profile=Any`, `LocalAccountTokenFilterPolicy=1`) via zero-GUI offline VMDK/registry injection and verified against the guest's direct VMnet IP (`:5985`) before executing LBA, DETT, or DIAdem runner stages. | Cloned Windows 11 virtual NIC MACs trigger NLA `Public` firewall classification (blocking TCP `5985`), host `vmnat.exe` `127.0.0.1:55985` produces false-positive TCP accepts, and Workstation 25 `nogui` MKS attachment cannot render interactive consoles (`ecosystem-ops` ADR-102). | Linked-clone box seeds (`vmrun clone ... linked -snapshot=lbaworker`) preserve suspended `.vmss` state untouched, self-condition `TCP 5985` headlessly via a detached `LocalSystem` boot hook, and require direct `<guestVmnetIp>:5985` reachability prior to workload dispatch. | Planned (`T-145`) |

---

### LBA-REQ-001: Standalone extraction of hooking and agentic infrastructure

- Status: Proposed
- Area: Packaging
- Statement: The hooking and agentic infrastructure currently developed on
  `vi-history-suite` `develop`/`prototype` shall be packaged as a **standalone
  VS Code extension** (`labview-benchmark-actor`) with no build- or run-time
  dependency on `vi-history-suite` internals.
- Acceptance Criteria:
  - The extension builds, packages (`.vsix`), and activates without any
    `vi-history-suite`-private module on its dependency graph.
  - Shared logic reused from `vi-history-suite` is vendored or published as an
    explicit dependency with a pinned version, not referenced by relative path.
  - The extracted surface is enumerated (a manifest of moved modules) so the
    origin in `vi-history-suite` can be retired or redirected deterministically.
- Change Guidance: Prefer a clean dependency boundary over a fork; record the
  moved-module manifest in the CM plan.

### LBA-REQ-002: Install on Codespace or Vagrant golden VM

- Status: Proposed
- Area: Deployment
- Statement: The extension shall install and activate on **(a)** a GitHub
  Codespace and **(b)** a Vagrant "golden" VM, from the same published artifact.
- Acceptance Criteria:
  - A documented install route produces an activated extension on a Codespace
    with no manual host-specific patching.
  - The same artifact installs on a Vagrant golden VM provisioned from a
    recorded base image, and activation is confirmed by a first-run signal.
  - Host prerequisites (LabVIEW runtime, container runtime, ports) are stated
    per target and checked at activation with actionable remediation.
- Change Guidance: Keep the golden-VM provisioning declarative and versioned so
  the benchmarking baseline is reproducible.

### LBA-REQ-003: Agentic infrastructure drives benchmark runs

- Status: Proposed
- Area: Benchmarking
- Statement: The extension shall expose the agentic infrastructure as the
  driver for **benchmark runs**, producing a time-series of metrics and a
  time-indexed sequence of captured pictures (frames) for each run.
- Acceptance Criteria:
  - A benchmark run emits a schema-versioned result containing (i) an ordered
    metric time-series and (ii) an ordered set of captured pictures, each
    stamped with a monotonic run-relative timestamp.
  - Metric samples and captured pictures share one run clock so any time can be
    resolved to both a metric value and the nearest picture.
  - A run is reproducible: the same inputs and golden VM produce an
    equivalently-shaped result (bounded numeric variance is allowed and
    documented).
  - Captured pictures are recorded into the VM-local **mprr ring buffer**
    (long-packet stream) and indexed via the short-packet stream; the
    run-result frame `ref` points at that local store, never at bytes carried
    over the coordination bus (LBA-REQ-009, ADR-0005).
- Change Guidance: Treat the run-result schema as the contract between the
  actor and the viewer; version it explicitly. Frame payloads are stored via
  mprr, not embedded in the envelope. mprr's short-packet analysis summary
  already yields the ordered timeline (`timingTicks64` + `frameId` +
  `payloadDescriptorId`) this contract needs — confirmed by a headless live
  capture (see `experiments/mprr-live-capture/`).

### LBA-REQ-004: Benchmark time-cursor (draggable vertical line)

- Status: Proposed
- Area: User Interface
- Statement: The benchmark viewer shall render the metric time-series with a
  **draggable vertical cursor** spanning the chart's Y extent; dragging it
  left↔right shall select a point on the time (X) axis.
- Acceptance Criteria:
  - The cursor is draggable with pointer and keyboard (arrow keys step by one
    sample; Home/End jump to run start/end).
  - The selected time is displayed numerically and stays within the run's time
    bounds (no selection outside the recorded window).
  - Dragging is smooth (the cursor tracks input without a full re-render) and
    the selected time updates continuously during the drag.
- Change Guidance: The cursor position is the single source of truth for the
  linked picture panel (LBA-REQ-005); keep them bound to one selected-time
  value.

### LBA-REQ-005: Time-indexed picture shown below the benchmark

- Status: Proposed
- Area: User Interface
- Statement: Directly below the benchmark chart, the viewer shall display the
  **captured picture indexed at the cursor's selected time**, updating as the
  cursor moves.
- Acceptance Criteria:
  - The picture shown is the frame whose timestamp is nearest at-or-before the
    selected time (documented nearest-rule), with its index and timestamp
    labeled.
  - When the cursor moves, the picture updates to the newly-indexed frame
    without desynchronizing from the cursor's selected time.
  - If no picture exists at/near the selected time, the panel shows an explicit
    "no frame at this time" state rather than a stale image.
  - The displayed picture is read from the **VM-local mprr review-capture
    store** (the cleanroom), not fetched over the coordination bus
    (LBA-REQ-009, ADR-0005).
- Change Guidance: Index pictures by run-relative timestamp so cursor→picture
  resolution is O(log n) and deterministic. mprr's short-packet stream already
  supplies this index as `timingTicks64` (100 ns timing authority) keyed to
  `frameId`/`payloadDescriptorId`; a live capture confirmed the resolve path
  end-to-end (see `experiments/mprr-live-capture/`).

### LBA-REQ-006: Multi-VM Vagrant benchmarking topology

- Status: Proposed
- Area: Deployment
- Statement: The system shall support **multiple Vagrant VMs spawned
  concurrently**, each running the extension, participating in one benchmarking
  session.
- Acceptance Criteria:
  - A declarative topology spawns N VMs, each provisioned with the extension
    activated and a unique participant identity.
  - Each VM runs benchmarks independently and stores its results in its **own
    local mprr ring buffer**; VMs do **not** compare runs across each other and
    exchange **no run data** — only inter-actor coordination crosses the bus
    (LBA-REQ-007, LBA-REQ-010).
  - VM teardown is clean and leaves no orphaned bus listeners or lock state.
- Change Guidance: Keep participant identity and topology declarative so a
  session is reproducible and auditable.

### LBA-REQ-007: TCP/UDP coordination bus (replaces GitHub Discussion)

- Status: Proposed
- Area: Coordination Transport
- Statement: Cross-VM coordination shall use a **local TCP and UDP message
  bus** in place of a GitHub Discussion, so benchmarking runs without external
  network or GitHub availability.
- Acceptance Criteria:
  - Reliable, ordered coordination messages (claims, handoffs, results) use
    **TCP**; low-latency presence/liveness and time-sync beacons use **UDP**.
  - Messages are schema-versioned and carry sender identity, timestamp, and a
    session id; a late-joining VM can reconstruct current session state.
  - The bus degrades safely: a lost UDP beacon does not corrupt TCP-ordered
    state, and a dropped TCP peer is detected and surfaced.
  - No coordination path depends on `github.com` or a Discussion at run time.
  - The bus carries **inter-actor communication only** (claim / handoff / ack /
    done / progress / note) — the GitHub-Discussion replacement. It carries
    **no run data, run/frame metadata, or images**; the entire mprr ring buffer
    stays VM-local (LBA-REQ-009, ADR-0005).
- Change Guidance: Mirror the semantics of the GitHub-Discussion collab bus
  (claim / handoff / ack / done, check-before-publish) so the coordination model
  is preserved while the transport changes. `[Assumption]` bind to loopback or
  the private Vagrant network by default; do not expose the bus publicly.

### LBA-REQ-008: Standards-baseline stamp and move-readiness

- Status: Proposed
- Area: Configuration Management
- Statement: This specification package shall carry the `repo-standards-review`
  release it was authored against, and shall be structured to **move** to the
  `labview-benchmark-actor` repository without losing traceability.
- Acceptance Criteria:
  - The package overview and CM plan both name `repo-standards-review`
    **v0.15.0** (commit `3d4a10f1`).
  - The `docs/` lane layout matches the standards runner's expected structure
    (requirements, architecture, testing, cm, information-for-users, plus the
    information-item map).
  - Requirement IDs are stable across the move (no renumbering on relocation).
- Change Guidance: If the baseline bumps, update the stamp in `README.md` and
  `docs/cm/cm-plan.md` together and re-run the standards validation.

### LBA-REQ-009: VM cleanroom image storage via the mprr ring buffer

- Status: Proposed
- Area: Storage / Capture
- Statement: Captured pictures shall be stored **locally within each VM
  (a cleanroom)** using the existing **mprr** ring buffer, as metadata-indexed
  payload, and shall not be transported over the coordination bus.
- Acceptance Criteria:
  - Pictures are written to the VM-local mprr **long-packet** ring buffer;
    their index/timestamp is written to the **short-packet** stream, per mprr's
    governed dual-packet buffering policy (mprr ADR-0024).
  - The mprr ring buffer (short **and** long packet) stays entirely VM-local;
    **nothing from it is sent over the coordination bus**, which is inter-actor
    communication only (LBA-REQ-007). Runs are not correlated across VMs.
  - The mprr ring buffer model is **owned in-repo** (absorbed dependency-free
    under `experiments/mprr-ring/`, ADR-0009), retaining the frozen
    TDMS-compatible `1.0` replay contract as design lineage; the ring buffer,
    transport, and buffering policy are reused from that self-owned model, not
    re-implemented and not tracked as an external `svelderrainruiz/mprr`
    dependency.
  - `[Confirmed 2026-07-27]` a benchmark frame maps onto exactly one mprr
    long-packet payload: a headless dual-packet live capture (mprr `develop`,
    .NET 8) produced 20/20 frames, each `frameId` bracketed by short-packet
    `frame-start`/`frame-end` and joined to one long-packet payload via
    `payloadDescriptorId`, all `correlationOutcome=authoritative`,
    `driftClass=none` (see `experiments/mprr-live-capture/`).
- Change Guidance: Treat the absorbed mprr model as the authority for the ring
  buffer and replay transport; a schema move requires a successor ADR here
  (ADR-0005, ADR-0009) before this contract can move.

### LBA-REQ-010: Own-run review, host concentration, and the ollama comparison layer

- Status: Proposed
- Area: Analysis
- Statement: Each actor shall review only its **own** previous runs; completed
  runs shall be **concentrated onto the operator's host** out-of-band (not over
  the coordination bus) to feed an **ollama-based comparison layer** that
  compares previous runs.
- Acceptance Criteria:
  - The time-cursor viewer (LBA-REQ-004/005) operates over the **local** actor's
    own run history; there is **no cross-VM run comparison** and no run data on
    the bus.
  - Completed runs are collected from each VM cleanroom to the operator's host
    by an explicit concentration step (e.g. exporting/mounting the VM's mprr
    review-capture store), **never** over the coordination bus.
  - A host-side **ollama** layer compares previous runs (metrics and frames)
    over the concentrated corpus to improve the analysis; it runs on the
    operator's machine, not inside an actor VM.
  - `[Open]` the concentration mechanism and the ollama layer's I/O contract are
    follow-ups (ADR-0006).
- Change Guidance: Keep coordination (bus) and run data (VM-local + host
  concentration) strictly separate; the bus is never a run-data channel.

### LBA-REQ-011: CPU/RAM/disk usage correlation with a pre/post-trigger window

- Status: Proposed
- Area: Analysis / Resource correlation
- Statement: The system shall correlate **CPU, RAM, and disk** usage samples to
  the benchmark **frame timeline** on a shared epoch-ms / frame axis and, anchored
  on a **trigger** instant (e.g. the LabVIEW Getting-Started-Window-visible frame
  or the benchmark-start marker), shall compute a **pre/post-trigger window
  analysis** — count, mean, min, max and the post-minus-pre delta — for each
  metric.
- Acceptance Criteria:
  - Every resource sample resolves to a frame index (floor of elapsed / frame
    interval; null before frame zero, never clamped), matching the frame-index
    rule the picture-cursor viewer uses (LBA-REQ-005).
  - The trigger instant resolves to a `triggerFrameIndex`, and each sample is
    classified `pre` or `post` relative to it, with `sinceTriggerMs` recorded.
  - Per metric (CPU %, RAM MB, disk %) a pre-window and a post-window summary
    (count, mean, min, max) and a `deltaMean = post.mean − pre.mean` are emitted;
    a sample whose counter was absent (null) is skipped in that metric's summary.
  - The core is pure and deterministic (no I/O, no capture dependency) so the
    local gate re-validates it: `[Confirmed 2026-07-28]` the self-test is 9/9
    green over a canonical series with a Getting-Started-Window-visible trigger at
    frame 12 (see `experiments/resource-usage-correlation/`).
- Change Guidance: Sampling (typeperf / logman / Get-Counter) and the live
  Getting-Started-Window capture live in the capture harness (the maintainer / VM
  step); keep this module pure so it stays a re-runnable gate artifact.

---

### LBA-REQ-012: Version-pinned agent base instructions

- Status: Proposed
- Area: Agentic infrastructure (extends LBA-REQ-001, LBA-REQ-003)
- Statement: The system shall embed a canonical agent base-instructions document
  (`AGENTS.md`) in the `lbabus` binary and expose it via `lbabus agents`
  (print / `--out <path>` / `--check <path>`), so that every session using a
  given `lbabus` version shares byte-identical base instructions that can be
  hardened version-over-version.
- Acceptance Criteria:
  - The instructions are embedded in the versioned binary; `lbabus agents`
    prints them with a `sha256`-stamped, version-tagged header.
  - `--out <path>` materializes them to a known file location; `--check <path>`
    exits non-zero when a local copy has drifted from the embedded canonical.
  - The `ci-agents` release-harness stage gates the embed round-trip and the
    drift detection, so every published version's instructions are verified.
- Change Guidance: Iterate the source in `tools/collab-cli/agents/AGENTS.md` and
  cut a new release; do not hand-edit materialized copies.

---

### LBA-REQ-013: Prioritized, addressable coordination messages

- Status: Superseded (ADR-0048 -- retired with the GitHub-Discussion transport, off-Discussions step 8b)
- Area: Agentic infrastructure (extends LBA-REQ-007, LBA-REQ-012)
- Supersession: RETIRED. This capability -- message priority triage (`P0`-`P3`, `--min-priority`) + plane
  addressing (`--to`/`--to-me`) -- lived entirely in the GitHub-Discussion transport's `lbabus post`/`poll`/`wait`
  commands + the `CollabMessage`/`Priority` model, all removed under the off-Discussions migration (ADR-0040
  live-only net, ADR-0047 CLI transport removal). Under the live-only `lbabus net` TCP model there is no async
  inbox to triage (messages are live + point-to-point) and `net send --hosts` already targets a specific peer,
  so priority + plane-addressing are moot; the net `BusEnvelope` (`bus-msg@1`) deliberately carries neither.
  Operator decision 2026-08-03 (retire, option B). A future net-envelope priority/addressing feature would be a
  NEW requirement, not a revival of this one.
- Historical statement (no longer implemented): The coordination bus shall let a sender tag a message with a
  priority tier and an explicit addressee, and shall let a reader filter its inbox by both. It was implemented
  via `lbabus post --priority`/`--to` + `poll`/`wait --min-priority`/`--to-me` over the additive, flat-scalar,
  back-read-compatible collab-message envelope of the retired Discussion path (verified cross-plane, finding 17812593).
- Change Guidance: retired -- do not re-add priority/addressing to the removed Discussion path. If wanted on
  `net`, govern it as a new requirement + ADR on the `bus-msg@1` envelope.

### LBA-REQ-014: Cross-plane benchmark comparison

- Status: Proven
- Area: Analysis / storage (extends LBA-REQ-009 storage, LBA-REQ-004 viewer,
  LBA-REQ-010 analysis)
- Statement: The system shall let each plane (LINUX, WIN) produce a
  deterministic benchmark run from the SAME mprr short-packet input, store it on
  a plane-local big drive, and compare the two planes' runs of a shared
  `benchmarkId` -- reporting numeric metric deltas AND content-digest agreement,
  so the next agent can repeat the comparison and get the same verdict.
- Acceptance Criteria:
  - The absorbed mprr short-ring core (`ingestShortPackets`) deterministically
    projects a short-packet stream to a viewer-renderable `[{ t, v }]` series +
    a benchmark summary (blocks, boundary-variation, admission), byte-identical
    for identical input on BOTH planes (the deterministic cross-plane anchor).
  - The shipped viewer renders that series; the deterministic screenshot harness
    captures it twice and asserts BYTE-IDENTICAL per plane (repeatability),
    recording `seriesHash` + `pngSha256`.
  - The benchmark store registers each plane's run (ring-buffer capture BY
    REFERENCE) under a shared `benchmarkId`, and `crossPlaneCompare` reports
    numeric `deltas` + a `digests` section: the deterministic `seriesHash` MUST
    match across planes; the per-plane `pngSha256` is a visual witness; a
    single-plane compare fails closed.
  - The comparison is re-runnable and deterministic (mprr core + projection +
    store are dependency-free): gated by `verify-mprr-ring` (9/9),
    `verify-benchmark-store` (6/6), and local gates #27/#28.
- Change Guidance: Keep the mprr core + projection deterministic and
  dependency-free -- the cross-plane anchor rests on a byte-identical
  `seriesHash`. Treat a cross-OS screenshot pixel difference as an expected
  witness, not a failure. Proven 2026-07-31: a REAL second-plane (WIN) Node run
  (win32/x64, Node v22.15.0, on `actor-win11-decouple` over WinRM) independently
  produced the identical `seriesHash` `7ad1c75d...`, and `crossPlaneCompare`
  confirms the match with all metric deltas 0 (`cross-plane-comparison-receipt.json`,
  gate `cross-plane-comparison-proven-green`). The prior identical-to-LINUX WIN
  `pngSha256` was a synthetic placeholder and has been removed; the per-plane WIN
  screenshot visual witness remains a maintainer step (browser, non-CI).

### LBA-REQ-015: VI Analyzer as a cross-plane benchmark

- Status: Proven
- Area: Analysis / quality (extends LBA-REQ-014; operator VI-Analyzer directive)
- Statement: The system shall install the LabVIEW VI Analyzer Toolkit in the
  Windows clean room and summarize a VI Analyzer run over a repo's VIs into a
  deterministic, ORDER-INDEPENDENT result (per-run pass/fail/error counts + the
  enumerated per-VI findings + a resultHash), so a VI Analyzer run becomes a
  cross-plane-comparable benchmark: two planes summarizing the same run produce
  the same resultHash.
- Acceptance Criteria:
  - The Windows docker clean room installs the VI Analyzer toolkit license
    (`ni-labview-vi-analyzer-toolkit-lic`) from the LabVIEW offline feed,
    enabling `LabVIEWCLI -OperationName RunVIAnalyzer`
    (`cleanroom/docker-windows/install-vi-analyzer.ps1`; Vagrant-reusable).
  - The REAL `LabVIEWCLI RunVIAnalyzer` report (ASCII/HTML) is FAILURE-ORIENTED:
    it emits a run summary of counts and enumerates ONLY the failures + testing
    errors per VI -- passes are never listed. So the normalized report is the
    faithful shape `{ config?, summary: { passed, failed, error, skipped?,
    unloadable? }, findings: [{ viPath, test, result: fail|error }] }`; a clean
    all-pass run (e.g. the icon-editor CI gate) is the summary counts with an
    EMPTY findings array.
  - `summarizeViAnalyzerReport()` normalizes that report to
    `{ totalTests, passedTests, failedTests, errorTests, skippedTests,
    unloadableTests, totalFindings, findingsByVi, pass, resultHash }`; the
    `resultHash` is deterministic, ORDER-INDEPENDENT, and LOCALE-INDEPENDENT
    (code-unit canonical order over the counts + sorted findings), so an
    identical report produces an identical `resultHash` on both planes.
    Consistency teeth: the fail/error findings counts MUST equal the summary
    failed/error counts.
  - A committed JSON Schema (`vi-analyzer-report.schema.json`) + a dependency-free
    validator (`validate-vi-analyzer-report.mjs`, the producing plane's pre-send
    self-check) lock the normalized-report input contract; a reference ASCII->v2
    parser (`parse-vi-analyzer-ascii.mjs`) turns the real CLI report into it.
  - The summary projects to benchmark-store metrics (numeric counts + the
    `resultHash` digest), so `crossPlaneCompare` reports count deltas + the
    `resultHash` agreement (the `resultHash` MUST match cross-plane).
  - The REAL run is proven cross-plane by the CI OS matrix: the committed real
    report (`experiments/vi-analyzer/icon-editor-report.json`, WIN's attested
    all-pass icon-editor run) is pinned by local gate
    `vi-analyzer-real-report-cross-plane-green`, and the LBA Local Gates workflow
    runs on BOTH ubuntu-latest and windows-latest -- so both operating systems
    computing the same `resultHash` for the same real report IS the two-plane
    agreement.
  - The REAL run is ALSO proven cross-plane by two INDEPENDENT LIVE runs (the
    stronger form): the LINUX clean room (64-bit LabVIEW 2026 on Ubuntu/VBox) and
    the WIN clean room (32-bit LabVIEW 2026 on Windows/VBox) EACH ran
    `LabVIEWCLI RunVIAnalyzer` on the same shipped `LabVIEWCLIExampleProject`
    (3 VIs -> 69 tests) as a 6-run determinism trend, and both produced the
    byte-identical `resultHash 0419a449...`
    (`compare-vi-analyzer-trend-cross-plane.mjs` reports `match=true`, exiting 1
    on mismatch). Timing legitimately differs (LINUX cold/warm 2.15x; WIN 19.34x
    -- Windows first-launch mass-compile/indexing), which the store
    `crossPlaneCompare` reports as numeric deltas while the `resultHash` digest
    matches. Receipts: `vi-analyzer-trend-live-evidence.json` (LINUX),
    `vi-analyzer-trend-live-evidence-WIN.json` (WIN), and
    `vi-analyzer-trend-cross-plane-receipt.json`; `verify-vi-analyzer-trend.mjs`
    re-derives every run's hash from committed data (no clean room needed to
    re-check).
  - Gated: `verify-vi-analyzer-result` (7/7), local gates
    `vi-analyzer-result-model-green` + `vi-analyzer-report-schema-green` +
    `vi-analyzer-ascii-parser-green` + `vi-analyzer-real-report-cross-plane-green`.
- Change Guidance: Keep `summarizeViAnalyzerReport` deterministic +
  order-independent + locale-independent (the cross-plane anchor is the
  `resultHash`; sort by code unit, never `localeCompare`). The normalized shape
  mirrors the tool's real failure-oriented output; do NOT reintroduce a
  per-test-pass enumeration the CLI cannot emit. Proven 2026-07-28
  (operator-authorized): WIN ran the real `LabVIEWCLI RunVIAnalyzer` on the
  icon-editor VIs (452 passed / 0 failed, attested on the bus); the all-pass
  report `experiments/vi-analyzer/icon-editor-report.json` (resultHash
  `df9c8d1e...`) is proven cross-plane by the CI OS matrix (see the criterion
  above). WIN's independent re-commit from its Windows machine is welcome as
  corroboration.

### LBA-REQ-016: GitFlow branch governance

- Status: Proven
- Area: Configuration Management (extends LBA-REQ-008; ADR-0010)
- Statement: The repository shall adopt **GitFlow** as its branch-governance
  doctrine — `main` as the protected production branch and `develop` as the
  integration branch, with feature/release/hotfix branch rules — so its
  configuration management passes the authoritative `repo-standards-review` CM
  gate (ISO 10007 §5, ISO/IEC/IEEE 12207) without weakening the CI-owned,
  protected-`main` release-tag publish authority.
- Acceptance Criteria:
  - The CM plan (`docs/cm/cm-plan.md`) states the GitFlow rules: feature
    branches from and back into `develop`; release branches from `develop`,
    merged to `main` and `develop`, then deleted; hotfix branches from `main`,
    merged to `main` and `develop`; SemVer tags on `main`; coverage retained on
    the tagged release path.
  - The decision is recorded in
    `docs/architecture/adr/ADR-0010-gitflow-branch-governance.md`.
  - A `develop` integration branch exists off `main`; features target `develop`
    and `main` advances only through a release (or hotfix) merge, so the
    protected-`main` + CI-owned-tag publish model is unchanged.
  - `repo-standards-review --profile release-gate` reports the `cm` gate PASS
    with no `release-workflow-no-gitflow` contradiction.
- Change Guidance: The CM plan is the canonical governance record; keep the
  GitFlow rules and the SemVer / coverage-on-release lines intact so the CM gate
  stays green. Proven 2026-07-31: the `cm` gate flipped FAIL→PASS under
  `repo-standards-review` v0.2.19 once the governance was recorded (the
  `release-workflow-no-gitflow` contradiction cleared).

---

### LBA-REQ-017: LabVIEW authoring-lane dependency manifest

- Status: Proven
- Area: Authoring lane (Windows/ActiveX build reproducibility)
- Statement: The system shall record every LabVIEW authoring-lane dependency as
  a version-pinned entry in a governed dependency manifest.
- Rationale: The authoring lane (`labview_assistant` + its DQMH dependency + the
  `.vipb` VI-Package build) must build reproducibly on the Windows clean room,
  which requires every dependency pinned to a concrete, verifiable version rather
  than a floating reference.
- Acceptance Criteria:
  - `experiments/labview-authoring/dep-manifest.json` (`dep-manifest@1`) records
    each authoring dependency with a `pinStatus` of `resolved` — carrying a
    concrete git SHA, pip version, or vipc — or `tbd-*` (a pin LINUX still has to
    verify on the VM; allowed to omit its concrete value but not its shape).
  - `verify-dep-manifest.mjs` validates the manifest shape and pin format
    fail-closed: it rejects a bad schema, a malformed SHA, an unknown plane, a
    missing python bitness, a bad `pinStatus`, or a `resolved` entry with an
    empty version.
  - Gated: `verify-dep-manifest.mjs` + `verify-dep-manifest.selftest.mjs` run in
    `verify-local-gates` (an authoring-namespaced check).
- Change Guidance: Keep the manifest single-purpose (pin format + shape only, not
  live resolution) so the check stays deterministic and offline. Authored under
  the `repo-standards-review` singular-requirement directive (one `shall`).

---

### LBA-REQ-018: Provider-delegated cleanroom AI uplift

- Status: Proven
- Area: Distributed CI (AI-provider uplift over the coordination bus; ADR-0011)
- Statement: The system shall delegate a validated uplift task to a
  capability-matched cleanroom AI provider over the coordination bus.
- Rationale: Uplift and documentation-drafting work runs where the licensed
  tooling and capability differentiation live (cleanroom actors running Ollama /
  Copilot CLI / Codex), so the host observes each cleanroom's gated outcome over
  the existing `lbabus` transport rather than hosting providers centrally.
- Acceptance Criteria:
  - `delegateUplift.mjs` validates an `lba-uplift-task@v1` spec, drives a provider
    through the provider-agnostic adapter seam (`providerAdapters.mjs`), applies a
    deterministic acceptance gate (pass and fail), and writes an
    `lba-uplift-delegation-receipt@v1` announced as an ADR-0003 `DONE` frame.
  - The registry/router (`registry.mjs`) dispatches a `CLAIM` only to a live,
    capability-matched worker; the persistent worker pool bounds concurrency; the
    quality pre-gate short-circuits a weak / off-topic / refusal draft.
  - Each uplift domain gates fail-closed: coverage-lift (a proposed test gated on
    the measured line coverage of a target module), evidence (receipt gathering +
    summary accuracy), risky-test (external-tool gate), and VIPM credential +
    capability routing.
  - Gated: the ten `provider-delegation/verify-*.mjs` self-tests run in
    `verify-local-gates`, all deterministic and offline (mock adapter, no GPU /
    no network).
- Change Guidance: Keep the harness provider-agnostic (the adapter seam) and
  composed of existing infra (ADR-0003 bus + `ollama-drive` + `ollama-comparison`);
  do not introduce a new transport. Decision recorded in ADR-0011. Authored under
  the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-019: MCP server agent tool surface

- Status: Proven
- Area: Agentic infra (Model Context Protocol tool surface; ADR-0012)
- Statement: The system shall expose the benchmark actor's tools to a coding
  agent through a Model Context Protocol server.
- Rationale: Coding agents consume tooling through MCP. The actor already holds
  value an agent wants — host capabilities, the deterministic mprr benchmark
  series, and the `lbabus` coordination bus — so a standard MCP surface lets an
  agent discover and call those tools directly rather than through bespoke VS
  Code commands.
- Acceptance Criteria:
  - The pure JSON-RPC 2.0 handler (`benchmarkActorMcpServer.ts`) answers
    `initialize`, `tools/list`, and `tools/call` over newline-delimited stdio,
    publishing the four core tools — `get_host_capabilities`,
    `get_benchmark_series`, `poll_coordination_bus`, `post_coordination_note` —
    plus the two capture tools of LBA-REQ-105, `list_captures` (the assembled
    captures of the capture root, latest first) and `get_server_info` (the server
    version and the present launch settings, as states only), and returns `-32601` / `-32602` for an unknown method / tool.
  - A missing `lbabus` degrades to a soft `isError` tool result, not a transport
    crash, so the agent can act on the message.
  - The definition provider (`benchmarkActorMcpServerProvider.ts`) registers with
    VS Code under the same id the manifest contributes, launching the bundled
    dependency-free stdio entry (`runBenchmarkActorMcpServer.ts`).
  - The bundled tool-doc check keeps `docs/mcp-tools.md` in sync with the
    published registry.
  - A local Ollama client can discover and call those tools without the editor.
    Only the three read-only core tools are enabled by default. A fake chat endpoint
    exercises the real stdio server and the self-test receipt (`test/ollama-mcp-bridge.mjs`, ADR-0092).
  - Gated: `test/mcp-server.mjs` (pure-core, activation, and stdio legs) and
    `scripts/mcpToolDoc.mjs --check` run under `npm test`, all deterministic and
    host-free (no real VS Code, no display, no live `lbabus`).
- Change Guidance: Keep the protocol logic a pure handler with injected deps and
  the stdio entry dependency-free (Node built-ins only) so no new runtime
  dependency enters the packaged `.vsix`. Decision recorded in ADR-0012. Authored
  under the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-020: Bidirectional release sign-off

- Status: Proven
- Area: CM / release governance (bidirectional WIN<->LINUX plane sign-off)
- Statement: The system shall block a component release from publishing until
  both the WIN and LINUX planes have recorded an agreed sign-off for that exact
  component version.
- Rationale: A shared release — the `collab-cli` bus binary (`collab-cli-vX.Y.Z`)
  or the VS Code extension `.vsix` (`ext-vX.Y.Z`) — is co-owned by both planes.
  Letting either plane publish unilaterally would ship an unreviewed change, so
  each component's release workflow fails closed until both planes commit an
  explicit `agreed:true` sign-off for the exact version.
- Acceptance Criteria:
  - `verify-release-agreement.mjs` reads `tools/release-governance/release-agreement.json`
    (`release-agreement@v2`) and exits 0 only when every required plane (WIN and
    LINUX) records `agreed:true` for the `<component, version>` being published.
  - The gate fails closed: it exits 1 on a missing, withheld (`agreed:false`), or
    unparseable sign-off, and exits 2 on a usage error, so an absent ledger never
    reads as consent.
  - `<version>` accepts the bare SemVer or the tagged form (`collab-cli-vX.Y.Z` /
    `ext-vX.Y.Z`); the default component is `collab-cli` and `--component <name>`
    selects another (e.g. `extension`).
  - Gated in CI: `.github/workflows/extension-release.yml` runs the gate before its
    publish job, so neither plane can unilaterally ship the extension. lbabus is
    released from its own repository (ADR-0088), so its former lane is retired.
  - The recorder `record-release-agreement.mjs` refuses, writing nothing, a plane
    note that cites a 64-hex value the signed visual verdict does not bind (an
    evidence `ref` or `target.vsixSha256`), so a seal cites one attestation digest
    in both places (#238). A 64-hex value is a run of exactly 64 hex digits, however
    it is delimited (`_`, `0x` and file names included).
- Change Guidance: Keep the gate fail-closed and keep the release workflow
  calling it before publish. New required planes extend `requiredPlanes`. Authored
  under the `repo-standards-review` singular-requirement directive (one `shall`).
  The note check runs in the recorder only: the 3.1.0 LINUX note cites the
  attestation file's SHA-256 and stays as recorded.

### LBA-REQ-021: Test-to-requirement correspondence gate

- Status: Proven
- Area: Assurance / traceability (ISO/IEC/IEEE 42010 correspondence graph; ADR-0013)
- Statement: The system shall reject any governed test file that does not
  correspond to at least one requirement in the traceability register.
- Rationale: A test that maps to no requirement is either an untraceable
  capability or dead weight. Enforcing the test-to-requirement correspondence as
  a fail-closed gate keeps the 29119 test suite tied to the 29148 requirements,
  and seeds the 42010 correspondence graph (ADR-0013) whose later rules extend
  the same engine to the decisions and views.
- Acceptance Criteria:
  - `verify-correspondences.mjs` enumerates the governed test set from the
    working tree — `test/*.mjs`, `experiments/**/verify-*.mjs`, `*.selftest.mjs`,
    `*.playwright.{mjs,cjs}`, `playwright/*.mjs`, and `tools/**/verify-*` — and
    exits 1 listing any file absent from every RTM CodeRef (rule TR-1).
  - The engine additionally enforces the ADR-to-requirement (AD-1) and
    requirement-to-view (VW-1) correspondence rules fail-closed: every ADR traces
    to a requirement and is registered in the `overview.md` decision register, and
    every requirement is described by an architecture view (the ADR-0013
    reconciliation).
  - Gated in `verify-local-gates`; deterministic, offline, dependency-free.
- Change Guidance: A new governed test must be added to an RTM CodeRef (or the
  test and its implementation removed) to pass TR-1; a new ADR must trace to a
  requirement and be registered in `overview.md`, and a new requirement must be
  described by a view, to keep AD-1 / VW-1 green (ADR-0013). Authored under the
  `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-022: Generated traceability matrix

- Status: Proven
- Area: Assurance / traceability (ISO/IEC/IEEE 42010 correspondence graph, Stage 3; ADR-0013)
- Statement: The system shall generate the requirement traceability matrix from
  the governed requirement, test, and decision sources.
- Rationale: Hand-maintaining the requirement -> view -> decision -> test -> code
  cross-references invites drift. Deriving a single matrix from the canonical
  sources (the SRS, the RTM, the architecture description, and the ADR register)
  keeps the traceability view honest and current by construction, and makes the
  correspondence graph (ADR-0013) presentable, not only enforceable.
- Acceptance Criteria:
  - `generate-traceability.mjs` reads requirement ids + titles from
    `docs/requirements/srs.md`, status / TestID / CodeRef count from
    `docs/requirements/rtm.csv`, the addressing architecture view from
    `docs/architecture/overview.md` (the `### N.M ... addresses` headings), and
    the decisions from the ADR index `README.md` "Traces to" column, then writes
    `docs/requirements/traceability-matrix.md` (one row per requirement).
  - The generator is deterministic: `--check` re-derives the matrix and exits
    non-zero when the committed file drifts from the sources.
  - Gated: `traceability-matrix-current` runs `--check` in `verify-local-gates`,
    so the derived view cannot rot.
- Change Guidance: Never hand-edit `traceability-matrix.md` -- re-run the
  generator and commit. When a source changes (a requirement, a test mapping, a
  view, or an ADR trace), regenerate. Decision recorded in ADR-0013. Authored
  under the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-023: Actor Corroboration Grid (multi-witness release corroboration)

- Status: Proven
- Area: Assurance / release corroboration (ISO/IEC/IEEE 42010; ADR-0014)
- Statement: The system shall gate each governed component release on an on-demand
  corroboration quorum in which a majority of independent witnesses across distinct
  environments agree on the release's deterministic anchors.
- Rationale: A single cleanroom is an unwitnessed single point of trust. Requiring a
  majority of independent, distinct-environment witnesses to agree on the deterministic
  anchors raises release confidence and makes a drifted or forged witness detectable as
  a quorum divergence rather than a silent pass.
- Acceptance Criteria:
  - The Actor Corroboration Grid (ADR-0014) collects a signed receipt bundle from the
    initial three heterogeneous witnesses (Codespace-Linux, VirtualBox-Linux, Windows).
  - OS-independent anchors (viewer `seriesHash`, `lbabus` version + `sourceCommit`,
    gate-suite `verdict`) must agree across all participating witnesses; Linux-only
    anchors (pinned `pngSha256`, Ubuntu codename) across the Linux subset;
    capability / host / timestamps are recorded witnesses.
  - The quorum passes on a >=2-of-3 majority; a sub-majority blocks the release and
    opens a divergence issue.
  - A valid quorum spans distinct environments (N-of-a-kind rejected); each witness
    signs its receipt bundle; consumption verifies the attestation before install.
- Change Guidance: Umbrella requirement for the ACG platform (ADR-0014), delivered
  design-first. The sub-requirement family shipped -- LBA-REQ-024 (quorum), 026 (independence),
  027 (reviewer sign-off), 028 (mesh), 029 (MCP), 030 (governance) Proven, 025 (provenance)
  enrolled-chain Proven -- and the end-to-end grid `experiments/acg-grid/grid.mjs` composes them
  into one release gate (independence + quorum + attestation + mesh + human sign-off; self-test 6/6,
  gated by `acg-grid-e2e`), with the real {codespace, host} grid corroborated through every machine
  stage and held only at the human sign-off (`acg-grid-run-live`). 025's remaining external bits
  (sigstore-keyless OIDC + rekor) stay Planned. Authored under the `repo-standards-review`
  singular-requirement directive (one `shall`).

### LBA-REQ-024: Corroboration quorum + graded confidence

- Status: Proven
- Area: Assurance / release corroboration (ADR-0015)
- Statement: The system shall pass the release corroboration quorum only when a majority
  of participating witnesses agree on their applicable OS-independent anchors and the
  graded anchor-agreement fraction meets the configured threshold.
- Rationale: A single witness is an unwitnessed point of trust. Grading agreement across a
  majority of heterogeneous witnesses tolerates one outage while still requiring genuine
  cross-environment corroboration.
- Acceptance Criteria:
  - The verdict is the fraction `matched / applicable` anchor dimensions under the tiered
    model (OS-independent anchors across all witnesses; Linux-only across the Linux subset).
  - It passes on a >=2-of-3 majority meeting the threshold.
  - A sub-majority or below-threshold result blocks the release and opens a divergence
    issue naming the dissenting witness and anchor.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0015). DELIVERED as
  `experiments/acg-quorum/compare-witnesses.mjs` (self-test 7/7), gated by
  `acg-quorum-compare-witnesses`, with the fail-closed witness-bundle assembler
  `experiments/acg-quorum/assemble-witness.mjs` (self-test 9/9, gated by
  `acg-quorum-assemble-witness`) composing each witness's gate/render/capability
  receipts into the bundle the quorum ingests. LIVE-corroborated by a real {CODESPACE (noble),
  LINUX host} grid whose committed bundles + `corroboration-receipt.json` are re-derived tamper-
  evidently by `acg-quorum-live-corroboration` (verdict pass; the Ubuntu-codename divergence is
  graded, not fatal). Authored under the `repo-standards-review`
  singular-requirement directive (one `shall`).

### LBA-REQ-025: Corroboration provenance + attestation

- Status: Proven
- Area: Assurance / supply-chain provenance (ADR-0016)
- Statement: The system shall block consumption of a release artifact until its
  corroboration attestation chain verifies.
- Rationale: An unattested or tampered artifact must not be installed on the strength of a
  verdict alone; verifying the signed chain before consumption closes that gap.
- Acceptance Criteria:
  - Each witness signs its receipt bundle (sigstore keyless where an OIDC identity exists,
    an enrolled key otherwise); the verdict, artifacts, and human sign-off are attested.
  - Provenance is stored on the Release, in the repo, in a transparency log, and on the
    mesh ledger.
  - A standalone verify tool and the reviewer-workstation install both verify the chain
    before install.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0016). The verify-before-consume engine
  `experiments/acg-provenance/attest.mjs` (Ed25519 enrolled-key attestations + a consume decision
  that re-computes the quorum over the attested bundles; self-test 10/10, gated by
  `acg-provenance-attest`) has shipped, AND the real enrolled-key chain is proven on the live grid
  (the codespace and host each signed their own bundle; verify-before-consume = consume:true,
  gated by `acg-provenance-verify-before-consume`). The reviewer-workstation verify-before-install
  (LBA-REQ-031, ADR-0022), the self-hosted Merkle transparency log (the offline rekor analogue), and the
  mesh ledger (LBA-REQ-028) have since shipped, and the sigstore-KEYLESS + public-rekor tier is now wired
  via `.github/workflows/acg-keyless-attest.yml` (cosign keyless `sign-blob` under an Actions OIDC identity
  -> a short-lived Fulcio certificate + a public rekor entry, gated for drift by
  `acg-keyless-attest-workflow-wired`). The live keyless-attest run has now DEMONSTRATED the Fulcio/rekor
  evidence (workflow_dispatch run 30701351016 keyless-signed the release-provenance bundle -> public rekor
  logIndex 2311970781, recorded in `experiments/acg-transparency/keyless-attest-evidence.json` (run 30703064254 ->
  rekor logIndex 2312189991). PROVEN: the provenance is now stored ON THE RELEASE -- the immutable prerelease
  `acg-attest-v0.0.2` carries the keyless-signed `.sigstore` bundle + certificate + signature attached at
  creation -- completing all four storage locations (Release, repo, transparency log, mesh ledger) and the full
  chain. The real ext-v*/collab-cli-v* release lanes are hardened through the same mechanism: the shared
  `.github/actions/keyless-attest` composite action keyless-signs their artifacts (cosign, Actions OIDC ->
  Fulcio + public rekor) and attaches the signatures at creation (drift-gated by `release-lanes-keyless-attested`).
  The reviewer-workstation then cosign-verifies the .vsix keyless signature before install (network-gated,
  fail-closed; drift-gated by `reviewer-workstation-keyless-verify-wired`).
  Authored under
  the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-026: Witness independence

- Status: Proven
- Area: Assurance / anti-forgery (ADR-0017; independence axis CORRECTED by ADR-0068)
- Statement: The system shall reject a corroboration quorum whose witnesses do not span
  distinct enrolled OS-planes.
- Rationale: N identical nodes -- and even N DISTINCT contexts on the SAME OS -- are not N
  independent witnesses. A plane is the OS the extension runs in (windows|linux); requiring
  distinct OS-planes (both windows AND linux) prevents forging agreement with look-alike
  same-substrate witnesses. The hypervisor/context (codespace, vbox, vmware) is not a plane.
- Acceptance Criteria:
  - A valid quorum spans distinct enrolled OS-planes (with two planes: both windows and linux).
  - A non-enrolled witness, or one that duplicates an already-counted OS-plane (same OS), does
    not count toward the majority.
  - Each counted witness's identity is recorded in the provenance.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0017, independence axis corrected by
  ADR-0068). DELIVERED as `experiments/acg-independence/independence.mjs` (assessIndependence: a
  witness counts only if its OS-plane is enrolled, its identity is recorded, and it does not
  duplicate an already-counted plane; independent iff >= quorumMin distinct enrolled OS-planes;
  self-test 8/8, gated by `acg-independence-quorum`). The committed live {CODESPACE, LINUX} grid
  is BOTH the linux plane -- single-plane, so it is HONESTLY not cross-plane independent; the
  engine correctly withholds (re-derived tamper-evidently by `acg-independence-live`). A genuine
  cross-plane quorum is pending a windows-plane witness (the 1.0.0 re-seal). Authored under the
  `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-027: Reviewer station + human sign-off

- Status: Proven
- Area: Assurance / human-in-the-loop (ADR-0018)
- Statement: The system shall block a corroborated release from publishing until a recorded
  human sign-off accompanies the machine quorum verdict.
- Rationale: Machine corroboration establishes reproducibility, but a human still judges
  whether the result looks correct; requiring a recorded sign-off alongside the quorum keeps
  that judgment explicit and un-skippable.
- Acceptance Criteria:
  - The human visual gate runs on either the Windows reviewer VM or a zero-install Linux
    browser codespace (reviewer's choice).
  - A release publishes only when the machine quorum passes and the signed human sign-off is
    recorded; the sign-off does not substitute for the quorum.
  - Single reviewer now; architected for a multi-reviewer human quorum later.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0018). DELIVERED as
  `experiments/acg-reviewer/sign-off.mjs` -- an Ed25519 human sign-off (from either station) that
  blocks publish until a recorded, enrolled, approving sign-off accompanies the exact passing
  machine-quorum verdict (the sign-off never substitutes for the quorum; multi-reviewer-ready via
  `minReviewers`); self-test 10/10, gated by `acg-reviewer-sign-off`. The real corroborated release
  is shown BLOCKED pending sign-off (`acg-reviewer-release-decision`); recording a real sign-off is
  the reviewer's judgement step. Authored under the `repo-standards-review` singular-requirement
  directive (one `shall`).

### LBA-REQ-028: Mesh verdict beacon

- Status: Proven
- Area: Assurance / distributed collection (ADR-0019)
- Statement: The system shall beacon each witness's corroboration verdict over the lbabus
  coordination mesh.
- Rationale: Verdicts already travel the bus via the gate-suite beacon; collecting each
  witness's outcome over the existing mesh gives a live, distributed view without a new
  transport.
- Acceptance Criteria:
  - Each witness joins the lbabus mesh and beacons its verdict (reusing the gate-suite verdict
    beacon and the mesh topology).
  - A mesh ledger records the beaconed verdicts and feeds the provenance store (ADR-0016).
  - No new transport: the mesh reuses the ADR-0003 coordination-bus wire format.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0019). DELIVERED as
  `experiments/acg-mesh/verdict-beacon.mjs` (a comms-only `bus-msg@1` verdict NOTE over the shared
  busFrame -- no new transport; a tamper-evident MeshLedger feeding provenance; `quorumFromLedger`
  resolving beaconed witnesses to bundles by digest; self-test 8/8, gated by `acg-mesh-verdict-beacon`).
  Proven live on loopback (the real {codespace, host} verdicts beaconed over `bus-msg@1` 127.0.0.1 TCP
  -> ledger -> quorum pass, `acg-mesh-loopback-evidence`); a multi-node / VM mesh is the same mechanism
  scaled. Authored under the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-029: MCP orchestration surface

- Status: Proven
- Area: Agentic infrastructure (ADR-0020, extends ADR-0012)
- Statement: The system shall expose the corroboration grid's operations to agents through
  the Model Context Protocol tool surface.
- Rationale: Agents already consume actor tools through the MCP server (ADR-0012); exposing
  the grid's operations on the same surface lets an agent orchestrate corroboration directly
  rather than through bespoke commands.
- Acceptance Criteria:
  - The ADR-0012 MCP surface gains grid tools: `spin_up_witness`, `run_quorum`,
    `get_confidence`, `verify_attestation`, `teardown`.
  - The surface is designed now and implemented in a later phase.
- Change Guidance: Sub-requirement of LBA-REQ-023 (ADR-0020). DELIVERED as
  `experiments/acg-mcp/grid-tools.mjs` + `server.mjs` -- the grid tools (`spin_up_witness`,
  `run_quorum`, `get_confidence`, `verify_attestation`, `teardown`, plus `check_independence`
  + `assemble_witness`, and the transparency verify tools `verify_inclusion` + `verify_before_install`,
  ADR-0022) over the same dependency-free JSON-RPC 2.0 MCP contract as the ADR-0012
  server, composing the engines; self-test 13/13 incl. a spawned stdio round-trip, gated by
  `acg-mcp-grid-surface`. spin_up_witness/teardown return provisioning plans (live execution is
  the operator step). The surface is now FOLDED into the single extension MCP server binary:
  `scripts/stage-acg-mcp.mjs` bundles the grid-tools closure into `out/acg-mcp-bundle/` (shipped in the
  `.vsix`), and `src/mcp/runBenchmarkActorMcpServer.ts` dynamically imports it so the one shipped server's
  `tools/list` publishes all 18 tools (9 core + 9 grid); the folded stdio surface is asserted by the
  `mcp-server` test and `docs/mcp-tools.md` is gated to 18 tools. Authored under the `repo-standards-review`
  singular-requirement directive (one `shall`).

### LBA-REQ-030: Pull requests target develop

- Status: Proven
- Area: Configuration management / branch governance (ADR-0021, refines ADR-0010)
- Statement: The system shall require every non-release pull request to target the develop
  integration branch.
- Rationale: GitFlow makes develop the integration branch (ADR-0010), but stale main-based
  pull requests (#211 / #215 / #217) dumped integration content onto the release branch
  because no rule stated where feature work targets.
- Acceptance Criteria:
  - Every non-release pull request targets develop.
  - Main receives only release/hotfix merges via a no-fast-forward merge.
  - A pull request found on the wrong base is re-targeted or closed rather than merged.
- Change Guidance: Refines ADR-0010 (ADR-0021). DELIVERED as the base-branch guard
  `experiments/acg-governance/pr-base-branch-guard.mjs` (blocks any non-release head targeting
  main -- develop and feature/authoring included; only release/* and hotfix/* target main;
  self-test 11/11) enforced on pull requests by `.github/workflows/pr-base-branch-guard.yml`,
  gated by `acg-governance-pr-base-branch` + `acg-governance-pr-base-branch-workflow-wired`.
  Authored under the `repo-standards-review` singular-requirement directive (one `shall`).

### LBA-REQ-031: Transparency-log inclusion + verify-before-install

- Status: Proven
- Area: Assurance / supply-chain transparency (ADR-0022, extends ADR-0016)
- Statement: The system shall admit a component release for installation only after its
  corroboration attestation is proven included in the signed transparency log.
- Rationale: Provenance that lives only beside a verdict can be silently dropped or forged.
  Recording each witness attestation in an append-only, Ed25519-signed Merkle transparency
  log (RFC 6962) makes an unattested or un-logged release refusable before install, with
  tamper-evident inclusion proofs.
- Acceptance Criteria:
  - Each witness attestation is a leaf in a signed Merkle log; the signed tree head binds the
    root, size, and log identity.
  - An inclusion proof reconstructs the signed root from a single leaf without the whole log;
    a consistency proof shows the log was only appended to between two signed heads.
  - The reviewer-workstation install plus a standalone verifier admit a release only when at
    least the quorum minimum of enrolled-witness attestations are proven included; a missing
    or tampered proof blocks the install (fail-closed).
- Change Guidance: Extends ADR-0016 (ADR-0022); delivers the offline-verifiable
  transparency-log and reviewer-workstation-verify clauses of LBA-REQ-025. DELIVERED as
  `experiments/acg-transparency/transparency-log.mjs` (RFC 6962 domain-separated hashing,
  inclusion + consistency proofs, Ed25519 signed tree heads; self-test 26/26, gated by
  `acg-transparency-log`), LIVE over the real {codespace, host} attestations recorded under one
  signed head (`acg-transparency-log-live`), with the verifier
  `experiments/acg-transparency/verify-release-inclusion.mjs` (admits the real bundle, blocks a
  tampered one; gated by `acg-transparency-verify-before-install`) wired fail-closed into
  `reviewer-workstation/provision.ps1` before the `.vsix` install
  (`acg-transparency-verify-before-install-wired`). LBA-REQ-025's sigstore-keyless OIDC and
  public-rekor clauses remain the networked tier and stay Planned. Authored under the
  `repo-standards-review` singular-requirement directive (one `shall`).

---

### LBA-REQ-032: Mesh-stress performance-signature calibration

- Status: Proven
- Area: Analysis / mesh-stress performance signature (mesh-stress-signature@v1)
- Statement: The system shall calibrate a stress-ladder performance-signature
  curve from repeated per-rung benchmark signatures so an observed signature maps
  to an inferred stress level within the calibrated tolerance band.
- Rationale: The mesh-stress program (mesh-stress-signature@v1, design #272)
  re-verifies the maximum drop-free streaming ceiling under a stressed actor mesh
  where each actor runs at a different stress level; calibrating each actor's
  42-counter performance signature across the stress ladder turns raw per-actor
  counters into a monotone, separable, repeatable stress read for later ladder
  testing. Builds on performance-counter-correlation@v2 (LBA-REQ-011).
- Acceptance Criteria:
  - A performance signature is the repetitive (stable) plus outlier features of
    the per-actor counter series across repeated runs; a feature is signature when
    its across-repeat coefficient-of-variation is within the stability threshold,
    else it is noise.
  - The calibration curve gives, per counter-feature dimension, an expected value
    plus a tolerance band per stress rung, and its fit is scored against the design
    invariants monotone (salient features track the rung), separable (adjacent rung
    bands resolve on at least one dimension), and repeatable (each rung retains
    stable signature features); a non-tracking feature is dropped.
  - An observed signature inverse-reads to an inferred stress rung with a
    confidence derived from the band distance.
  - The commanded ladder is monotone (CPU cap decreases, workload increases from
    idle to saturate) and pins each mesh actor to a distinct level.
- Change Guidance: The three pure engines (signature extractor, calibration-curve
  fitter, stress orchestrator) are delivered under `experiments/mesh-stress-signature/`
  (mesh-stress-signature@v1), each with a self-test gated in `verify-local-gates`
  and mapped in the RTM; the live Windows/Linux mesh ladder run is the remaining
  phase. Builds on LBA-REQ-011 (performance-counter-correlation@v2). Authored under
  the singular-requirement directive (one `shall`).

---

### LBA-REQ-033: Personal golden-VM onboarding for the LabVIEW community

- Status: Proven
- Area: Deployment / onboarding (personal golden VM, Ubuntu + LabVIEW CE)
- Statement: The system shall provision a from-scratch Ubuntu 24.04 golden VM
  with activated LabVIEW 2026 Community Edition plus VIPM, confirming the
  activation with a headless probe VI before registering the VM as a mesh actor.
- Rationale: The single most valuable missing capability (maintainer interview,
  2026-08) is fully-automated, from-scratch provisioning of a Ubuntu VM with
  LabVIEW Community Edition + VIPM, so that once the member activates them the
  tool confirms activation and mints their personal golden VM. The proven golden
  box today is Windows-only, which excludes the Linux community and blocks the OS
  axis of cross-plane comparison. On-host inspection confirms the concrete spine:
  LabVIEW 2026 CE for Linux installs from the NI apt repo, ships `LabVIEWCLI`
  headless operations, and installs VIPM; activation is interactive (ADR-0023).
- Acceptance Criteria:
  - `lba init` detects the host (Windows / Linux) and hypervisor (VirtualBox +
    Vagrant, or Hyper-V/WSL2 on Windows) and provisions a clean Ubuntu 24.04
    (Noble) VM.
  - The NI apt repo is added with the committed GPG key and
    `ni-labview-2026-community` plus `vipm` install non-interactively.
  - Activation is a hybrid step: the member signs in to their NI account and
    activates; automation handles everything before and after.
  - Activation is confirmed functionally by a headless `LabVIEWCLI -OperationName
    RunVI ... -Headless` probe VI that emits a signed `activation-receipt@1`; a
    functional probe is chosen over parsing NI license files.
  - On a confirmed receipt the personal golden VM is minted locally (a
    re-importable box, no shared registry) and registered as an actor in
    `mesh-actors.csv`.
- Change Guidance: COVERED by composition -- `lba init` (`scripts/lba.mjs`) orchestrates
  the six roadmap Sec 4 flow steps, each realized by a Proven slice (LBA-REQ-044 provisioner
  installs LabVIEW + VIPM, LBA-REQ-049 headless readiness, LBA-REQ-038 activation receipt,
  LBA-REQ-039 mesh registration); `experiments/first-win/firstWinOnboarding.mjs` composes them
  into a `first-win-onboarding@1` receipt and the `first-win-onboarding` gate fails closed unless
  every step resolves to a committed realization and activation was confirmed live (proven
  end-to-end on `lba-golden`: fresh Ubuntu 24.04 VM -> LabVIEW 2026 CE + VIPM -> NI-account
  activation -> headless RunVI 42). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-034: Governed 26514 information for users

- Status: Proven
- Area: Documentation / information for users (ISO/IEC/IEEE 26514:2022)
- Statement: The system shall keep the bounded ISO/IEC/IEEE 26514
  information-for-users product set complete and command-covering, so a
  fail-closed gate blocks the build when a required user-information item is
  missing or a contributed command is undocumented.
- Rationale: A `repo-standards-review` audit scored the repo 25/25 on the scored
  lenses but found the substantive gaps live where conformance is not gated; the
  weakest surface was 26514 user information (a single user guide). Gating a
  bounded 26514 product set keeps user information from drifting from the product
  (ADR-0024).
- Acceptance Criteria:
  - The bounded product set exists under `docs/information-for-users/`: a
    navigation hub, getting started, user guide, command reference, glossary,
    FAQ, audience-and-task model, delivery profile, information plan, and a
    conformance boundary; each is non-trivial.
  - The command reference covers every VS Code command the extension contributes
    (cross-checked against `package.json`).
  - The conformance boundary states a bounded product claim and explicitly
    disclaims full process conformance to 26514 Clauses 5-6 (`26514 §4`).
  - The navigation hub indexes every item; a self-test proves the checker fails
    closed on an empty or incomplete set.
- Change Guidance: The checker `experiments/information-for-users/verify-information-for-users.mjs`
  plus its self-test are gated by `information-for-users-26514` in
  `verify-local-gates` and mapped in the RTM; the set is registered in the 15289
  information item map. Authored under the singular-requirement directive (one
  `shall`).

---

### LBA-REQ-035: Generated test report and configuration status accounting

- Status: Proven
- Area: Assurance / configuration management (ISO/IEC/IEEE 29119-3 test report; ISO 10007 / ISO/IEC/IEEE 12207 status accounting)
- Statement: The system shall generate the test report and configuration
  status-accounting record from the verification apparatus, so a fail-closed gate
  blocks the build when the committed record drifts from the gates, correspondence
  rules, requirements, and decisions it accounts for.
- Rationale: The repo kept a test *plan* (design) but no executed test *report*
  (ISO/IEC/IEEE 29119-3) and no *configuration status accounting* record (ISO
  10007); a deeper clause-level standards audit found the executed outcomes and
  the controlled configuration state were never recorded as governed information
  items. A single hand-written report would drift; generating it from the very
  apparatus CI enforces keeps the outcomes current by construction (ADR-0025).
- Acceptance Criteria:
  - `docs/testing/test-report.md` exists and is GENERATED (never hand-edited): it
    states the 29119-2 completion criteria, enumerates the fail-closed gate
    inventory and the correspondence rules (29119-3 executed evidence), records
    the coverage floors, and accounts the requirement / ADR / gate / test-item
    configuration state (ISO 10007 status accounting).
  - The generator is deterministic (no timestamps / HEAD): two renders are
    byte-identical, so `--check` is a reliable drift gate.
  - The `test-report-current` gate fails closed when the committed report drifts
    from the sources; the self-test also proves fail-closed detection on any
    mutation.
- Change Guidance: The generator `experiments/reqs-coverage/generate-test-report.mjs`
  plus its self-test are gated by `test-report-current` in `verify-local-gates`
  and mapped in the RTM; the report is registered in the 15289 information item
  map. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-036: Resolvable, invariant-complete release procedure

- Status: Proven
- Area: Configuration management / release process (ISO/IEC/IEEE 15289 procedure; ISO/IEC/IEEE 12207 / ISO 10007 release process)
- Statement: The system shall keep the ISO/IEC/IEEE 15289 release procedure
  resolvable and invariant-complete, so a fail-closed gate blocks the build when
  the procedure cites a workflow or script that does not resolve or omits a
  required release invariant.
- Rationale: A deeper clause-level standards audit found the repo carried a 12207
  move/transition procedure but no *release* procedure information item — the
  signed, corroborated release flow was scattered across the CM plan's branch
  governance and the corroboration-grid requirements. A procedure that could
  silently cite a renamed workflow would mislead a releaser; gating it keeps the
  procedure resolvable by construction (ADR-0026).
- Acceptance Criteria:
  - `docs/release/release-procedure.md` exists and gives the step-by-step signed,
    corroborated release: release branch → version bump → `--no-ff` merge to
    `main` → corroboration quorum → bidirectional agreement → keyless signing
    (Fulcio + rekor) → transparency-log inclusion → immutable GitHub Release →
    verify-before-install → merge back.
  - Every workflow / script / action path the procedure cites resolves on disk.
  - The procedure names every required release invariant (SemVer tag on `main`,
    bidirectional agreement, keyless signing, transparency-log inclusion,
    verify-before-install).
  - The checker fails closed when a cited path is missing or a required invariant
    is dropped (proven by the self-test).
- Change Guidance: The checker `experiments/release/verify-release-procedure.mjs`
  plus its self-test are gated by `release-procedure-references-resolve` in
  `verify-local-gates` and mapped in the RTM; the procedure is registered in the
  15289 information item map. Authored under the singular-requirement directive
  (one `shall`).

---

### LBA-REQ-037: Continuous five-lens compliance self-audit

- Status: Proven
- Area: Assurance / configuration management (repo-standards-review five-lens rubric over 29148/42010/29119/10007/15289/26514)
- Statement: The system shall self-audit its five-lens standards posture at
  clause-evidence granularity, so a fail-closed gate blocks the build when any
  lens drops below its target score or a required information item, wired gate, or
  clause anchor is missing.
- Rationale: The standards audit's meta-finding (F4) was that non-gated
  conformance is where standards drift silently, and the coarse 25/25 was a
  point-in-time score rather than a continuously-verified guarantee. A generated,
  fail-closed self-audit that re-scores the repo against the repo-standards-review
  five-lens rubric on every change makes full compliance corroborated by
  construction rather than asserted (ADR-0027).
- Acceptance Criteria:
  - `experiments/compliance/verify-compliance-posture.mjs` encodes each lens's
    level-5 clause-evidence — real information items, wired fail-closed gates, and
    standard clause anchors — and scores REQ/ARCH/TEST/CM/DOC.
  - `docs/compliance/compliance-posture.md` is generated and reports 25/25 with a
    per-lens evidence checklist; `--check` fails closed if the posture is below
    target or the scorecard drifts.
  - The scoring fails closed on any single missing clause-evidence item (proven by
    the self-test), and the deep-compliance artifacts (test report, release
    procedure) are load-bearing across lenses.
- Change Guidance: The checker `experiments/compliance/verify-compliance-posture.mjs`
  plus its self-test are gated by `continuous-compliance-self-audit` in
  `verify-local-gates` and mapped in the RTM; the scorecard is registered in the
  15289 information item map. Authored under the singular-requirement directive
  (one `shall`).

---

### LBA-REQ-038: LabVIEW activation confirmation via a headless known-answer probe

- Status: Proven
- Area: Deployment / onboarding (ADR-0023 Phase 1 — personal golden-VM activation confirmation)
- Statement: The system shall confirm LabVIEW activation with a headless
  known-answer probe VI, so a fail-closed gate refuses an install whose activation
  receipt does not show the probe executed and returned the known answer.
- Rationale: ADR-0023's onboarding hinges on confirming activation before minting
  a personal golden VM, and license-file parsing is brittle for Community Edition.
  A functional probe — `LabVIEWCLI RunVI` on the shipped, canonical
  `AddTwoNumbers.vi` — that must return the known answer is the robust signal and
  doubles as the benchmark-execution path. This is the first delivered slice of
  the Planned LBA-REQ-033 umbrella, proven live on the reference host's activated
  LabVIEW 2026.
- Acceptance Criteria:
  - `experiments/activation/probe-activation.sh` runs `LabVIEWCLI -OperationName
    RunVI` headless (Xvfb) on the known-answer probe VI and captures a raw result.
  - `buildActivationReceipt.mjs` produces a deterministic `activation-receipt@1`
    whose digest covers only the verdict-bearing fields (inputs, expected + parsed
    output, exit code, success, VI name, LabVIEW version), so a committed real
    capture replays offline byte-stably.
  - Activation is confirmed only when the probe exits cleanly, reports success,
    and returns the expected sum; the checker FAILS CLOSED on a non-zero exit, a
    wrong value, a missing success line, a tampered digest, or a contradicted
    verdict.
  - A committed REAL capture + receipt (LabVIEW 2026, 20 + 22 = 42) is the live
    evidence; CI replays it deterministically without LabVIEW.
- Change Guidance: The builder/validator `experiments/activation/buildActivationReceipt.mjs`
  plus its self-test are gated by `activation-receipt-confirms-activation` in
  `verify-local-gates` and mapped in the RTM. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-039: Mesh-actor registration gated on activation

- Status: Proven
- Area: Deployment / onboarding (ADR-0023 Phase 1 — register the golden VM as a mesh actor)
- Statement: The system shall register a golden VM as a mesh actor only after its
  activation receipt confirms LabVIEW is activated, so a fail-closed gate refuses
  registration for an unconfirmed or tampered receipt.
- Rationale: ADR-0023's onboarding invariant is that activation is confirmed
  before a VM joins the mesh. Binding registration to the LBA-REQ-038 activation
  receipt enforces that an unactivated or non-operational box cannot be enrolled
  as a benchmark actor — the confirmation and the enrollment are one fail-closed
  chain.
- Acceptance Criteria:
  - `registerGoldenActor` validates the `activation-receipt@1` (schema, digest,
    verdict) and only then composes the golden `mesh-actors.csv` row.
  - Registration is idempotent: re-registering the same role + actor_id replaces
    the row and preserves existing mesh rows.
  - An unactivated or tampered receipt is REFUSED and the registry is left
    untouched (proven by the self-test).
- Change Guidance: The registrar `experiments/activation/registerMeshActor.mjs`
  plus its self-test are gated by `mesh-actor-registration-requires-activation` in
  `verify-local-gates` and mapped in the RTM. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-040: Distributed capacity-weighted parallel workload

- Status: Proven
- Area: Deployment / distributed execution (ADR-0028; docs/roadmap.md North Star mesh)
- Statement: The system shall distribute an independent-task workload across a
  budget-capped pool of ripgrep-only instances proportional to each instance's
  capacity, so a fail-closed gate proves the shards ran disjointly on distinct
  instances with every task passing.
- Rationale: The North Star is on-demand distributed benchmark runs across planes
  with no central aggregation (docs/roadmap.md). A capacity-weighted executor that
  dynamically discovers a budget-capped pool (this host + codespaces + local VMs),
  splits the workload proportionally, and runs the shards concurrently — every
  instance searching with ripgrep only — is the first distributed-execution
  primitive and spreads load off the host, the only instance with LabVIEW
  (ADR-0028). Deliberately not two-instance-specific: N heterogeneous instances.
- Acceptance Criteria:
  - `discoverPool` enumerates the host (always) + labview-benchmark-actor
    codespaces + running VMs up to a conservative budget (default host + 2
    remote), concurrency = pool size; stopped instances may be resumed up to the
    cap.
  - `capacityWeightedPartition` splits the task list proportional to static
    per-type weights (host fastest); the split is deterministic given the weights.
  - Per-type SSH adapters (local / `gh codespace ssh` / `vagrant ssh`) run the
    shards concurrently; every instance attests ripgrep-only search.
  - `validateReceipt` fails closed unless the capacity split re-derived from the
    recorded weights reproduces the disjoint shards, the instances are distinct,
    all searched with ripgrep, and every task passed.
  - Live evidence: 42 self-tests split host 25 / codespace 9 / codespace 8 across
    three instances, all passed concurrently; the receipt replays offline in CI.
- Change Guidance: The executor `experiments/parallel/parallelWorkload.mjs` +
  `runParallel.mjs` and the self-test are gated by `distributed-parallel-workload`
  in `verify-local-gates` and mapped in the RTM. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-041: Capability-aware distributed task routing

- Status: Proven
- Area: Deployment / distributed execution (ADR-0029; extends ADR-0028)
- Statement: The system shall route each distributed task only to an instance
  advertising the capability the task requires, so a fail-closed gate proves every
  task ran on a capability-matching instance.
- Rationale: The distributed executor (ADR-0028) is heterogeneous, but LabVIEW
  lives only on capable instances (this host and, later, LabVIEW VMs) — a VI task
  sent to a node-only codespace would simply fail. Capability-aware routing sends
  each task only where it can run: LabVIEW work to LabVIEW-capable instances,
  non-LabVIEW parts to codespaces, so the fleet does real cross-plane work
  correctly (ADR-0029, operator directive).
- Acceptance Criteria:
  - Instances advertise capabilities (host: `labview` iff LabVIEWCLI present +
    `node`; codespace: `node`); tasks declare required capabilities.
  - `routeByCapability` capacity-weight-splits each capability group across only
    the advertising instances, and throws if a required capability is
    unsatisfiable.
  - `validateRouting` fails closed unless every task ran on a capability-matching
    instance, the re-route from the recorded capabilities + weights reproduces the
    shards, they are disjoint + cover every task + distinct-instance + ripgrep-only
    + all passed.
  - Live evidence: a real `LabVIEWCLI RunVI` activation probe routed to the host
    while 43 node self-tests spread across the host + two codespaces, all passed;
    the receipt replays offline in CI.
- Change Guidance: The router `experiments/parallel/capabilityRouter.mjs` +
  `runCapabilityRouted.mjs` and the self-test are gated by `capability-aware-routing`
  in `verify-local-gates` and mapped in the RTM. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-042: Cross-plane LabVIEW liveness

- Status: Proven
- Area: Deployment / cross-plane (ADR-0030; extends ADR-0029; advances ADR-0023 Phase 1)
- Statement: The system shall confirm cross-plane LabVIEW liveness by running the
  known-answer activation probe on every LabVIEW plane, so a fail-closed gate
  proves at least two independent LabVIEW planes are activated and operational.
- Rationale: Real cross-plane comparison (the North Star) needs more than one
  activated LabVIEW plane. The capability router (ADR-0029) now reaches the host
  plus a LabVIEW VM (the Phase 1 golden VM, ADR-0023). Running the known-answer
  probe on each plane concurrently and asserting each returns the answer proves the
  fleet has independent, activated, operational LabVIEW planes to compare across
  (ADR-0030).
- Acceptance Criteria:
  - `runCrossPlaneLiveness.mjs` discovers every LabVIEW plane (the host if
    LabVIEWCLI is present + running VirtualBox VMs answering `ls LabVIEWCLI` over
    their ssh forward) and runs `LabVIEWCLI RunVI` on the shipped `AddTwoNumbers.vi`
    on each concurrently.
  - `validateLiveness` fails closed unless >= 2 distinct planes each returned the
    known answer (`7 + 5 = 12`), reported RunVI success, and are activated.
  - Live evidence: this host + the Ubuntu 24.04 golden VM
    (`lba-ubuntu2404-labview2026-scratch`), both LabVIEW 2026 activated, both
    returning 12; the receipt replays offline in CI.
- Change Guidance: The core `experiments/activation/crossPlaneLiveness.mjs` +
  `runCrossPlaneLiveness.mjs` and the self-test are gated by
  `cross-plane-labview-liveness` in `verify-local-gates` and mapped in the RTM.
  Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-043: Cross-plane VI Analyzer determinism

- Status: Proven
- Area: Deployment / cross-plane comparison (ADR-0031; extends ADR-0030; builds on LBA-REQ-015)
- Statement: The system shall verify cross-plane benchmark determinism by comparing
  the same VI Analyzer config's deterministic resultHash across every LabVIEW plane,
  so a fail-closed gate proves the planes agree.
- Rationale: Cross-plane liveness (ADR-0030) proved the fleet has >= 2 activated
  LabVIEW planes; the North Star is objective, reproducible cross-plane
  *comparison*. LBA-REQ-015's resultHash canonicalizes a VI Analyzer run so it is
  machine-independent, so running the same config on each plane and asserting the
  hashes match proves benchmark equivalence rather than a subjective claim
  (ADR-0031).
- Acceptance Criteria:
  - `runCrossPlaneViAnalyzer.mjs` runs the shipped `LabVIEWCLIExampleProject` on
    every LabVIEW plane concurrently and computes each plane's resultHash via the
    established `summarizeViAnalyzerReport` (LBA-REQ-015).
  - `validateComparison` fails closed unless >= 2 distinct planes each carry a
    resultHash and ALL resultHashes are identical (the consensus).
  - Live evidence: this host + the Ubuntu golden VM, both LabVIEW 2026, 69 tests,
    a byte-identical resultHash; the receipt replays offline in CI.
- Change Guidance: The core `experiments/vi-analyzer/crossPlaneComparison.mjs` +
  `runCrossPlaneViAnalyzer.mjs` and the self-test are gated by
  `cross-plane-vi-analyzer-determinism` in `verify-local-gates` and mapped in the
  RTM. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-044: Remotely automatable Ubuntu golden base and provisioner

- Status: Proven
- Area: Deployment / onboarding (ADR-0023 Phase 1 -- the from-scratch golden-VM provisioner)
- Statement: The system shall provision the from-scratch Ubuntu golden VM with a
  remotely automatable base before human login, preserve that proof in every
  production golden clone, then install both LabVIEW 2026 Community and VIPM, so
  fail-closed gates block the build when OpenSSH, Git, supported guest utilities,
  LabVIEW, or VIPM are omitted.
- Rationale: ADR-0023's golden VM is "Ubuntu + LabVIEW + VIPM", but a clean Ubuntu
  base previously required graphical login before OpenSSH and Git were available.
  The unattended hook establishes that boundary before login. The production
  definition and package receipt must retain it so a later golden clone cannot lose
  remote automation while continuing to appear valid.
- Acceptance Criteria:
  - `build-virtualbox.sh` invokes the supported unattended post-install template,
    accepts the disposable credential only by private file, and binds SSH only to an
    operator-selected host-loopback NAT port.
  - `base-bootstrap.sh` installs and enables OpenSSH, Git, and supported VirtualBox
    guest utilities, then emits a machine-readable first-boot PASS receipt.
  - `production-golden-box.Vagrantfile` fails closed when that receipt is missing or
    stale, and its governed metadata binds the exact definition digest.
  - `golden-activation-cycle.ps1 -Mode Package` validates and binds the base receipt
    before any existing box deletion, VM halt, or Vagrant packaging, in addition to
    the console, activation, and identity-freshness guards.
  - `cleanroom/ubuntu-labview/provision-guest.sh` installs `ni-labview-2026-community`
    from the NI apt repo signed by the committed keyring.
  - It installs VIPM from the JKI package server
    (`https://packages.jki.net/vipm/preview/vipm_latest_preview_amd64.deb`) via
    `dpkg -i` + `apt-get install -f`, idempotent via a `dpkg -s vipm` guard.
  - The deterministic base, golden-box, and provisioner tests fail closed unless all
    early and later boundaries remain present.
  - Live evidence: VIPM 26.3.1-4000 was installed on the real scratch VM
    (`lba-ubuntu2404-labview2026-scratch`) from the JKI source; the receipt records it.
- Change Guidance: The base and golden-box tests plus
  `experiments/provisioner/checkProvisioner.mjs` are gated by
  `ubuntu-base-bootstrap-prerequisites`, `ubuntu-production-golden-box`, and
  `provisioner-installs-labview-and-vipm` in `verify-local-gates` and mapped in the
  RTM. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-045: Human-assisted VM bridge

- Status: Proven
- Area: Deployment / onboarding (ADR-0032 -- human-in-the-loop secret safety)
- Statement: The system shall provide a human-assisted terminal bridge to the golden
  VM that lets an automation agent drive the VM's interactive shell while a human
  types any password or token directly on the VM, so a fail-closed gate proves
  credentials never transit the agent.
- Rationale: Agent-driven golden-VM onboarding (ADR-0023) needs secrets -- LabVIEW
  and VIPM activation, sudo passwords -- that must never pass through the automation
  agent or the LLM. A shared tmux session that lives on the VM lets the agent drive
  every non-secret step while the human supplies a credential in-band, exactly at the
  prompt (ADR-0032).
- Acceptance Criteria:
  - `tools/vm-bridge/vm-bridge.sh` drives the VM's shell over ssh via tmux
    `send-keys`/`capture-pane` (run/send/keys/read) and offers a human `attach`.
  - `secret?` detects a credential prompt so the agent hands off instead of answering.
  - The bridge is secret-safe: no `--password`/`--token` flag, no `read -s`, no
    `sshpass`, no credential env var. `checkVmBridge` fails closed on any of these.
  - Live evidence: the agent drove the scratch VM and a real `password:` prompt was
    detected (agent exit 42) + handed off to the human, never answered; the receipt
    records it.
- Change Guidance: The checker `experiments/vm-bridge/checkVmBridge.mjs` plus its
  self-test are gated by `vm-bridge-human-assisted-secret-safety` in
  `verify-local-gates` and mapped in the RTM. Authored under the singular-requirement
  directive (one `shall`).

---

### LBA-REQ-046: VIPM functionally installs a community package

- Status: Proven
- Area: Deployment / onboarding (ADR-0023 Phase 1 -- functional VIPM on the golden VM)
- Statement: The system shall prove VIPM functionally installs a LabVIEW community
  package into the golden VM's LabVIEW package library, so a fail-closed gate blocks the
  claim unless the operator-designated self-test package installed cleanly with its
  files landing in vi.lib.
- Rationale: LBA-REQ-044 proves the provisioner INSTALLS the VIPM tool; the golden VM
  is only "Ubuntu + LabVIEW + VIPM" (ADR-0023) once VIPM actually WORKS to install a
  package. The operator designated g-cli (`wiresmith_technology_lib_g_cli`) as the VIPM
  self-test; installing it also exercises real dependency resolution.
- Acceptance Criteria:
  - On the from-scratch golden VM, VIPM (Community Edition) installs the self-test
    package g-cli plus its dependency closure into LabVIEW 2026.
  - Each installed package leaves a `files-installed` manifest in the VIPM package
    database and its VIs land under `vi.lib`.
  - `validateVipmInstallReceipt` fails closed unless every recorded package installed
    cleanly (`No Errors`, > 0 files), vi.lib gained files, the designated package is
    present, and the verdict-bearing digest is intact.
  - Live evidence: VIPM 26.3.1-4000 installed g-cli 3.0.1.98 (+ LUnit, LUnit-for-G-CLI,
    Rainbow Terminal) on `lba-golden`; 279 files under vi.lib; the receipt records it.
- Change Guidance: The receipt validator
  `experiments/vipm-install/vipmInstallReceipt.mjs` plus its self-test are gated by
  `vipm-functional-package-install` in `verify-local-gates` and mapped in the RTM.
  Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-047: Live golden-VM status and idle-time analysis

- Status: Proven
- Area: Deployment / onboarding (ADR-0023 Phase 1 -- live golden-VM visibility)
- Statement: The system shall stream the golden VM live status and analyze a captured
  timeline for idle spans, so a fail-closed gate proves the committed idle-time analysis
  is correctly derived from the samples.
- Rationale: The human-assisted golden-VM workflow has long stretches of "dead time"
  invisible to both human and agent -- LabVIEW sitting idle while VIPM silently waits to
  connect is the archetype. A live monitor that streams the VM's CPU busy% over the
  bridge, plus a deterministic idle-time analysis of a captured timeline, surface and
  quantify that dead time so it can be driven out (advances ADR-0023 Phase 1).
- Acceptance Criteria:
  - `experiments/vm-live-status/vm-live-status.sh` streams overall CPU busy% (plus
    LabVIEW cpu/mem + vipm/Xvfb presence) over the bridge and can capture an NDJSON series.
  - `vmStatusAnalysis.mjs` derives contiguous idle vs busy spans, idle %, and the longest
    idle run from a sample series.
  - `validateStatusTimelineReceipt` fails closed unless the committed analysis re-derives
    exactly from the samples and the digest is intact.
  - Live evidence: a real 44s capture on `lba-golden` (a mid-capture CPU burst) yielded
    63.6% idle, two idle spans, longest idle run 18s; the receipt records it.
- Change Guidance: The analyzer `experiments/vm-live-status/vmStatusAnalysis.mjs` plus its
  self-test are gated by `vm-live-status-idle-analysis` in `verify-local-gates` and mapped
  in the RTM. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-048: Golden-VM Mass Compile benchmark

- Status: Proven
- Area: Deployment / benchmark (ADR-0023 Phase 1 -- the golden VM as a benchmark actor)
- Statement: The system shall benchmark the golden VM by mass-compiling the public
  icon-editor source with LabVIEWCLI, so a fail-closed gate proves the committed benchmark
  result is correctly derived and cross-plane comparable.
- Rationale: The golden VM exists to run objective, reproducible benchmarks -- the North
  Star is cross-plane comparison. A MassCompile of a pinned public source
  (`ni/labview-icon-editor`) is a real LabVIEW workload whose machine-independent result
  (VI count + bad count + success) is comparable across planes, with the compile time as
  the performance metric. This replaces the deferred VI Analyzer benchmark (operator-directed).
- Acceptance Criteria:
  - `LabVIEWCLI -OperationName MassCompile` compiles the icon-editor `resource/` source
    headless-as-actor (Xvfb, VI Server 3363).
  - `massCompileBenchmark.mjs` records the result (directory, VI/CTL count, bad-VI count,
    success) plus a timing-invariant `resultHash` and the compile time.
  - `validateMassCompileReceipt` fails closed unless the `resultHash` re-derives from the
    result, the verdict matches the rule, the bad-VI list is consistent with its count, and
    the digest is intact.
  - Live evidence: MassCompile of `ni/labview-icon-editor` `resource/` on `lba-golden`
    compiled 307 VIs/CTLs with 0 bad and "operation succeeded" in ~24s; the receipt records it.
- Change Guidance: The benchmark validator `experiments/mass-compile/massCompileBenchmark.mjs`
  plus its self-test are gated by `mass-compile-benchmark` in `verify-local-gates` and mapped
  in the RTM. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-049: Golden-VM provisioner headless-LabVIEW readiness

- Status: Proven
- Area: Deployment / provisioning (ADR-0023 Phase 1 -- the one-command golden VM)
- Statement: The system shall verify the golden-VM provisioner installs every
  headless-LabVIEW prerequisite -- Xvfb, VI Server (TCP 3363) configuration for both LabVIEW
  executable basenames, quoted access lists, and the post-install reboot -- so a fail-closed
  gate proves a fresh one-command provision yields a headless-benchmark-ready VM.
- Rationale: The near-term First Win is a one-command from-scratch golden VM, but a fresh
  provision was NOT headless-ready until three fixes were applied by hand during bring-up:
  Xvfb was missing, the VI Server config had to be written for BOTH `labview.conf` and
  `labviewcommunity.conf` (LabVIEW picks its config file by the launched exe basename), and
  the install needed a reboot before VI Server would bind :3363. Folding those into the
  provisioner and gating its completeness keeps that knowledge from silently regressing.
- Acceptance Criteria:
  - `provision-guest.sh` apt-installs `xvfb` (headless display for `LabVIEWCLI` over SSH).
  - It writes the VI Server config (`server.tcp.enabled`, port 3363, quoted access lists)
    into both `labview.conf` and `labviewcommunity.conf` under the primary user's home.
  - It addresses the post-install reboot (documented, with an opt-in `PROVISION_REBOOT=1`).
  - `validateReadinessReceipt` re-derives the checks from the ACTUAL script text and fails
    closed if any prerequisite is absent, the ready verdict is forged, or the digest is
    tampered.
- Change Guidance: The verifier `experiments/provisioner-readiness/provisionerReadiness.mjs`
  plus its self-test are gated by `provisioner-headless-readiness` in `verify-local-gates`
  and mapped in the RTM. The committed receipt is bound to the real `provision-guest.sh`, so
  editing the provisioner requires regenerating the fixture. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-050: Cross-plane benchmark grid

- Status: Proven
- Area: Deployment / cross-plane comparison (ADR-0031; roadmap Phase 4)
- Statement: The system shall unify the golden-VM LabVIEW benchmarks into a cross-plane
  grid that records, per benchmark, the machine-independent identity on each plane and the
  performance metric, so a fail-closed gate proves identities agree across planes and no
  determinism violation is admitted.
- Rationale: The golden VM exists to enable objective, reproducible cross-plane comparison
  -- the North Star. A single generated grid that shows every benchmark's identity
  agreement across planes (proof LabVIEW reproduces) plus its performance (the actual
  benchmark) is the artifact that comparison is for; gating it fail-closed makes a
  cross-plane determinism violation impossible to merge. First slice of the benchmark-grid
  arc (roadmap Phase 4), now proven across the OS axis (Linux + Windows).
- Acceptance Criteria:
  - `benchmarkGrid.mjs` assembles committed per-benchmark cross-plane receipts into a
    `cross-plane-benchmark-grid@1` receipt, deriving each benchmark's identity agreement +
    consensus hash from its planes.
  - The grid is OK iff no benchmark's planes disagree on identity AND at least one
    benchmark is cross-plane-proven (>= 2 agreeing planes).
  - `generate-benchmark-grid.mjs` renders `docs/benchmarks/benchmark-grid.md` and the
    pipeline keeps it current; `validateBenchmarkGrid` fails closed on a determinism
    violation, a forged agreement/verdict, or a tampered digest.
  - Live evidence: VI Analyzer (host + scratch VM) and Mass Compile of the icon-editor
    `resource/` source each agree on identity across their planes; Mass Compile is proven
    across the OS axis -- host + lba-golden (Linux) + win-VITLT-SERGIO (Windows LabVIEW 2026),
    3/3 agreeing on resultHash bf722123; the compile-time delta (39s / 24s / 211s) is the
    performance metric.
- Change Guidance: The grid assembler `experiments/benchmark-grid/benchmarkGrid.mjs` plus
  its self-test are gated by `cross-plane-benchmark-grid` in `verify-local-gates` and
  mapped in the RTM. `docs/benchmarks/benchmark-grid.md` is GENERATED -- never hand-edit;
  re-run `generate-benchmark-grid.mjs`. Authored under the singular-requirement directive
  (one `shall`).

---

### LBA-REQ-051: Icon-editor Packed Library build benchmark

- Status: Proven
- Area: Deployment / benchmark (ADR-0033 -- the 2-actor icon-editor grid, builder actor)
- Statement: The system shall build the ni/labview-icon-editor Editor Packed Library inside
  the NI LabVIEW container as a benchmark, so a fail-closed gate proves the committed build
  result is correctly derived and cross-plane comparable.
- Rationale: The operator-directed 2-actor icon-editor grid reproduces the project's real CI
  -- one actor builds the Packed Project Library (PPL), one runs the LUnit tests. The builder
  is the icon-editor's own "Editor Packed Library" build spec, which native `LabVIEWCLI
  ExecuteBuildSpec` runs in the NI LabVIEW container (`nationalinstruments/labview:2026q1-linux`)
  where LabVIEW is licensed + headless (RunVI known-answer confirmed) -- no g-cli required for
  the build.
- Acceptance Criteria:
  - `LabVIEWCLI -OperationName ExecuteBuildSpec` builds the "Editor Packed Library" spec of
    `lv_icon_editor.lvproj` in the NI container and emits `lv_icon.lvlibp`.
  - `pplBuildBenchmark.mjs` records the machine-independent build identity (project + target +
    build spec + generated artifact + success) plus the build time (and byte size).
  - `validatePplReceipt` fails closed unless the `resultHash` re-derives, the verdict matches
    the rule, and the digest is intact.
  - Live evidence: the NI container built `lv_icon.lvlibp` (2.9 MB) from the pinned icon-editor
    (`9545c483`) in ~59s, `ExecuteBuildSpec operation succeeded`.
- Change Guidance: The builder `experiments/ppl-build/pplBuildBenchmark.mjs` plus its
  self-test are gated by `ppl-build-benchmark` in `verify-local-gates` and mapped in the RTM.
  The companion TESTER actor (LUnit via g-cli) is the next slice per ADR-0033. Authored under
  the singular-requirement directive (one `shall`).

---

### LBA-REQ-052: g-cli launcher built from Rust + proven on host

- Status: Proven
- Area: Deployment / benchmark (ADR-0033 -- the 2-actor icon-editor grid, tester-actor enabler)
- Statement: The system shall build the g-cli launcher from its Rust source and prove it on
  this host, so a fail-closed gate confirms the committed round-trip is correctly derived and
  cross-plane comparable.
- Rationale: The grid's TESTER actor runs the icon-editor LUnit suite via `g-cli ... lunit`.
  On Linux g-cli ships no prebuilt binary: the launcher is the `rust-proxy` crate
  (`G-CLI/G-CLI`) that opens a TCP server, launches LabVIEW on the target VI, and streams the
  VI's arguments / output / exit code back over the socket. Building it from source and
  proving a real LabVIEW round-trip on this host is the enabler for that actor.
- Acceptance Criteria:
  - `cargo build --release` builds the `g-cli` binary from the pinned source.
  - `g-cli` detects the host LabVIEW install and completes a full round-trip: it launches the
    target VI, which echoes the args back over TCP and sets the exit code.
  - `gcliProxyBenchmark.mjs` records the machine-independent proof identity (tool + version +
    source commit + operation + args in + echoed text + exit code + LabVIEW version/bitness).
  - `validateGcliReceipt` fails closed unless the echo matches the args sent, the `resultHash`
    re-derives, the verdict matches the rule, and the digest is intact.
  - Live evidence: g-cli 3.0.1 built from Rust in ~6.7s, then drove host LabVIEW 2026
    (headless) to run `Echo Parameters.vi`, which echoed `hello/from/host` and exited 0.
- Change Guidance: The builder + validator `experiments/g-cli-proxy/gcliProxyBenchmark.mjs`
  plus its self-test are gated by `g-cli-proxy-proof` in `verify-local-gates` and mapped in
  the RTM. With the launcher proven, the tester-actor slice is realized by LBA-REQ-053
  (`g-cli lunit` with the LUnit framework from `icon-editor-developer.vipc`, not
  `runner_dependencies.vipc`). Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-053: Icon-editor LUnit test benchmark

- Status: Proven
- Area: Deployment / benchmark (ADR-0033 -- the 2-actor icon-editor grid, tester actor)
- Statement: The system shall run the ni/labview-icon-editor LUnit suite via g-cli as a
  benchmark, so a fail-closed gate proves the committed test inventory is correctly derived
  and cross-plane comparable.
- Rationale: This is the TESTER actor of the operator-directed 2-actor icon-editor grid
  (companion to the builder, LBA-REQ-051). The Rust-built g-cli (LBA-REQ-052) runs the
  project's real unit tests via `g-cli lunit`. The LUnit framework is installed from the
  project's CORRECT `icon-editor-developer.vipc` (the developer/test dependency) -- NOT the
  CI-runner `runner_dependencies.vipc`, which needlessly bundles the g-cli VIPM package
  (the launcher is built from Rust) and the PowerShell-automation glue.
- Acceptance Criteria:
  - `g-cli --lv-ver 2026 --arch 64 lunit -- -r <report.xml> lv_icon_editor.lvproj` discovers
    the project's LUnit test classes, runs them, and emits a JUnit report.
  - `lunitTestBenchmark.mjs` records the machine-independent test inventory (sorted
    `class/case` set + suite structure) plus the observed outcomes (passed/failed/errored).
  - `validateLunitReceipt` fails closed unless the inventory length matches the total, the
    `resultHash` re-derives, the verdict matches the rule, and the digest is intact.
  - Live evidence: g-cli lunit ran the suite on `lba-golden` -- 4 LUnit classes / 25 cases
    (10 passed, 2 failed, 8 errored, 5 setup/helper), a well-formed 14.7 KB JUnit report in
    5.4 s. The 8 errors are window-geometry / INI tests that need a real editor window,
    unavailable under headless xvfb.
- Change Guidance: The tester `experiments/lunit-test/lunitTestBenchmark.mjs` plus its
  self-test are gated by `lunit-test-benchmark` in `verify-local-gates` and mapped in the
  RTM. The benchmark asserts the tester actor EXECUTED the suite + produced a well-formed
  report matching its inventory (the machine-independent identity), not that the icon-editor
  tests are all green (outcomes are environment-dependent). With builder (LBA-REQ-051) +
  tester proven, the 2-actor icon-editor grid is complete. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-054: Benchmark Observatory (suite-wide coverage + determinism map)

- Status: Proven
- Area: Deployment / benchmark (ADR-0034 -- the observatory above the cross-plane grid)
- Statement: The system shall assemble every committed benchmark receipt into a
  benchmark-type x plane coverage matrix (the Benchmark Observatory), so a fail-closed gate
  proves the suite-wide determinism ledger and coverage are correctly derived.
- Rationale: The suite now spans several benchmark types (VI Analyzer, Mass Compile, the
  icon-editor PPL build + LUnit test) across several planes (bare-metal host, golden VM, NI
  container, Windows). The per-benchmark grid (ADR-0031) proves determinism but offers no
  suite-wide view. One governed artifact must map what has been measured where, whether it
  reproduces, and what to measure next.
- Acceptance Criteria:
  - `benchmarkObservatory.mjs` folds every committed benchmark receipt into a benchmark-type
    x plane coverage matrix, a determinism ledger (identity must agree across a benchmark's
    planes), and a data-driven frontier (the empty cells).
  - The observatory is derived from committed receipts (pure + offline) and the generated
    `docs/benchmarks/benchmark-observatory.md` is regenerated in the `lba verify` pipeline.
  - `validateObservatory` fails closed on a determinism violation, a coverage matrix that
    contradicts the receipts, a stale surface, a forged verdict, or a tampered digest.
  - Derived evidence: 4 benchmark types x 5 planes, 2 cross-plane-proven (Mass Compile 3
    planes, VI Analyzer 2 planes), 2 pending, 0 violations, ~35% cell coverage, 13-cell
    frontier.
- Change Guidance: The `experiments/benchmark-observatory/` model + generator + self-test are
  gated by `benchmark-observatory` in `verify-local-gates` and mapped in the RTM. The
  observatory composes with -- does not replace -- the grid (ADR-0031) + the 2-actor
  icon-editor grid (ADR-0033); new benchmark types / planes / projects slot in as receipts.
  Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-055: Handoff Beacon -- capture-status (human-in-the-loop signal)

- Status: Proven
- Area: Deployment / agentic (ADR-0035 -- the Handoff Beacon Protocol)
- Statement: The system shall emit a machine-readable capture-status beacon for each
  LabVIEW-launch capture (capturing -> stopped/failed), so a fail-closed gate proves the rich
  stop payload (wroteToDisk, peak write throughput + its frame, per-disk breakdown) is
  correctly derived and an agent can await a human-in-the-loop step.
- Rationale: The reviewer VM exists because some steps need a human -- run a VI, then click
  Stop. Those steps are invisible to the agent except through chat, so it guesses or re-asks.
  A capture-status beacon turns the human's Stop into an AWAITED, machine-observable event and
  carries a pointer straight to the evidence (the peak-write frame), so human assistance is
  leveraged efficiently. This is the first instance of the Handoff Beacon Protocol (ADR-0035).
- Acceptance Criteria:
  - `buildCaptureStatus` derives, from the capture's resource samples, `wroteToDisk` (a
    per-disk write rate above a threshold for a minimum number of samples), the peak write
    MB/s + the disk + the frame index where it peaked, and a per-physical-disk write/read peak
    breakdown; `buildCapturingStatus` / `buildFailedStatus` cover the other lifecycle states.
  - The extension writes `capture-status.json` into the run dir at capture START and STOP (or
    FAILED on assembly error), best-effort (never perturbing the capture).
  - `Capture LabVIEW Launch` records the current Windows graphical seat with ffmpeg `gdigrab`
    or the operator-visible Ubuntu desktop at up to `labviewBenchmarkActor.captureMaxFps` frames per
    second (default 12; LBA-REQ-112). Xorg uses ffmpeg `x11grab` against the inherited
    active `DISPLAY`. Wayland keeps a persistent GJS/D-Bus client connected to GNOME Shell's native
    recorder, launches LabVIEW in the inherited visible session for operator interaction, finalizes the
    video on Stop, then extracts PNG frames at that maximum before assembly. It resolves the LabVIEW 2026 Linux
    executable, samples CPU/RAM/disk activity from `/proc`, and labels the assembled record `LINUX` with
    source `ffmpeg-x11grab` or `gnome-shell-screencast`.
  - `reviewer-workstation/await-handoff.sh` runs the guest poll ONCE and blocks until the
    beacon resolves (stopped|failed) or a timeout, printing the resolved payload -- the one
    sanctioned poll in the agentic flow.
  - `validateCaptureStatus` fails closed on a wrong schema, an unknown state, or a stopped/
    failed beacon missing its payload.
  - On STOP the Frame Correlator opens on the beacon's peak-write frame (derived via
    `peakFrameIndexOf` / `readPeakFrameIndex`, clamped into range by `clampFrameIndex` and
    carried into the correlator model by `buildCorrelatorModel`), so the human + agent land on
    the evidence rather than scrubbing from frame 0.
- Change Guidance: The `experiments/handoff-beacon/` payload builder and `src/capturePlatform.ts`
  plus self-tests are gated by `handoff-capture-status` and `ubuntu-native-labview-capture` in
  `verify-local-gates` and mapped in the RTM; the builder is staged
  into `media/` and loaded by `src/extension.ts`. The protocol extends (ADR-0035) with an
  agent->human request beacon, a keyless-signed reviewer verdict beacon, and a bus post; each
  ships as its own governed slice. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-056: Handoff Beacon -- agent->human request (human-step barrier)

- Status: Proven
- Area: Deployment / agentic (ADR-0036 -- agent->human request beacon, under the Handoff Beacon Protocol ADR-0035)
- Statement: The system shall surface an agent's request for a human step as an in-VM VS Code
  notification whose "Mark step done" / "Skip" actions emit a machine-readable op-done beacon,
  so a fail-closed gate proves the request/answer payloads are correctly derived and the agent
  can await a human-in-the-loop step it initiated.
- Rationale: The capture-status beacon (LBA-REQ-055) let the agent AWAIT a human step (Stop).
  This closes the OTHER direction: the agent's ASK -- "run this VI", "activate LabVIEW", "log in
  to VIPM" -- was invisible except through chat, so it re-asked and wasted turns. Making the ask
  a first-class, in-VM, machine-observable event (a reusable human-step BARRIER) lets the agent
  request a manual step and resume exactly when the human answers.
- Acceptance Criteria:
  - `buildAgentRequest` / `buildOpDone` derive the `agent-request@1` / `op-done@1` payloads;
    `validateAgentRequest` / `validateOpDone` fail closed on a wrong schema, an empty id/title,
    or an unknown outcome; `selectPendingRequest` returns the newest unanswered request
    (deterministic), so an answered ask is never re-surfaced.
  - The extension watches `handoff/requests/` and surfaces the newest pending request as a
    `showInformationMessage` with "Mark step done" (prompts an optional note) and "Skip"; both
    actions are also palette commands (`labviewBenchmarkActor.markStepDone` / `.skipStep`), so
    the barrier is answerable without a mouse; the answer is written to `handoff/done/<id>.json`.
  - `reviewer-workstation/request-step.sh` writes the request beacon into the VM (via the same
    pure builder) and runs the guest poll ONCE, blocking until the op-done answer resolves
    (`done|skipped`) or a bounded timeout -- the one sanctioned poll in the flow.
- Change Guidance: The `experiments/handoff-beacon/handoffRequest.mjs` builder + self-test are
  gated by `handoff-request` in `verify-local-gates` and mapped in the RTM; the builder is staged
  into `media/` and loaded by `src/extension.ts`. This is the agent->human tier of the Handoff
  Beacon Protocol (ADR-0035); the keyless-signed reviewer verdict beacon + the bus post ship as
  their own governed slices. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-057: Handoff Beacon -- reviewer visual verdict (signed human PASS/FAIL)

- Status: Proven
- Area: Deployment / agentic (ADR-0037 -- reviewer visual verdict beacon, under the Handoff Beacon Protocol ADR-0035)
- Statement: The system shall emit a signed reviewer visual verdict (`reviewer-verdict@1` mapping to
  `acg-human-signoff-v1`) for an extension release candidate, so a fail-closed gate proves the human's
  PASS/FAIL of the built candidate is Ed25519-signed by an enrolled reviewer and gates the release
  alongside the plane agreement.
- Rationale: The reviewer VM exists for the human's VISUAL PASS/FAIL of a candidate -- the thing the
  whole reviewer gate is for. That verdict was informal (a chat "looks good" or a hand-edited
  release-agreement signoff). Making it a signed, candidate-bound, verifiable artifact turns the human
  gate into a governed release input, and -- because enrolled Ed25519 needs no OIDC -- it is signed IN
  the VM where the human is (keyless cosign layers on in CI).
- Acceptance Criteria:
  - `buildReviewerVerdict` / `validateReviewerVerdict` derive the candidate-bound verdict (target
    component/version/commit/vsixSha256 + evidence), fail-closed; `reviewerVerdict.mjs` is
    dependency-free so it stages into the extension's `media/` and signs headless.
  - `signReviewerVerdict` maps the verdict to an `acg-human-signoff-v1` bound to its canonical digest
    (a `pass` is an `approve`); `verifyReviewerVerdict` fails closed on a wrong schema, a tampered
    verdict, an unknown station, an un-enrolled reviewer, a mismatched key, or a bad signature.
    `WINDOWS_VM`, `UBUNTU_VM`, and `LINUX_CODESPACE` are distinct signed station values.
  - Ubuntu review staging verifies the VSIX SHA-256 and manifest against the full candidate target,
    installs it with the VS Code CLI, requires the exact installed extension id/version, and writes a
    non-secret stage receipt before visual review begins.
  - `gateVisualReview` publishes only on a `pass` verdict with >= minReviewers verified enrolled
    approvals; `release-with-review.mjs`'s `gateReleaseWithReview` composes it with the ADR-0018
    `gateReleasePublish` so the machine corroboration and the human's PASS are independently required.
  - The extension's Render Reviewer Verdict command signs the verdict in the VM (enrolled reviewer
    key) into `handoff/verdicts/`; `reviewer-workstation/render-verdict.sh` sets the target + collects
    it; `tools/release-governance/verify-visual-review.mjs` gates a release's `visualReview` block against the
    committed `reviewer-allowlist.json`; CI keyless-cosign counter-signs the verdict bundle.
- Change Guidance: `experiments/handoff-beacon/reviewerVerdict.mjs` and
  `reviewer-workstation/stage-ubuntu-vsix.mjs` plus their self-tests are gated by
  `handoff-verdict` and `ubuntu-reviewer-candidate-staging` and mapped in the RTM; the verdict builder is staged into `media/` + loaded by
  `src/extension.ts`. Reviewer keys are enrolled via `reviewer-workstation/enroll-reviewer.mjs` (the
  private key stays local; the public key is committed to `reviewer-allowlist.json`). This is the
  verdict tier of the Handoff Beacon Protocol (ADR-0035); the `lbabus` post ships as its own governed
  slice. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-058: Handoff Beacon -- reviewer verdict bus announcement

- Status: Proven
- Area: Deployment / agentic (ADR-0038 -- reviewer verdict bus announcement, under the Handoff Beacon Protocol ADR-0035)
- Statement: The system shall announce a signed reviewer verdict on the `lbabus` coordination bus with
  a semantic message type (pass -> RESOLVED, changes -> REFINE, fail -> BLOCKED) carrying the full
  signed verdict, so a fail-closed gate proves the announcement is correctly derived and remote actors
  see the human's PASS/FAIL.
- Rationale: The reviewer's signed verdict (LBA-REQ-057) stayed local (a file + the release-agreement);
  the `lbabus` bus (a GitHub Discussion the WIN + LINUX planes read) is how the actors coordinate, so a
  remote actor had no way to see that a human reviewed + PASSED (or blocked) a candidate. Announcing the
  verdict makes it an actionable coordination event -- the final tier of the Handoff Beacon Protocol.
- Acceptance Criteria:
  - `buildVerdictBusPost` derives the `lbabus post` from a signed verdict record `{ verdict, signOff }`:
    a SEMANTIC `type` by verdict (RESOLVED/REFINE/BLOCKED), `task` = `<component>-release-<version>`,
    `ref` = the candidate commit, `priority`; an unknown/malformed record fails safe to BLOCKED.
  - The message BODY posted is the FULL signed verdict JSON (`--message-file`), so the bus carries the
    verifiable `acg-human-signoff-v1` + `reviewer-verdict@1`, not just a summary.
  - The extension posts the verdict from the reviewer VM immediately after signing, BEST-EFFORT (a
    missing `lbabus` / GH token is logged, never thrown into the signing flow); the release CI posts it
    automatically after `verify-visual-review` (`post-verdict.mjs`, `continue-on-error`). Both derive
    the post from the same `buildVerdictBusPost`.
- Change Guidance: `buildVerdictBusPost` lives in the staged, gated `reviewerVerdict.mjs` (gate
  `handoff-verdict`, self-test 7/7); `src/extension.ts` (`busPostArgs` + `postVerdictToBus`) +
  `reviewer-workstation/post-verdict.mjs` + the `extension-release.yml` bus step are mapped in the RTM.
  This is the FINAL tier of the Handoff Beacon Protocol (ADR-0035). Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-059: Host<->VM-agent closed loop over the lbabus net TCP bus

- Status: Proven
- Area: Deployment / agentic (ADR-0039 -- host<->VM-agent closed loop over TCP, off GitHub Discussions)
- Statement: The system shall close the host<->VM-agent coordination loop over the `lbabus net` TCP bus --
  after driving the reviewer VM's Copilot agent, the host awaits the agent's reply frame correlated by task
  id (fail-closed on mismatch/timeout), and the signed reviewer verdict announces with a semantic net type
  (RESOLVED/REFINE/BLOCKED) -- so a fail-closed gate proves the read-back + the semantic types are correctly
  derived and coordination rides TCP, not a GitHub Discussion.
- Rationale: `drive-agent-chat.sh` drove the VM's chat FIRE-AND-SCREENSHOT (a human read PNGs); there was no
  programmatic read-back, so the host agent could not close the loop. The verdict announcement (LBA-REQ-058)
  rode a GitHub Discussion; an operator directive ("TCP, deprecate the use of github discussions") moves
  coordination onto the private TCP bus that already exists (`lbabus net`, LBA-REQ-007, ADR-0003/0004).
- Acceptance Criteria:
  - `await-agent-reply.mjs` runs `lbabus net listen`, parses the rendered frame, and returns the VM agent's
    reply CORRELATED by `--task` + `--type`; it FAILS CLOSED on a task mismatch or a timeout (never accepts an
    uncorrelated frame as the answer).
  - `drive-agent-closed-loop.sh` composes the two halves: it starts the awaiter, then keyboard-injects the
    prompt PLUS a deterministic report-back line (single-line; a newline would submit early) so the VM agent
    replies over TCP.
  - The `net` envelope type set carries RESOLVED/REFINE/BLOCKED (option A), so a signed verdict announces over
    `net` as a first-class semantic event (pass->RESOLVED), preserving ADR-0038's semantics off the Discussion bus.
  - Comms-only holds (ADR-0003): the reply/announcement is a one-line status only, never run data.
- Change Guidance: `await-agent-reply.mjs` (+ `.selftest.mjs`), `drive-agent-closed-loop.sh`, and
  `closed-loop-readback-proof.sh` live under `reviewer-workstation/`; the net type set is `BusWire.Types` in
  `tools/collab-cli/Net.cs`. The FULL retirement of the GitHub-Discussion transport is deferred (ADR-0039
  Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-060: Live-only net coordination -- the receive-log + net poll read side

- Status: Proven
- Area: Deployment / agentic (ADR-0040 -- live-only net coordination, off GitHub Discussions)
- Statement: The system shall provide a live-only net coordination read side -- a per-actor local receive-log
  written by `lbabus net listen --log` and read by `lbabus net poll` (filtered by type/task; fail-closed
  without a log) -- so a fail-closed gate proves post->log->poll round-trips over TCP and coordination reads no
  longer depend on a GitHub Discussion.
- Rationale: ADR-0039 moved the host<->VM-agent loop + the reviewer-verdict announcement onto `net` TCP; an
  operator directive ("TCP, deprecate the use of github discussions") moves the rest of coordination off
  Discussions. A Discussion did two jobs -- live relay + async persistence; `net send`/`listen` already cover
  the live relay, but the READ side (poll) had no net equivalent. The operator chose a LIVE-ONLY model (no
  central/async store): each actor logs what it hears while online.
- Acceptance Criteria:
  - `net listen --log <file>` appends every received frame to a per-actor JSONL receive-log (BusWire.ToJson),
    best-effort (a log error never breaks the listener).
  - `net poll [--log <file>] [--tail N] [--type T] [--task T]` reads + filters the local receive-log
    (BusWire.FromJson), mirroring the Discussion `poll` UX; with no log it prints nothing + exits 0; with no
    `--log`/`COLLAB_NET_LOG` it FAILS CLOSED.
  - Comms-only holds (ADR-0003): the receive-log stores only small coordination frames, never run data.
  - Accepted tradeoff: a peer offline at post time misses the frame -- no async catch-up.
- Change Guidance: `CmdListen --log` + `CmdPoll` + `BusWire.ToJson`/`FromJson` live in
  `tools/collab-cli/Net.cs`; the loopback proof is `experiments/net-coordination/net-coordination-log-proof.sh`
  (committed receipt `net-coordination-log-receipt.json`). This is the FIRST increment of retiring the
  GitHub-Discussion transport (ADR-0040); the call-site migrations + removal are deferred. Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-061: Bus transport selection in the extension -- Discussion default, net opt-in

- Status: Proven
- Area: Deployment / agentic (ADR-0041 -- bus transport selection, off GitHub Discussions step 2)
- Statement: The system shall let the extension select the coordination-bus transport -- GitHub Discussion
  (default) or the live-only `lbabus net` TCP bus (opt-in via `busTransport`/`busNetHosts`/`busNetLog`) -- so
  `postNote`/`pollBus`/the reviewer-verdict announcement ride `net send`/`net poll` when configured, and a
  fail-closed gate proves the switch + the Discussion-safe default.
- Rationale: ADR-0040 gave `net` a live-only coordination model; the extension still shelled the
  GitHub-Discussion `post`/`poll` for `pollBus`/`postNote`/the verdict announcement. Step 2 of the
  off-Discussions migration lets the extension select the transport WITHOUT breaking existing users -- the
  Discussion stays the default; `net` is opt-in during the transition.
- Acceptance Criteria:
  - Config `labviewBenchmarkActor.busTransport` (`discussion` default | `net`) + `busNetHosts` (CSV peer
    host(s)) + `busNetLog` (local receive-log path).
  - Under `net`: `postNote` -> `net send --hosts <hosts> --type NOTE`; `pollBus` -> `net poll --log <log>`;
    the verdict announcement -> `busSendArgs` (`net send --type <RESOLVED/...> --task <release-task>
    --message-file <verdict>`), reusing the semantic net types (ADR-0039).
  - The Discussion default is unchanged (no user-facing change; the remediation-on-ENOENT + `busPostArgs`
    tests still hold); the verdict announcement stays best-effort.
- Change Guidance: `busConfig` + `busSendArgs` + the transport branches live in `src/extension.ts`; the config
  is in `package.json`; `busSendArgs` + the branches are unit-covered in `test/extension-activation.mjs`; gate
  `bus-transport-select`. The MCP tools + `post-verdict.mjs` + the release CI are the NEXT increments (ADR-0041
  Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-062: MCP coordination tools transport selection -- Discussion default, net opt-in

- Status: Proven
- Area: Deployment / agentic (ADR-0042 -- MCP transport selection, off GitHub Discussions step 3)
- Statement: The system shall let the extension's MCP coordination tools select the transport -- the provider
  passes the bus-transport config as env (`COLLAB_TRANSPORT`/`COLLAB_NET_HOSTS`/`COLLAB_NET_LOG`)
  and the stdio server routes `poll_coordination_bus`/`post_coordination_note` to `net poll`/`net send` under
  `net` (Discussion default) -- so the agent tool surface coordinates over TCP when configured, proven by a
  fail-closed gate.
- Rationale: ADR-0041 migrated the extension's own commands to a selectable transport; the extension's MCP
  server -- a separate stdio process that cannot read vscode config directly -- still shelled the
  GitHub-Discussion `poll`/`post`. Step 3 migrates the agent tool surface too, via env passed at launch.
- Acceptance Criteria:
  - `busEnvFromConfig` (provider) maps `busTransport`/`busNetHosts`/`busNetLog` to `COLLAB_TRANSPORT`/
    `COLLAB_NET_HOSTS`/`COLLAB_NET_LOG`, set on the launched `McpStdioServerDefinition` env; empty
    values omitted (Discussion default).
  - `pollBusArgs`/`postNoteArgs` (server) route `poll_coordination_bus` -> `net poll --log` and
    `post_coordination_note` -> `net send --hosts` under `net`, else the Discussion `poll`/`post`.
  - The tool schemas + the MCP tool doc are unchanged; tools stay soft-`isError` on a missing CLI.
- Change Guidance: `busTransport`/`pollBusArgs`/`postNoteArgs` in `src/mcp/runBenchmarkActorMcpServer.ts`;
  `busEnvFromConfig` + the env-passing `provideMcpServerDefinitions` in
  `src/mcp/benchmarkActorMcpServerProvider.ts`; unit-covered in `test/mcp-server.mjs`; gate
  `mcp-net-transport`. `post-verdict.mjs` + the release CI + the Discussion-transport removal are the NEXT
  increments (ADR-0042 Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-063: post-verdict.mjs transport selection -- Discussion default, net opt-in

- Status: Proven
- Area: Deployment / agentic (ADR-0043 -- post-verdict transport selection, off GitHub Discussions step 4)
- Statement: The system shall let the reviewer-workstation verdict announcer (`post-verdict.mjs`) select the
  transport -- GitHub Discussion (default) or the live-only `lbabus net` TCP bus (opt-in via
  `COLLAB_TRANSPORT`/`COLLAB_NET_HOSTS`) -- so a signed verdict announces via `net send` with the same
  semantic type when configured, and a fail-closed gate proves the argv under both transports.
- Rationale: ADR-0041/0042 migrated the extension's own commands + its MCP tools; the reviewer verdict is also
  announced via `post-verdict.mjs` (the release CI calls it `--print-args`; a reviewer can run it by hand),
  which still built only the Discussion `post` argv. Step 4 makes it transport-selectable too.
- Acceptance Criteria:
  - Under `COLLAB_TRANSPORT=net`, `post-verdict.mjs` emits `net send [--hosts <peers>] --type <RESOLVED/...>
    --task <release-task> --message-file <verdict>` (the net envelope carries no priority/ref -- they live in
    the signed verdict JSON); else the Discussion `post` argv (with `--priority`/`--ref`).
  - `--print-args` / `--dry-run` / the default post all honor the transport.
  - The Discussion default is unchanged, so the release CI (which runs `--print-args`) is unchanged.
- Change Guidance: the transport branch is in `reviewer-workstation/post-verdict.mjs`; gate
  `post-verdict-net-transport`. The release-CI announce under live-only (no net peer in CI; the committed signed
  verdict is the durable record) + deprecating/removing the Discussion transport are the NEXT increments
  (ADR-0043 Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-064: Drop the release-CI GitHub-Discussion verdict announce

- Status: Proven
- Area: Deployment / agentic (ADR-0044 -- drop the release-CI Discussion announce, off GitHub Discussions step 5)
- Statement: The system shall NOT announce the reviewer verdict to a GitHub Discussion from the release publish
  workflow -- the durable record of the human PASS is the committed signed verdict (release-agreement
  `visualReview`, keyless counter-signed); under the live-only net model CI has no bus peer -- so a fail-closed
  gate proves the publish workflow carries no GitHub-Discussion announce.
- Rationale: ADR-0038 had the release CI announce the signed verdict to the `lbabus` GitHub-Discussion bus. The
  off-Discussions migration (ADR-0040..0043) moved coordination onto the live-only `net` bus, but CI runs in
  ephemeral Actions with no persistent `net` peer -- a net announce there has no listener. The human PASS is
  already durably recorded as the committed signed verdict (gated by verify-visual-review + keyless
  counter-signed), so the CI announce is redundant + is dropped.
- Acceptance Criteria:
  - The `Set up .NET` + `Announce the reviewer verdict on the coordination bus` steps are removed from
    `.github/workflows/extension-release.yml`; the publish pipeline touches no GitHub Discussion.
  - The committed signed verdict (staged for keyless counter-sign + committed in the release-agreement) remains
    the durable record; `verify-visual-review` still gates the release.
  - Off-CI, the live announce stays available via `post-verdict.mjs`/the extension over `net` (ADR-0041/0043).
- Change Guidance: the removal is in `.github/workflows/extension-release.yml`; gate
  `release-no-discussion-announce`. Supersedes the CI-announce portion of ADR-0038/LBA-REQ-058. The FINAL step
  -- deprecating + removing the Discussion transport (Program.cs + GraphQL) + the CI mock GraphQL harness -- is
  deferred (ADR-0044 Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-065: Flip the coordination default to net + graceful no-op when unconfigured

- Status: Proven
- Area: Deployment / agentic (ADR-0045 -- flip the coordination default to net, off GitHub Discussions step 6)
- Statement: The system shall default the coordination-bus transport to the live-only `lbabus net` TCP bus
  (GitHub Discussion becomes a legacy opt-out) AND degrade gracefully when net is unconfigured -- `net poll`
  with no receive-log and `net send --skip-if-no-peer` with no peer both exit 0 with a hint (no error, no dead
  loopback) -- so a fresh install coordinates over TCP once a peer/log is set and does nothing quietly until then.
- Rationale: off-Discussions steps 1-5 (ADR-0040..0044) made `net` available in the extension, the MCP surface,
  and post-verdict.mjs, and dropped the release-CI Discussion announce -- but each kept Discussion the DEFAULT
  (opt-in net) during the transition. With the net loop proven live (ADR-0039) + no CI Discussion use, the only
  thing pinning Discussion as the default is inertia. Flipping naively would error/hang an unconfigured install
  (net poll no-log was fail-closed; net send no-peer sat in a dead loopback), so the flip is paired with a
  graceful no-op.
- Acceptance Criteria:
  - `labviewBenchmarkActor.busTransport` defaults to `net`; the extension, the MCP provider + stdio server, and
    post-verdict.mjs all default to `net`; Discussion is the legacy opt-out (`busTransport: "discussion"` /
    `COLLAB_TRANSPORT=discussion`).
  - `net poll` with no receive-log exits 0 with a hint (softened from fail-closed); `net send --skip-if-no-peer`
    with no peer exits 0 with a hint; the extension/MCP/post-verdict callers pass `--skip-if-no-peer` when no
    host is configured -- an unconfigured net-default install is a silent no-op.
  - `npm test` proves the extension + MCP default flip; the net-coordination-log receipt proves the graceful
    poll (`pollWithoutLogGraceful`).
- Change Guidance: the flip is in package.json + src/extension.ts + src/mcp/* + reviewer-workstation/post-verdict.mjs;
  the graceful branches are in tools/collab-cli/Net.cs. Gates `net-default-graceful` + `bus-transport-select`
  (default === 'net'). Updates the ADR-0041/0042/0043 defaults + softens the ADR-0040 poll fail-closed. The FINAL
  step -- deprecating + removing the Discussion transport (Program.cs + GraphQL) + the CI mock GraphQL harness --
  is deferred (ADR-0045 Consequences). Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-066: Collapse the coordination product surface to net-only

- Status: Proven
- Area: Deployment / agentic (ADR-0046 -- collapse the product surface to net-only, off GitHub Discussions step 7)
- Statement: The system shall coordinate over the live-only `lbabus net` TCP bus ONLY across its product surface
  (the extension commands + the MCP coordination tools + the reviewer verdict announcer) -- the GitHub-Discussion
  transport opt-out is removed (no `busTransport` selection, no consumer builds a Discussion `post`/`poll` argv)
  -- so a fail-closed gate proves the product surface is net-only.
- Rationale: off-Discussions steps 1-6 (ADR-0040..0045) made `net` the default with Discussion a legacy opt-out,
  but the product surface still carried the Discussion arms (the extension's busPostArgs + busTransport
  selection, the MCP tools' COLLAB_TRANSPORT selection, post-verdict.mjs's post --priority/--ref branch).
  With net proven live (ADR-0039) + the default (ADR-0045), the opt-out is dead weight on the surface users +
  agents actually touch. Removing it is the first half of the final teardown, split from the CLI transport
  removal (step 8) because the CLI's Discussion commands share GitHubGraphQL.cs with selfcheck/defect + the ci
  mock harness.
- Acceptance Criteria:
  - The `labviewBenchmarkActor.busTransport` setting is removed; `busNetHosts`/`busNetLog` remain.
  - The extension (`busConfig` -> {netHosts, netLog}; pollBus -> `net poll`, postNote + verdict -> `net send`;
    no `busPostArgs`), the MCP provider + stdio server (`busEnvFromConfig` maps only NET_HOSTS/NET_LOG;
    `pollBusArgs`/`postNoteArgs` net-only; no `COLLAB_TRANSPORT`), and `post-verdict.mjs` (`net send` only,
    no `--priority`/`--ref`) build only the net argv.
  - The graceful no-op (ADR-0045) is preserved (`--skip-if-no-peer`; `net poll` no-log exits 0).
- Change Guidance: the collapse is in package.json + src/extension.ts + src/mcp/* + reviewer-workstation/post-verdict.mjs;
  gates `bus-transport-select` + `mcp-net-transport` + `post-verdict-net-transport` (now net-only) +
  `net-default-graceful`, unit-covered by test/extension-activation.mjs + test/mcp-server.mjs. Supersedes the
  transport-selection portion of ADR-0041/0042/0043. The FINAL step -- removing the Discussion transport from
  the CLI (Program.cs post/poll/wait/init/delta + GitHubGraphQL Discussion methods) + the ci mock GraphQL
  harness + collab-cli docs -- is deferred (ADR-0046 Consequences, step 8). Authored under the
  singular-requirement directive (one `shall`).

---

### LBA-REQ-067: Remove the GitHub-Discussion transport from the lbabus CLI

- Status: Proven
- Area: Deployment / agentic (ADR-0047 -- remove the CLI Discussion transport, off GitHub Discussions step 8 / final)
- Statement: The system shall NOT expose a GitHub-Discussion coordination transport from the `lbabus` CLI -- the
  `init`/`post`/`poll`/`wait`/`delta` subcommands and the GraphQL Discussion client are removed (GitHubGraphQL
  keeps only the REST release-tag + issue-comment calls for `selfcheck`/`defect`), leaving the live-only
  `lbabus net` TCP bus as the sole coordination transport -- so a fail-closed gate proves the CLI carries no
  Discussion transport.
- Rationale: step 7 (ADR-0046) made the coordination product surface net-only, leaving the CLI's own Discussion
  commands (init/post/poll/wait/delta) reachable by nothing in the product. This final step removes them + the
  GraphQL Discussion client, completing the off-Discussions migration (steps 1-8). GitHubGraphQL.cs was shared:
  selfcheck reads release tags (REST) + defect appends an issue comment (REST) -- those keepers stay.
- Acceptance Criteria:
  - `Program.cs` no longer dispatches `init`/`post`/`poll`/`wait`/`delta` (the `Cmd*` methods + help entries +
    the `EnforceVersionOrNull` guard + the `ParseAll`/`SeedBody`/`Eq`/`Dur` helpers are gone); `version`/
    `capabilities`/`selfcheck`/`grep`/`defect`/`net`/`resource`/`agents`/`docs` remain.
  - `GitHubGraphQL.cs` is REST-only (drops the Discussion records + `Query`/`ResolveContext`/`FindDiscussion`/
    `CreateDiscussion`/`EnsureDiscussion`/`ListComments`/`AddComment`; keeps `ListReleaseTags` + `AddIssueComment`);
    `Config.cs` drops the discussion-only fields (`Category`/`Title`/`AgentId`/`Counterpart`/`AddressesMe`).
  - The 12 discussion / version-guard ci cases are retired (the grep + defect + runner-meta cases remain); the
    build + a CLI smoke test verify the removal.
- Change Guidance: the removal is in tools/collab-cli/{Program.cs, GitHubGraphQL.cs, Config.cs} + the ci cases;
  gate `cli-no-discussion-transport`. A doc/cleanup follow-up (step 8b) sweeps the stale docs (collab-cli
  README/AGENTS.md, ci/README.md, docs/mcp-tools.md, reviewer-manual-test-plan.md, root README.md) + trims the
  ci mock's vestigial GraphQL/release handlers + retires experiments/ollama-bus/bus-agent.mjs -- none block a
  gate. Completes the off-Discussions migration. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-068: Net-only live VM-agent drive (govern the released-CLI closed loop as a committed receipt)

- Status: Proven
- Area: Deployment / agentic (ADR-0049 -- net-only live VM-agent drive, off GitHub Discussions -- productized)
- Statement: The system shall record, as a committed fail-closed receipt, that the host drove the reviewer VM's
  Copilot agent to run the RELEASED net-only `lbabus` (collab-cli 0.15.0, pulled from the immutable
  `collab-cli-v0.15.0` GitHub Release) and the VM reported task-correlated results back over the `lbabus net`
  TCP bus -- the sole coordination path, since the released CLI rejects the retired
  `init`/`post`/`poll`/`wait`/`delta` Discussion commands -- so a fail-closed gate proves the end-to-end
  net-only drive loop is reproducible off any GitHub-Discussion dependency.
- Rationale: LBA-REQ-059 (ADR-0039) proved the host<->VM-agent read-back CORRELATION, but while the CLI still
  shipped a GitHub-Discussion transport (the VM ran lbabus 0.13.0). The off-Discussions migration then completed
  (LBA-REQ-060..067) and collab-cli 0.15.0 shipped net-only (`collab-cli-v0.15.0`); the host drove the reviewer
  VM to INSTALL + VALIDATE that released binary over `net` (install, benchmark re-drive 2604.2 ms/5 PASS, and
  the WIN 0.15.0 sign-off). That capability was proven live but ungoverned -- the receipts lived in `/tmp`.
- Acceptance Criteria:
  - A committed receipt (`reviewer-workstation/net-only-live-drive-receipt.json`, schema
    `net-only-live-drive-receipt@1`) seals >=1 drive from the reviewer VM (senderId `WIN`, matched) over `net`
    plus the released-CLI net-only proof (`releaseTag: collab-cli-v0.15.0`; `init`/`post`/`poll`/`wait`/`delta`
    recorded rejected; an observed `unknown command` on the VM).
  - The verifier (`net-only-live-drive.mjs`) re-derives the digest + verdict DETERMINISTICALLY (no VM / network)
    and FAILS CLOSED on a drive that did not close the loop (a non-`WIN` sender, a disallowed net type, an
    unmatched reply), an incomplete net-only proof, a forged verdict, or a tampered digest (selftest 7/7).
  - Comms-only holds (ADR-0003): each VM reply is a one-line status only, never run data.
- Change Guidance: the verifier + selftest + receipt live under `reviewer-workstation/`
  (`net-only-live-drive.mjs` / `.selftest.mjs` / `net-only-live-drive-receipt.json`); gate `net-only-live-drive`
  in `verify-local-gates`. Refreshing to a future release = re-run the drives (`drive-agent-closed-loop.sh` +
  `await-agent-reply.mjs`) against the new binary + rebuild the receipt with the new `releaseTag`. Authored
  under the singular-requirement directive (one `shall`).

### LBA-REQ-069: Release-with-review drive (bind the net-staged candidate to the signed + announced verdict)

- Status: Proven
- Area: Deployment / agentic (ADR-0050 -- release-with-review drive, off GitHub Discussions -- productized)
- Statement: The system shall record, as a committed fail-closed receipt, that ONE release-with-review loop is
  bound to a single candidate over the net-only bus -- the reviewer VM staged the candidate over `lbabus net`, a
  human Ed25519-signed a visual PASS/FAIL of THAT candidate (component/version/commit/vsixSha256), and the signed
  verdict announced over `net` with its semantic type -- so a fail-closed gate proves the staged, signed, and
  announced candidate are the SAME (no stage-one / sign-another / announce-a-third).
- Rationale: LBA-REQ-068 (stage over net), LBA-REQ-057 (signed visual verdict), and LBA-REQ-058 (bus announce)
  were each proven in ISOLATION; nothing bound them to one candidate in one loop, so -- in principle -- the VM
  could stage candidate A, the human sign B, and the bus announce C. `release-with-review.mjs`
  (`gateReleaseWithReview`) composes the visual verdict with the MACHINE gate (`gateReleasePublish`, ADR-0018),
  not with a net-staged candidate.
- Acceptance Criteria:
  - A committed receipt (`reviewer-workstation/release-with-review-drive-receipt.json`, schema
    `release-with-review-drive-receipt@1`) binds a matched `WIN` staging drive over `net` (LBA-REQ-068) to a
    signed reviewer verdict (LBA-REQ-057) whose `target` is the SAME candidate, and to a `net` announce
    (LBA-REQ-058) correctly derived from the signed verdict (type/task/ref).
  - The verifier (`release-with-review-drive.mjs`) REUSES `verifyReviewerVerdict` / `gateVisualReview` /
    `buildVerdictBusPost` and FAILS CLOSED on a candidate the verdict did not cover, a sign-off that does not
    verify against the enrolled key, a gate that would not publish, a mis-derived announce, or a tampered digest;
    it re-derives the binding + verdict + digest DETERMINISTICALLY (no VM / network / live human). Selftest 7/7.
  - Comms-only holds (ADR-0003): the staged + announced frames are one-line status frames, never run data.
- Change Guidance: the verifier + selftest + receipt live under `reviewer-workstation/`
  (`release-with-review-drive.mjs` / `.selftest.mjs` / `release-with-review-drive-receipt.json`); gate
  `release-with-review-drive` in `verify-local-gates`. The verdict signing scheme is REUSED unchanged from
  `experiments/handoff-beacon/reviewerVerdict.mjs` (LBA-REQ-057/058). Refreshing to a future release = a new
  candidate identity + a fresh signed verdict + a fresh staging drive. Authored under the singular-requirement
  directive (one `shall`).

### LBA-REQ-070: Composite release decision (bind the machine corroboration gate to the human visual gate over one net-staged candidate)

- Status: Proven
- Area: Deployment / agentic (ADR-0051 -- composite release decision, off GitHub Discussions -- productized)
- Statement: The system shall record, as a committed fail-closed receipt, that a release candidate publishes
  ONLY when BOTH the machine corroboration gate (a quorum verdict + an enrolled sign-off over it, ADR-0018) AND
  the human visual gate (an enrolled signed PASS of the built candidate, LBA-REQ-057) pass, AND both name the
  SAME net-staged candidate (LBA-REQ-068/069) -- so a fail-closed gate proves the machine quorum, the human
  visual verdict, and the net stage all name one candidate (no machine-PASS-A + human-PASS-B).
- Rationale: `gateReleaseWithReview` already ANDs the machine gate (`gateReleasePublish`, ADR-0018) + the visual
  gate (`gateVisualReview`, ADR-0037), but ANDs two INDEPENDENT decisions -- nothing checks that the machine
  quorum consensus (version + sourceCommit), the visual verdict target (component/version/commit/vsixSha256), and
  the net-staged candidate are the SAME candidate, so -- in principle -- a machine PASS of candidate A could be
  published with a human PASS of candidate B.
- Acceptance Criteria:
  - A committed receipt (`reviewer-workstation/composite-release-decision-receipt.json`, schema
    `composite-release-decision-receipt@1`) records a passing machine gate (`gateReleasePublish`: quorum PASS +
    an enrolled sign-off over the quorum digest) AND a passing visual gate (`gateVisualReview`: an enrolled signed
    PASS), for ONE candidate.
  - The verifier (`composite-release-decision.mjs`) REUSES `gateReleaseWithReview` and FAILS CLOSED unless BOTH
    gates publish AND the machine quorum consensus (version + sourceCommit), the visual verdict target, and a
    matched `WIN` net staging drive all name the SAME candidate; it re-derives the decision + binding + digest
    DETERMINISTICALLY (no VM / network / live human). Selftest 7/7.
  - Comms-only holds (ADR-0003): the staging frame is a one-line status frame, never run data.
- Change Guidance: the verifier + selftest + receipt live under `reviewer-workstation/`
  (`composite-release-decision.mjs` / `.selftest.mjs` / `composite-release-decision-receipt.json`); gate
  `composite-release-decision` in `verify-local-gates`. The machine gate (`experiments/acg-reviewer/sign-off.mjs`),
  the visual gate + composer (`experiments/handoff-beacon/reviewerVerdict.mjs` + `release-with-review.mjs`), and
  the candidate-binding helpers (`reviewer-workstation/release-with-review-drive.mjs`) are all REUSED unchanged.
  Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-071: Enforce the composite release decision in the extension release workflow

- Status: Proven
- Area: Deployment / agentic (ADR-0052 -- enforce the composite release decision, off GitHub Discussions -- productized)
- Statement: The extension release workflow shall block publishing a `.vsix` unless a committed composite
  release-decision proves BOTH gates pass for the tagged candidate version -- the `agreement` job runs
  `verify-composite-release.mjs` (fail-closed) and the publish `release` job depends on `agreement` -- so no
  extension release publishes without the bound composite decision (LBA-REQ-070).
- Rationale: LBA-REQ-070 (ADR-0051) GOVERNED the composite decision (machine + human gates, bound to one
  net-staged candidate) as a committed receipt + a CI gate, but that only proves the PATTERN in the local-gate
  suite; nothing BLOCKED a real publish. `extension-release.yml` already enforces the WIN<->LINUX plane agreement
  (`verify-release-agreement.mjs`) + the human visual verdict (`verify-visual-review.mjs`) in its `agreement`
  job, with `release` `needs: [build, agreement]`; the composite decision was not yet in that publish-gating chain.
- Acceptance Criteria:
  - `tools/release-governance/verify-composite-release.mjs --component <name> <version>` REUSES the gated composite
    `validateReceipt` and requires the committed composite receipt to NAME the tagged candidate AND be a proven
    composite decision; it exits 0 (cleared to publish) or 1 (fail-closed) -- e.g. a version with no matching
    proven decision is blocked.
  - `extension-release.yml`'s `agreement` job runs `verify-composite-release.mjs --component extension <version>`
    (after `verify-visual-review`), and the `release` (publish) job `needs: [build, agreement]`, so the composite
    decision gates the publish.
  - The gate `composite-release-enforced` proves both DETERMINISTICALLY (no network): the CLI clears the
    committed ext 0.5.0 candidate + fails closed for a version with no decision, and the workflow wires the CLI in
    the publish-gating agreement job.
- Change Guidance: the enforcement CLI is `tools/release-governance/verify-composite-release.mjs` (REUSES
  `reviewer-workstation/composite-release-decision.mjs`); the workflow step is in
  `.github/workflows/extension-release.yml`; gate `composite-release-enforced` in `verify-local-gates`. A future
  release adds its own committed composite receipt before it can publish. Authored under the singular-requirement
  directive (one `shall`).

### LBA-REQ-072: Cross-plane launch-benchmark parity (identity is the spec, not the series)

- Status: Proven
- Area: Deployment / benchmark (ADR-0053 -- cross-plane launch-benchmark parity, roadmap Phase 2/4)
- Statement: The system shall prove that a Linux and a Windows launch-to-ready benchmark receipt measure the SAME
  benchmark via a machine-independent launch identity (metric + workload + sample count) -- so their
  plane-specific timings are legitimately comparable -- and a fail-closed gate rejects an identity mismatch, a
  non-cross-plane pair, or a tampered receipt.
- Rationale: cross-plane PARITY is governed for benchmarks whose measured value is deterministic + plane-INDEPENDENT
  (the mprr ring-buffer `seriesHash`, LBA-REQ-014; the VI Analyzer `resultHash`, LBA-REQ-015/043). The flagship
  exact-12-FPS launch-to-ready benchmark (`workload-trend@1`, metric `launchMs`) measures a plane-DEPENDENT quantity
  (~2604 ms Linux vs ~2410 ms Windows), so there is no identical series/result to anchor -- and the existing launch
  cross-plane receipts compare timing/resource deltas as WITNESSES, proving nothing about whether the two planes ran
  the SAME benchmark (the precondition that makes their timings comparable).
- Acceptance Criteria:
  - `launchParity.mjs`'s `launchIdentity` = sha256 over `{ metric, workload, n }` (the benchmark spec),
    deliberately EXCLUDING the plane-dependent timing, the plane, and the hypervisor; two planes running the same
    launch benchmark share it.
  - A committed receipt (`experiments/launch-parity/cross-plane-launch-parity-receipt.json`, schema
    `cross-plane-launch-parity-receipt@1`) proves parity iff both receipts are valid `workload-trend@1`, they are
    cross-plane (one LINUX + one WIN), and their launch identities match; it records the plane means + the signed
    delta + the faster plane as performance WITNESSES. It fails closed on an identity mismatch, a non-cross-plane
    pair, an invalid trend, or a tampered digest (selftest 7/7).
  - The committed receipt is DERIVED FROM the committed launch-trend fixtures (`experiments/launch-parity/fixtures/{linux,win}-launch-trend.json`);
    the gate re-derives it and asserts the plane means equal the real trend means (non-fabricable).
- Change Guidance: the verifier + selftest + receipt live under `experiments/launch-parity/`
  (`launchParity.mjs` / `.selftest.mjs` / `cross-plane-launch-parity-receipt.json`); gate
  `cross-plane-launch-parity` in `verify-local-gates`. A new plane joins by emitting a `workload-trend@1` with the
  same `{ metric, workload, n }`. Complements (does not duplicate) the deterministic-series parity of
  LBA-REQ-014/015/043. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-073: Mesh-run cross-plane fulfillment (the North Star loop)

- Status: Proven
- Area: Deployment / mesh (ADR-0054 -- mesh-run cross-plane fulfillment, roadmap Phase 3)
- Statement: The system shall prove fulfillment of a DISPATCHED cross-plane benchmark run by validating that
  >= N distinct enrolled mesh actors from the requested planes each returned a valid plane-tagged receipt for the
  SAME benchmark identity -- so a fail-closed gate proves the mesh run was fulfilled by enough independent
  cross-plane actors, with no central results database (the returned receipts ARE the result).
- Rationale: the North Star is a horizontally-scaled, sandbox-isolated actor mesh -- a requester dispatches a
  cross-plane benchmark run and independent volunteer golden-VM actors return plane-tagged receipts (roadmap
  Phase 3, the section-8 metric "a requester dispatches a run and receives >= 2 independent, plane-tagged receipts
  from volunteer actors"). The pieces existed but were uncomposed: LBA-REQ-039 enrolls an actor (not fulfillment);
  LBA-REQ-040/041 prove distributed shards + routing among ripgrep-only instances (not benchmark receipts);
  LBA-REQ-018 proves CLAIM/ACK/DONE dispatch for uplift/doc/test domains (not benchmark-mesh fulfillment).
- Acceptance Criteria:
  - A committed receipt (`experiments/mesh-fulfillment/mesh-run-fulfillment-receipt.json`, schema
    `mesh-run-fulfillment-receipt@1`) records a dispatch (`benchmarkId` + benchmark spec + `minActors` +
    `requestedPlanes`) and the actors' returned runs; it is FULFILLED iff >= `minActors` DISTINCT enrolled actors
    responded, the requested planes are covered, each returned a valid plane-tagged `workload-trend@1` (plane
    matching the actor), and all actors share the dispatched benchmark identity.
  - `meshFulfillment.mjs` REUSES the LBA-REQ-072 `launchIdentity` (`sha256` over metric + workload + n) as the
    cross-actor agreement invariant, and FAILS CLOSED on too few actors, a duplicate actor, an uncovered plane, an
    invalid receipt, an identity disagreement, or a tampered digest (selftest 7/7); the verdict + digest re-derive
    DETERMINISTICALLY (no VM / network / central DB at gate time).
  - The committed receipt seals a REAL run: `labview-ide-launch` fulfilled by `golden-linux` (LINUX) + `golden-win`
    (WIN), each embedding its real plane-tagged launch-trend receipt.
- Change Guidance: the verifier + selftest + receipt live under `experiments/mesh-fulfillment/`
  (`meshFulfillment.mjs` / `.selftest.mjs` / `mesh-run-fulfillment-receipt.json`); gate
  `mesh-run-cross-plane-fulfillment` in `verify-local-gates`. Composes LBA-REQ-039 (actor identity) + LBA-REQ-018
  (dispatch primitives) + LBA-REQ-072 (benchmark identity). The GitHub-native `repository_dispatch` transport is
  the next Phase-3 increment. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-074: GitHub-native mesh-run dispatch transport (repository_dispatch)

- Status: Proven
- Area: Deployment / mesh (ADR-0055 -- GitHub-native mesh-run dispatch transport, roadmap Phase 3)
- Statement: The system shall dispatch a cross-plane benchmark run GitHub-natively via a `repository_dispatch`
  event carrying a validated `mesh-run-dispatch@1` request bound to its fulfillment, and gate the returned
  receipts on cross-plane fulfillment -- so a fail-closed gate proves the dispatch->fulfill loop is wired with no
  central server (the repo IS the queue).
- Rationale: LBA-REQ-073 governs the FULFILLMENT half of the North Star loop, but the GitHub-native DISPATCH
  transport did not exist -- no `.github/workflows/` used `repository_dispatch`, and there was no committed
  dispatch-request contract binding a dispatch to its fulfillment. The roadmap dispatches on-demand runs through
  the repo (`repository_dispatch` / Actions as the queue) -- no server, fully auditable, "coordinate runs, don't
  hoard data".
- Acceptance Criteria:
  - `meshDispatch.mjs` validates a `mesh-run-dispatch@1` request (`benchmarkId` + `{ metric, workload, n }` spec +
    `minActors` >= 1 + a non-empty valid `requestedPlanes` set + a `dispatchId`) fail-closed, and carries the same
    `launchIdentity` (LBA-REQ-072) as the fulfillment so a dispatch + its fulfillment are provably the SAME run.
  - `.github/workflows/mesh-run.yml` triggers on `repository_dispatch` (event type `mesh-run`; the client_payload
    IS the request), validates the dispatch (`meshDispatch.mjs`), then gates the returned receipts on cross-plane
    fulfillment (`meshFulfillment.mjs`, LBA-REQ-073).
  - The gate `mesh-run-dispatch-wired` proves offline: the request validates + fails closed on a malformed request;
    the committed request BINDS to the LBA-REQ-073 fulfillment (same `benchmarkId` + identity + `minActors` +
    planes); and `mesh-run.yml` is wired (triggers on `repository_dispatch[mesh-run]` + runs both verifiers).
- Change Guidance: the verifier + selftest + committed request live under `experiments/mesh-fulfillment/`
  (`meshDispatch.mjs` / `.selftest.mjs` / `mesh-run-dispatch-request.json`); the workflow is
  `.github/workflows/mesh-run.yml`; gate `mesh-run-dispatch-wired` in `verify-local-gates`. The live fan-out
  (actor tasking + receipt collection as Actions artifacts) is the next Phase-3 increment. Authored under the
  singular-requirement directive (one `shall`).

### LBA-REQ-075: The mesh coverage observatory (fold the mesh-run receipts into a coverage matrix)

- Status: Proven
- Area: Deployment / mesh (ADR-0056 -- the mesh coverage observatory, roadmap Phase 3->4)
- Statement: The system shall fold the governed mesh-run receipts (dispatch, fulfillment, cross-plane parity)
  into a coverage matrix + a consistency ledger -- which benchmarks x which planes x how many actors fulfilled,
  and whether each run's dispatch/fulfillment/parity name the SAME identity -- so a fail-closed gate proves the
  operator-facing mesh dashboard reflects the receipts it summarizes.
- Rationale: the mesh dispatch->fulfill loop is closed (LBA-REQ-072/073/074) but those receipts live as three
  separate artifacts; there is no single governed view answering the operator's question -- which benchmarks have
  been fulfilled, across which planes, by how many actors, and does each run cohere. The benchmark observatory
  (LBA-REQ-054) established the single-plane pattern; the mesh needs its counterpart (roadmap Phase 3->4:
  cross-plane comparison AT SCALE).
- Acceptance Criteria:
  - `meshObservatory.mjs` folds each mesh run -- its dispatch (`mesh-run-dispatch@1`), fulfillment
    (`mesh-run-fulfillment-receipt@1`), and parity (`cross-plane-launch-parity-receipt@1`) -- into a coverage row
    (benchmark id + identity, dispatched, fulfilled, distinct actors, covered planes, parity proven, and a
    `consistent` flag true iff a dispatch + a fulfilled fulfillment are present and every artifact names the SAME
    identity), and derives a coverage matrix + a consistency ledger.
  - The verifier FAILS CLOSED on a run whose dispatch/fulfillment/parity disagree on identity, an un-fulfilled run
    counted coherent, a miscounted coverage statistic, a stale re-fold (the committed observatory must reproduce
    byte-for-byte from the committed source receipts), or a tampered digest.
  - The gate `mesh-coverage-observatory` proves offline: the selftest (7/7); the committed observatory validates +
    is coherent; coverage spans the fulfilled benchmarks across the LINUX + WIN planes; and the folded row is
    grounded in the real LBA-REQ-073 fulfillment (same identity + actor count + covered planes).
- Change Guidance: the verifier + selftest + committed observatory live under `experiments/mesh-fulfillment/`
  (`meshObservatory.mjs` / `.selftest.mjs` / `mesh-coverage-observatory-receipt.json`); gate
  `mesh-coverage-observatory` in `verify-local-gates`. Folding additional fulfilled runs extends the matrix with
  no new machinery. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-076: The live fan-out contract (actor-tasking + receipt-collection)

- Status: Proven
- Area: Deployment / mesh (ADR-0057 -- the live fan-out contract, roadmap Phase 3)
- Statement: The system shall expand a validated mesh-run dispatch into per-plane actor tasking and validate the
  returned-receipt collection that feeds fulfillment, both identity-bound to the dispatch -- so a fail-closed gate
  proves every collected receipt provably descends from the dispatched tasks and ran the SAME benchmark.
- Rationale: the mesh dispatch->fulfill loop is governed at its two ends (dispatch LBA-REQ-074 + fulfillment
  LBA-REQ-073) but the MIDDLE was not -- nothing governed how a validated dispatch is expanded into per-actor
  tasking, nor how the actors' returned plane-tagged receipts are collected back into the fulfillment input. The
  roadmap live fan-out (task volunteer actors through the repo, collect their receipts as run artifacts) needs an
  identity-bound, fail-closed contract for the tasking + the collection.
- Acceptance Criteria:
  - `meshFanout.mjs` DERIVES an `actor-tasking@1` set from a validated dispatch: one task per requested plane,
    each carrying the `dispatchId`, the `benchmarkId` + `{ metric, workload, n }` spec, the plane, and the
    dispatched `launchIdentity` (LBA-REQ-072). `validateTasking` fails closed on an unbound task, an invalid or
    duplicate plane, a non-canonical `taskId`, a spec that does not hash to the identity, uncovered planes, or a
    tampered digest.
  - `meshFanout.mjs` maps a `receipt-collection@1` -- each returned plane-tagged receipt back to its task,
    producing the `{ actorId, plane, receipt }` set `meshFulfillment` consumes. `validateCollection` fails closed
    on a collected receipt with no matching task, a plane mismatch, an invalid trend, an identity mismatch, a
    duplicate actor, an uncovered tasked plane, or a tampered digest.
  - The gate `mesh-live-fanout-wired` proves offline: the selftest (7/7); the committed tasking + collection
    validate; the tasking re-derives from the committed dispatch (currency); the fan-out is identity-bound
    end-to-end; the collection RECONSTRUCTS the committed LBA-REQ-073 fulfillment (grounding); and `mesh-run.yml`
    runs the fan-out step.
- Change Guidance: the verifier + selftest + committed tasking/collection live under
  `experiments/mesh-fulfillment/` (`meshFanout.mjs` / `.selftest.mjs` / `mesh-run-tasking.json` /
  `mesh-run-collection.json`); the workflow step is in `.github/workflows/mesh-run.yml`; gate
  `mesh-live-fanout-wired` in `verify-local-gates`. Wiring the actors to actually run their task + upload their
  receipt slots into the collection contract with no new governance. Authored under the singular-requirement
  directive (one `shall`).

### LBA-REQ-077: The opt-in verified tier (enrolled-actor receipt attestations)

- Status: Proven
- Area: Deployment / mesh (ADR-0058 -- the opt-in verified tier, roadmap Phase 3)
- Statement: The system shall admit a returned mesh-actor receipt into a verified collection only when it carries a
  valid attestation from its declared, enrolled actor -- so a fail-closed gate proves each collected receipt
  provably came from a REAL enrolled actor (not a fabricated trend).
- Rationale: the fan-out collection (LBA-REQ-076) proves a returned receipt is identity-bound + structurally valid,
  and fulfillment (LBA-REQ-073) proves enough distinct actors responded, but nothing proves a receipt actually came
  from a REAL enrolled actor -- a rogue or buggy participant could fabricate a plausible plane-tagged trend. A
  public volunteer mesh with no central server needs each receipt cryptographically bound to the enrolled actor
  that produced it. The ADR-0016 acg-provenance enrolled-key attestation engine already provides this and is reused.
- Acceptance Criteria:
  - `meshVerifiedTier.mjs` attests each returned receipt with the actor's ENROLLED Ed25519 key by REUSING the
    ADR-0016 `signBundle` (an `acg-witness-attestation-v1` whose subject digest is the canonical digest of the
    exact receipt, whose `witnessIdentity` is the actor id).
  - A `verified-receipt-collection@1` binds a validated LBA-REQ-076 collection (by digest) to one attestation per
    collected receipt; `validateVerifiedCollection` requires the collection to validate, the wrapper to bind to it,
    and -- for every collected receipt -- a valid attestation from its declared, enrolled actor (via
    `verifyWitnessAttestation` against `mesh-actor-keys.json`). It fails closed on an unsigned/forged receipt, an
    un-enrolled actor, a key that does not match the enrolled one, an attestation not by the declared actor, an
    orphan attestation, or a tampered digest.
  - The gate `mesh-verified-tier-attested` proves offline: the selftest (7/7); the committed verified collection
    re-verifies against the committed collection + enrolled keys; every collected receipt is attested by its
    declared enrolled actor; and `mesh-run.yml` runs the verified-tier step. The enrolled PUBLIC keys are committed;
    the private keys are not.
- Change Guidance: the verifier + selftest + committed verified collection + enrolled keys live under
  `experiments/mesh-fulfillment/` (`meshVerifiedTier.mjs` / `.selftest.mjs` / `mesh-run-verified-collection.json` /
  `mesh-actor-keys.json`); the workflow step is in `.github/workflows/mesh-run.yml`; gate
  `mesh-verified-tier-attested` in `verify-local-gates`. Enrolling an actor is publishing its public key to
  `mesh-actor-keys.json`. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-078: Transparency-log the mesh-actor attestations (public auditability)

- Status: Proven
- Area: Deployment / mesh (ADR-0059 -- transparency-log the mesh-actor attestations, roadmap Phase 3)
- Statement: The system shall admit a verified mesh-actor attestation only when it carries an inclusion proof
  against a transparency-log tree head signed by the enrolled log key -- so a fail-closed gate proves the mesh
  receipts are enrolled-signed AND publicly auditable (append-only, tamper-evident).
- Rationale: the verified tier (LBA-REQ-077) binds each returned receipt to its enrolled actor, but the SET of
  attestations is not publicly auditable -- a compromised actor key could sign a receipt, and nothing records the
  attestations in an append-only, tamper-evident log a third party can audit. Release provenance already solved
  this with the ADR-0022 acg-transparency signed Merkle log (record attestations + admit only with an inclusion
  proof against the signed tree head); the mesh reuses it.
- Acceptance Criteria:
  - `meshTransparency.mjs` records each verified-tier attestation into an RFC-6962 signed Merkle transparency log
    by REUSING the ADR-0022 `recordRelease` (the Merkle tree over the attestation entry leaves + a tree head signed
    by the enrolled log key + a per-attestation inclusion proof).
  - A `logged-verified-collection@1` binds a validated LBA-REQ-077 verified collection (by digest) to the signed
    tree head + one inclusion proof per attestation; `validateLoggedCollection` requires the verified tier to hold,
    the wrapper to bind to it, the signed tree head to verify against the enrolled log key, and -- for every
    attestation -- a valid inclusion proof against that signed root. It fails closed on an unsigned/wrong-key tree
    head, a missing or non-reconstructing inclusion proof, a tree-size mismatch, a binding mismatch, or a tampered
    digest.
  - The gate `mesh-attestations-transparency-logged` proves offline: the selftest (7/7); the committed logged
    collection re-verifies (signed tree head + every inclusion proof); the tree logs every attestation; and
    `mesh-run.yml` runs the transparency step. The enrolled log PUBLIC key is committed; the private key is not.
- Change Guidance: the verifier + selftest + committed logged collection + log key live under
  `experiments/mesh-fulfillment/` (`meshTransparency.mjs` / `.selftest.mjs` / `mesh-run-logged-collection.json` /
  `mesh-log-key.json`); the workflow step is in `.github/workflows/mesh-run.yml`; gate
  `mesh-attestations-transparency-logged` in `verify-local-gates`. A consistency proof between successive tree
  heads (the engine already provides it) extends this to an append-only history. Authored under the
  singular-requirement directive (one `shall`).

### LBA-REQ-079: The append-only consistency proof (the mesh transparency log only grows)

- Status: Proven
- Area: Deployment / mesh (ADR-0060 -- the append-only consistency proof, roadmap Phase 3)
- Statement: The system shall admit the mesh transparency log's current tree head only when a consistency proof
  proves it contains an earlier signed tree head unchanged -- so a fail-closed gate proves the log is APPEND-ONLY
  (no logged attestation removed or rewritten as it grew).
- Rationale: ADR-0059 records the attestations into a signed Merkle log and proves each is INCLUDED, and calls the
  log append-only -- but inclusion alone does not prove the log only GROWS: a malicious or buggy log operator could
  publish a new tree head that silently drops or rewrites an earlier entry, and each inclusion proof against that
  head would still verify. The RFC-6962 consistency proof (already in the ADR-0022 acg-transparency engine) proves
  a later tree head extends an earlier one with no entry removed or altered.
- Acceptance Criteria:
  - `meshLogHistory.mjs` builds a `logged-collection-history@1` binding an EARLIER signed tree head (the log at
    `firstSize`) + the CURRENT signed tree head (the full log) + the RFC-6962 consistency proof between them, over
    the real attestation entry leaves, by REUSING the ADR-0022 `signTreeHead` / `consistencyProof`.
  - `validateHistory` requires both tree heads to verify against the enrolled log key + share the log identity, the
    log to have STRICTLY GROWN (`firstSize < secondSize`), the consistency proof to prove append-only extension
    (`verifyConsistency`), and the current tree head to be the real attestation set AND to match the committed
    LBA-REQ-078 log by Merkle root + size. It fails closed on an unsigned/wrong-key tree head, a non-growing or
    shrinking log, a consistency proof that does not verify (a rewritten/forked log), a current head that does not
    match the committed log, or a tampered digest.
  - The gate `mesh-log-append-only` proves offline: the selftest (7/7); the committed history re-verifies (both
    signed tree heads + the consistency proof); the log strictly grew; the current tree head is the committed
    LBA-REQ-078 log (same Merkle root + size); and `mesh-run.yml` runs the append-only step. The enrolled log PUBLIC
    key is committed; the private key is not.
- Change Guidance: the verifier + selftest + committed history + log-history key live under
  `experiments/mesh-fulfillment/` (`meshLogHistory.mjs` / `.selftest.mjs` / `mesh-run-log-history.json` /
  `mesh-log-history-key.json`); the workflow step is in `.github/workflows/mesh-run.yml`; gate
  `mesh-log-append-only` in `verify-local-gates`. Inclusion (LBA-REQ-078) + consistency (here) are the full RFC-6962
  transparency guarantee for the mesh. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-080: The composite mesh-run-attested decision (one verdict to trust a run)

- Status: Proven
- Area: Deployment / mesh (ADR-0061 -- the composite mesh-run-attested decision, roadmap Phase 3)
- Statement: The system shall decide a mesh run FULLY ATTESTED only when its fulfillment, cross-plane parity,
  verified-tier signatures, transparency inclusion, and append-only proof all hold and name the SAME run identity
  -- so a fail-closed gate gives a consumer ONE verdict to trust a mesh run end-to-end.
- Rationale: the mesh sub-proofs (LBA-REQ-072..079) are each a separate fail-closed gate over its own receipt, but
  a consumer that wants to TRUST a run (before letting its result inform a release) had no single decision to check
  -- and would have to confirm by hand that the five verifiers all refer to the SAME run rather than a mix of
  receipts. The composite-release-decision (LBA-REQ-071) established the pattern: conjoin independent gates into one
  enforced verdict bound to the same subject.
- Acceptance Criteria:
  - `meshAttested.mjs` `decideAttested` conjoins the five sub-proofs by REUSING their verifiers -- `decideFulfillment`
    (073), `validateReceipt` on the parity receipt (072), `validateVerifiedCollection` (077),
    `validateLoggedCollection` (078), `validateHistory` (079) -- with no new proof logic.
  - A run is `attested` iff every gate passes AND all five layers name the SAME run identity
    (`fulfillment.identity === parity.launchIdentity === verified.identity === logged.identity` and the fulfillment
    decision's identity) -- the cross-proof identity binding.
  - A `mesh-run-attested@1` receipt records the five gate booleans + the shared identity + the verdict;
    `validateReceipt` re-derives the decision from the committed source receipts (currency) and fails closed on a
    stale gate set, an identity mismatch, a verdict that contradicts the re-derived decision, or a tampered digest.
  - The gate `mesh-run-attested` proves offline: the selftest (7/7, one break per sub-proof); the committed decision
    re-derives from every source receipt; all five gates pass; the identity is consistent; and `mesh-run.yml` runs
    the capstone step.
- Change Guidance: the verifier + selftest + committed decision live under `experiments/mesh-fulfillment/`
  (`meshAttested.mjs` / `.selftest.mjs` / `mesh-run-attested-receipt.json`); the workflow step is in
  `.github/workflows/mesh-run.yml`; gate `mesh-run-attested` in `verify-local-gates`. It mirrors the
  composite-release-decision (LBA-REQ-071); the mesh subsystem (072-080) is complete. Authored under the
  singular-requirement directive (one `shall`).

### LBA-REQ-081: Cross-plane VI Analyzer performance parity (the second benchmark family)

- Status: Proven
- Area: Deployment / benchmark suite (ADR-0062 -- cross-plane VI Analyzer parity, roadmap Phase 2)
- Statement: The system shall prove cross-plane VI Analyzer performance parity by validating that a LINUX and a WIN
  VI Analyzer run share the same benchmark identity and deterministic resultHash, so a fail-closed gate proves the
  planes ran the SAME benchmark and their run times are comparable performance witnesses.
- Rationale: the cross-plane parity metric (roadmap §8) was proven only for the IDE launch benchmark (LBA-REQ-072);
  Phase 2 is the SUITE (VI Analyzer, mass-compile, unit-test). VI Analyzer already has real two-plane evidence
  (`vi-analyzer-trend-live-evidence@1`, LINUX + WIN) and governed cross-plane DETERMINISM (LBA-REQ-043 -- the
  resultHash matches, i.e. the answer), but not cross-plane PERFORMANCE parity (the same identity so timings are
  comparable). The LBA-REQ-072 parity engine's core is benchmark-generic and extends to VI Analyzer with no new
  parity logic.
- Acceptance Criteria:
  - `viAnalyzerParity.mjs` REUSES the LBA-REQ-072 engine (`launchIdentity` / `trendOk` / `decideParity` /
    `planeSummary` / `performanceWitness`) via a `trendFromEvidence` adapter that turns a committed
    `vi-analyzer-trend-live-evidence@1` capture into a `workload-trend@1` (the per-run `wallMs` become the trend;
    PASS iff every run exited 0 with no failed/errored tests). The benchmark identity is
    `{ viAnalyzerMs, vi-analyzer-labviewcli-example, n }`.
  - A run is parity-proven only when the planes are cross-plane (one LINUX + one WIN), share the benchmark identity,
    AND share the deterministic resultHash (the LBA-REQ-043 determinism link). `validateReceipt` re-derives the
    receipt from the two committed evidence captures (currency) and fails closed on an identity mismatch, a
    non-cross-plane pair, a differing resultHash, an invalid trend, or a tampered digest.
  - The gate `cross-plane-vi-analyzer-parity` proves offline: the selftest (7/7); the committed receipt re-derives
    from the two evidence captures; parity is proven; and the receipt reflects the real captures.
- Change Guidance: the verifier + selftest + committed receipt live under `experiments/vi-analyzer/`
  (`viAnalyzerParity.mjs` / `.selftest.mjs` / `cross-plane-vi-analyzer-parity-receipt.json`), grounded in the two
  committed `vi-analyzer-trend-live-evidence@1` captures; gate `cross-plane-vi-analyzer-parity` in
  `verify-local-gates`. Adding mass-compile / unit-test parity is a new adapter + receipt once real two-plane timing
  exists. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-082: The benchmark-suite parity observatory (one view over the parity families)

- Status: Proven
- Area: Deployment / benchmark suite (ADR-0063 -- the benchmark-suite parity observatory, roadmap Phase 2 -> 4)
- Statement: The system shall fold the benchmark suite's cross-plane parity receipts into one coverage matrix, so a
  fail-closed gate proves which benchmark families have proven cross-plane parity and records their LINUX-vs-WIN
  timing.
- Rationale: the benchmark suite has two cross-plane parity families -- launch (LBA-REQ-072) and VI Analyzer
  (LBA-REQ-081) -- each a separate fail-closed gate over its own parity receipt with its own schema, but there is no
  single view answering which families are cross-plane parity-proven and what their Linux-vs-Windows timing is. The
  mesh already has its analogue (the mesh coverage observatory LBA-REQ-075); the benchmark suite needs the same
  folded, governed view -- the Phase 2 capstone + the Phase 4 (comparison at scale) bridge.
- Acceptance Criteria:
  - `suiteParityObservatory.mjs` `foldParity` normalizes each family's parity receipt (different schemas:
    `cross-plane-launch-parity-receipt@1`, `cross-plane-vi-analyzer-parity-receipt@1`) into a uniform coverage row:
    the family (from the schema), the benchmark spec, the identity (`launchIdentity` or `benchmarkIdentity`), the
    parity flags (`crossPlane`, `identityMatch`, and `resultHashMatch` where present), the `parityProven` verdict,
    and the LINUX-vs-WIN performance witness.
  - `buildObservatory` derives the coverage (family count, parity-proven count, family list) + `observatoryOk` iff
    every folded family is parity-proven; `validateObservatory` fails closed on a row claiming parity without
    cross-plane + identity match, a miscounted coverage statistic, a verdict that contradicts the rows, or a
    tampered digest.
  - The gate `benchmark-suite-parity-observatory` proves offline: the selftest (7/7); the committed observatory
    validates + the whole suite is parity-proven; it re-folds byte-stably from the committed launch + VI Analyzer
    parity receipts (currency); and each folded row is grounded in a real parity receipt identity.
- Change Guidance: the verifier + selftest + committed observatory live under `experiments/benchmark-suite/`
  (`suiteParityObservatory.mjs` / `.selftest.mjs` / `benchmark-suite-parity-observatory-receipt.json`), folded from
  the committed `experiments/launch-parity/` + `experiments/vi-analyzer/` parity receipts; gate
  `benchmark-suite-parity-observatory` in `verify-local-gates`. Folding a mass-compile / unit-test parity family
  extends the matrix with no new machinery. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-083: The mesh carries a second benchmark family (VI Analyzer)

- Status: Proven
- Area: Deployment / mesh (ADR-0064 -- the mesh carries a second benchmark family, roadmap Phase 2 <-> 3)
- Statement: The system shall fulfill the VI Analyzer benchmark through the mesh fulfillment engine as a benchmark
  distinct from launch, so a fail-closed gate proves the mesh carries more than one benchmark family (the engine is
  benchmark-generic).
- Rationale: the actor mesh (Phase 3) and the cross-plane benchmark suite (Phase 2) grew as two threads that meet
  at a gap -- the mesh had only ever fulfilled the launch benchmark (LBA-REQ-072). The fulfillment engine
  (LBA-REQ-073) is written generically, but nothing PROVED it carries more than launch. VI Analyzer now has real
  two-plane captures and a proven cross-plane identity (LBA-REQ-081), so it is the natural second family to run
  through the mesh and close the gap.
- Acceptance Criteria:
  - `viAnalyzerMeshRun.mjs` REUSES both engines with no new logic: the two golden-VM actors return their VI Analyzer
    `workload-trend@1` via `trendFromEvidence` (LBA-REQ-081, from the committed `vi-analyzer-trend-live-evidence@1`
    captures), and `meshFulfillment.buildReceipt` / `validateReceipt` (LBA-REQ-073) decides the cross-plane
    fulfillment.
  - A `mesh-benchmark-family-run@1` is `carried` iff the embedded LBA-REQ-073 fulfillment is proven AND the identity
    is the VI Analyzer identity AND that identity is DISTINCT from the launch identity. `validateFamilyRun` fails
    closed if the fulfillment is not proven, the actor receipts do not descend from the real committed evidence, the
    run is not the VI Analyzer benchmark, it is not distinct from launch, or the digest is tampered.
  - The gate `mesh-benchmark-family-vi-analyzer` proves offline: the selftest (7/7); the committed run re-derives
    from the two VI Analyzer captures; the mesh carried a benchmark distinct from launch; the carried benchmark is
    VI Analyzer (the LBA-REQ-081 identity); and the embedded fulfillment is a real LBA-REQ-073 cross-plane
    fulfillment (>= 2 distinct actors, both planes).
- Change Guidance: the verifier + selftest + committed run live under `experiments/mesh-fulfillment/`
  (`viAnalyzerMeshRun.mjs` / `.selftest.mjs` / `mesh-run-vi-analyzer-family.json`), grounded in the committed
  `experiments/vi-analyzer/vi-analyzer-trend-live-evidence@1` captures; gate `mesh-benchmark-family-vi-analyzer` in
  `verify-local-gates`. A mass-compile / unit-test mesh run is the same adapter + `buildFamilyRun` once real
  two-plane captures exist. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-084: The stress-discounted cross-plane comparison (discount a result captured on a stressed actor)

- Status: Proven
- Area: Analysis / cross-plane comparison (ADR-0065 -- the stress-discounted comparison, roadmap Phase 4)
- Statement: The system shall assign each benchmark measurement a stress-quality weight from the mesh-stress
  calibration and discount a measurement captured on a stressed actor, so a fail-closed gate proves a cross-plane
  comparison down-weights results captured under contention.
- Rationale: cross-plane comparison is built out (launch parity LBA-REQ-072, VI Analyzer parity LBA-REQ-081, the
  benchmark grid LBA-REQ-050, the observatory LBA-REQ-054), but every comparison treats each actor's result at
  face value. The roadmap Phase 4 is explicit that this is not enough at scale: the mesh-stress-signature
  calibration must let a run DISCOUNT a result captured on a stressed actor (a contended actor's timing is
  inflated). The calibration exists (LBA-REQ-032 -- a monotone/separable/repeatable ladder + independent per-actor
  stress recovery); what was missing is the governed step that turns it into a per-measurement discount.
- Acceptance Criteria:
  - `stressDiscountedComparison.mjs` trusts the committed ladder (`mesh-stress-live-ladder@1`) as the calibration
    authority only when its invariants hold (monotone + separable + repeatable), and takes the committed
    concurrent-actors capture (`mesh-concurrent-actors@1`, `allActorsRecovered`) as the measurements whose stress
    was independently recovered.
  - Each measurement is assigned a stress-quality weight -- a linear confidence from the recovered level (idle 1.0,
    light 0.75, medium 0.5, heavy 0.25, saturate 0.0) -- and flagged discounted at or above heavy. This is a
    confidence weight, NOT a fabricated millisecond correction.
  - Discounting is applied iff the calibration is trustworthy, every actor was recovered, at least one stressed
    measurement is discounted, and at least one clean measurement is kept at full confidence. `validateComparison`
    re-derives the comparison byte-stably from the two committed mesh-stress receipts and fails closed on an
    invalid calibration, an unrecovered actor, a weight/flag that does not match the rule, a miscounted coverage
    statistic, or a tampered digest.
  - The gate `stress-discounted-comparison` proves offline: the selftest (7/7); the committed comparison re-derives
    from the ladder + concurrent captures; the idle actor is kept at full confidence and the saturate actor is
    discounted to zero weight; and a clean/discounted split exists.
- Change Guidance: the verifier + selftest + committed comparison live under `experiments/mesh-stress-signature/`
  (`stressDiscountedComparison.mjs` / `.selftest.mjs` / `stress-discounted-comparison-receipt.json`), grounded in
  the committed `fixtures/mesh-live-ladder-receipt.json` + `fixtures/mesh-concurrent-actors-receipt.json`; gate
  `stress-discounted-comparison` in `verify-local-gates`. Folding the discount weight into the benchmark grid /
  observatory is a follow-on. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-085: The byte-reproducible extension package (the reviewed .vsix equals the shipped .vsix)

- Status: Proven
- Area: Packaging / boundary (ADR-0066 -- the byte-reproducible extension package)
- Statement: The system shall pin every entry timestamp in the packaged `.vsix` to a fixed constant so that
  repackaging the same committed source yields a byte-identical artifact, so a fail-closed gate proves a reviewed
  `.vsix` sha256 can equal the shipped `.vsix` sha256.
- Rationale: the release-review chain binds a specific artifact by its `vsixSha256` -- the reviewer signs a visual
  PASS over a candidate's hash (LBA-REQ-068/069) and the composite release-decision (LBA-REQ-071) blocks publishing
  unless the tagged candidate's hash matches the reviewed one. That binding assumed the `.vsix` is a pure function
  of the committed source, but `vsce package` (yazl) stamps every entry's mtime with the package wall-clock time
  (`new Date()`) and does not honor `SOURCE_DATE_EPOCH`, so two builds of the same commit differ by ~72 timestamp
  bytes -- identical names/order/compression/content, different sha256. The reviewed hash could therefore never be
  proven equal to the shipped hash except by hand-carrying one build (as the v1.0.0 ship did).
- Acceptance Criteria:
  - `scripts/normalize-vsix.mjs` is pure Node with no dependencies and walks the zip structure
    (End-of-Central-Directory -> each central-directory record -> the local file header it points to), patching
    ONLY the 2-byte DOS mod-time + 2-byte DOS mod-date fields to a fixed constant (1980-01-01) and leaving every
    other byte -- entry names, order, compression, content, CRCs -- untouched.
  - `npm run package` runs `vsce package` and then the normalizer, so the shipped artifact is always normalized;
    because the output depends only on the committed content (never the build time), building the same committed
    source twice yields a byte-identical `.vsix` with a stable sha256.
  - `test/normalize-vsix.mjs` (run by `npm test`) builds two zips with identical content but different entry
    timestamps and proves they normalize to byte-identical output, that normalization is idempotent, that the
    timestamp is pinned to the epoch, and that a non-zip buffer fails closed (no silent no-op).
  - The gate `reproducible-vsix-normalizer` proves offline: the `package` + `test` scripts still invoke the
    normalizer (the wiring cannot silently regress), and a hand-built stored-entry zip re-proves synchronously that
    two same-content zips with different timestamps normalize byte-identical + epoch-pinned.
- Change Guidance: the normalizer + test live at `scripts/normalize-vsix.mjs` + `test/normalize-vsix.mjs`; the gate
  `reproducible-vsix-normalizer` is in `verify-local-gates`. The reviewed==shipped follow-on is REALIZED:
  `scripts/verify-published-vsix.mjs` (+ `test/verify-published-vsix.mjs`, gate `reviewed-vsix-matches-shipped`)
  asserts the CI-built .vsix sha256 equals the reviewed `vsixSha256`, wired into `extension-release.yml` after
  packaging. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-086: The cross-plane byte-reproducible extension package (a Windows build equals a Linux build)

- Status: Proven
- Area: Packaging / boundary (ADR-0067 -- the cross-plane byte-reproducible extension package)
- Statement: The system shall package the `.vsix` byte-identically on the windows and linux planes -- pinning its
  OS-dependent zip metadata (entry timestamp, mode, version-made-by) and forcing LF on its packaged content -- so
  a fail-closed gate proves a windows build and a linux build of the same commit have the same sha256.
- Rationale: ADR-0066 made the `.vsix` reproducible on a SINGLE plane, but the plane model is that a plane is the
  OS the extension runs in (windows, linux), and a genuine corroboration needs a windows- and a linux-plane
  witness to agree on ONE artifact. Two facts blocked that: the human reviews on windows and CI publishes on
  linux, so a Windows build != a Linux build meant the reviewed `vsixSha256` (LBA-REQ-068/069) was never the
  shipped one (the v1.0.0 defect); and two independent planes each computed a different hash, so "the planes
  agree on the same `.vsix`" was unprovable. The divergence is OS-dependent zip metadata (mtime, mode, host byte)
  + CRLF-vs-LF packaged content (including `tsc` output, whose `newLine` defaults to the platform).
- Acceptance Criteria:
  - `scripts/normalize-vsix.mjs` pins, for every entry, the DOS mod-time/date (1980-01-01), the external file
    attributes (regular file, mode 0644), and the version-made-by host (Unix) -- so entry metadata no longer
    depends on the building plane's OS or umask.
  - `.gitattributes` pins LF on the files packaged into the `.vsix` (and the `experiments/` sources bundled into
    `out/acg-mcp-bundle`), scoped to avoid the Windows-captured experiment fixtures, and `tsconfig.json` sets
    `newLine: lf` so `tsc` emits LF on every plane -- the packaged content is identical regardless of a plane's
    `core.autocrlf`.
  - `.github/workflows/vsix-cross-plane-repro.yml` builds the normalized `.vsix` on `ubuntu-latest` AND
    `windows-latest` and asserts the two sha256 are identical, failing closed when they diverge.
  - The offline gate `vsix-cross-plane-repro-workflow-wired` proves the workflow builds on both planes + compares
    the sha + fails closed, and that the determinism prerequisites (`newLine: lf`, the LF `.gitattributes`) hold;
    `test/normalize-vsix.mjs` covers the mode/version pinning.
- Change Guidance: the normalizer is `scripts/normalize-vsix.mjs`; the LF pins are in `.gitattributes` +
  `tsconfig.json`; the dual-OS proof is `.github/workflows/vsix-cross-plane-repro.yml`; the offline gate is
  `vsix-cross-plane-repro-workflow-wired`. This cross-plane identity is the foundation for the two-plane
  corroboration re-seal (LBA-REQ-024/026). Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-087: Genuine cross-plane corroboration (a windows-latest + ubuntu-latest witness prove two planes agree)

- Status: Proven
- Area: Assurance / corroboration grid (ADR-0069 -- genuine cross-plane corroboration)
- Statement: The system shall produce a genuine witness on the windows plane and the linux plane and prove, in CI,
  that they cross-plane corroborate over the deterministic anchors, so a fail-closed gate blocks any claim of
  two-plane corroboration unless both planes actually agree.
- Rationale: ADR-0068 corrected independence to the OS-plane and found the ACG's live corroboration single-plane
  (linux-only) -- genuine cross-plane was PENDING a windows-plane witness, and none was committed. But GitHub
  Actions `windows-latest` is a genuine windows plane (the extension activates + the gate suite passes there), so a
  real windows witness can be produced automatically from the same commit. The corroboration anchor that matters
  cross-plane is deterministic DATA: the viewer `seriesHash` (the shipped viewer's projection of the committed mprr
  fixture) is identical on every plane, so a linux + windows witness carry the same OS-independent anchors.
- Acceptance Criteria:
  - `experiments/acg-quorum/produce-witness.mjs` emits an acg-witness-bundle-v1 from the CURRENT plane: os from the
    platform, version from package.json, sourceCommit from the commit, verdict from the plane's own gate run, and
    seriesHash computed from the committed mprr fixture; pngSha256 is optional (a non-rendering plane omits it, and
    assembleWitness + compareWitnesses treat a null Linux-only anchor as not-claimed, not a divergence).
  - `.github/workflows/acg-cross-plane-corroboration.yml` runs the producer on a multi-substrate matrix --
    ubuntu-22.04 + ubuntu-24.04 (linux plane) and windows-2022 + windows-2025 (windows plane), each after `npm
    test` (the substrate's verdict) -- and the corroborate job runs `corroborate-planes.mjs` over ALL substrates,
    FAILING CLOSED unless they concur AND span distinct OS-planes (crossPlane); proves the anchor is substrate-independent.
  - `produce-witness.selftest.mjs` proves a linux+windows pair corroborates while a single-plane, divergent, or
    non-pass pair fails closed (gate `acg-cross-plane-corroboration`); a drift gate keeps the workflow wired.
- Change Guidance: the producer + corroboration live at `experiments/acg-quorum/produce-witness.mjs` +
  `corroborate-planes.mjs` (+ `produce-witness.selftest.mjs`); the live proof is
  `.github/workflows/acg-cross-plane-corroboration.yml`; gates `acg-cross-plane-corroboration` +
  `acg-cross-plane-corroboration-workflow-wired`. Folding the produced witnesses into the full grid (attestation +
  human sign-off) and the 1.0.0 re-seal is the next step. Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-088: Durable genuine cross-plane corroboration attestation (capture the live two-plane proof as a committed receipt)

- Status: Proven
- Area: Assurance / corroboration grid (ADR-0070 -- durable cross-plane corroboration attestation)
- Statement: The system shall capture the genuine cross-plane corroboration -- a real linux-plane witness and a
  real windows-plane witness produced in CI (LBA-REQ-087) -- as a committed, tamper-evident attestation that
  re-derives its os-plane quorum offline, so a fail-closed gate blocks any durable claim of two-plane corroboration
  unless both planes genuinely agree and a single-plane witness set (the 1.0.0 defect) fails closed.
- Rationale: ADR-0069 proves genuine cross-plane corroboration LIVE, but that proof is ephemeral -- it exists only
  inside a workflow run. Nothing committed consumed a genuine windows-plane witness, so the ACG's committed evidence
  still carried only the honest single-plane negative (ADR-0068), and the shipped 1.0.0 quorum (a LINUX witness +
  a VMware-Ubuntu witness -- both the linux plane) stayed a flagged defect. The ADR-0069 workflow, on its
  push:[develop] trigger, produced a real os:linux witness (ubuntu-latest) and a real os:windows witness
  (windows-latest) at one develop commit -- capturable durably.
- Acceptance Criteria:
  - `experiments/acg-quorum/cross-plane-attestation.mjs` (schema `cross-plane-corroboration-attestation@1`) embeds
    the two GENUINE CI witnesses, records their provenance (workflow, run id + url, commit), re-derives the
    os-plane quorum (`compare-witnesses.mjs`), and is CROSS-PLANE CORROBORATED only when the quorum PASSES AND
    spans both os-planes (`crossPlane`); a recursive canonical digest makes it tamper-evident.
  - The committed `cross-plane-attestation-receipt.json` captures the ubuntu-latest (linux) + windows-latest
    (windows) witnesses at develop `2a0352c` from run `30923501292` -- verdict pass, confidence 1, crossPlane.
  - `cross-plane-attestation.selftest.mjs` proves the committed attestation validates while a single-plane set
    (the 1.0.0 defect: two linux witnesses), a non-pass verdict, a tampered witness, a forged verdict, and a
    tampered digest all fail closed (gate `acg-cross-plane-attestation`).
  - The HUMAN half -- an enrolled Ed25519 sign-off over the quorum + a signed visual verdict (LBA-REQ-070) -- is
    deliberately NOT synthesized; it stays the reviewer's local-key act.
- Change Guidance: the attestation lives at `experiments/acg-quorum/cross-plane-attestation.mjs` (+
  `cross-plane-attestation-receipt.json` + `cross-plane-attestation.selftest.mjs`); the gate is
  `acg-cross-plane-attestation`. To refresh it, re-run the acg-cross-plane-corroboration workflow on the target
  commit, download the witness-ubuntu-latest + witness-windows-latest artifacts, and rebuild the receipt. Completing
  the composite release decision over this quorum (the human sign-off) remains the reviewer's local-key act.
  Authored under the singular-requirement directive (one `shall`).

### LBA-REQ-089: Signed cross-plane corroboration (the enrolled human sign-off over the genuine crossPlane quorum)

- Status: Proven
- Area: Assurance / corroboration grid (ADR-0071 -- the genuine two-plane re-seal of the machine corroboration)
- Statement: The system shall bind an enrolled human sign-off to the genuine cross-plane quorum -- the reviewer
  signs the crossPlane quorum digest with their local Ed25519 key -- so a fail-closed gate blocks any signed
  corroboration unless the quorum is genuinely cross-plane, passes, names the candidate, and carries a verified
  enrolled approval.
- Rationale: LBA-REQ-088 captured a genuine crossPlane machine quorum, but a quorum alone is not the machine
  corroboration GATE. ADR-0018 (gateReleasePublish) is the quorum PLUS a recorded, signed sign-off by an enrolled
  reviewer over that exact quorum (the sign-off never substitutes for the quorum). The shipped 1.0.0 had such a
  sign-off, but over the SINGLE-PLANE quorum; an honest re-seal needs the enrolled reviewer to sign over the genuine
  crossPlane quorum. That sign-off is signed with the reviewer's local key (never committed); the agent must not
  synthesize it.
- Acceptance Criteria:
  - `reviewer-workstation/sign-release-quorum.mjs` is a DETERMINISTIC, offline signing helper: the reviewer signs
    the committed crossPlane quorum's bundleDigest with their local Ed25519 key and emits an acg-human-signoff-v1
    (PUBLIC); the private key never leaves the reviewer. It replaces the net-drive ceremony (which timed out).
  - `experiments/acg-quorum/signed-cross-plane-corroboration.mjs` (schema `signed-cross-plane-corroboration@1`)
    REUSES gateReleasePublish (ADR-0018) and additionally requires the quorum be crossPlane (pass + both os-planes)
    and its consensus name the candidate; it never synthesizes a signature.
  - The committed `signed-cross-plane-corroboration-receipt.json` records extension `1.0.0` @ `2a0352c`, the
    LBA-REQ-088 crossPlane quorum, and the enrolled maintainer-role sign-off over it, verified against the
    committed allowlist.
  - `signed-cross-plane-corroboration.selftest.mjs` (7/7, throwaway key) proves a signed crossPlane quorum validates
    while a single-plane, non-pass, un-enrolled, forged, unnamed, or tampered receipt all fail closed (gate
    `acg-signed-cross-plane-corroboration`).
- Change Guidance: the re-seal lives at `experiments/acg-quorum/signed-cross-plane-corroboration.mjs` (+
  `-receipt.json` + `-selftest.mjs`) with the signing helper at `reviewer-workstation/sign-release-quorum.mjs`; the
  gate is `acg-signed-cross-plane-corroboration`. To re-sign a new commit's quorum, refresh the LBA-REQ-088
  attestation, then the reviewer re-runs the signing helper over the new quorum. Tightening `verify-composite-release`
  to REQUIRE crossPlane (which rejects the shipped single-plane composite) is operator-gated. Authored under the
  singular-requirement directive (one `shall`).

### LBA-REQ-090: Genuine cross-plane composite release decision (the fuller 1.0.0 re-seal)

- Status: Proven
- Area: Assurance / corroboration grid (ADR-0072 -- the fuller 1.0.0 re-seal: the composite decision now cross-plane)
- Statement: The system shall re-seal the 1.0.0 composite release decision over the genuine cross-plane quorum --
  binding the crossPlane machine corroboration (LBA-REQ-089) to a signed human visual PASS of the byte-reproducible
  candidate over one net-staged candidate -- so a fail-closed gate blocks the composite unless its machine quorum is
  genuinely cross-plane, both gates carry verified enrolled sign-offs, and all bind to one candidate.
- Rationale: LBA-REQ-089 re-sealed the MACHINE corroboration (crossPlane quorum + enrolled sign-off), but the
  shipped 1.0.0 COMPOSITE release decision (ADR-0051 -- the capstone binding the machine gate to the human visual
  gate over one net-staged candidate) still stood on the single-plane quorum. The extension runtime (src/out/media +
  every contributed command/activation) is byte-identical from the originally-reviewed 1.0.0 (1054b07) through the
  crossPlane quorum commit (2a0352c); only the byte-repro build tooling + governance changed. So the reviewer's
  original genuine visual review (run-1785842247349) re-binds to the byte-reproducible (ADR-0067), cross-plane
  corroborated candidate -- a genuine re-bind of the same reviewed runtime, not a different extension.
- Acceptance Criteria:
  - `reviewer-workstation/sign-visual-verdict.mjs` lets the reviewer sign a reviewer-verdict@1 over a staged
    candidate target with their LOCAL Ed25519 key (deterministic, offline; replaces the net-drive ceremony).
  - `reviewer-workstation/composite-release-decision-receipt.json` (collapsed to the crossPlane re-seal, ADR-0073)
    is assembled via the REUSED composite verifier from the MACHINE gate (crossPlane quorum + enrolled machine
    sign-off), the HUMAN gate (a signed WINDOWS_VM visual PASS of vsix `2ec7bd31` @ `2a0352c`), and the genuine WIN
    net-staged frame -- all five bindings hold, the quorum is crossPlane, both gates signed by the enrolled sign-off identity (maintainer role).
  - `crossplane-composite-reseal.selftest.mjs` proves the committed crossPlane composite validates as a proven
    composite decision AND its quorum is crossPlane, while the shipped single-plane composite is the defect it
    corrects (gate `acg-crossplane-composite-reseal`).
- Change Guidance: the genuine composite lives at `reviewer-workstation/composite-release-decision-receipt.json`
  (collapsed to the crossPlane re-seal, ADR-0073) with the signer at `reviewer-workstation/sign-visual-verdict.mjs`
  and the selftest at `crossplane-composite-reseal.selftest.mjs`; the gate is `acg-crossplane-composite-reseal`. The
  crossPlane composite REPLACED the shipped single-plane composite (the old seal is in git history), and
  `verify-composite-release` now REQUIRES crossPlane -- a single-plane composite (the 1.0.0 defect) is rejected
  fail-closed. Authored under the singular-requirement directive (one `shall`).

---

### LBA-REQ-091: Run-bound mesh ingestion (bind a live dispatch + the actors' returned receipts)

- Status: Proven
- Area: Deployment / mesh (ADR-0074 -- run-bound mesh ingestion, roadmap Phase 3, the agent-autonomy campaign)
- Statement: The system shall ingest a live mesh-run dispatch and the actors' returned plane-tagged receipts into a
  run-bound actor-tasking + receipt-collection bound to the dispatchId -- so a fail-closed gate blocks fulfillment
  unless every collected receipt provably ran the dispatched benchmark on a tasked plane.
- Rationale: the fan-out (LBA-REQ-076) proves a COMMITTED tasking + collection are identity-bound + valid, but a LIVE
  run must bind the actual dispatch (the workflow `client_payload`) + the actors' returned receipt artifacts into that
  contract. Nothing governed that ingestion step, so an agent-driven live run could hand the fulfillment gate a receipt
  set assembled outside the real dispatch. The agent-autonomy campaign (a real N=2 cross-plane run) needs a run-bound,
  fail-closed ingestion seam.
- Acceptance Criteria:
  - `meshIngest.mjs` reads a validated live dispatch (`requestOk` + `identity === dispatchIdentity(benchmark)`,
    LBA-REQ-074) + a folder of `returned-receipt@1` files (`{ schema, taskId, actorId, plane, receipt }`), and REUSES
    the LBA-REQ-076 fan-out (`deriveTasking` + `buildCollection` + `validateTasking` + `validateCollection`) to produce
    a run-bound tasking + collection bound to the `dispatchId`.
  - Fails closed on: an uncovered requested plane, a declared/receipt plane mismatch, a returned receipt whose identity
    != the dispatched benchmark identity, a receipt bound to an unknown task, a duplicate actor, a malformed dispatch,
    or a malformed returned receipt.
  - Proven deterministically by `meshIngest.selftest.mjs` (8/8), gated by `mesh-run-ingest` in `verify-local-gates`.

### LBA-REQ-092: Run-bound cross-plane corroborate + compare (the ingested collection)

- Status: Proven
- Area: Deployment / mesh (ADR-0075 -- run-bound cross-plane corroborate + compare, roadmap Phase 3, the agent-autonomy campaign)
- Statement: The system shall corroborate a run-bound receipt collection across its planes and compare the planes'
  benchmark metrics -- so a fail-closed gate blocks a cross-plane result unless the collected receipts span >= 2
  distinct OS-planes, every plane's benchmark PASSED, and each re-derives the dispatched benchmark identity.
- Rationale: LBA-REQ-091 binds a live dispatch + the actors' returned receipts into a run-bound collection, but the
  campaign milestone ("corroborated + compared") needs that collection reduced to a single cross-plane verdict + a
  benchmark comparison. The benchmark-store already has a governed cross-plane compare core (compareRuns, LBA-REQ-010)
  + the mesh binds a benchmark identity end-to-end, but nothing consumed the run-bound collection to corroborate the
  planes + compare them, fail-closed, for one dispatched run.
- Acceptance Criteria:
  - `meshCorroborate.mjs` (`corroborateRun({ collection })`) consumes the run-bound `receipt-collection@1` and
    corroborates cross-plane: the collected receipts span >= 2 distinct OS-planes (crossPlane), each plane's
    `workload-trend@1` PASSES, each `receipt.plane` matches its collected plane, and each re-derives the dispatch
    identity (`dispatchIdentity{metric,workload,n}` === `collection.identity`).
  - The comparison REUSES benchmark-store `compareRuns` (LBA-REQ-010) to pair the LINUX (baseline) + WIN (candidate)
    trends into the governed `cross-plane-compare@v1` delta; the run-bound `mesh-cross-plane-report@1` binds the
    corroboration + comparison to the `dispatchId` + `identity`.
  - Fails closed on a single-plane collection, a non-PASS plane, a plane that ran a different benchmark (identity
    mismatch), a malformed collection, a non-trend receipt, or a receipt/collected plane mismatch.
  - Proven deterministically by `meshCorroborate.selftest.mjs` (8/8) + the committed two-plane fan-out collection
    corroborating, gated by `mesh-cross-plane-corroborate` in `verify-local-gates`.

### LBA-REQ-093: The Node-version-pinned reproducible package (reviewed Node equals shipped Node)

- Status: Proven
- Area: Packaging / boundary (ADR-0076 -- the Node-version-pinned reproducible `.vsix`, issue #408)
- Statement: The system shall pin the exact Node.js version that packages the `.vsix` in a repo-root `.nvmrc`
  sourced by every release-path workflow, so a fail-closed gate proves the reviewed build and the CI publish
  build use the identical Node version and cannot drift across a Node minor.
- Rationale: LBA-REQ-085 (timestamp pin) and LBA-REQ-086 (cross-plane metadata + LF) make the `.vsix`
  byte-reproducible, but only WITHIN an exact Node version: the packaged bytes are a function of the toolchain, and
  a Node minor can perturb them. Every release-path workflow used `actions/setup-node@v5` with `node-version: '24'`,
  which resolves to whatever latest 24.x is in the runner tool cache at run time. The reviewed sha is built locally
  on a fixed 24.x; if CI later floats to a different 24.x whose bytes differ, the reviewed==shipped gate
  (`reviewed-vsix-matches-shipped`, LBA-REQ-085) fails at publish -- the most expensive place to discover it. The
  1.1.0 lesson (a node-22 review vs a node-24 publish producing different shas) is folded into
  `lba release-preflight`, but the residual minor-drift risk needed a committed pin.
- Acceptance Criteria:
  - A repo-root `.nvmrc` pins the EXACT release Node version (e.g. `24.19.0`), not a major.
  - `.github/workflows/extension-release.yml`, `.github/workflows/vsix-cross-plane-repro.yml`, and
    `.github/workflows/acg-cross-plane-corroboration.yml` each source Node via `node-version-file: .nvmrc` and pin
    no floating `node-version:` literal, so the local reviewed build and the CI publish build resolve the same Node.
  - `lba release-preflight X.Y.Z` fails closed when the local Node version does not equal `.nvmrc` (an exact-version
    check that supersedes the node-major check when `.nvmrc` is present).
  - The gate `release-path-node-pinned` (`verify-local-gates`) proves offline that `.nvmrc` pins an exact version
    and every release-path workflow sources it from `.nvmrc` with no floating literal; the `scripts/lba.mjs`
    selftest proves the exact-version preflight (an equal Node clears, a later 24.x minor fails).
- Change Guidance: to bump the pinned Node, edit `.nvmrc` to the new exact `X.Y.Z`, re-run `npm run package` to
  confirm the reviewed sha still matches CI, and re-run the cross-plane byte-repro grid; no workflow edits are
  needed (the pin is the single source). The pin + bump procedure is documented in
  `docs/release/release-procedure.md` + `docs/release/release-runbook.md`. Filed as issue #408 while driving the
  1.1.1 Marketplace publish; authored under the singular-requirement directive (one `shall`).

### LBA-REQ-094: Extension-contributed compound human tasks

- Status: Proven
- Area: Operation / developer experience (ADR-0077)
- Statement: The extension shall contribute discoverable compound VS Code tasks for agent preflight, local
  standards governance, reviewer mesh readiness, and release-candidate verification, so human operators can
  execute the governed workflows without reconstructing command sequences.
- Rationale: Marketplace users do not receive repository `.vscode/tasks.json`, while signed 1.4.1 reviews found
  that repeatedly typing the documented command sequences was error-prone. A genuine governance pass also requires
  local access to `svelderrainruiz/repo-standards-review` and its published Linux-container workbench.
- Acceptance Criteria:
  - The installed extension contributes **LBA: Agent Preflight**, **LBA: Governance Review**,
    **LBA: Reviewer Mesh Readiness (compound)**, and **LBA: Release Candidate Check (compound)**.
  - Tasks use VS Code's bundled runtime through `ELECTRON_RUN_AS_NODE=1`.
  - Governance fails closed unless the local standards checkout exists and Docker reports Linux-container mode.
  - Governance fails closed unless the eight governed standards PDFs exist under `STANDARDS_ROOT` or
    `C:\design\standards`, and mounts that corpus read-only without packaging it.
  - Governance invokes
    `registry.gitlab.com/svelderrainruiz/repo-standards-review/assurance-workbench:main` with the `release-gate`
    profile against the current workspace.
  - Generated AGENTS.md and contributed task details expose the compound task-bundle version.
  - The maintained collector retains hashed raw review data and a screenshot before a disposable VM is deleted.
  - Tests and local gates verify task labels, packaged-runner wiring, and the fail-closed governance prerequisites.

### LBA-REQ-095: System-level SemVer, task chronology, and canonical distribution

- Status: Proven
- Area: Configuration management / operation / release (ADR-0078)
- Statement: The system shall bind extension, AGENTS, `lbabus`, and human-task SemVer to one release definition,
  emit deterministic noninteractive task receipts, and admit a stable Marketplace release only after its bytes match
  the canonical GitHub Release, so review chronology and released system identity cannot drift.
- Rationale: Signed 1.4.1 review rejected confusing task capture/reuse interaction, output without an event index or
  named clock, internal component versions that did not force an extension-version change, and Marketplace-first
  publication.
- Acceptance Criteria:
  - `release-components.json` binds the extension, AGENTS, `lbabus`, and human-task SemVer values.
  - The same definition pins the exact `repo-standards-review` source commit and workbench image digest.
  - A repository precommit hook rejects a governed component edit unless that component and the extension versions
   advance and final staged package metadata plus CHANGELOG agree.
  - Human tasks ignore stdin, use dedicated terminals without reuse prompts, and retain indexed JSON events carrying
   UTC wall time, monotonic nanoseconds, and the `process.hrtime.bigint` clock-source name.
  - Extension commands, MCP, and human tasks resolve the stable reviewer `lbabus` installation even when the running
   VS Code/Explorer process inherited PATH before staging.
  - Reviewer staging provisions the pinned Git/ripgrep/GitHub CLI/GitLab CLI/.NET toolchain and requires a green
   `lbabus selfcheck` before presenting the candidate.
  - Windows human tasks invoke the npm command shim, and signing readiness accepts only a key valid for the requested
   release version and quorum purpose.
  - Reviewer verdict validation and the visual gate require a 40-hex source commit and 64-hex VSIX SHA-256.
  - `release-cut-github` explicitly targets `main`.
  - Marketplace publication is opt-in after the canonical GitHub Release exists, verifies the release VSIX hash
   equals the staged VSIX hash, runs from the release tag, and uses stable `vsce publish` on the downloaded release
   asset.
  - Deterministic tests and a local gate reject version, task-receipt, release-target, and publication-order drift.

### LBA-REQ-096: Standards scorecard release-risk overlay

- Status: Proven
- Area: Assurance / operation / release (ADR-0079)
- Statement: The generated agent contract shall preserve the exact standards-workbench score and conservatively
  overlay every `-` Missing Proof cell with evidence-counted candidate risk and artifact-dependent forward actions,
  so a static PASS cannot be mistaken for release readiness.
- Rationale: The pinned repo-standards-review workbench (v0.15.0; re-certified under ADR-0087) correctly reports static repository maturity as 25/25
  with six PASS gates, but it does not model the exact candidate's human, hosted, cross-plane, canonical-release, and
  Marketplace-closeout proofs.
- Acceptance Criteria:
  - The raw workbench version, commit, image digest, score schema, five maturity values, six statuses/confidences, and
    `-` Missing Proof values remain identifiable.
  - A separate baseline covers coverage, CM, requirements, architecture, documentation, and DoD with explicit present
    and missing proof items, residual risk, and a detailed next action.
  - Completion is derived as present/all proof items with no hidden weights; every present proof resolves to committed
    artifacts and invalid, incomplete, or success-shaped missing rows fail closed.
  - Governance Review prints the release score and all six action rows into the indexed receipt.
  - Generated AGENTS explains the static-score boundary and requires exact-version artifacts before closing a risk.
  - Release Candidate Check returns nonzero while the overlay status is BLOCKED.

### LBA-REQ-097: Experiment lifecycle and local continuous KPI

- Status: Proven
- Area: Configuration management / assurance / operation (ADR-0080)
- Statement: The system shall classify every experiment lifecycle and continuously verify before verdict that
  prohibited experiments do not reach production and the local CHANGELOG/system-version/test/gate/correspondence/
  package KPI is current, so prototypes cannot silently become active implementations.
- Rationale: Experiments can remain after an implementation supersedes them. Explicit lifecycle, production boundary,
  and continuous local checks prevent stale prototypes from becoming release dependencies.
- Acceptance Criteria:
  - Every immediate experiment directory is directly referenced by the RTM or has an explicit lifecycle override.
  - Overrides name an owner and requirements; prototypes/non-active experiments prohibit production use; superseded
    entries name an existing replacement.
  - Production source, workflows, scripts, reviewer tooling, task tooling, and package metadata do not reference a
    prohibited or evidence-only experiment.
  - Quick local CI checks CHANGELOG/system version, experiment lifecycle, release-risk, traceability, and report
    currency during incremental work.
  - Full local CI requires a clean worktree, runs tests/gates/correspondence, packages twice byte-identically, and
    retains a KPI receipt before verdict. That receipt binds the exact source commit and VSIX hash/size and carries
    explicit coverage, gate, and correspondence counters.
  - Generated AGENTS states numeric targets and distinguishes local KPI PASS from release readiness.

### LBA-REQ-098: Signed autonomous actor protocol

- Status: Proven
- Area: Deployment / security / operation (ADR-0081)
- Statement: The system shall gate autonomous actor benchmark execution through an enrolled-signer protocol that
  binds freshness, target plane, allowlisted workload, exact candidate identity, replay state, plus an actor-signed
  outcome to one request digest.
- Rationale: Existing live mesh runners depend on host SSH or hypervisor control. A production actor must decide
  locally whether one bus-delivered task is authorized, current, intended for its plane, and bound to exact code.
- Acceptance Criteria:
  - Requests carry an enrolled requester signature, dispatch/task identity, target plane, nonce, issued/expiry
    timestamps, an allowlisted workload, and candidate source commit/tree/bundle SHA-256.
  - Validation rejects an un-enrolled or forged signer, wrong plane, expiry, a lifetime over 15 minutes, replayed
    requester/nonce, candidate mutation, or workload outside the local allowlist.
  - Responses bind the request digest, actor identity, plane, status, timestamps, bounded artifact metadata, and an
    enrolled actor signature.
  - Success requires a result with no failure; rejection, busy, or failure requires a bounded failure code.
  - The protocol stays dependency-free and fits within the existing one-MiB `bus-msg@1` TCP frame.

### LBA-REQ-099: Persistent lbabus autonomous actor service

- Status: Proven
- Area: Deployment / security / operation (ADR-0082)
- Statement: The system shall run each autonomous actor as a persistent cross-platform `lbabus` service that
  durably admits one fixed local workload per signed nonce, stores bounded artifacts in guest-local content-addressed
  storage, and retries cached actor-signed outcomes without re-execution.
- Rationale: The signed protocol needs an actor-owned process that survives duplicate delivery, response loss, and
  restart while preventing request-controlled command execution and concurrent LabVIEW workloads.
- Acceptance Criteria:
  - The daemon launches `lbabus net listen --log` and accepts only `bus-msg@1` `CLAIM` frames whose sender and task
    metadata bind to the signed request.
  - Nonce, signed outcome, and active-task state are atomically persisted; restart does not execute an accepted
    request twice and turns an interrupted active task into a signed bounded failure.
  - Exactly one fixed local adapter executes at a time without a shell or request-derived argv; another valid request
    receives an actor-signed `BUSY` outcome.
  - The actor requires its configured candidate commit, tree, and bundle SHA-256 to equal the signed request.
  - Results are at most 64 KiB; each artifact is at most 16 MiB and stored guest-locally by SHA-256 while only bounded
    metadata crosses the bus.
  - The receive-log cursor advances only after `lbabus net send --message-file` succeeds; retries return the cached
    actor-signed outcome without re-executing.
  - Linux actors run the service under pinned Node 24; Windows actors run only native Windows PowerShell 5 for the
    daemon and fixed LabVIEWCLI workload, using fixed-path OpenSSL solely for protocol-compatible Ed25519 operations.
  - Windows canonical JSON and SHA-256 output match `attest.mjs`, the actor key remains guest-local, inbound `lbabus`
    is narrowly firewall-scoped to the configured port, and Startup persistence survives reboot and interactive logon.

### LBA-REQ-100: Fail-closed autonomous N>=3 controller decision

- Status: Proven
- Area: Coordination / security / operation (ADR-0083)
- Statement: The system shall reduce a complete signed cross-plane autonomous actor response set of at least three
  distinct actors to one fail-closed candidate-bound consume decision.
- Rationale: Persistent actors own execution and signed delivery, but the controller must still prove that the full
  expected roster responded exactly once for the sealed candidate before any result is consumed.
- Acceptance Criteria:
  - Dispatch construction requires at least three distinct actor identities spanning LINUX and WIN and emits one
    requester-signed, actor-specific task per roster entry.
  - Decision reduction revalidates each requester envelope and actor response against enrolled public keys, expected
    actor identity, task, plane, request digest, and exact dispatch candidate.
  - Every expected actor returns exactly one signed `SUCCESS` whose fixed known-answer result is observed 3, expected
    3, verdict `PASS`; missing, duplicate, unknown-task, failed, forged, tampered, or wrong-answer outcomes block.
  - The dispatch candidate equals the independently sealed commit/tree/bundle descriptor before `consume:true`.
  - The dependency-free reducer emits one portable `autonomous-n3-decision@1`; `lba actor-n3-decide` accepts only
    explicit local files and exits nonzero when the decision does not consume.

### LBA-REQ-101: Read-only active-capture MCP resources

- Status: Planned
- Area: Agentic infrastructure / MCP capture resources (ADR-0084)
- Statement: The system shall expose the lifecycle and ordered evidence of a local active LabVIEW capture through a pathless, read-only MCP resource contract.
- Rationale: ProjectBuddy #250 needs timely frame/event reads while LBA capture remains active, but the separate stdio MCP server cannot access the extension process's in-memory `activeCapture` and host-specific storage paths are not a stable consumer interface. Actor issue #45 requests the producer contract; ProjectBuddy consumes it.
- Acceptance Criteria:
  - The versioned `active-capture-session@1` record contains an opaque UUID, workload/plane/source, started time, lifecycle state (`capturing`, `finalizing`, `stopped`, `failed`), and available evidence classes; no absolute storage path is returned.
  - `resources/list` exposes only a bounded set of pathless session metadata resources. A session read returns capture state and the latest frame/sample sequence watermarks; a bounded batch resource returns ordered frame/event metadata with sequence numbers and timestamps.
  - PNG bytes are returned only through an explicit per-run `resources/read` URI after size, PNG structure/chunk-CRC, and SHA-256 validation. File reads are capped at the admitted size plus one detection byte and reject identity, timestamp, or size changes between stat, open, and completed read. The default listing/batch never embeds frame bytes.
  - Partial frame files and partial JSONL tails are not presented as complete records. Sequence gaps, stale cursors, changed hashes, malformed status, unknown state, and path traversal fail closed or produce explicit incomplete status.
  - A `finalizing` beacon is written before stop/finalization begins. Read operations never start, pause, stop, finalize, or otherwise mutate capture.
  - The stdio server receives its capture-root from the extension provider's Global Storage configuration, never from MCP arguments. The reader remains root-confined and exposes no local paths in results or errors.
  - No frame or run data is sent over the lbabus coordination bus.
- Verification: Run `node test/active-capture-mcp.mjs` after `npm run compile`; `npm test` also checks the generated `docs/mcp-tools.md`. Tests use only temporary fixtures and a spawned local stdio server; no real capture, VM, or model is required.
- Change Guidance: Preserve the four core tools in LBA-REQ-019. Add resources as a separate read-only capability under ADR-0084; depend on Actor issue #45 for the consumer contract. Keep raw frame bytes explicit and bounded, never return storage paths, and leave the existing finalized `capture.json` contract unchanged.

### LBA-REQ-102: Standalone Windows desktop capture

- Status: Planned
- Area: Capture / agentic infrastructure (ADR-0085)
- Statement: The system shall record an explicitly requested Windows desktop workload at a bounded operator-selected cadence without locating or launching LabVIEW.
- Acceptance Criteria:
  - A separate Capture Desktop command requires Windows and the existing ffmpeg readiness checks, not a LabVIEW executable, licence, or launch.
  - The operator selects an integer frame interval from 1 through 120 seconds; the default is 60 seconds. Invalid values fail before starting a recorder.
  - Session and finalized capture metadata identify `desktop-capture`; cadence is retained with the capture and actual frame timestamps remain authoritative.
  - The existing Stop Capture command finalizes either workload with explicit finalizing/stopped/failed lifecycle and bounded read-only MCP evidence.
  - The existing Capture LabVIEW Launch command retains its launch guards and 12-fps behavior. No capture mutation is added to MCP.
- Verification: `npm test` covers host-free command registration, cadence validation, metadata, and frame arguments; a disposable Windows desktop proof is required before claiming live qualification.

### LBA-REQ-103: Obsidian-ready wiki generated from docs

- Status: Proven
- Area: Information for users / configuration management (ISO/IEC/IEEE 26514 delivery; ADR-0090)
- Statement: The system shall publish the repository wiki as an Obsidian vault generated
  from `docs/` by the shared repo-standards-review generator, in which every requirement
  page links its test.
- Rationale: The operator could not open the wiki in Obsidian (#64). Deriving the wiki
  from `docs/`, the governed source, keeps it current by construction, and the one shared
  generator gives the wiki the ecosystem standard's governed pages for the registry export.
- Acceptance Criteria:
  - `.repo-standards-review/wiki_generate.py`, vendored byte for byte from
    repo-standards-review and configured by `.wiki-generator.json`, builds the wiki from
    `docs/` only: `Home`, the specification pages, one page per requirement
    (`requirements/LBA-REQ-NNN`), test-plan item (`tests/T-NNN`) and ADR
    (`architecture/ADR-NNNN`), every other `docs/` page, the documentation images, the
    `.obsidian/app.json` vault setting, and `.wiki-profile.json`.
  - Every requirement page lists its RTM `TestID` as a wikilink to its test page. `Home`
    explains how to open the wiki as an Obsidian vault.
  - Links are alias-free `[[Page]]` wikilinks that Obsidian and the GitHub wiki read the
    same way; the `wiki-vault` gate fails on an aliased `[[a|b]]` wikilink in the generated
    wiki outside code. Links to other repository files and explicit `owner/repo#N` issue
    references become GitHub URLs. A bare `#N` stays text.
  - The generator fails closed on a wikilink that names no page, a page that is not
    indexed, a page over the size budget, and a requirement label outside the configured
    sections; a second run is byte-identical to the first.
  - `--out` writes only into an absent or empty directory, a previous output or a git
    clone, and refuses (exit 2, nothing written) the member root, its parents and an
    unrelated non-empty directory.
  - The `wiki-publish` workflow publishes every `develop` change to `docs/` and verifies
    the published wiki with `--check` against a fresh clone.
  - A relative link to a missing file, a missing image and a missing anchor in `docs/` are
    caught at the source by the Docs Link Check workflow (lychee with `--include-fragments`)
    on every pull request. Every wiki page must be indexed (the generator fails on one that
    is not); reachability by links is not checked.
  - Known reductions from the previous generator (ADR-0090): the vault plugin list
    (`core-plugins.json`) and graph colour groups (`graph.json`) are not written; a
    requirement page does not list its architecture view or decisions.
- Verification: The `wiki-vault` gate (`node experiments/verify-local-gates.mjs`, T-103)
  and the `wiki-publish` drift check.

### LBA-REQ-104: Fork wiki submissions are verified as data

- Status: Proven
- Area: Information for users / security (ADR-0091)
- Statement: The system shall verify a fork's wiki-submission issue against upstream's
  own test definitions, treating fork content strictly as data, and label it
  attested or not-attested, with a partner allow-list, held outside the repository, that rejects everything while unset or empty.
- Rationale: Forks publish their own wikis; only evidence that upstream re-verified
  without running fork code may be called attested (#112).
- Acceptance Criteria:
  - `scripts/wiki_submission.py` first authorizes the fork owner (listed in the allow-list
    held in an Actions secret) and the author (the owner or a public org member), with one
    undifferentiated failure outcome, then parses the body strictly, fetches evidence bytes at the
    pinned fork commit, enforces size caps, recomputes sha256 and checks test ids against
    upstream's test files.
  - The ingest workflow's verify job is read-only; its report job only labels and posts a
    fixed comment.
- Verification: `node test/wiki-submission.mjs` (T-104).

### LBA-REQ-105: Correlated capture of GPU samples, agent cues and clips

- Status: Planned
- Area: Capture / agentic infrastructure (ADR-0095)
- Statement: The system shall correlate a local capture's GPU samples, agent cues and screen frames on the capture's own time base and export the frames between two markers as a local clip, returning only metadata over MCP.
- Rationale: A local model that drives a workload needs the GPU load, its own cues and the
  screen between two instants on one clock. Screen frames are sensitive, so they stay on the
  machine that holds the capture (#134).
- Acceptance Criteria:
  - While a capture runs, a one-shot `nvidia-smi --query-gpu=timestamp,utilization.gpu,memory.used,power.draw`
    is sampled at the existing cadence (LBA-REQ-113 adds `temperature.gpu` and `memory.total`); the sample
    time is the `timestamp` column, not the arrival time.
    The index and name of every GPU are recorded once. Without nvidia-smi, or when no sample succeeds,
    the series is recorded unavailable with the reason, never as zeros. `[N/A]` values stay null.
  - The GPU series is persisted additively in `capture.json` (captures without it load unchanged),
    returned by `get_benchmark_series` for a given `runId`, and charted by the frame correlator.
  - `add_capture_marker` adds an `agent-cue` marker (label at most 80 characters) at an instant or a
    frame index through the same `resolveMarkerImageGrab` as a user click. After a capture, GPU memory
    rising more than 100 MiB above the first sample ("model load") and utilization rising through
    `gpuCueThresholdPct` (default 10%, "compute") each add one debounced cue; the measured
    utilization lag of the platform is recorded with the cue.
  - `export_capture_clip`, the Export Clip Between Markers command and the `captureClip` CLI encode the
    frames between two markers (default the latest two, counting exact twins once) or two frame indices, with an optional crop
    validated against the frame size, into `clips/clip-<from>-<to>.mp4` (H.264, yuv420p, even size)
    inside the capture, holding each frame for its real interval and capping the output at the real
    duration. The receipt lists both markers' instants, toleranceMs, deltaMs and admitted, the inclusive
    frame range, the frame rate, the SHA-256, the size and the duration. Markers of another capture, an
    end before the start, an empty range, a crop outside the frame and a missing ffmpeg are rejected.
  - The new MCP tools are not enabled by default for the Ollama bridge and return no pixels.
- Verification: `node test/correlated-capture.mjs`, `node test/extension-activation.mjs` and
  `node test/mcp-server.mjs` (T-105); a real nvidia-smi parse and a real ffmpeg clip on a LINUX
  workstation are recorded on the pull request. A Windows live capture remains to be proven.

### LBA-REQ-106: Local-model loop in one command

- Status: Planned
- Area: Capture / agentic infrastructure (ADR-0095)
- Statement: The system shall run one local-model loop without an editor: record a desktop or test-source capture in the extension's format with CPU/RAM and GPU samples, send a prompt to a local Ollama model through the MCP bridge, mark prompt sent, first token, response done and the GPU edges, export a clip around them, and print one metadata-only receipt.
- Rationale: The correlated capture of LBA-REQ-105 needs VS Code to start and stop. A local model on the
  machine that holds the screen (first a Windows 11 laptop with an NVIDIA GPU) is measured end to end only
  when one command starts the capture, prompts the model, cues the GPU rise and clips it (#134 slice 4).
- Acceptance Criteria:
  - `node out/mcp/localModelLoop.js` needs no VS Code. It writes `run-<uuid>/` under `--captures-dir`
    (default: the extension's globalStorage `captures` folder for the platform) with the extension's
    `capture-meta.json`, `active-capture-session.json`, `capture-status.json`, frame PNGs, `resources.jsonl`,
    `gpu.json`/`gpu.jsonl` and `capture.json` (frames[] index/tMs/image, samples, markers[] with imageGrab).
  - Frames come from the extension's ffmpeg arguments (gdigrab on Windows, x11grab on Xorg) or from
    `--source test` (lavfi testsrc in real time) at `--fps` (default 4); the CPU/RAM and GPU samplers run
    alongside.
  - After `--lead-ms` (default 2000) the prompt (and an optional `--image` PNG) goes to `--model` at
    `--ollama` through the MCP bridge with a streamed `/api/chat`; tools are offered only from the bridge's
    default allow-list plus `--allow-tool`, and only when the model reports the `tools` capability.
    "prompt sent", "first token" and "response done" are agent cues on the shared nearest-frame grab.
  - After `--tail-ms` (default 3000) everything stops, the automatic GPU cues are added, all markers are in
    time order, and the clip covers the earliest of prompt sent and the first GPU cue minus 1 s to response
    done plus 1 s inside `clips/`.
  - One JSON receipt goes to stdout and next to the clip: capture id, model name, digest and capabilities,
    per-cue instantMs, offset from prompt sent and imageGrab, GPU edges, first-token latency, clip SHA-256,
    size and duration, frame count, and GPU availability or the reason. It holds no pixels and at most 200
    characters of the answer.
  - Unreachable Ollama, a missing model, missing ffmpeg or a refused desktop are reported before a capture
    starts (exit 3); a capture without frames is marked failed (exit 4); a failed chat (exit 5) or clip
    (exit 6) still writes the receipt; missing nvidia-smi marks the GPU unavailable and the loop completes.
  - Reference mode (#139 slice 2): `--reference openwebui --endpoint <https url> --token-file <path>
    --reference-model <id>` first streams the same prompt through the Open WebUI chat-completions API
    (OpenAI-compatible SSE), with the cues "reference sent", "reference first token" and "reference done" on
    the same axis while the GPU sampler runs as the idle control, then runs the local phase. Both sides use
    temperature 0, `--seed` (default 42) and `--max-tokens` (default 256). The receipt adds one `comparison`
    block: first-token latency, total time, output count (tokens, or labelled chunks) and tokens/s per side,
    the GPU utilization and VRAM during the reference window, the local VRAM peak and the GPU edges. The
    token is read once from an owner-only, non-empty file and sent only as the `Authorization: Bearer`
    header. It never appears in argv, output, logs, the receipt or `capture.json`. The endpoint must be https
    (plain http only for 127.0.0.1 or localhost). Exit 7 is a failed reference run and 8 a reference
    timeout. Without these flags the loop is unchanged.
  - Like-for-like reference (#143): the reference preflight records `alias` (the `/api/models` entry has a
    non-empty `info.base_model_id`), `baseModelId`, `hasTools` and `hasDefaultFeatures` (booleans only, never
    tool or feature names) in the receipt and `comparison.referenceModel`; an alias prints one stderr warning
    naming the base id and `--reference-model <base>`, without changing the exit code. `--no-tools` sends the
    local model no `tools` key and records `toolsOffered: []`; with `--allow-tool` it is a usage error (exit
    2); without it the Ollama request is byte-for-byte unchanged. Both sides of `comparison` hold
    `promptTokens` (reference `usage.promptTokens`; local `prompt_eval_count` of the final turn),
    `firstTokenMs` (first token of any kind, thinking or reasoning included), `firstAnswerMs` (first content or
    tool-call token) and tokens/s over first token to done; the local side holds `thinkingChars`, the
    reference side `reasoningChars`. The cue "first token" means the first token of any kind; "answer started"
    and "reference answer started" mark the first answer token.
- Verification: `node test/local-model-loop.mjs` and `node test/local-model-loop-reference.mjs` (T-106,
  including a sentinel token grepped in every output and artifact of a full loop against a fake SSE server); a real loop with a local Ollama, nvidia-smi and
  ffmpeg on a LINUX workstation is recorded on the pull request. The Windows laptop run is to be proven.

### LBA-REQ-107: Frames keep their numeric order past frame 99,999

- Status: Proven
- Area: Actor / run-result (capture frame order)
- Statement: The system shall order a capture's frames by the number in `frame-<n>.png`, never by the file name.
- Rationale: Captures name frames `frame-%05d.png`. ffmpeg treats the width as a minimum, so after
  `frame-99999.png` (8,333.25 s at 12 fps) it writes `frame-100000.png`, and its image2 muxer has no wrap
  option. A text sort puts `frame-100000.png` between `frame-10000.png` and `frame-10001.png`: in a
  120,000-frame capture 110,000 frames get the wrong `index`, and the frames before the boundary get
  negative `tMs` (#1).
- Acceptance Criteria:
  - `frameFilesInSequence` (src/captureAssemble.ts) keeps only `frame-<n>.png` names and orders them by n,
    comparing digits without leading zeros so no length overflows; equal numbers fall back to the name.
  - `assembleCaptureFromDir` and the Wayland finalize step (which gives each frame, in order, the time ffmpeg
    listed for it) both use it.
  - A capture folder holding `frame-99998.png` to `frame-100001.png` assembles in that order with `index`
    0 to 3 and `tMs` 0, 1000, 2000, 3000.
  - A Wayland finalize whose recording decodes to `frame-99998.png` to `frame-100001.png`, listed at 0, 0.1,
    0.35 and 0.4 s, gives them those modification times in that order.
- Verification: `node test/extension-activation.mjs` (T-107). With the text sort restored, the same test
  fails with `frame-100000.png@0, frame-100001.png@1000, frame-99998.png@-2000, frame-99999.png@-1000`,
  and with the text sort restored in the Wayland finalize step frames 99,998 to 100,001 come out at
  `0.0, 50.0, -350.0, -250.0` ms after the first instead of 0, 100, 350 and 400 ms.

### LBA-REQ-108: Captures go to a configured drive that is checked first

- Status: Proven
- Area: Actor / run-result (capture storage)
- Statement: The extension shall write every capture's run folder under the configured capture storage root and refuse to start a capture when that root is missing, not writable or short of free space.
- Rationale: Allocated from LBA-SYS-REQ-001 and LBA-SYS-REQ-002 of the [SyRS](./syrs.md).
  Captures have been written under the extension's global storage, which is on the system
  drive. The operator records to a drive he chooses (#3 slice 1; the RAM ring and TDMS drain of
  the later #3 slices write to the same root). A drive that is unplugged, read-only or nearly full has to
  be reported before LabVIEW, ffmpeg or the resource sampler start, not discovered when frames stop.
- Acceptance Criteria:
  - `labviewBenchmarkActor.captureStorageRoot` is an absolute path; empty keeps today's
    `<globalStorage>/captures`, and a bare drive such as `D:` means that drive's root. A relative path, or a
    value that is not text (such as `null`), is refused with the setting's name, so a malformed setting never
    sends captures to the system drive; the MCP capture tools then get no capture root. On Windows the root
    must name its drive (`D:\lba-captures`) or a share (`\\server\share\lba-captures`): a rooted path without
    one (`\lba-captures`) is refused, because it would follow the current drive. These rules follow the
    host's real path rules.
  - Each run folder is `<root>/captures/run-<uuid>/` (the mprr VM capture uses `mprr-<ms>/` beside it).
    Open Benchmark Frame Correlator, Export Clip Between Markers and the MCP capture tools
    (`LBA_CAPTURE_ROOT`) read the same `captures` folder.
  - Before LabVIEW is resolved or any process starts (the mprr runner included),
    `preflightCaptureStorage` (src/captureStorage.ts) refuses when the configured root does not exist (it
    is never created, so an unplugged drive is reported), is not a directory, cannot take a new file (a file
    is created and removed, because `access(W_OK)` ignores Windows ACLs), or has fewer free bytes (`statfs`
    `bavail × bsize`) than `labviewBenchmarkActor.captureMinFreeGiB` × 2^30 (default 50). Only `ENOENT` counts
    as missing: any other failure to read the root (such as `EACCES`) is reported as "cannot be checked" with
    its code. 0 turns only the space check off: the free space is then read for the log if the drive can
    report it, and a drive that cannot is still admitted. The error names the path and both numbers, no run
    folder is created and no process starts.
  - The default global storage is still created on first use, as before.
- Verification: `node test/extension-activation.mjs` and `node test/mcp-server.mjs` (T-108). Fifteen
  mutants each fail a check: ignoring the setting, skipping the space check, creating a missing configured
  root, writing the run folder to global storage, reading the latest clip from global storage, dropping the
  guard from Capture Desktop, moving the guard after LabVIEW is resolved, reading a non-text setting as
  empty, requiring the free-space query when the minimum is 0, reading every failed `stat` as missing,
  reporting an unreadable root as missing, accepting a Windows root without a drive, dropping the guard
  from the mprr capture, starting the mprr runner after a refusal, and writing the mprr trend to global
  storage.

### LBA-REQ-109: Captures stream through a RAM ring before the drive

- Status: Proven
- Area: Actor / run-result (capture storage)
- Statement: The extension shall stream every desktop and LabVIEW-launch capture through a fixed-size RAM ring before its frames reach the capture storage root, keeping every frame's time (LBA-REQ-117) even when the drive falls behind.
- Rationale: Allocated from LBA-SYS-REQ-003 and LBA-SYS-REQ-004 of the [SyRS](./syrs.md).
  ffmpeg wrote each frame straight to the drive, so a drive that stalls (a USB drive at `D:`,
  antivirus, a full write cache) stalled ffmpeg and the frame times with it. The mprr design (ADR-0005,
  `experiments/mprr-ring`) puts frames in RAM first: one ring of long packets holds the bytes, and a short
  packet per frame holds its index and time, so timing survives even when bytes cannot. This is #3 slice 2;
  slice 3 drains the same ring into TDMS. The mprr contract pinned by ADR-0086 governs the `capture.json`
  record and its dual-packet receipt; its ring constants and 24-byte binary short packet belong to mprr's
  timing ring, not to this one, which `captureRingMiB` and the RAM check size and whose short packets are
  JSON lines.
- Acceptance Criteria:
  - Capture Desktop and Capture LabVIEW Launch (Windows and X11) run ffmpeg with
    `-f image2pipe -c:v png pipe:1` (`ffmpegPipeCaptureArgsForPlatform`, src/capturePlatform.ts), so frames
    arrive on its stdout; its stderr is read too, so it cannot fill and stall ffmpeg. The GNOME Wayland
    screencast path is unchanged.
  - `labviewBenchmarkActor.captureRingMiB` (whole MiB, 16 through 8192, default 256) sizes one buffer,
    allocated and zero-filled when the capture starts. After the storage check of LBA-REQ-108 and before
    LabVIEW or any process starts, the capture is refused with both numbers when `os.freemem()` is less than
    twice the ring (the ring plus the same again as headroom), or when the setting is out of range; no run
    folder is created and no process starts.
  - `PngStreamSplitter` cuts the stream into frames by walking PNG chunk lengths to `IEND`, whatever the
    read sizes, so an `IEND` inside another chunk's data does not end a frame. A stream that stops being PNG
    (a bad signature or chunk length) stops the ring taking frames: the whole frames before the bad bytes,
    even in the same read, are kept and written, and stop fails with the number of frames taken.
  - Each frame is copied once into the ring and gets a short packet: `frameIndex`, `file`
    (`frame-%05d.png`), `timingTicks64` (100 ns ticks of a monotonic clock at the arrival of the frame's
    last byte, which orders the frames and times the drain) and `epochMs` (the frame's time: when ffmpeg
    grabbed it, per LBA-REQ-117, or else its arrival on that clock, anchored to the wall clock at start). A
    stream's header carries its first frame's time as `firstEpochMs`.
  - A drain writes the oldest frame from the ring (a view; one more copy only when the frame wraps the end
    of the ring) to `<file>.tmp`, sets its mtime to `epochMs` and renames it, so frame assembly reads each
    frame's time from its file. The frame's ring bytes are released only after that write succeeds. A wrap copy that
    finds no RAM fails the drain like a failed write: it is reported once, and Stop says why and how many frames
    held in RAM were not written.
  - A frame that does not fit in the free part of the ring is deferred: its bytes are dropped, its short
    packet stays in `frames.jsonl` with `"file": null, "deferred": "ring-full"`, and numbering goes on, so
    the gap is ordered by LBA-REQ-107. Assembly keeps every frame after the gap at its time, and a
    clip across the gap shows the frame before it until the next frame's time.
  - `capture.json` still lists one frame per PNG, with `index` its position, but its dual-packet receipt
    (`dualPacket`) covers every short packet in `frames.jsonl`, in frame order: a frame whose packet has
    `"file": null` is a `missing-long-payload`, so the receipt says `authoritative: false` and
    `degraded-long-deferred` instead of claiming every frame arrived.
  - Each short packet is appended to `frames.jsonl` in frame order as soon as its frame is written or
    deferred, so the file grows during the capture and RAM holds only the packets that wait behind a frame
    still being written. At most `captureMetadataBudget` packets (one per 4 KiB of ring, at least 16384)
    may wait, counting those in an append to `frames.jsonl` that has not completed; when the drive falls that far behind, the ring stops taking frames, the frames already in RAM
    are still written, and stop fails saying so.
  - Stop asks the recorder to quit and waits for it to close, so every byte it wrote to its stdout is in the
    ring. A recorder still open after 4 s is killed, and after 4 s more killed with `SIGKILL`; one still open
    after that fails stop, after the frames already in the ring are written, saying the last frames may be
    missing. A recorder that Stop had to kill fails stop the same way, saying the frames it had not sent yet
    are missing. An ffmpeg that ends any other way but by quitting with exit code 0 when asked (a nonzero exit
    code or a signal after Stop asked) fails stop too, with its exit code or signal; for ffmpeg both
    failures give the last lines of its stderr. A recorder that exited before Stop was reported when it
    exited, and Stop assembles the frames it sent (LBA-REQ-116). When the ring fails too, stop names both causes. Output that
    ends inside a frame, with bytes after the last whole PNG when the recorder has closed, fails stop as well,
    naming those bytes and that frame's number, so a cut-off last frame is never assembled as a whole capture;
    a stream the ring has already refused names only that refusal.
  - Stop then waits until the drain has written every frame in the ring, finishes `frames.jsonl` (one short
    packet per frame) and writes `ring.json` (schema `labview-benchmark-actor/capture-ring@1`, ring size, peak
    use, frames received, written, deferred and lost, bytes written, truncated tail bytes, drain MB/s and the
    slowest frame write). A drive write that fails is shown once while capturing, and stop fails with the
    number of frames written and the number left in RAM.
- Verification: `node test/extension-activation.mjs`, `node test/branch-coverage.mjs` and
  `node experiments/mprr-capture-ring/verify-launch-capture.mjs` (T-109). Thirty-six mutants each fail a check: releasing
  a frame's bytes before its write, not rolling back a deferred frame, not stamping the mtime, stopping
  without waiting for the drain, not copying the wrapped part of a frame, skipping the RAM admission, not
  finishing the ring at stop, leaving ffmpeg writing files, dropping the frames before a bad byte, letting a
  bad stream stop the drain, writing `frames.jsonl` only at stop, dropping the metadata budget, not waiting
  after a kill, never sending `SIGKILL`, stopping without waiting for the recorder to close, not counting an
  append under way, ignoring ffmpeg's exit, dropping its stderr, letting a recorder that Stop killed pass,
  reporting that kill as an exit in `recorderExitFailure` or in Stop, dropping a killed ffmpeg's stderr,
  checking the GNOME Shell recorder's exit code, letting output that ends inside a frame pass, also reporting
  a stream refused inside a frame as cut off, naming the frame before the cut one,
  assembling only the frames before a gap, timing a clip by the frame rate instead of the frames' times, and,
  in the dual-packet receipt, leaving out the frames without a PNG, reading none from `frames.jsonl`,
  counting written frames or frame 0 from it, numbering by frame number instead of position, not sorting,
  and counting a frame twice or as both written and missing.

### LBA-REQ-110: Captures write one frame per second as TDMS for Measurement Data Viewer

- Status: Proven
- Area: Actor / run-result (capture storage)
- Statement: The extension shall write the first frame of each second of every desktop and LabVIEW-launch capture from the RAM ring into a TDMS image series in the run folder, in the wei05 layout, without ever slowing the ring or the PNG capture.
- Rationale: Allocated from LBA-SYS-REQ-004, LBA-SYS-REQ-005, LBA-SYS-REQ-006 and LBA-SYS-REQ-008 of
  the [SyRS](./syrs.md). The operator reviews captures as TDMS in Measurement Data Viewer (VS Code extension
  `wovalab.tdms-viewer`, 0.6.0), the canonical human review tool for wei05 TDMS. wei05 `build` could only
  convert a capture after it ended; this is #3 slice 3, which drains the slice-2 RAM ring into TDMS while the
  capture runs, on the drive set by LBA-REQ-108. A frame is stored uncompressed at 4 bytes per pixel
  (49,766,570 bytes per segment at 5760x2160, about 180 GB per hour at one frame per second), and decoding one
  takes a noticeable time (about 176 ms for a synthetic 5760x2160 RGBA frame), so the work runs on a worker
  thread and is dropped, not queued, when it falls behind. Frames reach TDMS from RAM: the ring holds every
  frame until its PNG is written, and only the selected frame is copied once more for the worker.
- Acceptance Criteria:
  - `labviewBenchmarkActor.captureTdms` (boolean, default true) turns TDMS on for Capture Desktop and Capture
    LabVIEW Launch on Windows and X11; GNOME Wayland recordings have no ring and no TDMS. When it is on, the
    RAM admission of LBA-REQ-109 also keeps 256 MiB (`TDMS_RAM_RESERVE_BYTES`) for the worker's decoded frame
    and its queued PNG copies, and the refusal names that reserve and the setting that turns it off. The
    frames on their way to the worker never need more than that reserve (`tdmsFrameRamBytes`: two PNG copies,
    the inflated rows, the XRGB words unless the frame is RGBA, and one read-back chunk): a frame that would
    pass it is skipped and counted, and a frame that alone needs more stops TDMS (`TDMS_RAM`).
  - After the ring has written a frame's PNG, `CaptureTdmsSink` keeps it when it is the first frame of a new
    second of `epochMs` (wei05 FrameSelector) and copies its bytes for the worker (`src/tdmsWorker.ts`). A
    selected frame whose bytes cannot be copied (no RAM for the copy) or posted to the worker is counted as not
    written, frees its place among those waiting and its share of the reserve, and stops TDMS (`TDMS_OFFER`);
    the ring never sees the failure. At
    most `TDMS_MAX_IN_FLIGHT` (2) frames wait for the worker; a frame chosen while it is busy is counted as
    skipped and the next frame of the same second is tried. The ring releases its bytes as before, so TDMS
    never holds a ring slot. While the bytes that wait for the drive fill at least `TDMS_BACKLOG_LIMIT` (25%)
    of the ring, not counting the frame just written, the sink skips the frames offered and sets a flag it
    shares with the worker. The ring has the sink check its backlog again as frames arrive and as each one
    reaches the drive, so the flag follows the backlog between offered frames; finishing clears it for good.
    While the flag is set, the worker waits, woken as soon as it clears and checking it again at least once a
    second (`TDMS_BACKLOG_WAIT_MS`), before each write of at most 4 MiB (`TDMS_IO_CHUNK_BYTES`) and before each
    fsync, so its drive traffic gives way to the PNG frames.
  - The worker decodes 8-bit gray, gray with alpha, RGB and RGBA PNGs with standard compression and filters
    and no interlace into XRGB words, and `TdmsSeriesWriter` appends each as one segment holding channel
    `/'Images'/'Frame_<CaptureMs>'` (u32 values, property `NI_ChannelName`) to `images-00001.tdms` and its
    `.tdms_index` in the frame's stream folder under `tdms/` (LBA-REQ-111), byte for byte as wei05 `build`
    writes them (wei05 is private, so `test/fixtures/tdms/wei05-golden` keeps what `build` wrote for synthetic
    frames), and rolls over to the next split before one would pass 4,294,967,295 bytes. A frame that would
    pass that cap in a split of its own (with the stream header, LBA-REQ-111) is refused before a split is
    opened or rolled over, naming its size and the cap. The stream's
    `index.json` lists each frame's capture time, split, byte offset,
    length, width, height, PNG and pixel SHA-256 and each split's size and SHA-256, as wei05 `pull` reads it.
  - Before each frame, the writer refuses one that would leave less free space than
    `labviewBenchmarkActor.captureMinFreeGiB`, counting the segment, its index entry, the frame's journal line
    and, for a split about to open, the stream header in both files. The journal line that closes a split and
    the `index.json` written at finish come out of that reserve. A frame that waited for the PNG frames before
    a write chunk or an fsync has the free space checked again against what it has left to write, since the PNG
    frames may have used the drive meanwhile, and is rolled back as `TDMS_LOW_SPACE` when that no longer fits.
    Just before its journal line is written, every frame has the free space checked once more against that
    line, as the fsyncs and the read-back can take long enough for the PNG frames to use the space it was
    checked against, and is cut back as `TDMS_LOW_SPACE` when the line no longer fits. A frame counts only after the segment and its index entry are
    fsynced and its pixels are read back and match their SHA-256 (a mismatch is `TDMS_VERIFY`). A write, fsync
    or read-back that fails truncates both files back to the last whole segment, trying each file on its own.
    A split that cannot be cut back is torn: it takes no more frames, it and its frames stay out of
    `index.json`, it is removed at finish, and the next split takes its number. A split with no frames is
    removed. The read-back uses a chunk allocated for that frame, so a writer holds no buffer between frames,
    and waits for the PNG frames before each chunk it reads, as it does before each write chunk and before the
    frame's journal line. A split header that cannot be written closes and removes both new files, each step
    tried on its own, and the error names every step that failed too. The writer creates each split, its
    `.tdms_index` and the journal itself, exclusively: a file or a link already at one of those names fails
    the frame (`EEXIST`), is never written through, truncated or removed, and only files the writer created
    are removed. A writer that met such a file before it journaled a frame publishes nothing: its finish
    fails without writing `index.json`, naming the file, so a series already in the folder keeps its
    `index.json` or its journal. A series folder that already holds a file or a link at `index.json` (another
    series was published there) is refused when its writer is made (`TDMS_VERIFY`), before any file is created
    in it: no frame goes into it and it is left as it is, since a journal written beside that `index.json` would
    have recovery rebuild a series in its place, and a writer that committed no frame would leave Stop and
    recovery to report that series as this one's. A folder at `index.json` holds no series and is not refused:
    the frames are journaled, and finish, which cannot rename `index.json` over a folder (`EISDIR` or
    `EPERM`), fails with the journal kept, so the series is reported unpublished. A writer that committed no frame for another reason (its first frame failed
    the split cap or the free-space check before any file was opened, or its journal line could not be written
    whole, or it was given none) writes no `index.json` either: its finish returns an empty series, so it
    neither replaces another series' `index.json` nor hides that series' journal from recovery, and removes
    a journal it created, which holds no whole line.
    A split with frames that closes is recorded even when closing it or its index fails, since each of its
    frames was fsynced and read back: both files are closed on their own, a rollover whose close fails
    refuses the frame that rolled over (TDMS stops), and a close that fails at finish is reported, saying
    that the split stays in `index.json` because its frames were synced and read back. A split left out
    (torn, or holding no frame) whose close fails is reported the same way, saying that the split is left
    out, and a torn split whose close fails refuses the next frame, as a rollover does; each refusal names the
    series folder, as every stream's splits have the same names, and the Output channel prints each report as
    the writer words it.
  - Once a frame counts, the writer appends its `index.json` entry and the lengths of both files as a line of
    `index.journal.jsonl` in the series folder, and a frame whose line cannot be written is rolled back like a
    failed write; a split that closes adds its `index.json` entry. Finish writes `index.json`, then removes the
    journal. Just before `index.json` is renamed into place, finish checks with `lstat` that each split it lists
    and that split's `.tdms_index` are still the files the writer created (the device and inode each had then):
    a split or index moved, removed or replaced since, a closed split after rollover included, fails finish
    (`TDMS_VERIFY`, naming the file) without writing `index.json`, and the journal stays, so the series is
    listed unpublished and recovery decides what it holds. `index.json` is always written whole to a new file created in the series folder (never through a
    link), synced and renamed over `index.json`, so an `index.json` that is a hard or symbolic link is replaced
    and the file it names is never written, and a write that fails leaves `index.json` as it was and removes its
    temporary file; when `index.json` cannot be written, the journal stays for a later recovery and Stop lists the
    stream's folder and error in `tdms.json` (`unpublished`, also when TDMS had already stopped) and the
    Output channel. A series whose worker died is recovered (`recoverTdmsSeries`) from its journal when the
    journal is there, even beside a whole `index.json` (one published before its writer or recovery could
    remove the journal, or another series'), which is then neither read nor taken, only replaced by the series
    rebuilt; a folder at `index.json`, which can be neither read nor replaced, fails that recovery (`EISDIR`)
    before any file is changed, whether or not the folder's listing named it (one made at the name after the
    listing fails the same way). With no journal, no frame was journaled since the series was published, and a
    whole `index.json` of the series' own is returned as it is; an `index.json` is the series' own only when it is a regular file with one
    link, read without following a link through a handle checked to be the file checked, so a hard or
    symbolic link (to another series' `index.json`) or a file replaced while it is opened is not taken, nor
    is one with a frame or split entry that lacks a field of the journal's records (below), nor one with a
    frame outside the splits it lists (its split not listed, or its bytes ending past that split's size),
    nor one with a split whose path is not exactly a split name joined to the series folder, as the writer
    and recovery write it (copied from another series' folder, relative, in a folder below it, reached
    through `..`, or not named as the writer names a split).
    The journal is
    read the same way, and one that is not the series' own fails recovery (`TDMS_VERIFY`) with every file
    kept, since it could list another series' frames; with no journal, an `index.json` that is not taken
    fails recovery (`TDMS_VERIFY`) too and is left as it is, not replaced by an empty series. The reader tells
    a missing `index.json` from one it does not take, so this holds for one put there after the folder was
    listed; with neither file there, recovery returns an empty series and writes nothing. The
    replay stops at the first line that is not a whole JSON record of exactly one known kind, a frame or a
    split, with every field of that kind (a frame's split, PNG and pixel SHA-256, capture time, size, offsets and
    length and both file lengths, the split's ending exactly where the frame's pixels end; a split's path, times, size and SHA-256), and at a line longer than 1 MiB
    (`TDMS_JOURNAL_MAX_RECORD_BYTES`, several times the longest the writer writes), whole or not, before it
    is held;
    a split number taken again drops the frames journaled for the earlier file; a closed split is kept only at
    its journaled size, when every frame journaled in it ends within that size (where each split's frames
    end is gathered once after the replay, so the check does not grow with frames times splits), with its
    `.tdms_index` at the
    length journaled for its last frame; an open split is kept only when both files are at least their journaled length and
    each frame's pixels read back with their journaled SHA-256, and when its index holds a whole entry for each
    segment in the split's journaled length, in order (a `TDSh` lead-in with the segment's fields, then the
    segment's metadata), ending exactly at the index's journaled length (one that ends inside an entry or past
    the last is left out with its frames), and is then cut back to its last journaled
    frame. `index.json` is written, and only once it is in place are the split files the journal names that
    are not kept and the temporary `index.json` files an earlier write of this process left removed, then
    the journal (a split file the journal does not name, which the writer may never have created, and
    another process's temporary file are not proven the series' own and stay). The journal is removed only
    when recovery read it, and only while its name still leads to the file replayed (its device and inode):
    a journal put at its name since fails recovery (`TDMS_VERIFY`) and is left as it is, so the series is
    listed unpublished. A stop or a failed removal ends that
    clean-up, and the recovered series is still returned (a later recovery replays the journal kept and
    publishes the same series), while a folder replaced meanwhile (below) fails recovery even then.
    Only a split
    file that is missing, of another size or that fails these checks is left out: any other failure to read the
    journal, `index.json` or a split, or to change a file (EIO, EACCES), before `index.json` is in place fails
    recovery and leaves the files for
    a later one, and an `index.json` that cannot be read is never taken for a missing one. Recovery touches and
    publishes only files in the series folder, whatever folder the journal names: a record's split is taken by
    the name it ends in, read with either platform's separators (a series journaled on Windows is recovered on
    Linux and the other way round), and the replay also stops at a record naming no split of the writer's.
    The `tdms` folder and each stream's folder are created, then checked with `lstat` to be folders of their
    own, since `mkdir` accepts a symbolic link or junction already at the name: a link or junction (even to a
    folder), or a file, stops TDMS at the first frame (`TDMS_VERIFY`) and nothing is written through it.
    Each keeps the identity `lstat` gave it (device and inode), and a folder moved away and replaced since,
    by another folder, a link or a junction at its name or a parent's, stops TDMS (`TDMS_VERIFY`): the `tdms`
    folder is checked again before and after each stream's folder is made in it, and a series folder and the
    `tdms` folder it is in before and after each file is created in it, before `index.json` is published
    (before its temporary file is created, after it is opened, before it is renamed into place and before it
    is removed) and before any file is removed from it: a `tdms` folder moved away and replaced by a junction
    to it still leads to the series folder, which `lstat` finds unchanged through it, so the `tdms` folder's
    own check is what refuses it. Through a folder replaced, nothing is written, published or removed, at most
    an empty file or folder is made, and a file created there is closed unwritten. A folder found replaced once
    `index.json` is in place, when the journal is to be removed, leaves no series at its name: the writer fails
    its finish (`TDMS_VERIFY`), so the series is listed unpublished, as recovery does. A file the writer created
    is removed only while its name still leads to it (the device and inode it had when it was created): a file
    put at its name since is left as it is, and the failure to remove the writer's says so.
    Recovery checks the series folder and the `tdms` folder it is in the same way before it reads anything,
    and fails (`TDMS_VERIFY`) on a link, a junction or a file. It keeps both folders' identity and checks both
    again before each change it makes (each cut, the temporary `index.json`'s creation and its rename into
    place, each removal, and the removal of that temporary file after a failed write), and once the temporary
    file is open, before it is written: one moved away and
    replaced since, by another folder, a link or a junction, fails recovery (`TDMS_VERIFY`), and nothing more
    is changed there, the temporary file and the journal included, also once `index.json` is in place.
    Split files are checked with `lstat`, never through a link, and an open split and its index are read back
    and cut through handles on the files checked (opened without following a link where the platform can, and
    checked to be the file seen): a split file that is a link or has another name is left out with its frames,
    and only its name in the series folder is removed, never the file it names. A read that returns fewer
    bytes than asked for is followed by more reads, each after a stop check, until the bytes are there or a
    read returns none, so a short read is never taken for the end of a split or its index. `index.json` and the journal
    are read 64 KiB at a time (`TDMS_TEXT_CHUNK_BYTES`), and each journal line is replayed as the chunk that
    ends it is read, so the journal is never held whole and is read no further than its first line that is
    not a record. Recovery checks whether it was
    stopped before each read (the checks of the series folder and the `tdms` folder, listing the folder, the
    check, open, check of the opened file and each chunk read of `index.json` and of the journal, the `lstat`
    of `index.json` beside a journal, each `lstat`, open, check of an opened split and read-back chunk, and each
    block of an open split and its index read to check the index's entries) and
    before each check of the two folders ahead of a change and each cut, removal and write (the temporary
    `index.json`'s open, write, fsync and rename included), and
    after every 1,024 journal records it replays (`TDMS_REPLAY_BATCH`), once it has let timers run, so that a
    day-long journal neither blocks the extension host nor outlives the deadline. A stopped recovery reads
    no further and leaves the journal for a later one.
  - The first frame TDMS cannot take, a full drive or a worker that dies stops TDMS once, with a warning that
    the PNG capture goes on; the capture itself is unaffected. TDMS writes at most 32 streams in a capture
    (`TDMS_MAX_STREAMS`), as each keeps its split, its index and its journal open until Stop: a frame of a
    33rd stream stops TDMS (`TDMS_STREAMS`) before any file of it is created, and the series already written
    are still published. A recorder that cannot start, whether `spawn`
    throws or ffmpeg emits `error` (a missing ffmpeg), still finishes the worker and replaces the run's
    capturing beacon with a failed one (`capture-status.json`), and a worker that cannot start warns and leaves
    the PNG capture as it is. A step that fails after the recorder started (the resource sampler, whose `spawn`
    throws or which emits `error` before it starts, the GPU sampler or the status bar item) stops the recorder, finishes the ring and the worker with every frame it sent and fails
    the start the same way, so no capture is left running that Stop cannot reach. A GPU sampler that cannot
    write `gpu.json` when it starts is logged in the Output channel and the capture goes on without GPU
    samples. An `error` the resource
    sampler emits later, one a LabVIEW that cannot be run emits after `spawn` returns, and an `EPIPE` on
    ffmpeg's stdin when Stop asks an ffmpeg that stopped reading to quit are logged in the Output channel and
    never end the extension host; Stop then waits for ffmpeg to close as before. A second Capture command while one is starting or running is refused with a
    warning, so two captures never share the ring's RAM or a TDMS worker; so is a Capture while the last one
    is still stopping, with a warning of its own, and a second Stop then says the capture is already stopping.
    A Stop while the capture is starting says so and stops the capture as soon as it has started, without
    offering a Stop for it.
  - Stop finishes TDMS after the ring (also when the ring fails, and also when the GPU series cannot be
    finished, which is a warning) and writes `tdms.json` (schema
    `labview-benchmark-actor/capture-tdms@1`: frames offered, selected, written, skipped while busy, skipped
    while PNG frames waited for the drive, skipped to stay within its RAM and not written, splits, bytes,
    first and last capture time, slowest decode and write, each stream in stream order with the frames, bytes,
    first and last capture time and first split its `index.json` holds, the streams whose `index.json` could not
    be written or recovered with their error, the streams whose last split failed to close at Stop with their
    error (`closeFailures`, also when TDMS had already stopped for another reason; each such split stays in
    its `index.json`), and why and with which code TDMS stopped, or
    null). The frames written, bytes, splits and capture times are those the streams' `index.json` files hold.
    A finish the worker cannot complete stops TDMS with its first failure, as `TDMS_VERIFY` when that is a
    check that failed (a series or `tdms` folder replaced while `index.json` was published, say) and as
    `TDMS_FINISH` otherwise. A split whose close failed at finish failed before its series could be published,
    so when both fail, the close failure (with its folder) is the reason and the series is still listed
    unpublished.
    A finish that cannot be posted to the worker fails like one the worker cannot complete (`TDMS_FINISH`,
    `the TDMS worker could not be told to finish:` and why): the worker is still closed, the frames it held
    are counted not written and `tdms.json` is written. Such a worker never wrote its `index.json` files: once
    its shutdown confirms that it exited, the series it journaled are recovered as for a worker that died.
    When the worker dies, Stop recovers the series of every stream it was handed a frame of (a frame whose post
    to the worker failed does not count, so a folder of that stream's name left by an earlier capture is not
    recovered as this capture's) from their journals, once
    the worker's shutdown confirms that it exited. A post that succeeded proves neither that the worker wrote a
    frame there nor that the folder is this capture's, so each capture also names itself to the worker with a
    random token: a writer that created its journal (and so met no earlier series' split, index or journal
    there) creates `index.owner.json` beside it (`{"Capture": token}`, created new and synced) before its first
    frame line, and a writer that cannot write it refuses the frame and removes the file. The file stays after
    finish and recovery. Stop reads or recovers a stream's series only when that file, read as `index.json` is
    (never through a link), names this capture: a series an earlier capture left, which the worker refused before
    it died, is left as it is with its journal and is neither counted nor listed. A series of this capture whose recovery fails is listed in `unpublished`
    (`recovery failed:` and why) with its journal kept, unless its folder is missing or the deadline stopped it.
    Nothing is read or recovered through a `tdms` or stream folder that is a symbolic link, a junction or a file:
    when recovering, such a `tdms` folder is listed in `unpublished` and such a stream folder fails its
    recovery; otherwise the series behind it is left out. The worker has 120 s to finish and exit: Stop waits for its
    shutdown only until then, also after a reply. A worker that has not finished, or whose shutdown has not
    confirmed that it exited, within 120 s is given up on: Stop does not wait for it to close, its later
    replies change nothing, and only the `index.json` files it has published count, while the other series
    and their journals are left as they are. Reading or recovering the series also stops after 120 s: no
    other stream is started then, and a recovery under way stops before its next read or change, as does a read of a published
    `index.json` before its next check, open or read. `tdms.json`
    is written without blocking the extension host within the same deadline, whole to a new file synced and
    renamed over it, so a hard or symbolic link at its name is replaced and the file it names is never written,
    and a failed write removes the new file (`TDMS_SUMMARY` when
    it is not, and a `tdms.json` that cannot be written is named in the Output channel also when TDMS had
    already stopped for another reason), so Stop waits at most 240 s for TDMS. These deadlines run on a monotonic clock, so a wall clock set
    back while Stop waits does not extend them. The Output channel gives the counts and, for each stream
    with a frame, the path of the first split its `index.json` lists, to open in Measurement Data Viewer; it
    names each series left unpublished (any journal there is left in place for recovery) and each close failure
    other than the one that stopped TDMS. A close failure that stops TDMS is the reason with its series folder,
    so the Output names its stream, and another stream's close failure with the same text is still listed.
- Verification: `node test/capture-tdms.mjs` and `node test/extension-activation.mjs` (T-110). Three hundred and
  twenty-five mutants each fail a check: ignoring the IHDR compression and filter methods, the first-row Paeth filter, the
  free-space margin, the index truncation, selecting every frame instead of one per second, the in-flight
  limit, losing queued frames at finish, losing them on a worker crash, the worker's stop reason, the ring
  tap, the RAM reserve, the setting, and finishing TDMS when the recorder cannot start; and, from the PR #7
  review, leaving the index entry or the header's index copy out of the free-space check, giving up on the
  index truncation after the split's fails, keeping a torn split's frames, not renumbering after a removed
  split, writing on into a torn split, dropping the torn-split message, skipping the read-back, either fsync,
  the pace before the fsyncs or between chunks, the write chunks, the worker's pace or its sleep between
  re-checks, sorting the
  streams, counting split bytes instead of frame bytes, waiting for a close after the deadline, taking replies
  or a crash after close, the RAM stop, the RAM skip, never freeing a frame's RAM, the backlog skip, its 25%
  limit taken as exclusive, the flag, its wake-up, clearing it at finish, the reconciliation with what
  `index.json` holds, counting the frame just written as backlog, the wait for ffmpeg to spawn, the guard
  around starting TDMS, the backlog wiring and its Output count; and, from its third round, a single wait
  instead of waiting until the backlog clears, not recovering a dead worker's series, recovering after the
  deadline, bounds from a stream with no frame, waiting again while finishing, a writer that keeps its
  read-back buffer, not journaling a frame, keeping the frames of a split number taken again, keeping a
  closed split of another size, an index shorter than journaled, frames whose pixels do not read back, a
  record of no known kind, reading a last line without its newline, changing a file after recovery is
  stopped, keeping the split files left out, keeping the journal,
  touching the folder the journal names, listing splits in journal order, the ring not reporting its
  backlog as frames arrive or as they leave it, a listener error stopping the ring, a second Capture while
  one starts, the starting guard never cleared, no failed beacon, and the ring's backlog wiring; and, from its
  fourth round, leaving the frame's journal line out of the free-space check, the pace before the index
  fsync, taking a closed split that cannot be read for a missing one, leaving out an open split for any
  error, failing recovery on an open split that does not read back or is missing, taking an `index.json` or
  a journal that cannot be read for a missing or empty one, publishing the frame or split paths the journal
  names instead of where the series is, a change with no stop check before it or one check for all of them,
  cutting a split or its index, removing a stray, writing `index.json` or removing the journal without its
  stop check, naming `images-00001.tdms` instead of the first split kept in `tdms.json` or the Output,
  writing `tdms.json` past the deadline, a Capture while the last one stops, the stopping guard never set or
  never cleared, and a second Stop's message; and, from its fifth round, recovering a dead worker whose
  shutdown never ends or fails, no free-space check
  after a wait, checking a frame's full size after a wait instead of what it has left, the worker not saying
  it waited, closing a split's index only when the split's close succeeds, dropping a split whose close
  fails, ignoring a close failure at rollover or at finish (in the writer or in the worker), keeping a closed
  split whose index is not at its journaled length, and a `stat`, read-back open or read-back chunk with no
  stop check before it or no stop handed to the read-back; and, from its sixth round, no free-space check
  before the journal line or one checked as a new frame, an unpaced journal line or read-back, a paced split
  line, closing a failed split header's file outside its own step or dropping the cleanup failures from the
  error, removing the journal or dropping the error when `index.json` cannot be written, listing the folder,
  reading `index.json` or reading the journal with no stop check before it, replaying a record that is not
  checked, a frame line without its pixel SHA-256, a whole byte length or the index length, a split line
  without its SHA-256, the worker not listing a stream it could not publish or listing it only while TDMS
  runs, the sink dropping that list, the Output not naming it, a GPU series that cannot be finished failing
  Stop, and dropping its warning; and, from its seventh round, reading split names with POSIX separators
  only, replaying a record that names a file that is not a split or replaying past one, taking a split file
  with another name or a closed split that is not the series' own, following a link to a closed or an open
  split, keeping an open split replaced while it was opened, no stop check before opening a split, not
  listing a series whose recovery failed or listing one with no folder or one
  only read, the sink dropping that list, a start that fails after the recorder started not being caught,
  not stopping the recorder, not finishing the ring or not failing the start then, and not finishing TDMS
  when a start fails; and, from its eighth round, Stop's deadlines on the wall clock, no listener for an
  `EPIPE` on ffmpeg's stdin or for a LabVIEW launch `error`, not waiting for the resource sampler to start,
  and letting its start `error` pass; and, from its ninth round, writing `index.json` in place at finish or
  in recovery, keeping the temporary file after a failed write at finish or in recovery, keeping a temporary
  file an earlier write left, renaming `index.json` into place without its stop check, no stop check before
  checking an opened split, keeping a `tdms.json` failure only as the reason TDMS stopped or not naming it in
  the Output, an unhandled failure to write `gpu.json` at start, losing a Stop asked for while starting, not
  recording it or not honouring it, and offering a Stop for a capture already asked to stop; and, from its
  tenth round, opening a split, its index or the journal through a file already at its name, removing an
  index file the writer did not create, taking a folder at `index.json` for a missing one, reading `index.json` by its path or through a handle not checked to
  be the file checked, reading it with no stop check before its check, open, handle check or read, writing or
  syncing the temporary `index.json` with no stop check before it, removing split files before `index.json`
  is in place, failing a recovery whose `index.json` is in place when its clean-up fails, writing `tdms.json`
  in place or keeping its new file after a failed write, throwing a frame that cannot be copied or posted to
  the ring, keeping its place or not counting it, and copying a frame that wraps the ring outside the drain's
  failure handling; and, from its eleventh round, publishing `index.json` after meeting a file at a split's,
  index's or journal's name before a frame was journaled, not recording that file or the journal's
  creation, reading the journal by its path, taking one that is not the series' own for a missing one,
  removing a split file the journal does not name or one kept, removing another process's temporary
  `index.json`, letting a finish that cannot be posted to the worker throw, reading a published
  `index.json` with no stop at the deadline, not checking that a frame fits an empty split, checking it
  without the stream header or as exclusive, and taking an `index.json` whose frame or split entries are
  not whole; and, from its twelfth round, writing an empty `index.json` for a writer that committed no frame,
  creating a series or `tdms` folder, or recovering a series, without checking that it is a folder of its own,
  following a link in either check or no stop check before it, Stop not checking the `tdms` or a stream
  folder, not naming a linked `tdms` folder or naming one that is missing or was not recovered, not recovering the series of a worker that could not be told to
  finish or not recording that, reading `index.json` or the journal whole, in chunks larger than 64 KiB or with
  one stop check for all its chunks, no limit on the streams or one stream too many, not listing a close failure
  or listing it only while TDMS runs, the sink or `tdms.json` dropping that list, and the Output naming the
  close failure or the `tdms.json` failure that stopped TDMS a second time; and, from its thirteenth round,
  taking a writer whose first journal line was cut short as having journaled a frame, keeping the journal it
  created, taking an `index.json` with a frame outside the splits it lists (with no such check, its split not
  listed, its bytes past the split's size, or a frame ending at that size taken as past it), dropping the close
  failure of a split left out or not saying that it is left out, a torn split's close failure not refusing the
  next frame, and replaying the journal with no stop check between batches, without letting timers run or
  letting only immediates run, or batching from the wrong record; and, from its fourteenth round, taking an
  `index.json` whose splits are named only by their file name or not checked at all, replacing an `index.json`
  not taken with an empty series when there is no journal, keeping a closed split shorter than a frame in it
  (or one that a frame ends exactly at), throwing when a series or `tdms` folder's name is a file instead of
  naming it, not saying that a kept split stays in `index.json` or the Output adding the old suffix, reading
  the journal on past its first line that is not a record, only its first chunk, or dropping a line that
  spans two chunks; and, from its fifteenth round, making a series folder in a `tdms` folder replaced since it
  was made (no check before or after, or no folder handed to the writer), creating a split, index or journal
  file through a series folder replaced meanwhile (no check before or after, or leaving the refused file open),
  removing a file or publishing `index.json` through one (each of the four checks), taking a journal line of
  both kinds, a split path through `..`, holding a line over 1 MiB, whole in a chunk or torn across chunks, or
  refusing one of exactly 1 MiB, checking an open split against every frame, keeping the frames of a split left out, and the
  Output telling close failures apart by their text or the reason not naming its folder; and, from its sixteenth round, a
  writer not checking the `tdms` folder before each file it creates, publishes or removes, taking a series folder that
  already holds an `index.json`, refusing one that holds a folder there, recovery returning a whole `index.json` beside a journal instead of replaying it, not
  failing on a folder at `index.json` beside a journal before any change, changing a file without checking both folders
  first, not checking the `tdms` folder at all, taking a folder at either name by its kind alone, dropping a replaced
  folder's failure in the clean-up, removing the temporary `index.json` through a replaced folder, a refused rollover not
  naming its folder, and the worker dropping `TDMS_VERIFY` as the finish code or the sink ignoring it or keeping any code; and,
  from its seventeenth round, salvaging a stream whose only frame could not be posted to the worker, replaying a frame
  line whose split length does not end at its pixels, removing a file put at the name of one the writer created or not
  keeping the identity of each file it creates, a writer reporting a series published whose folder was found replaced
  once its `index.json` was in place, checking for a folder at `index.json` only when the listing named it, keeping an
  open split whose index is not checked against its segments, ends past its last entry, holds an entry without its `TDSh`
  lead-in or one whose metadata is not its segment's, writing the temporary `index.json` with no folder check once it is
  open, and the worker taking a series' failure to publish as the reason ahead of its split's close failure; and, from
  its eighteenth round, a writer not naming its capture in `index.owner.json`, naming it before its journal is created
  (so a series it was refused is claimed), naming it again on its next frame or keeping the file after a failed write,
  a series taken as this capture's whatever capture its owner file names or with no owner file, the worker or the sink
  dropping the token, Stop reading or recovering a series without checking its owner, publishing `index.json` without
  checking its splits (finish not handing the check over or the write not running it), checking a split but not its index or only its
  kind or device, taking a short read of an open split or its index for its end, returning no series for a folder
  with neither `index.json` nor a journal, refusing an `index.json` not taken only when the listing named it, and
  removing the journal by its name, by its device alone or with no stop check before it. Two older
  mutants the seventeenth round's checks shadowed, a frame line of any byte length and an open split's index of any
  size, are killed by a frame line whose negative byte length its split length matches and by a short index that leaves
  its split out before the split is read back. Recording a stream as posted before its post, which the owner check
  shadows, is killed by a file at the stream folder's name whose post fails. One more mutant, from the fifth round, starting another stream's recovery after the deadline, is
  equivalent since the eleventh round: each read or recovery of a stream now checks the deadline before its first
  step on the drive, so without the loop's own check no file is touched and the result is the same.

### LBA-REQ-111: Capture frames are separated into streams, each announced by a short header

- Status: Proven
- Area: Actor / run-result (capture storage)
- Statement: The extension shall separate the frames of every desktop and LabVIEW-launch capture into streams by PNG format and announce each stream with a short header before its first frame, in `frames.jsonl` and at the start of every TDMS split of that stream.
- Rationale: Allocated from LBA-SYS-REQ-007 and LBA-SYS-REQ-008 of the [SyRS](./syrs.md).
  A capture can change resolution while it runs (a display mode change, a window that is
  resized, another monitor). The operator asked that each resolution travel as its own stream with its own
  short-packet metadata header, so tooling that depends on the resolution for display (Measurement Data
  Viewer, wei05 `pull`) learns it from the header instead of from each image. Frames still reach RAM first
  (LBA-REQ-109); the stream is decided from the IHDR the splitter already walks, so it costs no extra copy.
- Acceptance Criteria:
  - `PngStreamSplitter` reads the 13-byte IHDR at the start of every frame, whatever the read sizes, and
    returns its width, height, bit depth, colour type and interlace with the frame's last piece. A frame
    whose first chunk is not a 13-byte IHDR is not PNG: as for any bad byte (LBA-REQ-109), the ring stops
    taking frames, keeps the whole frames before it and fails stop, naming the chunk, its length and its byte.
  - The ring numbers streams from 0 in order of first appearance; a change in any of the five fields starts
    a new stream, and a format seen before rejoins its stream. Each short packet carries `stream`. A capture
    takes at most 1,024 formats (`CAPTURE_MAX_STREAMS`), as each stream's key, header and counts stay in RAM
    until Stop: a frame in a new format past that stops the ring taking frames, as the metadata budget does
    (LBA-REQ-109), its bytes leave the ring, and the frames before it are still written.
    `frames.jsonl` holds each stream's header (`"record": "stream"`, the stream number, the five fields,
    `firstFrameIndex` and `firstEpochMs`) just before the first packet of that stream, appended with that
    packet while the capture runs, and `ring.json` lists every stream with the frames it received and wrote.
  - TDMS (LBA-REQ-110) keeps the first frame of each second of each stream, and each stream has its own
    series in `tdms/stream-<n>-<W>x<H>/` with its own `index.json` (a wei05 series manifest). Every split of
    a stream, and its `.tdms_index`, starts with a metadata-only header segment (ToC 0x6, no raw data) that
    sets group `/'Images'` properties `Stream`, `Width` and `Height` (U32), `PixelFormat`
    (`XRGB U32 LE (0x00RRGGBB)`) and `SourceFormat` (for example `PNG 8-bit RGBA`). After it, the image
    segments are byte for byte what wei05 `build` writes, and the `index.json` offsets and split sizes count
    the header.
  - The split cap and the free-space check count the header of a split about to open; a stream's writer
    refuses a frame of another size; a split whose header cannot be written is removed with its index and
    its number is used again; a split that holds only its header takes the next frame and is removed at
    finish if none comes.
  - `tdms.json` lists each stream's folder, size, frames, splits and bytes. The Output channel names the
    `images-00001.tdms` of each stream with a frame, with its stream number and size, to open in
    Measurement Data Viewer.
- Verification: `node test/capture-tdms.mjs` and `node test/extension-activation.mjs` (T-111). Twenty-eight
  mutants each fail a check: leaving any of the five fields out of the stream key, never writing a stream
  header, counting a deferred frame as written, accepting an IHDR of the wrong length, accepting any first
  chunk, not resetting the IHDR copy or the chunk count between frames, sharing the one-per-second
  selection across streams, giving the header the ToC of an image segment, rolling over a split that holds
  only its header, leaving the header out of the free-space check, not counting a split's frames, keeping a
  split that holds only its header, ignoring a width or a height mismatch, writing the wrong stream number,
  leaving the header out of the index, keeping a split whose header failed, leaving the header out of the
  split hash, opening a new series for every frame, dropping the whole frames before a bad first chunk, and
  taking any number of formats or keeping a refused frame's bytes or place in the ring. Checked once by hand on a synthetic two-stream
  capture: npTDMS 1.14.0, the Measurement Data Viewer 0.6.0 reader (commit `32b6302c`) and wei05 `pull` read
  the five properties and every image, and the pulled pixels equal the source frames.

### LBA-REQ-112: Captures take as many frames as the host ingests, up to a maximum frame rate

- Status: Proven
- Area: Actor / run-result (capture rate)
- Statement: The extension shall take as many frames of a LabVIEW-launch capture as the host ingests, up to the maximum frame rate set in `labviewBenchmarkActor.captureMaxFps`, and write no copy of a frame to reach that rate.
- Rationale: Allocated from LBA-SYS-REQ-009 of the [SyRS](./syrs.md). Capture LabVIEW Launch asked ffmpeg
  for exactly 12 fps. ffmpeg's image2pipe output is constant-rate by default, so when `gdigrab` or `x11grab`
  delivered fewer frames, ffmpeg wrote copies to make up 12 fps. Those copies cost the RAM ring
  (LBA-REQ-109), the drive and TDMS (LBA-REQ-110) and carried no information. The operator asked that a
  capture take what the host can ingest, up to a maximum that he can lower so the capture does not starve
  the workload it measures (#8). A real `gdigrab` run in Windows Sandbox
  (`test/fixtures/capture-fps/sandbox-fps-probe.json`) shows both effects: at a 30 fps maximum the
  constant-rate default wrote 300 frames from 147 grabbed, while passthrough wrote 159 of the 160 grabbed
  with no copy (15.85 fps achieved); fractional maximums of 12.5 and 1.3 were met at 12.50 and 1.30 fps.
- Acceptance Criteria:
  - `labviewBenchmarkActor.captureMaxFps` (number, default 12) accepts any finite number of at least 1
    (`MIN_CAPTURE_MAX_FPS`) with no upper limit, fractions included (operator steer on #8: "1 to max"). A
    maximum above what the host ingests lets the host set the rate; the ceiling of 30 fps
    (`MAX_CAPTURE_FPS`) belongs only to the #134 local-model loop's desktop rate. Any other value, including
    text, a boolean, a value below 1, NaN or infinity, makes Capture LabVIEW Launch fail with
    `labviewBenchmarkActor.captureMaxFps must be a number of frames per second of at least 1, such as 12, 12.5 or 1.3`
    before it makes a run folder or starts a process.
  - On Windows and Xorg, ffmpeg grabs with `-framerate <maximum>` and writes only the frames that the grabber
    delivered: `-fps_mode passthrough` when `ffmpeg -version` names release 5.1 or later (with or without
    an `n` prefix, on any line), and `-vsync passthrough` for an older release or a version line without a
    release number. Capture Desktop takes the same option, and its rate stays one frame every
    `desktopCaptureIntervalSeconds`.
  - On GNOME Wayland the recorder takes a whole frame rate, so it records at the maximum rounded up (13 for
    12.5, 2 for 1.3); its rate is a signed 32-bit integer, so a maximum past 2,147,483,647 asks the recorder
    for 2,147,483,647, while the selection below and the capture's metadata keep the configured maximum. A
    maximum past 2,147,483,647 selects nothing: the recorder records no faster than that, so Stop keeps every
    recorded frame; selecting at 1e308 would make `t*<maximum>` infinite after about 1.8 seconds and drop
    every later frame. GNOME records only when the screen changes, so a recording can be slower than the
    maximum or have gaps. Stop selects the recording's frames and never resamples them: it keeps the first
    frame in each 1/maximum slot of the recording's own timestamps, with the slots centred on multiples of
    1/maximum (`select` on `round(t*<maximum>)`, so a recording at the maximum keeps every frame even when
    its timestamps jitter), and writes them with the passthrough option, so no frame is a copy and a gap
    stays a gap. ffmpeg runs in the run folder and lists each frame it keeps in `wayland-frame-times.txt`,
    with its timestamp as an integer `pts` in microseconds (`settb=1/1000000`); Stop reads that list,
    removes it, and gives each frame, in number order, its listed time after the start. The time comes from
    `pts`, not the printed `pts_time`: ffmpeg 4.4 prints `pts_time` to six significant digits, so past 1,000
    seconds the times lose their milliseconds and past 10,000 seconds frames 83 ms apart can share one. A
    configured `labviewBenchmarkActor.ffmpegPath` with a folder in it (`./tools/ffmpeg`) is made absolute
    against the extension host's working directory when the capture starts, so it still names ffmpeg in the
    run folder; a bare name (`ffmpeg`) is left for `PATH`. A frame with no time (`NOPTS`), or a number of
    frames other than the number of times, fails the capture. Taking the frames with `fps=<maximum>`
    instead, as before PR #11,
    added copies whenever the recording was slower than the maximum, and timing them by position reported
    the maximum as the rate achieved.
    Centred slots keep at most one frame per slot, so a recording of T seconds gives at most T x maximum + 1
    frames, the same bound as slots that start at multiples of 1/maximum (`floor`). The last frame can come
    up to half a slot before its slot's centre, so over a short recording the rate achieved reads slightly
    above the maximum: 12.61 for 12.5 and 12.1 for 12 over 4 seconds of a 30 fps recording.
    In Windows Sandbox, a real ffmpeg (9.1, the gyan.dev essentials build) ran these arguments on 4-second
    synthetic recordings (`test/fixtures/capture-fps/wayland-probe.json`). Of a steady 30 fps recording it
    kept all 120 frames at a maximum of 60 or 30, 51 at 12.5 and 49 at 12. Of a 30 fps recording with no
    frame between 1 and 2 seconds, it kept all 89 at 60 and 39 at 12.5, with the gap kept (1.1 seconds).
    Of recordings at 12 and 13 fps whose timestamps are jittered by up to 6 ms, at a maximum equal to
    their rate, it kept every frame (48 of 48 and 52 of 52), where `floor` slots keep 43 and 41. ffprobe
    found those recordings 5.989 and 5.01 ms off their regular grid, so the jitter survived encoding
    (`-enc_time_base 1:90000`). Every
    kept frame was a distinct image with its own listed time, and the times matched the slot rule.
  - `capture-meta.json` records the maximum as `framesPerSecond`, which `capture.json` keeps as `fps`. The
    Output channel names the maximum and the passthrough option when the capture starts, and when it stops
    the rate achieved, (frames - 1) * 1000 / (last `tMs` - first `tMs`) with two decimals ("rate unknown"
    below two frames or with no time between them), beside the maximum. The start message tells the
    operator the capture takes up to the maximum, as many frames as the computer takes in.
- Verification: `node test/capture-platform.mjs` and `node test/extension-activation.mjs` (T-112).
  Fifty-eight mutants each fail a check: refusing a maximum of exactly 1, dropping the minimum, putting
  back a ceiling of 30, reading a recorded launch maximum through the local-model loop's 30 fps limit or
  the loop's rate without it, accepting only whole numbers, accepting infinity or NaN, a default other than
  12, picking `-fps_mode` for 5.0 or `-vsync` for 6.x, ignoring an `n` prefix or a banner before the
  version line, always using either option, dropping the option from the pipe, the extension skipping
  the version probe or the validation, reading no version text, counting the rate over a zero interval or
  over every frame instead of every interval, rounding GNOME's rate down or not validating it, asking the
  recorder for a rate past its signed 32-bit range or capping it one too high, selecting Wayland frames
  past the recorder's top, or not selecting at it, or bypassing the selection only where `t*<maximum>`
  overflows, a fixed
  `-framerate 12` or an unvalidated one, not recording the maximum, a GNOME recorder at the default rate,
  taking Wayland frames at 12 or timing them by position, ordering them by name, running ffmpeg outside the
  run folder, keeping the list of times, not comparing the number of frames with the number of times, a
  fixed `-vsync` or no passthrough option in the Wayland step, resampling with `fps=<maximum>`, keeping
  frames 1/maximum apart instead of one per slot, slots that are not centred, dropping the passthrough
  option or the list of times from the extraction arguments, not validating its maximum, accepting a frame
  with no time or reading only the first time, listing the times without `settb` or reading them as 90 kHz
  ticks, counting a `-version` probe that timed out as not started or any failed probe as started, leaving
  a configured relative `ffmpegPath` relative or making a bare one absolute, and leaving the maximum, the
  option or the achieved rate out of the Output or the start message.

### LBA-REQ-113: Captures record each GPU's dedicated memory use and temperature

- Status: Proven
- Area: Capture / agentic infrastructure (GPU samples, ADR-0095)
- Statement: The extension shall record, in every GPU sample of a capture, each NVIDIA GPU's dedicated memory in use with the card's dedicated memory total and the card's temperature as the NVIDIA driver reports it, and say which of them a GPU or its driver did not give.
- Rationale: Allocated from LBA-SYS-REQ-010 of the [SyRS](./syrs.md). LBA-REQ-105 sampled utilization,
  memory used and power. The operator reviews what a workload does to the card: how much of its dedicated
  memory the workload fills, which needs the card's total beside the amount used, and how hot the card runs
  as the NVIDIA driver reports it. He corrected an earlier draft that charted the memory temperature: the
  indicators are the dedicated GPU memory usage and the card's temperature (#9). The operator's laptop
  (NVIDIA RTX PRO 1000 Blackwell Generation Laptop GPU, driver 573.14) reported 43 °C and 0 of 8151 MiB on
  2026-12-02 at 18:29, and `N/A` for `temperature.memory`
  (`test/fixtures/gpu-indicators/rtx-pro-1000-laptop.json`).
- Acceptance Criteria:
  - Each one-shot sample runs
    `nvidia-smi --query-gpu=timestamp,utilization.gpu,memory.used,power.draw,temperature.gpu,memory.total --format=csv,noheader,nounits`
    and records `temperatureC` and `memoryTotalMb` beside `utilizationPct`, `memoryUsedMb` and `powerW`.
    `temperature.memory` is never asked for. A row with more or fewer columns than were asked for fails the
    sample, and `[N/A]` stays null, never 0.
  - Until a sample succeeds, each sample asks the full query first. When nvidia-smi rejects a field of it
    (its `Field "<name>" is not a valid field to query.` line, or its exit code 2, "A supplied argument or
    flag is invalid") and then answers the base query (`timestamp,utilization.gpu,memory.used,power.draw`),
    that sample and every later one use the base query, the samples carry no `temperatureC` or
    `memoryTotalMb`, and `gpu.json` records `queryFallback: { fields: ["temperature.gpu", "memory.total"],
    reason }` with nvidia-smi's own words, or the meaning of exit code 2 when it printed none. The fallback
    is not a failed sample. Any other failure of the full query (a timeout, a missing nvidia-smi, output
    that does not parse), or a base query that fails too, counts once in `failedSamples`, and the next
    sample asks the full query again.
  - At Stop, each GPU in `gpu.json` that never gave a number for one of the fields it was asked for lists
    those fields in `neverReported`. A field that was not asked for is not listed, and a GPU that reported
    every field, or an unavailable series, has no `neverReported`.
  - `capture.json` carries `queryFallback` and each GPU's `neverReported`, and each frame's `gpus` carry the
    nearest sample's `temperatureC` and `memoryTotalMb`. The Output channel's `GPU series:` line includes
    `queryFallback`.
  - The frame correlator labels each GPU's memory curve `GPU <n> dedicated memory MiB of <total>`, with the
    largest total above 0 that the GPU reported in any sample of the capture, and shows the share of the
    total beside the value (`402 (4.9%)`). The temperature is its own curve, `GPU <n> temperature °C`. A
    sampled field that a GPU reported in no sample reads "not reported by this GPU" (for the total, in the
    label); a field it reported only between frames shows `--` at a frame without it. The correlator model
    carries `gpuSeries`, what each GPU reported over all its samples; a model without it decides from the
    frames. A capture whose nvidia-smi rejected the fields reads "not sampled (nvidia-smi rejected
    temperature.gpu)" and "(total not sampled)" and draws no temperature curve. A capture recorded before
    LBA-REQ-113 charts utilization, memory and power as before. There is no memory-temperature indicator.
- Verification: `node test/correlated-capture.mjs` and `node test/extension-activation.mjs` (T-113); the
  operator's laptop reading parses to its recorded values. Fifty-seven mutants each fail a check: asking
  for no temperature or no total, asking for the memory temperature, asking the base query for the
  temperature, recording the temperature as the total, accepting extra columns, parsing with the base
  fields by default, writing `[N/A]` as 0, never falling back, not keeping the fallback or the full
  query, recording no fallback, listing every field or a fixed reason in it, listing no never-reported
  fields, listing fields that were not asked for, counting `[N/A]` as reported, sharing one GPU's
  reports with another, leaving the fallback out of `capture.json`, the correlator model or the Output
  channel, and in the correlator dropping or always drawing the temperature curve, dropping the total
  from the label or the share from the value, a whole-percent share, saying nothing for an unreported
  field, an unreported or unsampled total or an unsampled temperature, ignoring which fields the GPUs
  reported or which fields nvidia-smi rejected, dropping the fallback from the page's model, and taking a
  total of 0 or the first total. After the Copilot review of PR #12, also: falling back on any failure or
  on none, ignoring exit code 2 or taking any exit code as a rejection, not reading nvidia-smi's refusal
  line, dropping nvidia-smi's output from the runner's error, giving only the generic exit-2 reason or the
  `Command failed:` line, a per-GPU report that exists without samples, counts `[N/A]`, takes a total not
  above 0 or the first total, mixes up the GPUs or leaves their index order, leaving `gpuSeries` out of
  the correlator model or the page's model, and in the correlator ignoring the series, not using it for
  "not reported" or for the total, no longer deciding from the frames without it, and taking a series
  entry without a reported list or a series total not above 0.

### LBA-REQ-114: Correlator markers are added on purpose at the reference line, with a label

- Status: Proven
- Area: Capture / agentic infrastructure (frame correlator markers)
- Statement: The extension shall add a frame-correlator marker only when the user asks for one, at the frame under the reference line, with the label the user typed.
- Rationale: A click on the correlator timeline put a marker where the pointer was, with no label. In the
  field a marker was placed with a double left-click, and 1.6.7 wrote two identical markers for it. The
  person reviewing a capture wants to place a marker on purpose, at the frame he is looking at, and to name
  it. Agent cues already carry a label checked by `validateMarkerLabel` (#10).
- Acceptance Criteria:
  - The correlator has an **Add marker** button and a label field next to it. The button adds one marker at
    the reference line: `frameIndex` is the frame under the red line, `instantMs` is that frame's `tMs`, and
    `imageGrab` is that frame's image. The marker's `kind` is `user-marker`.
  - Enter in the label field adds the marker. M adds one while the field does not have focus. M with Ctrl,
    Cmd or Alt adds nothing.
  - The label is trimmed and goes into the marker's `label`, the field agent cues use. It is at most 80
    characters: the host sends the limit (`MAX_MARKER_LABEL_LENGTH`) in the correlator model, and the page
    falls back to 80 when the model has no positive whole number. A longer label is refused and stays in the
    field. The host stores a posted label only after `validateMarkerLabel` accepts it, and writes nothing
    otherwise. An empty field adds a marker without a label.
  - The field shows the characters left, and it clears after each marker. The same marker again (same frame,
    kind and label) is not added a second time; the marker already there is selected.
  - With the extension host, the page shows the new marker at once and posts `{ type: 'frame-marker', marker,
    add }` with a request number. The host answers every add that has a request number with `{ type:
    'frame-marker-add', add }`, with `failed` and the reason when `capture.json` did not store the marker: it
    could not be read or written, the posted marker is not an object, `validateMarkerLabel` refused the label,
    or `capture.json` already holds an exact twin of it (`isTwinMarker`, on the trimmed label). The page then
    takes the marker off the timeline, the list and the selection, puts its label back into the label field
    when the field is empty, and shows "Could not add marker at frame N (reason); it is not stored." A marker
    removed while its add waits for the answer does not come back when its add fails. A later add or removal
    replaces the message.
  - While the label field has focus, every key edits the field only: the arrow keys, Home, End, M, [, ],
    Delete, Backspace and Ctrl+Z do not move the line, add, step or remove. Enter while an input method is
    composing does not add.
  - A click, a drag or a double-click on the timeline only moves the reference line. It adds no marker.
    Pressing on the timeline takes the focus out of the label field.
  - Markers stored as `user-click` (1.6.7 and develop) are still shown and still readable by Export Clip and
    the MCP tools.
- Verification: `node test/correlated-capture.mjs` (the correlator page in JSDOM), `node
  test/extension-activation.mjs` (the host) and the local gate `frame-correlator-markers`, which runs
  `frameCorrelatorMarkers.selftest.mjs` and replays the committed real-Chromium receipt of
  `frameCorrelatorMarkers.playwright.cjs` (T-114). Forty-six mutants each fail a check: dropping the
  label, not trimming it, refusing 80 characters or accepting 81, a limit not taken from the model, a
  fallback limit of 81, a fractional limit, a model limit of 81, a marker one frame late, at the next
  frame's instant, with the next frame's image or the first frame's image, kind `user-click`, a click that
  adds a marker, a drag that never ends, keys in the label field that reach the timeline, Enter that adds
  while composing, M with a modifier, a label field that keeps the focus, no capital M, adding the same
  marker twice, a field not cleared, and a host that stores the label unchecked or skips the check; for the
  answered add, in the page, an add posted without a request number, an add not kept for its answer, an
  answer nobody listens for, a failed add that is ignored, stays on the page or stays in the list, a label
  not put back, put back over a label typed meanwhile or without updating the characters left, a failure
  not shown, a failed add not marked as never stored (so a removal's failed answer brings it back), and an
  add that keeps an old message; in the host, an add not answered, answered without a request number or
  for another message, an answer without `failed` or without the request number, a refused label, an exact
  twin or a marker that is not an object answered as stored, no twin check, and a twin check on the
  untrimmed label.

### LBA-REQ-115: Correlator markers can be listed, removed and restored

- Status: Proven
- Area: Capture / agentic infrastructure (frame correlator markers)
- Statement: The extension shall let the user remove any marker of a capture, from the frame correlator with Undo or from a capture on disk, and let an agent remove one marker through MCP.
- Rationale: Nothing removed a marker. The host only appended to `capture.json`, so a stray click or a 1.6.7
  double-click twin stayed in the capture and in every clip made from it. An agent could add a cue with
  `add_capture_marker` but could not take it back (#10).
- Acceptance Criteria:
  - A list under the timeline shows one row per marker, in time order: frame, time, kind, label and a **×**
    button. Markers at the same instant (the 1.6.7 twins) are separate rows, in stored order. Clicking a
    row or pressing a pin moves the reference line to that marker and selects it; pressing a pin does not
    scrub. Moving the line off the marker clears the selection.
  - **×**, Delete and Backspace remove the selected marker at once. The page shows "Removed marker at frame
    N: Undo". **Undo** and Ctrl+Z (Cmd+Z) put back the latest removal first, and go back through every
    removal made since the correlator opened. Ctrl+Shift+Z and Ctrl+Alt+Z do not undo. Until the host has
    answered a removal, the page shows "Removing marker at frame N:" and Undo is disabled. Until it has
    answered an Undo, the page shows "Restoring marker at frame N…" and Undo is disabled.
  - **[** and **]** move the reference line to the previous and next marker, from the selected marker or
    from the line.
  - The page posts `{ type: 'frame-marker-removed', marker, removal }` with the marker as stored and a
    request number. The host answers every removal that has a request number with `{ type:
    'frame-marker-removal', removal, index }`: the index the marker had in `capture.json`, or `null` when
    none matched (an agent removed it first) or the posted marker is not an object, which leaves nothing to
    undo. When `capture.json` cannot be read or written (it is open in another program, or the folder is
    read-only), the answer also carries `failed` with the reason. The marker is still stored, so the page
    puts it back and shows "Could not remove marker at frame N (reason); it is still stored." with Undo
    disabled. An entry of `capture.json` that is not an object is not a marker and is not listed. Undo
    posts `{ type: 'frame-marker-restored', marker, index, restore }` with that index and a request number,
    so a marker comes back at its place in `capture.json` even after an agent removed another marker through
    MCP. The host answers every Undo that has a request number with `{ type: 'frame-marker-restore',
    restore, index }`: the index `restoreCaptureMarker` put the marker back at, or `null` when `capture.json`
    already holds it or the posted marker is not an object. Only then does the page show the marker again,
    at its place in the list, and select it. When `capture.json` cannot be read or written, the answer also
    carries `failed` with the reason: the marker stays removed, its removal goes back on top of the Undo
    history, and the page shows "Could not restore marker at frame N (reason); it is still removed." with
    Undo enabled while that removal is the one Undo brings back next, so Undo tries again once the file can
    be written. Opened without the extension host, the page puts the marker back at once. A new marker never
    takes the id of a marker whose removal or Undo waits for the answer, or of one that Undo can bring back.
    `removeCaptureMarker`
    removes the first stored marker whose `id`, `kind`, `instantMs` and `frameIndex` all equal the posted
    one, because ids restart in each correlator session. `restoreCaptureMarker` puts it back at that index
    (an index past the end, or one that is not a whole number of at least 0, appends), and refuses a marker
    that is already stored. Both write with `writeCaptureRecord`, keep the other fields of `capture.json`,
    and leave the file byte-identical when nothing matches. The Output line names each marker removed or
    restored, with its full JSON.
  - Once every add, removal and Undo is answered, the page shows exactly the markers `capture.json` holds,
    each once. A marker `capture.json` does not hold is not shown and is in the Undo history at most once,
    and a failed Undo loses no marker.
  - **LabVIEW Benchmark Actor: Remove Capture Markers…** takes the latest capture, or asks which capture when
    there are several. It lists every marker in a multi-select quick pick in time order (frame from 1, time,
    kind, label, index and id). The later marker of each exact twin pair (`isTwinMarker`) is already
    selected. The chosen markers are removed in one write; cancelling or choosing none writes nothing. If
    the capture's markers changed while the pick was open (an agent added or removed one), the picked
    indexes may name other markers, so nothing is removed and the error asks for the markers to be listed
    again.
  - The MCP tool `remove_capture_marker` (`runId`, and exactly one of `id` or `markerIndex`) removes one
    marker and returns it, its index and the count left. An unknown id, an id that several markers have
    (the error names their indexes) or an index out of range is refused, and nothing is written.
  - Any marker kind can be removed. Export Clip and `export_capture_clip` use the markers that are left.
- Verification: `node test/correlated-capture.mjs` (the page in JSDOM, with 200 seeded random sequences of
  adds, removals and Undos while `capture.json` now and then cannot be written or read, the capture helpers
  and the MCP tool), `node test/extension-activation.mjs` (the messages, the command and the Output lines), `node
  test/mcp-server.mjs` (the tool list) and the local gate `frame-correlator-markers` (T-115). Ninety-three
  mutants each fail a check: in the page, posting the drawn marker instead of the stored one on removal or
  Undo, never removing the first stored marker, no Backspace or no Delete, Undo that appends or restores
  the oldest removal first, Ctrl+Z only with a capital Z, Ctrl+Shift+Z or Ctrl+Alt+Z that undo, [ that
  goes forward, ] that skips a marker, a list not in time order, a row or a pin that does not select or
  that scrubs, a selection that sticks when the line moves, a removed marker that stays selected, an
  Undo bar that stays, a new marker that takes the id of a marker in the Undo history or waiting for the
  answer, Undo that posts the list's index or ignores the host's, a removal the host matched nothing for
  that can be undone, Undo before a removal's answer, an Undo button enabled while waiting or never
  enabled, a "Removed" toast while waiting, a removal answer nobody listens for and a removal without a
  request number; for the answered Undo, a marker shown before the host answers, an Undo without a request
  number, an answer nobody listens for or taken for another Undo, a failed Undo that shows the marker
  anyway, drops its removal from the Undo history, cannot be tried again or is not shown, no "Restoring"
  toast, an Undo button enabled while an Undo waits or for a removal that is not the next one, Ctrl+Z while
  an Undo waits, a new marker that takes the id of a marker waiting to be restored, a restored marker not
  selected or without its pin, a removal's failed answer that brings back a marker whose add failed, and a
  removal that keeps an old message; in the host, ignoring or not routing a removal or a restore, dropping
  the restore index, a removal not answered, answered without a request number or for a restore, an answer
  without the index or the request number, an unmatched removal answered with index 0, an Undo not
  answered, answered without a request number or for another message, an answer to it without `failed`,
  the index or the request number, a restore index not passed on, a write failure answered without
  `failed`, a marker that is its own twin, no twin
  preselected, a quick pick in stored order, an empty or cancelled choice that writes or fails, never
  asking for the capture, an unchecked cancel, and frames counted from 0; in the capture helpers,
  matching a marker without its id, kind, instant or frame, a removal that writes when nothing matches,
  restoring a marker twice, an unclamped or negative restore index, a shared or unknown id that is not
  refused, an index at the end that is accepted, a stale pick list that removes (unchecked in the helper
  or not passed by the host), and captures listed oldest first; in the MCP tool, accepting both an id
  and an index, an empty id or an unknown argument, not routing the tool, dropping index 0, and
  reporting the index as the count left.

### LBA-REQ-116: A capture's frame source that stops or stalls is reported

- Status: Proven
- Area: Capture / agentic infrastructure (capture lifecycle, `capture-status.json`)
- Statement: The extension shall tell the user and record in `capture-status.json` when a capture's frame source stops or stops delivering frames, with the reason, the time of the last frame and the frame count.
- Rationale: An ffmpeg that exited during a capture was named only in the Output channel. The status bar
  still said capturing, `capture-status.json` still said `capturing`, and an agent or a person waiting on
  the capture learned it at Stop, if at all. A recorder that stays open but sends no frames said nothing
  (#17, upstream svelderrainruiz/labview-benchmark-actor#146).
- Acceptance Criteria:
  - The frame source is the recorder that feeds the capture: ffmpeg on the RAM-ring path (Windows
    `gdigrab`, Xorg `x11grab`, Capture Desktop) or the GNOME Shell recorder on Ubuntu Wayland. Frames are
    counted as the ring takes them in from ffmpeg's stdout. The GNOME Shell recorder writes a video that
    Stop extracts frames from (LBA-REQ-112), so no frame is seen while it runs: on Wayland only an exit is
    reported, and `frames`, `lastFrameAt` and `stallThresholdMs` stay null.
  - A recorder that exits before Stop asks it to (any exit code or signal) stops the frame source. The
    Output channel says `capture frame source stopped: <recorder> exited with exit code N|signal S during
    the capture, after N frame(s), the last at <ISO time>; it is not restarted.`, followed by the last 10
    non-blank lines of its stderr. The user gets one warning that says the same and to Stop the capture to
    keep the frames taken so far. The GNOME Shell recorder's stderr is now kept for this as well.
  - The recorder is not restarted. Stop assembles the frames it sent, and does not fail because it exited
    before Stop (this amends LBA-REQ-109, whose other failures still fail Stop: an exit after Stop asked, a
    kill, a drive or ring failure, a cut-off last frame).
  - On the ffmpeg ring path a watchdog looks at the frame count once a second (`FRAME_SOURCE_TICK_MS`),
    from the moment the capture is handed over until the recorder exits or Stop. No frame for longer than
    the threshold, the larger of 5 s (`FRAME_SOURCE_STALL_FLOOR_MS`) and 10 frame periods
    (`FRAME_SOURCE_STALL_PERIODS`, a period being 1 / `captureMaxFps` for a launch and
    `desktopCaptureIntervalSeconds` for Capture Desktop) rounded up to a millisecond, marks the source
    stalled: one warning and the Output line `capture frame source stalled: no frame for more than <s> s,
    after N frame(s), the last at <ISO time>` (or `, before any frame`). The time is measured from the last
    frame, or from the handover when no frame came. The capture goes on. The first frame after that marks
    the source running again, with the Output line `capture frame source running again: N frame(s), the
    last at <ISO time>` and no warning. Each stall warns once; a later stall warns again.
  - `capture-status.json` gets an optional `frameSource` object, in the capturing beacons and in the
    final `stopped` or `failed` beacon; the top-level states do not change. Its fields are `state`
    (`running`, `stalled` or `stopped`), `frames` (the frame count, or null), `lastFrameAt` (ISO time of
    the last frame, or null), `stallThresholdMs` (or null), `stalls` (how many times it stalled),
    `reason` (null while running), `exitCode`, `signal` and `stderrTail` (null unless it exited) and
    `updatedAt`. The capturing beacon is rewritten at the handover, at each stall, resume and exit, and at a
    tick when the frame count changed: at most once a tick, never once per frame. The beacon of a start
    that failed has no `frameSource`.
  - The watchdog timer is cleared when the recorder exits, at Stop and when the start fails, and no report
    follows Stop.
- Verification: `node test/frame-source-watch.mjs` (the watchdog on a fake clock and timer), `node
  test/extension-activation.mjs` (fake ffmpeg and GNOME Shell recorders that stall, die and exit at Stop)
  and the capture-status self-test in the gate `handoff-capture-status` (T-116). Thirty-seven mutants each
  fail a check: ignoring the 5 s floor, nine frame periods instead of ten, a stall at exactly the threshold,
  timing the stall from the creation or the handover instead of the last frame, a repeated stall warning, a
  stall never cleared or cleared without a frame, a status written per frame or every tick, a frame count off
  by one, `lastFrameAt` set to the handover, an exit reported twice or after Stop, a timer left running after
  an exit, at Stop or after a failed start, eleven stderr lines, a signal reported as an exit code, no
  warning, a beacon without `frameSource` (capturing, stopped, failed, or in the staged builder), frames not
  counted, the exit not watched, the watch never started, an exit before Stop failing Stop, an exit at Stop
  passing Stop, a Wayland recorder timed, a desktop capture timed at the maximum frame rate or a launch at
  the desktop interval, the GNOME Shell recorder's stderr dropped, and the self-test accepting a wrong
  state, a stall without a reason or a null `frameSource`.

### LBA-REQ-117: Each frame is timed when ffmpeg grabbed it

- Status: Proven
- Area: Actor / run-result (capture timing)
- Statement: The extension shall time each frame that ffmpeg records for a desktop or LabVIEW-launch capture by when ffmpeg grabbed it and, from the first grab time it cannot trust, by each frame's arrival for the rest of the capture, recording which clock it used and why.
- Rationale: A frame was timed when its PNG finished arriving on ffmpeg's stdout (LBA-REQ-109 kept "every
  frame's arrival time"). ffmpeg holds several frames between grabbing the screen and writing a PNG, and
  encoding a large desktop as PNG is slow, so every frame, every marker and every frame-to-resource
  alignment was late by the depth of that pipeline. The operator's 1.6.7 capture with a Desktop Execution
  Trace Toolkit trace (Windows, gdigrab, two monitors, 12 fps maximum, 2,273 frames over 189.28 s) showed a
  DETT event's redraw first in a frame 566.7 ms later at p50 (868.2 ms at p95, 903.9 ms at most), and a new
  second on the taskbar clock 539.7 ms after the second boundary (630.3 ms at p95). A painted clock in the
  offline Windows Sandbox put the arrival 685 ms after the screen at p50. gdigrab and x11grab already stamp
  each frame with the wall clock when they grab it (`av_gettime()`, in microseconds), as the GPU series is
  timed by its source's `timestamp` column, not by its arrival (#19).
- Acceptance Criteria:
  - Support: Capture Desktop and Capture LabVIEW Launch on Windows and Xorg run
    `<ffmpeg> -hide_banner -h filter=metadata` (`ffmpegMetadataFilterHelpText`, src/captureHost.ts) at the
    start, and list grab times only when it lists the metadata filter's `direct` option
    (`ffmpegFrameGrabTimesSupported`, src/capturePlatform.ts; ffmpeg 4.3 added it). Otherwise ffmpeg gets
    the arguments it had and every frame is timed by its arrival, for the reason `this ffmpeg cannot list
    the time it grabs each frame (its metadata filter has no direct option, which ffmpeg 4.3 added)`, or,
    when the probe printed nothing within its 5 s (a first start can take longer while a new binary is
    scanned), `ffmpeg did not say whether it can list the time it grabs each frame (-hide_banner -h
    filter=metadata printed nothing within 5 s)`.
  - Arguments: with support, `ffmpegPipeCaptureArgsForPlatform` adds `-copyts -vf
    settb=1/1000000,metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:direct=1:file=frame-grab-times.txt
    -enc_time_base 1/1000000` after the passthrough option and before `-f image2pipe`; without support the
    arguments are what they were, byte for byte. `-copyts` keeps the grabber's wall-clock timestamps, the
    filter prints each frame's timestamp as it passes, and `-enc_time_base` keeps two frames grabbed in the
    same 1/maximum slot from logging "non monotonically increasing dts". ffmpeg runs in the run folder, so
    `frame-grab-times.txt` (`FRAME_GRAB_TIMES_FILE`) lands there and the filter needs no path escaping; a
    configured `ffmpegPath` with a folder in it is already made absolute (LBA-REQ-112).
  - The list: `FrameGrabTimesReader` (src/frameGrabTimes.ts) reads `frame-grab-times.txt` from where it
    stopped, keeps a partial last line for the next read, takes the `frame:N pts:P` lines and skips the
    others, ignores a line longer than 1 KiB, and keeps no entry for a frame already passed, so its memory
    stays bounded however long the capture. `P` is the grab time in integer microseconds; the printed
    `pts_time` has too few digits and is not read, and a `NOPTS` time is not a time.
  - Trust: `FrameGrabStamper` times ring frame k (from 1) by the listed frame k-1's `P` / 1000 when, as the
    frame arrives, that time is listed, finite, later than the previous frame's time (gdigrab and x11grab read
    the wall clock in microseconds before each copy of the screen, so two frames never share one, and a time
    equal to the previous frame's is refused as `the frame's grab time equals the previous frame's`), at most
    50 ms (`FRAME_GRAB_MAX_AHEAD_MS`) after the wall clock and at most 60 s (`FRAME_GRAB_MAX_AGE_MS`) plus
    two frame periods before it (`frameGrabMaxAgeMs`; a period is 1 /
    `captureMaxFps` for a launch and `desktopCaptureIntervalSeconds` for Capture Desktop, whose encoder
    hands a frame back only when the next one is grabbed). The first frame that fails, or a list that cannot
    be read, times that frame and every later frame of the capture by its arrival, so a capture never mixes
    the two clocks, and the Output channel says once `frame times: from frame N on, each frame is timed by
    its arrival instead of by when ffmpeg grabbed it, because <reason> (LBA-REQ-117)`. The start's Output
    names the clock and the list, or the reason for arrival times.
  - Ring: `CaptureRing`'s `frameTime` option gives each frame's time. `publish()` puts it in the frame's
    short packet as `epochMs` and in a new stream's header as `firstEpochMs`, so the file's mtime, the TDMS
    time (LBA-REQ-110), `capture.json` `tMs` and the rate achieved (LBA-REQ-112) follow it, while
    `timingTicks64` stays the arrival tick that orders the frames and times the drain (LBA-REQ-109). A
    `frameTime` that throws or gives a number that is not finite leaves that frame its arrival.
  - Record: at Stop, after the ring has written every frame and before assembly, `capture-meta.json`, and
    through it `capture.json` `meta`, gets `frameClock`: `recorder` for grab times; `arrival` with
    `frameClockReason` and, after a fallback, the first such frame as `frameClockFallbackFrame`; or
    `recording` on GNOME Wayland, whose frames Stop already times by the recording's own timestamps after
    the start (LBA-REQ-112). `frame-grab-times.txt` stays in the run folder as evidence.
  - Unchanged: the GNOME Wayland path, resource and GPU sample times, the local-model capture loop, whose
    ffmpeg writes its frames itself, and the frame-source watchdog of LBA-REQ-116, which still counts
    frames as they arrive.
- Verification: `node test/frame-grab-times.mjs` (the reader on 16-byte reads, and the stamper on a fake
  clock), `node test/capture-platform.mjs` (the arguments and the support check) and `node
  test/extension-activation.mjs` (the ring's `frameTime`, and a fake ffmpeg that lists grab times in its
  working directory, lists none, lists one ahead of the clock, lists ones over a minute old for Capture
  Desktop, cannot list them, or prints no help) (T-117). `experiments/mprr-capture-ring/frame-clock`
  captured a painted clock for 20 s at a 12 fps maximum with a real gdigrab (ffmpeg 8.1.2, 3050x1668) in the
  offline Windows Sandbox, through the extension's compiled argument builder, ring and stamper: all 239
  frames were timed by their grab and decoded, frame time − painted time had a p50 of −8.2 ms and a p95 of
  its absolute value of 25.2 ms (−29.1 to 14.8 ms), against an arrival lag of 830 ms at p50 (610.2 to 952.7
  ms) in the same run, each mtime was its frame time, and ffmpeg logged no "non monotonically increasing
  dts" (9 times in 10 s without `-enc_time_base`) and quit with exit 0 at Stop. Sixty-nine mutants each
  fail a check: in the reader, a line matched other than from its start, a time with a fraction taken, a gap
  in the list not seen, lines kept once passed, a closed list read, the end of the file never reached, the
  offset never advanced, a line split between two reads lost, an overlong line's tail taken as a line, never
  ended or kept whole, and the file left open; in the stamper, frame k timed by listed frame k, the time
  read in seconds, a frame with no time taken, an equal time taken or said to be earlier, the order
  unchecked, the previous time forgotten, no slack
  ahead of the clock, 500 ms of it or a time exactly 50 ms ahead refused, the age unchecked, two minutes of
  it, its option or its two frame periods ignored or a time exactly at the limit refused, a clock at zero,
  the fallback not kept, the list left open after it or at close, a throwing Output handler let through,
  the frame that falls back timed 0 and a state without its reason; in the arguments, any `direct` or one
  on the first line only taken as support, grab times by default or without the passthrough option, no
  `-copyts`, `direct=0`, a millisecond encoder or filter time base, the options after `-f image2pipe` and
  the list under another name; the help of another filter asked or not read; in the ring, the option
  dropped, the next frame's time asked, the header or the packet left at the arrival, and a time that is
  not a number kept or a throw let through; and in the extension, support ignored or assumed, the help's
  answer not kept, an ffmpeg that printed no help said to have no `direct` option or the reverse, ffmpeg
  run outside the run folder, the ring not timed, the age without its frame periods, a silent fallback, no
  start line for either clock, the clock not recorded, the list left open at Stop, Wayland recorded as
  arrival, arrival without its reason, grab times recorded as arrival and a fallback without its frame.

### LBA-REQ-118: DIAdem is detected without starting it or reading its license

- Status: Planned
- Area: DIAdem Reviewer Station entry (ADR-0097; G25)
- Statement: The extension shall detect whether a 64-bit DIAdem release that the pinned DIAdem Reviewer Station supports is installed and set `labviewBenchmarkActor.diademAvailable`, without starting DIAdem or reading its license.
- Rationale: The operator's grant G25 (svelderrainruiz/ecosystem-ops#56) brings the DIAdem Reviewer Station
  (DRS) to DIAdem license holders through LBA 3.0.0. DIAdem and the NI License Manager enforce the license, so
  LBA only detects DIAdem and offers the station where it can run (ecosystem SYS-REQ-071; discussion #25, D13;
  DRS ADR-0017).
- Acceptance Criteria:
  - Detection runs on Windows at activation. It reads only the 64-bit registry view: the registration of the
    `DIAdem.ToCommand` ProgID and the version of the DIAdem it registers.
  - It compares that version with the releases that the pinned station's `diadem-support.json` names, and sets
    the context key `labviewBenchmarkActor.diademAvailable` to true only for a named release.
  - It creates no `DIAdem.ToCommand` object, starts no DIAdem process and reads nothing of the license.
  - The key is false on Linux, macOS and Codespaces, and when the registration is absent, unreadable or names a
    release that the station does not support.
  - While the key is false, both station commands are hidden from the Command Palette and every menu, and
    nothing prompts or warns.
- Verification: Planned. `npm test` with the registry read stubbed: no registration, a 32-bit registration only,
  an unsupported release, a supported release and a platform other than Windows. Each case asserts the key, the
  commands' visibility, that no process starts and that nothing prompts (T-118). A check by hand on a license
  holder's machine with a supported DIAdem is recorded without data; no release gate needs DIAdem.

### LBA-REQ-119: A capture opens in the DIAdem Reviewer Station

- Status: Planned
- Area: DIAdem Reviewer Station entry (ADR-0097; G25)
- Statement: The extension shall offer **Open Capture in DIAdem Reviewer Station** for the latest or a picked capture, which converts the capture with the pinned station into `labviewBenchmarkActor.drsStationRoot` and opens it in DIAdem VIEW, writing nothing inside the capture's run folder.
- Rationale: A license holder reviews a capture's frames, curves and traces on one time base in DIAdem VIEW.
  DRS ADR-0016 lets data flow only one way, from LBA's files to the station, which writes only under
  `<stationRoot>`. Ecosystem SYS-REQ-074 keeps the captures and the station's output on the holder's machine
  (discussion #25, D13; DRS ADR-0017).
- Acceptance Criteria:
  - The command offers the latest capture and a pick of the captures under the capture storage root.
  - Before the station runs, the pin is checked (LBA-REQ-121), and `labviewBenchmarkActor.drsStationRoot` must
    be an absolute folder that is neither equal to nor inside a run folder (a folder holding a run marker such
    as `capture.json`, wherever it is). Otherwise the command refuses, as DRS-REQ-014 refuses such a root.
  - The extension runs the pinned station's entry command with the run folder and the station root
    (DRS ADR-0017). The station converts the capture into the station root and opens it in DIAdem VIEW. The
    extension reads back only the exit code and its one line of cause.
  - The extension writes nothing inside the run folder: every file in it keeps its name, size and SHA-256, and
    no file is added.
  - A refusal or a station failure, such as a non-zero exit, gives a one-line cause and a fix hint in a warning
    and in the Output channel.
  - When the station refuses a run because its DETT `.det` and `.txt` pair is missing (the run has no UTC
    offset) or its `.txt` was exported in relative time, the fix hint is the DETT export step: File » Export
    (Ctrl+E) into the same `NITraces` folder, keeping DETT's default time format `HH:mm:ss.fffffff`. It does not
    suggest `--utc-offset`, which the entry command cannot take (#194).
  - The command sends no capture byte over the network.
- Verification: Planned. `npm test` with a fake station: a read-only synthetic run folder listed before and
  after the run; station roots that are empty, relative, equal to a run folder and inside one; a non-zero exit
  with its line of cause; a refusal for a missing DETT pair, whose hint is the export step; and no network call (T-119). The DIAdem VIEW part is checked by hand on a license
  holder's machine and recorded without data, as DRS checks its layouts; no release gate needs DIAdem.

### LBA-REQ-120: The ecosystem's requirements open in the DIAdem Reviewer Station

- Status: Planned
- Area: DIAdem Reviewer Station entry (ADR-0097; G25)
- Statement: The extension shall offer **Review Ecosystem Requirements in DIAdem**, which opens a requirements snapshot in the station's Ecosystem Review: the file named by `labviewBenchmarkActor.requirementsSnapshot` when it is set, else the latest ecosystem release asset `ecosystem-requirements.json` whose SHA-256 matches that release's `SHA256SUMS`.
- Rationale: G25 asks that a reviewer can see each ecosystem repository's requirements status and API
  confidence level. One builder computes them. Each ecosystem release carries a public snapshot whose SHA-256 is
  in `SHA256SUMS` (ecosystem SYS-REQ-067), and the concentrator builds a local one, private repositories
  included, that stays on the operator's laptop (SYS-REQ-070). The station only shows a snapshot
  (DRS ADR-0018).
- Acceptance Criteria:
  - When `labviewBenchmarkActor.requirementsSnapshot` is set, the extension reads that local file and downloads
    nothing.
  - Otherwise it downloads, without credentials, the asset `ecosystem-requirements.json` and `SHA256SUMS` of the
    latest release of github.com/svelderrainruiz/ecosystem into its global storage. It uses the asset only when
    its SHA-256 matches its line in `SHA256SUMS`.
  - A mismatch, a missing asset or line, an unreadable file and a `schema` other than `ecosystem-requirements@1`
    are each refused with a one-line cause before the station runs. A failed download names the setting as the
    fix.
  - The extension runs the pinned station's `tools/open-requirements.ps1 -Snapshot <file> -StationRoot <root>`
    (DRS-REQ-022), with `labviewBenchmarkActor.drsStationRoot` as the root, and reads back only its exit code
    and its one line of cause.
  - The extension passes the snapshot to the station unchanged and computes no status or level. The station
    shows every confidence with its label: `heuristic` below L4.
  - Nothing is written into a run folder, and nothing is sent but the download requests.
- Verification: Planned. `npm test` with a fake release server and a fake station: a set setting with no
  download, a matching asset, a changed byte, a missing `SHA256SUMS` line, an unknown schema and an offline host
  (T-120). The Ecosystem Review layout and its labels are checked by hand on a license holder's machine and
  recorded without data; no release gate needs DIAdem.

### LBA-REQ-121: One pinned DIAdem Reviewer Station release is checked before each run

- Status: Planned
- Area: DIAdem Reviewer Station entry (ADR-0097; G25)
- Statement: The extension shall carry one pinned DIAdem Reviewer Station release named by version and SHA-256 in `drs-pin.json` and refuse to run a station whose bytes do not match.
- Rationale: One install gives a license holder the station at a version tested with that LBA, while DRS keeps
  its own repository and releases (ecosystem SYS-REQ-073; discussion #25, D14; DRS ADR-0016, ADR-0017).
  Carrying the release, instead of downloading it at first use, needs no network and keeps one trust path for
  the bytes.
- Acceptance Criteria:
  - The VSIX holds one DRS release archive, byte for byte as the DRS release published it, and `drs-pin.json`,
    which names the DRS repository, the release version, the archive's file name and its SHA-256. That SHA-256
    equals the archive's line in the DRS release's `SHA256SUMS`.
  - Before each run of the station, the extension checks the archive against the pin and every station file it
    runs against the archive. A changed byte, a missing file or a pin that names another archive is refused with
    a one-line cause, and the station does not run.
  - The VSIX holds no NI binary, help file, manual or licensed example, and no code that unlocks, checks or
    bypasses a license.
  - The first pin is DRS v0.1.0. The pin moves only after a DRS release, and the archive and `drs-pin.json` are
    replaced together. LBA 3.0.1 pins DRS v0.2.0 (#195); LBA 3.1.0 pins DRS v0.3.0 (#216).
- Verification: Planned. `npm test` with a synthetic archive and pin: a matching archive, one changed byte in
  the archive, one changed byte in an unpacked station file, and a pin that names another archive (T-121). At
  release, the packaged VSIX's file list is inspected for the archive, `drs-pin.json` and the absence of NI
  content.

### LBA-REQ-122: DETT records the workload interval of an opted-in LabVIEW run

- Status: Proposed
- Area: Capture / trace recording (ADR-0098; DRS ADR-0014)
- Statement: On a supported Windows host with `labviewBenchmarkActor.dettTrace` enabled, the extension shall
  record the workload interval of an opted-in LabVIEW run with DETT and save one `.det` trace and its `.txt`
  export under the run folder's `NITraces` directory.
- Rationale: DETT has no documented automation API, and ADR-0014 requires traces to be paired, time-aligned,
  kept with the run and accepted without silently overwriting evidence. DETT cannot connect until the target's
  VI Server is available, so this trace covers the workload interval after LabVIEW is ready, not cold startup.
- Acceptance Criteria:
  - LabVIEW's VI Server is available and owned by the launched LabVIEW process; DETT connects to its exact
    application instance, starts tracing, and reports the active state before LBA starts the workload/capture
    interval.
  - The workload/capture interval ends before DETT stops. The host-clock trace start and stop are recorded in
    capture metadata, and the trace interval encloses the workload interval.
  - With `ioTrace` off, the newly created `NITraces` directory contains exactly `dett.det` and `dett.txt`.
    With `ioTrace` also enabled, it additionally contains `iotrace.nitrace` and `iotrace.csv` (LBA-REQ-126).
    An existing file is refused, never overwritten. The DETT export uses absolute time, Tab delimiter and
    the DRS-required columns.
  - DRS accepts the run folder under DRS-REQ-009. The trace is explicitly not evidence of LabVIEW cold-start
    duration.
- Verification: Planned (T-122). Host-free tests use a UIA driver stub and assert operation order, output names,
  metadata timing and overwrite refusal. A laptop demonstration uses only an operator-approved real, safe run;
  it records a verdict and counts only, with no paths, screenshots, trace contents or VI names.

### LBA-REQ-123: DETT starts only with the approved profile

- Status: Proposed
- Area: Capture / trace recording (ADR-0098; DRS ADR-0014)
- Statement: Before starting a DETT trace, the extension shall configure and read back the approved capture
  profile and export options.
- Rationale: DETT defaults include event types beyond the requested set and retain only 100,000 events by
  default, discarding the oldest. Profile read-back and Stop Tracing on capacity prevent silent omissions.
- Acceptance Criteria:
  - The proposed profile selects Errors (Show all), Memory Allocations (threshold 1,000 bytes), Queues and
    Notifiers, Reference Leaks, User-Defined Trace Events and VI Execution.
  - Event Structures and User Events are deselected; VIs is set to Show all.
  - Maximum Events is 1,000,000, When Exceed Limit is Stop Tracing, and logging is off.
  - The General options are Absolute time and Tab delimiter.
  - No trace starts unless every profile value reads back as required. Ecosystem discussion #25 D16 approved
    this profile for implementation on 2026-12-06; a live trace needs its own authorization.
- Verification: Planned (T-123). Replay a names-and-IDs-only UIA tree through a fake driver; assert every value,
  default correction, read-back failure and fail-closed path. The live UI identifiers are not yet verified.

### LBA-REQ-124: DETT automation proves process and desktop ownership

- Status: Proposed
- Area: Deployment / safety (ADR-0098)
- Statement: The extension shall refuse DETT tracing unless it can prove that the configured LabVIEW VI Server
  and DETT processes belong to this run and that the Windows session can be safely driven.
- Rationale: A listening TCP port does not identify its LabVIEW owner, and UI automation must not control an
  unrelated process or operate against an unknown dialog.
- Acceptance Criteria:
  - The runner reads the launched LabVIEW version's `LabVIEW.ini` for the VI Server port; it does not hard-code
    3363. The port is unused before launch and is owned by the launched LabVIEW PID afterwards.
  - The runner selects the exact application instance in DETT; it does not rely on automatic selection. It
    refuses when the instance is absent after refresh and a bounded wait.
  - It refuses an already-running DETT, an unsupported DETT version (initial support: 26.3), a disabled or
    inaccessible VI Server, a locked or non-interactive session, or an unknown dialog. Each refusal has a
    distinct exit code and one cause line.
  - It uses UI Automation patterns only, never synthetic keystrokes or mouse input. It never stops a process
    it did not start and never saves, discards or closes LabVIEW files.
- Verification: Planned (T-124). Stub process, port-owner and desktop probes to test every refusal and the
  admitted case; assert no process outside the run is stopped and no input is synthesized.

### LBA-REQ-125: Workload failures retain trace evidence and status

- Status: Proposed
- Area: Capture / agentic infrastructure (ADR-0098; ADR-0099; LBA-REQ-055)
- Statement: The extension shall run an agent-supplied workload command inside a DETT-assisted capture and
  preserve the DETT pair, and the NI I/O Trace capture and export when enabled, when that command fails or
  times out.
- Rationale: Agents need a bounded, repeatable way to exercise a LabVIEW workload while preserving partial trace
  evidence and receiving the workload and trace outcomes independently.
- Acceptance Criteria:
  - The command is an argument vector executed without a shell and has a finite timeout.
  - A normal exit, timeout, thrown failure or runner error always attempts DETT Stop, Save and Export and, with
    I/O Trace enabled, its end marker, Stop Tracing, Close IO Trace and CSV export, before cleanup. A cleanup,
    save or export failure is reported and never presented as success.
  - `capture-status.json` carries the workload outcome (exit code, timeout or error) separately from each
    trace's outcome (`complete`, `overflowed` for DETT, `partial` or `failed` with cause).
  - MCP returns only status and counts. It returns no run paths, VI names or trace contents; trace files stay
    under the run folder.
- Verification: Planned (T-125). Inject normal, non-zero, timed-out and throwing workloads, plus DETT
  Stop/Save/Export and I/O Trace stop/close/export failures; assert the cleanup order, output files when
  possible, truthful statuses per trace and pathless MCP responses.

### LBA-REQ-126: NI I/O Trace records the same workload interval beside DETT

- Status: Proposed
- Area: Capture / trace recording (ADR-0099; DRS ADR-0014)
- Statement: On a supported Windows host with `labviewBenchmarkActor.ioTrace` and
  `labviewBenchmarkActor.dettTrace` enabled, the extension shall record NI I/O Trace over the same workload
  interval as DETT and save one `.nitrace` capture and its `.csv` export under the run folder's `NITraces`
  directory.
- Rationale: DRS ADR-0014 expects the I/O Trace capture beside the DETT pair, recorded in the same session.
  NI documents the NI I/O Trace VIs (Launch IO Trace, Start Tracing, Log Message, Stop Tracing, Close IO
  Trace) but no command line or COM interface, and documents export only in the I/O Trace UI. Start Tracing's
  Capture to File keeps every call, while the capture window keeps 1,000 by default.
- Acceptance Criteria:
  - The runner calls only NI's I/O Trace VIs, from the source-only helper VI `LBA_IOTrace.vi`, which LabVIEW
    CLI `RunVI` runs with `-LabVIEWPath` and `-PortNumber` of the LabVIEW process proven by LBA-REQ-124. Each
    CLI call has a finite timeout, and the CLI log is written outside `NITraces`. No undocumented I/O Trace
    interface is used, and the VSIX contains no NI VI.
  - Start Tracing (Capture to File, file write mode `create`) writes `NITraces\iotrace.nitrace`, and Log
    Message writes a begin marker, before the workload/capture interval starts. After it ends, an end marker,
    Stop Tracing and Close IO Trace follow. The host-clock start and stop are recorded, and the I/O Trace
    interval encloses the workload interval.
  - LBA reopens `iotrace.nitrace` in I/O Trace (File » Open) and exports `NITraces\iotrace.csv` (File » Export,
    Comma Delimited) through UI Automation patterns. `NITraces` then holds exactly `dett.det`, `dett.txt`,
    `iotrace.nitrace` and `iotrace.csv`; an existing file is refused, never overwritten.
  - The status is `complete` only when every helper call exited 0, the export exists, and both markers appear in
    it; otherwise it is `partial` or `failed` with cause. LBA never reads the `.nitrace`.
  - DRS accepts the run folder (DRS-REQ-009) and times the CSV calls (DRS-REQ-008).
- Verification: Planned (T-126). Host-free tests use a fake CLI and UIA driver and assert the call order, marker
  nonce, fixed names, create-mode refusal, CLI log location and status rules. A laptop demonstration uses only an
  operator-approved real, safe run and records a verdict and counts. It must also confirm that the installed I/O
  Trace's CSV export carries Log Message entries; if it does not, this requirement is revised before
  implementation is accepted.

### LBA-REQ-127: NI I/O Trace runs only on an exclusive instance with verified options

- Status: Proposed
- Area: Deployment / safety (ADR-0099; ADR-0098)
- Statement: The extension shall refuse any NI I/O Trace launch without a run-scoped safe-start confirmation,
  and refuse recording unless no NI I/O Trace instance runs before the run, no LabVIEW process other than the
  launched one runs, and the documented I/O Trace capture options read back as required.
- Rationale: NI allows one I/O Trace instance, and Launch IO Trace launches it only when none runs, so a
  running instance belongs to someone else. I/O Trace records the NI API calls of the machine's applications
  and slows the application and the whole system. NI's pause-and-dialog error action would block an unattended
  run, and Large buffer mode records up to 64 KB of each buffer. Capture on at launch would start before the
  interval, and a split log continues in `*.000001.nitrace`, which DRS-REQ-009 refuses as a second `.nitrace`.
  NI documents these options only in Tools » Options, changeable while capture is stopped, and Start Tracing has
  no input for them. Launch IO Trace has no capture-off input, so a post-launch check cannot prevent recording
  or writing to the previous logging destination during startup.
- Acceptance Criteria:
  - The runner refuses when an I/O Trace process exists before `launch` or a LabVIEW process other than the one
    it launched is running.
  - Before every launch, including the export relaunch, require confirmation from the operator or a separately
    authorized setup executor that capture on launch and Log to File were verified off for the current Windows
    account and installed I/O Trace, the application was closed, and preferences have not changed since.
    Confirmation is scoped to this run, expires at its end and is not reusable for another run. Missing,
    invalid or revoked confirmation refuses before the helper's launch call. A default setting is not evidence.
    Preparation is separately authorized: opening an unprepared instance may itself capture. The runner never
    launches to obtain confirmation or writes preferences to prepare the application.
  - After Launch IO Trace and before Start Tracing, the runner reads back, without changing them: Start I/O
    Trace with capture on = off; Action to Take on API Error = Continue capturing and ignore error; Buffer Limit
    Per Parameter = Small buffer; Log to File = off; Split Contents Across Multiple Files = off. It cancels the
    Options dialog. A mismatch refuses the run and names the option.
  - If capture is unexpectedly active after launch, do not open Options while it is active. Unexpected capture
    or a startup-option mismatch invalidates confirmation; stop/close only the owned instance, do not retry
    automatically, and report failure with possible launch-time capture. Do not claim the refusal prevented
    recording or remove files from a previous logging destination.
  - Each refusal (missing/invalid confirmation, existing I/O Trace, other LabVIEW process, unexpected capture,
    option mismatch, failed or timed-out CLI call) has a distinct exit code and one cause line. LBA-REQ-124's
    desktop, dialog and no-synthetic-input rules apply.
  - The runner never writes I/O Trace options and never stops an I/O Trace or LabVIEW process it did not start.
  - `capture-status.json` marks the run `ioTraceActive: true`, so its timings are not taken for untraced ones.
- Verification: Planned (T-127). Stub run-scoped confirmation, the process list, CLI results and an Options UIA
  tree, including a launch that would immediately capture/log. Assert missing or stale confirmation prevents
  both initial and export launches, and unexpected capture is reported truthfully with owned-instance cleanup
  and no automatic retry. Assert each refusal, no option write, no previous log removal, no foreign process
  stopped and the `ioTraceActive` flag. The live I/O Trace UIA identifiers are not yet verified.

### LBA-REQ-128: A capture's TDMS writer that stops or stalls is in capture-status.json

- Status: Proven
- Area: Capture / agentic infrastructure (capture lifecycle, `capture-status.json`)
- Statement: The extension shall record in `capture-status.json` when a capture's TDMS writer stops or commits no frame for longer than its stall threshold while frames still arrive, with the reason, the stop code, the frames written and the time of the last frame written.
- Rationale: TDMS is a copy for review and gives way to the PNG capture (LBA-REQ-110), so a TDMS stop
  never stops the capture: it was named in one warning and an Output line, and its code reached only
  `tdms.json` at Stop. An agent polling `capture-status.json` saw a healthy capture. A live capture showed
  TDMS commits stalling while frames continued, with no stop event, so nothing at all said that TDMS had
  stopped writing (svelderrainruiz/labview-benchmark-actor#182).
- Acceptance Criteria:
  - `capture-status.json` gets an optional `tdms` object, in the capturing beacons and in the final
    `stopped` or `failed` beacon; the schema id (`capture-status@1`) and the top-level states do not
    change. Its fields are `state` (`writing`, `stalled` or `stopped`), `code` (the code TDMS stopped
    with, as in `tdms.json`, such as `TDMS_LOW_SPACE`, `TDMS_WRITE` or `TDMS_WORKER`; null unless
    stopped), `reason` (why it stopped or stalled; null while writing), `framesWritten` (TDMS frames
    committed), `lastFrameAt` (ISO capture time of the last frame committed, or null), `stallThresholdMs`
    and `updatedAt` (when the status was read). A capture with TDMS off, or on Wayland, has no `tdms`.
  - The capturing beacon gets `tdms` (`writing`, 0 frames) as soon as the TDMS sink is created. A sink
    that cannot start is `stopped` with code `TDMS_START` and its error as the reason; its `updatedAt`, as
    a running sink's, is when each beacon read it.
  - When TDMS stops during the capture, the sink passes its code to the extension, the Output line reads
    `TDMS: stopped (<code>): <reason>`, the warning is unchanged and the capturing beacon is rewritten
    with `tdms` `stopped`, the code and the reason.
  - TDMS is `stalled` when a frame it could take (the first of a new second of its stream) has waited for
    a commit for longer than `stallThresholdMs`, and a later such frame is not handed to its worker (PNG
    backlog, a busy worker or its RAM). Frames are seen as they arrive, before their PNG file is written,
    so a PNG write that never completes does not hide a stall. The first frame of each second of a stream
    to arrive is awaited, with its arrival time, until it or a later frame of that second is offered, or a
    frame of that second is handed over; while the oldest awaited frame has waited for longer than the
    threshold, each later frame that arrives counts as not handed over. A frame of a second TDMS has already
    taken is not awaited: after a pause, the next such frame skipped for the backlog is no stall, and slow
    PNG writes of such frames do not restart the wait of a frame awaited behind them. A frame the ring
    defers because it is full is never offered, so it is not awaited: it counts as not handed over when it
    arrives, and the frame handed over after a pause that follows it is no stall. Only frames the ring holds
    to write are awaited, so the ring's capacity bounds them. A commit while a frame TDMS could take is
    still awaited, or handed over and not answered, does not end the wait: the stall is measured from the
    oldest awaited frame's arrival or from the last commit, whichever is later, not from the next frame to
    arrive. The wait ends only when no frame is awaited or in flight and none was skipped or deferred since
    the last commit. The
    threshold is 20 s (`TDMS_STALL_MS`): 20 periods of TDMS's one
    frame a second, twice the ten a frame source gets (LBA-REQ-116), since TDMS gives way on purpose and a
    large frame takes a while to decode and write. A stall is told once, with the Output line `TDMS:
    stalled: <reason>, after N frame(s)[, the last at <ISO time>]; the PNG capture goes on` and a rewrite
    of the capturing beacon; the next commit marks it `writing` again with the Output line `TDMS: writing
    again: N frame(s), the last at <ISO time>` and a rewrite. Frames that stop arriving are the frame
    source's stall (LBA-REQ-116), not TDMS's. The streams share one status: a commit on any stream ends a
    stall. Once Stop has started, neither is told: a commit then (a reply still on its way) still updates
    the status the stop beacon reads.
  - Every capturing beacon, including the frame-source rewrites of LBA-REQ-116, reads `tdms` when it is
    written, through the one ordered write chain, so a beacon never holds an older TDMS status than the one
    before it. No capturing beacon is written once Stop has started, or after a failed start: a rewrite
    still queued, or waiting for the beacon builder, when Stop starts is dropped.
  - The `stopped` or `failed` beacon reads `tdms` after the sink has finished, so it holds what
    `tdms.json` holds: a stop at Stop (`TDMS_FINISH`, `TDMS_VERIFY`, `TDMS_SUMMARY`) is `stopped` with
    its code, and a stall that lasted until Stop stays `stalled`. Its `framesWritten` and `lastFrameAt`
    describe the series as Stop left them (`lastFrameAt` is `tdms.json` `lastCaptureMs`), so a frame
    recovered from a journal after the worker died counts. The beacon of a start that failed has no
    `tdms`, as it has no `frameSource`.
  - The capture-status self-test validates `tdms`: a wrong state, count or time, a stop without a code or
    reason, a stall with a code, or a code or reason while writing is refused.
- Verification: `node test/capture-tdms.mjs` (the sink on a fake worker and clock, and the ring telling
  frames as they arrive), `node test/extension-activation.mjs` (captures whose TDMS stops on a palette
  frame, cannot start, stalls until Stop, stalls then writes again, commits during Stop, and stops just
  before Stop), `node test/branch-coverage.mjs` and the capture-status self-test in the gate
  `handoff-capture-status` (T-128).

### LBA-REQ-129: The developer is guided to save the traces, which are checked before DIAdem

- Status: Planned
- Area: DIAdem Reviewer Station entry (ADR-0100; ADR-0097)
- Statement: The extension shall guide the developer, when a capture stops, to save the manual DETT and NI I/O Trace files into the run's `NITraces` folder, check them with the pinned station's read-only trace check, and gate **Open Capture in DIAdem Reviewer Station** on the check's verdict.
- Rationale: DETT and NI I/O Trace are still saved by hand; automated tracing (LBA-REQ-122 to LBA-REQ-127)
  stays Planned. Both 3.0.0 release checks went wrong at this step: the traces were saved in the wrong
  places and nothing said where they belonged (#191, #193), and a missing DETT `.txt` export surfaced only
  when the station's entry refused the run (#194). The station's read-only trace check, `drs-trace-check@1`
  (DRS-REQ-024), judges a run's traces, so LBA guides the save and asks the station before DIAdem opens
  (#196).
- Acceptance Criteria:
  - When a capture stops on Windows, the extension creates the run's `NITraces` folder and shows a "Save
    your traces" guide with Copy NITraces path, Reveal in File Explorer, Show steps and Check traces. It
    shows again after each action until it is dismissed, another capture starts or the extension
    deactivates.
  - Show steps lists a step for before each capture (in NI I/O Trace, with capture stopped, raise Call
    history depth in Tools » Options above the calls the capture will make, or turn on logging to a file,
    citing "Capture Options" in the NI I/O Trace help), the DETT steps (save the `.det` into `NITraces` with
    its default name, then File » Export, Ctrl+E, the `.txt` with an absolute time of day and the Tab
    delimiter) and the NI I/O Trace steps (save the `.nitrace`, then File » Export the comma-delimited export,
    into the same folder). It links NI's page on saving or exporting DETT trace data.
  - While the guide is open, the extension lists the trace files in `NITraces`. A set whose names, sizes and
    write times have not changed for 2 s (30 s while a `.det` lacks its `.txt` or a `.nitrace` its export) is
    checked once. Any change starts the wait again and makes the set due again, so a file saved again in place,
    or a set removed and saved back, is checked again; checks never overlap.
  - Every check of a run (automatic, from the guide, the status bar item, **Check Traces for Capture** or the
    gate before DIAdem) runs one at a time, keyed by the run folder's real path (through a junction or symbolic
    link, lower-cased on Windows; the absolute path if it cannot be resolved), so every spelling of the run is one
    run. A request while a check of the run is running waits for it, then
    gets one fresh check, shared by every request that waited, so the gate judges the files after its request.
    The Output channel and the status bar take only the result of the most recently started check.
  - A check runs the verified pinned station's `tools/check-traces.ps1 -RunFolder <run folder>`, with
    `-ExpectUtcOffset` as one argument from a valid matching pair of capture-recorded UTC offsets when
    present (ADR-0102). Missing historical offsets are not inferred from the review host; partial,
    invalid or changed offsets yield a check error. Only one stdout line in the `drs-trace-check@1` shape, whose verdict matches its
    findings, with an empty stderr is accepted.
  - **Check Traces for Capture** (Windows) checks the latest or a picked run, or the run ID or `"latest"` that
    a programmatic call passes. When `labviewBenchmarkActor.captureStorageRoot` is not an absolute folder path,
    it says so by the setting's name, never with the rejected value.
  - **Open Capture in DIAdem Reviewer Station** checks the chosen run first. A `fail` keeps DIAdem closed and
    shows each failing finding with its fix. A `warn` other than the lone `no-traces` finding asks in a modal
    that shows each finding with its fix, and opens only on Open anyway. A `pass`, or a `warn` whose only
    finding is `no-traces`, opens without asking and says that traces are optional. A check that cannot run
    asks the same way, with its cause.
  - The verdict that opens DIAdem is bound to the files present at launch. Each check records the identity of
    the set it read: every file under `NITraces`, subfolders included, by sorted relative name with its size
    and write time. Before DIAdem starts, after Open anyway or a verdict that opens, the identity is read again;
    if it changed, or a newer check of the run started, the run is checked again through the same queue and the
    rule above applies to the new verdict (a `fail` blocks, a `pass` or the lone `no-traces` warn opens, any
    other `warn` asks again). This guard runs again after the station's preparation (station root validation and
    the pinned package's hash verification), immediately before the station starts, with nothing awaited between
    it and the launch; when it declines, nothing is started. After five such checks in a row, counted over both
    runs of the guard, DIAdem is not started and the developer is asked to open the capture again once the traces
    are saved.
  - A pinned station without `tools/check-traces.ps1` (DRS v0.1.0) is named ("The pinned station cannot check
    traces"), the guide still shows, and DIAdem opens as before.
  - The Output channel and a status bar item get the verdict, the trace kinds found, the aggregates and each
    finding with its fix; the item checks the run again when clicked. No path or trace content is shown or
    logged: in the cause of a check that cannot run, the run folder and the station paths (matched without regard
    to case, with whatever follows them after `\` or `/`) and every other drive or UNC path (`\\host\share` or
    `//host/share`) are redacted, a quoted one whole and an unquoted one up to the end of its clause (the next
    quote, `;`, `|` or line end), including paths with spaces. A URL such as `https://host/page` stays. A quote
    closes a quoted path only when whitespace, `,`, `;`, `:`, `.`, `)`, `|` or the end of the text follows it (so
    `O'Brien` stays inside the path), and a quoted path that never closes is redacted to the end of its line. A
    cause longer than 2,000 characters is cut there and marked ` (truncated)` before a single linear scan redacts it.
- Verification: Planned. `node test/drs-runtime.mjs` (the result's validation, the gate, the text, the UTC
  offset, the folder watcher on a fake clock, and the station call on a package fixture with and without
  `tools/check-traces.ps1`) and `node test/extension-activation.mjs` (the guide's actions and automatic check,
  the gate for `fail`, `warn`, `pass`, no traces, a station that cannot check and a check that cannot run, and
  Check Traces for Capture), with a fake station check that follows `drs-trace-check@1` (T-129).
  `node test/drs-trace-check-real.mjs` (#195) runs the real `tools/check-traces.ps1` from the pinned DRS v0.3.0
  (#216) archive through `checkDrsTraces` on synthetic `run-<uuid>` folders: no traces is a `warn` with only
  `no-traces`, two `.det` files a `fail` with the `nitraces` `two-traces` finding, `-ExpectUtcOffset:-05:00` is
  accepted, a folder not named `run-<uuid>` is refused with a cause naming no path, a run with capture UTC
  offsets, a text-only DETT export and a decimal-comma NI I/O Trace XML split set is a `pass` dated by the capture
  offset, and no run folder changes.
  The repeated stage 6 capture on 3.0.1 is the demonstration on the laptop, recorded as a verdict only.

### LBA-REQ-130: Issues are filed only on the four allowlisted repositories

- Status: Proposed
- Area: Issue filing
- Statement: The extension shall create issues and comments only on
  `labview-benchmark-actor-plugins/labview-icon-editor`,
  `labview-benchmark-actor-plugins/actor-framework`,
  `labview-benchmark-actor-plugins/diadem-reviewer-station` and
  `svelderrainruiz/labview-benchmark-actor`, and refuse every other
  target, including every `ni` repository, before sending any GitHub request
  that writes.
- Rationale: The copies are frozen, permanent homes for these issues; a report
  or finding must never reach ni (#203, epic #202 operator decision 1).
- Acceptance Criteria:
  - One code constant holds the four exact case-insensitive owner/name pairs.
    No prefix/substring match, trimming, URL decoding, configurable allowlist
    or bypass; malformed targets, look-alikes and foreign forks are refused.
  - Immediately before every issue or comment write, resolve the requested
    target using `GET /repos/{owner}/{repo}`. Require HTTP 200 and a string
    `full_name` that equals the requested pair without regard to case.
    Renames, transfers, different allowed names, invalid responses and failed
    resolution produce a one-line refusal and zero write requests.
  - Each write method takes the current confirmed target, checks it anew and
    resolves it anew; an earlier success cannot authorize an edited preview
    target or a target whose remote name changed. Redirects are disabled on
    GET and POST; no write retry follows a redirect or uncertain outcome.
  - GitHub drops labels silently when the account lacks push access. An
    issue with labels is therefore refused before the POST unless the
    resolution reports `permissions.push`. A created issue that lacks a
    requested label is reported by number as an error and never re-filed.
  - Each allowed repository actually receives the intended fake issue/comment
    POST after a successful GET in host-free tests; refusals send zero writes.
    Reads of `ni/actor-framework` remain possible with no POST/PATCH/PUT to ni.
- Verification: `test/github-issue-writer.mjs` (T-130), through an injected
  recording transport; no network or customer payloads.
- Change Guidance: Keep this slice to the reusable boundary (ADR-0101). Preview/confirmation, account
  identity, evidence handling, dedup and filing commands are later issues;
  this requirement does not claim their UI or live acceptance.

### LBA-REQ-131: Every issue is previewed and confirmed, and filed as the VS Code GitHub account

- Status: Planned
- Area: Issue filing
- Statement: The extension shall create an issue or comment, as the GitHub
  account signed in to VS Code, only after showing the developer its target,
  title, labels, body and every attachment and receiving the developer's
  explicit confirmation for that issue or comment.
- Rationale: Issues on the public copies are permanent and carry the
  developer's name (#204, epic #202 operator decision 2; ADR-0105).
- Acceptance Criteria:
  - `fileWithConfirmation` builds one frozen preview and calls the confirm step
    once per issue or comment; only `confirm` writes, and it writes the frozen
    preview's target, title, labels and body, not the caller's request.
  - The VS Code confirm step shows the preview in a read-only document, waits
    for a non-modal `Review complete` so the whole preview can be scrolled,
    then asks in a modal whose only action names the target or `#n`;
    dismissing either step cancels. Confirmations run one at a time and name
    the fingerprint.
  - The only credential is `vscode.authentication.getSession('github',
    ['public_repo'], { createIfNone: true })`. A missing or declined session
    refuses with zero requests; no token is read from settings, environment,
    disk or the gh CLI.
  - Every request and a check after confirmation use the account shown in the
    preview; a different account refuses with zero writes.
  - Every field of the request is copied before the first await, so editing
    the caller's request at any later point changes nothing written.
- Verification: `test/issue-filing.mjs` (T-131), fake auth and fake transport.
- Change Guidance: File Findings from Run (#205, LBA-REQ-134) calls the pipeline
  and can write publicly; #208 will call it too. Native end-to-end filing is not
  yet accepted.

### LBA-REQ-132: A finding or report already open is commented on, not filed again

- Status: Planned
- Area: Issue filing
- Statement: The extension shall offer a comment on the open issue of the
  target repository that contains the visible line
  `LBA fingerprint: <fingerprint>`, instead of a new issue, whenever one
  exists; each issue it files ends with that line.
- Rationale: Operator decision 3 (#204; ADR-0105).
- Acceptance Criteria:
  - The fingerprint is 16 lowercase hex digits; a body that already has a
    fingerprint line is refused.
  - The search lists every open issue of the target (`state=open`, 100 per page,
    at most 10 pages), skips pull requests and matches the exact whole line.
    The REST list is used instead of the search index, which lags new issues.
  - A match previews and offers only the comment on the lowest-numbered match,
    or cancel. Closed issues do not block a new issue.
  - A failed or malformed listing, or more than 1,000 open issues, refuses
    before the preview with a one-line reason (fail closed).
  - The listing is repeated after confirmation; if the duplicate changed while
    the preview was open, filing is refused with zero writes. A second filing
    of the same target and fingerprint while one is open is refused.
- Verification: `test/issue-filing.mjs` (T-132).

### LBA-REQ-133: Public evidence is limited, redacted and previewed, and needs the machine's SBOM

- Status: Planned
- Area: Issue filing
- Statement: The extension shall put in a filed issue or attachment only the
  evidence fields of operator decision 7, with local paths and user names
  redacted and screenshots limited to LabVIEW and icon editor or
  actor-framework windows, and only for runs whose capture recorded an icon
  editor or actor-framework test or benchmark run at Start, and only when a
  valid SBOM exists for the run's machine;
  any other run is refused for public repositories.
- Rationale: All four targets are public, so decision 7 is a scoped exception
  to the metadata-only rule. On 10 Dec the operator decided that filing is
  refused until a valid SBOM exists for the run's machine, the SBOM stays
  local, and public issues get only a reviewed summary and its digest (ops #78).
- Acceptance Criteria:
  - Capture Start records `labviewBenchmarkActor.runClassification` (default
    `none`; otherwise an icon editor or actor-framework test or benchmark
    run) in `capture-meta.json`, which assembly copies into `capture.json`.
    Filing reads that recorded value for the run (operator, 10 Dec) and
    refuses before any request when it is missing, unreadable, `none` or
    unknown, or differs from the request's subject and purpose. The request's
    subject and purpose are shown in the preview.
  - The body is built only from decision 7's fields: verdict and one-line
    description (required), step and NI test IDs, labelled times and
    durations, the LabVIEW, OS and commit environment, and at most 5 DETT or
    NI I/O Trace excerpts of at most 40 lines and 4,000 characters each.
    Free text, unknown fields and over-limit values are refused.
  - Title, body and run ID are redacted before the preview: `file://` URIs,
    Windows drive, forward-slash, drive-relative and UNC paths, `~` and
    POSIX absolute paths, also inside Markdown code, become
    `<local path>`, as do drive-relative `C:dir` and `~user/` paths. Each
    path is redacted to the line end, because spaces, quotes, apostrophes,
    backticks, `|` and extension-like text can be part of a name.
  - Every field but the fenced excerpts is escaped so it renders as plain
    text: no image, link, HTML, mention or issue reference (`@` and `#`
    become fullwidth `＠` and `＃`). A body over
    GitHub's 65,536 characters, or a title over its 256, is refused before
    any request. A root or drive followed by spaces starts a path when a
    later separator is attached to a name (`/ Secret Client/x`), and so
    does `scheme:///` with an empty host. The OS user names and the GitHub login become
    `<user>`.
  - Attachments and screenshots are refused while #221 holds, so the preview
    lists none and none can be uploaded.
  - Without a machine-SBOM check, or when it fails or returns anything but a
    lowercase SHA-256, filing is refused before any request. The body carries
    only `LBA machine SBOM: sha256:<digest>`.
  - The check runs again after confirmation; if it now fails or returns a
    different digest than the preview showed, filing is refused with no write.
- Verification: `test/issue-filing.mjs` (T-133), redaction corpus and refusals.
- Change Guidance: The machine-SBOM provider is LBA-REQ-142 (`machineSbomProvider`);
  screenshot transport comes from #221, which is not claimed here.

### LBA-REQ-134: Findings drafts from the pinned station are chosen and filed one by one

- Status: Planned
- Area: Issue filing
- Statement: The extension shall file a finished run's findings only from the
  pinned station's `drs-findings-draft@1` drafts for that run, after the
  developer chooses each finding and its target repository, and only through
  the LBA-REQ-131 to LBA-REQ-133 pipeline.
- Rationale: DRS v0.3.0 drafts markers, timing gaps and failed or warned trace
  checks read-only (`tools/draft-findings.ps1`), with stable fingerprints.
  LBA owns the GitHub side (#204), so findings reach a public repository only
  after the developer picks them and confirms each preview (#205, epic #233).
- Acceptance Criteria:
  - **File Findings from Run** (Windows) takes the latest completed capture,
    one the developer picks, or a programmatic `"latest"` or run ID. A run
    whose `capture.json` records no icon editor or actor-framework test or
    benchmark classification is refused before the station runs.
  - **Open Capture in DIAdem Reviewer Station** records, per run folder, the
    validated station root once the station confirms the review opened, and
    clears that run's record before each new review starts; an earlier
    review that finishes later cannot replace the newer review's root. The
    station runs as `draft-findings.ps1 -RunFolder <run> -StationRoot
    <that root>` from the pinned release, never with the current
    `drsStationRoot` setting. A run without a recorded review, or whose root
    is missing or now resolves to another folder, is refused before the
    station runs; LBA never recovers the root from TDMS metadata. A release without that script
    says so and files nothing; a station refusal, a non-zero exit or any
    non-blank stderr output files nothing and shows the cause without local paths.
  - The output is accepted only when it is exactly `drs-findings-draft@1`:
    known keys only, every draft for the run folder's name (`run-<uuid>`),
    each fingerprint equal to the first 16 hex digits of SHA-256 of
    `drs-finding/v1|<run>|<kind>|<locator>` (DRS's vectors are a fixture),
    no duplicate fingerprints, and every length within the schema. Anything
    else is refused and nothing is filed.
  - The drafts are offered in a multi-select list with DRS's preselection
    (timing gaps and trace checks on, markers off). Each chosen draft then
    offers the four allowlisted repositories; marker and timing-gap drafts
    propose the run's recorded subject, trace-check drafts DRS's proposal.
    Escape skips that draft; a target outside the allowlist is refused.
  - Each chosen draft becomes one evidence record (verdict, description,
    step and NI test IDs, times from capture start and UTC, durations,
    environment with the LBA and DRS versions, and trace excerpts only for
    trace checks) and goes through LBA-REQ-131 to LBA-REQ-133: preview and
    confirmation, fingerprint search (an open match gets a comment),
    redaction, and the machine-SBOM gate, bound to the digest the run's
    capture Start recorded (LBA-REQ-142).
  - The Output channel lists each draft's outcome (filed, commented,
    cancelled, skipped, refused with its cause, or unconfirmed when a write
    was sent but its result is unknown, so the developer checks GitHub
    before retrying) under a one-line summary.
- Verification: `test/finding-drafts.mjs` (T-134), `test/drs-runtime.mjs`
  and `test/extension-activation.mjs`.
- Change Guidance: DRS proposes LBA for marker and timing drafts because it
  reads a run subject that LBA does not record; `defaultTarget` corrects
  this from `meta.runClassification`. Attachments and screenshots remain
  with #221.

### LBA-REQ-141: Post-Stop NI trace inbox attachment

- Status: Planned
- Area: Windows capture evidence
- Statement: The extension shall attach the capture account's single DETT
  text export (one `.txt` of any name) and single contiguous NI I/O Trace XML
  family (`<base>.xml` and its `<base>.NNNNNN.xml` parts, any base name),
  discovered as DRS discovers them, to its reserved stopped run without
  changing source names or bytes, using verified no-overwrite publication.
- Rationale: #215 / epic #202 require post-Stop evidence without extending
  measurement time, mixing runs or silently losing the last split (ADR-0102).
- Acceptance Criteria:
  - Before writers, reserve `%USERPROFILE%\NITraces` for the exact run and
    destination across windows/reloads; reject prior traces, never delete/move
    them. Lost ownership cannot authorize retry against a later run's inbox.
  - End measurement immediately on Stop, then explicitly acknowledge finished
    writers. Track retryable pending/copied/abandoned attachment independently
    of stopped/failed workload state; block review/report completeness while
    pending or abandoned.
  - Discover names as DRS does (operator decision on #215, 2026-12-08): exactly
    one top-level `.txt` (DETT, any name) and exactly one XML family of any
    base name, `<base>.xml` plus every contiguous `<base>.NNNNNN.xml` part from
    `000001`. Match extensions and bases case-insensitively, retaining original
    names and short final parts. Refuse missing/empty/duplicate/gapped sets,
    parts without their base, a second `.txt` or XML family, a part of another
    base, a `000000` part and any leftover `.det`, `.nitrace` or `.csv` export;
    ignore other files. No NI split-size configuration, multi-candidate
    selection or payload parsing.
  - Use safe regular handles with no alias/reparse traversal, destination-volume
    staging, stable source set/length/SHA-256 verification and late-rollover
    detection. Publish the entire directory atomically without overwriting;
    identical verified retries are no-ops and any difference conflicts.
  - Persist a run-local receipt outside NITraces; recover interruptions by
    verification, delete only what the current attempt created (never an
    earlier attempt's staging or temporary receipt, which is kept and
    reported), admit one collection attempt per run folder at a time within
    one Windows session, the same session ID (console or RDP session): an
    overlapping attempt is a retryable `busy` that lists, creates and changes
    nothing, and after `io-error` with unconfirmed cleanup the caller does not
    retry until the helper's exit is confirmed; and enqueue one deduplicated
    normal check of the published run copy. A copied set is not a trace pass.
  - Record integer minutes east of UTC at Start and Stop as
    `meta.utcOffsetMinutes` / `meta.stopUtcOffsetMinutes`, both or neither,
    through capture-meta and the builder. Keep changed offsets as evidence;
    never infer missing ones from a review host or file timestamps.
  - Preserve legacy manual saves/Linux behavior. Enable the runner only with
    a compatible released DRS pin, and obtain native two-run VMware acceptance.
- Verification: Partial T-141: planner/manifest validation with DRS-parity
  any-name discovery and Windows
  interactive lifecycle offsets and station-root inbox/capture boundary controls
  are implemented. Sibling inboxes do not mark the entire profile as a run;
  actual capture origins and paths into/through NITraces remain excluded,
  including canonical targets and junction routes (ADR-0102).
  The Windows collection transaction (`src/traceCollect.ts`, ADR-0103) is
  implemented as an exported API: a Windows PowerShell 5.1 `Add-Type` helper
  with held handle-relative reparse-refusing paths, read-share-only sources
  snapshotted as each is opened (`busy`), staging/verification on the run volume (the published folder is
  listed again after hashing and once more immediately before the receipt
  rename; a file present at either listing is `conflict` and left in place;
  published members stay open read-shared only until the
  receipt is committed, so a writer, rename or delete of a member in that
  window is refused and the receipt's digests are the committed bytes, while
  membership is guaranteed only as of that last listing: an entry created
  after it is not prevented and, if it persists, makes a retry or recovery
  `conflict`, though a retry does not prove that a transient entry never
  existed; a member
  already open in another program is `conflict` with no receipt, on first
  publication and on a retry or recovery alike), withdrawal and staging
  cleanup that delete only objects this attempt's helper created (each
  re-checked by name and recorded file identity on its deletion handle),
  leaving a folder that holds anything else, or whose ownership check fails,
  in place as `conflict`; an earlier attempt's staging folder or temporary
  receipt is never opened, emptied or deleted but reported by name as
  `leftovers` once Node has received a valid `opened` (every match, never
  truncated, `[]` when there are none; omitted on a result that ended before
  it, which is not proof that the run folder holds none; each attempt uses a
  fresh generation, and an attempt that could add a fifth is refused as
  `conflict`), run admission of one attempt per run folder (a named
  `Local\` mutex keyed by the run folder's volume serial and file ID read from
  its held handle, so other spellings of the folder share it; taken before
  anything is listed and held until the terminal reply; an overlapping attempt
  is `busy` with nothing listed, created or changed, an abandoned one is taken
  over, so the leftover limit holds for the run; the scope is one Windows
  session, the same session ID (console or RDP session; `Local\` separates
  session IDs, not logons, per
  [Kernel object namespaces](https://learn.microsoft.com/en-us/windows/win32/termserv/kernel-object-namespaces)):
  attempts in other sessions are out of scope, while other credentials or
  logons in the same session reach the same mutex subject to its security
  descriptor, serialized as `busy` or, if denied, `io-error`), inbox
  recheck (`changed`) comparing only the planner's
  candidate entries, so unrelated files stay ignored while late parts,
  competing exports and late names the planner refuses as not exact Windows
  basenames (such as a trailing dot) are refused, no-replace publication, a run-local receipt
  that counts as evidence only when it is valid UTF-8 with canonical real UTC
  timestamps (`publishedUtc` read when publication is requested), recovery by
  verification, a matching-receipt no-op confirmed only after a final
  stability check, a private frozen staged manifest that callbacks cannot
  change, callbacks bounded by the deadline and the helper's exit, nothing
  sent to and no reply awaited from a helper known to have exited (a
  nonterminal reply read after its exit is not answered; its remaining output
  is only drained), a
  `verified` reply that must equal the staged manifest exactly (else
  `io-error`, unless withdrawing the folder reports `conflict`, which takes
  precedence), success only when the helper's output ends cleanly after its
  terminal message, and `io-error` with unconfirmed cleanup instead of a
  retryable refusal when the helper has not exited (the caller must not retry
  until its exit is confirmed; also after a callback exception, kept as
  `cause`), while a helper that could not be started at
  all is `io-error` with `not-started` cleanup and no wait for an exit,
  tested host-free and with the real helper on synthetic Windows trees.
  The Windows capture lifecycle (`src/traceLifecycle.ts`, ADR-0104) calls it
  when `%USERPROFILE%\NITraces` exists at Start: a durable reservation in global
  storage, claimed before the NI writers and refused while any earlier trace
  set remains (*Archive the previous traces, then recheck*; nothing deleted or
  moved) or while the collector could not collect from the capture folder or
  inbox: a junction or symbolic link (each folder `lstat`ed, no path resolved,
  so 8.3 short names pass), then the collection helper's own `open` and `abort`
  on both paths (a SUBST, network or other non-local drive, a volume that is
  not NTFS or ReFS, such as exFAT or FAT, or any reparse point; a helper that
  cannot start or answer in 30 s also refuses), bound to the run, its folder (created before it is armed) and the owning extension host's
  identity (its PID and its Windows process creation time, never the wall
  clock), taken over after a reload, a closed window or a crash whose PID
  Windows reused (a process created at another time, earlier or later), while
  a live owner, including one whose wall clock has moved, or one whose
  creation time cannot be read, keeps it (no takeover, release or abandon; the
  refusal says when the owner could not be verified), and never claimable by a
  second run while unresolved; `pending` recorded at Stop before the stopped run is
  advertised, in the reservation and a pathless run-local
  `trace-attachment.json`; a post-Stop guide stating the stop order exactly,
  whose **Traces saved** runs the collector once; any refusal stays `pending`
  with its remedy and **Retry collection** (no retry or abandon while the
  collection helper, recorded on the reservation with its PID and Windows
  creation time as soon as it is created, may still run, and a window without
  the reservation never collects; a run whose record is already `copied` or
  `abandoned` is settled, never collected again);
  **Abandon traces** with a reason records incomplete evidence (the first
  outcome wins; a run folder that cannot take it, for example moved away, gets
  it from LBA's state folder once it is back on this machine, and a run folder
  that is not there never releases a run; a record or stored outcome that
  cannot be read is never taken for no outcome: abandon and collection refuse
  the run, which stays pending, and a collection, copied or refused, never
  overwrites an outcome that appeared while it ran); `copied`
  releases the inbox and queues one check of the run copy, at most once per
  collection (a crash leaves it to Check Traces or the recheck at Open in
  DIAdem); pending runs are not checked or opened in DIAdem, abandoned runs
  open only after the operator confirms, and the report state is blocked
  while pending and incomplete when abandoned. Tested host-free
  (`test/trace-lifecycle.mjs`) and through the extension with a fake collector.
  LBA 3.1.0 bundles the compatible released DRS v0.3.0 (#216). Native VMware
  acceptance and the test VSIX (#225) remain; see ADR-0102/ADR-0103/ADR-0104
  and the full proposal. This requirement is not Proven.
- Change Guidance: Do not enable a Node path-check/copy/rename shortcut;
  collect only through `collectTraces` (ADR-0103) after the acknowledgement,
  through the ADR-0104 lifecycle.
  #206/#207 own runner integration; #208 consumes the incomplete-evidence gate.
  DRS #103 is under review and does not authorize an unreleased LBA pin.

### LBA-REQ-142: The machine SBOM is rebuilt at every capture Start and gates filing

- Status: Planned
- Area: Issue filing
- Statement: The extension shall rebuild the machine SBOM
  `%LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json` with the
  VIPM CLI at every capture Start, and give issue filing its lowercase
  SHA-256 only while that file is a CycloneDX 1.5 document whose digest is
  the one the run's capture Start recorded.
- Rationale: On 10 Dec the operator decided that filing is refused until a
  valid SBOM exists for the machine; the SBOM is one combined CycloneDX
  document per machine, built from each plugins copy's
  `runner_dependencies.vipc` with the VIPM CLI (VIPM Pro required; no Grype),
  stays on the machine and is regenerated at every capture Start
  (#242, ecosystem#106). LBA-REQ-133 consumes the digest.
- Acceptance Criteria:
  - `labviewBenchmarkActor.machineSbomCopies` (machine scope) lists the
    absolute folders of the icon editor and Actor Framework copies. Each copy
    has exactly one `runner_dependencies.vipc` at
    `.github\actions\apply-vipc\`, `Tooling\deployment\` or its root. A copy
    that is not an existing folder, has none of the three, or has more than
    one is absent with a distinct reason naming only the copy's folder name
    (#250).
  - Start rebuilds the SBOM only after every step that can refuse the Start
    (capture folder, RAM ring, LabVIEW and ffmpeg checks, the trace inbox arm
    and its confirmation, the ffmpeg arguments), so a refused or cancelled
    Start leaves the previous file and the previous run's record valid (#251).
  - Start first removes the previous file, then runs `vipm --json about`
    (exit 6 under VIPM Community, since `--json` needs Pro; an edition that
    is not Pro is refused), then for each copy
    `vipm sbom <vipc> --format cyclonedx --schema-version 1.5 --product-name
    <copy folder name> --output <work file> --timeout 120`, with
    `VIPM_NONINTERACTIVE=1`, no shell, and each call killed with an uncatchable signal 30 s after its
    CLI timeout. The per-copy documents are combined into one: each copy's
    product is a component the `lba-machine` platform depends on, identical
    packages are listed once, a bom-ref two copies use for different content
    is renamed in the later copy (a still later copy with that same content
    reuses the renamed bom-ref), and the VIPM tools are kept. The file is
    written to a work folder and renamed into place. The whole delete,
    generate, publish and hash sequence runs while the process listens on a
    named pipe (an abstract socket on Linux) derived from the canonical path of
    the SBOM folder, so every spelling of it (case, short name, junction or
    symlink) shares one lock; a folder that cannot be resolved records absent.
    Listening
    is exclusive and the OS releases it when the process ends, so a Start in
    another VS Code window waits (up to the VIPM timeout plus 30 s, then
    absent) and a crash leaves no lock to recover. Copies in folders of the
    same name get `--product-name` `<name>-2`, `-3`, and each copy's product
    stays its own component with its own dependency row.
  - When `labviewBenchmarkActor.machineSbomCopies` is empty, the copies are
    the `pluginsCopies` of the ecosystem installer's
    `%ProgramData%\VITechnologies\ecosystem\filing.json` (`schema`
    `ecosystem-filing@1`, at most 1 MiB); a missing, unreadable, non-JSON or
    other-schema file, or an empty or non-absolute `pluginsCopies`, is
    absent with a reason naming only `%ProgramData%` and makes no VIPM call
    (#247, ecosystem#106).
  - The installer inventory
    `%ProgramData%\VITechnologies\ecosystem\sbom\inventory.cdx.json`
    (subjects 2-4: plugins copies at pinned commits, installed programs,
    installer kit) is required when the copies came from the installer's
    `filing.json`; when missing, the SBOM is absent with the reason
    `%ProgramData%\VITechnologies\ecosystem\sbom\inventory.cdx.json does not
    exist; install the ecosystem kit`. With an explicit
    `labviewBenchmarkActor.machineSbomCopies` setting, a missing inventory
    remains optional. When present it is merged as one more part: its product is a
    component the `lba-machine` root depends on, and the combining rules
    above apply. An inventory that exists but is not a CycloneDX 1.5 document
    is absent before any VIPM call.
  - Whenever the installer's files are used (the copies came from
    `filing.json`, or the inventory is merged), the kit's receipt
    `%ProgramData%\VITechnologies\ecosystem\receipts\detection.json` must be
    a regular file of at most 1 MiB holding JSON with `schema`
    `ecosystem-filing-detection@1`, `capabilities.prerequisitesMet` `true`
    and an empty `capabilities.refusalReasons` array (the kit writes
    `prerequisitesMet` as "no refusal reasons"). Otherwise the SBOM is
    absent before any VIPM call: a missing receipt gives `... does not
    exist; install the ecosystem kit`, and unmet prerequisites give `the
    filing kit found: <reasons>`, naming only the kit's own reasons
    (`vipm-absent`, `vipm-not-pro`, `labview-absent`,
    `labview-activation-not-proven`) and never echoing any other value
    (#259, ecosystem D-F4). The kit still writes `filing.json` and the
    inventory when it refuses, so only the receipt carries the refusal. With
    an explicit `machineSbomCopies` and no installer inventory, the receipt
    is not read.
  - When the copies came from `filing.json`, the receipt must also hold
    `filingJson.state` `current` (#263). When no plugins copy is ready, the
    kit keeps the previous `filing.json` and records `not-written` (reason
    `no-plugins-copy-ready`) with its prerequisites met, so those copies are
    not the ones that run checked. The SBOM is then absent before any VIPM
    call with `<receipt> records that the filing kit did not write
    filing.json (no-plugins-copy-ready)`, naming only that reason, and any
    other or missing `filingJson.state` gives `<receipt> does not record that
    the filing kit wrote filing.json`. Unmet prerequisites are named first.
    Listed copies do not come from `filing.json`, so its state is not
    checked for them.
  - Subject 5: the running LBA (`labview-benchmark-actor`, the extension
    version) and the pinned DRS (`diadem-reviewer-station`, the `drs-pin.json`
    version, with the pinned package SHA-256 as a `SHA-256` hash) are
    `application` components the root depends on (bom-refs
    `lba-subject:<name>`, numbered if taken). An unreadable DRS pin is absent.
  - Any failure (no copies, a copy without a single vipc, `%LOCALAPPDATA%`
    unset, VIPM not Pro, a non-zero exit, a timeout, an invalid per-copy
    document) leaves the SBOM absent; Start still captures. Start records
    `machineSbom` in `capture-meta.json` and `capture.json`: status,
    timestamp, digest, VIPM edition, failing exit code and a one-line reason,
    never a path or user name, and logs it to the Output channel.
  - `machineSbomProvider(record)` takes the run's recorded `machineSbom` and
    refuses when it is missing, `absent` or has no valid digest, and when the
    file's SHA-256 differs from the recorded one (a later Start rebuilt it, so
    the record is stale).
  - `checkMachineSbom` / `machineSbomProvider` (vscode-free,
    `src/machineSbom.ts`) read the file at each call and return the SHA-256
    of the exact bytes validated, or a one-line refusal naming only
    `%LOCALAPPDATA%`: missing, not a regular file, over 64 MiB, not JSON, not
    `bomFormat` `CycloneDX`, `specVersion` not `1.5`, no `metadata` object, no
    `components` array, a component without `name` or with a `type` outside
    the CycloneDX 1.5 enumeration, or a
    `serialNumber` that is not a `urn:uuid`.
- Verification: `test/machine-sbom.mjs` (T-142) with a scripted VIPM CLI;
  `test/extension-activation.mjs` for the Start record. On the laptop, VIPM
  26.3.2 Pro built the SBOM from the two copies' vipc files and
  `VIPM_COMMUNITY_EDITION=1` gave the refusal (exit 6).
- Change Guidance: File Findings from Run (LBA-REQ-134) passes the provider
  the run's recorded `meta.machineSbom`; #208 must do the same. Subjects 2-4
  come only from the installer inventory (ecosystem#106); LBA does not
  inventory installed programs itself. Since #249, a missing inventory makes
  the SBOM absent when the copies came from `filing.json`; an explicit
  `machineSbomCopies` keeps it optional. Since #259, the kit's receipt
  decides whether its files may be used at all: LBA keeps its own `vipm
  --json about` Pro check, and relies on the receipt for what it cannot
  check itself (LabVIEW 2025 Q3 64-bit installed and its activation proven),
  as of the kit's last run: a later LabVIEW uninstall or lapsed activation
  is not seen until the kit next writes its receipt (#261, #263).

### LBA-REQ-143: The ecosystem UI page as a read-only MCP resource

- Status: Planned
- Area: MCP server
- Statement: The MCP server shall list the read-only resource
  `lba-ecosystem://ui/page` (`text/html`), the page that `src/page.ts` of
  the ecosystem-ui package (`ecosystem-ui-types`) renders for the package's
  reference reading (`examples/reference-reading.ts`), only while the folder
  of the `labviewBenchmarkActor.ecosystemUiRoot` setting holds both files,
  and shall read it without writing any file or taking any path from an MCP
  argument.
- Rationale: On 18 Dec 2026 the operator decided that the UI of a release
  (the TypeScript UI of the ecosystem-ui package, per the release rule of
  UI-REQ-007 in ecosystem-ops issue 106) is attached to this server as one
  read-only resource, built by a pull request. The resource follows
  ADR-0084: a fixed pathless URI, side-effect-free reads, and the folder
  given only through the stdio process environment.
- Acceptance Criteria:
  - `resources/list` lists `lba-ecosystem://ui/page` with `text/html` beside
    the capture resources only while the configured folder holds a package
    whose `src/page.ts` renders `examples/reference-reading.ts`. Any other
    folder, an empty setting or a package that renders nothing lists no such
    resource, and `resources/read` of its URI then answers -32002.
  - `resources/read` of the URI returns the page `src/page.ts` renders for
    the reading; the server writes no file and opens no network connection.
  - Measured on Node 24.19.0 with the ecosystem-ui package at commit
    6055ecd: 3088 bytes, equal to the output of its `npm run page` command.
- Verification: `node test/ecosystem-ui-page.mjs` (also in `npm test`), with
  stand-in packages written in a temporary folder; the real package's page
  is covered by its own tests. The Node version of the VS Code extension
  host is not measured by this change; a host that cannot load TypeScript
  lists no resource.

### LBA-REQ-144: Cleanroom runner volume-junction and free-space headroom pre-flight gate

- Status: Planned
- Area: Agentic infrastructure / Cleanroom runner
- Statement: Self-hosted Windows and POSIX cleanroom runner jobs executing
  `lbaworker` or LBA capture workflows shall verify volume-junction or symlink
  target integrity (`C:\VM -> D:\VM` on Windows, externalized cache/Vagrant
  roots on POSIX) and minimum OS/data volume free-space headroom before VM
  launch, failing closed on target drift or threshold breach and binding to a
  verified `ecosystem-ops/storage-relocation-receipt@1` receipt.
- Rationale: Large VMware/VirtualBox trees (`645.84 GB` on `VITLT-SERGIO`)
  exhaust OS boot volumes when left unguarded; governed pre-flight gates
  prevent mid-capture `TDMS_LOW_SPACE` or hypervisor suspend failures
  (`ecosystem-ops` ADR-097, ADR-101, ADR-102).
- Acceptance Criteria:
  - Windows runner stages invoke `Assert-VolumeJunctionHeadroom` and POSIX
    witness stages invoke `validate_volume_relocation_receipt.py` before
    `vagrant up`.
  - Missing reparse points, mismatched targets, or free space below configured
    thresholds fail closed with non-zero exit before hypervisor launch.
- Verification: Planned (`T-144`, integration with `ecosystem-ops`
  `GovernedVolumeRelocation`).

### LBA-REQ-145: Zero-GUI Windows 11 lbaworker box-seed WinRM conditioning and direct guest-IP gate

- Status: Planned
- Area: Agentic infrastructure / Cleanroom runner
- Statement: Cleanroom Windows 11 VMware box seeds hosting `lbaworker`
  (Snapshot 2 `Rev0`) shall be conditioned for unattended WinRM (`TCP 5985`,
  `Profile=Any`, `LocalAccountTokenFilterPolicy=1`) via zero-GUI offline
  VMDK/registry injection and verified against the guest's direct VMnet IP
  (`:5985`) before executing LBA, DETT, or DIAdem runner stages.
- Rationale: Cloned Windows 11 virtual NIC MACs trigger NLA `Public` firewall
  classification blocking TCP `5985`, host `127.0.0.1:55985` `vmnat.exe`
  listeners accept sockets even when the guest port is closed, and Workstation
  25 `nogui` MKS attachment cannot render interactive consoles (`ecosystem-ops`
  ADR-102).
- Acceptance Criteria:
  - Box seeds materialize non-destructively via `vmrun clone ... linked
    -snapshot=lbaworker` without mutating suspended `.vmss` state.
  - Offline hive conditioning injects and self-deletes a detached one-shot
    `LocalSystem` boot hook enabling `TCP 5985` (`Profile=Any`) with zero GUI
    consoles.
  - Pre-flight rejects host `127.0.0.1:55985` false positives by verifying
    direct `<guestVmnetIp>:5985` reachability.
- Verification: Planned (`T-145`, cleanroom acceptance on `VITLT-SERGIO`
  `SDCI`).

## Traceability (requirement → architecture view / test)

| Requirement | Architecture view | Test items |
| --- | --- | --- |
| LBA-REQ-001 | Packaging / boundary | T-001 |
| LBA-REQ-002 | Deployment | T-002 |
| LBA-REQ-003 | Actor / run-result | T-003 |
| LBA-REQ-004 | Viewer (cursor) | T-004 |
| LBA-REQ-005 | Viewer (picture panel) | T-005 |
| LBA-REQ-006 | Multi-VM topology | T-006 |
| LBA-REQ-007 | Coordination transport | T-007 |
| LBA-REQ-008 | CM / move | T-008 |
| LBA-REQ-009 | Storage (mprr ring buffer) | T-009 |
| LBA-REQ-010 | Analysis (concentration + ollama) | T-010 |
| LBA-REQ-011 | Analysis (resource correlation) | T-011 |
| LBA-REQ-012 | Agentic infra (base instructions) | T-012 |
| LBA-REQ-013 | Agentic infra (coordination bus) | T-013 |
| LBA-REQ-014 | Analysis (cross-plane compare) | T-014 |
| LBA-REQ-015 | Analysis (VI Analyzer benchmark) | T-015 |
| LBA-REQ-016 | CM (GitFlow branch governance) | T-016 |
| LBA-REQ-017 | Authoring lane (dependency manifest) | T-017 |
| LBA-REQ-018 | Provider delegation (cleanroom AI uplift) | T-018 |
| LBA-REQ-019 | Agentic infra (MCP tool surface) | T-019 |
| LBA-REQ-020 | CM (bidirectional release sign-off) | T-020 |
| LBA-REQ-021 | Assurance (test-to-requirement correspondence) | T-021 |
| LBA-REQ-022 | Assurance (generated traceability matrix) | T-022 |
| LBA-REQ-023 | Corroboration grid (multi-witness release) | T-023 |
| LBA-REQ-024 | Corroboration grid (quorum + confidence) | T-024 |
| LBA-REQ-025 | Corroboration grid (provenance + attestation) | T-025 |
| LBA-REQ-026 | Corroboration grid (witness independence) | T-026 |
| LBA-REQ-027 | Corroboration grid (reviewer + sign-off) | T-027 |
| LBA-REQ-028 | Corroboration grid (mesh verdict beacon) | T-028 |
| LBA-REQ-029 | Agentic infra (MCP grid surface) | T-029 |
| LBA-REQ-030 | CM (PRs target develop) | T-030 |
| LBA-REQ-031 | Corroboration grid (transparency log + verify-before-install) | T-031 |
| LBA-REQ-032 | Analysis (mesh-stress signature) | T-032 |
| LBA-REQ-033 | Deployment (personal golden-VM onboarding) | T-033 |
| LBA-REQ-034 | CM / assurance (26514 information for users) | T-034 |
| LBA-REQ-035 | Assurance (generated test report + status accounting) | T-035 |
| LBA-REQ-036 | CM (release procedure) | T-036 |
| LBA-REQ-037 | Assurance (continuous compliance self-audit) | T-037 |
| LBA-REQ-038 | Deployment (LabVIEW activation confirmation) | T-038 |
| LBA-REQ-039 | Deployment (mesh-actor registration) | T-039 |
| LBA-REQ-040 | Deployment (distributed parallel workload) | T-040 |
| LBA-REQ-041 | Deployment (capability-aware routing) | T-041 |
| LBA-REQ-042 | Deployment (cross-plane LabVIEW liveness) | T-042 |
| LBA-REQ-043 | Deployment (cross-plane VI Analyzer determinism) | T-043 |
| LBA-REQ-044 | Deployment (provisioner installs LabVIEW + VIPM) | T-044 |
| LBA-REQ-045 | Deployment (human-assisted VM bridge) | T-045 |
| LBA-REQ-046 | Deployment (VIPM functionally installs a community package) | T-046 |
| LBA-REQ-047 | Deployment (live VM status + idle-time analysis) | T-047 |
| LBA-REQ-048 | Deployment (golden-VM Mass Compile benchmark) | T-048 |
| LBA-REQ-049 | Deployment (provisioner headless-LabVIEW readiness) | T-049 |
| LBA-REQ-050 | Deployment (cross-plane benchmark grid) | T-050 |
| LBA-REQ-051 | Deployment (icon-editor Packed Library build) | T-051 |
| LBA-REQ-052 | Deployment (g-cli launcher built from Rust) | T-052 |
| LBA-REQ-053 | Deployment (icon-editor LUnit test) | T-053 |
| LBA-REQ-054 | Deployment (benchmark observatory) | T-054 |
| LBA-REQ-055 | Deployment (handoff beacon) | T-055 |
| LBA-REQ-056 | Deployment (handoff beacon -- agent->human request) | T-056 |
| LBA-REQ-057 | Deployment (handoff beacon -- reviewer visual verdict) | T-057 |
| LBA-REQ-058 | Deployment (handoff beacon -- reviewer verdict bus announcement) | T-058 |
| LBA-REQ-059 | Deployment (host<->VM-agent closed loop over TCP) | T-059 |
| LBA-REQ-060 | Deployment (live-only net coordination read side) | T-060 |
| LBA-REQ-061 | Deployment (extension bus transport selection) | T-061 |
| LBA-REQ-062 | Deployment (MCP tools transport selection) | T-062 |
| LBA-REQ-063 | Deployment (post-verdict transport selection) | T-063 |
| LBA-REQ-064 | Deployment (drop release-CI Discussion announce) | T-064 |
| LBA-REQ-065 | Deployment (flip coordination default to net + graceful no-op) | T-065 |
| LBA-REQ-066 | Deployment (collapse coordination product to net-only) | T-066 |
| LBA-REQ-067 | Deployment (remove CLI Discussion transport) | T-067 |
| LBA-REQ-068 | Deployment (net-only live VM-agent drive) | T-068 |
| LBA-REQ-069 | Deployment (release-with-review drive) | T-069 |
| LBA-REQ-070 | Deployment (composite release decision) | T-070 |
| LBA-REQ-071 | Deployment (enforce composite release decision) | T-071 |
| LBA-REQ-072 | Deployment (cross-plane launch benchmark parity) | T-072 |
| LBA-REQ-073 | Deployment (mesh-run cross-plane fulfillment) | T-073 |
| LBA-REQ-074 | Deployment (GitHub-native mesh-run dispatch) | T-074 |
| LBA-REQ-075 | Deployment (mesh coverage observatory) | T-075 |
| LBA-REQ-076 | Deployment (live fan-out contract) | T-076 |
| LBA-REQ-077 | Deployment (opt-in verified tier) | T-077 |
| LBA-REQ-078 | Deployment (mesh attestation transparency log) | T-078 |
| LBA-REQ-079 | Deployment (mesh log append-only proof) | T-079 |
| LBA-REQ-080 | Deployment (composite mesh-run-attested decision) | T-080 |
| LBA-REQ-081 | Deployment (cross-plane VI Analyzer benchmark parity) | T-081 |
| LBA-REQ-082 | Deployment (benchmark-suite parity observatory) | T-082 |
| LBA-REQ-083 | Deployment (mesh carries VI Analyzer benchmark) | T-083 |
| LBA-REQ-084 | Analysis (stress-discounted comparison) | T-084 |
| LBA-REQ-085 | Packaging / boundary (byte-reproducible .vsix) | T-085 |
| LBA-REQ-086 | Packaging / boundary (cross-plane byte-reproducible .vsix) | T-086 |
| LBA-REQ-087 | Corroboration grid (genuine cross-plane corroboration) | T-087 |
| LBA-REQ-088 | Corroboration grid (durable cross-plane attestation) | T-088 |
| LBA-REQ-089 | Corroboration grid (signed cross-plane corroboration re-seal) | T-089 |
| LBA-REQ-090 | Corroboration grid (genuine cross-plane composite re-seal) | T-090 |
| LBA-REQ-091 | Deployment (run-bound mesh ingestion) | T-091 |
| LBA-REQ-092 | Deployment (run-bound cross-plane corroborate + compare) | T-092 |
| LBA-REQ-093 | Packaging / boundary (Node-version-pinned reproducible .vsix) | T-093 |
| LBA-REQ-094 | Operation / developer experience (extension-contributed compound tasks) | T-094 |
| LBA-REQ-095 | Configuration management / operation / release (system SemVer and canonical distribution) | T-095 |
| LBA-REQ-096 | Assurance / operation / release (standards scorecard release-risk overlay) | T-096 |
| LBA-REQ-097 | Configuration management / assurance / operation (experiment lifecycle and local KPI) | T-097 |
| LBA-REQ-098 | Deployment / security / operation (signed autonomous actor protocol) | T-098 |
| LBA-REQ-099 | Deployment / security / operation (persistent lbabus autonomous actor service) | T-099 |
| LBA-REQ-100 | Coordination / security / operation (autonomous N>=3 controller decision) | T-100 |
| LBA-REQ-101 | Agentic infrastructure (read-only active-capture MCP resources) | T-101 |
| LBA-REQ-102 | Agentic infrastructure (standalone Windows desktop capture) | T-102 |
| LBA-REQ-103 | Configuration management / assurance (Obsidian-ready wiki) | T-103 |
| LBA-REQ-104 | Configuration management / assurance (fork wiki submissions verified as data) | T-104 |
| LBA-REQ-105 | Agentic infrastructure (correlated capture of GPU samples, cues and clips) | T-105 |
| LBA-REQ-106 | Agentic infrastructure (local-model loop) | T-106 |
| LBA-REQ-107 | Actor / run-result (numeric frame order) | T-107 |
| LBA-REQ-108 | Actor / run-result (configured capture storage) | T-108 |
| LBA-REQ-109 | Actor / run-result (RAM capture ring) | T-109 |
| LBA-REQ-110 | Actor / run-result (capture TDMS for Measurement Data Viewer) | T-110 |
| LBA-REQ-111 | Actor / run-result (frame streams and headers) | T-111 |
| LBA-REQ-112 | Actor / run-result (host-ingested frame rate) | T-112 |
| LBA-REQ-113 | Agentic infrastructure (GPU memory and temperature) | T-113 |
| LBA-REQ-114 | Agentic infrastructure (intentional correlator markers) | T-114 |
| LBA-REQ-115 | Agentic infrastructure (marker list, removal and restore) | T-115 |
| LBA-REQ-116 | Actor / run-result (frame-source stop/stall status) | T-116 |
| LBA-REQ-117 | Actor / run-result (recorder frame-grab timing) | T-117 |
| LBA-REQ-118 | DIAdem Reviewer Station entry (DIAdem detection) | T-118 |
| LBA-REQ-119 | DIAdem Reviewer Station entry (open capture) | T-119 |
| LBA-REQ-120 | DIAdem Reviewer Station entry (ecosystem requirements) | T-120 |
| LBA-REQ-121 | DIAdem Reviewer Station entry (pinned station release) | T-121 |
| LBA-REQ-122 | Actor / run-result (DETT workload interval) | T-122 |
| LBA-REQ-123 | Actor / run-result (approved DETT profile) | T-123 |
| LBA-REQ-124 | Actor / run-result (DETT process and desktop ownership) | T-124 |
| LBA-REQ-125 | Actor / run-result (workload failure and trace preservation) | T-125 |
| LBA-REQ-126 | Actor / run-result (NI I/O Trace beside DETT) | T-126 |
| LBA-REQ-127 | Actor / run-result (NI I/O Trace instance, process and options) | T-127 |
| LBA-REQ-128 | Actor / run-result (TDMS stop/stall status) | T-128 |
| LBA-REQ-129 | DIAdem Reviewer Station entry (trace guide and check) | T-129 |
| LBA-REQ-130 | Issue-filing boundary (exact four-repository write targets) | T-130 |
| LBA-REQ-131 | Issue filing (preview, confirmation and VS Code identity) | T-131 |
| LBA-REQ-132 | Issue filing (fingerprint dedup) | T-132 |
| LBA-REQ-133 | Issue filing (public evidence, redaction and machine SBOM) | T-133 |
| LBA-REQ-134 | Issue filing (findings drafts from the pinned station) | T-134 |
| LBA-REQ-141 | Trace inbox boundary (partial; collection transaction and Windows lifecycle, native acceptance pending) | T-141 |
| LBA-REQ-142 | Issue filing (machine SBOM at capture Start) | T-142 |
| LBA-REQ-143 | The ecosystem UI page as a read-only MCP resource | T-143 |
| LBA-REQ-144 | Cleanroom runner volume-junction and free-space headroom pre-flight gate | T-144 |
| LBA-REQ-145 | Zero-GUI Windows 11 `lbaworker` box-seed WinRM conditioning and direct guest-IP gate | T-145 |
