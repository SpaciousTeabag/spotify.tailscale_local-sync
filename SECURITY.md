# Security

Tailscale Local Sync is a peer-to-peer tool: a host daemon publishes a read-only
view of configured music folders to a tailnet, and guests stream from it. There is no
cloud component, no account system, and no data leaves your tailnet.

## Supported versions

Only the latest release on `main` receives fixes. The changelog records each release.

## Trust model (what is exposed, and to whom)

- **Tailnet peers** that can reach the host's Serve port (default `8443`) can read:
  `/health`, `/library`, `/resolve`, `/ws`, `/stream/:id`, `/meta/:id`, `/art/:id`.
  That is metadata about the configured music folders plus the audio itself. They cannot
  write files, change config, or invoke setup actions.
- **Anyone on the same machine** (loopback) who sends the header `X-Local-Sync: 1` can use
  the panel's setup API. This is deliberate: the setup API installs files into the user's
  Spicetify profile and can run an elevated helper. Browsers on the internet cannot reach
  loopback, but a malicious local process could; treat the machine as trusted.
- **Elevation** is only used by `scripts/serve-repair.ps1` (`tailscale serve`) and
  `scripts/admin-fix.ps1` (`tailscale serve` + one Windows Firewall rule), launched via
  `Start-Process -Verb RunAs` from the local panel. Review those scripts before running
  elevated helpers from an untrusted build.
- **Hosts are trusted by the tailnet.** There is no per-guest token or approval step yet.
  Use Tailscale ACLs to limit who can reach the Serve port. Do not enable direct exposure
  (`bind: 0.0.0.0`) unless you understand the firewall implications; the default
  loopback bind plus Serve keeps exactly one port reachable.
- **Read-only paths.** Track IDs are hashed relative paths; public responses never contain
  absolute filesystem paths. `safeSegment` and path validation guard `/stream`, `/meta`,
  `/art` and `/api/browse`.
- **Streaming** supports HTTP Range to the configured files only. There is no upload
  endpoint and no way to make the daemon read outside `musicDirs`.

## Reporting a vulnerability

Please do not open a public issue for a vulnerability. Describe it privately to the
maintainers (the repository owner or the contact listed in the repository profile),
including reproduction steps and the version. You can expect an acknowledgement and a
coordinated fix; we will credit you in the changelog unless you prefer otherwise.

## Hardening recommendations

- Keep `bind` at `127.0.0.1` and use Tailscale Serve (the default).
- Use tailnet ACLs to restrict port `8443` on host machines to the people who should
  listen.
- Don't commit `config.json` (it is gitignored) or share screenshots containing your
  MagicDNS name and invite link publicly.
- Start the app from Explorer or the Desktop shortcut, not from a restricted/sandboxed
  terminal or another account; the installer checks write access and will tell you.
- Keep Tailscale and Spicetify up to date.
