# ADR-0096: Offline Windows Sandbox as the release review station

- Status: Accepted
- Date: 2026-12-03
- Owner: WIN
- Traces to: LBA-REQ-057, LBA-REQ-059, LBA-REQ-069

## Context

Up to 1.6.7 the WIN review station was a persistent reviewer VM (VirtualBox, then Hyper-V, ADR-0094). The exact-version
reviewer keys lived in the guest, and the WIN `DONE` frame crossed NAT or a virtual switch to a host listener
(ADR-0043, ADR-0049, ADR-0050). Release 1.6.8 stalled because no reviewer VM was available. The release host has
Windows Sandbox: a disposable Windows guest. With networking disabled, its only channels are mapped folders and
the interactive session.

## Decision

1. The WIN review station may be a Windows Sandbox driven by `reviewer-workstation/windows-sandbox/`. Every
   generated configuration disables networking, and the drivers refuse to enable it.
2. The WIN closed loop runs inside one Sandbox. The stage sender (`lbabus net send`, sender `WIN`) and
   `await-agent-reply.mjs` (`lbabus net listen`) talk over 127.0.0.1. The readback, the frame and every other
   output leave the station only through one read-write results folder. The frame, payload and correlation
   rules of `record-release-stage.mjs` are unchanged.
3. Reviewer keys stay exact-version. A Sandbox run generates them into a host folder with an owner-only ACL,
   which is mapped read-write for that run only. They are mapped read-only into the signing run and into no
   other run. Results are scanned for private-key material before they leave the station.
4. Staging and signing are separate Sandbox lifetimes. The signing run re-installs the candidate and re-proves
   reviewed == shipped (`reviewer-workstation/verify-staged-vsix.mjs`) before it binds the review target.
5. The station reports `WINDOWS_VM` (`src/reviewerStation.ts`). Reviewer-infrastructure baseline `v0.1.1`
   describes it, and only the receipt digest is published (ADR-0093).
6. The visual verdict is rendered with "Render Reviewer Verdict" on the Sandbox desktop. If the UI cannot be
   driven, `reviewer-workstation/sign-visual-verdict.mjs` signs the same request, and the agreement notes say
   which route was used.
7. Repository code (Node, npm and the repository's scripts) runs only inside the Sandbox. On the host the drivers
   only hash files, write configurations, call `wsb`, copy files through mapped folders and read results. Windows
   Sandbox runs one instance per host, so every driver serializes on the host-wide mutex `Local\ecosystem-wsb-test`.

## Consequences

- No gate, schema or lbabus change: the frame, verdict, quorum, composite and infrastructure verifiers apply
  unchanged.
- The station keeps no state between runs. Each run re-proves every hash from mapped inputs, so re-runs are cheap.
- Loopback proves that the WIN station staged the exact bytes; it does not prove that two machines agree.
  Cross-plane agreement still comes from the corroboration grid and the LINUX workstation that seals.
- Keys now rest on the release host's disk. Their custody is the host account and ACL, which the receipt
  records without the key material.
- The `windows-sandbox-driver` gate joins the local gates. The VirtualBox and Hyper-V drivers remain supported.
- One Sandbox runs at a time per host, so release runs serialize with other Sandbox work.
