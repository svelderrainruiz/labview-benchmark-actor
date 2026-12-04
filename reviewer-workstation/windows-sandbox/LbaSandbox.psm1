# LbaSandbox.psm1 -- the offline Windows Sandbox transport for the reviewer release steps (ADR-0096). Windows PowerShell
# 5.1 and PowerShell 7.
#
# The host side only hashes files, writes the .wsb configuration, calls wsb, copies the explicit input files into a
# read-only control folder and reads the results folder. Every repository Node program (planning, staging, recording,
# enrolling, signing, verifying, npm) runs inside the Sandbox, from the candidate checkout mapped read-only at C:\src.
#
# Every generated configuration has <Networking>Disable</Networking>; nothing here can enable it. Only one Sandbox runs
# per host, so every run holds the mutex Local\ecosystem-wsb-test that the offline Sandbox test runner also takes.
# Each step inside the Sandbox is bounded on the host: on expiry the step fails naming itself (LBA_TIMEOUT), and the
# Sandbox is stopped in a finally block, which ends every process in it. In dry-run mode (-DryRun, alias -WhatIf on the
# step scripts) nothing calls wsb, takes the mutex or writes a file: each primitive only records the step it would run.
Set-StrictMode -Version 2.0

Import-Module (Join-Path $PSScriptRoot '..\hyperv\LbaHyperV.psm1')

$script:MutexName = 'Local\ecosystem-wsb-test'
$script:Station = $null
$script:StepNo = 0
$script:RunTag = 'run'
$script:NodeVersion = $null
$script:Lock = $null

# The wsb client. LBA_WSB names another one (the selftest's recorder); the default is wsb on PATH.
function Get-LbaWsbCommand {
  if ($env:LBA_WSB) { return $env:LBA_WSB }
  return 'wsb'
}

function Invoke-LbaWsb {
  [CmdletBinding()] param([Parameter(Mandatory)][string[]]$Arguments, [switch]$AllowFail)
  $wsb = Get-LbaWsbCommand
  $previous = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $out = @(& $wsb @Arguments 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $previous }
  if ($code -ne 0 -and -not $AllowFail) { throw "LBA_HOST: wsb $($Arguments[0]) exited ${code}: $(($out | Select-Object -Last 3) -join ' | ')" }
  return $out
}

function Assert-LbaNoNetwork {
  [CmdletBinding()] param([bool]$Network)
  if ($Network) { throw 'LBA_USAGE: -Network is refused: a review station never has a network adapter (ADR-0096)' }
}

function ConvertTo-LbaXmlText { param([string]$Text) return [Security.SecurityElement]::Escape($Text) }

# The .wsb configuration. Networking is always disabled. Every map is read-only except the results folder, the folders
# in -WritableMaps (the D: check only) and C:\keys when -KeyMode Write (the keygen run only). A key folder may not sit
# inside, or contain, any other mapped folder, so no other map can expose it.
function New-LbaWsbConfig {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string]$Results, [object[]]$Maps = @(), [object[]]$WritableMaps = @(), [string]$KeyDir,
        [ValidateSet('None', 'Read', 'Write')][string]$KeyMode = 'None', [int]$MemoryMB = 8192, [switch]$Network)
  Assert-LbaNoNetwork ([bool]$Network)
  $all = New-Object System.Collections.ArrayList
  foreach ($m in $Maps) { [void]$all.Add([pscustomobject]@{ Host = [string]$m.Host; Sandbox = [string]$m.Sandbox; ReadOnly = $true }) }
  foreach ($m in $WritableMaps) { [void]$all.Add([pscustomobject]@{ Host = [string]$m.Host; Sandbox = [string]$m.Sandbox; ReadOnly = $false }) }
  [void]$all.Add([pscustomobject]@{ Host = $Results; Sandbox = 'C:\results'; ReadOnly = $false })
  if ($KeyMode -ne 'None') {
    Assert-LbaArgument ([bool]$KeyDir) "-KeyMode $KeyMode needs -KeyDir"
    $norm = { param($p) ([IO.Path]::GetFullPath($p)).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar }
    $k = & $norm $KeyDir
    foreach ($m in $all) {
      $h = & $norm $m.Host
      if ($k.StartsWith($h, [StringComparison]::OrdinalIgnoreCase) -or $h.StartsWith($k, [StringComparison]::OrdinalIgnoreCase)) {
        throw "LBA_USAGE: the key folder $KeyDir overlaps the mapped folder $($m.Host) ($($m.Sandbox)); keep the keys in their own folder"
      }
    }
    [void]$all.Add([pscustomobject]@{ Host = $KeyDir; Sandbox = 'C:\keys'; ReadOnly = ($KeyMode -ne 'Write') })
  }
  $seen = @{}
  foreach ($m in $all) {
    Assert-LbaArgument (-not $seen.ContainsKey($m.Sandbox.ToLowerInvariant())) "two folders are mapped at $($m.Sandbox)"
    $seen[$m.Sandbox.ToLowerInvariant()] = $true
  }
  $lines = @('<Configuration>', '  <Networking>Disable</Networking>', "  <MemoryInMB>$MemoryMB</MemoryInMB>",
    '  <ClipboardRedirection>Disable</ClipboardRedirection>', '  <PrinterRedirection>Disable</PrinterRedirection>',
    '  <AudioInput>Disable</AudioInput>', '  <VideoInput>Disable</VideoInput>', '  <MappedFolders>')
  foreach ($m in $all) {
    $ro = 'true'
    if (-not $m.ReadOnly) { $ro = 'false' }
    $lines += "    <MappedFolder><HostFolder>$(ConvertTo-LbaXmlText $m.Host)</HostFolder><SandboxFolder>$(ConvertTo-LbaXmlText $m.Sandbox)</SandboxFolder><ReadOnly>$ro</ReadOnly></MappedFolder>"
  }
  $lines += @('  </MappedFolders>', '</Configuration>')
  return [pscustomobject]@{ Xml = ($lines -join "`r`n"); Maps = @($all.ToArray()) }
}

function Get-LbaMapSummary {
  param([object[]]$Maps)
  return (@($Maps | ForEach-Object { $mode = 'ro'; if (-not $_.ReadOnly) { $mode = 'rw' }; "$($_.Sandbox)=$($_.Host) ($mode)" }) -join '; ')
}

# Refuses a file that is, or may hold, a private key, or that sits in the key folder: keys reach a Sandbox only through
# the C:\keys map, never through a copy.
function Assert-LbaNotKeyFile {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Path, [string]$KeyDir)
  Assert-LbaArgument ($Path -notmatch '\.(pem|key|p8|pfx|p12)$') "refusing to copy $Path into a Sandbox: key files reach it only through the C:\keys map"
  if ($KeyDir) {
    $k = ([IO.Path]::GetFullPath($KeyDir)).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $f = [IO.Path]::GetFullPath($Path)
    Assert-LbaArgument (-not $f.StartsWith($k, [StringComparison]::OrdinalIgnoreCase)) "refusing to copy $Path from the key folder into a Sandbox"
  }
}

# Scans the results for private-key material before they are used; a hit is a gate failure (exit 5) naming the file.
function Assert-LbaNoPrivateKey {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Path)
  Add-LbaStep 'key-scan' $Path "no file holds a '-----BEGIN ... PRIVATE KEY-----' block"
  if (Test-LbaDryRun) { return }
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $hits = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force | Where-Object { Select-String -LiteralPath $_.FullName -CaseSensitive -Pattern '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----' -List -Quiet })
  if ($hits.Count -gt 0) { throw "LBA_GATE: private-key material in the results: $(($hits | ForEach-Object { $_.FullName }) -join ', '); delete it and treat the key as exposed" }
}

