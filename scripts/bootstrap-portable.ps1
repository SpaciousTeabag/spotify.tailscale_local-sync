<#
.SYNOPSIS
  Pulls Tailscale Local Sync from GitHub and builds the portable package in the current directory.

.DESCRIPTION
  Works on a fresh Windows peer machine with no git, Node or pnpm installed:
  1. downloads the selected GitHub branch archive into a build folder
  2. downloads Node.js win-x64 (cached) and uses its npm to install dependencies
  3. runs scripts\make-portable.ps1
  4. copies the portable folder and zip into -OutDir (default: the directory this script was run from)
  Re-running updates the code and rebuilds while keeping tailscale-local-sync-portable\config.json and its .cache.

.PARAMETER Repo
  GitHub owner/name. Default: SpaciousTeabag/spotify.tailscale_local-sync

.PARAMETER Branch
  Git branch or tag to pull. Default: main

.PARAMETER OutDir
  Directory for the finished portable folder and zip. Default: current working directory.

.PARAMETER WorkDir
  Scratch folder for the source checkout and build. Default: %TEMP%\tailscale-local-sync-build

.PARAMETER NodeVersion
  Node.js version to download for the build and bundled runtime. Default: v22.24.0

.PARAMETER Launch
  Start "Start Local Sync.cmd" from the new portable folder after building.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\bootstrap-portable.ps1

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\bootstrap-portable.ps1 -Branch feat/peer-bootstrap -Launch
#>
[CmdletBinding()]
param(
    [string]$Repo = 'SpaciousTeabag/spotify.tailscale_local-sync',
    [string]$Branch = 'main',
    [string]$OutDir = (Get-Location).Path,
    [string]$WorkDir = (Join-Path ([System.IO.Path]::GetTempPath()) 'tailscale-local-sync-build'),
    [string]$NodeVersion = 'v22.24.0',
    [switch]$Launch
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
    # Newer runtimes may already default to a modern TLS stack.
}

function Download-File {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    $parent = Split-Path -Parent $Destination
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $partial = "$Destination.partial"
    if (Test-Path $partial) { Remove-Item -Force $partial }
    $curl = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
    if ($curl) {
        & curl.exe -fL --retry 3 --retry-delay 2 -o $partial $Url
        if ($LASTEXITCODE -ne 0) { throw "Download failed ($LASTEXITCODE): $Url" }
    } else {
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $partial
    }
    Move-Item -Force -Path $partial -Destination $Destination
}

