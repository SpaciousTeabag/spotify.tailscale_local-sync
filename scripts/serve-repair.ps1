<#
.SYNOPSIS
  Re-registers the Tailscale Serve mapping for the daemon.

.DESCRIPTION
  This is what the panel's "Re-run Tailscale Serve" button runs. It only touches
  Serve — no firewall changes, no Spicetify, nothing else. Useful after Tailscale
  updates, a reinstall, `tailscale serve reset`, or logging the node out and in,
  all of which drop the mapping.

.EXAMPLE
  ./scripts/serve-repair.ps1
  ./scripts/serve-repair.ps1 -Port 47821 -ServePort 8443
#>
[CmdletBinding()]
param(
    [int]$Port = 47821,
    [int]$ServePort = 8443
)

$ErrorActionPreference = 'Continue'
$target = "http://127.0.0.1:$Port"

Write-Host ''
Write-Host "Tailscale Serve -> https://*:$ServePort  ==>  $target"
Write-Host ''

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) {
    Write-Host 'warning: not elevated. If this fails with "Access is denied", run it as Administrator.' -ForegroundColor Yellow
}

# Show what is registered now, so a stale mapping is visible in the output.
Write-Host '[before]'
& tailscale serve status 2>&1 | ForEach-Object { Write-Host "  $_" }

$output = & tailscale serve --bg "--https=$ServePort" $target 2>&1
$code = $LASTEXITCODE
$output | ForEach-Object { Write-Host "[serve] $_" }

Write-Host ''
Write-Host '[after]'
& tailscale serve status 2>&1 | ForEach-Object { Write-Host "  $_" }

Write-Host ''
if ($code -eq 0) {
    Write-Host "Done. Guest link: https://<magicdns-name>:$ServePort"
    Write-Host 'Open the panel and press Re-check to confirm.'
} else {
    Write-Host 'Serve registration failed.' -ForegroundColor Red
    Write-Host 'Check that HTTPS certificates are enabled for your tailnet'
    Write-Host '(Tailscale admin console -> DNS -> HTTPS Certificates).'
}
Start-Sleep -Seconds 5
exit $code
