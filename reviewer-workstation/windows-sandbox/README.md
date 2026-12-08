# Windows Sandbox reviewer station

PowerShell drivers that run the WIN review steps of a release (loopback probe, WIN-plane validate, stage, keys,
verdict, quorum, the exercise suites and the stage-6 measurement) inside an offline Windows Sandbox (ADR-0096). They
mirror the Hyper-V drivers in `reviewer-workstation/hyperv/` and produce the same artifacts. Windows PowerShell 5.1
and PowerShell 7 both work.

**All repository code runs inside the Sandbox.** The host side only hashes files, writes the `.wsb` configuration,
calls `wsb`, copies the explicit input files into a read-only control folder and reads the results folder. Every
repository Node program (the stage plan `stage-guest-scripts.mjs`, `await-agent-reply.mjs`, `record-release-stage.mjs`,
`build-review-target.mjs`, the enroll, sign and verify scripts, `npm ci`, the validators and the timing tools) runs in
the Sandbox from the candidate checkout mapped read-only at `C:\src`.

## Prerequisites

- Windows 11 with the Windows Sandbox feature, and the `wsb` CLI 0.8.114 or later on `PATH`. A failing `wsb` call
  fails the driver with exit 6, naming the call.
- A checkout of the candidate (`-CandidateRepo`), for example `git clone -b release/X.Y.Z <bundle> <dir>`. The drivers
  run from a checkout whose compared tooling files equal the candidate's (see [Candidate checkout](#candidate-checkout)).
- The kit, a folder passed as `-Kit` (each file can also be given on its own, see below). The reviewer-infrastructure
  baseline `v0.1.1` records the kit media hashes; the drivers re-check the ones the candidate pins.