$OutDir = [System.IO.Path]::GetFullPath($OutDir)
$WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
if ($OutDir -eq $WorkDir -or $OutDir.StartsWith($WorkDir + [System.IO.Path]::DirectorySeparatorChar)) {
    throw "-OutDir must not be the same as or inside -WorkDir ($WorkDir)."
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outPortable = Join-Path $OutDir 'tailscale-local-sync-portable'
$outZip = Join-Path $OutDir 'tailscale-local-sync-portable.zip'

# Preserve the running portable copy's config and cache across rebuilds.
$preserve = Join-Path ([System.IO.Path]::GetTempPath()) ("local-sync-preserve-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $preserve | Out-Null
$hadConfig = Test-Path (Join-Path $outPortable 'config.json')
$hadPortableCache = Test-Path (Join-Path $outPortable '.cache')
$hadDownloads = Test-Path (Join-Path $WorkDir '.cache\downloads')
if ($hadConfig) {
    Copy-Item -Force (Join-Path $outPortable 'config.json') (Join-Path $preserve 'config.json')
}
if ($hadPortableCache) {
    Copy-Item -Recurse -Force (Join-Path $outPortable '.cache') (Join-Path $preserve 'portable-cache')
}
if ($hadDownloads) {
    Copy-Item -Recurse -Force (Join-Path $WorkDir '.cache\downloads') (Join-Path $preserve 'downloads')
}

$workMarker = Join-Path $WorkDir '.local-sync-bootstrap'
if (Test-Path $WorkDir) {
    $existing = @(Get-ChildItem -Force -Path $WorkDir)
    if ($existing.Count -gt 0 -and -not (Test-Path $workMarker)) {
        throw "Refusing to overwrite non-bootstrap work folder $WorkDir. Choose another -WorkDir."
    }
    Remove-Item -Recurse -Force $WorkDir
}
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("local-sync-repo-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
try {
    $archive = Join-Path $tmpRoot 'repo.zip'
    $ref = $Branch.Replace(' ', '%20')
    $url = "https://github.com/$Repo/archive/refs/heads/$ref.zip"
    Write-Host "Downloading $Repo ($Branch) ..."
    Download-File -Url $url -Destination $archive
    $extract = Join-Path $tmpRoot 'repo'
    Expand-Archive -Path $archive -DestinationPath $extract -Force
    $src = Get-ChildItem -Directory -Path $extract | Select-Object -First 1
    if (-not $src) { throw 'Downloaded repository archive did not contain a source folder.' }
    Get-ChildItem -Force -Path $src.FullName | ForEach-Object {
        Copy-Item -Recurse -Force $_.FullName (Join-Path $WorkDir $_.Name)
    }
    Set-Content -Path $workMarker -Value "repo=$Repo`nbranch=$Branch" -Encoding ascii
} finally {
    if (Test-Path $tmpRoot) { Remove-Item -Recurse -Force $tmpRoot }
}

$downloads = Join-Path $WorkDir '.cache\downloads'
New-Item -ItemType Directory -Force -Path $downloads | Out-Null
if ($hadDownloads) {
    Copy-Item -Force -Recurse (Join-Path $preserve 'downloads\*') $downloads
}

$nodeZip = Join-Path $downloads "node-$NodeVersion-win-x64.zip"
if (-not (Test-Path $nodeZip)) {
    Write-Host "Downloading Node $NodeVersion ..."
    Download-File -Url "https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-win-x64.zip" -Destination $nodeZip
}

$nodeRoot = Join-Path $WorkDir '.cache\bootstrap-node'
if (Test-Path $nodeRoot) { Remove-Item -Recurse -Force $nodeRoot }
New-Item -ItemType Directory -Force -Path $nodeRoot | Out-Null
Write-Host "Extracting Node $NodeVersion ..."
Expand-Archive -Path $nodeZip -DestinationPath $nodeRoot -Force
$nodeDir = Join-Path $nodeRoot "node-$NodeVersion-win-x64"
$nodeExe = Join-Path $nodeDir 'node.exe'
$npmCmd = Join-Path $nodeDir 'npm.cmd'
if (-not (Test-Path $nodeExe)) { throw "node.exe was not found after extracting $nodeZip" }
if (-not (Test-Path $npmCmd)) { throw "npm.cmd was not found after extracting $nodeZip" }
$env:Path = "$nodeDir;$env:Path"

Push-Location $WorkDir
try {
    $npmCache = Join-Path $WorkDir '.cache\npm-cache'
    New-Item -ItemType Directory -Force -Path $npmCache | Out-Null
    Write-Host 'Installing dependencies (npm) ...'
    & $npmCmd install --omit=dev --no-audit --no-fund --no-package-lock --cache $npmCache
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }

    Write-Host 'Building the portable package ...'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $WorkDir 'scripts\make-portable.ps1') -Version $NodeVersion
    if ($LASTEXITCODE -ne 0) { throw "make-portable.ps1 failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$builtPortable = Join-Path $WorkDir 'dist\portable'
$builtZip = Join-Path $WorkDir 'dist\tailscale-local-sync-portable.zip'
if (-not (Test-Path $builtPortable)) { throw "Portable build folder missing: $builtPortable" }
if (-not (Test-Path $builtZip)) { throw "Portable zip missing: $builtZip" }

if (Test-Path $outPortable) { Remove-Item -Recurse -Force $outPortable }
Copy-Item -Recurse -Force $builtPortable $outPortable
Copy-Item -Force $builtZip $outZip

if ($hadConfig) {
    Copy-Item -Force (Join-Path $preserve 'config.json') (Join-Path $outPortable 'config.json')
}
if ($hadPortableCache) {
    New-Item -ItemType Directory -Force -Path (Join-Path $outPortable '.cache') | Out-Null
    Copy-Item -Force -Recurse (Join-Path $preserve 'portable-cache\*') (Join-Path $outPortable '.cache')
}
Remove-Item -Recurse -Force $preserve

Write-Host ''
Write-Host "Portable folder: $outPortable"
Write-Host "Portable zip:    $outZip"
Write-Host "Run it:          $(Join-Path $outPortable 'Start Local Sync.cmd')"
if ($Launch) {
    Start-Process -FilePath (Join-Path $outPortable 'Start Local Sync.cmd')
}
