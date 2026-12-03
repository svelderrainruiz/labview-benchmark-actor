<#
.SYNOPSIS
  The machine quorum sign-off in an offline Windows Sandbox (the Sandbox counterpart of hyperv\render-quorum.ps1).
.DESCRIPTION
  sign    in a Sandbox with networking disabled and -KeyDir mapped read-only at C:\keys, the candidate's
          sign-release-quorum.mjs signs -Attestation with C:\keys\reviewer-quorum.pem (station WINDOWS_VM) and writes
          quorum-signoff-<version>.json to -Out; only the public sign-off leaves the Sandbox
  verify  in a Sandbox without keys, the candidate's verify-quorum-signoff.mjs checks the sign-off (-Signoff, or the
          one in -Out after sign) against the attestation and the allowlist (-Allowlist, else the candidate's)
  all     sign, then verify, in one Sandbox
  sign-release.ps1 already signs and verifies the quorum; this script re-signs or re-verifies on its own.
.EXAMPLE
  .\render-quorum.ps1 all -Version 2.0.0 -Attestation D:\lba-release\2.0.0\attestation-2.0.0.json -CandidateRepo D:\lba-release\2.0.0\cand `
    -Kit D:\lba-sandbox\kit -KeyDir $HOME\lba-reviewer\secret\2.0.0 -Out D:\lba-release\2.0.0\results\quorum
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('sign', 'verify', 'all')][string]$Action,
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Attestation,
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$Out,
  [string]$KeyDir, [string]$Signoff, [string]$Allowlist,
  [string]$Kit, [string]$NodeDir,
  [string]$Reviewer = 'reviewer@vi-tech.nl',
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument ($Version -match '^\d+\.\d+\.\d+$') "-Version must be X.Y.Z, got $Version"
  Assert-LbaArgument ($Reviewer -match '^[^\s''"]+@[^\s''"]+$') "-Reviewer is not a reviewer id: $Reviewer"
  Assert-LbaArgument (Test-Path -LiteralPath $Attestation -PathType Leaf) "-Attestation $Attestation does not exist"
  $signs = $Action -in 'sign', 'all'
  $keyMode = 'None'
  if ($signs) {
    Assert-LbaArgument ([bool]$KeyDir) "$Action needs -KeyDir (the folder generate-keys.ps1 wrote)"
    Assert-LbaArgument (-not $Signoff) '-Signoff is for verify; sign writes a new one'
    Assert-LbaKeyDirOutsideRepos -KeyDir $KeyDir -Others @($CandidateRepo, (Join-Path $PSScriptRoot '..\..'), $Out)
    if (-not (Test-LbaDryRun)) { Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $KeyDir 'reviewer-quorum.pem') -PathType Leaf) "$KeyDir has no reviewer-quorum.pem" }
    $keyMode = 'Read'
  } else {
    Assert-LbaArgument (-not $KeyDir) 'verify maps no key; drop -KeyDir'
    Assert-LbaArgument ([bool]$Signoff -and (Test-Path -LiteralPath $Signoff -PathType Leaf)) 'verify needs -Signoff <existing quorum-signoff.json>'
  }
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  $inputs = @($Attestation) + $station.Inputs
  $vars = @{ version = $Version; reviewer = $Reviewer; attestation = 'C:\in\' + (Split-Path -Leaf $Attestation); allowlist = 'C:\src\tools\release-governance\reviewer-allowlist.json'; signoff = $null }
  if ($Allowlist) { Assert-LbaArgument (Test-Path -LiteralPath $Allowlist -PathType Leaf) "-Allowlist $Allowlist does not exist"; $inputs += $Allowlist; $vars.allowlist = 'C:\in\' + (Split-Path -Leaf $Allowlist) }
  if ($Signoff) { $inputs += $Signoff; $vars.signoff = 'C:\in\' + (Split-Path -Leaf $Signoff) }

  Invoke-LbaStation -Title "render-quorum $Action $Version" -Out $Out -Maps $station.Maps -KeyDir $KeyDir -KeyMode $keyMode -Inputs $inputs -Body {
    if ($signs) { Invoke-LbaQuorumSign -Vars $vars }
    if ($Action -in 'verify', 'all') { Test-LbaSandboxQuorum -Vars $vars }
    if (-not (Test-LbaDryRun)) { Write-Output "render-quorum: $Action done for $Version in $Out" }
  }
  Write-LbaPlan -Title "render-quorum $Action $Version"
}