# The kit: node (the candidate's .nvmrc version), Git for Windows, lbabus and the VS Code zip, each overridable.
# -NeedsToolchain adds what the candidate's local gates call: Git's bash, PowerShell 7, Python and the pinned lbabus
# source as a git bundle.
function Resolve-LbaKit {
  [CmdletBinding()]
  param([string]$Kit, [Parameter(Mandatory)][string]$CandidateRepo, [string]$NodeDir, [string]$GitDir, [string]$LbabusExe, [string]$VsCodeZip,
        [string]$PwshDir, [string]$PythonDir, [string]$LbabusSource,
        [switch]$NeedsGit, [switch]$NeedsLbabus, [switch]$NeedsVsCode, [switch]$NeedsToolchain)
  if ($Kit) { Assert-LbaArgument (Test-Path -LiteralPath $Kit -PathType Container) "-Kit $Kit is not a folder" }
  $nvmrc = Join-Path $CandidateRepo '.nvmrc'
  Assert-LbaArgument (Test-Path -LiteralPath $nvmrc) "-CandidateRepo $CandidateRepo has no .nvmrc (is it a candidate checkout?)"
  $nodeVersion = (Get-Content -Raw -LiteralPath $nvmrc).Trim().TrimStart('v')
  if (-not $NodeDir) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -NodeDir'; $NodeDir = Join-Path $Kit "node-v$nodeVersion-win-x64" }
  $nodeExe = Join-Path $NodeDir 'node.exe'
  Assert-LbaArgument (Test-Path -LiteralPath $nodeExe) "$nodeExe does not exist (the kit needs node v$nodeVersion win-x64, the candidate's .nvmrc)"
  $have = [string](Get-Item -LiteralPath $nodeExe).VersionInfo.ProductVersion
  Assert-LbaArgument ([bool]$have -and $have.TrimStart('v') -eq $nodeVersion) "$nodeExe is node '$have' (its ProductVersion), not the candidate's .nvmrc $nodeVersion"
  $script:NodeVersion = $nodeVersion
  $r = [ordered]@{ Kit = $Kit; NodeDir = $NodeDir; NodeVersion = $nodeVersion; GitDir = $null; LbabusExe = $null; VsCodeZip = $null
    PwshDir = $null; PythonDir = $null; LbabusSource = $null }
  if ($NeedsGit -or $NeedsToolchain) {
    if (-not $GitDir) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -GitDir'; $GitDir = Join-Path $Kit 'git' }
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $GitDir 'cmd\git.exe')) "$GitDir has no cmd\git.exe (the kit needs Git for Windows)"
    $r.GitDir = $GitDir
  }
  if ($NeedsToolchain) {
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $GitDir 'bin\bash.exe')) "$GitDir has no bin\bash.exe (the gates need the full Git for Windows with its bash, not MinGit)"
    if (-not $PwshDir) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -PwshDir'; $PwshDir = Join-Path $Kit 'pwsh' }
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $PwshDir 'pwsh.exe')) "$PwshDir has no pwsh.exe (the kit needs PowerShell 7)"
    if (-not $PythonDir) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -PythonDir'; $PythonDir = Join-Path $Kit 'python' }
    Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $PythonDir 'python.exe')) "$PythonDir has no python.exe (the kit needs Python)"
    $pin = Get-LbaLbabusSourcePin -CandidateRepo $CandidateRepo
    if (-not $LbabusSource) { Assert-LbaArgument ([bool]$Kit) 'give -Kit or -LbabusSource'; $LbabusSource = Join-Path $Kit "lbabus\$($pin.Bundle)" }
    Assert-LbaArgument (Test-Path -LiteralPath $LbabusSource -PathType Leaf) "$LbabusSource does not exist (the kit needs the pinned lbabus source as a git bundle, lbabus\$($pin.Bundle))"
    $r.PwshDir = $PwshDir
    $r.PythonDir = $PythonDir
    $r.LbabusSource = $LbabusSource
  }
  if ($NeedsLbabus) {
    if (-not $LbabusExe) {
      Assert-LbaArgument ([bool]$Kit) 'give -Kit or -LbabusExe'
      $found = @(Get-ChildItem -LiteralPath (Join-Path $Kit 'lbabus') -Filter 'lbabus-*-win-x64.exe' -ErrorAction SilentlyContinue)
      Assert-LbaArgument ($found.Count -eq 1) "the kit needs exactly one lbabus\lbabus-<version>-win-x64.exe (found $($found.Count)); or pass -LbabusExe"
      $LbabusExe = $found[0].FullName
    }
    Assert-LbaArgument (Test-Path -LiteralPath $LbabusExe) "$LbabusExe does not exist"
    $r.LbabusExe = $LbabusExe
  }
  if ($NeedsVsCode) {
    if (-not $VsCodeZip) {
      Assert-LbaArgument ([bool]$Kit) 'give -Kit or -VsCodeZip'
      $found = @(Get-ChildItem -LiteralPath $Kit -Filter 'VSCode-win32-x64-*.zip' -ErrorAction SilentlyContinue)
      Assert-LbaArgument ($found.Count -eq 1) "the kit needs exactly one VSCode-win32-x64-<version>.zip (found $($found.Count)); or pass -VsCodeZip"
      $VsCodeZip = $found[0].FullName
    }
    Assert-LbaArgument (Test-Path -LiteralPath $VsCodeZip) "$VsCodeZip does not exist"
    $r.VsCodeZip = $VsCodeZip
  }
  return [pscustomobject]$r
}

