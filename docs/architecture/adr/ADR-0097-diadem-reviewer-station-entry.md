# ADR-0097: Reach the DIAdem Reviewer Station from LBA 3.0.0 for DIAdem license holders

- Status: Proposed
- Date: 2026-12-05
- Owner: WIN
- Traces to: LBA-REQ-118, LBA-REQ-119, LBA-REQ-120, LBA-REQ-121

## Context

- The operator's grant G25 (svelderrainruiz/ecosystem-ops#56) asks for a major revision of LBA, 3.0.0. It brings
  the DIAdem Reviewer Station (DRS, labview-benchmark-actor-plugins/diadem-reviewer-station, MIT) to DIAdem
  license holders through LBA, and lets a reviewer see each ecosystem repository's requirements status and API
  confidence level.
- The ecosystem's program record (`docs/installer-spec/diadem-adoption.md` in svelderrainruiz/ecosystem) and its
  system requirements fix the frame. Decisions D13 and D14 on ecosystem discussion #25 settle them.
  - SYS-REQ-071: LBA offers its DRS commands only where a 64-bit DIAdem release that DRS supports is installed.
    Nothing ships, unlocks, checks or bypasses a DIAdem license, and nothing carries an NI binary, help file,
    manual or licensed example.
  - SYS-REQ-072: no release gate of any member needs DIAdem.
  - SYS-REQ-073: LBA 3.0.0 carries one pinned DRS release, named by version and SHA-256, and checks it before
    each run of the station.
  - SYS-REQ-074: a holder's captures and the station's output stay on the holder's machine, and the station
    publishes nothing.
- DRS converts an LBA capture to TDMS and lays it out in DIAdem VIEW. DRS ADR-0016 keeps it outside LBA's
  sign-off: it is not an LBA reviewer station and signs nothing. Data flows one way: DRS reads LBA's files and
  writes only under `<stationRoot>`. Any flow back into LBA needs an LBA ADR.
- DRS ADR-0017 runs the station on each license holder's machine, started from LBA, and names the DIAdem
  releases it supports in `diadem-support.json`. DRS ADR-0018 shows an `ecosystem-requirements@1` snapshot in
  its Ecosystem Review layout.
- LBA's own reviewer stations are ADR-0018's: `WINDOWS_VM`, `UBUNTU_VM` and `LINUX_CODESPACE`. They render
  committed benchmark JSON for the signed sign-off and need no licensed software.
- The released LBA is 2.0.1.

## Decision

1. **Detection only.** On Windows, at activation, the extension reads the 64-bit registry view: the registration
   of the `DIAdem.ToCommand` ProgID and the version of the DIAdem it registers. It compares that version with the
   pinned station's `diadem-support.json` and sets the context key `labviewBenchmarkActor.diademAvailable`
   (LBA-REQ-118).
   - It never creates a `DIAdem.ToCommand` object, so it starts no DIAdem.
   - It never reads or touches the license. DIAdem and the NI License Manager enforce it.
   - On other platforms, and when the registration is absent, unreadable or names a release the station does
     not support, the key is false.
2. **Two commands behind the key.** **Open Capture in DIAdem Reviewer Station** and **Review Ecosystem
   Requirements in DIAdem** appear only when the key is true. When it is false, they are hidden and nothing
   prompts or warns. A DIAdem installed later is seen at the next activation.
3. **Open a capture.** The command takes the latest or a picked capture (LBA-REQ-119).
   - It runs the pinned station's entry command with the capture's run folder and the station root
     (DRS ADR-0017). The station converts the capture into the station root and opens it in DIAdem VIEW.
   - LBA reads back only the exit code and its one line of cause, so data still flows one way.
4. **Station root.** The station root is the user setting `labviewBenchmarkActor.drsStationRoot`, an absolute
   folder outside every run folder.
   - An empty or relative setting, and a folder equal to or inside a run folder, is refused before the station
     runs, as DRS-REQ-014 refuses it.
   - LBA writes nothing into a run folder for the station.
   - ADR-0102 distinguishes a sibling profile trace inbox from capture origin:
     an ancestor's `NITraces` directory alone does not make the entire ancestor
     a run. The trace subtree, paths traversing it (including junction routes),
     its containing directory as a station root, actual capture-origin markers,
     named trace-bearing runs and explicit capture/storage boundaries remain excluded.
