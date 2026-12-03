<#
.SYNOPSIS
  WIN-plane validation of a release branch in an offline Windows Sandbox (the Sandbox counterpart of hyperv\win-plane-validate.ps1).
.DESCRIPTION
  The candidate checkout is mapped read-only at C:\src. Inside one Sandbox with networking disabled:
    bundle     -Bundle (a git bundle of <Branch>, copied in) to C:\lba-validate\rel.bundle; without -Bundle the
               checkout's own .git is bundled inside the Sandbox. It is verified in an empty bare repository. The
               candidate's own guest validator (reviewer-workstation\win-plane-validate.ps1) and mask are copied next
               to it
    lbabus     the kit's lbabus source bundle is cloned at the pinned tag into the offline lbabus cache
               (C:\lbabus-cache\src-<commit>); its HEAD must be the pinned commit, the tag the pinned tag object (the
               candidate's release-components.json lbabusRelease) and the checkout clean
    npm cache  -NpmCache, either a folder holding _cacache (mapped read-only at C:\lba-npm-cache, then copied) or a
               .tgz of one (copied in, unpacked with tar), becomes C:\npm-cache (npm writes to its cache)
    validate   the validator with npm_config_offline=true, LBABUS_CACHE=C:\lbabus-cache and the kit's Git (with its
               bash), PowerShell 7 and Python on PATH: clone, npm ci, compile, the suite matrix, the masked activation
               and the packaging gate, which runs every local gate; it prints one WINPLANE_JSON line
  Exit 0 only when the receipt says winPlaneReady:true and its head is -ExpectCommit. The receipt is written to
  winplane-receipt.json and the validator logs to logs\ in -Out. The host runs no git or Node: it reads the receipt.
  The npm cache must hold every package of the candidate's package-lock.json; fill it on a networked machine with
  'npm ci --cache <kit>\npm-cache' in a checkout of the candidate (README, "The kit").
