<#
.SYNOPSIS
  One elevated pass: allow the daemon through the firewall and publish it with
  Tailscale Serve. Launched for the user by the control panel ("Fix with admin"),
  which triggers a single UAC prompt.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/admin-fix.ps1 -Port 47821 -ServePort 8443
#>
[CmdletBinding()]
param(
    [int]$Port = 47821,
    [int]$ServePort = 8443
)

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host "Tailscale Local Sync — admin setup (daemon port $Port, HTTPS port $ServePort)"
Write-Host ''

# 1. Firewall ---------------------------------------------------------------
$ruleName = "Tailscale Local Sync (TCP $Port)"

# Clear the rule from the old default port so it does not linger.
if ($Port -ne 8080) {
    $legacyName = 'Tailscale Local Sync (TCP 8080)'
    if (Get-NetFirewallRule -DisplayName $legacyName -ErrorAction SilentlyContinue) {
        Remove-NetFirewallRule -DisplayName $legacyName -ErrorAction SilentlyContinue
        Write-Host "[firewall] removed outdated rule: $legacyName"
    }
}

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "[firewall] rule already exists: $ruleName"
} else {
    try {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
            -Protocol TCP -LocalPort $Port -Profile Private, Domain | Out-Null
        Write-Host "[firewall] created inbound TCP $Port rule"
    } catch {
        Write-Host "[firewall] FAILED: $($_.Exception.Message)"
    }
}

# 2. Tailscale Serve --------------------------------------------------------
Write-Host "[serve] tailscale serve --bg --https=$ServePort http://127.0.0.1:$Port"
$serveOutput = & tailscale serve --bg "--https=$ServePort" "http://127.0.0.1:$Port" 2>&1
$serveCode = $LASTEXITCODE
$serveOutput | ForEach-Object { Write-Host "[serve] $_" }

$status = & tailscale serve status 2>&1
$status | ForEach-Object { Write-Host "[status] $_" }

Write-Host ''
if ($serveCode -eq 0) {
    Write-Host 'Done. Tailscale Serve is configured; the guest link should work now.'
} else {
    Write-Host 'Tailscale Serve failed. Check that HTTPS certificates are enabled for your tailnet'
    Write-Host '(Tailscale admin console -> DNS -> HTTPS Certificates).'
}

# Keep the window readable when launched by double-click instead of the panel.
if ($args -contains '-Pause') {
    Write-Host 'Press Enter to close...'
    [void][Console]::ReadLine()
} else {
    Start-Sleep -Seconds 6
}
