<#
.SYNOPSIS
  LBA-REQ-117 acceptance: times a real gdigrab capture through the extension's compiled capture path in an offline
  Windows Sandbox, and compares each frame's time with the wall clock painted on the screen.

.DESCRIPTION
  gdigrab needs the interactive desktop, so the probe runs as the sandbox's logged-on user. The sandbox runs its
  LogonCommand only once `wsb connect` logs that user on, so this script opens the connect window and closes it at the
  end. In the sandbox, logon.ps1 (written to -Results) copies the repository without .git, node_modules and out, and
  its node_modules, to C:\work, compiles it with its own TypeScript, starts clock.exe (clock.cs) and runs
  frame-clock-probe.mjs, which captures the desktop for -Seconds at -MaxFps and then for -ControlSeconds without
  -enc_time_base. ffmpeg is copied to the sandbox's own disk first, as an install would be, and runs twice with
  -version, each time logged in status.txt: started from the mapped folder, each start took 3.5 to 4 s, once more
  than the 5 s the extension's probes wait, and that capture timed its frames by their arrival (-Cold skips the two
  runs, so the probes meet ffmpeg's first start). Only small files reach -Results:
  result.json, rows.json, frames.jsonl, ring.json, frame-grab-times.txt, a crop of one frame's barcode and the
  logs; the PNGs stay in the sandbox. The sandbox has no network and is stopped at the end. Sandbox runs queue on
  the mutex Local\ecosystem-wsb-test. Nothing runs on this host but wsb.
  -Results names a new folder for this run (default %TEMP%\frame-clock-<yyyyMMdd-HHmmss>). A folder that already
  exists is refused before anything runs, as the station drivers refuse an existing -Out; nothing is deleted on this
  host.
  -MaxFps takes a fractional rate (12.5 stays 12.5): a finite number of at least 1, the rule of captureMaxFps, with a
  dot as the decimal separator (12,5 is refused). It reaches frame-clock-probe.mjs --max-fps culture-invariantly.

.EXAMPLE
  .\Invoke-FrameClockProbe.ps1 -FfmpegDir C:\tools\ffmpeg\bin
