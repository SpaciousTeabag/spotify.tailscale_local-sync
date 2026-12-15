<#
.SYNOPSIS
  Builds the portable, self-contained package you can hand to another machine.

.DESCRIPTION
  1. finds/downloads the Node.js LTS win-x64 zip (cached under .cache/downloads)
  2. builds dist/portable via scripts/make-portable.mjs (flattens node_modules)
  3. copies node.exe + its LICENSE into dist/portable/runtime
  4. zips everything to dist/tailscale-local-sync-portable.zip

.EXAMPLE
  ./scripts/make-portable.ps1

.EXAMPLE
  ./scripts/make-portable.ps1 -Version v22.24.0
#>
[CmdletBinding()]
param(
    [string]$Version = 'v22.24.0',
    [string]$Output = 'dist/portable',
    [string]$ZipPath = 'dist/tailscale-local-sync-portable.zip'
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot

$downloads = Join-Path $projectRoot '.cache\downloads'
New-Item -ItemType Directory -Force -Path $downloads | Out-Null

$zipName = "node-$Version-win-x64.zip"
$zipFile = Join-Path $downloads $zipName
if (-not (Test-Path $zipFile)) {
    $url = "https://nodejs.org/dist/$Version/$zipName"
    Write-Host "Downloading $url ..."
    # Node's fetch is used instead of Invoke-WebRequest: the latter can fail with
    # "Authentication failed" on machines where TLS interop for .NET is restricted.
    & node scripts/download-file.mjs $url $zipFile
    if ($LASTEXITCODE -ne 0) { throw "download failed with exit code $LASTEXITCODE" }
} else {
    Write-Host "Using cached $zipFile"
}

Write-Host "Building app files ($Output) ..."
& node scripts/make-portable.mjs $Output
if ($LASTEXITCODE -ne 0) { throw "make-portable.mjs failed with exit code $LASTEXITCODE" }

$target = Join-Path $projectRoot $Output
$runtime = Join-Path $target 'runtime'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null

Write-Host "Extracting Node runtime ($Version) ..."
$temp = Join-Path $projectRoot '.cache\node-extract'
if (Test-Path $temp) { Remove-Item $temp -Recurse -Force }
Expand-Archive -Path $zipFile -DestinationPath $temp -Force
$extracted = Join-Path $temp "node-$Version-win-x64"
Copy-Item (Join-Path $extracted 'node.exe') (Join-Path $runtime 'node.exe') -Force
if (Test-Path (Join-Path $extracted 'LICENSE')) {
    Copy-Item (Join-Path $extracted 'LICENSE') (Join-Path $runtime 'LICENSE') -Force
}
Set-Content -Path (Join-Path $runtime 'VERSION.txt') -Value $Version -Encoding utf8
Remove-Item $temp -Recurse -Force

$nodeSize = [Math]::Round((Get-Item (Join-Path $runtime 'node.exe')).Length / 1MB, 1)
Write-Host "Bundled node.exe: $nodeSize MB"

$zipFull = Join-Path $projectRoot $ZipPath
$zipDir = Split-Path -Parent $zipFull
New-Item -ItemType Directory -Force -Path $zipDir | Out-Null
if (Test-Path $zipFull) { Remove-Item $zipFull -Force }

Write-Host 'Zipping ...'
Compress-Archive -Path (Join-Path $target '*') -DestinationPath $zipFull -CompressionLevel Optimal

$zipSize = [Math]::Round((Get-Item $zipFull).Length / 1MB, 1)
Write-Host ''
Write-Host "Portable package: $zipFull ($zipSize MB)"
Write-Host 'Hand that zip to the other machine: unzip, then double-click "Start Local Sync.cmd".'
