# Tailscale Local Sync for Spicetify

Listen together over your **Tailscale** tailnet using your own local music files.
A host PC shares its Spotify `spotify:local:` library; guests' Spotify extensions
stream those files from the host and stay in sync with the host's playback —
including switching seamlessly between local files and normal Spotify catalog tracks.

No cloud service, no upload, no third-party server: everything travels peer-to-peer
over your tailnet on **one HTTPS port** (Tailscale Serve).

**Current version: 2.1.1** · Node 20+ · Windows helpers included · MIT licensed

---

## Features

- **Host / listener roles** — the host owns the library and playback; guests mirror it.
  The control panel knows which PC is which (Auto / Host / Listener, or inferred from
  the extension's presence beacon).
- **Local library index** — scans folders for common audio formats, reads tags and
  embedded cover art, caches the index by size+mtime, watches for changes.
- **Accurate matching** — resolves the host's `spotify:local:` URIs to files by
  artist/title/album, duration, filename and fuzzy scoring.
- **HTTP Range streaming** — guests seek freely; correct content types, ETags, CORS.
- **Real-time sync** — WebSocket relay with latency-compensated positions, 1.5 s drift
  tolerance, late-join state replay, heartbeats, host takeover.
- **Explicit consent** — joining is always a click; Disconnect is final; there is no
  auto-join or endless retry loop.
- **Control panel** — one-click **Go live**, folder picker that can browse every drive,
  setup steps, **Tailscale Serve** repair, listener instructions, status, FAQ.
- **Portable package** — a self-contained folder with a bundled Node runtime; no install on the other PC.
- **Diagnostics** — a health check before joining, `scripts/diagnose.ps1`, and
  actionable errors (file held by Spotify, restricted daemon, Serve missing, no daemon).

## How it works

```
        HOST PC                                          GUEST PC
  Spotify + Spicetify extension ──wss://host:8443/ws──►  Spotify + Spicetify extension
        │  (host engine)                                         │ (guest engine)
        ▼                                                       ▼
  daemon  127.0.0.1:47821  ◄── Tailscale Serve (TLS 8443) ── streams /stream/:id, /art/:id
  library · index · match · /ws relay
```

- The host's daemon is bound to **127.0.0.1:47821** by default. `tailscale serve`
  publishes it on **https://&lt;host&gt;.:8443** in your tailnet.
- Guests use the Spicetify extension. They enter `https://…:8443`, press **Join**, and the
  extension streams local files over HTTPS while pausing Spotify's own player.
- Spotify catalog tracks play natively on the guest at the host's position.

More detail:

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — components, protocol, invariants, test strategy,
  and a "where to change what" guide (written for contributors and LLM agents).
- **[docs/USAGE.md](docs/USAGE.md)** — full setup walkthrough, configuration, API,
  troubleshooting and FAQ.

## Requirements

| | |
|---|---|
| Runtime | Node.js **20+** (bundled in the portable package) |
| PC | Windows 10/11 (helper scripts are PowerShell; the daemon and extension are cross-platform) |
| Host | [Tailscale](https://tailscale.com) with HTTPS certificates enabled for your tailnet; [Spicetify](https://spicetify.app) with Spotify |
| Guest | Tailscale, Spotify, Spicetify. For local files in both directions, run the portable helper and Tailscale Serve on both PCs (see Two-PC setup) |

## Quick start

### Option A — portable package (recommended for sharing)

Build it once with `scripts/make-portable.ps1` (Windows) or `scripts/make-portable.mjs`;
the output is the `dist/portable` folder (includes Node). On a fresh PC with no git or
Node, use the bootstrap command in Two-PC setup to fetch and build
`tailscale-local-sync-portable\` in the current folder.

1. Copy the portable folder to the PC.
2. Double-click **`Start Local Sync.cmd`** — the control panel opens in your browser.
3. On the **Setup** tab: choose music folders, click **Go live** (install extension →
   configure Tailscale Serve → apply Spicetify, each step reported).
4. Give the guest link to the other PC.

> Always start it from Explorer / the Desktop shortcut, not from a sandboxed terminal:
> a restricted process cannot write to your Spicetify profile.

### Option B — from source

```powershell
git clone <your-fork-url> tailscale-local-sync
cd tailscale-local-sync
pnpm install          # or: npm install
copy config.example.json config.json   # edit musicDirs
pnpm app              # starts the daemon and opens the control panel
```

Requires `tailscale serve` to be configured once (the panel's **Go live** does this with
one elevation prompt, or run `scripts/admin-fix.ps1` elevated).

### Using it

- **Host:** panel → **Go live**; in Spotify open the extension (**Local Sync** button or
  `Ctrl+Shift+L`) and press **Start hosting**. Copy the invite from the modal.
- **Listener:** **Install** the extension from the host's listener link or your own copy,
  restart Spotify, open **Local Sync**, paste the invite address and press **Join**.
  Use **Disconnect** to leave; nothing reconnects until you press Join again.

## Two-PC setup (bidirectional playback)

Either PC can take over playback by pressing play. Both PCs need the helper daemon and
Tailscale Serve running, because either PC can be the source of local files.

### On each PC

1. Open PowerShell in the folder where you want the portable build, then run:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -Command "iwr -UseBasicParsing https://raw.githubusercontent.com/SpaciousTeabag/spotify.tailscale_local-sync/main/scripts/bootstrap-portable.ps1 -OutFile $env:TEMP\bootstrap-portable.ps1; & $env:TEMP\bootstrap-portable.ps1"
   ```

   This creates `tailscale-local-sync-portable\` in the current folder.
2. Run `tailscale-local-sync-portable\Start Local Sync.cmd`. The control panel opens at
   `http://127.0.0.1:47821`.
3. On the **Setup** tab:
   - Add that PC's local music folder and click **Save folders**. For bidirectional
     playback, also add the same folder in Spotify under **Settings → Local Files →
     Add a source**.
   - Confirm step 4 shows the PC's MagicDNS name and a reachable HTTPS Tailscale Serve
     link. Save and click **Configure Serve** if needed, approving the admin prompt.
   - Close Spotify completely, click **Go live** to install the extension, configure
     Serve and apply Spicetify, then reopen Spotify.
4. Repeat on the second PC. Put a local file on PC A only and a different local file on
   PC B only if you want to test local-file takeover.
5. Start the room on PC A. In Spotify press `Ctrl+Shift+L`, click **Start hosting**, and
   copy the guest link from the panel. On PC B press `Ctrl+Shift+L`, paste A's link into
   **Join a host**, and click **Join**. Joining is always an explicit click.
6. Run the check script from either PC's `tailscale-local-sync-portable` folder:

   ```powershell
   .\runtime\node.exe .\scripts\two-pc-check.mjs --a https://PC-A.<tailnet>.ts.net:8443 --b https://PC-B.<tailnet>.ts.net:8443 --both --timeout 60000
   ```

   Press play on PC A's local file, then press play on PC B's local file while the script
   waits. The script checks that the source advances and the listener's native Spotify is
   paused while its audio element advances. For catalog tracks, rerun with `--both` and
   press play on a normal Spotify track on each PC; the script checks the listener plays
   the same track with its position advancing.

## Configuration

`config.json` (created by the panel; see [`config.example.json`](config.example.json)):

| Key | Default | Meaning |
|---|---|---|
| `port` | `47821` | Daemon HTTP+WS port (auto-tries +1…+10 if busy) |
| `bind` | `127.0.0.1` | Loopback = one tailnet port (Serve). `0.0.0.0` = direct access |
| `servePort` | `8443` | Tailscale Serve HTTPS port; must differ from `port` |
| `publicHost` | `''` | MagicDNS name for guest links (auto-detected if empty) |
| `musicDirs` | `[]` | Folders to index |
| `cacheDir` | `.cache` | Index, art, panel settings |
| `nodeName` | hostname | Identity for host takeover |
| `watch` | `true` | Auto-rescan on file changes |
| `allowOrigins` | `["*"]` | CORS for public read endpoints |

Full list and layering (file < env < flags) in [docs/USAGE.md](docs/USAGE.md).

## Repository layout

```
daemon/                  Node helper daemon
  index.js               CLI entry
  server.js              composition, listen/close, version
  lib/                   config, library, match, stream, routes, setup, panel, ws-hub, protocol
extension/local-sync.js  single-file Spicetify extension (no build step)
scripts/                 Windows helpers: install, serve repair, firewall, autostart, diagnose, portable build
test/                    node:test suites + helpers (fake DOM, WS client, fixtures)
docs/USAGE.md            detailed usage guide
ARCHITECTURE.md          contributor/LLM reference
CONTRIBUTING.md          git workflow and conventions
SECURITY.md              threat model and reporting
CHANGELOG.md             release notes
config.example.json      configuration template
```

## Development

```powershell
pnpm install
pnpm test                    # node --test test/
pnpm test:inproc             # same, single process (needed where subprocess spawning is blocked)
pnpm dev                     # daemon with --watch
```

Tests use `node:test` with real HTTP/WebSocket servers, a temp library, a fake DOM and a
mocked Spicetify — no test framework. See [ARCHITECTURE.md §10](ARCHITECTURE.md#10-testing)
for how to add tests and the environment-dependent-test traps.

Build the portable package:

```powershell
pnpm install
./scripts/make-portable.ps1
```

## Contributing

Contributions welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) (branch model,
commit style, PR checklist) and [ARCHITECTURE.md](ARCHITECTURE.md) (invariants) first.
CI runs the suite on Windows with Node 20 and 22 (`.github/workflows/ci.yml`).

## Security

The daemon is loopback-only by default and the tailnet sees only Tailscale Serve's TLS
port. Setup routes are local-only and require `X-Local-Sync: 1`. Guests are trusted by
tailnet ACLs; there is no per-guest token yet. Details and reporting: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Tailscale Local Sync contributors