# The read-only maps every station gets: the candidate (C:\src), this tooling tree when given (C:\lba-tooling), node
# (C:\Program Files\nodejs), Git for Windows (C:\git), PowerShell 7 (C:\Program Files\PowerShell\7) and Python
# (C:\python) when resolved, and the kit folder (C:\lba-kit). A kit file given outside the kit folder is returned in
# Inputs (copied to C:\in), never reached by mapping its folder. Returns the maps, the inputs and the Sandbox path of
# each kit file.
function Get-LbaStationMaps {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$CandidateRepo, [Parameter(Mandatory)]$KitInfo, [string]$ToolingRoot)
  $maps = New-Object System.Collections.ArrayList
  [void]$maps.Add([pscustomobject]@{ Host = (Resolve-Path -LiteralPath $CandidateRepo).Path; Sandbox = 'C:\src' })
  if ($ToolingRoot) { [void]$maps.Add([pscustomobject]@{ Host = (Resolve-Path -LiteralPath $ToolingRoot).Path; Sandbox = 'C:\lba-tooling' }) }
  [void]$maps.Add([pscustomobject]@{ Host = $KitInfo.NodeDir; Sandbox = 'C:\Program Files\nodejs' })
  if ($KitInfo.GitDir) { [void]$maps.Add([pscustomobject]@{ Host = $KitInfo.GitDir; Sandbox = 'C:\git' }) }
  if ($KitInfo.PwshDir) { [void]$maps.Add([pscustomobject]@{ Host = $KitInfo.PwshDir; Sandbox = 'C:\Program Files\PowerShell\7' }) }
  if ($KitInfo.PythonDir) { [void]$maps.Add([pscustomobject]@{ Host = $KitInfo.PythonDir; Sandbox = 'C:\python' }) }
  $kitRoot = $null
  if ($KitInfo.Kit) { $kitRoot = ([IO.Path]::GetFullPath($KitInfo.Kit)).TrimEnd('\') + '\'; [void]$maps.Add([pscustomobject]@{ Host = $KitInfo.Kit; Sandbox = 'C:\lba-kit' }) }
  $paths = @{}
  $inputs = New-Object System.Collections.ArrayList
  foreach ($key in @('LbabusExe', 'VsCodeZip', 'LbabusSource')) {
    $file = $KitInfo.$key
    if (-not $file) { continue }
    $full = [IO.Path]::GetFullPath($file)
    if ($kitRoot -and $full.StartsWith($kitRoot, [StringComparison]::OrdinalIgnoreCase)) { $paths[$key] = 'C:\lba-kit\' + $full.Substring($kitRoot.Length); continue }
    # A kit file outside the kit folder is copied in on its own; its folder is never mapped (it may hold other files).
    [void]$inputs.Add($full)
    $paths[$key] = 'C:\in\' + (Split-Path -Leaf $full)
  }
  return [pscustomobject]@{ Maps = @($maps.ToArray()); Paths = $paths; Inputs = @($inputs.ToArray()) }
}

function Enter-LbaSandboxLock {
  [CmdletBinding()] param([int]$Minutes = 120)
  Add-LbaStep 'lock' $script:MutexName "wait up to $Minutes min: one Sandbox per host, shared with Invoke-SandboxTests.ps1"
  if (Test-LbaDryRun) { return }
  $m = New-Object System.Threading.Mutex($false, $script:MutexName)
  $owned = $false
  try { $owned = $m.WaitOne([TimeSpan]::FromMinutes($Minutes)) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
  if (-not $owned) { $m.Dispose(); throw "LBA_TIMEOUT: another Sandbox run held $($script:MutexName) for $Minutes minutes; nothing was started" }
  $script:Lock = $m
}

function Exit-LbaSandboxLock {
  if ($null -eq $script:Lock) { return }
  try { $script:Lock.ReleaseMutex() } finally { $script:Lock.Dispose(); $script:Lock = $null }
}

function Start-LbaSandbox {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Xml, [int]$ReadySec = 180)
  Add-LbaStep 'sbx-start' 'wsb start --config <xml> --raw' 'then wait until it accepts a System command'
  if (Test-LbaDryRun) { return '<sandbox id>' }
  $raw = (Invoke-LbaWsb -Arguments @('start', '--config', $Xml, '--raw')) -join "`n"
  $id = $null
  try { $id = [string](($raw | ConvertFrom-Json).Id) } catch { $id = $null }
  if (-not $id) { throw "LBA_HOST: wsb start returned no sandbox id: $raw" }
  $script:Station.Id = $id
  Write-LbaStationFile
  Wait-LbaSandboxReady -Role System -TimeoutSec $ReadySec
  return $id
}

function Wait-LbaSandboxReady {
  [CmdletBinding()] param([ValidateSet('System', 'ExistingLogin')][string]$Role = 'System', [int]$TimeoutSec = 180)
  $st = $script:Station
  $name = "ready-$($Role.ToLowerInvariant()).txt"
  $file = Join-Path $st.Results "steps\$name"
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $last = ''
  do {
    $last = (Invoke-LbaWsb -Arguments @('exec', '--id', $st.Id, '-r', $Role, '-c', "cmd.exe /c echo ready > C:\results\steps\$name") -AllowFail) -join ' '
    if (Test-Path -LiteralPath $file) { return }
    Start-Sleep -Seconds 3
  } until ((Get-Date) -gt $deadline)
  throw "LBA_TIMEOUT: Sandbox $($st.Id) did not accept a $Role command within $TimeoutSec s: $last"
}

function Stop-LbaSandbox {
  [CmdletBinding()] param()
  Add-LbaStep 'sbx-stop' 'wsb stop --id <sandbox id>' 'always, in finally: ends every process in the Sandbox'
  if (Test-LbaDryRun) { return }
  $st = $script:Station
  if ($null -eq $st -or -not $st.Id) { return }
  [void](Invoke-LbaWsb -Arguments @('stop', '--id', $st.Id) -AllowFail)
  foreach ($j in @($st.Jobs)) { Stop-Job -Job $j -ErrorAction SilentlyContinue; Remove-Job -Job $j -Force -ErrorAction SilentlyContinue }
  $st.Jobs.Clear()
}

# Opens the Sandbox window (wsb connect) so a user session exists, then waits until it accepts an ExistingLogin command.
function Connect-LbaSandbox {
  [CmdletBinding()] param([int]$TimeoutSec = 180)
  Add-LbaStep 'sbx-connect' 'wsb connect --id <sandbox id>' 'the Sandbox window opens on this desktop; wait until it accepts a user command'
  if (Test-LbaDryRun) { return }
  $st = $script:Station
  $wsb = Get-LbaWsbCommand
  $job = Start-Job -ScriptBlock { param($w, $id) & $w connect --id $id 2>&1 } -ArgumentList $wsb, $st.Id
  [void]$st.Jobs.Add($job)
  Wait-LbaSandboxReady -Role ExistingLogin -TimeoutSec $TimeoutSec
}

# The prelude of every step script: Stop on error, node and git on PATH, the step's values as $V, and two helpers that
# fail on a non-zero native exit.
$script:Prelude = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:Path = 'C:\Program Files\nodejs;C:\git\cmd;' + $env:Path
function Invoke-LbaNative {
  param([Parameter(Mandatory)][string]$File, [string[]]$Arguments = @())
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $File @Arguments 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $previous }
  if ($LASTEXITCODE -ne 0) { throw "$File exited $LASTEXITCODE" }
}
function Invoke-LbaCmd {
  param([Parameter(Mandatory)][string]$Line)
  & cmd.exe /c $Line
  if ($LASTEXITCODE -ne 0) { throw "exit $LASTEXITCODE from: $Line" }
}
# Runs a program with its stdout in -Out (exactly, e.g. a JSON document) and its stderr echoed to the step log.
function Invoke-LbaNativeTo {
  param([Parameter(Mandatory)][string]$File, [string[]]$Arguments = @(), [Parameter(Mandatory)][string]$Out)
  $quoted = @($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } })
  $p = Start-Process -FilePath $File -ArgumentList $quoted -Wait -PassThru -NoNewWindow -RedirectStandardOutput $Out -RedirectStandardError "$Out.stderr"
  Get-Content -LiteralPath "$Out.stderr" -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "$Out.stderr" -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -ne 0) { throw "$File exited $($p.ExitCode)" }
}
'@

# Runs one step inside the Sandbox as System or as the logged-on user (ExistingLogin, after Connect-LbaSandbox). The
# host writes the step script into the read-only control folder (C:\lba-run); its output and exit code come back
# through the results folder. -Background returns a handle for Wait-LbaSandboxStep.
function Invoke-LbaSandbox {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string]$Name, [ValidateSet('System', 'User')][string]$As = 'System', [Parameter(Mandatory)][string]$Script,
        [hashtable]$Vars = @{}, [int]$TimeoutSec = 300, [switch]$Background, [switch]$AllowFail, [string]$Describe = '')
  $script:StepNo += 1
  # The run tag is fresh per driver invocation, so a later invocation attached to the same results folder (render-verdict.ps1)
  # never reuses an earlier step's .exit or .log.
  $base = '{0:D2}-{1}-{2}' -f $script:StepNo, $script:RunTag, ($Name -replace '[^A-Za-z0-9]+', '-').Trim('-')
  $detail = "as $As"
  if ($Background) { $detail += ', in the background' }
  if ($Describe) { $detail += ": $Describe" }
  Add-LbaStep 'sbx-run' $Name $detail
  $handle = [pscustomobject]@{ Name = $Name; Base = $base; Job = $null; Exit = 0; Log = @(); ExitFile = $null; LogFile = $null }
  if (Test-LbaDryRun) { return $handle }
  $st = $script:Station
  $role = 'System'
  if ($As -eq 'User') { $role = 'ExistingLogin' }
  $vjson = ConvertTo-Json -InputObject $Vars -Depth 6 -Compress
  $text = $script:Prelude + "`r`n`$V = ConvertFrom-Json @'`r`n$vjson`r`n'@`r`n" + $Script
  $stepDir = Join-Path $st.Control 'run\steps'
  # Written under a temporary name and renamed, so step.cmd never runs a half-written script.
  $partial = Join-Path $stepDir "$base.partial"
  [IO.File]::WriteAllText($partial, $text, (New-Object Text.UTF8Encoding($true)))
  Move-LbaIntoPlace -From $partial -To (Join-Path $stepDir "$base.ps1")
  $wsb = Get-LbaWsbCommand
  $handle.ExitFile = Join-Path $st.Results "steps\$base.exit"
  $handle.LogFile = Join-Path $st.Results "steps\$base.log"
  foreach ($f in @($handle.ExitFile, $handle.LogFile)) {
    if (Test-Path -LiteralPath $f) { Remove-Item -Force -LiteralPath $f }
    if (Test-Path -LiteralPath $f) { throw "LBA_HOST: cannot remove the stale $f before Sandbox step '$Name'" }
  }
  $handle | Add-Member -NotePropertyName Exec -NotePropertyValue @($wsb, $st.Id, $role, "cmd.exe /c C:\lba-run\in-sandbox\step.cmd $base")
  $handle | Add-Member -NotePropertyName Launches -NotePropertyValue 0
  Start-LbaSandboxExec -Handle $handle
  if ($Background) { return $handle }
  return (Wait-LbaSandboxStep -Handle $handle -TimeoutSec $TimeoutSec -AllowFail:$AllowFail)
}

