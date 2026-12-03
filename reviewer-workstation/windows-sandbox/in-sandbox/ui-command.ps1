# ui-command.ps1 -- runs INSIDE the Windows Sandbox as the logged-on user (ExistingLogin, after wsb connect). Runs one
# command from the VS Code command palette (VS Code opens on -Folder when it is not running yet), optionally answers
# its input box with -Text, waits -WaitSec and saves a screenshot of the Sandbox desktop as -ShotDir\NN-<Label>.png.
#   powershell -File C:\lba-run\in-sandbox\ui-command.ps1 -Title 'LabVIEW Benchmark Actor: Open Benchmark Viewer' -Label tc-06 -ShotDir C:\results\tc
param(
  [Parameter(Mandatory)][string]$Title,
  [Parameter(Mandatory)][string]$Label,
  [string]$Text,
  [int]$WaitSec = 5,
  [string]$Folder,
  [string]$ShotDir = 'C:\results\tc',
  [string]$Code = 'C:\Program Files\Microsoft VS Code\Code.exe'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'ui-lib.ps1')
$script:shot = @(Get-ChildItem -LiteralPath $ShotDir -Filter '*.png' -ErrorAction SilentlyContinue).Count
Start-Code -Code $Code -Folder $Folder
Run-Command $Title
if ($PSBoundParameters.ContainsKey('Text')) {
  Start-Sleep -Seconds 1
  Send (Escape-Keys $Text) 500
  Send '{ENTER}' 500
}
Start-Sleep -Seconds $WaitSec
Shot $Label
exit 0
