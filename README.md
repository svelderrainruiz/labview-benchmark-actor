# LabVIEW Benchmark Actor

> **Reproducible, cross-plane LabVIEW benchmarking — coordinated by an actor mesh, driven by agents, with no central data hoarding.**

A free, open-source VS Code extension for the LabVIEW CI/CD community. It turns a personal, sandbox-isolated "golden" VM (Ubuntu 24.04 + LabVIEW 2026 Community Edition + VIPM) into a **benchmark actor** that runs headless LabVIEW benchmarks, coordinates on-demand distributed runs with other actors, and produces portable, fail-closed **receipts** you own — so results can be objectively compared across operating systems, hardware, and LabVIEW versions.

Everything is **governed by construction**: every capability is proven on real data with a committed receipt and a fail-closed gate (180+ gates on `develop`), and the requirements ⇄ tests ⇄ architecture decisions stay in a checked correspondence graph (ISO/IEC/IEEE 29148 / 42010 / 29119).

## What it does

- **Benchmark time-cursor viewer** — a metric chart with a draggable vertical time cursor; drag it and the captured frame indexed at that instant is shown below, keeping the metric and the visual evidence synchronized. The resource counters are sampled on their own cadence, not on the frame clock: about once every 100 ms on Windows, and on Linux every 0.1 s plus the time to read them, so slightly less often than 10 times a second. The screen capture takes frames at up to the `captureMaxFps` setting (12 by default) and can deliver fewer on a large desktop: on the operator's laptop, a 5760×2160 desktop delivered **8.31 fps** at the 12 fps setting. The Stage 6 timing verdict reports both the setting and the delivered rate, and judges the capture at the delivered rate: its limits are the delivered p50 frame interval plus 60 ms (clock p95) and plus 150 ms (indicator p95).
- **The actor mesh** — register your golden VM as an actor; a requester dispatches a cross-plane benchmark run **GitHub-natively** (`repository_dispatch` / Actions as the queue — zero central infrastructure), and volunteer actors return plane-tagged receipts. A run is *fulfilled* only when enough independent cross-plane actors returned a valid receipt for the same benchmark identity. **No central results database — the receipts are the result.**
- **Verify-before-consume trust** — an opt-in verified tier signs each actor receipt with an enrolled key, records it in an RFC-6962 transparency log, and proves the log is append-only. A single **fully-attested** verdict tells a consumer a run is trustworthy end-to-end (identity + signature + transparency inclusion + append-only).
- **Cross-plane comparison at scale** — reproducible parity + comparison receipts across the OS and hardware axes, with the mesh-stress calibration **discounting** results captured on a contended actor so comparisons stay fair.
- **Coordination bus (`lbabus`)** — actors on a LAN coordinate over a local TCP + UDP message bus; the bus carries inter-actor messages only — run data never crosses it.
- **MCP tools for agent mode** — the extension contributes a dependency-free Model Context Protocol server so Copilot agent mode can call its tools directly (host capabilities, the deterministic benchmark series, the coordination bus).

## Install

Install **LabVIEW Benchmark Actor** from the VS Code Marketplace (publisher `svelderrainruiz`), or from a packaged `.vsix`. Requires VS Code **1.101+**. The extension is fully free and non-commercial; running LabVIEW benchmarks happens locally in your own activated golden VM.

**After upgrading:** the extension activates on startup, so the MCP tools refresh to the new version on the next window reload. If Copilot reports that the `LabVIEW Benchmark Actor: MCP tools` are unavailable right after upgrading from a version older than this behavior, run any `LabVIEW Benchmark Actor:` command once, then reload the window.

## Quickstart

1. **Provision a personal golden VM** — one command mints a clean Ubuntu 24.04 VM, installs LabVIEW 2026 Community Edition + VIPM from NI's apt repo, and hands off to you for the one irreducibly-human step: signing in to your NI account and **activating** LabVIEW CE. The tool then confirms activation with a headless probe VI and mints your local golden VM.
2. **Register it as an actor** — the activated VM is registered in your local actor registry; it stays local to you (no boxes are published to a shared registry).
3. **Join the mesh** — follow the [join-the-mesh quickstart](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/information-for-users/join-the-mesh.md) to answer a dispatched run and return your first plane-tagged receipt.

Full walkthroughs: the [getting-started guide](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/information-for-users/getting-started.md), the [user guide](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/information-for-users/user-guide.md), and the [command reference](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/information-for-users/command-reference.md).

## Open a capture in DIAdem

