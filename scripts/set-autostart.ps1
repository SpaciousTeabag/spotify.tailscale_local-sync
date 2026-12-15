<#
.SYNOPSIS
  Adds or removes the "start Tailscale Local Sync at sign-in" shortcut.

.DESCRIPTION
  Creates a shortcut in your Startup folder that runs the hidden launcher
  (scripts/start-background.vbs), so the daemon is already up when Spotify opens.
  Only writes inside your own profile; no admin needed.

.EXAMPLE
  ./scripts/set-autostart.ps1 -Enabled true
  ./scripts/set-autostart.ps1 -Enabled false
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Enabled,
    [string]$ProjectRoot = ''
)

$ErrorActionPreference = 'Stop'

$wantEnabled = $Enabled -match '^(1|true|yes|on)$'
if (-not $ProjectRoot) {
    $ProjectRoot = Split-Path -Parent $PSScriptRoot
}
$vbs = Join-Path $ProjectRoot 'scripts\start-background.vbs'
$startup = [Environment]::GetFolderPath('Startup')
$linkPath = Join-Path $startup 'Tailscale Local Sync.lnk'

if (-not $wantEnabled) {
    if (Test-Path $linkPath) {
        Remove-Item $linkPath -Force
        Write-Host "Removed autostart shortcut: $linkPath"
    } else {
        Write-Host 'No autostart shortcut to remove.'
    }
    exit 0
}

if (-not (Test-Path $vbs)) {
    throw "Hidden launcher not found: $vbs"
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($linkPath)
$shortcut.TargetPath = (Join-Path $env:WINDIR 'System32\wscript.exe')
$shortcut.Arguments = '"' + $vbs + '"'
$shortcut.WorkingDirectory = $ProjectRoot
$shortcut.WindowStyle = 7
$shortcut.Description = 'Start Tailscale Local Sync in the background at sign-in'
$shortcut.Save()

Write-Host "Created autostart shortcut: $linkPath"
Write-Host 'It runs the hidden launcher, so no console window appears.'
