<#
.SYNOPSIS
  Acts on the visual verdict in a running signing station (the Sandbox counterpart of hyperv\render-verdict.ps1).
.DESCRIPTION
  Attaches to the Sandbox a running 'sign-release.ps1 -Route Manual' holds (-SandboxId and that run's -Out folder,
  whose station.json names the Sandbox, its control folder and its owner process). It never starts a Sandbox and
  never takes the mutex: the owning run holds both and stops the Sandbox at its end.
    guard       the staged VSIX must hash to the candidate's sha256 (candidate verify-staged-vsix.mjs)
    set-target  guard, then bind handoff\review-target.json again (build-review-target.mjs)
    render      drive "Render Reviewer Verdict" with in-sandbox\ui-verdict.ps1 (-Verdict, -Notes); the host checks the
                signed decision equals -Verdict and the target is the candidate (else exit 5); a signed 'changes' or
                'fail' verdict then exits 5, as sign-release.ps1 does
    collect     copy handoff\verdicts\<component>-<version>.json to visual-verdict-<version>.json in -Out
  The candidate values (commit, VSIX sha256, extension id, evidence) come from the station's stage-plan.json.
.EXAMPLE
  .\render-verdict.ps1 render -SandboxId <id> -Out D:\lba-release\2.0.0\results\sign -Version 2.0.0 -Notes 'all panels render'
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('guard', 'set-target', 'render', 'collect')][string]$Action,
  [Parameter(Mandatory)][string]$SandboxId,
  [Parameter(Mandatory)][string]$Out,
  [Parameter(Mandatory)][string]$Version,
  [string]$Component = 'extension',
  [ValidateSet('pass', 'changes', 'fail')][string]$Verdict = 'pass',
  [string]$Notes = '',
  [int]$TimeoutSec = 120,
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument ($Version -match '^\d+\.\d+\.\d+$') "-Version must be X.Y.Z, got $Version"
  Assert-LbaArgument ($Component -match '^[a-z][a-z0-9-]*$') "-Component is not a component name: $Component"
  Assert-LbaArgument ($SandboxId -match '^[A-Za-z0-9-]+$') "-SandboxId is not a Sandbox id: $SandboxId"
  Use-LbaStation -SandboxId $SandboxId -Out $Out
  $plan = [pscustomobject]@{ commit = '<commit>'; vsixSha256 = '<sha256>'; extensionId = '<publisher.name>'; evidence = @() }
  if (-not (Test-LbaDryRun)) {
    $plan = Read-LbaResultJson -Name 'stage-plan.json'
    Assert-LbaArgument ($plan.version -eq $Version) "the station staged $($plan.version), not $Version"
  }
  $labels = @{ pass = 'Pass'; changes = 'Request changes'; fail = 'Fail' }
  $vars = @{ version = $Version; component = $Component; commit = [string]$plan.commit; vsixSha = [string]$plan.vsixSha256
    extensionId = [string]$plan.extensionId; evidence = @($plan.evidence); verdict = $Verdict; verdictLabel = $labels[$Verdict] }
  switch ($Action) {
    'guard' { Invoke-LbaGuard -Vars $vars }
    'set-target' { Set-LbaSandboxTarget -Vars $vars }
    'render' {
      $vars.notesFile = 'verdict-notes-render-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt'
      $text = $Notes
      if ($text) { $text += "`n" }
      Write-LbaControlFile -Name $vars.notesFile -Text ($text + 'route: ui (windows-sandbox render-verdict.ps1)')
      $h = Invoke-LbaUiVerdict -Vars $vars -Attempt 1 -TimeoutSec $TimeoutSec
      if (-not (Test-LbaDryRun) -and $h.Exit -ne 0) { throw "LBA_GUEST: the UI did not write the '$Verdict' verdict within $TimeoutSec s (log: $($h.LogFile)); render it by hand in the Sandbox window" }
      Assert-LbaVerdictDecision -Vars $vars
      [void](Stop-LbaUnlessPass -Vars $vars)
    }
    'collect' { Save-LbaSandboxVerdict -Vars $vars }
  }
  if (-not (Test-LbaDryRun)) { Write-Output "render-verdict: $Action done on Sandbox $SandboxId ($Component $Version)" }
  Write-LbaPlan -Title "render-verdict $Action"
}