5. **Review the ecosystem's requirements.** The command runs the pinned station's
   `tools/open-requirements.ps1 -Snapshot <file> -StationRoot <root>` (DRS-REQ-022), which opens an
   `ecosystem-requirements@1` snapshot in the station's Ecosystem Review (DRS ADR-0018) (LBA-REQ-120). The
   snapshot is:
   - the local file that the setting `labviewBenchmarkActor.requirementsSnapshot` names, when it is set, for
     example the concentrator's snapshot on the operator's laptop;
   - otherwise the asset `ecosystem-requirements.json` of the latest release of
     github.com/svelderrainruiz/ecosystem. The extension downloads it without credentials into its global
     storage and keeps it only when its SHA-256 matches that release's `SHA256SUMS`.

   The extension checks the snapshot's `schema` before it runs the station. It passes the snapshot unchanged and
   computes no status or level. The station shows each confidence with its label, `heuristic` below L4.
6. **One pinned station.** The VSIX carries one DRS release archive, byte for byte as the DRS release published
   it, and `drs-pin.json` (LBA-REQ-121).
   - `drs-pin.json` names the DRS repository, the release version, the archive's file name and its SHA-256.
   - Before each run, the extension checks the archive and the station files it runs against the pin. A changed
     byte is refused with a one-line cause.
   - The first pin is DRS v0.1.0, released before LBA 3.0.0. To move the pin, release DRS first, then replace the
     archive and `drs-pin.json` together. LBA 3.0.1 moves the pin to DRS v0.2.0 (#195), and LBA 3.1.0 to DRS
     v0.3.0 (#216).
   - The pin verifier uses the ZIP decoder shared with the standalone VSIX checks, after verifying SHA-256.
     DRS decoding admits only unique regular files, and the stable version must agree with the canonical
     archive name. The shared CommonJS module has a TypeScript declaration and is staged into `out`, so the
     standalone package checks remain runnable without compiling the extension.
   - A verified archive is extracted atomically to a content-addressed directory in global storage. An existing
     cache is verified rather than repaired. Concurrent activations share only a complete, verified installation.
7. **Failures.** Each refusal and each station failure gives a one-line cause and a fix hint, in a warning and
   in the Output channel.
8. **Nothing else changes.** No gate, schema, lbabus or reviewer-station change:
   - no release gate needs DIAdem. A check that needs DIAdem runs by hand on a license holder's machine and is
     recorded without data;
   - the run-result and capture schemas, `lbabus` and its protocol are unchanged;
   - DRS is not added to ADR-0018's reviewer stations or to `ReviewerStation`.

## Consequences

- A user without a supported 64-bit DIAdem sees no new command and no prompt. On Linux, macOS and Codespaces
  nothing changes.
- ADR-0018 and DRS ADR-0016 stand. DRS signs nothing and decides no release. LBA starting DRS is a flow from LBA
  to DRS only: nothing returns into a run folder, a run result or a gate.
- A holder's captures and the station's output stay on the holder's machine. The commands send no capture byte
  over the network. Their only network use is the download of the public snapshot.
- The VSIX grows by the DRS archive. It carries no NI binary, help file, manual or licensed example.
- DRS requires Node.js 24 or newer on PATH, as its package declares. The metadata probe and station entrypoints
  use that runtime, not an older Node embedded in VS Code. Path settings are machine-scoped.
- LBA's tests stub the detection and the station, so they run on hosted runners without NI software. The DIAdem
  parts will be checked by hand on a license holder's machine, as DRS plans to check its VIEW layouts (DRS T-015,
  T-021, T-022).
- Every confidence shown is heuristic until the ecosystem records audits (phase 2 of the program record).
- When the commands and settings are built, they enter `package.json` and the command reference (LBA-REQ-034).
  LBA-REQ-118 to LBA-REQ-121 stay Planned until T-118 to T-121 pass.
- The release is 3.0.0, a major, because the operator scoped G25 as major. No command or setting is removed.

## Alternatives

- **Add DRS as a third LBA reviewer station.** Rejected: DRS ADR-0016 keeps the station out of LBA's sign-off,
  and a gate on licensed software would hold every LBA release on one machine.
- **Download DRS at first use instead of carrying it.** Rejected: it needs the network at first use and adds a
  second trust path for the same bytes.
- **Compute the status and confidence levels in LBA.** Rejected: one builder computes them in the ecosystem's
  CI. LBA and the station only show them.
- **Detect DIAdem by creating a `DIAdem.ToCommand` object.** Rejected: it starts DIAdem, and with it the
  license check, at every activation.
