# Release runbook — labview-benchmark-actor (concrete, agent-executable)

> The **step-by-step, copy-pasteable** end-to-end sequence for a governed Marketplace
> release, captured verbatim from the 1.1.1 publish. The companion
> `docs/release/release-procedure.md` is the ISO/IEC/IEEE 15289 *procedure* (the
> normative "what + why"); this runbook is the concrete *how* — the exact commands,
> artifact locations, and ordering an operator or future agent runs. Every repo path
> named below in backticks resolves on disk (fail-closed via the
> `release-runbook-references-resolve` gate); the ephemeral staging artifacts live in
> `~/lba-vm-share/` on the operator host, **not** in the repo.
>
> The `lba release` orchestrator (issue #409) will eventually execute this runbook
> resumably, preflighting each gate; until then this file is the manual source of truth.

## 0. Prereqs

- **Build/review on the pinned node.** The published `.vsix` is byte-reproducible only
  within an exact node version, so the whole release path is pinned by the repo-root
  `.nvmrc` (issue #408). Run `nvm use` (or install that exact version) before packaging;
  the release-path workflows source it via `node-version-file: .nvmrc`.
- **Reviewer VM up.** The `actor` reviewer VM is running with the enrolled reviewer key
  present in the VM (issue #414), and the guest-side scripts under `reviewer-workstation/`
  are reachable.
- **Host credentials + share.** `~/.config/lba/vm-pass` holds the VM password; the shared
  drop folder `~/lba-vm-share` exists (staging artifacts land here).

## 1. Cut the candidate

1. Cut `release/X.Y.Z` from `develop` (GitFlow; only release/hotfix heads may target
   `main`).
2. Bump changed component versions and the extension in `release-components.json`, synchronize
   package/component sources, and stamp `## [X.Y.Z]` in `CHANGELOG.md`. The repository precommit
   hook requires these release metadata files to be staged in their final state.
   **From 1.6.7:** the release operator checks the full reviewer infrastructure receipt against the
   selected baseline in private, before signing. Hash the exact retained receipt bytes with SHA-256.
   Put only the [three-field record](reviewer-infrastructure.schema.json) in `release-components.json`
   before building: `schema` is `reviewer-infrastructure@1`, `baseline` is the baseline version (e.g.
   `v0.1.0`), and `receiptSha256` is the 64-character lowercase hex digest. Keep the receipt private.
3. On the pinned node, build the normalized artifact: `npm run package`, from a clean
   `git worktree` of the candidate commit so no ignored local file is packaged (#55). Capture
   the candidate `commit` and the packaged `vsixSha256`. Packaging fails closed unless every
   Marketplace link in the packaged manifest names the canonical repository
   (`scripts/verify-vsix-links.mjs`, #56).
4. **Re-`npm run package` after every later seal/back-merge commit and assert the sha is
   unchanged** — the packaged file set must not move once reviewed (normalization is
   proven by `scripts/normalize-vsix.mjs`).

## 2. Machine half — cross-plane corroboration

1. Dispatch the corroboration grid on the candidate branch:
   `.github/workflows/acg-cross-plane-corroboration.yml` (`workflow_dispatch`,
   `--ref release/X.Y.Z`, the branch whose head is the candidate commit). Accept the run only if its
   `headSha` equals the candidate commit. This runs genuine ubuntu + windows runners as the two OS
   planes.
2. Download the witnesses of that run and build + validate the attestation from them, dropping it at
   `~/lba-vm-share/attestation-X.Y.Z.json`. The byte-reproducibility of the `.vsix`
   across planes is separately guarded by `.github/workflows/vsix-cross-plane-repro.yml`.

## 3. WIN plane validation

Run `reviewer-workstation/win-plane-validate.sh` for `release/X.Y.Z` (drives
`reviewer-workstation/win-plane-validate.ps1` in the VM): `npm ci` + compile + the test
suites + masked activation + the packaging gate, landing on `winPlaneReady:true`. The
candidate `.vsix` is staged in the VM (sha verified) via
`reviewer-workstation/stage-local-vsix.ps1`. Save the resulting WIN-plane net `DONE` frame
as `~/lba-vm-share/staged-frame-WIN-X.Y.Z.json`; this is the independent, version-bound
completion evidence for release phase 7 (neither a quorum sign-off nor a visual verdict
can substitute for it).

Stage, capture, and bind in one command (#73). With the reviewer VM running and the per-version reviewer keys
enrolled:

```
npm run lba -- release-stage-win X.Y.Z --vm <reviewer-vm> --commit <candidate-commit> \
   --vsix <candidate.vsix> --attestation ~/lba-vm-share/attestation-X.Y.Z.json
```

It copies the candidate into the VM and fails unless the VM holds the exact bytes. It then installs the extension
and confirms the listed `id@version`, and points the reviewer key setting at the `X.Y.Z` visual key. Next, it listens
for the correlated `DONE` while the in-VM sender reports the staged identity, and writes
`~/lba-vm-share/staged-frame-WIN-X.Y.Z.json`. Finally, it runs `render-verdict.sh set-target` with the evidence taken
from the attestation (`cross-plane-run`, `attestation-sha256`) plus the `windows-stage` task. The VM password comes from
`LBA_VM_PASS` or `~/.config/lba/vm-pass` and reaches VBoxManage only as a private `--passwordfile`. `--dry-run`
prints the plan, and the command refuses to overwrite an existing staged frame without `--force`.

When the infrastructure record is present, the stage command adds its digest to those evidence entries.
If setting the target manually, preserve the stage evidence and add exactly one
`--evidence "reviewer-infrastructure-receipt-sha256:<receiptSha256>"` to the same `set-target` command.
Before signing, the reviewer confirms the target carries the digest of the privately checked receipt.

### Hyper-V reviewer guest (#124)

On a Windows host that runs the reviewer guest under Hyper-V, use the scripts in `reviewer-workstation/hyperv/`
(see its README for prerequisites and every parameter). Run them elevated, with `-CandidateRepo` pointing at the
candidate checkout and `-Credential` holding the guest account. Same artifacts and gate fields as above:

```
.\reviewer-workstation\hyperv\win-plane-validate.ps1 -VMName <vm> -Credential $c -CandidateRepo <candidate> -Branch release/X.Y.Z
.\reviewer-workstation\hyperv\release-stage-win.ps1 -VMName <vm> -Credential $c -Version X.Y.Z -Commit <sha> -Vsix <vsix> `
   -Attestation <attestation.json> -CandidateRepo <candidate> -VisualKey <visual.pem> -SwitchName <switch> -LbabusExe <lbabus.exe>
.\reviewer-workstation\hyperv\render-verdict.ps1 collect -VMName <vm> -Credential $c -Version X.Y.Z -Out <verdict.json>
.\reviewer-workstation\hyperv\render-quorum.ps1 all -VMName <vm> -Credential $c -Version X.Y.Z -Attestation <attestation.json> -CandidateRepo <candidate>
```

Add `-WhatIf` to any of them to print the ordered plan without running it.

### Windows Sandbox review station (ADR-0096)

On a Windows 11 host with Windows Sandbox and no reviewer VM, use the scripts in
`reviewer-workstation/windows-sandbox/` (see `reviewer-workstation/windows-sandbox/README.md` for the kit, every
parameter and the exit codes). Each run starts a fresh Sandbox with networking disabled (`-Network` is refused with
exit 2), takes the host-wide mutex `Local\ecosystem-wsb-test` so it queues behind other Sandbox work, and stops the
Sandbox when it ends. All repository code runs inside the Sandbox; the host only hashes files, writes the `.wsb`,
calls `wsb` and copies files through the mapped folders. Print the ordered plan first with `-WhatIf`:

```
.\reviewer-workstation\windows-sandbox\win-plane-validate.ps1 -CandidateRepo <candidate> -Branch release/X.Y.Z -ExpectCommit <sha> -Kit <kit> -NpmCache <cache> -Out <run>\validate -WhatIf
.\reviewer-workstation\windows-sandbox\release-stage-win.ps1 -Version X.Y.Z -Commit <sha> -Vsix <vsix> -Attestation <attestation.json> `
   -CandidateRepo <candidate> -Kit <kit> -Out <run>\stage -WhatIf
.\reviewer-workstation\windows-sandbox\generate-keys.ps1 -Version X.Y.Z -CandidateRepo <candidate> -KeyDir <keys> -Kit <kit> -Out <run>\keys -WhatIf
.\reviewer-workstation\windows-sandbox\sign-release.ps1 -Version X.Y.Z -Commit <sha> -Vsix <vsix> -Attestation <attestation.json> `
   -CandidateRepo <candidate> -KeyDir <keys> -Kit <kit> -Allowlist <allowlist.json> -Out <run>\sign -WhatIf
```

| Sandbox path | Host source | Mode |
| --- | --- | --- |
| `C:\src` | the candidate checkout | read-only |
| `C:\lba-kit` | the kit (node, Git for Windows, PowerShell 7, Python, lbabus and its source bundle, VS Code zip) | read-only |
| `C:\in` | the explicit inputs (VSIX, attestation, allowlist) | read-only |
| `C:\keys` | the exact-version key folder | read-write in `generate-keys.ps1` only; read-only in `sign-release.ps1` |
| `C:\results` | the new results folder (`-Out`) | read-write |

The WIN closed loop runs inside the one Sandbox: the stage sender (sender `WIN`) and
`reviewer-workstation/await-agent-reply.mjs` talk over 127.0.0.1, and `reviewer-workstation/record-release-stage.mjs`
writes `staged-frame-WIN-X.Y.Z.json` into the results with the frame, payload and correlation rules above unchanged.
Loopback proves that the WIN station staged the exact bytes; cross-plane agreement still comes from step 2. Copy the
frame to `~/lba-vm-share/staged-frame-WIN-X.Y.Z.json`. The station reports `WINDOWS_VM`, and reviewer-infrastructure
baseline `v0.1.1` describes it.

Key custody: `generate-keys.ps1` creates the exact-version keys in a host folder outside every repository with an
owner-only ACL, maps it read-write for that run only, and writes only the public allowlist entries to the results. The
signing run maps it read-only, and no other run maps it. Every run scans its results for private-key material and
exits 5 on a hit.

Verdict decision: `sign-release.ps1` (and `render-verdict.ps1 render`) checks on the host that the signed decision is
the requested `-Verdict`, and exits 5 if it is not. A UI record of another decision is deleted and that attempt fails,
so the CLI fallback signs the requested decision. With `-Verdict changes` or `-Verdict fail` the run stops after the
signed verdict with exit 5 (`VERDICT_CHANGES` / `VERDICT_FAIL` on the `LBA_FAIL=` line) and signs no quorum; only a
verified pass exits 0. Exit 4 is reserved for a step that failed inside the Sandbox.

The steps it composes, for diagnosis: after the WIN reviewer agent reports its stage task, await its correlated
`DONE` frame and then build the composite-ready artifact:

```
node reviewer-workstation/await-agent-reply.mjs \
   --task <stage-task-id> --type DONE \
   --out ~/lba-vm-share/stage-readback-X.Y.Z.json
node reviewer-workstation/record-release-stage.mjs \
   --component extension --version X.Y.Z --commit <candidate-commit> \
   --vsix256 <candidate-vsix-sha256> \
   --readback ~/lba-vm-share/stage-readback-X.Y.Z.json \
   --out ~/lba-vm-share/staged-frame-WIN-X.Y.Z.json
```

The awaiter ignores unrelated traffic and stops only when the correlated `DONE` arrives or its wrapper-enforced
timeout expires. The WIN `DONE` payload must be this structured identity, emitted by the stage operation rather
than copied from the host command:

```json
{"schema":"labview-benchmark-actor/release-stage@1","candidate":{"component":"extension","version":"X.Y.Z","commit":"<candidate-commit>","vsixSha256":"<candidate-vsix-sha256>"}}
```

`record-release-stage.mjs` rejects prose-only, partial, non-terminal, mismatched, or uncorrelated readbacks. It
derives the staged candidate from that WIN frame and verifies all four fields before writing the artifact.

## 4. Signing (the two human sign-offs, in the VM)

The enrolled reviewer key lives in the VM (issue #414), so signing happens guest-side. On the Windows Sandbox
station (ADR-0096) the key lives on the reviewer host in an owner-only folder and is mapped read-only into the signing
Sandbox: `reviewer-workstation/windows-sandbox/sign-release.ps1` renders and signs the visual verdict and signs the
quorum in one Sandbox lifetime, after re-proving reviewed == shipped, and the steps below apply unchanged.
First **discover where your key is + the exact station-bound sign commands** with
`scripts/lba.mjs signing-status` (set `LBA_VM_PASS` so it can read the VM's
`labviewBenchmarkActor.reviewerKeyPath`; it reports the key path + existence, never the
key material). Then:

> VS Code's extension page shows the Issues and Repository links only from the Marketplace
> listing. Before publishing it shows the previous release's links, or none when offline, so the
> reviewer cannot judge them there. The packaged links are gated at step 1.3, and the live
> listing's links at close-out (#56).

1. **Visual verdict.** Stage the candidate (`stage-local-vsix.ps1`), then point the renderer
   at the target with `reviewer-workstation/render-verdict.sh` (`set-target`, then `collect`
   after the in-VM "Render Reviewer Verdict"). `set-target` runs the **reviewed==shipped sha
   guard** (issue #411): it refuses to bind the target unless the .vsix staged in the VM matches
   `--vsix-sha256` (run it standalone with `render-verdict.sh guard --vsix-sha256 <sha>`). The
   reviewer's PASS is Ed25519-signed by `reviewer-workstation/sign-visual-verdict.mjs` → a
   `visual-verdict-X.Y.Z.json` record in `~/lba-vm-share/`.
2. **Machine quorum sign-off.** Use the host wrapper
   `reviewer-workstation/render-quorum.sh` (issue #415), which mirrors `render-verdict.sh`:
   `LBA_VM_PASS=… render-quorum.sh all --version X.Y.Z --attestation ~/lba-vm-share/attestation-X.Y.Z.json`
   stages the attestation into the VM, runs `sign-release-quorum.mjs` **in the VM** against the
   VM-resident enrolled key (the key never leaves the VM; it wraps the guestcontrol `cmd /c`
   node-invocation gotcha), collects the signed `quorum-signoff-X.Y.Z.json` to `~/lba-vm-share/`,
   and verifies it (`verify-quorum-signoff.mjs`: enrolled key + passing cross-plane quorum, fail-closed).
3. Verify both locally before sealing: `tools/release-governance/verify-visual-review.mjs` and
   the composite verifier `tools/release-governance/verify-composite-release.mjs`.

## 5. Seal — receipt + agreement

1. **Composite receipt.** Assemble the composite release-decision receipt with the actual
   assembler, writing `reviewer-workstation/composite-release-decision-receipt.json`:

   ```
   node reviewer-workstation/assemble-composite.mjs \
     --component extension --version X.Y.Z --commit <candidate-commit> \
     --vsix256 <candidate-vsix-sha256> \
     --attestation ~/lba-vm-share/attestation-X.Y.Z.json \
     --quorum-signoff ~/lba-vm-share/quorum-signoff-X.Y.Z.json \
     --visual-verdict ~/lba-vm-share/visual-verdict-X.Y.Z.json \
     --staged-frame ~/lba-vm-share/staged-frame-WIN-X.Y.Z.json \
     --out reviewer-workstation/composite-release-decision-receipt.json
   ```

   The committed `candidate.version == X.Y.Z` is the **single source of truth** for the
   enforced version (issue #416) — no gate file hardcodes a version, so the bump touches
   only this receipt (+ `package.json` + `CHANGELOG.md`).
2. **Record the agreement.** Instead of hand-editing JSON, run the recorder (issue #419):

   ```
   node tools/release-governance/record-release-agreement.mjs \
     --component extension --version X.Y.Z --commit <sha> \
     --linux-note "Cross-plane corroboration run <run-id> and attestation <attestation-digest> passed; repro run <repro-run-id> reproduced <vsix-sha256>" \
     --win-note "..." \
     --visual-verdict ~/lba-vm-share/visual-verdict-X.Y.Z.json
   ```

   It inserts the `components.extension.releases.<version>` entry (both planes
   `agreed:true` + the embedded signed `visualReview`) as a minimal structured edit into
   `tools/release-governance/release-agreement.json`, refuses to clobber an existing version, and
   fails closed unless `tools/release-governance/verify-release-agreement.mjs` +
   `tools/release-governance/verify-visual-review.mjs` both pass for that version.

   **Which attestation digest to cite.** `<attestation-digest>` is the attestation's own `digest` field. That is
   the value the stage command put into the signed verdict's `attestation-sha256` evidence. Do not cite the
   SHA-256 of the attestation file's bytes, which is a different value for the same attestation. The recorder
   refuses, and writes nothing, when either note cites a 64-hex value that the signed verdict does not bind: an
   evidence `ref` or `target.vsixSha256` (#238). The 3.1.0 LINUX note cites the file hash (`718a0c72…`); it stays
   as recorded.
   These two generated sealing receipts are release evidence, not product-component source;
   the precommit version classifier therefore permits their post-signing update without
   forcing a new extension or `lbabus` identity.
3. **Preflight.** `npm run lba -- release-preflight X.Y.Z` must be all green: it asserts
   the local node equals `.nvmrc`, `package.json` + `CHANGELOG.md` are at `X.Y.Z`, the
   composite receipt `candidate.version == X.Y.Z`, and the live publish gates clear. Both preflight and
   the workflow's `agreement` job run `scripts/verify-reviewer-infrastructure.mjs` against the sealed
   candidate. A pass proves the signed verdict commits to the public digest, not that the infrastructure
   matches the receipt. Published releases are not re-checked.
   The visual key must have `validFrom` and `validThrough` both equal to `X.Y.Z` and the `visual`
   purpose. Ranges are insufficient for this gate. Supply stable versions without leading zeros;
   pre-release versions and duplicate JSON member names are rejected.

## 6. Reconcile + merge to main

1. Merge `origin/main` into the release branch to absorb any divergence (issue #417),
   resolving the sealing files (`reviewer-workstation/composite-release-decision-receipt.json`,
   `tools/release-governance/release-agreement.json`) with `--ours`; verify no main-unique commit
   is lost.
2. Open the PR to `main` and merge with `--no-ff` (never squash a release), so
   `main` ↔ `develop` never diverge (`docs/cm/cm-plan.md`).
3. After the back-merge to `develop`, verify shared lineage:
   `node experiments/release/verify-release-lineage.mjs --check` (fails closed if any `ext-v*`
   tag is not an ancestor of BOTH `main` and `develop`, issue #417). If a prior release diverged
   and `develop` already carries its content, reconcile with `git merge -s ours origin/main`
   into `develop` (records shared ancestry without changing develop's tree).

## 7. Publish

1. Dispatch `.github/workflows/extension-release.yml` (`workflow_dispatch`,
   `-f version=X.Y.Z -f publish_marketplace=false`, `--ref main`). The `agreement` job runs
   `tools/release-governance/verify-composite-release.mjs --component extension X.Y.Z` and blocks
   the publish unless the committed composite decision proves both gates for the tagged
   candidate. This first dispatch stages signed assets and does not publish to Marketplace.
2. Confirm reviewed == shipped: `scripts/verify-published-vsix.mjs` asserts the CI-built
   `.vsix` sha256 equals the reviewed `vsixSha256`.
3. Cut the canonical immutable GitHub Release from the signed artifact: push the SSH-signed tag
   `ext-vX.Y.Z`, download the `ext-vsix-signed-X.Y.Z` build artifact, then
   `npm run lba -- release-cut-github X.Y.Z --dir <artifact dir> --approval <comment id> --create`. The cut creates
   the release as a **draft** with every asset, the attestation (`~/lba-vm-share/attestation-X.Y.Z.json`, or
   `--attestation <path>`) among them, checks the draft's assets against the local files and publishes the draft
   last: a published release of this repository is immutable on GitHub, so no asset can be added afterwards, and
   the tag of a deleted immutable release never carries a release again (a version whose tag name is lost is
   released as the next patch version; 3.2.0 was so replaced by 3.2.1). A local model approves this tag cut, as the
   section "Approval of every deployment" below states. `--approval <comment id>` names the comment on the release
   pull request that holds the approval of this cut; the cut reads it back before it creates anything and writes the
   approval section of the release notes itself, after the notes of `--notes-file <path>` when they are given. It
   refuses a comment whose `VERDICT: APPROVE` line does not name the approved commit (the tag's commit or an
   ancestor of it), the sha256 of the package among the assets and the destination `GitHub release ext-vX.Y.Z`.
   The push of the tag starts `extension-release.yml`, which
   re-validates the tagged commit and creates no release: it must not race the cut (a draft is invisible to
   `gh release view <tag>`, and the fallback create of that run published 3.2.1 beside the draft, without its
   attestation; 3.2.1 is so replaced by 3.2.2). The cut refuses a tag that already
   carries a published release, creates no second asset of one name, and reads the tag back after the publish:
   the release that resolves the tag must be the checked draft, with every local asset.
4. Dispatch the workflow again with
   `-f version=X.Y.Z -f publish_marketplace=true --ref ext-vX.Y.Z`. Its `publish` job waits for the
   `marketplace` environment deployment to be approved (a protection rule of the operator's GitHub account that
   keeps its required reviewer; the approval is given, in his name and without his hand, by
   `tools/lba_marketplace_approve.py` of ecosystem-ops with the local model's verdict line for that candidate and
   the Marketplace destination, as the section "Approval of every deployment" below states), downloads the
   canonical release VSIX,
   requires its SHA-256 to equal the staged VSIX, then publishes it with `vsce publish --oidc`
   (Trusted Publishing; no stored PAT). A tag cut before Trusted Publishing still carries the PAT
   workflow, so publish such a release with `--ref main`; the SHA-256 check still binds the upload to
   the canonical release asset.

## 8. Close out

1. Back-merge the release tip to `develop` with `--no-ff` (issue #417) so the version
   bump, receipt, and agreement return to integration.
2. Assert `git merge-base --is-ancestor <release-tip> main` **and** `… develop` — the
   release tip is an ancestor of both, so the planes stay in sync.
3. Re-check the Marketplace listing (the gallery API lags a few minutes) with
   `npm run lba -- release-verify-published X.Y.Z`. It also requires every listing link,
   Issues (`Links.Support`) included, to name the canonical repository (#56), and it downloads the VSIX the
   Marketplace serves and the `ext-vX.Y.Z` GitHub Release asset and requires both to equal the reviewed artifact
   (the signed visual-verdict target in `release-agreement.json`, #71). A successful query records
   `~/lba-vm-share/marketplace-verification-X.Y.Z.json` with the three hashes, allowing the resumable driver to
   recognize phase 13 only after the required release-tip back-merge to `develop` is also
   proven. Record the closeout in the regenerated `docs/testing/test-report.md` counts.

## Artifact + credential map

| Item | Location |
| --- | --- |
| Node pin | `.nvmrc` (sourced by every release-path workflow) |
| Cross-plane attestation | `~/lba-vm-share/attestation-X.Y.Z.json` (host) |
| WIN staging net frame | `~/lba-vm-share/staged-frame-WIN-X.Y.Z.json` (host) |
| Signed visual verdict | `~/lba-vm-share/visual-verdict-X.Y.Z.json` (host) |
| Marketplace verification | `~/lba-vm-share/marketplace-verification-X.Y.Z.json` (host) |
| Composite receipt (committed) | `reviewer-workstation/composite-release-decision-receipt.json` |
| Release agreement (committed) | `tools/release-governance/release-agreement.json` |
| Marketplace publish credential | none stored: Trusted Publishing policy on the `svelderrainruiz` publisher for `extension-release.yml` + environment `marketplace` |
| `ext-v*` tag push | a local model's approval (it approves every LBA deployment, the tag cut included; the `marketplace` environment's protection rule is the operator's, and its pending deployment is approved by `tools/lba_marketplace_approve.py` of ecosystem-ops with that approval's verdict line) |
| Reviewer keys (Sandbox) | `%USERPROFILE%\lba-reviewer\secret\X.Y.Z\` (owner-only ACL; read-only map) |
| Sandbox results | `D:\lba-release\X.Y.Z\results\` |

## Approval of every deployment

Decided by the operator on 20 December 2026: **a local model approves every LBA deployment, the tag cut included.**
No person's approval is asked for or waited for at a gate of this runbook, the Marketplace publication included
(the operator's word of the same day: the Marketplace approval is fully autonomous).

- **A local model** is a model that runs on the operator's own machines (the laptop or the workstation, through the
  local Ollama), never a hosted or a paid one. In the ecosystem it is the local judge of the ecosystem-ops repository,
  which reviews a change from measured facts and prints one verdict line.
- **What it approves:** the exact candidate, named by its commit and by the sha256 of its package, and the exact
  destination. One approval covers one candidate and one destination; it is never carried over to another commit,
  another package or another destination.
- **When:** before the tag cut of step 7, before the GitHub release is published, before the Marketplace publication
  of step 7, and before every install, the lab included.
- **How it is recorded:** the verdict line, with the commit, the sha256 of the package and the destination it names,
  is posted as a comment on the release pull request before the tag is cut. The notes of a release an agent cut say
  that a local model approved the deployment, the agent signed, the local judge judged, and no person reviewed the
  panels: the cut writes that section of the notes itself from the approval comment (`--approval`), so the notes
  never depend on the agent's memory.
- **What stops the release:** a verdict that is not an approval, a local model that cannot be reached, or a candidate
  whose facts the model was not given. Nothing is cut, published or installed until the same candidate is approved
  by a reachable local model.
- **What enforces it:** this procedure, and for the cut the tool. `scripts/lba.mjs release-cut-github` reads the
  approval comment back before it creates anything and refuses the cut when the comment does not approve this
  candidate and this destination (step 7.3). `extension-release.yml` still does not read the verdict: the workflow
  has no input for it, and the driver's phases 12 (`cut-gh-release`) and 13 (`publish-backmerge`) keep their plan
  kind. An input that refuses a dispatch without the verdict line is a follow-up, not part of this revision.
- **What stays the operator's:** the `marketplace` environment of the repository is a protection rule of his GitHub
  account, and it keeps its required reviewer as the enforcement point of the Marketplace publication. Its
  pending deployment is approved or rejected, in his name and without his hand, by
  `tools/lba_marketplace_approve.py` of ecosystem-ops (grant G44 of that repository): the tool measures nine
  checks of the run, the tag, the pending deployment, the release, the package digest, the reviewer verdict,
  the commit rule, the attestation and the local model's verdict line for that candidate and the Marketplace
  destination, and applies that line as the first line of the approval's comment; a failed check, or a
  report without a line, sends nothing. No person reviews it. The lead records each decision in the handoff
  of ecosystem-ops and informs the operator over ntfy; he may revert.
