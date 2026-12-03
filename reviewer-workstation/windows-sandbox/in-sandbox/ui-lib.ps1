# ui-lib.ps1 -- dot-sourced INSIDE the Windows Sandbox by ui-verdict.ps1 and ui-command.ps1 (the logged-on user, after
# wsb connect). Starts VS Code with a quiet workbench, brings it to the front and drives the command palette with
# SendKeys. The caller defines $ShotDir; Shot numbers its screenshots there.
. (Join-Path $PSScriptRoot 'screenshot.ps1')
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LbaWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, int flags, IntPtr extra);
}
'@
$script:shot = 0
function Shot([string]$label) { $script:shot += 1; Save-LbaScreenshot -Path (Join-Path $ShotDir ('{0:D2}-{1}.png' -f $script:shot, $label)) }
function Send([string]$keys, [int]$pauseMs = 400) { [System.Windows.Forms.SendKeys]::SendWait($keys); Start-Sleep -Milliseconds $pauseMs }
# SendKeys treats + ^ % ~ ( ) { } [ ] as syntax; brace each so text arrives literally.
function Escape-Keys([string]$text) { return ([regex]::Replace($text, '[+^%~(){}\[\]]', { param($m) '{' + $m.Value + '}' })) }
function Get-CodeWindow { return @(Get-Process -Name Code -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1) }
function Focus-Code {
  $p = Get-CodeWindow
  if ($p.Count -eq 0) { return $false }
  # An ALT tap lets this process move the foreground window (the foreground lock ignores a process without input).
  [LbaWin]::keybd_event(0x12, 0, 0, [IntPtr]::Zero); [LbaWin]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)
  [void][LbaWin]::ShowWindow($p[0].MainWindowHandle, 3)
  [void][LbaWin]::SetForegroundWindow($p[0].MainWindowHandle)
  Start-Sleep -Milliseconds 300
  # Any window of a Code process counts: the workbench can own more than one top-level window.
  [uint32]$fgPid = 0
  [void][LbaWin]::GetWindowThreadProcessId([LbaWin]::GetForegroundWindow(), [ref]$fgPid)
  return (@(Get-Process -Name Code -ErrorAction SilentlyContinue | Where-Object { $_.Id -eq $fgPid }).Count -gt 0)
}
# A fresh profile opens a "Welcome to VS Code / Sign in to use GitHub Copilot" modal that swallows the keystrokes
# (measured: 2 of 2 attempts lost in AT5 run 2). These user settings keep the offline workbench free of it; -Extra adds
# settings (e.g. the bus peer for TC-04/05). A key already set is kept.
function Set-QuietWorkbench {
  param([hashtable]$Extra = @{})
  $dir = Join-Path $env:APPDATA 'Code\User'
  $path = Join-Path $dir 'settings.json'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $s = [ordered]@{}
  if (Test-Path -LiteralPath $path) {
    try { $o = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json; foreach ($p in $o.PSObject.Properties) { $s[$p.Name] = $p.Value } }
    catch { Write-Output "settings.json is not plain JSON; leaving it unchanged ($($_.Exception.Message))"; return }
  }
  $quiet = [ordered]@{ 'chat.disableAIFeatures' = $true; 'workbench.startupEditor' = 'none'; 'workbench.welcomePage.walkthroughs.openOnInstall' = $false;
    'workbench.tips.enabled' = $false; 'update.mode' = 'none'; 'extensions.ignoreRecommendations' = $true; 'telemetry.telemetryLevel' = 'off';
    'security.workspace.trust.enabled' = $false }
  foreach ($k in $Extra.Keys) { $quiet[$k] = $Extra[$k] }
  foreach ($k in $quiet.Keys) { if (-not $s.Contains($k)) { $s[$k] = $quiet[$k] } }
  [IO.File]::WriteAllText($path, (ConvertTo-Json -InputObject $s -Depth 8), (New-Object Text.UTF8Encoding($false)))
}
# Starts VS Code (on -Folder when given) unless a window is open, waits for it to come to the front and lets the
# workbench restore; Escape then closes a leftover onboarding dialog (never sent once a toast matters).
function Start-Code {
  param([string]$Code = 'C:\Program Files\Microsoft VS Code\Code.exe', [string]$Folder, [int]$TimeoutSec = 120)
  $t0 = Get-Date
  if ((Get-CodeWindow).Count -eq 0) {
    Set-QuietWorkbench
    $a = @('--new-window', '--disable-workspace-trust')
    if ($Folder) { $a += ('"' + $Folder + '"') }
    Start-Process -FilePath $Code -ArgumentList $a | Out-Null
  }
  while (-not (Focus-Code)) {
    if (((Get-Date) - $t0).TotalSeconds -gt $TimeoutSec) { Shot 'no-window'; throw 'VS Code did not open a window' }
    Start-Sleep -Seconds 1
  }
  # The extension activates on startup; give the workbench time to restore before typing.
  Start-Sleep -Seconds 8
  if (Focus-Code) { Send '{ESC}' 500 }
}
function Run-Command([string]$title) {
  if (-not (Focus-Code)) { throw 'VS Code is not the foreground window' }
  Send '^+p' 900
  Send (Escape-Keys $title) 900
  Send '{ENTER}' 900
}
# The extension signs the button the keystrokes reached. The decision must be the one the caller asked for: on a mismatch
# both copies (the handoff verdict and -Out) are deleted and the attempt fails, so the driver's CLI fallback signs the
# requested decision and a misplaced Tab never leaves a signed record of another decision.
function Confirm-UiVerdict {
  param([Parameter(Mandatory)][string]$VerdictFile, [Parameter(Mandatory)][string]$Out, [Parameter(Mandatory)][string]$Label)
  $want = @{ 'Pass' = 'pass'; 'Request changes' = 'changes'; 'Fail' = 'fail' }[$Label]
  if (-not $want) { throw "UI_VERDICT_MISMATCH: '$Label' is not a verdict button" }
  $got = [string](Get-Content -Raw -LiteralPath $VerdictFile | ConvertFrom-Json).verdict.verdict
  if ($got -ne $want) {
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $VerdictFile
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $Out
    $left = @(@($VerdictFile, $Out) | Where-Object { Test-Path -LiteralPath $_ })
    throw "UI_VERDICT_MISMATCH: the extension signed '$got', not the requested '$Label' ($want); deleted the record (left: $($left -join ', '))"
  }
}