#>
param(
  # A folder holding the Windows ffmpeg.exe to test (mapped read-only and copied into the sandbox).
  [Parameter(Mandatory)] [string] $FfmpegDir,
  [string] $Repo = '',
  [string] $Results = '',
  [string] $NodeDir = '',
  [int] $Seconds = 20,
  [string] $MaxFps = '12',
  [int] $ControlSeconds = 10,
  [int] $TimeoutMinutes = 20,
  # Skip the two ffmpeg -version runs before the probe.
  [switch] $Cold
)
$ErrorActionPreference = 'Stop'
if ($Results -and (Test-Path -LiteralPath $Results)) { throw "LBA_USAGE: -Results $Results already exists; every run writes a new results folder" }
$maxFpsValue = 0.0
if (-not [double]::TryParse($MaxFps, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$maxFpsValue) -or
  [double]::IsNaN($maxFpsValue) -or [double]::IsInfinity($maxFpsValue) -or $maxFpsValue -lt 1) {
  throw "LBA_USAGE: -MaxFps must be a number of frames per second of at least 1 with a dot as the decimal separator, such as 12, 12.5 or 1.3; got $MaxFps"
}
if (-not $Repo) { $Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$FfmpegDir = (Resolve-Path $FfmpegDir).Path
if (-not (Test-Path (Join-Path $FfmpegDir 'ffmpeg.exe'))) { throw "no ffmpeg.exe in $FfmpegDir" }
if (-not $NodeDir) {
  $nodeHome = Get-Item (Split-Path (Get-Command node).Source)
  $NodeDir = if ($nodeHome.LinkType) { @($nodeHome.Target)[0] } else { $nodeHome.FullName }
}
# A worktree's node_modules is often a junction to another checkout, which the sandbox cannot follow.
$modules = Get-Item (Join-Path $Repo 'node_modules') -Force
$modulesDir = if ($modules.LinkType) { @($modules.Target)[0] } else { $modules.FullName }
if (-not $Results) { $Results = Join-Path $env:TEMP "frame-clock-$(Get-Date -Format 'yyyyMMdd-HHmmss')" }
New-Item -ItemType Directory -Path $Results | Out-Null
$Results = (Resolve-Path $Results).Path

$logon = @'
# Written by Invoke-FrameClockProbe.ps1; runs in the sandbox once its user has logged on.
$ErrorActionPreference = 'Continue'
function Step([string] $text) { Add-Content -Path C:\results\status.txt -Value "$([DateTime]::UtcNow.ToString('o')) $text" }
Step 'logged on'
cmd /c "robocopy C:\src C:\work /E /XD .git node_modules out /XF .git /NFL /NDL /NJH /NJS /NP /R:0 /W:0 > C:\results\copy.log"
cmd /c "robocopy C:\src_modules C:\work\node_modules /E /NFL /NDL /NJH /NJS /NP /R:0 /W:0 >> C:\results\copy.log"
Step "copied (robocopy $LASTEXITCODE)"
cmd /c "C:\node\node.exe C:\work\node_modules\typescript\bin\tsc -p C:\work > C:\results\tsc.log 2>&1"
Step "tsc exit $LASTEXITCODE"
New-Item -ItemType Directory -Force -Path C:\fc | Out-Null
cmd /c "robocopy C:\ffbin C:\fc\ffbin /E /NFL /NDL /NJH /NJS /NP /R:0 /W:0 >> C:\results\copy.log"
Step "ffmpeg copied to C:\fc\ffbin (robocopy $LASTEXITCODE)"
__WARMUP__
cmd /c "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /r:System.Windows.Forms.dll /r:System.Drawing.dll /out:C:\fc\clock.exe C:\work\experiments\mprr-capture-ring\frame-clock\clock.cs > C:\results\csc.log 2>&1"
Step "csc exit $LASTEXITCODE"
Start-Process -FilePath C:\fc\clock.exe -ArgumentList 'C:\fc\form.json'
$deadline = (Get-Date).AddSeconds(30)
while (-not (Test-Path C:\fc\form.json) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
Step "clock shown: $(Test-Path C:\fc\form.json)"
Copy-Item C:\fc\form.json C:\results\form.json -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
cmd /c "C:\node\node.exe C:\work\experiments\mprr-capture-ring\frame-clock\frame-clock-probe.mjs --repo C:\work --ffmpeg C:\fc\ffbin\ffmpeg.exe --form C:\fc\form.json --run C:\fc\run --out C:\results --seconds __SECONDS__ --max-fps __MAXFPS__ --control-seconds __CONTROL__ > C:\results\probe.log 2>&1"
Step "probe exit $LASTEXITCODE"
Set-Content -Path C:\results\done.txt -Value 'done'
'@
$warmUp = @'
foreach ($run in 'first', 'second') {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  cmd /c "C:\fc\ffbin\ffmpeg.exe -hide_banner -version > C:\results\ffmpeg-version.txt 2>&1"
  Step "ffmpeg -version ($run run) exit $LASTEXITCODE in $($watch.ElapsedMilliseconds) ms"
}
'@
if ($Cold) { $warmUp = "Step 'no warm-up: the probe meets ffmpeg''s first start'" }
$logon = $logon.Replace('__WARMUP__', $warmUp)
$logon = $logon.Replace('__SECONDS__', "$Seconds").Replace('__MAXFPS__', $maxFpsValue.ToString('R', [Globalization.CultureInfo]::InvariantCulture)).Replace('__CONTROL__', "$ControlSeconds")
Set-Content -Path (Join-Path $Results 'logon.ps1') -Value $logon -Encoding Ascii

$config = @"
<Configuration>
  <Networking>Disable</Networking>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <PrinterRedirection>Disable</PrinterRedirection>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MemoryInMB>8192</MemoryInMB>
  <MappedFolders>
    <MappedFolder><HostFolder>$Repo</HostFolder><SandboxFolder>C:\src</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$modulesDir</HostFolder><SandboxFolder>C:\src_modules</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$NodeDir</HostFolder><SandboxFolder>C:\node</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$FfmpegDir</HostFolder><SandboxFolder>C:\ffbin</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$Results</HostFolder><SandboxFolder>C:\results</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\results\logon.ps1</Command></LogonCommand>
</Configuration>
"@
# Windows Sandbox runs one instance at a time, so concurrent callers queue on this mutex.
$lock = [Threading.Mutex]::new($false, 'Local\ecosystem-wsb-test')
try { $owned = $lock.WaitOne([TimeSpan]::FromMinutes(120)) } catch [Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { throw "another sandbox run held the lock for 120 minutes; nothing ran for $Results" }
$id = $null
$connect = $null
try {
  $id = (wsb start --config $config --raw | ConvertFrom-Json).Id
  Write-Output "sandbox $id results $Results"
  Start-Sleep -Seconds 10
  $connect = Start-Process wsb -ArgumentList 'connect', '--id', $id -PassThru
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while (-not (Test-Path (Join-Path $Results 'done.txt')) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
} finally {
  if ($id) { wsb stop --id $id 2>&1 | Out-Null }
  if ($connect -and -not $connect.HasExited) { Stop-Process -Id $connect.Id -ErrorAction SilentlyContinue }
  if ($owned) { $lock.ReleaseMutex() }
  $lock.Dispose()
}
Get-Content (Join-Path $Results 'status.txt') -ErrorAction SilentlyContinue
if (-not (Test-Path (Join-Path $Results 'done.txt'))) { throw "the probe did not finish within $TimeoutMinutes minutes; partial results in $Results" }
Get-Content (Join-Path $Results 'probe.log') -ErrorAction SilentlyContinue
$resultFile = Join-Path $Results 'result.json'
if (-not (Test-Path $resultFile)) { throw "the probe wrote no result.json; see $Results" }
$result = Get-Content $resultFile -Raw | ConvertFrom-Json
Write-Output "LBA-REQ-117 frame clock: pass=$($result.pass) results $Results"
if (-not $result.pass) { exit 1 }
