# ui-verdict.ps1 -- runs INSIDE the Windows Sandbox as the logged-on user (ExistingLogin, after wsb connect). Drives
# "LabVIEW Benchmark Actor: Render Reviewer Verdict" in VS Code with SendKeys: the command palette, the verdict
# notification (focused with "Notifications: Focus Notification Toast") and the notes input box. Succeeds only when the
# extension wrote handoff\verdicts\<component>-<version>.json within -TimeoutSec with the -Verdict decision, and copies
# it to -Out; a record of another decision is deleted and the script fails (Confirm-UiVerdict in ui-lib.ps1).
# Prints UI_VERDICT_MS=<elapsed> and saves a screenshot after each stage under -ShotDir.
#   powershell -File C:\lba-run\in-sandbox\ui-verdict.ps1 -Version 2.0.0 -NotesFile C:\in\verdict-notes.txt -Out C:\results\visual-verdict-2.0.0.json
param(
  [Parameter(Mandatory)][string]$Version,
  [string]$Component = 'extension',
  [ValidateSet('Pass', 'Request changes', 'Fail')][string]$Verdict = 'Pass',
  [string]$NotesFile,
  [int]$TimeoutSec = 120,
  [Parameter(Mandatory)][string]$Out,
  [string]$ShotDir = 'C:\results\ui',
  [string]$Code = 'C:\Program Files\Microsoft VS Code\Code.exe'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'ui-lib.ps1')
$started = Get-Date
$handoff = Join-Path $env:APPDATA 'Code\User\globalStorage\svelderrainruiz.labview-benchmark-actor\handoff'
$verdictFile = Join-Path $handoff "verdicts\$Component-$Version.json"
function Remaining { return $TimeoutSec - ((Get-Date) - $started).TotalSeconds }

if (Test-Path -LiteralPath $verdictFile) { throw "$verdictFile already exists; the configure step clears a stale verdict" }
$notes = ''
if ($NotesFile) { $notes = ((Get-Content -Raw -LiteralPath $NotesFile) -split "\r?\n" | Where-Object { $_.Trim() }) -join ' | ' }

Start-Code -Code $Code -TimeoutSec $TimeoutSec
Shot 'ready'
Run-Command 'LabVIEW Benchmark Actor: Render Reviewer Verdict'
Start-Sleep -Seconds 2
Shot 'notification'
Run-Command 'Notifications: Focus Notification Toast'
# In the focused toast the buttons follow the message; Tab moves through them in order Pass, Request changes, Fail.
$tabs = @{ 'Pass' = 1; 'Request changes' = 2; 'Fail' = 3 }[$Verdict]
for ($i = 0; $i -lt $tabs; $i++) { Send '{TAB}' 300 }
Shot 'button'
Send '{ENTER}' 1200
Shot 'notes'
Send (Escape-Keys $notes) 500
Send '{ENTER}' 500
while (-not (Test-Path -LiteralPath $verdictFile)) {
  if ((Remaining) -lt 0) { Shot 'timeout'; throw "no verdict at $verdictFile within $TimeoutSec s" }
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Milliseconds 500
Shot 'signed'
$ms = [int]((Get-Date) - $started).TotalMilliseconds
Confirm-UiVerdict -VerdictFile $verdictFile -Out $Out -Label $Verdict
Copy-Item -LiteralPath $verdictFile -Destination $Out -Force
$v = Get-Content -Raw -LiteralPath $Out | ConvertFrom-Json
Write-Output "UI_VERDICT_MS=$ms"
Write-Output "UI_VERDICT=$($v.verdict.verdict) station=$($v.verdict.station)"
exit 0
