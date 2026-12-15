<#
.SYNOPSIS
  Prints everything needed to work out why a guest cannot connect.

.DESCRIPTION
  Run this ON THE HOST (the machine with the music). It prints the config, the
  daemon's local health, which ports are listening, and the Tailscale Serve state.
  No admin needed for the first half; `tailscale serve status` may ask for it.

.EXAMPLE
  ./scripts/diagnose.ps1
#>
[CmdletBinding()]
param(
    [int]$Port = 47821
)

$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    Write-Host '== config.json ==' -ForegroundColor Cyan
    $config = $null
    if (Test-Path 'config.json') {
        Get-Content 'config.json'
        try { $config = Get-Content 'config.json' -Raw | ConvertFrom-Json } catch { Write-Host '  (could not parse)' }
    } else {
        Write-Host '  missing (the daemon creates one on first run)'
    }

    $daemonPort = if ($config -and $config.port) { [int]$config.port } else { $Port }
    $servePort = if ($config -and $config.servePort) { [int]$config.servePort } else { 8443 }
    $bind = if ($config -and $config.bind) { $config.bind } else { '127.0.0.1' }

    Write-Host ''
    Write-Host "== daemon on 127.0.0.1:$daemonPort ==" -ForegroundColor Cyan
    try {
        $health = Invoke-WebRequest "http://127.0.0.1:$daemonPort/health" -UseBasicParsing -TimeoutSec 4
        $h = $health.Content | ConvertFrom-Json
        Write-Host "  reachable: v$($h.version) node=$($h.nodeName) tracks=$($h.library.tracks) bind=$bind"
        Write-Host "  session:   hostConnected=$($h.session.hostConnected) guests=$($h.session.guests)"
        Write-Host "  guestUrl:  $($h.guestUrl)"
        Write-Host "  extension: ui=$($h.extension.ui) mounted=$($h.extension.mounted) mode=$($h.extension.mode)"
    } catch {
        Write-Host "  NOT reachable: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host '  -> start the app (Desktop shortcut / Start Local Sync.cmd) and try again'
    }

    Write-Host ''
    Write-Host '== listening ports ==' -ForegroundColor Cyan
    $listeners = netstat -ano | Select-String 'LISTENING' | Select-String ":$daemonPort\s|:$servePort\s"
    if ($listeners) { $listeners | ForEach-Object { Write-Host "  $_" } } else { Write-Host "  nothing on $daemonPort or $servePort" }

    if ($servePort -eq $daemonPort) {
        Write-Host ''
        Write-Host "  PROBLEM: daemon port and serve port are both $daemonPort." -ForegroundColor Red
        Write-Host '  Serve terminates TLS and forwards to the daemon, so they need different ports (e.g. 47821 and 8443).'
    }

    Write-Host ''
    Write-Host '== tailscale serve status ==' -ForegroundColor Cyan
    & tailscale serve status 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) {
        Write-Host '  -> if this said access denied, re-run this script in an elevated PowerShell' -ForegroundColor Yellow
    }

    Write-Host ''
    Write-Host '== can this shell write to your profile? ==' -ForegroundColor Cyan
    $probe = Join-Path $env:APPDATA 'spicetify\.diagnose-probe'
    try {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $probe) | Out-Null
        Set-Content -Path $probe -Value 'probe' -Encoding ascii
        Remove-Item $probe -Force
        Write-Host '  yes — installing the extension from here would work'
    } catch {
        Write-Host "  NO — $($_.Exception.Message)" -ForegroundColor Red
        Write-Host '  A restricted process (sandboxed terminal, service, another user) cannot install extensions.'
        Write-Host '  Start Local Sync by double-clicking Start Local Sync.cmd in Explorer.'
    }
    Write-Host '  note: the daemon checks the same thing itself and shows "This daemon cannot write to your profile".'

    Write-Host ''
    Write-Host '== expected guest link ==' -ForegroundColor Cyan
    $hostName = if ($config -and $config.publicHost) { $config.publicHost } else { "this-pc.your-tailnet.ts.net" }
    Write-Host "  https://$hostName`:$servePort"
} finally {
    Pop-Location
}