function Start-LbaSandboxExec {
  param([Parameter(Mandatory)]$Handle)
  $Handle.Launches += 1
  $Handle.Job = Start-Job -ScriptBlock { param($w, $id, $r, $c) & $w exec --id $id -r $r -c $c 2>&1 } -ArgumentList $Handle.Exec
  [void]$script:Station.Jobs.Add($Handle.Job)
}

# Waits until a (background) step's log shows -Pattern, e.g. a listener announcing itself.
function Wait-LbaSandboxLog {
  [CmdletBinding()] param([Parameter(Mandatory)]$Handle, [Parameter(Mandatory)][string]$Pattern, [int]$TimeoutSec = 60)
  Add-LbaStep 'sbx-wait' $Handle.Name "its log shows '$Pattern' within $TimeoutSec s"
  if (Test-LbaDryRun) { return }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -le $deadline) {
    if ((Test-Path -LiteralPath $Handle.LogFile) -and (Select-String -LiteralPath $Handle.LogFile -Pattern $Pattern -Quiet)) { return }
    if ((Test-Path -LiteralPath $Handle.ExitFile) -and ((Get-Content -Raw -LiteralPath $Handle.ExitFile) -match '\d')) {
      throw "LBA_GUEST: Sandbox step '$($Handle.Name)' ended before its log showed '$Pattern': $((Get-Content -LiteralPath $Handle.LogFile -ErrorAction SilentlyContinue | Select-Object -Last 3) -join ' | ')"
    }
    Start-Sleep -Milliseconds 500
  }
  throw "LBA_TIMEOUT: Sandbox step '$($Handle.Name)' did not show '$Pattern' within $TimeoutSec s (log: $($Handle.LogFile))"
}

function Wait-LbaSandboxStep {
  [CmdletBinding()] param([Parameter(Mandatory)]$Handle, [int]$TimeoutSec = 300, [switch]$AllowFail)
  if (Test-LbaDryRun) { return $Handle }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $ended = $null
  while ($true) {
    if ((Test-Path -LiteralPath $Handle.ExitFile) -and ((Get-Content -Raw -LiteralPath $Handle.ExitFile) -match '\d')) { break }
    if ((Get-Date) -gt $deadline) {
      Stop-Job -Job $Handle.Job -ErrorAction SilentlyContinue
      throw "LBA_TIMEOUT: Sandbox step '$($Handle.Name)' did not finish within $TimeoutSec s (log: $($Handle.LogFile))"
    }
    if ($Handle.Job.State -ne 'Running') {
      if ($null -eq $ended) { $ended = Get-Date }
      elseif (((Get-Date) - $ended).TotalSeconds -gt 10) {
        $why = (Receive-Job -Job $Handle.Job -ErrorAction SilentlyContinue | Out-String).Trim()
        throw "LBA_GUEST: wsb exec ended before Sandbox step '$($Handle.Name)' wrote its exit code: $why"
      }
    }
    Start-Sleep -Milliseconds 500
  }
  $Handle.Exit = [int]((Get-Content -Raw -LiteralPath $Handle.ExitFile).Trim())
  $Handle.Log = @()
  if (Test-Path -LiteralPath $Handle.LogFile) { $Handle.Log = @(Get-Content -LiteralPath $Handle.LogFile) }
  if ($Handle.Exit -ne 0 -and -not $AllowFail) {
    throw "LBA_GUEST: Sandbox step '$($Handle.Name)' exited $($Handle.Exit): $(($Handle.Log | Select-Object -Last 3) -join ' | ') (log: $($Handle.LogFile))"
  }
  return $Handle
}

function Write-LbaStationFile {
  $st = $script:Station
  if ($null -eq $st -or (Test-LbaDryRun)) { return }
  $o = [ordered]@{ schema = 'lba-sandbox-station@1'; id = $st.Id; control = $st.Control; ownerPid = $PID; title = $st.Title }
  [IO.File]::WriteAllText((Join-Path $st.Results 'station.json'), (ConvertTo-Json -InputObject $o) + "`n", (New-Object Text.UTF8Encoding($false)))
}

# Acts on a station another driver run is holding (render-verdict.ps1 -SandboxId): its results folder names its id,
# control folder and owner process, which must still be alive (it holds the mutex and stops the Sandbox at its end).
function Use-LbaStation {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$SandboxId, [Parameter(Mandatory)][string]$Out)
  Add-LbaStep 'sbx-attach' $SandboxId "the running station whose results folder is $Out"
  if (Test-LbaDryRun) { $script:Station = [pscustomobject]@{ Id = $SandboxId; Control = '<control>'; Results = $Out; Jobs = (New-Object System.Collections.ArrayList); Title = 'attached' }; return }
  $file = Join-Path $Out 'station.json'
  Assert-LbaArgument (Test-Path -LiteralPath $file) "$Out holds no station.json; give the -Out folder of the running sign-release.ps1"
  $s = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
  Assert-LbaArgument ($s.id -eq $SandboxId) "-SandboxId $SandboxId is not the station in $Out ($($s.id))"
  Assert-LbaArgument ([bool](Get-Process -Id $s.ownerPid -ErrorAction SilentlyContinue)) "the driver that owns Sandbox $SandboxId (pid $($s.ownerPid)) is gone"
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $s.control 'run\steps')) "the control folder $($s.control) is gone"
  $script:Station = [pscustomobject]@{ Id = $SandboxId; Control = $s.control; Results = $Out; Jobs = (New-Object System.Collections.ArrayList); Title = 'attached' }
  $script:StepNo = 0
  $script:RunTag = New-LbaRunTag
}

function New-LbaRunTag { return ((Get-Date).ToUniversalTime().ToString('HHmmss') + [guid]::NewGuid().ToString('N').Substring(0, 4)) }

# One Sandbox lifetime: refuse an existing -Out, write the control folder (step scripts, in-sandbox helpers, the
# explicit -Inputs), write the .wsb, take the mutex, start, optionally connect, run -Body, and in finally stop the
# Sandbox, release the mutex, remove the control folder and scan the results for private keys.
function Invoke-LbaStation {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string]$Title, [Parameter(Mandatory)][string]$Out, [object[]]$Maps = @(), [object[]]$WritableMaps = @(),
        [string]$KeyDir, [ValidateSet('None', 'Read', 'Write')][string]$KeyMode = 'None', [string[]]$Inputs = @(), [switch]$Interactive,
        [int]$MemoryMB = 8192, [int]$LockMinutes = 120, [Parameter(Mandatory)][scriptblock]$Body, [switch]$Network)
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument (-not (Test-Path -LiteralPath $Out)) "-Out $Out already exists; every run writes a new results folder"
  foreach ($f in $Inputs) { Assert-LbaArgument (Test-Path -LiteralPath $f -PathType Leaf) "$f does not exist"; Assert-LbaNotKeyFile -Path $f -KeyDir $KeyDir }
  $leaves = @($Inputs | ForEach-Object { (Split-Path -Leaf $_).ToLowerInvariant() })
  Assert-LbaArgument (@($leaves | Select-Object -Unique).Count -eq $leaves.Count) 'two inputs have the same file name'
  $control = Join-Path ([IO.Path]::GetTempPath()) ('lba-sbx-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
  $allMaps = @($Maps) + @([pscustomobject]@{ Host = (Join-Path $control 'run'); Sandbox = 'C:\lba-run' }, [pscustomobject]@{ Host = (Join-Path $control 'in'); Sandbox = 'C:\in' })
  $config = New-LbaWsbConfig -Results $Out -Maps $allMaps -WritableMaps $WritableMaps -KeyDir $KeyDir -KeyMode $KeyMode -MemoryMB $MemoryMB
  Add-LbaStep 'run-folder' $Out 'new results folder (read-write at C:\results)'
  foreach ($f in $Inputs) { Add-LbaStep 'copy-in' $f "C:\in\$(Split-Path -Leaf $f)" }
  Add-LbaStep 'wsb-config' "$Out\sandbox.wsb" ('Networking Disable; ' + (Get-LbaMapSummary -Maps $config.Maps))
  $script:Station = [pscustomobject]@{ Id = $null; Control = $control; Results = $Out; Jobs = (New-Object System.Collections.ArrayList); Title = $Title }
  $script:StepNo = 0
  $script:RunTag = New-LbaRunTag
  if (-not (Test-LbaDryRun)) {
    New-Item -ItemType Directory -Force -Path (Join-Path $Out 'steps'), (Join-Path $control 'run\steps'), (Join-Path $control 'in') | Out-Null
    Copy-Item -Path (Join-Path $PSScriptRoot 'in-sandbox') -Destination (Join-Path $control 'run') -Recurse
    foreach ($f in $Inputs) { Copy-Item -LiteralPath $f -Destination (Join-Path $control 'in') }
    [IO.File]::WriteAllText((Join-Path $Out 'sandbox.wsb'), $config.Xml + "`r`n", (New-Object Text.UTF8Encoding($false)))
  }
  $locked = $false
  try {
    Enter-LbaSandboxLock -Minutes $LockMinutes
    $locked = $true
    [void](Start-LbaSandbox -Xml $config.Xml)
    if ($Interactive) { Connect-LbaSandbox }
    & $Body
  } finally {
    try { if ($locked) { Stop-LbaSandbox } } finally {
      if ($locked) { Exit-LbaSandboxLock; Add-LbaStep 'unlock' $script:MutexName '' }
      if (Test-Path -LiteralPath $control) { Remove-Item -Recurse -Force -LiteralPath $control -ErrorAction SilentlyContinue }
      Assert-LbaNoPrivateKey -Path $Out
    }
  }
}

