<#
.SYNOPSIS
  Stages 4.4, 4.5 and 5 of the 2.0.0 release in one offline Windows Sandbox (ADR-0096): the reviewer test cases (tc),
  the painted-clock check of LBA-REQ-117 (painted-clock) and the D: check of Discussion #149 (d-check).
.DESCRIPTION
  -Suite tc (interactive; the Sandbox window opens on this desktop):
    bootstrap (pinned lbabus, VS Code), stage the candidate VSIX (sha256 checked), install it as the user, write the
    user settings (quiet workbench; busNetHosts 127.0.0.1, busNetLog C:\lba-bus\reviewer.log), start an lbabus
    listener on 127.0.0.1 and run docs/testing/reviewer-manual-test-plan.md:
      TC-00  installed id@version listed, reviewer commands contributed           automated
      TC-01  Write Agent Instructions creates AGENTS.md in the open folder          automated + screenshot
      TC-02  Show Agent Instructions; TC-03 Check Agent Instructions; TC-06 viewer  screenshot, REVIEW
      TC-04  a NOTE sent to the listener shows in lbabus net poll; Poll Bus run     automated + screenshot
      TC-05  Post Coordination Note through the UI reaches the listener's log       automated + screenshot
      TC-07  lbabus capabilities exits 0; Show Host Capabilities run                automated + screenshot
      TC-08  AGENTS.md copied to the results for the reviewer's judgement           REVIEW
      TC-10  the installed stdio MCP server lists its tools; get_benchmark_series   automated
      TC-09  needs licensed LabVIEW                                                 BLOCKED (precondition)
      TC-11  needs a signed-in chat model and network (PASSED in 1.6.7)             BLOCKED (offline; disclose)
    Results: tc\index.json (status per case, every file with its sha256), tc\*.png, tc\manifest.json, tc\mcp.json.
    Exit 5 when an automated check fails; REVIEW cases are judged from the screenshots.
  -Suite painted-clock: runs the candidate's own experiments\mprr-capture-ring\frame-clock\Invoke-FrameClockProbe.ps1
    (#19; an offline Sandbox driver that takes the same mutex) with -FfmpegDir, the kit node, -Seconds 20 and -MaxFps
    12 (a fractional rate such as 12.5 is kept and passed on culture-invariantly; at least 1; a dot is the decimal
    separator, 12,5 is refused), into -Out. The
    candidate needs node_modules (typescript), which npm ci made inside a Sandbox. Exit 5 when the
    probe misses #19's targets (frame time minus painted time p50 within 20 ms, p95 of its absolute value <= 40 ms).
  -Suite d-check (interactive): -DRoot (D:\lba-sandbox) is mapped read-write at C:\lba-sandbox and subst D: is run in
    the user session; the candidate VSIX and -Mdv are installed; captureStorageRoot is D:\lba-captures. VS Code opens
    and the operator makes the capture and the marker checks of #149 in the Sandbox window, then creates
    <Out>\operator-done.txt on this host (or -HoldMinutes ends). The driver collects every capture.json, a tdms.json
    (name, size, sha256 of each .tdms/.tdms_index) and the user-marker counts into dcheck\index.json, and re-hashes
    the kit: a changed kit file is a gate failure (exit 5).
  Exit codes: 0 pass, 2 usage, 3 timeout, 4 Sandbox step failed, 5 gate, 6 host error. -WhatIf prints the plan only.
.EXAMPLE
  .\exercise.ps1 -Suite tc -CandidateRepo D:\lba-release\2.0.0\cand -Vsix D:\lba-release\2.0.0\in\labview-benchmark-actor-2.0.0.vsix -Kit D:\lba-sandbox\kit -Out D:\lba-release\2.0.0\results\tc
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('tc', 'painted-clock', 'd-check')][string]$Suite,
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$Out,
  [string]$Vsix,
  [string]$Mdv,
  [string]$DRoot = 'D:\lba-sandbox',
  [string]$FfmpegDir,
  [string]$Kit, [string]$NodeDir, [string]$LbabusExe, [string]$VsCodeZip,
  [int]$Seconds = 20,
  [string]$MaxFps = '12',
  [int]$HoldMinutes = 45,
  [string]$ExtensionId = 'svelderrainruiz.labview-benchmark-actor',
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun

# The kit's file hashes (relative path -> sha256), before and after the D: check.
function Get-KitHashes([string]$Root) {
  $h = @{}
  foreach ($f in Get-ChildItem -LiteralPath $Root -Recurse -File -Force) { $h[$f.FullName.Substring($Root.Length).TrimStart('\')] = Get-LbaHostSha256 -Path $f.FullName }
  return $h
}
function Write-Index([string]$Dir, $Doc) {
  $files = @(Get-ChildItem -LiteralPath $Dir -Recurse -File | Where-Object { $_.Name -ne 'index.json' } | Sort-Object FullName | ForEach-Object {
    [ordered]@{ file = $_.FullName.Substring($Dir.Length).TrimStart('\'); sha256 = (Get-LbaHostSha256 -Path $_.FullName) } })
  $Doc.files = $files
  [IO.File]::WriteAllText((Join-Path $Dir 'index.json'), (ConvertTo-Json -InputObject $Doc -Depth 8) + "`n", (New-Object Text.UTF8Encoding($false)))
}

Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'package.json')) "-CandidateRepo $CandidateRepo is not a candidate checkout"

  if ($Suite -eq 'painted-clock') {
    $harness = Join-Path $CandidateRepo 'experiments\mprr-capture-ring\frame-clock\Invoke-FrameClockProbe.ps1'
    Assert-LbaArgument (Test-Path -LiteralPath $harness) "the candidate has no $harness (it predates LBA-REQ-117, #19)"
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'node_modules\typescript')) "the candidate has no node_modules\typescript; run npm ci for it inside a Sandbox first (the probe compiles the candidate)"
    if (-not $FfmpegDir) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -FfmpegDir'; $FfmpegDir = if (Test-Path -LiteralPath (Join-Path $Kit 'ffmpeg\bin\ffmpeg.exe')) { Join-Path $Kit 'ffmpeg\bin' } else { $Kit } }
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $FfmpegDir 'ffmpeg.exe')) "$FfmpegDir has no ffmpeg.exe"
    $maxFpsValue = 0.0
    $parsed = [double]::TryParse($MaxFps, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$maxFpsValue)
    Assert-LbaArgument ($parsed -and -not [double]::IsNaN($maxFpsValue) -and -not [double]::IsInfinity($maxFpsValue) -and $maxFpsValue -ge 1) "-MaxFps must be a number of frames per second of at least 1 with a dot as the decimal separator, such as 12, 12.5 or 1.3; got $MaxFps"
    $maxFpsText = $maxFpsValue.ToString('R', [Globalization.CultureInfo]::InvariantCulture)
    $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir
    Assert-LbaArgument (-not (Test-Path -LiteralPath $Out)) "-Out $Out already exists; every run writes a new results folder"
    Add-LbaStep 'lock' 'Local\ecosystem-wsb-test' 'taken by the candidate harness itself (wait up to 120 min)'
    Add-LbaStep 'sbx-harness' $harness "-Repo $CandidateRepo -FfmpegDir $FfmpegDir -NodeDir $($kitInfo.NodeDir) -Results $Out -Seconds $Seconds -MaxFps $maxFpsText (Networking Disable; C:\src, C:\src_modules, C:\node, C:\ffbin read-only; C:\results read-write)"
    Add-LbaStep 'host-check' "$Out\result.json" "pass: frame time minus painted time p50 within 20 ms, p95 |.| <= 40 ms (#19)"
    if (-not (Test-LbaDryRun)) {
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $harness -FfmpegDir $FfmpegDir -Repo (Resolve-Path -LiteralPath $CandidateRepo).Path -Results $Out -NodeDir $kitInfo.NodeDir -Seconds $Seconds -MaxFps $maxFpsText
      $code = $LASTEXITCODE
      $result = Join-Path $Out 'result.json'
      if (-not (Test-Path -LiteralPath $result)) { throw "LBA_GUEST: the painted-clock probe wrote no result.json (exit $code); see $Out" }
      Assert-LbaNoPrivateKey -Path $Out
      $r = Get-Content -Raw -LiteralPath $result | ConvertFrom-Json
      if ($code -ne 0 -or $r.pass -ne $true) { throw "LBA_GATE: the painted-clock probe missed #19's targets (exit $code); see $result" }
      Write-Output "exercise painted-clock: pass; $result"
    }
    Write-LbaPlan -Title 'exercise painted-clock'
    return
  }

  Assert-LbaArgument ([bool]$Vsix -and (Test-Path -LiteralPath $Vsix -PathType Leaf)) "-Vsix (the candidate VSIX) is required and must exist"
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir -LbabusExe $LbabusExe -VsCodeZip $VsCodeZip -NeedsLbabus -NeedsVsCode
  $pin = Assert-LbaLbabusPin -CandidateRepo $CandidateRepo -LbabusExe $kitInfo.LbabusExe
  $vsixSha = '<sha256 of -Vsix>'
  if (-not (Test-LbaDryRun)) { $vsixSha = Get-LbaHostSha256 -Path $Vsix }
  Add-LbaStep 'host-hash' $Vsix 'the sha256 the staged copy must equal'
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  $inputs = @($Vsix) + $station.Inputs
  $runId = [guid]::NewGuid().ToString('N').Substring(0, 8)
  $vars = @{
    vsixSha = $vsixSha; vsix = 'C:\in\' + (Split-Path -Leaf $Vsix); lbabus = $station.Paths['LbabusExe']; pin = $pin.Sha256
    vscode = $station.Paths['VsCodeZip']; extensionId = $ExtensionId.ToLowerInvariant(); runId = $runId; mdv = $null
  }
  $userSetup = @'
New-Item -ItemType Directory -Force -Path C:\results\$($V.dir) | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead('C:\lba-review\candidate.vsix')
try { $r = New-Object IO.StreamReader(($z.GetEntry('extension/package.json')).Open()); $pj = $r.ReadToEnd() | ConvertFrom-Json; $r.Dispose() } finally { $z.Dispose() }
$id = ($pj.publisher + '.' + $pj.name).ToLowerInvariant()
$m = [ordered]@{ id = $id; version = $pj.version; commands = @($pj.contributes.commands | ForEach-Object { $_.command }) }
[IO.File]::WriteAllText("C:\results\$($V.dir)\manifest.json", (ConvertTo-Json -InputObject $m -Depth 4), (New-Object Text.UTF8Encoding($false)))
$code = 'C:\Program Files\Microsoft VS Code\bin\code.cmd'
Invoke-LbaNative $code @('--install-extension', 'C:\lba-review\candidate.vsix', '--force')
if ($V.mdv) { Invoke-LbaNative $code @('--install-extension', $V.mdv, '--force') }
$list = @(Invoke-LbaNative $code @('--list-extensions', '--show-versions'))
$list
[IO.File]::WriteAllLines("C:\results\$($V.dir)\extensions.txt", $list)
if (-not ($list -contains ($id + '@' + $pj.version))) { throw "the installed extensions do not list $id@$($pj.version)" }
Write-Output "INSTALLED=$id@$($pj.version)"
'@

  if ($Suite -eq 'tc') {
    $vars.dir = 'tc'
    Invoke-LbaStation -Title 'exercise tc' -Out $Out -Maps $station.Maps -Inputs $inputs -Interactive -Body {
      Invoke-LbaBootstrap -Vars $vars -VsCode
      Invoke-LbaStageVsix -Vars $vars
      [void](Invoke-LbaSandbox -Name 'install' -As User -Describe 'code --install-extension the staged VSIX; manifest.json; TC-00: --list-extensions shows <id>@<version>' -Vars $vars -TimeoutSec 600 -Script $userSetup)
      [void](Invoke-LbaSandbox -Name 'settings' -As User -Describe 'quiet workbench; busNetHosts 127.0.0.1, busNetLog C:\lba-bus\reviewer.log; empty folder C:\lba-ws' -Vars $vars -Script @'
New-Item -ItemType Directory -Force -Path C:\lba-ws, C:\lba-bus | Out-Null
$ShotDir = 'C:\results\tc'
. C:\lba-run\in-sandbox\ui-lib.ps1
Set-QuietWorkbench -Extra @{ 'labviewBenchmarkActor.busNetHosts' = '127.0.0.1'; 'labviewBenchmarkActor.busNetLog' = 'C:\lba-bus\reviewer.log' }
Get-Content -Raw (Join-Path $env:APPDATA 'Code\User\settings.json')
'@)
      $listener = Invoke-LbaSandbox -Name 'bus listener' -As User -Background -Describe 'lbabus net listen --tcp 7420 --log C:\lba-bus\reviewer.log (the 127.0.0.1 peer of TC-04/05)' -Vars $vars -Script @'
Invoke-LbaNative $V.lbabus @('net', 'listen', '--tcp', '7420', '--log', 'C:\lba-bus\reviewer.log')
'@
      [void](Invoke-LbaSandbox -Name 'wait-listening' -Describe 'the listener holds tcp 7420' -Vars $vars -TimeoutSec 120 -Script @'
for ($i = 0; $i -lt 100; $i++) { if (Get-NetTCPConnection -State Listen -LocalPort 7420 -ErrorAction SilentlyContinue) { exit 0 }; Start-Sleep -Milliseconds 500 }
throw 'nothing listens on tcp 7420'
'@)
      $ui = {
        param([string]$Name, [string]$Title, [string]$Label, [string]$Text, [int]$Wait = 5)
        $vars.uiTitle = $Title; $vars.uiLabel = $Label; $vars.uiText = $Text; $vars.uiWait = $Wait
        return (Invoke-LbaSandbox -Name $Name -As User -AllowFail -TimeoutSec 240 -Describe "in-sandbox\ui-command.ps1 '$Title'; screenshot tc\NN-$Label.png" -Vars $vars -Script @'
$a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\lba-run\in-sandbox\ui-command.ps1', '-Title', $V.uiTitle, '-Label', $V.uiLabel, '-WaitSec', [string]$V.uiWait, '-Folder', 'C:\lba-ws', '-ShotDir', 'C:\results\tc')
if ($V.uiText) { $a += @('-Text', $V.uiText) }
Invoke-LbaNative powershell.exe $a
'@)
      }
      $s = [ordered]@{}
      $s['TC-01'] = & $ui 'TC-01 write agents' 'LabVIEW Benchmark Actor: Write Agent Instructions' 'tc-01-write-agents' $null 4
      $s['TC-01-check'] = Invoke-LbaSandbox -Name 'TC-01 check' -As User -AllowFail -Describe 'C:\lba-ws\AGENTS.md exists; copy it to tc\AGENTS.md (TC-08)' -Vars $vars -Script @'
if (-not (Test-Path -LiteralPath C:\lba-ws\AGENTS.md)) { throw 'Write Agent Instructions created no C:\lba-ws\AGENTS.md' }
Copy-Item -LiteralPath C:\lba-ws\AGENTS.md -Destination C:\results\tc\AGENTS.md
Get-Content -LiteralPath C:\lba-ws\AGENTS.md -TotalCount 1
'@
      $s['TC-02'] = & $ui 'TC-02 show agents' 'LabVIEW Benchmark Actor: Show Agent Instructions' 'tc-02-show-agents' $null 4
      $s['TC-03'] = & $ui 'TC-03 check agents' 'LabVIEW Benchmark Actor: Check Agent Instructions' 'tc-03-check-agents' $null 3
      $s['TC-04-cli'] = Invoke-LbaSandbox -Name 'TC-04 send and poll' -As User -AllowFail -Describe 'lbabus net send --hosts 127.0.0.1 a marked NOTE; lbabus net poll --log C:\lba-bus\reviewer.log --tail 10 shows it' -Vars $vars -Script @'
$note = 'NOTE reviewer poll smoke test ' + $V.runId
Invoke-LbaNative $V.lbabus @('net', 'send', '--hosts', '127.0.0.1', '--tcp', '7420', '--type', 'NOTE', '--message', $note)
Start-Sleep -Seconds 2
$poll = @(Invoke-LbaNative $V.lbabus @('net', 'poll', '--log', 'C:\lba-bus\reviewer.log', '--tail', '10'))
$poll
if (-not ($poll -match [regex]::Escape($note))) { throw "the poll does not show '$note'" }
'@
      $s['TC-04'] = & $ui 'TC-04 poll bus' 'LabVIEW Benchmark Actor: Poll Coordination Bus' 'tc-04-poll-bus' $null 6
      $s['TC-05'] = & $ui 'TC-05 post note' 'LabVIEW Benchmark Actor: Post Coordination Note' 'tc-05-post-note' "NOTE reviewer VM smoke test $runId" 6
      $s['TC-05-check'] = Invoke-LbaSandbox -Name 'TC-05 check' -As User -AllowFail -Describe "lbabus net poll --log C:\lba-bus\reviewer.log --type NOTE shows the UI-posted note" -Vars $vars -Script @'
$note = 'NOTE reviewer VM smoke test ' + $V.runId
for ($i = 0; $i -lt 20; $i++) {
  $poll = @(Invoke-LbaNative $V.lbabus @('net', 'poll', '--log', 'C:\lba-bus\reviewer.log', '--type', 'NOTE', '--tail', '10'))
  if ($poll -match [regex]::Escape($note)) { $poll; exit 0 }
  Start-Sleep -Seconds 1
}
$poll
throw "the listener's log does not show '$note'"
'@
      $s['TC-06'] = & $ui 'TC-06 viewer' 'LabVIEW Benchmark Actor: Open Benchmark Viewer' 'tc-06-viewer' $null 6
      $s['TC-07-cli'] = Invoke-LbaSandbox -Name 'TC-07 capabilities' -As User -AllowFail -Describe 'lbabus capabilities exits 0' -Vars $vars -Script @'
$c = @(Invoke-LbaNative $V.lbabus @('capabilities'))
$c
[IO.File]::WriteAllLines('C:\results\tc\capabilities.txt', $c)
'@
      $s['TC-07'] = & $ui 'TC-07 capabilities' 'LabVIEW Benchmark Actor: Show Host Capabilities' 'tc-07-capabilities' $null 8
      $s['TC-10'] = Invoke-LbaSandbox -Name 'TC-10 MCP server' -As User -AllowFail -Describe 'in-sandbox\mcp-probe.mjs on the installed extension: tools/list and get_benchmark_series' -Vars $vars -Script @'
$ext = @(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.vscode\extensions') -Directory | Where-Object { $_.Name -like ($V.extensionId + '-*') })
if ($ext.Count -ne 1) { throw "expected one installed $($V.extensionId), found $($ext.Count)" }
Invoke-LbaNativeTo -File node -Arguments @('C:\lba-run\in-sandbox\mcp-probe.mjs', $ext[0].FullName, 'C:\lba-tools\lbabus\lbabus.exe') -Out C:\results\tc\mcp.json
Get-Content -Raw C:\results\tc\mcp.json
'@
    }
    if (-not (Test-LbaDryRun)) {
      $dir = Join-Path $Out 'tc'
      $ok = { param($h) $null -ne $h -and $h.Exit -eq 0 }
      $man = Get-Content -Raw -LiteralPath (Join-Path $dir 'manifest.json') | ConvertFrom-Json
      $needCmds = @('writeAgents', 'showAgents', 'checkAgents', 'pollBus', 'postNote', 'openViewer', 'showCapabilities', 'renderReviewerVerdict') | ForEach-Object { "labviewBenchmarkActor.$_" }
      $missing = @($needCmds | Where-Object { $man.commands -notcontains $_ })
      $mcp = $null
      if (Test-Path -LiteralPath (Join-Path $dir 'mcp.json')) { $mcp = Get-Content -Raw -LiteralPath (Join-Path $dir 'mcp.json') | ConvertFrom-Json }
      $needTools = @('get_host_capabilities', 'get_benchmark_series', 'poll_coordination_bus', 'post_coordination_note', 'export_capture_clip', 'add_capture_marker', 'remove_capture_marker')
      $shot = { param($label) @(Get-ChildItem -LiteralPath $dir -Filter "*-$label.png" | ForEach-Object { "tc\$($_.Name)" }) }
      $case = { param($id, $status, $note, $evidence) [ordered]@{ id = $id; status = $status; note = $note; evidence = @($evidence) } }
      $st = { param($cond) if ($cond) { 'PASS' } else { 'FAIL' } }
      $cases = @(
        (& $case 'TC-00' (& $st ($missing.Count -eq 0)) "installed $($man.id)@$($man.version) (code --list-extensions); missing commands: $($missing -join ', ')" @('tc\manifest.json', 'tc\extensions.txt')),
        (& $case 'TC-01' (& $st ((& $ok $s['TC-01']) -and (& $ok $s['TC-01-check']))) 'first run creates AGENTS.md; the Show Diff / Overwrite modal paths are judged by the reviewer' (@('tc\AGENTS.md') + (& $shot 'tc-01-write-agents'))),
        (& $case 'TC-02' 'REVIEW' 'read-only canonical AGENTS.md editor; judge from the screenshot' (& $shot 'tc-02-show-agents')),
        (& $case 'TC-03' 'REVIEW' 'unmodified file: the "matches the shipped extension canonical" toast; judge from the screenshot' (& $shot 'tc-03-check-agents')),
        (& $case 'TC-04' (& $st ((& $ok $s['TC-04-cli']) -and (& $ok $s['TC-04']))) 'a marked NOTE sent to the 127.0.0.1 listener shows in lbabus net poll; the Output channel in the screenshot' (& $shot 'tc-04-poll-bus')),
        (& $case 'TC-05' (& $st ((& $ok $s['TC-05']) -and (& $ok $s['TC-05-check']))) 'the note posted through the UI reaches the listener log (lbabus net poll --type NOTE)' (& $shot 'tc-05-post-note')),
        (& $case 'TC-06' 'REVIEW' 'Benchmark Viewer webview renders the bundled MPRR series; judge from the screenshot' (& $shot 'tc-06-viewer')),
        (& $case 'TC-07' (& $st ((& $ok $s['TC-07-cli']) -and (& $ok $s['TC-07']))) 'lbabus capabilities exits 0; the Output channel in the screenshot' (@('tc\capabilities.txt') + (& $shot 'tc-07-capabilities'))),
        (& $case 'TC-08' 'REVIEW' 'subjective: read tc\AGENTS.md' @('tc\AGENTS.md')),
        (& $case 'TC-09' 'BLOCKED' 'precondition: licensed LabVIEW is not in the Sandbox (as in 1.6.7)' @()),
        (& $case 'TC-10' (& $st ((& $ok $s['TC-10']) -and $mcp -and $mcp.seriesOk -and @($needTools | Where-Object { $mcp.tools -notcontains $_ }).Count -eq 0)) "stdio MCP server: $(if ($mcp) { $mcp.count } else { 0 }) tools; get_benchmark_series ok: $(if ($mcp) { $mcp.seriesOk } else { $false })" @('tc\mcp.json')),
        (& $case 'TC-11' 'BLOCKED' 'offline: needs a signed-in chat model and network. PASSED in 1.6.7, so this is a regression in coverage the verdict notes must disclose' @())
      )
      $doc = [ordered]@{ schema = 'lba-sandbox-exercise@1'; suite = 'tc'; vsixSha256 = $vsixSha; networking = 'Disable'; cases = $cases; files = @() }
      Write-Index -Dir $dir -Doc $doc
      $failed = @($cases | Where-Object { $_.status -eq 'FAIL' } | ForEach-Object { $_.id })
      foreach ($c in $cases) { Write-Output ('{0,-6} {1,-7} {2}' -f $c.id, $c.status, $c.note) }
      if ($failed.Count -gt 0) { throw "LBA_GATE: automated test cases failed: $($failed -join ', '); see $dir\index.json" }
      Write-Output "exercise tc: no automated case failed; REVIEW cases to judge from the screenshots in $dir"
    }
    Write-LbaPlan -Title 'exercise tc'
    return
  }

  # d-check
  Assert-LbaArgument ([bool]$Mdv -and (Test-Path -LiteralPath $Mdv -PathType Leaf)) '-Mdv (the MDV VSIX, wovalab.tdms-viewer-0.6.0.vsix) is required and must exist'
  Assert-LbaArgument (Test-Path -LiteralPath $DRoot -PathType Container) "-DRoot $DRoot is not a folder"
  Assert-LbaArgument ([bool]$Kit) '-Suite d-check needs -Kit (it is re-hashed after the run)'
  $kitRoot = (Resolve-Path -LiteralPath $Kit).Path
  $inputs += $Mdv
  $vars.mdv = 'C:\in\' + (Split-Path -Leaf $Mdv)
  $vars.dir = 'dcheck'
  $before = $null
  Add-LbaStep 'host-hash' $kitRoot 'sha256 of every kit file, before the run'
  if (-not (Test-LbaDryRun)) { $before = Get-KitHashes $kitRoot }
  $done = Join-Path $Out 'operator-done.txt'
  Invoke-LbaStation -Title 'exercise d-check' -Out $Out -Maps $station.Maps -WritableMaps @([pscustomobject]@{ Host = $DRoot; Sandbox = 'C:\lba-sandbox' }) -Inputs $inputs -Interactive -Body {
    Invoke-LbaBootstrap -Vars $vars -VsCode
    Invoke-LbaStageVsix -Vars $vars
    [void](Invoke-LbaSandbox -Name 'install' -As User -Describe 'code --install-extension the staged VSIX and MDV; --list-extensions shows <id>@<version>' -Vars $vars -TimeoutSec 600 -Script $userSetup)
    [void](Invoke-LbaSandbox -Name 'subst and settings' -As User -Describe 'subst D: C:\lba-sandbox in the user session; captureStorageRoot D:\lba-captures; quiet workbench; open VS Code' -Vars $vars -Script @'
if (-not (Test-Path D:\)) { Invoke-LbaNative subst.exe @('D:', 'C:\lba-sandbox') }
if (-not (Test-Path D:\)) { throw 'subst D: C:\lba-sandbox did not give a D: drive' }
New-Item -ItemType Directory -Force -Path D:\lba-captures | Out-Null
$ShotDir = 'C:\results\dcheck'
. C:\lba-run\in-sandbox\ui-lib.ps1
Set-QuietWorkbench -Extra @{ 'labviewBenchmarkActor.captureStorageRoot' = 'D:\lba-captures' }
Start-Code
Shot 'ready'
'@)
    Add-LbaStep 'operator' "$HoldMinutes min" "the operator makes the capture and the marker checks of #149 in the Sandbox window, then creates $done"
    if (-not (Test-LbaDryRun)) {
      Write-Output "exercise d-check: VS Code is open in the Sandbox window; make the #149 stage-5 checks there, then create $done (holding up to $HoldMinutes min)"
      $deadline = (Get-Date).AddMinutes($HoldMinutes)
      while (-not (Test-Path -LiteralPath $done) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
    }
    [void](Invoke-LbaSandbox -Name 'collect' -As User -Describe 'every capture.json under D:\lba-captures; tdms.json (name, size, sha256); user-marker counts; a final screenshot' -Vars $vars -TimeoutSec 900 -Script @'
$ShotDir = 'C:\results\dcheck'
. C:\lba-run\in-sandbox\ui-lib.ps1
Shot 'final'
$root = 'C:\lba-sandbox\lba-captures'
$tdms = @(); $captures = @()
if (Test-Path -LiteralPath $root) {
  foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.Extension -in '.tdms', '.tdms_index' }) {
    $tdms += [ordered]@{ file = $f.FullName.Substring($root.Length).TrimStart('\'); bytes = $f.Length; sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash.ToLowerInvariant() }
  }
  $n = 0
  foreach ($c in Get-ChildItem -LiteralPath $root -Recurse -File -Filter capture.json) {
    $n += 1
    $dest = "C:\results\dcheck\capture-$n.json"
    Copy-Item -LiteralPath $c.FullName -Destination $dest
    $j = Get-Content -Raw -LiteralPath $c.FullName | ConvertFrom-Json
    $markers = @()
    if ($j.PSObject.Properties['markers']) { $markers = @($j.markers | Where-Object { $_.kind -eq 'user-marker' }) }
    $captures += [ordered]@{ file = "capture-$n.json"; run = $c.Directory.Name; userMarkers = $markers.Count; labels = @($markers | ForEach-Object { $_.label }) }
  }
}
[IO.File]::WriteAllText('C:\results\dcheck\tdms.json', (ConvertTo-Json -InputObject @{ files = $tdms } -Depth 5), (New-Object Text.UTF8Encoding($false)))
[IO.File]::WriteAllText('C:\results\dcheck\captures.json', (ConvertTo-Json -InputObject @{ captures = $captures } -Depth 5), (New-Object Text.UTF8Encoding($false)))
Write-Output "CAPTURES=$($captures.Count) TDMS=$($tdms.Count)"
'@)
  }
  Add-LbaStep 'host-check' $kitRoot 'every kit file hashes as before the run'
  if (-not (Test-LbaDryRun)) {
    $after = Get-KitHashes $kitRoot
    $changed = @($before.Keys + $after.Keys | Select-Object -Unique | Where-Object { $before[$_] -ne $after[$_] })
    $dir = Join-Path $Out 'dcheck'
    $caps = (Get-Content -Raw -LiteralPath (Join-Path $dir 'captures.json') | ConvertFrom-Json).captures
    $doc = [ordered]@{ schema = 'lba-sandbox-exercise@1'; suite = 'd-check'; vsixSha256 = $vsixSha; networking = 'Disable'; dMapping = "$DRoot -> C:\lba-sandbox (rw), subst D:"
      operatorDone = (Test-Path -LiteralPath $done); kitUnchanged = ($changed.Count -eq 0); kitChanged = $changed; captures = @($caps); files = @() }
    Write-Index -Dir $dir -Doc $doc
    if ($changed.Count -gt 0) { throw "LBA_GATE: the D: check changed kit files: $($changed -join ', ')" }
    Write-Output "exercise d-check: kit unchanged; $(@($caps).Count) capture(s); the operator judges PASS/FAIL for #149 from $dir"
  }
  Write-LbaPlan -Title 'exercise d-check'
}
