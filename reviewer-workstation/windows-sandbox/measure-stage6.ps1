<#
.SYNOPSIS
  Stage 6.3 of the 2.0.0 release (ADR-0096): measures the operator's canonical capture with #20's
  experiments\dett-timing tools inside one offline Windows Sandbox; only the JSON verdict leaves it.
.DESCRIPTION
  The operator's run folder (capture.json, the frame PNGs and the DETT trace .det) is mapped read-only at C:\capture.
  Inside one Sandbox with networking disabled, from the candidate checkout at C:\src:
    1  node experiments\dett-timing\frame-tiles.mjs C:\capture --out C:\work\tiles.json   (tiles stay in the Sandbox)
    2  node experiments\dett-timing\crosscheck.mjs --tiles C:\work\tiles.json --det "C:\capture\<trace>.det"
       [--clock-tile r,c]... [--indicator-tile r,c] [--fps n] [--window-ms from,to]  > C:\results\stage6-verdict.json
  -Fps takes a fractional rate (12.5 stays 12.5): any finite number above 0, the rule of crosscheck --fps, with a dot
  as the decimal separator (12,5 is refused). It is passed on culture-invariantly, so 12.5 reaches crosscheck as
  --fps 12.5 under any culture.
  The .det is read by a structural MS-NRBF reader and never deserialized. The verdict holds aggregates only (no frame
  list, path or name): post only it to Discussion #149. Step 1 prints a summary without per-frame data. Never capture
  this host's desktop.
  Exit codes: 0 PASS, 5 a measured FAIL (crosscheck exit 1), 4 refused or unmeasurable (crosscheck exit 2; the verdict
  file then holds { error }), 2 usage (also when the candidate predates #20), 3 timeout, 6 host error. -WhatIf prints
  the plan only.
  Without -Det the run folder must hold exactly one .det; -Det names one relative to the run folder, also in a
  subfolder (NITraces\Main Application Instance.det), never rooted or with empty, . or .. segments.
.EXAMPLE
  .\measure-stage6.ps1 -CandidateRepo D:\lba-release\2.0.0\cand -RunFolder D:\lba-release\2.0.0\stage6\run-20261204 -Kit D:\lba-sandbox\kit -Out D:\lba-release\2.0.0\results\stage6
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$RunFolder,
  [Parameter(Mandatory)][string]$Out,
  [string]$Det,
  [string[]]$ClockTile = @(),
  [string]$IndicatorTile,
  [string]$Fps,
  [string]$WindowMs,
  [string]$Kit, [string]$NodeDir,
  [int]$TimeoutSec = 1800,
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$fpsGiven = $PSBoundParameters.ContainsKey('Fps')
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'experiments\dett-timing\crosscheck.mjs')) "the candidate has no experiments\dett-timing\crosscheck.mjs (it predates #20)"
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $RunFolder 'capture.json')) "-RunFolder $RunFolder holds no capture.json"
  if (-not $Det) {
    $found = @(Get-ChildItem -LiteralPath $RunFolder -Filter '*.det' -File)
    Assert-LbaArgument ($found.Count -eq 1) "-RunFolder holds $($found.Count) .det traces; name the one DETT saved for this capture with -Det"
    $Det = $found[0].Name
  }
  $Det = $Det -replace '/', '\'
  $detParts = @($Det -split '\\')
  Assert-LbaArgument (-not [IO.Path]::IsPathRooted($Det) -and @($detParts | Where-Object { $_ -in @('', '.', '..') }).Count -eq 0 -and (Test-Path -LiteralPath (Join-Path $RunFolder $Det) -PathType Leaf)) "-Det must name a .det file in -RunFolder or one of its subfolders, relative to it: $Det"
  foreach ($t in @($ClockTile) + @($IndicatorTile | Where-Object { $_ })) { Assert-LbaArgument ($t -match '^\d+,\d+$') "a tile is r,c: $t" }
  if ($WindowMs) { Assert-LbaArgument ($WindowMs -match '^\d+,\d+$') "-WindowMs is from,to: $WindowMs" }
  $fpsValue = 0.0
  if ($fpsGiven) {
    $parsed = [double]::TryParse($Fps, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$fpsValue)
    Assert-LbaArgument ($parsed -and -not [double]::IsNaN($fpsValue) -and -not [double]::IsInfinity($fpsValue) -and $fpsValue -gt 0) "-Fps needs a positive number with a dot as the decimal separator, such as 12, 12.5 or 1.3; got $Fps"
  }
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  $maps = @($station.Maps) + @([pscustomobject]@{ Host = (Resolve-Path -LiteralPath $RunFolder).Path; Sandbox = 'C:\capture' })
  $cross = @('--tiles', 'C:\work\tiles.json', '--det', ('C:\capture\' + $Det))
  foreach ($t in $ClockTile) { $cross += @('--clock-tile', $t) }
  if ($IndicatorTile) { $cross += @('--indicator-tile', $IndicatorTile) }
  if ($fpsGiven) { $cross += @('--fps', $fpsValue.ToString('R', [Globalization.CultureInfo]::InvariantCulture)) }
  if ($WindowMs) { $cross += @('--window-ms', $WindowMs) }
  $vars = @{ cross = $cross }

  Invoke-LbaStation -Title 'measure-stage6' -Out $Out -Maps $maps -Body {
    [void](Invoke-LbaSandbox -Name 'frame tiles' -TimeoutSec $TimeoutSec -Describe 'frame-tiles.mjs C:\capture --out C:\work\tiles.json (a summary only reaches the log)' -Vars $vars -Script @'
New-Item -ItemType Directory -Force -Path C:\work | Out-Null
Invoke-LbaNative node @('C:\src\experiments\dett-timing\frame-tiles.mjs', 'C:\capture', '--out', 'C:\work\tiles.json')
'@)
    $h = Invoke-LbaSandbox -Name 'crosscheck' -AllowFail -TimeoutSec 600 -Describe "crosscheck.mjs $($cross -join ' ') > C:\results\stage6-verdict.json" -Vars $vars -Script @'
$p = Start-Process -FilePath node -ArgumentList (@('C:\src\experiments\dett-timing\crosscheck.mjs') + @($V.cross | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } })) -Wait -PassThru -NoNewWindow -RedirectStandardOutput C:\results\stage6-verdict.json -RedirectStandardError C:\work\crosscheck.err
Get-Content -LiteralPath C:\work\crosscheck.err -ErrorAction SilentlyContinue | Select-Object -Last 5
Write-Output "CROSSCHECK_EXIT=$($p.ExitCode)"
exit $p.ExitCode
'@
    Add-LbaStep 'host-check' "$Out\stage6-verdict.json" 'crosscheck exit 0 PASS, 1 measured FAIL (gate), 2 refused or unmeasurable'
    if (-not (Test-LbaDryRun)) {
      $verdict = Join-Path $Out 'stage6-verdict.json'
      Get-Content -Raw -LiteralPath $verdict -ErrorAction SilentlyContinue
      switch ($h.Exit) {
        0 { Write-Output "measure-stage6: PASS; post only $verdict to #149" }
        1 { throw "LBA_GATE: stage 6 measured FAIL; see $verdict" }
        default { throw "LBA_GUEST: crosscheck refused or could not measure the capture (exit $($h.Exit)); see $verdict and $Out\steps" }
      }
    }
  }
  Write-LbaPlan -Title 'measure-stage6'
}