| Kit entry | Parameter that overrides it | Check |
| --- | --- | --- |
| `node-v<.nvmrc>-win-x64\node.exe` | `-NodeDir` | its version equals the candidate's `.nvmrc` |
| `git\cmd\git.exe` and `git\bin\bash.exe`, Git for Windows (`win-plane-validate.ps1` only) | `-GitDir` | present, with its bash (MinGit has none) |
| `pwsh\pwsh.exe`, PowerShell 7 from `PowerShell-<version>-win-x64.zip` (`win-plane-validate.ps1`) | `-PwshDir` | present |
| `python\python.exe`, Python from `python-<version>-amd64.zip` (`win-plane-validate.ps1`) | `-PythonDir` | present |
| `lbabus\lbabus-<version>-src.bundle`, a git bundle of the pinned lbabus tag (`win-plane-validate.ps1`) | `-LbabusSource` | present; in the Sandbox its clone at `lbabusRelease.tag` must check out `lbabusRelease.commit`, the tag must be `lbabusRelease.tagObject` (the candidate's `release-components.json`) and the checkout must be clean |
| `lbabus\lbabus-<version>-win-x64.exe` | `-LbabusExe` | sha256 equals the candidate's `release-components.json` pin, on the host and again in the Sandbox |
| `VSCode-win32-x64-<version>.zip` (one only) | `-VsCodeZip` | present (rehearsed with 1.149.0, sha256 `91bf0866248dbcfef83a948e41e5c35b9e3c22b2b94563ec5af8b8fa6fcb47db`) |
| `wovalab.tdms-viewer-0.6.0.vsix` (`exercise.ps1 -Suite d-check`) | `-Mdv` | present (sha256 `a2ef976bb8d86a3e3fdc48d4d0567122020064293197e5ca17b9cad0543943e0`) |
| `ffmpeg\bin\ffmpeg.exe`, else `ffmpeg.exe` at the kit root (`exercise.ps1 -Suite painted-clock`) | `-FfmpegDir` | present |
| `npm-cache\` (holds `_cacache`), or an `npm-cache-X.Y.Z.tgz` of one (`win-plane-validate.ps1`) | `-NpmCache` | holds every package of the candidate's lockfile; fill it with `npm ci --cache <kit>\npm-cache` on a networked machine |

The kit folder is mapped read-only at `C:\lba-kit`. A kit file given outside the kit folder is copied into the
control folder on its own; its folder is never mapped, because it may hold other files.

`win-plane-validate.ps1` needs more than node and git: the candidate's packaging gate runs every local gate, and those
call Git's bash, `pwsh`, `python` and the lbabus source. Create `<kit>\git`, `<kit>\pwsh` and `<kit>\python`, then
unpack the media into them with Windows' `tar.exe`:

- Git for Windows from `Git-<version>-64-bit.tar.bz2`, leaving out its five symbolic links, which `tar.exe` cannot
  create and the MSYS runtime provides at run time:
  `tar.exe -xjf Git-<version>-64-bit.tar.bz2 -C <kit>\git --exclude dev/fd --exclude dev/stdin --exclude dev/stdout --exclude dev/stderr --exclude etc/mtab`
- PowerShell 7 and Python: `tar.exe -xf <zip> -C <kit>\pwsh` and `tar.exe -xf <zip> -C <kit>\python`.
- The lbabus source, on a networked machine: `git clone --bare https://github.com/svelderrainruiz/lbabus lbabus.git`,
  then `git -C lbabus.git bundle create <kit>\lbabus\lbabus-<version>-src.bundle refs/tags/<lbabusRelease.tag>`. The
  output path is absolute because `-C` would put a relative one inside `lbabus.git`. Git object ids are
  content hashes, so the Sandbox checks the clone against the pinned commit and tag object, not the bundle's bytes.

Add `-WhatIf` (alias of `-DryRun`) to any driver to print the ordered plan, ending in one `LBA_PLAN_JSON=` line,
without calling `wsb`, taking the mutex or writing a file.

Exit codes: 0 pass, 2 usage, 3 timeout, 4 guest (a step inside the Sandbox failed), 5 gate (a check failed, including
private-key material in the results and a signed verdict whose decision is not `-Verdict`; also a signed `changes` or
`fail` verdict, see below), 6 host. Every failure names the step on a final `LBA_FAIL=` line.

`sign-release.ps1` and `render-verdict.ps1 render` check on the host that the signed decision equals `-Verdict`
(`LBA_GATE`, exit 5, otherwise). With `-Verdict changes` or `-Verdict fail` they stop right after the signed verdict
with exit 5 and `LBA_FAIL=LBA_GATE: VERDICT_CHANGES: ...` or `VERDICT_FAIL: ...`: that verdict is the review's result,
kept as `visual-verdict-<v>.json` in `-Out`, and no quorum is signed. Exit 0 always means a verified pass.

## Isolation

- Every generated `.wsb` has `<Networking>Disable</Networking>`. No code path enables networking: `-Network` is
  refused with exit 2 by every driver, and the `windows-sandbox-driver` gate fails if any file here enables it.
- Clipboard, printer, audio and video redirection are disabled.
- One Sandbox runs per host. Every run takes the named mutex `Local\ecosystem-wsb-test`, which the offline Sandbox test
  runner also takes, waits up to 120 minutes for it, and releases it in a `finally` block. Concurrent runs queue.
- The Sandbox is stopped (`wsb stop --id`) in a `finally` block, also on failure or timeout. Every step inside it is
  bounded on the host and fails naming itself.
- Results leave the Sandbox only through the one read-write results folder (`-Out`), which must not exist yet. Before
  a driver returns, the results are scanned for `-----BEGIN ... PRIVATE KEY-----`; a hit exits 5.

| Sandbox path | Host source | Mode |
| --- | --- | --- |
| `C:\src` | `-CandidateRepo` | read-only |
| `C:\lba-tooling` | the checkout holding this driver (stage, sign) | read-only |
| `C:\Program Files\nodejs` | the kit's node (`-NodeDir`) | read-only |
| `C:\git` | the kit's Git for Windows (`-GitDir`, validate only) | read-only |
| `C:\Program Files\PowerShell\7` | the kit's PowerShell 7 (`-PwshDir`, validate only) | read-only |
| `C:\python` | the kit's Python (`-PythonDir`, validate only) | read-only |
| `C:\lba-kit` | `-Kit` | read-only |
| `C:\lba-run` | a fresh control folder: the step scripts and `in-sandbox\*` | read-only |
| `C:\in` | the explicit inputs (VSIX, attestation, allowlist, sign-off, kit files outside the kit) | read-only |
| `C:\keys` | `-KeyDir` | read-write in `generate-keys.ps1` only; read-only in `sign-release.ps1` and `render-quorum.ps1 sign`; absent elsewhere |
| `C:\capture` | `-RunFolder` (`measure-stage6.ps1`) | read-only |
| `C:\lba-sandbox` (then `subst D:`) | `-DRoot` (`exercise.ps1 -Suite d-check`) | read-write |
| `C:\results` | `-Out` | read-write |

## Keys

Reviewer keys are exact-version. `generate-keys.ps1` creates `-KeyDir` (or takes an existing empty one) and replaces
its ACL with an owner-only one: protected, owned by the user, and allow full control for the user and SYSTEM only.
It re-reads and verifies that ACL before anything is mapped or generated (any other rule exits 6), then maps it
read-write for that run only, enrolls the visual and quorum keys inside the Sandbox, and writes only the
public allowlist entries to the results. The key folder may not sit inside, or contain, the candidate, this checkout,
the results or any other mapped folder, and keys are never overwritten. A key file (`.pem`, `.key`, `.p8`, `.pfx`,
`.p12`) or any file from the key folder is refused as an input: keys reach a Sandbox only through the `C:\keys` map.

## Steps

| Script | Does | Pass |
| --- | --- | --- |
| `probe-loopback.ps1 -CandidateRepo [-Kit\|-NodeDir -LbabusExe] [-Version] [-Commit] [-TcpPort 7420] [-TimeoutSec 120]` | the WIN closed loop over 127.0.0.1: the candidate's stage sender (sender WIN) and `await-agent-reply.mjs`, then `record-release-stage.mjs` | `probe-readback.json` is a matched DONE from WIN for the stage task; the recorder exits 0 |
| `win-plane-validate.ps1 -CandidateRepo -Branch -ExpectCommit [-Bundle] [-NpmCache] [-Kit\|-NodeDir -GitDir -PwshDir -PythonDir -LbabusSource] [-TimeoutSec 3600]` | verifies `-Bundle` (or a bundle of the candidate's `.git`, made inside the Sandbox) in an empty bare repository, clones the lbabus source bundle at its pin into the offline lbabus cache (`LBABUS_CACHE`), then runs the candidate's WIN-plane validator with Git's bash, PowerShell 7 and Python on `PATH`: clone, `npm ci` offline (`npm_config_offline=true`) from the cache, and the packaging gate, which runs every local gate | `winPlaneReady` is true and the head equals `-ExpectCommit` |
| `release-stage-win.ps1 -Version -Commit -Vsix -Attestation -CandidateRepo [-Kit\|-NodeDir -LbabusExe -VsCodeZip] [-TcpPort 7420] [-Reviewer] [-TimeoutSec 300]` | the hyperv order over loopback: compare tooling, lbabus pin, VSIX hash, plan, stage, install, awaiter, send, record | `staged-frame-WIN-<version>.json`: a matched `release-stage@1` DONE from WIN bound to the candidate |
| `generate-keys.ps1 -Version -CandidateRepo -KeyDir [-Kit\|-NodeDir] [-Reviewer]` | enrolls the visual and quorum keys into `C:\keys` | the public entries in the results; no private key in them |
| `sign-release.ps1 -Version -Commit -Vsix -Attestation -CandidateRepo -KeyDir [-Kit\|...] [-Allowlist] [-Route UI\|Cli\|Manual] [-Verdict pass\|changes\|fail] [-Notes] [-UiAttempts 2] [-UiTimeoutSec 120] [-NoFallback]` | one signed-in lifetime: stage, guard (reviewed == shipped), install, configure, set the review target, render the visual verdict, verify it, sign and verify the quorum | `visual-verdict-<v>.json` (decision `pass`) and `quorum-signoff-<v>.json` verify against `-Allowlist`; a signed `changes` or `fail` exits 5 after the verdict |
| `render-verdict.ps1 guard\|set-target\|render\|collect -SandboxId -Out -Version [-Verdict] [-Notes]` | acts on the Sandbox a running `sign-release.ps1` holds (its `-Out` folder names the id) | as the Hyper-V step |
| `render-quorum.ps1 sign\|verify\|all -Version -Attestation -CandidateRepo [-KeyDir] [-Signoff] [-Allowlist]` | signs with `C:\keys\reviewer-quorum.pem` (read-only), or verifies a sign-off with no key mapped | `verify-quorum-signoff.mjs` exits 0 |
| `exercise.ps1 -Suite tc -CandidateRepo -Vsix [-Kit\|...]` | the reviewer manual test cases that can be driven: TC-00/01/04/05/07/10 automated, TC-02/03/06/08 screenshots for review, TC-09/11 reported blocked | `tc\index.json` (statuses and sha256 of every file); exit 5 on a FAIL |
| `exercise.ps1 -Suite d-check -CandidateRepo -Vsix -Mdv -Kit [-DRoot D:\lba-sandbox] [-HoldMinutes 45]` | maps `-DRoot` read-write, `subst D:`, installs the VSIX and MDV, sets the capture root on `D:`, holds the window until `<Out>\operator-done.txt` exists | the captures listed; the kit re-hashes unchanged (exit 5 otherwise) |
| `exercise.ps1 -Suite painted-clock -CandidateRepo -FfmpegDir\|-Kit [-Seconds 20] [-MaxFps 12]` | runs the candidate's own offline painted-clock harness (`experiments/mprr-capture-ring/frame-clock/`), which takes the same mutex; the candidate needs `node_modules` (run `npm ci` in a Sandbox first) | its `result.json` has `pass: true` |
| `measure-stage6.ps1 -CandidateRepo -RunFolder [-Det] [-ClockTile r,c]... [-IndicatorTile r,c] [-Fps] [-WindowMs from,to]` | maps the capture run folder read-only at `C:\capture` and runs the candidate's `experiments/dett-timing` tools; the tiles stay in the Sandbox. `-Det` names the trace relative to the run folder, also in a subfolder (`NITraces\Main Application Instance.det`); without it the run folder must hold exactly one `.det` | `stage6-verdict.json` (aggregates only); exit 5 on a measured FAIL, 4 when refused or unmeasurable |

`-Kit|...` stands for `-Kit` or the individual `-NodeDir`, `-LbabusExe`, `-VsCodeZip` overrides. Every driver also
takes `-Out` (the new results folder), `-WhatIf` and `-Network` (always refused).

### Stage 6 capture checklist

`measure-stage6.ps1` measures the VI's indicator against the DETT run events, so the capture must follow these steps:

1. **Screens.** Put the VI's front panel on a different screen from the DETT and NI I/O Trace windows, fully visible
   and not covered by any window, and record which screen it is on. A trace tool's event list scrolls once per run
   and would otherwise be measured instead of the indicator; the refusal `ambiguous-indicator` reports such a strip.
2. **Runs.** Start the capture, then click **Run** once per run: at least 40 runs, about one second apart. Do not use
   **Run Continuously**.
3. **Stop.** After the last run, run **LabVIEW Benchmark Actor: Stop LabVIEW Capture** from the Command Palette and
   wait for it to finish: the **LabVIEW Benchmark Actor** Output channel shows `capture stopped: <n> frames, …` and
   the **LabVIEW Launch Frame Correlator** opens on the capture. Stop writes the run folder's `capture.json` as it
   finishes, and `measure-stage6.ps1` refuses a run folder without it. If Stop reports
   `Assemble LabVIEW capture failed: …` instead, the run folder may have no `capture.json`: capture again.
4. **Run folder.** Each capture is a `captures\run-<uuid>` folder under `labviewBenchmarkActor.captureStorageRoot`
   (or the extension's global storage when that setting is empty); take the newest one. Create `NITraces` in it.
5. **DETT.** Save the trace into `<run folder>\NITraces\`, keeping DETT's default name `Main Application Instance.det`.
   Then use DETT **File » Export** (Ctrl+E) to write the `.txt` into the same `NITraces` folder, with an absolute time
   of day: keep DETT's default time format `HH:mm:ss.fffffff` (24-hour) on the General page of the Options dialog,
   because a 12-hour `hh` format moves an afternoon export 12 hours away from the `.det`. NI describes the steps in
   [Saving or Exporting Trace Data](https://www.ni.com/docs/en-US/bundle/labview-desktop-execution-trace-toolkit/page/saving-or-exporting-trace-data.html).
6. **NI I/O Trace.** Save the I/O Trace log into the same `NITraces` folder.

Then, from `reviewer-workstation\windows-sandbox`, run:

```powershell
.\measure-stage6.ps1 -CandidateRepo <checkout> -RunFolder <run folder> -Det "NITraces\Main Application Instance.det" -Kit <kit> -Out <results folder>
```

`<checkout>` is the candidate checkout, `<kit>` the station kit folder (it holds the node of the candidate's
`.nvmrc`; `-NodeDir` may name that node instead), and `<results folder>` a folder that does not exist yet, where
`stage6-verdict.json` is written. Add `-IndicatorTile r,c` on the VI's indicator when the refusal asks for it.

## Visual verdict routes

`sign-release.ps1` opens the Sandbox window on the desktop (`wsb connect`) and runs the UI steps as the signed-in user.

- **UI** (default): `in-sandbox\ui-verdict.ps1` starts VS Code with a quiet workbench (no welcome page, walkthroughs,
  AI onboarding or workspace-trust prompt), runs "Render Reviewer Verdict" from the command palette, answers the
  notification and the notes input box, and waits for `handoff\verdicts\extension-<v>.json` (`-UiTimeoutSec`, 120 s).
  The signed decision must be the button asked for: a record of another decision (a Tab that landed one button off) is
  deleted and the attempt fails. It tries `-UiAttempts` times; then, unless `-NoFallback`, it falls back to the CLI
  route, which signs the requested decision.
- **Cli**: `sign-visual-verdict.mjs` signs the same request with the same key in the Sandbox.
- **Manual**: the reviewer renders the verdict on the Sandbox desktop; the driver waits up to `-ManualTimeoutSec`.

The route used is written to `sign-route.json` (with each UI attempt's duration) and appended to the verdict notes
(ADR-0096 decision 6). Do not touch the keyboard or mouse while the UI route runs.

## Candidate checkout

The tooling (step scripts, in-Sandbox helpers, the stage planner and evidence builders) comes from the checkout that
holds this driver, mapped at `C:\lba-tooling`. The candidate's `release-components.json`, version and VSIX come from
`-CandidateRepo`. The files listed in `tooling-compare.json` (the static import closure of the evidence builders, the
record step and every `in-sandbox` helper) must be byte-equal in both, else the step exits 2 naming the file. The
release data files the builders read are excluded, each with a reason in that file.

## Self-test

`node reviewer-workstation/windows-sandbox/windows-sandbox-driver.selftest.mjs` (the `windows-sandbox-driver` gate)
runs every driver with `-WhatIf` and the module against a fake `wsb` client, a PowerShell recorder named by
`LBA_WSB`. A `wsb.cmd` shim is not used, because `cmd.exe` would re-parse the `.wsb` XML. It proves that every
configuration disables networking and `-Network` exits 2, that the key map is read-write only in `generate-keys`, that
no key path is copied in, that `release-stage-win.ps1` keeps the hyperv order, that a planted private key exits 5, that
a signed decision other than `-Verdict` is refused (exit 5) and a UI record of another decision is deleted, that a stale
step `.exit` file is never read as a new step's result, that a `node.exe` without the `.nvmrc` ProductVersion is
refused, that the painted-clock harness refuses an existing `-Results` folder and leaves its files
untouched, that an existing key folder with another user's rule ends with exactly the owner-only ACL and that the ACL
check refuses any other rule, a deny rule, inheritance or another owner (exit 6), that a fractional `-Fps 12.5` or
`-MaxFps 12.5` reaches crosscheck and the harness as `12.5` under a de-DE culture while a comma decimal such as `12,5`
is refused, that `win-plane-validate.ps1` maps Git, PowerShell 7 and Python, refuses (exit 2) a Git without bash, a
missing `pwsh.exe`, `python.exe` or lbabus source bundle and a candidate that pins no lbabus source, verifies the bundle
in an empty bare repository and clones the lbabus source at its pin before the validator, and that `-WhatIf` calls no
`wsb`. The pwsh cases need pwsh on Windows and are reported as skipped elsewhere. Run it inside
a Sandbox or on the Linux workstation, as all repository code.
