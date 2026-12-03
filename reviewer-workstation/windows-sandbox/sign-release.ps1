<#
.SYNOPSIS
  Signs the release in one offline Windows Sandbox lifetime: the visual verdict and the machine quorum (release step 7.2).
.DESCRIPTION
  The reviewer keys from generate-keys.ps1 are mapped read-only at C:\keys for this run only. In one Sandbox with
  networking disabled, signed in (wsb connect opens the Sandbox window on the desktop):
    bootstrap      the pinned lbabus and VS Code from the kit
    plan           this tooling tree's stage-guest-scripts.mjs against the candidate (the install and configure scripts
                   and the review-target evidence from the attestation)
    stage, guard   the VSIX copy must hash to the host's sha256 (verify-staged-vsix.mjs: reviewed == shipped)
    install        the candidate VSIX for the signed-in user; INSTALLED=<id>@<version>
    configure      C:\keys\reviewer-visual.pem into the user's per-version key folder; the extension settings
    set-target     build-review-target.mjs -> handoff\review-target.json (guarded again)
    render         -Route UI: in-sandbox\ui-verdict.ps1 drives "Render Reviewer Verdict" (two attempts, then the CLI)
                   -Route Cli: sign-visual-verdict.mjs signs the same request with the same key
                   -Route Manual: the reviewer renders the verdict on the Sandbox desktop; the driver waits
    verify         the host checks the signed decision equals -Verdict and the target is this candidate on WINDOWS_VM
                   (else exit 5); a signed 'changes' or 'fail' verdict ends the run here with exit 5 and no quorum;
                   a pass is verified with verify-visual-review.mjs against -Allowlist
    quorum         sign-release-quorum.mjs with C:\keys\reviewer-quorum.pem over -Attestation, then verify-quorum-signoff.mjs
  The route actually used is written to sign-route.json and appended to the verdict notes (ADR-0096 decision 6).
  Results (in -Out): visual-verdict-<v>.json, quorum-signoff-<v>.json, review-target.json, sign-route.json, ui\*.png,
  steps\*.log. The results are scanned for private-key material before the driver returns.
  -Allowlist defaults to the candidate's tools\release-governance\reviewer-allowlist.json; a rehearsal passes a scratch
  allowlist (it is copied in, never mapped).
