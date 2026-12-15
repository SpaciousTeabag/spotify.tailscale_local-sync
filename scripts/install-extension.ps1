<#
.SYNOPSIS
  Copies the Tailscale Local Sync extension into Spicetify and applies it.

.DESCRIPTION
  The extension is a single file, so installation is a copy plus a Spicetify
  config entry. This script appends "local-sync.js" to the existing extension
  list instead of overwriting it, then runs `spicetify apply` unless -NoApply
  is passed (apply requires Spotify to be closed).

.EXAMPLE
  ./scripts/install-extension.ps1

.EXAMPLE
  ./scripts/install-extension.ps1 -NoApply
#>
[CmdletBinding()]
param(
    [switch]$NoApply
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repoRoot 'extension\local-sync.js'
$extensionsDir = Join-Path $env:APPDATA 'spicetify\Extensions'
$configPath = Join-Path $env:APPDATA 'spicetify\config-xpui.ini'
$extensionName = 'local-sync.js'

if (-not (Test-Path $source)) {
    throw "Extension file not found: $source"
}
if (-not (Test-Path $extensionsDir)) {
    throw "Spicetify is not installed for this user (missing $extensionsDir). Install Spicetify first."
}

Copy-Item -Path $source -Destination (Join-Path $extensionsDir $extensionName) -Force
Write-Host "Copied $extensionName -> $extensionsDir"

# Register the extension without clobbering any already configured ones.
if (Test-Path $configPath) {
    $lines = Get-Content -Path $configPath
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*extensions\s*=\s*(.*)$') {
            $current = $matches[1].Trim()
            $entries = @($current -split '\|' | Where-Object { $_ -ne '' })
            if ($entries -notcontains $extensionName) {
                $entries += $extensionName
                $lines[$i] = "extensions            = $($entries -join '|')"
                Write-Host "Registered extension in config-xpui.ini: $($entries -join '|')"
            } else {
                Write-Host 'Extension already registered in config-xpui.ini'
            }
            $found = $true
            break
        }
    }
    if (-not $found) {
        Write-Warning 'Could not find an "extensions" line in config-xpui.ini; add it manually.'
    }
    Set-Content -Path $configPath -Value $lines -Encoding utf8
} else {
    Write-Warning "config-xpui.ini not found at $configPath"
}

if ($NoApply) {
    Write-Host ''
    Write-Host 'Skipping `spicetify apply`. Close Spotify, then run: spicetify apply'
    exit 0
}

$spotify = Get-Process -Name Spotify -ErrorAction SilentlyContinue
if ($spotify) {
    Write-Warning 'Spotify is running. Close it, then run: spicetify apply'
    exit 0
}

Write-Host 'Running spicetify apply...'
& spicetify apply
if ($LASTEXITCODE -ne 0) {
    throw "spicetify apply failed with exit code $LASTEXITCODE"
}
Write-Host 'Done. Open Spotify and look for the Local Sync button in the top bar.'