# The lbabus pin: the candidate's release-components.json names the win-x64 asset and its sha256; the kit copy must be
# those exact bytes before it is mapped anywhere. Reads JSON and hashes a file; runs no repository code.
function Assert-LbaLbabusPin {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$CandidateRepo, [Parameter(Mandatory)][string]$LbabusExe)
  $components = Get-Content -Raw -LiteralPath (Join-Path $CandidateRepo 'release-components.json') | ConvertFrom-Json
  $asset = "lbabus-$($components.lbabus)-win-x64.exe"
  $pin = $null
  if ($components.PSObject.Properties['lbabusRelease'] -and $components.lbabusRelease.assets.PSObject.Properties[$asset]) { $pin = [string]$components.lbabusRelease.assets.$asset }
  Assert-LbaArgument ($pin -match '^[0-9a-f]{64}$') "the candidate's release-components.json pins no $asset"
  Add-LbaStep 'host-check' $LbabusExe "sha256 equals the pinned $asset $pin"
  if (-not (Test-LbaDryRun)) {
    $have = Get-LbaHostSha256 -Path $LbabusExe
    if ($have -ne $pin) { throw "LBA_GATE: $LbabusExe hashes to $have, not the pinned $asset $pin" }
  }
  return [pscustomobject]@{ Asset = $asset; Sha256 = $pin }
}

# The lbabus source pin: the candidate's release-components.json names the tag, its tag object and its commit, and the
# kit holds that tag as a git bundle, lbabus\lbabus-<version>-src.bundle. Git object ids are content hashes, so the
# clone inside the Sandbox is checked against them, not the bundle bytes. Reads JSON; runs no repository code.
function Get-LbaLbabusSourcePin {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$CandidateRepo)
  $components = Get-Content -Raw -LiteralPath (Join-Path $CandidateRepo 'release-components.json') | ConvertFrom-Json
  $field = { param($o, [string]$n) if ($null -ne $o -and $o.PSObject.Properties[$n]) { return [string]$o.$n }; return '' }
  $release = $null
  if ($components.PSObject.Properties['lbabusRelease']) { $release = $components.lbabusRelease }
  $version = & $field $components 'lbabus'
  $tag = & $field $release 'tag'
  $commit = & $field $release 'commit'
  $tagObject = & $field $release 'tagObject'
  Assert-LbaArgument ($version -match '^[0-9A-Za-z][0-9A-Za-z.-]*$' -and $tag -match '^[0-9A-Za-z][0-9A-Za-z._-]*$' -and $commit -match '^[0-9a-f]{40}$' -and $tagObject -match '^[0-9a-f]{40}$') "the candidate's release-components.json pins no lbabus source (lbabus, and lbabusRelease tag, commit and tagObject)"
  return [pscustomobject]@{ Tag = $tag; Commit = $commit; TagObject = $tagObject; Bundle = "lbabus-$version-src.bundle" }
}

# Station bootstrap (System): node --version must be the candidate's .nvmrc version (Resolve-LbaKit checked the same on
# the host); the pinned lbabus to C:\lba-tools\lbabus\lbabus.exe, re-hashed inside; VS Code unzipped.
function Invoke-LbaBootstrap {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars, [switch]$VsCode)
  if (-not $Vars['nodeVersion']) { $Vars['nodeVersion'] = $script:NodeVersion }
  Assert-LbaArgument ([bool]$Vars['nodeVersion']) 'the expected node version is unknown; call Resolve-LbaKit first'
  $what = "node --version must be v$($Vars['nodeVersion']); copy lbabus to C:\lba-tools\lbabus\lbabus.exe; its sha256 must equal the pin"
  if ($VsCode) { $what += '; unzip VS Code to C:\Program Files\Microsoft VS Code' }
  $body = '$a = @(''-NoProfile'', ''-ExecutionPolicy'', ''Bypass'', ''-File'', ''C:\lba-run\in-sandbox\bootstrap.ps1'', ''-Lbabus'', $V.lbabus, ''-LbabusSha256'', $V.pin, ''-NodeVersion'', $V.nodeVersion)'
  if ($VsCode) { $body += "`r`n" + '$a += @(''-VsCodeZip'', $V.vscode)' }
  $body += "`r`n" + 'Invoke-LbaNative powershell.exe $a'
  [void](Invoke-LbaSandbox -Name 'bootstrap' -Describe $what -Vars $Vars -TimeoutSec 600 -Script $body)
}

# The stage plan, computed inside the Sandbox by this tooling tree's stage-guest-scripts.mjs (mapped at C:\lba-tooling)
# against the candidate (C:\src), with the sender aimed at 127.0.0.1. The host then checks the plan names the stage
# task of this version and commit, the host's VSIX hash and the host-checked lbabus pin.
function Invoke-LbaStagePlan {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars, [switch]$NoSetTarget)
  $Vars.setTarget = -not $NoSetTarget
  $flag = ''
  if ($NoSetTarget) { $flag = ' --no-set-target' }
  [void](Invoke-LbaSandbox -Name 'plan' -Describe "C:\lba-tooling stage-guest-scripts.mjs --candidate-root C:\src --host 127.0.0.1 --tcp $($Vars.tcp) --user WDAGUtilityAccount$flag > stage-plan.json" -Vars $Vars -Script @'
$a = @('C:\lba-tooling\reviewer-workstation\stage-guest-scripts.mjs', '--version', $V.version, '--commit', $V.commit, '--vsix', $V.vsix, '--attestation', $V.attestation,
  '--host', '127.0.0.1', '--tcp', [string]$V.tcp, '--user', 'WDAGUtilityAccount', '--reviewer', $V.reviewer, '--out-dir', 'C:\lba-review\scripts', '--share', 'C:\results', '--candidate-root', 'C:\src')
if (-not $V.setTarget) { $a += '--no-set-target' }
Invoke-LbaNativeTo -File node -Arguments $a -Out C:\results\stage-plan.json
'@)
  $task = "stage-$($Vars.version)-$($Vars.commit.Substring(0, 7))-json"
  Add-LbaStep 'host-check' 'stage-plan.json' "task $task, the host's VSIX sha256 and the lbabus pin"
  if (Test-LbaDryRun) {
    $plan = [pscustomobject]@{ taskId = $task; vsixSha256 = $Vars.vsixSha; extensionId = '<publisher.name>'; evidence = @()
      guest = [pscustomobject]@{ vsix = 'C:\lba-review\candidate.vsix'; keyDir = "C:\Users\WDAGUtilityAccount\.config\lba\reviewer\$($Vars.version)" } }
  } else {
    $plan = Read-LbaResultJson -Name 'stage-plan.json'
    if ($plan.taskId -ne $task) { throw "LBA_GATE: the plan names task $($plan.taskId), not $task" }
    if ($plan.vsixSha256 -ne $Vars.vsixSha) { throw "LBA_GATE: the plan hashes the VSIX to $($plan.vsixSha256), the host to $($Vars.vsixSha)" }
    if ($plan.lbabus.sha256 -ne $Vars.pin) { throw "LBA_GATE: the plan pins lbabus $($plan.lbabus.sha256), the host checked $($Vars.pin)" }
  }
  $Vars.extensionId = [string]$plan.extensionId
  return $plan
}

