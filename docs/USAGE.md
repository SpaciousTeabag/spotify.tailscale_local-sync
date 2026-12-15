> **Note:** this is the detailed usage guide. The project overview is in
> [README](../README.md); architecture and contributor notes are in
> [ARCHITECTURE.md](../ARCHITECTURE.md).

# Tailscale Local Sync for Spicetify

Listen along with a friend's **local music files** over Tailscale, and let either person take over playback.

Spotify stores `spotify:local:` tracks on disk and never uploads them, so
"Listen Along"/Jam sessions break the moment one person plays a local file. This
project fixes that within a tailnet: a small helper daemon on each PC that may play
local files indexes that PC's library, streams files over HTTPS through Tailscale
Serve, and relays playback state; a Spicetify extension on both machines pauses
native Spotify when the other side is streaming and plays the current source's local
file through an `HTMLAudioElement`. Catalog tracks play natively in Spotify on both
sides.

```
                         Tailnet (WireGuard)
  ┌──────────────────────────────┐      ┌──────────────────────────────┐
  │ PEER A (room host)           │      │ PEER B (joined)              │
  │ Spotify + extension ──ws─────┼──────┼──── wss://A:8443/ws          │
  │ daemon A 127.0.0.1:47821     │      │ daemon B 127.0.0.1:47821     │
  │ Serve A :8443 streams A's    │      │ Serve B :8443 streams B's    │
  └──────────────────────────────┘      └──────────────────────────────┘
  Whoever presses play becomes the source; the other PC pauses Spotify and listens.
```

### Stopping and restarting

- **Stop daemon** (Status → Advanced) shuts the helper down cleanly — including when
  it was started windowless or by the sign-in shortcut. It answers the request
  first, then exits, so the panel can confirm.
- **Restart daemon** re-reads `config.json` (music folders, port, MagicDNS name).
- If you launched it from a console window, <kbd>Ctrl</kbd>+<kbd>C</kbd> also works.
- With autostart enabled it comes back the next time you sign in.

The same actions exist as `POST /api/quit` and `POST /api/restart` (loopback only,
with the `X-Local-Sync: 1` header).

## How the traffic flows (and why there are two ports)

Each PC that may play local files runs the helper daemon on loopback port 47821 and
publishes it through Tailscale Serve on HTTPS port 8443. The PC that started hosting
also runs the WebSocket relay that both extensions connect to. A listener's extension
joins `wss://<room-host>:8443/ws`; if the listener becomes the source, it hands the
room its own HTTPS `streamBase` and the other PC plays
`https://<listener>:8443/stream/:id` from the listener's daemon.

| Port | Listening process | Protocol | Who uses it |
| --- | --- | --- | --- |
| `47821` | the daemon (Node, loopback only) | `http://` + `ws://` | that PC's own extension, and Serve's upstream |
| `8443` | `tailscaled` (Tailscale Serve) | `https://` + `wss://` | the other PC: `/ws`, `/stream/:id`, `/art/:id`, `/meta/:id`, `/health` |

So **8443 is a TLS reverse proxy in front of 47821, on each PC**. tailscaled
terminates TLS with the tailnet certificate for `<pc>.<tailnet>.ts.net`, then
forwards the plain request to `127.0.0.1:47821`. A PC's own extension skips Serve
and talks to `127.0.0.1:47821`, because localhost is exempt from the mixed-content
rule.

`/health` reports `guestUrl` (the 8443 address) even though the daemon listens on
47821. It composes the URL from `publicHost` + `servePort`; if `publicHost` is empty,
the panel and `Go live` auto-detect the MagicDNS name with `tailscale status --json`.

**Hardening note:** the default `"bind": "127.0.0.1"` means nothing listens on the
tailnet except Serve's HTTPS port — one hole, and it is the TLS one. Set
`"bind": "0.0.0.0"` only if you want direct `http://<host>:47821` access; you would
then need to allow that port yourself (the panel's Status → Advanced has a
**Change exposure** button). The panel itself no longer includes a firewall step.