.EXAMPLE
  .\sign-release.ps1 -Version 2.0.0 -Commit <40-hex> -Vsix D:\lba-release\2.0.0\labview-benchmark-actor-2.0.0.vsix `
    -Attestation D:\lba-release\2.0.0\attestation-2.0.0.json -CandidateRepo D:\lba-release\2.0.0\cand -Kit D:\lba-sandbox\kit `
    -KeyDir $HOME\lba-reviewer\secret\2.0.0 -Notes 'Tree view, panel and status bar render; no errors' -Out D:\lba-release\2.0.0\results\sign
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Commit,
  [Parameter(Mandatory)][string]$Vsix,
  [Parameter(Mandatory)][string]$Attestation,
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$KeyDir,
  [Parameter(Mandatory)][string]$Out,
  [string]$Kit, [string]$NodeDir, [string]$LbabusExe, [string]$VsCodeZip,
  [string]$Allowlist,
  [ValidateSet('UI', 'Cli', 'Manual')][string]$Route = 'UI',
  [ValidateSet('pass', 'changes', 'fail')][string]$Verdict = 'pass',
  [string]$Notes = '',
  [string]$Component = 'extension',
  [string]$Reviewer = 'reviewer@vi-tech.nl',
  [ValidateRange(1, 5)][int]$UiAttempts = 2,
  [int]$UiTimeoutSec = 120,
  [int]$ManualTimeoutSec = 1800,
  [switch]$NoFallback,
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  $toolingRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
  Assert-LbaArgument ($Version -match '^\d+\.\d+\.\d+$') "-Version must be X.Y.Z, got $Version"
  Assert-LbaArgument ($Commit -match '^[0-9a-f]{40}$') '-Commit must be a full 40-character sha'
  Assert-LbaArgument ($Component -match '^[a-z][a-z0-9-]*$') "-Component is not a component name: $Component"
  Assert-LbaArgument ($Reviewer -match '^[^\s''"]+@[^\s''"]+$') "-Reviewer is not a reviewer id: $Reviewer"
  foreach ($f in @($Vsix, $Attestation)) { Assert-LbaArgument (Test-Path -LiteralPath $f -PathType Leaf) "$f does not exist" }
  if ($Allowlist) { Assert-LbaArgument (Test-Path -LiteralPath $Allowlist -PathType Leaf) "-Allowlist $Allowlist does not exist" }
  Assert-LbaKeyDirOutsideRepos -KeyDir $KeyDir -Others @($CandidateRepo, $toolingRoot, $Out)
  Add-LbaStep 'host-check' $KeyDir 'holds reviewer-visual.pem and reviewer-quorum.pem; mapped read-only at C:\keys'
  if (-not (Test-LbaDryRun)) {
    foreach ($k in @('reviewer-visual.pem', 'reviewer-quorum.pem')) { Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $KeyDir $k) -PathType Leaf) "$KeyDir has no $k; run generate-keys.ps1 first" }
  }
  Assert-LbaToolingMatchesCandidate -ToolingRoot $toolingRoot -CandidateRoot $CandidateRepo -Files @((Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'tooling-compare.json') | ConvertFrom-Json).compared)
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir -LbabusExe $LbabusExe -VsCodeZip $VsCodeZip -NeedsLbabus -NeedsVsCode
  $pin = Assert-LbaLbabusPin -CandidateRepo $CandidateRepo -LbabusExe $kitInfo.LbabusExe
  $vsixSha = '<sha256 of -Vsix>'
  if (-not (Test-LbaDryRun)) { $vsixSha = Get-LbaHostSha256 -Path $Vsix }
  Add-LbaStep 'host-hash' $Vsix 'the candidate VSIX sha256 the staged copy, the review target and the verdict must equal'
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo -ToolingRoot $toolingRoot
  $inputs = @($Vsix, $Attestation) + $station.Inputs
  $allowIn = 'C:\src\tools\release-governance\reviewer-allowlist.json'
  if ($Allowlist) { $inputs += $Allowlist; $allowIn = 'C:\in\' + (Split-Path -Leaf $Allowlist) }
  $labels = @{ pass = 'Pass'; changes = 'Request changes'; fail = 'Fail' }
  $vars = @{
    version = $Version; commit = $Commit; component = $Component; reviewer = $Reviewer; vsixSha = $vsixSha; tcp = 7420
    vsix = 'C:\in\' + (Split-Path -Leaf $Vsix); attestation = 'C:\in\' + (Split-Path -Leaf $Attestation); allowlist = $allowIn
    lbabus = $station.Paths['LbabusExe']; pin = $pin.Sha256; vscode = $station.Paths['VsCodeZip']
    verdict = $Verdict; verdictLabel = $labels[$Verdict]; manualTimeout = $ManualTimeoutSec
  }
  $routeLog = [ordered]@{ requested = $Route; used = $null; uiAttempts = @() }
  $notesFor = { param($used) $n = $Notes; if ($n) { $n += "`n" }; return $n + "route: $used (windows-sandbox sign-release.ps1)" }

  Invoke-LbaStation -Title "sign-release $Version" -Out $Out -Maps $station.Maps -KeyDir $KeyDir -KeyMode Read -Inputs $inputs -Interactive -Body {
    Invoke-LbaBootstrap -Vars $vars -VsCode
    $plan = Invoke-LbaStagePlan -Vars $vars
    $vars.evidence = @($plan.evidence)
    Invoke-LbaStageVsix -Vars $vars
    Invoke-LbaGuard -Vars $vars
    Invoke-LbaInstall -Vars $vars -Plan $plan -As User
    Invoke-LbaConfigureVisual -Vars $vars
    Set-LbaSandboxTarget -Vars $vars

    $used = $Route
    if ($Route -eq 'UI') {
      $vars.notesFile = 'verdict-notes-ui.txt'
      Write-LbaControlFile -Name $vars.notesFile -Text (& $notesFor 'ui')
      $ok = $false
      for ($a = 1; $a -le $UiAttempts -and -not $ok; $a++) {
        $h = Invoke-LbaUiVerdict -Vars $vars -Attempt $a -TimeoutSec $UiTimeoutSec
        $ms = $null
        foreach ($line in @($h.Log)) { if ($line -match '^UI_VERDICT_MS=(\d+)$') { $ms = [int]$Matches[1] } }
        $routeLog.uiAttempts += [ordered]@{ attempt = $a; exit = $h.Exit; ms = $ms }
        $ok = (Test-LbaDryRun) -or ($h.Exit -eq 0)
      }
      if (-not $ok) {
        if ($NoFallback) { throw "LBA_GUEST: the UI route failed $UiAttempts times and -NoFallback is set" }
        Write-Warning "the UI route failed $UiAttempts times; signing the same request with the CLI"
        $used = 'Cli'
      }
    }
    if ($used -eq 'Cli') {
      $vars.notesFile = 'verdict-notes-cli.txt'
      Write-LbaControlFile -Name $vars.notesFile -Text (& $notesFor 'cli')
      Invoke-LbaCliVerdict -Vars $vars
    }
    if ($used -eq 'Manual') { Wait-LbaManualVerdict -Vars $vars -TimeoutSec $ManualTimeoutSec }
    $routeLog.used = $used
    Add-LbaStep 'host-write' 'sign-route.json' 'the requested and used route and each UI attempt'
    if (-not (Test-LbaDryRun)) {
      [IO.File]::WriteAllText((Join-Path $Out 'sign-route.json'), (ConvertTo-Json -InputObject $routeLog -Depth 5) + "`n", (New-Object Text.UTF8Encoding($false)))
    }
    # A signed 'changes' or 'fail' verdict ends the run here with exit 5; only a pass goes on to the quorum.
    if (-not (Test-LbaSandboxVerdict -Vars $vars)) { return }
    Invoke-LbaQuorumSign -Vars $vars
    Test-LbaSandboxQuorum -Vars $vars
    if (-not (Test-LbaDryRun)) {
      Write-Output "sign-release: $Verdict verdict ($used route) and quorum sign-off for $Component $Version in $Out"
    }
  }
  Write-LbaPlan -Title "sign-release $Version"
}
