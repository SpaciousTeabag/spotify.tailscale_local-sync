<#
.SYNOPSIS
  Puts a "Tailscale Local Sync" shortcut on your Desktop.

.DESCRIPTION
  The shortcut runs `Start Local Sync.cmd` in the project folder, which starts the
  helper daemon and opens the control panel. Run this script once; it writes only
  to your own Desktop.

.EXAMPLE
  ./scripts/create-shortcut.ps1
#>
[CmdletBinding()]
param(
    [string]$Name = 'Tailscale Local Sync'
)

$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$target = Join-Path $projectRoot 'Start Local Sync.cmd'
if (-not (Test-Path $target)) {
    throw "Launcher not found: $target"
}

$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop -or -not (Test-Path $desktop)) {
    throw 'Could not locate your Desktop folder.'
}

$linkPath = Join-Path $desktop "$Name.lnk"
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($linkPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = 'Start the Tailscale Local Sync daemon and open its control panel'
$shortcut.IconLocation = 'shell32.dll,235'
$shortcut.WindowStyle = 7
$shortcut.Save()

Write-Host "Shortcut created: $linkPath"
Write-Host 'Double-click it to start hosting. Leave its window open while you listen.'
