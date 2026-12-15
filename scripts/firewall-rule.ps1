<#
.SYNOPSIS
  Allows inbound connections to the helper daemon through Windows Firewall.

.DESCRIPTION
  Tailscale traffic arrives on a private network profile, but Windows Firewall
  still blocks unsolicited inbound TCP unless a rule exists. Run this once in an
  elevated PowerShell (Run as Administrator).

  The default port matches the daemon's default (47821). If you changed `port` in
  config.json, pass the same number here — the control panel shows the exact
  command on its Setup tab.

  Note: with Tailscale Serve in front (https on 8443), guests never connect to the
  daemon port directly, so this rule is only needed for direct access to
  http://<host>:<port>.

.EXAMPLE
  ./scripts/firewall-rule.ps1

.EXAMPLE
  ./scripts/firewall-rule.ps1 -Port 47821

.EXAMPLE
  ./scripts/firewall-rule.ps1 -Remove
#>
[CmdletBinding()]
param(
    [int]$Port = 47821,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$ruleName = "Tailscale Local Sync (TCP $Port)"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'This script must run in an elevated PowerShell (Run as Administrator).'
}

if ($Remove) {
    $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    if ($existing) {
        Remove-NetFirewallRule -DisplayName $ruleName
        Write-Host "Removed firewall rule: $ruleName"
    } else {
        Write-Host "No matching rule to remove ($ruleName)."
    }
    exit 0
}

# The daemon used to listen on 8080; drop that stale rule so it does not keep a
# useless hole open.
$legacyName = 'Tailscale Local Sync (TCP 8080)'
if ($Port -ne 8080) {
    $legacy = Get-NetFirewallRule -DisplayName $legacyName -ErrorAction SilentlyContinue
    if ($legacy) {
        Remove-NetFirewallRule -DisplayName $legacyName
        Write-Host "Removed the outdated rule: $legacyName"
    }
}

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Firewall rule already exists: $ruleName"
    exit 0
}

New-NetFirewallRule -DisplayName $ruleName `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
    -Profile Private, Domain | Out-Null
Write-Host "Created inbound TCP $Port rule for Private/Domain profiles: $ruleName"
Write-Host 'The "Public" profile stays blocked, so the daemon is not exposed on untrusted Wi-Fi.'