## Contents

| Path | Purpose |
| --- | --- |
| `daemon/` | Helper daemon: library index, Range streaming, cover art, fuzzy matching, WebSocket relay |
| `extension/local-sync.js` | Spicetify extension (single file, no build step) |
| `scripts/install-extension.ps1` | Copies the extension into Spicetify and registers it |
| `scripts/bootstrap-portable.ps1` | Pulls a GitHub branch, fetches Node, installs dependencies, and builds the portable package in the current folder |
| `scripts/two-pc-check.mjs` | Polls both daemons' `/health` beacons and asserts a two-PC takeover |
| `scripts/create-shortcut.ps1` | Puts a launcher shortcut on your Desktop |
| `Start Local Sync.cmd` | Starts the daemon and opens the control panel (double-click) |
| `scripts/firewall-rule.ps1` | Optional: opens inbound TCP 47821 for direct exposure and requires admin; not used by the panel |
| `test/` | `node:test` suites: HTTP, WebSocket, matching, indexing, extension, setup, and two-PC check |

## Requirements

- **Node.js 20+** for a source checkout or manual daemon. The portable package bundles
  `runtime\node.exe`, so neither PC needs Node installed. `Start Local Sync.cmd` looks
  for Node on PATH, in `Program Files\nodejs`, and in a few other spots.
- **Tailscale** on both PCs, logged into the same tailnet, with **HTTPS certificates
  enabled** for the tailnet so each PC can run Tailscale Serve.
- **Spicetify** installed and applied on both Spotify clients.
- **Helper daemon and Tailscale Serve on both PCs** for bidirectional local-file
  playback. An extension-only listener can still join, hear the source, and take over
  catalog tracks, but it cannot serve local files from its own disk.
- Local audio files on whichever PC is the source in any of: `mp3`, `flac`, `m4a`,
  `aac`, `ogg`, `oga`, `opus`, `wav`, `wma`, `aiff`, `ape`, `wv`.

## Host setup

1. Install dependencies once:

   ```powershell
   pnpm install
   ```

2. Create the config:

   ```powershell
   Copy-Item config.example.json config.json
   ```

   Point `musicDirs` at your local files. Use forward slashes or escaped
   backslashes (`"C:\\Users\\me\\Music\\Local Files"`). Relative paths resolve
   against the config file's folder.

3. Start the app — double-click **`Start Local Sync.cmd`** in the project folder
   (or run it from a terminal). It finds Node.js, starts the daemon and opens the
   control panel at <http://127.0.0.1:47821/>.

   Optional: put a shortcut on your Desktop once:

   ```powershell
   ./scripts/create-shortcut.ps1
   ```

   Leave the launcher's window open while you listen; closing it stops the daemon.
   If you have Node and pnpm on your PATH, `pnpm app` does the same thing.

4. Work through the five steps on the panel at <http://127.0.0.1:47821/>. It checks
   each one live and gives you a button or a copyable command:

   | Step | What it does |
   | --- | --- |
   | 1 · Local music folders | Shows the indexed folders; **Add folder…** opens a folder browser (drives, shortcuts, subfolders) and **Save folders** re-indexes live and writes `musicDirs` into `config.json`. For bidirectional playback, also add the same folders in Spotify under **Settings → Local Files → Add a source**. |
   | 2 · Extension installed | **Install / reinstall** — copies the extension into Spicetify and registers it |
   | 3 · Spicetify applied | **Run spicetify apply** (refuses while Spotify is open) |
   | 4 · HTTPS for guests | Shows the auto-detected MagicDNS name and port; **Configure Serve** runs `tailscale serve --bg --https=8443 http://127.0.0.1:47821`. The panel probes Serve after resolving the MagicDNS name, so a fresh profile gets its guest link on the first check. |
   | 5 · Guest link | Copy the `https://…:8443` link and send it to the other PC |

   Configure Serve (step 4) can require an elevated PowerShell; everything else runs
   as your user. The panel has no Windows firewall step: with the default loopback
   bind, Serve is the only open port.