On Windows with a supported 64-bit DIAdem, **Open Capture in DIAdem Reviewer Station** opens a finished capture in the pinned [DIAdem Reviewer Station](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station). The station puts the NI traces saved in the run folder's `NITraces` folder on the capture's time base. A Desktop Execution Trace Toolkit (DETT) trace needs its `.det` and a `.txt` export:

1. Save the trace as a `.det` in `NITraces`, keeping its default name.
2. In DETT, choose **File » Export** (Ctrl+E) and save the `.txt` next to it. Keep DETT's default time format `HH:mm:ss.fffffff`, a 24-hour time of day. NI describes the export in [Saving or Exporting Trace Data](https://www.ni.com/docs/en-US/bundle/labview-desktop-execution-trace-toolkit/page/saving-or-exporting-trace-data.html).

Without the `.txt` the station cannot date the capture's local times and refuses the run; LBA then shows this export step as the fix. The whole capture procedure for the release timing check is the stage 6 capture checklist in the [Windows Sandbox reviewer README](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/develop/reviewer-workstation/windows-sandbox/README.md).

When a capture stops on Windows, LBA creates the run's `NITraces` folder and shows **Save your traces**. It copies the folder's path, reveals the folder and lists the steps: the DETT steps above, then the NI I/O Trace `.nitrace` and its comma-delimited export (**File » Export**) in the same folder.

Before each capture, stop capture in NI I/O Trace, open **Tools » Options** and raise **Call history depth** above the calls the capture will make, or turn on logging to a file. NI I/O Trace keeps only its most recent calls, so a longer capture loses its first ones (see "Capture Options" in the NI I/O Trace help).

LBA checks the saved traces with the station's read-only trace check, and again before it opens DIAdem: a `fail` keeps DIAdem closed and shows each fix, a `warn` asks (**Open anyway**), and a `pass` or a run without traces opens. **Check Traces for Capture** checks a run on demand, and **File Findings from Run** files the station's drafted findings you choose, each after its own preview. A pinned station release without the trace check says so, and DIAdem opens as before.

## Principles

- **Reproducibility over telemetry** — the mesh coordinates *runs*, not a central results database; evidence is a portable receipt owned by whoever produced it.
- **Real data, no fakes** — every capability is proven on a real capture with a committed receipt and a fail-closed gate.
- **Sandbox = the golden VM** — distributed runs execute inside your isolated VM; provenance/attestation is an opt-in stronger tier, not a gate on participation.
- **Hybrid labor** — agents drive the automation; a human does the irreducibly-human steps (the NI-account activation, hardware, physical provisioning).
- **Free + non-commercial** — LabVIEW Community Edition is the substrate; the extension ships free.

## How it's governed

The project is developed as fail-closed, receipt-backed increments. Requirements, tests, architecture decisions, and the executable gate suite stay in a checked correspondence:

| Standard | Lane | Artifact |
| --- | --- | --- |
| ISO/IEC/IEEE 29148 | Requirements | [software requirements specification](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/requirements/srs.md) |
| ISO/IEC/IEEE 42010 | Architecture | [architecture overview + ADRs](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/architecture/overview.md) |
| ISO/IEC/IEEE 29119 | Test | [test plan](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/testing/test-plan.md) |
| ISO 10007 / 12207 | Configuration & release | [CM plan](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/cm/cm-plan.md) |
| ISO/IEC/IEEE 26514 | Information for users | [user guide](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/information-for-users/user-guide.md) |

The multi-year vision and near-term slice live in the [roadmap](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/roadmap.md).

The same documentation is published as an Obsidian-ready [wiki](https://github.com/svelderrainruiz/labview-benchmark-actor/wiki), generated from `docs/`: clone `https://github.com/svelderrainruiz/labview-benchmark-actor.wiki.git` and open the folder as an Obsidian vault.

**Absorbed model:** the bounded-RAM `mprr` ring-buffer model (dual-packet policy + a frozen replay transport) is absorbed in-repo as dependency-free mirrors — the project owns it and tracks no external repository ([ADR-0009](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/docs/architecture/adr/ADR-0009-absorb-mprr-model-self-owned.md)).

**Standards baseline:** re-certified against `repo-standards-review` **v0.15.0** (commit `3d4a10f1`, ADR-0087).

## Contributing & support

- **Issues:** [github.com/svelderrainruiz/labview-benchmark-actor/issues](https://github.com/svelderrainruiz/labview-benchmark-actor/issues)
- **Changelog:** [CHANGELOG.md](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/CHANGELOG.md)
- **License:** see [LICENSE](https://github.com/svelderrainruiz/labview-benchmark-actor/blob/main/LICENSE)

*Community, non-commercial project. Not affiliated with or endorsed by National Instruments; "LabVIEW" is a trademark of its respective owner.*
