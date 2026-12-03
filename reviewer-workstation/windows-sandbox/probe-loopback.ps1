<#
.SYNOPSIS
  AT1 of ADR-0096: the WIN closed loop over 127.0.0.1 inside one offline Windows Sandbox.
.DESCRIPTION
  In one Sandbox (networking disabled): copies the pinned lbabus from the kit and checks its SHA-256 against the
  candidate's release-components.json pin; writes a stand-in candidate file and builds the stage sender with the
  candidate's own buildStageSender (host 127.0.0.1); starts await-agent-reply.mjs (lbabus net listen --tcp <port>) in
  the background; runs the sender (lbabus net send --hosts 127.0.0.1, sender WIN); waits for the correlated DONE; and
  runs record-release-stage.mjs on the readback. Exit 0 only if the readback is matched, from sender WIN, of type DONE
  for the stage task, and the recorder exits 0. Nothing here needs a VSIX, a key or VS Code.
  Results (in -Out): probe-readback.json, staged-frame-WIN-probe.json, steps\*.log, sandbox.wsb.
.EXAMPLE
  .\probe-loopback.ps1 -Kit D:\lba-sandbox\kit -CandidateRepo D:\lba-release\2.0.0\cand -Out D:\lba-release\2.0.0\results\probe
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$Out,
  [string]$Kit, [string]$NodeDir, [string]$LbabusExe,
  [string]$Version,
  [string]$Commit = ('0' * 40),
  [int]$TcpPort = 7420,
  [int]$TimeoutSec = 120,
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'reviewer-workstation\await-agent-reply.mjs')) "-CandidateRepo $CandidateRepo is not a candidate checkout"
  if (-not $Version) { $Version = (Get-Content -Raw -LiteralPath (Join-Path $CandidateRepo 'package.json') | ConvertFrom-Json).version }
  Assert-LbaArgument ($Version -match '^\d+\.\d+\.\d+$') "-Version must be X.Y.Z, got $Version"
  Assert-LbaArgument ($Commit -match '^[0-9a-f]{40}$') '-Commit must be a full 40-character sha'
  Assert-LbaArgument ($TcpPort -gt 0 -and $TcpPort -lt 65536) "-TcpPort is not a port: $TcpPort"
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir -LbabusExe $LbabusExe -NeedsLbabus
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  $pin = (Assert-LbaLbabusPin -CandidateRepo $CandidateRepo -LbabusExe $kitInfo.LbabusExe).Sha256
  $vars = @{ version = $Version; commit = $Commit; tcp = $TcpPort; timeout = $TimeoutSec; lbabus = $station.Paths['LbabusExe']; pin = $pin }

  Invoke-LbaStation -Title 'probe-loopback' -Out $Out -Maps $station.Maps -Inputs $station.Inputs -Body {
    Invoke-LbaBootstrap -Vars $vars
    [void](Invoke-LbaSandbox -Name 'sender' -Describe 'stand-in candidate file; buildStageSender (host 127.0.0.1) and stageTaskId from C:\src' -Vars $vars -Script @'
New-Item -ItemType Directory -Force -Path C:\lba-review | Out-Null
[IO.File]::WriteAllBytes('C:\lba-review\candidate.vsix', [Text.Encoding]::UTF8.GetBytes('ADR-0096 loopback probe stand-in, not a VSIX'))
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath C:\lba-review\candidate.vsix).Hash.ToLowerInvariant()
$gen = @"
import { writeFileSync } from 'node:fs';
import { buildStageSender, stageTaskId } from 'file:///C:/src/reviewer-workstation/release-stage-win.mjs';
const [version, commit, vsixSha256, tcp] = process.argv.slice(2);
writeFileSync('C:/lba-review/probe-sender.mjs', buildStageSender({ version, commit, vsixSha256, host: '127.0.0.1', tcp: Number(tcp) }));
writeFileSync('C:/results/probe-task.json', JSON.stringify({ taskId: stageTaskId({ version, commit }), vsixSha256 }) + '\n');
"@
[IO.File]::WriteAllText('C:\lba-review\probe-gen.mjs', $gen, (New-Object Text.UTF8Encoding($false)))
Invoke-LbaNative node @('C:\lba-review\probe-gen.mjs', $V.version, $V.commit, $sha, [string]$V.tcp)
Copy-Item C:\lba-review\probe-sender.mjs C:\results\probe-sender.mjs
'@)
    $task = Read-LbaResultJson -Name 'probe-task.json'
    $vars.taskId = $task.taskId
    $vars.vsix = $task.vsixSha256
    $awaiter = Invoke-LbaSandbox -Name 'awaiter' -Background -Describe "await-agent-reply.mjs --task <stage task> --tcp $TcpPort --type DONE (LBABUS=C:\lba-tools\lbabus\lbabus.exe)" -Vars $vars -Script @'
$env:LBABUS = 'C:\lba-tools\lbabus\lbabus.exe'
Invoke-LbaNative node @('C:\src\reviewer-workstation\await-agent-reply.mjs', '--task', $V.taskId, '--tcp', [string]$V.tcp, '--timeout', [string]$V.timeout, '--type', 'DONE', '--out', 'C:\results\probe-readback.json')
'@
    Wait-LbaSandboxLog -Handle $awaiter -Pattern 'listening tcp=' -TimeoutSec 120
    [void](Invoke-LbaSandbox -Name 'wait-listening' -Describe "the awaiter's lbabus listens on tcp $TcpPort" -Vars $vars -TimeoutSec 120 -Script @'
for ($i = 0; $i -lt 100; $i++) {
  if (Get-NetTCPConnection -State Listen -LocalPort $V.tcp -ErrorAction SilentlyContinue) { Write-Output "LISTENING=$($V.tcp)"; exit 0 }
  Start-Sleep -Milliseconds 500
}
throw "nothing listens on tcp $($V.tcp)"
'@)
    [void](Invoke-LbaSandbox -Name 'send' -Describe 'node probe-sender.mjs: lbabus net send --hosts 127.0.0.1, sender WIN' -Vars $vars -Script @'
$env:LBABUS = 'C:\lba-tools\lbabus\lbabus.exe'
Invoke-LbaNative node @('C:\lba-review\probe-sender.mjs')
'@)
    [void](Wait-LbaSandboxStep -Handle $awaiter -TimeoutSec ($TimeoutSec + 30))
    [void](Invoke-LbaSandbox -Name 'record' -Describe 'record-release-stage.mjs over the readback' -Vars $vars -Script @'
Invoke-LbaNative node @('C:\src\reviewer-workstation\record-release-stage.mjs', '--component', 'extension', '--version', $V.version, '--commit', $V.commit, '--vsix256', $V.vsix, '--readback', 'C:\results\probe-readback.json', '--out', 'C:\results\staged-frame-WIN-probe.json')
'@)
    Add-LbaStep 'host-check' "$Out\probe-readback.json" 'matched, type DONE, the stage task, sender WIN'
    if (-not (Test-LbaDryRun)) {
      $rb = Read-LbaResultJson -Name 'probe-readback.json'
      if ($rb.matched -ne $true -or $rb.reply.type -ne 'DONE' -or $rb.reply.task -ne $task.taskId -or $rb.reply.senderId -ne 'WIN') {
        throw "LBA_GATE: the readback is not a matched DONE from WIN for $($task.taskId): $(ConvertTo-Json -InputObject $rb -Compress -Depth 6)"
      }
      Write-Output "probe-loopback: matched DONE from WIN for $($task.taskId); staged frame recorded in $Out"
    }
  }
  Write-LbaPlan -Title 'probe-loopback'
}
