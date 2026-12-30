# ADR-0107: Ingest SUT Operator Triggers Into Assembled Capture Markers

- Status: Accepted
- Date: 2026-12-30
- Owner: LINUX
- Traces to: LBA-REQ-005, LBA-REQ-109, LBA-REQ-115
- Depends on: [ADR-0084](ADR-0084-active-capture-mcp-resources.md), [ADR-0086](ADR-0086-pin-mprr-contract-to-published-fixture.md)

## Context

When benchmarking interactive LabVIEW applications (such as the `wei` UI), the
operator clicks `Start` inside the Subject-Under-Test front panel after screen
and resource capture has already begun. Without a shared sidecar and short-ring
milestone mapping, pre-trigger idle frames and the active operator-triggered run
cannot be distinguished in `capture.json` or `diadem-reviewer-station`.

## Decision

1. Vendor `mprr` `v0.1.2` (`contractRevision: 2`, `mprr ADR-0047`) defining
   `MILESTONE_IDS` `5` (`OPERATOR-START`) and `6` (`OPERATOR-STOP`),
   `mprr/operator-trigger@1`, and optional `markers` / `operatorTriggers` fields
   on `mprr/launch-capture@1`.
2. Expose `syncActiveCapturePointer()` in `src/captureSession.ts` so a local SUT
   discovers `<captureRoot>/active-capture-pointer.json` while `state === "capturing"`
   and removes it on teardown.
3. Read `<runDir>/operator-triggers.jsonl` and milestone `5`/`6` timing packets
   from `frames.jsonl` in `readOperatorTriggers()`, promoting them into
   `capture.json` `markers[]` (`kind: "operator-trigger"`) with nearest-frame
   `imageGrab` correlation during `assembleCaptureFromDir()`.

## Consequences

- `diadem-reviewer-station` ingests `operator-trigger` markers directly into
  `run.tdms` `Markers` with deterministic non-empty `Id` values for cursor snap,
  clip reports, and multi-run comparison.
