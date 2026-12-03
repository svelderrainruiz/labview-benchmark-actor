# screenshot.ps1 -- runs INSIDE the Windows Sandbox, as the logged-on user (ExistingLogin). Saves the Sandbox desktop
# (only the Sandbox's own screen; the host desktop is never captured) as a PNG and prints SCREENSHOT=<path> <sha256>.
#   powershell -File C:\lba-run\in-sandbox\screenshot.ps1 -Path C:\results\shots\tc-00.png
# Dot-source it without -Path to get Save-LbaScreenshot.
param([string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
function Save-LbaScreenshot {
  param([Parameter(Mandatory)][string]$Path)
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $g.Dispose(); $bmp.Dispose() }
  $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
  Write-Output "SCREENSHOT=$Path $h"
}
if ($Path) { Save-LbaScreenshot -Path $Path }