# Installs the staged VSIX with the generated install script and requires INSTALLED=<id>@<version>.
function Invoke-LbaInstall {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars, [Parameter(Mandatory)]$Plan, [ValidateSet('System', 'User')][string]$As = 'System')
  [void](Invoke-LbaSandbox -Name 'install the extension' -As $As -Describe "lba-install-$($Vars.version).ps1: code --install-extension C:\lba-review\candidate.vsix; INSTALLED=<id>@$($Vars.version)" -Vars $Vars -TimeoutSec 600 -Script @'
$out = @(Invoke-LbaNative powershell.exe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('C:\lba-review\scripts\lba-install-' + $V.version + '.ps1')))
$out
$want = 'INSTALLED=' + $V.extensionId + '@' + $V.version
if (-not ($out -contains $want)) { throw "the install did not confirm $want" }
'@)
}

# The staged frame the Sandbox recorded: matched, a DONE from WIN for the stage task.
function Assert-LbaStagedFrame {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$TaskId)
  Add-LbaStep 'host-check' "staged-frame-WIN-$Version.json" "matched; a DONE from senderId WIN for $TaskId"
  if (Test-LbaDryRun) { return }
  $f = Read-LbaResultJson -Name "staged-frame-WIN-$Version.json"
  if ($f.matched -ne $true -or $f.frame.senderId -ne 'WIN' -or $f.frame.type -ne 'DONE' -or $f.frame.task -ne $TaskId) {
    throw "LBA_GATE: staged-frame-WIN-$Version.json is not a matched DONE from WIN for ${TaskId}: $(ConvertTo-Json -InputObject $f.frame -Compress)"
  }
}

# The Sandbox's folder mapping can briefly hold a file the host has just written, so the rename into place retries.
function Move-LbaIntoPlace {
  param([Parameter(Mandatory)][string]$From, [Parameter(Mandatory)][string]$To)
  for ($i = 1; ; $i++) {
    try { Move-Item -LiteralPath $From -Destination $To -Force; return } catch [System.IO.IOException] { if ($i -ge 40) { throw }; Start-Sleep -Milliseconds 250 }
  }
}

# Writes a small input (e.g. the verdict notes) into the read-only control folder at C:\lba-run\steps\<name>, next to the
# step scripts (a rename in the root of a mapped folder can stay blocked); never a key.
function Write-LbaControlFile {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][AllowEmptyString()][string]$Text)
  Assert-LbaArgument ($Name -match '^[A-Za-z0-9._-]+$') "not a plain control file name: $Name"
  Assert-LbaArgument ($Text -cnotmatch 'PRIVATE KEY') 'a control file never carries key material'
  Add-LbaStep 'copy-in' $Name "C:\lba-run\steps\$Name ($($Text.Length) characters)"
  if (Test-LbaDryRun) { return }
  $p = Join-Path $script:Station.Control "run\steps\$Name"
  [IO.File]::WriteAllText("$p.partial", $Text, (New-Object Text.UTF8Encoding($false)))
  Move-LbaIntoPlace -From "$p.partial" -To $p
}

# Copies the mapped candidate VSIX to C:\lba-review\candidate.vsix and requires the copy to hash to the host's sha256.
function Invoke-LbaStageVsix {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'stage the VSIX' -Describe "copy to C:\lba-review\candidate.vsix; its sha256 must equal the candidate's" -Vars $Vars -Script @'
New-Item -ItemType Directory -Force -Path C:\lba-review | Out-Null
Copy-Item -LiteralPath $V.vsix -Destination C:\lba-review\candidate.vsix -Force
$h = (Get-FileHash -Algorithm SHA256 -LiteralPath C:\lba-review\candidate.vsix).Hash.ToLowerInvariant()
Write-Output "STAGED_SHA256=$h"
if ($h -ne $V.vsixSha) { throw "the staged VSIX hashes to $h, not $($V.vsixSha)" }
'@)
}

# reviewed == shipped: the candidate's verify-staged-vsix.mjs on the host sha256 and the staged copy's sha256.
function Invoke-LbaGuard {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'guard' -Describe 'candidate verify-staged-vsix.mjs --candidate-sha256 <host sha256> --staged-sha256 <sha256 of C:\lba-review\candidate.vsix>' -Vars $Vars -Script @'
if (-not (Test-Path -LiteralPath C:\lba-review\candidate.vsix)) { throw 'no candidate VSIX is staged at C:\lba-review\candidate.vsix' }
$h = (Get-FileHash -Algorithm SHA256 -LiteralPath C:\lba-review\candidate.vsix).Hash.ToLowerInvariant()
Invoke-LbaNative node @('C:\src\reviewer-workstation\verify-staged-vsix.mjs', '--candidate-sha256', $V.vsixSha, '--staged-sha256', $h)
'@)
}

# Configures the visual key for the signed-in user: the read-only C:\keys\reviewer-visual.pem is copied to the per-version
# key folder the generated configure script expects, which then points the extension at it and clears a stale verdict.
function Invoke-LbaConfigureVisual {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'configure the visual key' -As User -Describe "copy C:\keys\reviewer-visual.pem to the user's per-version key folder; lba-configure-visual-<v>.ps1; STALE_VERDICT_CLEARED=True" -Vars $Vars -Script @'
$dir = Join-Path $env:USERPROFILE ('.config\lba\reviewer\' + $V.version)
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Copy-Item -LiteralPath C:\keys\reviewer-visual.pem -Destination (Join-Path $dir 'reviewer-visual.pem') -Force
$out = @(Invoke-LbaNative powershell.exe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('C:\lba-review\scripts\lba-configure-visual-' + $V.version + '.ps1')))
$out
if (-not ($out -contains 'STALE_VERDICT_CLEARED=True')) { throw 'the configure script did not clear a stale verdict' }
'@)
}

