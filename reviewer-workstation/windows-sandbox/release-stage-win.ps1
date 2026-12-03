<#
.SYNOPSIS
  Release phase 7 in an offline Windows Sandbox (the Windows Sandbox counterpart of hyperv\release-stage-win.ps1).
.DESCRIPTION
  In one Sandbox with networking disabled: plans the stage with this tooling tree's stage-guest-scripts.mjs against the
  candidate (the task id, the VSIX hash, the sender and install scripts and the lbabus pin); proves the pinned lbabus
  and the staged VSIX are the exact bytes; installs the candidate VSIX with the Sandbox's VS Code and confirms
  id@version; starts the candidate's await-agent-reply.mjs (lbabus net listen) on 127.0.0.1; runs the sender
  (lbabus net send, sender WIN); and records staged-frame-WIN-<version>.json with the candidate's
  record-release-stage.mjs. The order is the Hyper-V driver's (tooling, plan, lbabus pin, VSIX hash, install, awaiter,
  sender, record) without the firewall rule, the VM, the credential and the key: the review target is bound in the
  signing run (sign-release.ps1), which re-installs and re-proves the VSIX.
  Before the Sandbox starts the sha256 of every file in tooling-compare.json must be equal in this tooling tree and in
  -CandidateRepo, else exit 2. All repository Node code runs inside the Sandbox; the host only hashes, copies and reads.
  Results (in -Out): stage-plan.json, stage-readback-<v>.json, staged-frame-WIN-<v>.json, steps\*.log, sandbox.wsb.
.EXAMPLE
  .\release-stage-win.ps1 -Version 2.0.0 -Commit <40-hex> -Vsix D:\lba-release\2.0.0\labview-benchmark-actor-2.0.0.vsix `
    -Attestation D:\lba-release\2.0.0\attestation-2.0.0.json -CandidateRepo D:\lba-release\2.0.0\cand -Kit D:\lba-sandbox\kit `
    -Out D:\lba-release\2.0.0\results\stage
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Commit,
  [Parameter(Mandatory)][string]$Vsix,
  [Parameter(Mandatory)][string]$Attestation,
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$Out,
  [string]$Kit, [string]$NodeDir, [string]$LbabusExe, [string]$VsCodeZip,
  [int]$TcpPort = 7420,
  [string]$Reviewer = 'reviewer@vi-tech.nl',
  [int]$TimeoutSec = 300,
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
  Assert-LbaArgument ($TcpPort -gt 0 -and $TcpPort -lt 65536) "-TcpPort is not a port: $TcpPort"
  foreach ($f in @($Vsix, $Attestation)) { Assert-LbaArgument (Test-Path -LiteralPath $f -PathType Leaf) "$f does not exist" }
  Assert-LbaToolingMatchesCandidate -ToolingRoot $toolingRoot -CandidateRoot $CandidateRepo -Files @((Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'tooling-compare.json') | ConvertFrom-Json).compared)
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir -LbabusExe $LbabusExe -VsCodeZip $VsCodeZip -NeedsLbabus -NeedsVsCode
  $pin = Assert-LbaLbabusPin -CandidateRepo $CandidateRepo -LbabusExe $kitInfo.LbabusExe
  $vsixSha = '<sha256 of -Vsix>'
  if (-not (Test-LbaDryRun)) { $vsixSha = Get-LbaHostSha256 -Path $Vsix }
  Add-LbaStep 'host-hash' $Vsix 'the candidate VSIX sha256, which the plan, the staged copy and the frame must equal'
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo -ToolingRoot $toolingRoot
  $vars = @{
    version = $Version; commit = $Commit; tcp = $TcpPort; timeout = $TimeoutSec; reviewer = $Reviewer; vsixSha = $vsixSha
    vsix = 'C:\in\' + (Split-Path -Leaf $Vsix); attestation = 'C:\in\' + (Split-Path -Leaf $Attestation)
    lbabus = $station.Paths['LbabusExe']; pin = $pin.Sha256; vscode = $station.Paths['VsCodeZip']
  }

  Invoke-LbaStation -Title "release-stage-win $Version" -Out $Out -Maps $station.Maps -Inputs (@($Vsix, $Attestation) + $station.Inputs) -Body {
    Invoke-LbaBootstrap -Vars $vars -VsCode
    $plan = Invoke-LbaStagePlan -Vars $vars -NoSetTarget
    $vars.taskId = $plan.taskId
    Invoke-LbaStageVsix -Vars $vars
    Invoke-LbaInstall -Vars $vars -Plan $plan -As System
    $awaiter = Invoke-LbaSandbox -Name 'awaiter' -Background -Describe "candidate await-agent-reply.mjs --task <stage task> --tcp $TcpPort --type DONE on 127.0.0.1" -Vars $vars -Script @'
$env:LBABUS = 'C:\lba-tools\lbabus\lbabus.exe'
Invoke-LbaNative node @('C:\src\reviewer-workstation\await-agent-reply.mjs', '--task', $V.taskId, '--tcp', [string]$V.tcp, '--timeout', [string]$V.timeout, '--type', 'DONE', '--out', ('C:\results\stage-readback-' + $V.version + '.json'))
'@
    Wait-LbaSandboxLog -Handle $awaiter -Pattern 'listening tcp=' -TimeoutSec 120
    [void](Invoke-LbaSandbox -Name 'send the DONE frame' -Describe 'node lba-send-stage-<v>.mjs: lbabus net send --hosts 127.0.0.1, sender WIN' -Vars $vars -TimeoutSec ($TimeoutSec + 60) -Script @'
$port = [int]$V.tcp
for ($i = 0; $i -lt 120 -and -not (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 500 }
$env:LBABUS = 'C:\lba-tools\lbabus\lbabus.exe'
$out = @(Invoke-LbaNative node @(('C:\lba-review\scripts\lba-send-stage-' + $V.version + '.mjs')))
$out
if (-not (($out -join "`n") -match [regex]::Escape("STAGED_SHA256=$($V.vsixSha)"))) { throw 'the sender did not report the staged hash' }
'@)
    [void](Wait-LbaSandboxStep -Handle $awaiter -TimeoutSec ($TimeoutSec + 60))
    [void](Invoke-LbaSandbox -Name 'record-release-stage' -Describe "candidate record-release-stage.mjs -> staged-frame-WIN-$Version.json" -Vars $vars -Script @'
Invoke-LbaNative node @('C:\src\reviewer-workstation\record-release-stage.mjs', '--component', 'extension', '--version', $V.version, '--commit', $V.commit, '--vsix256', $V.vsixSha, '--readback', ('C:\results\stage-readback-' + $V.version + '.json'), '--out', ('C:\results\staged-frame-WIN-' + $V.version + '.json'))
'@)
    Assert-LbaStagedFrame -Version $Version -TaskId $plan.taskId
    if (-not (Test-LbaDryRun)) { Write-Output "release-stage-win: recorded $Out\staged-frame-WIN-$Version.json (task $($plan.taskId))" }
  }
  Write-LbaPlan -Title "release-stage-win $Version"
}