5. In Spotify, click the cast icon in the top bar (or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>),
   then **Start hosting**. The panel's Setup tab also shows the guest link, and the
   extension's own panel displays it next to a **Copy** button.

The panel also has a **Status** tab (library, session, whether Spotify loaded the
extension, and the extension's on-screen position), a **Listener** tab for machines
that only want to listen (install the extension, then join with the room host's link;
extension-only listeners can take over catalog tracks but need the helper daemon and
Tailscale Serve to serve local files), and an **FAQ** tab covering the things that
usually go wrong.

## Two-PC setup (bidirectional playback)

Either PC can take over playback by pressing play. Both PCs need the helper daemon
and Tailscale Serve running, because either PC can be the source of local files.

### On each PC

1. Open PowerShell in the folder where you want the portable build, then run:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -Command "iwr -UseBasicParsing https://raw.githubusercontent.com/SpaciousTeabag/spotify.tailscale_local-sync/main/scripts/bootstrap-portable.ps1 -OutFile $env:TEMP\bootstrap-portable.ps1; & $env:TEMP\bootstrap-portable.ps1"
   ```

   This pulls the repository from GitHub, downloads Node, installs dependencies, and
   creates `tailscale-local-sync-portable\` and `tailscale-local-sync-portable.zip` in
   the current folder. Re-running it updates the code while preserving the portable
   `config.json` and `.cache`.
2. Run `tailscale-local-sync-portable\Start Local Sync.cmd`. The control panel opens
   at `http://127.0.0.1:47821`.
3. On the **Setup** tab:
   - Add that PC's local music folder and click **Save folders**. For bidirectional
     playback, also add the same folder in Spotify under **Settings → Local Files →
     Add a source**.
   - Confirm step 4 shows the PC's MagicDNS name and a reachable HTTPS Tailscale Serve
     link. Save and click **Configure Serve** if needed, approving the admin prompt.
   - Close Spotify completely, click **Go live** to install the extension, configure
     Serve and apply Spicetify, then reopen Spotify.
4. Repeat on the second PC. Put a local file on PC A only and a different local file
   on PC B only if you want to test local-file takeover.
5. Start the room on PC A. In Spotify press `Ctrl+Shift+L`, click **Start hosting**,
   and copy the guest link from the panel. On PC B press `Ctrl+Shift+L`, paste A's
   link into **Join a host**, and click **Join**. Joining is always an explicit click.
6. Run the check script from either PC's `tailscale-local-sync-portable` folder:

   ```powershell
   .\runtime\node.exe .\scripts\two-pc-check.mjs --a https://PC-A.<tailnet>.ts.net:8443 --b https://PC-B.<tailnet>.ts.net:8443 --both --timeout 60000
   ```

   Press play on PC A's local file, then press play on PC B's local file while the
   script waits. The script checks that the source advances and the listener's native
   Spotify is paused while its audio element advances. For catalog tracks, rerun with
   `--both` and press play on a normal Spotify track on each PC; the script checks the
   listener plays the same track with its position advancing.

## Extension-only listener setup

An extension-only listener can join a room, hear a local source, and take over
catalog tracks. It cannot serve local files from its own disk; use the Two-PC setup
above for that. The host daemon can hand the extension to the other machine over the
tailnet, so you never copy files by hand.

1. On the guest, open PowerShell — a **normal** window, not elevated; this only
   writes inside your user profile — and run:

   ```powershell
   $p = Join-Path $env:TEMP 'install-local-sync.ps1'
   Invoke-WebRequest http://my-desktop:47821/install.ps1 -OutFile $p -UseBasicParsing
   powershell -ExecutionPolicy Bypass -File $p
   ```

   Use an absolute path (`$env:TEMP`) rather than a bare filename: if the prompt
   is elevated its working directory is `C:\Windows\system32`, where writing is
   denied.

   The generated script downloads `local-sync.js` from the daemon, installs it
   into `%APPDATA%\spicetify\Extensions`, registers it in `config-xpui.ini`
   without disturbing your other extensions, and runs `spicetify apply`.

2. Open Spotify on the guest. Click **Local Sync** in the top bar (a small
   floating button bottom-left if this Spicetify build has no Topbar API).

3. Enter the host's MagicDNS name and port, e.g. `my-desktop:8443`, and click
   **Test host** to health-check it, then **Join**. Join runs the same check first and
   reports *“Not reachable — reason”* instead of retrying blindly. Once a join starts,
   that button reads **Disconnect** and cancels it (including the retry loop), so
   “connecting…” can always be stopped.

### Manual alternative

Copy [`extension/local-sync.js`](extension/local-sync.js) to
`%APPDATA%\spicetify\Extensions\local-sync.js` on the other PC, add `local-sync.js`
to the `extensions` line of `%APPDATA%\spicetify\config-xpui.ini` (separate
entries with `|`), close Spotify, and run `spicetify apply`. You can also just
download it from `http://my-desktop:47821/extension.js`.

The room host does the same on its own machine, using `127.0.0.1:47821`, and presses
**Start hosting**.

### The guest must connect over HTTPS

Spotify's UI is served from `https://xpui.app.spotify.com`. Chromium refuses
`ws://` and `http://` connections to **any host other than localhost** from an
HTTPS page (mixed content), with:

> Failed to construct 'WebSocket': An insecure WebSocket connection may not be initiated from a page loaded over HTTPS.

The room host is unaffected because `127.0.0.1` counts as a trustworthy origin —
that is why "Start hosting" works while "Join" fails against a remote
`http://`/`ws://` address. Tailscale Serve terminates TLS with a publicly trusted
certificate and forwards to the daemon. Each PC that may serve local files needs its
own Serve mapping:

1. In the Tailscale admin console enable **DNS → HTTPS Certificates** (MagicDNS
   must already be on).
2. On each PC, in an **elevated** PowerShell (the panel's **Configure Serve** runs
   the same command):

   ```powershell
   tailscale serve --bg --https=8443 http://127.0.0.1:47821
   tailscale serve status
   ```

   `status` prints the address, e.g.
   `https://desktop-f1buu3o.tailXXXX.ts.net:8443`.
3. In the panel, confirm step 4 shows the detected MagicDNS name and `Reachable at
   https://…:8443`. If `publicHost` is blank, click **Configure Serve** or enter the
   name from `tailscale status --json` (`Self.DNSName`) and **Save**.
4. From the other PC, verify before touching Spotify:

   ```powershell
   curl.exe https://desktop-f1buu3o.tailXXXX.ts.net:8443/health
   ```

5. Join with that same **https** URL (port included).

Any Serve port works (`443`, `8443`, …) except `47821`, which the daemon already
uses. Serve is tailnet-only; it does not expose anything to the internet.

### Finding the PC's MagicDNS name

```powershell
tailscale status          # first column is the MagicDNS name
tailscale ip -4           # or use the 100.x address directly
```

Test the HTTPS guest link from the other PC before touching Spotify:

```powershell
curl.exe https://my-desktop.tailXXXX.ts.net:8443/health
```

## Configuration

`config.json` (all keys optional except `musicDirs`):

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `47821` | HTTP + WebSocket port |
| `bind` | `127.0.0.1` | Loopback by default: peers come in through Serve. `0.0.0.0` enables direct access; you must allow the port yourself |
| `musicDirs` | — | Folders to index (recursive) |
| `cacheDir` | `.cache` | Index cache + extracted cover art |
| `nodeName` | OS hostname | Name announced to guests |
| `watch` | `true` | Re-scan when files change |
| `allowOrigins` | `["*"]` | CORS allow-list (the Spotify CEF origin is unusual, so `*` is the safe default) |
| `servePort` | `8443` | HTTPS port guests connect to (`tailscale serve --https=<servePort>`) |
| `publicHost` | `''` | MagicDNS name guests use, e.g. `obz-laptop.tailbef6a.ts.net`. Also settable from the panel |

Precedence: defaults → `config.json` → `LOCALSYNC_*` environment variables →
command-line flags.

```
-m, --music <dir>   folder to index (repeatable, or comma separated)
-p, --port <n>      port (default 47821)
-b, --bind <addr>   bind address
-c, --config <path> alternate config file
    --cache <dir>   cache folder
    --name <name>   node name
    --no-watch      disable filesystem watching
    --log <level>   error | warn | info | debug
    --print-config  dump the resolved config and exit
```

Environment: `LOCALSYNC_PORT`, `LOCALSYNC_BIND`, `LOCALSYNC_MUSIC_DIRS`
(`;`-separated), `LOCALSYNC_CACHE_DIR`, `LOCALSYNC_NODE_NAME`,
`LOCALSYNC_WATCH`, `LOCALSYNC_ALLOW_ORIGINS`, `LOCALSYNC_LOG_LEVEL`,
`LOCALSYNC_SCAN_CONCURRENCY`.

## HTTP API

All media responses carry `Access-Control-Allow-Origin` and expose
`Content-Range` / `Accept-Ranges` so the guest's `<audio>` element can seek.

| Route | Notes |
| --- | --- |
| `GET /` | Human-readable status page |
| `GET /health` | `{ library, session, tailscale: { ips }, guestUrl, extension }` — session includes `sourceNode`; use this to test connectivity |
| `GET /library?q=&limit=&offset=` | Indexed tracks (no filesystem paths) |
| `GET /meta/:id` | Track metadata + `stream`/`art` links |
| `GET /stream/:id` | Audio. Supports `Range` (`206`), suffix ranges, `416`, `HEAD`, `ETag`/`304` |
| `GET /art/:id` | Embedded cover art (cached on disk, `304` aware) |
| `GET /resolve?uri=spotify:local:...` | Fuzzy-match a `spotify:local:` URI to a track id, with scores |
| `GET /resolve?title=&artist=&album=&duration=` | Match without a URI |
| `GET /extension.js` | The extension, as a download (`local-sync.js`) |
| `GET /install.ps1` | Generated extension-only installer, pre-pointed at this host |
| `GET /here?...` | Extension presence/state beacon, reflected in `/health.extension`; includes `node`, `mode`, `acting`, `sourceNode`, `playing`, `uri`, `positionMs`, `audio`, `audioPaused`, `audioTime`, `audioDuration` |
| `ws://127.0.0.1:47821/ws` | Local sync channel; peers reach it through Serve as `wss://<pc>:8443/ws` |

Track ids are stable 12-hex hashes of the library-relative path, so they
survive daemon restarts and index rebuilds.

## Sync protocol

Envelope: `{ type, timestamp, payload }`.

| Direction | Type | Payload |
| --- | --- | --- |
| client → server | `HELLO` | `{ role: "host" \| "guest", nodeName }` — must be the first frame |
| server → client | `WELCOME` | `{ serverId, nodeName, protocolVersion, role, libraryCount, hostConnected, guests }` |
| any client → server → all clients | `SYNC_STATE` | see below; accepted frames are echoed to the sender |
| server → source/host | `GUEST_JOINED` / `GUEST_LEFT` | `{ guests, nodeName }` |
| server → guests | `HOST_STATE` | `{ connected, nodeName }` |
| server → guests | `SESSION_END` | `{ reason: "host-disconnected" \| "host-ended" }` |
| guest → server → source | `REQUEST_STATE` | `{}` |
| either | `PING` / `PONG` | heartbeat |
| server → client | `ERROR` | `{ code, message }` |

`SYNC_STATE`:

```json
{
  "type": "SYNC_STATE",
  "timestamp": 1734098400000,
  "payload": {
    "sourceNode": "my-desktop",
    "isPlaying": true,
    "positionMs": 45200,
    "trackType": "local",
    "spotifyUri": "spotify:local:Artist:Album:Track+Name:180",
    "localTrackId": "a1b2c3d4e5f6",
    "streamBase": "https://my-desktop.tailXXXX.ts.net:8443",
    "contextUri": null,
    "event": "PROGRESS",
    "metadata": { "title": "Track Name", "artist": "Artist", "album": "Album", "durationMs": 180000, "imageUrl": null },
    "serverTimestamp": 1734098400012
  }
}
```

`event` is one of `PLAY`, `PAUSE`, `SEEK`, `TRACK_CHANGE`, `PROGRESS`, `STOP`.
Only `PLAY`, `SEEK`, and `TRACK_CHANGE` may take the playback floor from another
client. `PROGRESS` and `PAUSE` from a non-source are ignored. The daemon tags
accepted frames with the sender's `nodeName` as `sourceNode`, caches the latest state
for late joiners, and broadcasts to every connected client including the sender.
`streamBase` is normalized to `https://` or loopback `http://`. The connection host
slot still owns room lifecycle (`HOST_TAKEN`, `HOST_REPLACED`, `SESSION_END`), while
`session.sourceNode` reports the current playback source.

## How playback behaves

- **Pressing play takes the room**: a listener's `PLAY` or `TRACK_CHANGE` claims the
  floor; the previous source's non-transport `PROGRESS`/`PAUSE` cannot reclaim it.
  The previous source switches to listening and pauses native Spotify when needed.
- **Catalog tracks** (`spotify:track:`): the listener pauses its `<audio>` element
  and mirrors the source with `Spicetify.Player.playUri()` + `seek()`. Native
  Spotify handles the audio, so quality is unaffected.
- **Local tracks** (`spotify:local:`): the source resolves the URI against its own
  daemon library and advertises its `streamBase` (that daemon's HTTPS `guestUrl`).
  The listener pauses native Spotify and plays `<streamBase>/stream/<id>`; a
  floating card shows the file's real tags and embedded art.
- **Drift**: the listener recomputes the target position from `positionMs` plus
  elapsed time on every frame and every 500 ms. It only touches
  `audio.currentTime` beyond **1500 ms** of drift, so playback never stutters.
- **Mixed queues** work: switching local → catalog tears the stream down before
  `playUri`, and catalog → local pauses native playback first.
- **Autoplay**: Chromium may refuse `audio.play()` without a gesture. If that
  happens the overlay shows a **Start audio** button; clicking any page element
  also unlocks audio for the session.
- **Matching**: Spotify's local URIs are compared against metadata *and*
  filenames/folders, with diacritic folding, qualifier stripping
  ("(Remastered 2011)"), artist/title swapping, and duration disambiguation.
  When it misses, both sides get a notification naming the track.
- **File scope**: only the current source's daemon library is reachable; there is no
  merged library list. Joining is always an explicit click; nothing auto-joins.

## Portable package

`scripts/bootstrap-portable.ps1` pulls a branch from GitHub, downloads Node, installs
dependencies, and builds the portable package into the current folder. Run it on any
Windows PC with PowerShell (no git or Node needed):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "iwr -UseBasicParsing https://raw.githubusercontent.com/SpaciousTeabag/spotify.tailscale_local-sync/main/scripts/bootstrap-portable.ps1 -OutFile $env:TEMP\bootstrap-portable.ps1; & $env:TEMP\bootstrap-portable.ps1"
```

It writes `tailscale-local-sync-portable\` and `tailscale-local-sync-portable.zip`
(~34 MB, with a bundled `runtime\node.exe` and flattened `node_modules`). Re-running
updates the code and preserves the portable `config.json` and `.cache`. From a source
checkout, `./scripts/make-portable.ps1` writes the same package under `dist/`.

Follow the **Two-PC setup** steps above on each portable copy: add folders in both
the panel and Spotify, run **Go live**, then host on one PC and join from the other.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **`insecure WebSocket connection may not be initiated`** | The other PC must join over `https://`, not `http://` — Spotify's page is HTTPS and blocks remote `ws://`. Set up `tailscale serve` (see *The guest must connect over HTTPS*). |
| **`Access to the path 'C:\Windows\system32\...' is denied`** | You are in an elevated prompt; save the installer to `$env:TEMP` instead of a bare filename. |
| **How do I stop it?** | Panel → Status → **Stop daemon**. Windowless/autostart runs have no terminal to Ctrl+C. |
| **Local Sync icon is missing** | Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> (the panel always opens by shortcut). Then check `/health` → `extension`: `ui: topbar` + `mounted: true` + a non-zero `rect` means it is on screen at those coordinates. `ui: fallback` means the top bar could not host it and a floating pill is at the bottom-left. |
| Icon appears a second or two after launch | Spotify builds the top bar asynchronously; the extension mounts as soon as `.main-actionButtons` exists. Any navigation also re-mounts it. |
| `Daemon unreachable` in the modal | Check the daemon is running and `curl.exe http://127.0.0.1:47821/health` works locally or `curl.exe https://<pc>.<tailnet>.ts.net:8443/health` works from the other PC. |
| Step 4 stays red or the guest link says not configured on a fresh PC | Check `tailscale status --json` returns `Self.DNSName` and `tailscale serve status` shows the HTTPS mapping. The panel resolves MagicDNS before probing; reload or click **Go live** to refresh the state. |
| Other PC joins but nothing plays | The source is playing a file its daemon could not match. Confirm the folder is in that PC's `musicDirs` and added in Spotify under **Settings → Local Files → Add a source**, then hit `/resolve?uri=...` manually. |
| Other PC hears nothing from a local file | Both PCs need their daemon running and their own Tailscale Serve mapping for bidirectional local files; check the source's step 4 guest link from the other PC with `curl.exe <guest link>/health`. |
| Audio plays on both machines | Listener mode pauses native Spotify each tick; if it fights you, check for a second extension instance or a stale tab. |
| `Port 47821 is already in use` | `pnpm start -- --port 8081`, then join with `host:8081`. |
| Streams stall or seek fails | Ensure no proxy/VPN between the machines; Range requests must reach the source daemon. `/health` should report the track count. |
| Windows firewall prompt | Only appears if you use direct exposure (`bind: 0.0.0.0`) and run `scripts/firewall-rule.ps1` or another firewall rule. The default loopback + Tailscale Serve setup does not need it, and the panel no longer has a firewall step. |
| `spicetify apply` errors | Close Spotify first; the extension is only injected on next launch. |
| Nothing appears in Spotify | Verify `local-sync.js` is in `%APPDATA%\spicetify\Extensions` and listed in `config-xpui.ini` under `extensions`. |

### Checking whether the extension loaded

The extension beacons `GET /here` on startup, so `/health` can answer the
"is it even running?" question without DevTools:

```powershell
(Invoke-WebRequest http://127.0.0.1:47821/health -UseBasicParsing).Content |
  ConvertFrom-Json | Select-Object -ExpandProperty extension
```

| Field | Meaning |
| --- | --- |
| `seenAt` | Timestamp of the last beacon (null = extension never ran in this Spotify session) |
| `seenNode` | The extension's stable node name (`spotify-xxxx`) |
| `ui` | `topbar` (button created), `fallback` (floating pill only), `none` (no anchor) |
| `mounted` | The button element is attached to the document |
| `rect` | `left,top widthxheight` — its actual on-screen box; `0x0` means it is not painted |
| `parent` / `offsetParent` | Container classes; `offsetParent: no` means it is inside a hidden container |
| `acting` | Playback role reported by the extension: `source`, `listener`, or `idle` |
| `sourceNode` | Node name currently holding the playback floor |
| `playing` / `uri` / `positionMs` | Native Spotify playback state and progress |
| `audio` / `audioPaused` / `audioTime` / `audioDuration` | Local stream `HTMLAudioElement` state used by `scripts/two-pc-check.mjs` |
| `helloCount` | Total beacons since the daemon started |

A healthy host reports `ui: topbar`, `mounted: true`, `offsetParent: yes`, and a
`rect` like `1217,16 32x32`.

## Security notes

- The daemon has **no authentication** in v1. Anyone on your tailnet (and on
  your LAN, if you keep `bind: 0.0.0.0`) can read the library index and stream
  files. That is fine for a personal tailnet; do not forward the port to the
  internet.
- Prefer `"bind": "100.x.y.z"` (your Tailscale address) to keep the daemon off
  other interfaces entirely.
- `/library` and `/meta` never expose absolute filesystem paths.
- Track ids are looked up by hash; requests never build filesystem paths from
  user input, so path traversal is not reachable.

## Design notes

A few deliberate deviations from the original spec, and why:

- **Single-file extension instead of a `spicetify-creator` scaffold.** There is no
  JSX or bundler in play — the UI is `Spicetify.Topbar.Button` plus a
  `PopupModal` DOM subtree — so a build step would only add a toolchain and a
  thing to break on every Spicetify update. Installation is a file copy, and the
  code still uses the same public API surface, so it can be dropped into a
  spicetify-creator project later without behavioural change.
- **`ws` + `music-metadata` on top of `node:http`, not Express.** Range handling
  is the heart of this daemon and `node:http` gives exact control over status
  codes, `Content-Range` and stream teardown. Express would add a dependency
  layer for no gain.
- **Matching lives in the daemon (`/resolve`), not the extension.** One
  implementation serves every peer daemon, and it can be tested without Spotify.
- **Recursive re-scan instead of per-file watchers.** `fs.watch` events are
  debounced and trigger an incremental scan that only re-parses files whose
  `(size, mtime)` changed, so a 10k-track library re-scans in milliseconds.
- **Framework-free tests.** `node:test` plus synthetic MP3/WAV fixtures means
  `pnpm test` needs no test framework and no binary assets in the repo.

## Testing

```powershell
pnpm test
```

Runs the daemon suite plus an extension harness: the real `extension/local-sync.js`
is executed in a `vm` sandbox with a fake DOM/Spicetify and driven against a live
daemon over real HTTP and WebSocket, so source/listener playback and bidirectional
takeover are covered end to end. `scripts/two-pc-check.mjs` is the rerunnable check
for two real PCs, and its assertions are unit tested in `test/two-pc-check.test.js`.

If your environment cannot spawn child processes (some sandboxes/CI), use:

```powershell
pnpm test:inproc
```

### Try it without your own music files

```powershell
node scripts/make-demo-library.mjs test/.tmp/demo-library
pnpm start -- --music test/.tmp/demo-library
```

Then open <http://127.0.0.1:47821> and
`http://127.0.0.1:47821/resolve?uri=spotify:local:Neon%20Drive:Album%20One:Midnight%20Run:2`
to see the indexer and fuzzy matcher working.

## Extension points

- **On-demand playback of grayed-out local tracks**: `/resolve` is already a
  stateless lookup; a context-menu extension entry can call it and stream
  without an active session, because streaming does not depend on the hub.
- **Merged library views**: today only the current source's daemon library is
  reachable. A merged view would need the hub to aggregate peer `/library` responses.

## License

MIT — do whatever you like with it.