# Binds the review target: guard first, then this tooling tree's build-review-target.mjs writes handoff\review-target.json.
function Set-LbaSandboxTarget {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  Invoke-LbaGuard -Vars $Vars
  [void](Invoke-LbaSandbox -Name 'set the review target' -As User -Describe "C:\lba-tooling build-review-target.mjs --component $($Vars.component) --version $($Vars.version) --commit <sha> --vsix-sha256 <sha256> --evidence ... > handoff\review-target.json" -Vars $Vars -Script @'
$a = @('C:\lba-tooling\reviewer-workstation\build-review-target.mjs', '--component', $V.component, '--version', $V.version, '--commit', $V.commit, '--vsix-sha256', $V.vsixSha)
foreach ($e in @($V.evidence)) { if ($e) { $a += @('--evidence', [string]$e) } }
$handoff = Join-Path $env:APPDATA ('Code\User\globalStorage\' + $V.extensionId.ToLowerInvariant() + '\handoff')
New-Item -ItemType Directory -Force -Path $handoff | Out-Null
Invoke-LbaNativeTo -File node -Arguments $a -Out (Join-Path $handoff 'review-target.json')
Copy-Item -LiteralPath (Join-Path $handoff 'review-target.json') -Destination C:\results\review-target.json -Force
'@)
}

# Renders the verdict with "Render Reviewer Verdict" on the Sandbox desktop (in-sandbox\ui-verdict.ps1, SendKeys).
function Invoke-LbaUiVerdict {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars, [int]$Attempt = 1, [int]$TimeoutSec = 120)
  $Vars.uiAttempt = $Attempt
  $Vars.uiTimeout = $TimeoutSec
  return (Invoke-LbaSandbox -Name "render the verdict (UI attempt $Attempt)" -As User -AllowFail -TimeoutSec ($TimeoutSec + 60) -Describe "in-sandbox\ui-verdict.ps1: command palette, notification '$($Vars.verdict)', notes; handoff\verdicts\$($Vars.component)-$($Vars.version).json within $TimeoutSec s" -Vars $Vars -Script @'
$verdictFile = Join-Path $env:APPDATA ('Code\User\globalStorage\' + $V.extensionId.ToLowerInvariant() + '\handoff\verdicts\' + $V.component + '-' + $V.version + '.json')
Remove-Item -Force -ErrorAction SilentlyContinue $verdictFile
Invoke-LbaNative powershell.exe @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\lba-run\in-sandbox\ui-verdict.ps1', '-Version', $V.version, '-Component', $V.component,
  '-Verdict', $V.verdictLabel, '-NotesFile', ('C:\lba-run\steps\' + $V.notesFile), '-TimeoutSec', [string]$V.uiTimeout, '-Out', ('C:\results\visual-verdict-' + $V.version + '.json'), '-ShotDir', ('C:\results\ui\attempt-' + $V.uiAttempt))
'@)
}

# The CLI route: the candidate's sign-visual-verdict.mjs signs the same request (the bound review target, the verdict,
# the notes, station WINDOWS_VM) with the same visual key and writes the record where the extension would.
function Invoke-LbaCliVerdict {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'sign the verdict (CLI)' -As User -Describe "candidate sign-visual-verdict.mjs --key <user key copy of C:\keys\reviewer-visual.pem> --request <review target + '$($Vars.verdict)' + notes, station WINDOWS_VM>" -Vars $Vars -Script @'
$handoff = Join-Path $env:APPDATA ('Code\User\globalStorage\' + $V.extensionId.ToLowerInvariant() + '\handoff')
$t = Get-Content -Raw -LiteralPath (Join-Path $handoff 'review-target.json') | ConvertFrom-Json
$notes = ((Get-Content -Raw -LiteralPath ('C:\lba-run\steps\' + $V.notesFile)) -split "\r?\n" | Where-Object { $_.Trim() }) -join ' | '
$req = [ordered]@{ target = [ordered]@{ component = $t.component; version = $t.version; commit = $t.commit; vsixSha256 = $t.vsixSha256 }
  verdict = $V.verdict; reviewer = $V.reviewer; station = 'WINDOWS_VM'; notes = $notes; evidence = @($t.evidence) }
$reqFile = Join-Path $env:TEMP 'lba-verdict-request.json'
[IO.File]::WriteAllText($reqFile, (ConvertTo-Json -InputObject $req -Depth 8), (New-Object Text.UTF8Encoding($false)))
$verdicts = Join-Path $handoff 'verdicts'
New-Item -ItemType Directory -Force -Path $verdicts | Out-Null
$key = Join-Path $env:USERPROFILE ('.config\lba\reviewer\' + $V.version + '\reviewer-visual.pem')
$file = Join-Path $verdicts ($V.component + '-' + $V.version + '.json')
Remove-Item -Force -ErrorAction SilentlyContinue $file
Invoke-LbaNative node @('C:\src\reviewer-workstation\sign-visual-verdict.mjs', '--key', $key, '--request', $reqFile, '--out', $file)
Copy-Item -LiteralPath $file -Destination ('C:\results\visual-verdict-' + $V.version + '.json') -Force
'@)
}

# Waits for the reviewer to render the verdict by hand on the Sandbox desktop, then collects it.
function Wait-LbaManualVerdict {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars, [int]$TimeoutSec = 1800)
  [void](Invoke-LbaSandbox -Name 'await the manual verdict' -As User -TimeoutSec ($TimeoutSec + 60) -Describe "the reviewer runs 'Render Reviewer Verdict' on the Sandbox desktop; wait up to $TimeoutSec s for handoff\verdicts\$($Vars.component)-$($Vars.version).json" -Vars $Vars -Script @'
$file = Join-Path $env:APPDATA ('Code\User\globalStorage\' + $V.extensionId.ToLowerInvariant() + '\handoff\verdicts\' + $V.component + '-' + $V.version + '.json')
Write-Output "MANUAL_VERDICT_WAIT=$file"
$deadline = (Get-Date).AddSeconds([int]$V.manualTimeout)
while (-not (Test-Path -LiteralPath $file)) { if ((Get-Date) -gt $deadline) { throw "no verdict at $file" }; Start-Sleep -Seconds 2 }
Start-Sleep -Milliseconds 500
Copy-Item -LiteralPath $file -Destination ('C:\results\visual-verdict-' + $V.version + '.json') -Force
'@)
}

# Collects the signed verdict from the handoff folder (render-verdict.ps1 collect).
function Save-LbaSandboxVerdict {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'collect the verdict' -As User -Describe "copy handoff\verdicts\$($Vars.component)-$($Vars.version).json to C:\results\visual-verdict-$($Vars.version).json" -Vars $Vars -Script @'
$file = Join-Path $env:APPDATA ('Code\User\globalStorage\' + $V.extensionId.ToLowerInvariant() + '\handoff\verdicts\' + $V.component + '-' + $V.version + '.json')
if (-not (Test-Path -LiteralPath $file)) { throw "no verdict at $file" }
Copy-Item -LiteralPath $file -Destination ('C:\results\visual-verdict-' + $V.version + '.json') -Force
'@)
}

# Checks the collected verdict on the host: its target is the candidate on WINDOWS_VM and its decision is the requested
# -Verdict, so a misplaced click can never turn into another decision. Reads one JSON file; runs no repository code.
function Assert-LbaVerdictDecision {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  Add-LbaStep 'host-check' "visual-verdict-$($Vars.version).json" "the decision is '$($Vars.verdict)'; the target is $($Vars.component) $($Vars.version) $($Vars.commit) <vsix sha256>; station WINDOWS_VM"
  if (Test-LbaDryRun) { return }
  $r = Read-LbaResultJson -Name "visual-verdict-$($Vars.version).json"
  if ([string]$r.verdict.verdict -ne $Vars.verdict) {
    throw "LBA_GATE: the signed verdict's decision is '$($r.verdict.verdict)', not the requested '$($Vars.verdict)'; it is not used"
  }
  $t = $r.verdict.target
  if ($t.component -ne $Vars.component -or $t.version -ne $Vars.version -or $t.commit -ne $Vars.commit -or $t.vsixSha256 -ne $Vars.vsixSha -or $r.verdict.station -ne 'WINDOWS_VM') {
    throw "LBA_GATE: the verdict binds $($t.component) $($t.version) $($t.commit) $($t.vsixSha256) at $($r.verdict.station), not the candidate on WINDOWS_VM"
  }
}

# A signed 'changes' or 'fail' verdict is the result of the review: the run stops after it with exit 5 (LBA_GATE), with
# no pass verification and no quorum sign-off. Returns $true under -WhatIf, where the plan ends here.
function Stop-LbaUnlessPass {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  if ($Vars.verdict -eq 'pass') { return $false }
  Add-LbaStep 'stop' "visual-verdict-$($Vars.version).json" "the signed '$($Vars.verdict)' verdict is the result; no quorum sign-off (exit 5)"
  if (Test-LbaDryRun) { return $true }
  throw "LBA_GATE: VERDICT_$($Vars.verdict.ToUpperInvariant()): the reviewer signed '$($Vars.verdict)' for $($Vars.component) $($Vars.version) (visual-verdict-$($Vars.version).json); the release stops here"
}

# Checks the collected verdict (Assert-LbaVerdictDecision), stops on a signed 'changes' or 'fail', and verifies a pass
# against the enrolled visual key (candidate verify-visual-review.mjs, which accepts only a pass).
function Test-LbaSandboxVerdict {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  Assert-LbaVerdictDecision -Vars $Vars
  if (Stop-LbaUnlessPass -Vars $Vars) { return $false }
  [void](Invoke-LbaSandbox -Name 'verify the verdict' -Describe "candidate verify-visual-review.mjs --verdict visual-verdict-$($Vars.version).json --allowlist $($Vars.allowlist) --min 1" -Vars $Vars -Script @'
Invoke-LbaNative node @('C:\src\tools\release-governance\verify-visual-review.mjs', '--verdict', ('C:\results\visual-verdict-' + $V.version + '.json'), '--allowlist', $V.allowlist, '--min', '1')
'@)
  return $true
}

# The machine quorum sign-off with C:\keys\reviewer-quorum.pem (read-only), then its verification.
function Invoke-LbaQuorumSign {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'sign the quorum' -Describe "candidate sign-release-quorum.mjs --key C:\keys\reviewer-quorum.pem --reviewer $($Vars.reviewer) --station WINDOWS_VM --quorum <attestation> --out quorum-signoff-$($Vars.version).json" -Vars $Vars -Script @'
Invoke-LbaNative node @('C:\src\reviewer-workstation\sign-release-quorum.mjs', '--key', 'C:\keys\reviewer-quorum.pem', '--reviewer', $V.reviewer, '--station', 'WINDOWS_VM', '--quorum', $V.attestation, '--out', ('C:\results\quorum-signoff-' + $V.version + '.json'))
'@)
}

function Test-LbaSandboxQuorum {
  [CmdletBinding()] param([Parameter(Mandatory)][hashtable]$Vars)
  [void](Invoke-LbaSandbox -Name 'verify the quorum' -Describe "candidate verify-quorum-signoff.mjs --attestation <attestation> --signoff quorum-signoff-$($Vars.version).json --allowlist $($Vars.allowlist)" -Vars $Vars -Script @'
$f = 'C:\results\quorum-signoff-' + $V.version + '.json'
if ($V.signoff) { $f = $V.signoff }
Invoke-LbaNative node @('C:\src\reviewer-workstation\verify-quorum-signoff.mjs', '--attestation', $V.attestation, '--signoff', $f, '--allowlist', $V.allowlist)
'@)
}

# A key folder sits outside every repository (no .git above it) and apart from the other folders of the run.
function Assert-LbaKeyDirOutsideRepos {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$KeyDir, [string[]]$Others = @())
  $norm = { param($p) ([IO.Path]::GetFullPath($p)).TrimEnd('\', '/') + '\' }
  $k = & $norm $KeyDir
  foreach ($o in $Others) {
    if (-not $o) { continue }
    $h = & $norm $o
    Assert-LbaArgument (-not ($k.StartsWith($h, [StringComparison]::OrdinalIgnoreCase) -or $h.StartsWith($k, [StringComparison]::OrdinalIgnoreCase))) "the key folder $KeyDir overlaps $o; keep the keys in their own folder"
  }
  $d = $k.TrimEnd('\')
  while ($d) {
    Assert-LbaArgument (-not (Test-Path -LiteralPath (Join-Path $d '.git'))) "the key folder $KeyDir is inside the repository $d; keys never live in a repository"
    $d = Split-Path -Parent $d
  }
}

# The key folder's ACL is exactly: protected (no inherited rule), owned by the user, and one allow FullControl rule
# (container and object inherit) for the user and one for SYSTEM. Get-LbaKeyDirAclProblem lists every difference.
function Get-LbaKeyDirAclProblem {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$UserSid)
  $want = @($UserSid, 'S-1-5-18' | Select-Object -Unique)
  $sidType = [Security.Principal.SecurityIdentifier]
  $problems = @()
  try { $acl = Get-Acl -LiteralPath $Path } catch { return @("its ACL cannot be read: $($_.Exception.Message)") }
  if (-not $acl.AreAccessRulesProtected) { $problems += 'inheritance is not disabled' }
  $owner = $acl.GetOwner($sidType)
  if (-not $owner -or $owner.Value -ne $UserSid) { $problems += "the owner is $(if ($owner) { $owner.Value } else { 'unknown' }), not $UserSid" }
  $seen = @()
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    $sid = $rule.IdentityReference.Value
    $ok = ($want -contains $sid) -and ($seen -notcontains $sid) -and
      $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and -not $rule.IsInherited -and
      $rule.FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl -and
      $rule.InheritanceFlags -eq ([Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit') -and
      $rule.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None
    if ($ok) { $seen += $sid } else { $problems += "unexpected rule: $($rule.AccessControlType) $sid $($rule.FileSystemRights) ($($rule.InheritanceFlags); $($rule.PropagationFlags); inherited $($rule.IsInherited))" }
  }
  foreach ($sid in $want) { if ($seen -notcontains $sid) { $problems += "no allow FullControl rule for $sid" } }
  return $problems
}

function Assert-LbaKeyDirAcl {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Path, [string]$UserSid = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
  $problems = @(Get-LbaKeyDirAclProblem -Path $Path -UserSid $UserSid)
  if ($problems.Count) { throw "LBA_HOST: the ACL of the key folder $Path is not owner-only: $($problems -join '; ')" }
}

# Replaces the key folder's ACL with the owner-only one, whatever it held before (explicit rules for other users
# included), then re-reads and verifies it. The access rules are written first, so the user holds the right to take
# ownership when the owner is written.
function Protect-LbaKeyDir {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Path, [string]$UserSid = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
  $dir = Get-Item -LiteralPath $Path -Force
  if (-not $dir.PSIsContainer) { throw "LBA_HOST: the key folder $Path is not a folder" }
  $null = Get-Acl -LiteralPath $Path # loads the access-control assembly on PowerShell 7
  $extensions = 'System.IO.FileSystemAclExtensions' -as [type]
  $apply = {
    param($sec)
    if ($extensions) { $extensions::SetAccessControl([IO.DirectoryInfo]$dir, [Security.AccessControl.DirectorySecurity]$sec) } else { $dir.SetAccessControl($sec) }
  }
  try {
    $access = New-Object Security.AccessControl.DirectorySecurity
    $access.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($UserSid, 'S-1-5-18' | Select-Object -Unique)) {
      $access.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),
        [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
        [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
    }
    & $apply $access
    $owner = New-Object Security.AccessControl.DirectorySecurity
    $owner.SetOwner((New-Object Security.Principal.SecurityIdentifier($UserSid)))
    & $apply $owner
  } catch { throw "LBA_HOST: the ACL of the key folder $Path could not be set: $($_.Exception.Message)" }
  Assert-LbaKeyDirAcl -Path $Path -UserSid $UserSid
}

# Reads a JSON file the Sandbox wrote into the results folder.
function Read-LbaResultJson {
  [CmdletBinding()] param([Parameter(Mandatory)][string]$Name)
  if (Test-LbaDryRun) { return $null }
  $p = Join-Path $script:Station.Results $Name
  if (-not (Test-Path -LiteralPath $p)) { throw "LBA_GUEST: the Sandbox wrote no $Name" }
  try { return (Get-Content -Raw -LiteralPath $p | ConvertFrom-Json) } catch { throw "LBA_GUEST: $Name is not JSON: $($_.Exception.Message)" }
}

function Get-LbaStation { return $script:Station }

Export-ModuleMember -Function Start-LbaPlan, Test-LbaDryRun, Add-LbaStep, Get-LbaPlan, Write-LbaPlan, Invoke-LbaMain, Assert-LbaArgument,
  Get-LbaHostSha256, Invoke-LbaHost, Assert-LbaToolingMatchesCandidate, ConvertTo-LbaArgumentString,
  Get-LbaWsbCommand, Assert-LbaNoNetwork, New-LbaWsbConfig, Assert-LbaNotKeyFile, Assert-LbaNoPrivateKey, Resolve-LbaKit, Get-LbaStationMaps,
  Enter-LbaSandboxLock, Exit-LbaSandboxLock, Start-LbaSandbox, Stop-LbaSandbox, Connect-LbaSandbox, Invoke-LbaSandbox, Wait-LbaSandboxStep, Wait-LbaSandboxLog,
  Use-LbaStation, Invoke-LbaStation, Read-LbaResultJson, Get-LbaStation, Assert-LbaLbabusPin, Get-LbaLbabusSourcePin, Invoke-LbaBootstrap, Invoke-LbaStagePlan, Invoke-LbaInstall,
  Assert-LbaStagedFrame, Assert-LbaKeyDirOutsideRepos, Get-LbaKeyDirAclProblem, Assert-LbaKeyDirAcl, Protect-LbaKeyDir, Write-LbaControlFile, Invoke-LbaStageVsix, Invoke-LbaGuard, Invoke-LbaConfigureVisual,
  Set-LbaSandboxTarget, Invoke-LbaUiVerdict, Invoke-LbaCliVerdict, Wait-LbaManualVerdict, Save-LbaSandboxVerdict, Assert-LbaVerdictDecision, Stop-LbaUnlessPass, Test-LbaSandboxVerdict, Invoke-LbaQuorumSign, Test-LbaSandboxQuorum