.EXAMPLE
  .\win-plane-validate.ps1 -CandidateRepo D:\lba-release\2.0.0\repo -Branch release/2.0.0 -ExpectCommit <40-hex> `
    -Kit D:\lba-sandbox\kit -Out D:\lba-release\2.0.0\results\winplane
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$Branch,
  [Parameter(Mandatory)][string]$ExpectCommit,
  [Parameter(Mandatory)][string]$Out,
  [string]$Bundle, [string]$NpmCache,
  [string]$Kit, [string]$NodeDir, [string]$GitDir, [string]$PwshDir, [string]$PythonDir, [string]$LbabusSource,
  [int]$TimeoutSec = 3600,
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument ($Branch -match '^[A-Za-z0-9._/-]+$' -and $Branch -notmatch '^-|\.\.|/$') "-Branch is not a plain branch name: $Branch"
  Assert-LbaArgument ($ExpectCommit -match '^[0-9a-f]{40}$') '-ExpectCommit must be a full 40-character sha'
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'reviewer-workstation\win-plane-validate.ps1')) "-CandidateRepo $CandidateRepo is not a checkout of the candidate"
  if ($Bundle) { Assert-LbaArgument (Test-Path -LiteralPath $Bundle -PathType Leaf) "-Bundle $Bundle does not exist" }
  else { Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo '.git') -PathType Container) "-CandidateRepo $CandidateRepo has no .git directory; give -Bundle (a worktree or an archive cannot be bundled inside the Sandbox)" }
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir -GitDir $GitDir -PwshDir $PwshDir -PythonDir $PythonDir -LbabusSource $LbabusSource -NeedsGit -NeedsToolchain
  $pin = Get-LbaLbabusSourcePin -CandidateRepo $CandidateRepo
  if (-not $NpmCache) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -NpmCache'; $NpmCache = Join-Path $Kit 'npm-cache' }
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  $maps = @($station.Maps)
  $inputs = @($station.Inputs)
  $vars = @{ branch = $Branch; timeout = $TimeoutSec; bundle = $null; cacheTgz = $null
    lbabusSource = $station.Paths['LbabusSource']; lbabusTag = $pin.Tag; lbabusCommit = $pin.Commit; lbabusTagObject = $pin.TagObject }
  if ($NpmCache -match '\.(tgz|tar\.gz)$') {
    Assert-LbaArgument (Test-Path -LiteralPath $NpmCache -PathType Leaf) "-NpmCache $NpmCache does not exist"
    $inputs += $NpmCache
    $vars.cacheTgz = 'C:\in\' + (Split-Path -Leaf $NpmCache)
  } else {
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $NpmCache '_cacache') -PathType Container) "$NpmCache is not an npm cache (no _cacache); the Sandbox has no network to fill it"
    $maps += [pscustomobject]@{ Host = $NpmCache; Sandbox = 'C:\lba-npm-cache' }
  }
  $bundleFrom = 'git bundle create from C:\src'
  if ($Bundle) { $inputs += $Bundle; $vars.bundle = 'C:\in\' + (Split-Path -Leaf $Bundle); $bundleFrom = "copy $($vars.bundle)" }

  Invoke-LbaStation -Title "win-plane-validate $Branch" -Out $Out -Maps $maps -Inputs $inputs -Body {
    [void](Invoke-LbaSandbox -Name 'bundle' -Describe "$bundleFrom to C:\lba-validate\rel.bundle ($Branch); git bundle verify in an empty bare repository; copy the candidate's win-plane-validate.ps1 and labview-mask.cjs" -Vars $vars -Script @'
New-Item -ItemType Directory -Force -Path C:\lba-validate | Out-Null
if ($V.bundle) { Copy-Item -LiteralPath $V.bundle -Destination C:\lba-validate\rel.bundle }
else { Invoke-LbaNative git @('-c', 'safe.directory=*', '-C', 'C:\src', 'bundle', 'create', 'C:\lba-validate\rel.bundle', $V.branch) }
# git bundle verify needs a repository; an empty one also proves that the bundle needs no prerequisite commits.
Invoke-LbaNative git @('init', '--quiet', '--bare', 'C:\lba-validate\verify.git')
Invoke-LbaNative git @('-c', 'safe.directory=*', '-C', 'C:\lba-validate\verify.git', 'bundle', 'verify', 'C:\lba-validate\rel.bundle')
Copy-Item -LiteralPath C:\src\reviewer-workstation\win-plane-validate.ps1, C:\src\reviewer-workstation\labview-mask.cjs -Destination C:\lba-validate
'@)
    [void](Invoke-LbaSandbox -Name 'lbabus source' -Describe "clone $($vars.lbabusSource) at $($pin.Tag) to C:\lbabus-cache\src-$($pin.Commit); HEAD must be $($pin.Commit), refs/tags/$($pin.Tag) $($pin.TagObject), and the checkout clean" -Vars $vars -Script @'
$dir = 'C:\lbabus-cache\src-' + $V.lbabusCommit
New-Item -ItemType Directory -Force -Path C:\lbabus-cache | Out-Null
Invoke-LbaNative git @('-c', 'advice.detachedHead=false', 'clone', '--quiet', '--branch', $V.lbabusTag, $V.lbabusSource, $dir)
$head = @(Invoke-LbaNative git @('-c', 'safe.directory=*', '-C', $dir, 'rev-parse', '--verify', 'HEAD') | Where-Object { $_ -match '^[0-9a-f]{40}$' })
$tag = @(Invoke-LbaNative git @('-c', 'safe.directory=*', '-C', $dir, 'rev-parse', '--verify', ('refs/tags/' + $V.lbabusTag)) | Where-Object { $_ -match '^[0-9a-f]{40}$' })
if ($head.Count -ne 1 -or $head[0] -ne $V.lbabusCommit) { throw "the lbabus source bundle checks out '$($head -join ' ')' at $($V.lbabusTag), not the pinned commit $($V.lbabusCommit)" }
if ($tag.Count -ne 1 -or $tag[0] -ne $V.lbabusTagObject) { throw "refs/tags/$($V.lbabusTag) in the lbabus source bundle is '$($tag -join ' ')', not the pinned tag object $($V.lbabusTagObject)" }
$dirty = @(Invoke-LbaNative git @('-c', 'safe.directory=*', '-C', $dir, 'status', '--porcelain'))
if ($dirty.Count -gt 0) { throw "the lbabus source checkout is not clean: $($dirty -join '; ')" }
Write-Output "lbabus source: $dir at $($head[0]), refs/tags/$($V.lbabusTag) $($tag[0])"
'@)
    [void](Invoke-LbaSandbox -Name 'npm cache' -Describe 'the offline npm cache to C:\npm-cache (robocopy from C:\lba-npm-cache, or tar -xzf of the copied .tgz)' -Vars $vars -TimeoutSec 1200 -Script @'
if ($V.cacheTgz) {
  New-Item -ItemType Directory -Force -Path C:\npm-unpack | Out-Null
  Invoke-LbaNative tar.exe @('-xzf', $V.cacheTgz, '-C', 'C:\npm-unpack')
  $root = @(Get-ChildItem -LiteralPath C:\npm-unpack -Recurse -Directory -Filter _cacache | Select-Object -First 1)
  if ($root.Count -ne 1) { throw 'the npm cache archive holds no _cacache folder' }
  Move-Item -LiteralPath $root[0].Parent.FullName -Destination C:\npm-cache
} else {
  & robocopy.exe C:\lba-npm-cache C:\npm-cache /E /NFL /NDL /NJH /NP | Select-Object -Last 4
  if ($LASTEXITCODE -ge 8) { throw "robocopy exited $LASTEXITCODE" }
  $global:LASTEXITCODE = 0
}
'@)
    [void](Invoke-LbaSandbox -Name 'validate' -TimeoutSec ($TimeoutSec + 120) -Describe "candidate win-plane-validate.ps1 -Bundle C:\lba-validate\rel.bundle -Branch $Branch with npm_config_offline=true, LBABUS_CACHE=C:\lbabus-cache and Git's bash, PowerShell 7 and Python on PATH; one WINPLANE_JSON line" -Vars $vars -Script @'
# Git's bash, PowerShell 7 and Python for the local gates; Git's usr\bin comes last so its find and sort do not shadow Windows'.
$env:Path = 'C:\Program Files\nodejs;C:\git\cmd;C:\git\bin;C:\Program Files\PowerShell\7;C:\python;' + $env:Path + ';C:\git\usr\bin'
$env:LBABUS_CACHE = 'C:\lbabus-cache'
$env:npm_config_cache = 'C:\npm-cache'
$env:npm_config_offline = 'true'
$env:npm_config_audit = 'false'
$env:npm_config_fund = 'false'
$env:npm_config_update_notifier = 'false'
$env:GIT_CONFIG_COUNT = '1'; $env:GIT_CONFIG_KEY_0 = 'safe.directory'; $env:GIT_CONFIG_VALUE_0 = '*'
try {
  Invoke-LbaNative powershell.exe @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\lba-validate\win-plane-validate.ps1', '-Bundle', 'C:\lba-validate\rel.bundle', '-Branch', $V.branch)
} finally {
  New-Item -ItemType Directory -Force -Path C:\results\logs | Out-Null
  Get-ChildItem -LiteralPath C:\lba-validate -Filter *.log -File -ErrorAction SilentlyContinue | Copy-Item -Destination C:\results\logs
}
'@)
    Add-LbaStep 'host-write' "$Out\winplane-receipt.json" "the WINPLANE_JSON receipt; exit 0 only if winPlaneReady is true and head is $ExpectCommit"
    if (-not (Test-LbaDryRun)) {
      $log = Join-Path $Out 'steps'
      $line = @(Get-ChildItem -LiteralPath $log -Filter '*-validate.log' | Get-Content | Where-Object { $_ -like 'WINPLANE_JSON=*' } | Select-Object -Last 1)
      if ($line.Count -ne 1) { throw 'LBA_GUEST: the validator printed no WINPLANE_JSON line' }
      $json = $line[0].Substring('WINPLANE_JSON='.Length)
      [IO.File]::WriteAllText((Join-Path $Out 'winplane-receipt.json'), $json + "`n", (New-Object Text.UTF8Encoding($false)))
      $receipt = $json | ConvertFrom-Json
      if ($receipt.head -ne $ExpectCommit) { throw "LBA_GATE: the Sandbox validated $($receipt.head), not $ExpectCommit" }
      if ($receipt.winPlaneReady -ne $true) { throw "LBA_GATE: winPlaneReady is not true (receipt in $Out\winplane-receipt.json)" }
      Write-Output "win-plane-validate: winPlaneReady=true head=$ExpectCommit receipt=$Out\winplane-receipt.json"
    }
  }
  Write-LbaPlan -Title "win-plane-validate $Branch"
}
