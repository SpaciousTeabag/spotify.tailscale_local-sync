> **Note:** this is the detailed usage guide. The project overview is in
> [README](../README.md); architecture and contributor notes are in
> [ARCHITECTURE.md](../ARCHITECTURE.md).

# Tailscale Local Sync for Spicetify

Listen along to a friend's **local music files** over Tailscale.

Spotify stores `spotify:local:` tracks on disk and never uploads them, so
"Listen Along"/Jam sessions break the moment the host plays one. This project
fixes that within a tailnet: a small helper daemon on the host indexes the
library, streams files over HTTP, and relays playback state; a Spicetify
extension on both machines drives Spotify and plays the stream.

```
                         ┌──────────────────────── Tailnet (WireGuard) ───────────────────────┐
                         │                                                                     │
  HOST machine           │                                            GUEST machine            │
  ┌────────────────────┐ │                                            ┌────────────────────┐  │
  │ Spotify + Spicetify│ │  ws://host:47821/ws  (SYNC_STATE)           │ Spotify + Spicetify│  │
  │  local-sync.js ────┼─┼───────────────────────────────────────────▶│  local-sync.js     │  │
  │      │  ▲          │ │                                            │      │  ▲          │  │
  │      │  │ resolve  │ │  http://host:47821/stream/:id  (Range, CORS)│      │  │          │  │
  │      ▼  │          │ │                                            │      ▼  │          │  │
  │ ┌────────────────┐ │ │                                            │  <audio src=...>   │  │
  │ │ helper daemon  │─┼─┼───────────────────────────────────────────▶│                    │  │
  │ │ index + stream │ │ │                                            │                    │  │
  │ └────────────────┘ │ │                                            └────────────────────┘  │
  └────────────────────┘ │                                                                     │
                         └─────────────────────────────────────────────────────────────────────┘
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

The daemon speaks **plain HTTP and WebSocket** on one port. Guests cannot use that
directly: Spotify's UI is an `https://` page and Chromium refuses `ws://`/`http://`
to anything except localhost. Tailscale Serve supplies the TLS layer.

```
HOST — the machine that owns the files (e.g. obz-desktop)
┌─────────────────────────────────────────────────────────────────────┐
│  Spotify + extension ──── ws://127.0.0.1:47821 ───►  daemon (47821) │
│                                                          ▲          │
│                                          tailscaled ─────┘          │
│                        wss/https on :8443, proxies to 127.0.0.1:47821│
└─────────────────────────────────────────────────────────────────────┘
              ▲  wss://obz-desktop.tailbef6a.ts.net:8443/ws
              │  https://obz-desktop.tailbef6a.ts.net:8443/stream/:id
GUEST Spotify ┘  (no daemon, no port forwarding, no proxy on the guest)
```

| Port | Listening process | Protocol | Who uses it |
| --- | --- | --- | --- |
| `47821` | the daemon (Node) | `http://` + `ws://` | the host's own Spotify extension, and Serve's upstream |
| `8443` | `tailscaled` (Tailscale Serve) | `https://` + `wss://` | guests: `/ws`, `/stream/:id`, `/art/:id`, `/meta/:id`, `/health` |

So yes — **8443 is a TLS reverse proxy in front of 47821, both on the host**.
tailscaled terminates TLS with the tailnet certificate for
`<machine>.<tailnet>.ts.net`, then forwards the plain request to
`127.0.0.1:47821`. The host's own extension skips Serve entirely and talks to
`127.0.0.1:47821`, because localhost is exempt from the mixed-content rule.

`/health` reports `guestUrl` (the 8443 address) even though the daemon listens on
47821 — it composes it from `publicHost` + `servePort`.

**Hardening note:** the default `"bind": "127.0.0.1"` means nothing listens on the
tailnet except Serve's HTTPS port — one hole, and it is the TLS one. Set
`"bind": "0.0.0.0"` only if you want direct `http://<host>:47821` access (the panel's
Status → Advanced has a **Change exposure** button for exactly this).

## Contents

| Path | Purpose |
| --- | --- |
| `daemon/` | Helper daemon: library index, Range streaming, cover art, fuzzy matching, WebSocket relay |
| `extension/local-sync.js` | Spicetify extension (single file, no build step) |
| `scripts/install-extension.ps1` | Copies the extension into Spicetify and registers it |
| `scripts/create-shortcut.ps1` | Puts a launcher shortcut on your Desktop |
| `Start Local Sync.cmd` | Starts the daemon and opens the control panel (double-click) |
| `scripts/firewall-rule.ps1` | Opens inbound TCP 47821 for the Private profile (needs admin) |
| `test/` | 134 tests: HTTP, WebSocket, matching, indexing, and the extension against a live daemon |

## Requirements

- **Node.js 20+** on the host (the daemon). The guest needs no Node.js — the extension is a single file you copy over.
  `Start Local Sync.cmd` looks for Node on your PATH, in `Program Files\nodejs`, and in a few
  other spots; if it finds none it points you at the download page. Install with
  `winget install --id OpenJS.NodeJS.LTS -e` if you want it on PATH permanently.
- **Tailscale** on both machines, logged into the same tailnet.
- **Spicetify** installed and applied on both Spotify clients.
- Local audio files on the host in any of: `mp3`, `flac`, `m4a`, `aac`, `ogg`, `oga`, `opus`, `wav`, `wma`, `aiff`, `ape`, `wv`.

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

4. Work through the six steps on the panel at <http://127.0.0.1:47821/>. It checks
   each one live and gives you a button or a copyable command:

   | Step | What it does |
   | --- | --- |
   | 1 · Local music folders | Shows the indexed folders; **Add folder…** opens a folder browser (drives, shortcuts, subfolders) and **Save folders** re-indexes live and writes `musicDirs` into `config.json` |
   | 2 · Extension installed | **Install / reinstall** — copies the extension into Spicetify and registers it |
   | 3 · Spicetify applied | **Run spicetify apply** (refuses while Spotify is open) |
   | 4 · HTTPS for guests | **Configure Serve** or copy `tailscale serve --bg --https=8443 http://127.0.0.1:47821` |
   | 5 · Windows firewall | Only needed if you expose the daemon directly. With the default loopback bind, Serve is the only open port and this step is already marked done |
   | 6 · Guest link | Copy the `https://…:8443` link and send it to your guest |

   Steps 4 and 5 need an elevated PowerShell; everything else runs as your user.

5. In Spotify, click the cast icon in the top bar (or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>),
   then **Start hosting**. The panel's Setup tab also shows the guest link, and the
   extension's own panel displays it next to a **Copy** button.

The panel also has a **Status** tab (library, session, whether Spotify loaded the
extension, and the extension's on-screen position), a **Listener** tab for machines
that only want to listen (install the extension, then join with the host's link —
no daemon needed afterwards), and an **FAQ** tab covering the things that usually go
wrong.

## Guest setup

The host daemon can hand the extension to the other machine over the tailnet, so
you never copy files by hand.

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
`%APPDATA%\spicetify\Extensions\local-sync.js` on the guest, add `local-sync.js`
to the `extensions` line of `%APPDATA%\spicetify\config-xpui.ini` (separate
entries with `|`), close Spotify, and run `spicetify apply`. You can also just
download it from `http://my-desktop:47821/extension.js`.

The host does the same on its own machine, using `127.0.0.1:47821`, and presses
**Start hosting**.

### The guest must connect over HTTPS

Spotify's UI is served from `https://xpui.app.spotify.com`. Chromium refuses
`ws://` and `http://` connections to **any host other than localhost** from an
HTTPS page (mixed content), with:

> Failed to construct 'WebSocket': An insecure WebSocket connection may not be initiated from a page loaded over HTTPS.

The host is unaffected because `127.0.0.1` counts as a trustworthy origin — that
is why "Start hosting" works while "Join" fails against a remote `http://`/`ws://`
address. Tailscale Serve terminates TLS with a publicly trusted certificate and
forwards to the daemon:

1. In the Tailscale admin console enable **DNS → HTTPS Certificates** (MagicDNS
   must already be on).
2. On the host, in an **elevated** PowerShell:

   ```powershell
   tailscale serve --bg --https=8443 http://127.0.0.1:47821
   tailscale serve status
   ```

   `status` prints the address, e.g.
   `https://desktop-f1buu3o.tailXXXX.ts.net:8443`.

3. From the guest, verify before touching Spotify:

   ```powershell
   curl.exe https://desktop-f1buu3o.tailXXXX.ts.net:8443/health
   ```

4. Join with that same **https** URL (port included).

Any Serve port works (`443`, `8443`, …) except `47821`, which the daemon already
uses. Serve is tailnet-only; it does not expose anything to the internet.

### Finding the host's MagicDNS name

```powershell
tailscale status          # first column is the MagicDNS name
tailscale ip -4           # or use the 100.x address directly
```

Test reachability from the guest before bothering with Spotify:

```powershell
curl.exe http://my-desktop:47821/health
```

## Configuration

`config.json` (all keys optional except `musicDirs`):

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `47821` | HTTP + WebSocket port |
| `bind` | `127.0.0.1` | Loopback by default: guests come in through Serve. `0.0.0.0` enables direct access (needs the firewall rule) |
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
| `GET /health` | `{ library, session, tailscale: { ips } }` — use this to test connectivity |
| `GET /library?q=&limit=&offset=` | Indexed tracks (no filesystem paths) |
| `GET /meta/:id` | Track metadata + `stream`/`art` links |
| `GET /stream/:id` | Audio. Supports `Range` (`206`), suffix ranges, `416`, `HEAD`, `ETag`/`304` |
| `GET /art/:id` | Embedded cover art (cached on disk, `304` aware) |
| `GET /resolve?uri=spotify:local:...` | Fuzzy-match a `spotify:local:` URI to a track id, with scores |
| `GET /resolve?title=&artist=&album=&duration=` | Match without a URI |
| `GET /extension.js` | The guest extension, as a download (`local-sync.js`) |
| `GET /install.ps1` | Generated guest installer, pre-pointed at this host |
| `GET /here?node=&version=&ui=&mounted=` | Extension "I booted" beacon, reflected in `/health` |
| `ws://host:47821/ws` | Sync channel |

Track ids are stable 12-hex hashes of the library-relative path, so they
survive daemon restarts and index rebuilds.

## Sync protocol

Envelope: `{ type, timestamp, payload }`.

| Direction | Type | Payload |
| --- | --- | --- |
| client → server | `HELLO` | `{ role: "host" \| "guest", nodeName }` — must be the first frame |
| server → client | `WELCOME` | `{ serverId, nodeName, protocolVersion, role, libraryCount, hostConnected, guests }` |
| host → server → guests | `SYNC_STATE` | see below |
| server → host | `GUEST_JOINED` / `GUEST_LEFT` | `{ guests, nodeName }` |
| server → guests | `HOST_STATE` | `{ connected, nodeName }` |
| server → guests | `SESSION_END` | `{ reason: "host-disconnected" \| "host-ended" }` |
| guest → server → host | `REQUEST_STATE` | `{}` |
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
    "contextUri": null,
    "event": "PROGRESS",
    "metadata": { "title": "Track Name", "artist": "Artist", "album": "Album", "durationMs": 180000, "imageUrl": null },
    "serverTimestamp": 1734098400012
  }
}
```

`event` is one of `PLAY`, `PAUSE`, `SEEK`, `TRACK_CHANGE`, `PROGRESS`, `STOP`.
Guests only receive frames; only the host may send `SYNC_STATE`.

## How playback behaves

- **Catalog tracks** (`spotify:track:`): the guest pauses its `<audio>` element
  and mirrors the host with `Spicetify.Player.playUri()` + `seek()`. Native
  Spotify handles the audio, so quality is unaffected.
- **Local tracks** (`spotify:local:`): the host resolves the URI to a library
  file id, then the guest pauses Spotify and plays
  `http://host:47821/stream/<id>`. A floating card shows the file's real tags and
  embedded art.
- **Drift**: the guest recomputes the target position from `positionMs` plus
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

## Handing the host role to someone else (portable package)

Roles are symmetric: whoever owns the local files runs the daemon. To let a
friend host, give them a portable copy that needs nothing installed but Spotify
and Tailscale:

```powershell
./scripts/make-portable.ps1          # writes dist/tailscale-local-sync-portable.zip
```

That zip (~34 MB) contains the app, a flattened `node_modules`, the extension, the
scripts, and a bundled `runtime\node.exe`, so the launcher works on a PC with no
Node.js at all. On their machine:

1. Unzip anywhere and double-click **`Start Local Sync.cmd`**.
2. First run creates `config.json` pointing at `%USERPROFILE%\Music`. On the panel,
   **Add folder…** (step 1) opens a folder browser; **Save folders** re-indexes and
   persists the choice.
3. Panel steps 2–3 install the extension into *their* Spicetify and apply it.
4. Panel steps 4–5 configure Tailscale Serve and the firewall (both need an
   elevated PowerShell once).
5. Step 6 shows their guest link — they send it to you; you join with it.

Prerequisites on their side: Spotify + Spicetify, Tailscale on the same tailnet,
and HTTPS certificates enabled for that tailnet (a tailnet-wide setting you have
already turned on).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **`insecure WebSocket connection may not be initiated`** | The guest must join over `https://`, not `http://` — Spotify's page is HTTPS and blocks remote `ws://`. Set up `tailscale serve` (see *The guest must connect over HTTPS*). |
| **`Access to the path 'C:\Windows\system32\...' is denied`** | You are in an elevated prompt; save the installer to `$env:TEMP` instead of a bare filename. |
| **How do I stop it?** | Panel → Status → **Stop daemon**. Windowless/autostart runs have no terminal to Ctrl+C. |
| **Local Sync icon is missing** | Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> (the panel always opens by shortcut). Then check `/health` → `extension`: `ui: topbar` + `mounted: true` + a non-zero `rect` means it is on screen at those coordinates. `ui: fallback` means the top bar could not host it and a floating pill is at the bottom-left. |
| Icon appears a second or two after launch | Spotify builds the top bar asynchronously; the extension mounts as soon as `.main-actionButtons` exists. Any navigation also re-mounts it. |
| `Daemon unreachable` in the modal | Check the daemon is running and `curl.exe http://host:47821/health` works from the guest. Use the MagicDNS name or a `100.x` IP. |
| Guest joins but nothing plays | The host is playing a file the daemon could not match. Confirm the folder is in `musicDirs`, then hit `/resolve?uri=...` manually. |
| Audio plays on both machines | Guest mode pauses Spotify each tick; if it fights you, check for a second extension instance or a stale tab. |
| `Port 47821 is already in use` | `pnpm start -- --port 8081`, then join with `host:8081`. |
| Streams stall or seek fails | Ensure no proxy/VPN between the machines; Range requests must reach the daemon. `/health` should report the track count. |
| Windows firewall prompt | Allow on **Private** networks. Not needed with the default loopback bind; only for direct daemon access (`scripts/firewall-rule.ps1`). |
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
  implementation serves host, guest and (later) peer daemons, and it can be
  tested without Spotify.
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
is executed in a `vm` sandbox with a fake DOM/Spicetify and driven against a
live daemon over real HTTP and WebSocket, so the host→guest flow is covered end
to end.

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

## v2 roadmap hooks

The v1 design keeps the seams needed for the future features:

- **Peer mesh**: `/health` already reports `nodeName`, and `SYNC_STATE` carries
  `sourceNode` + `localTrackId`, so a peer daemon can be asked to resolve another
  node's track. Add a `peers` list to `config.json` and a fan-out resolver in
  `daemon/lib/library.js`.
- **On-demand playback of grayed-out local tracks**: `/resolve` is already a
  stateless lookup; a context-menu extension entry can call it and stream
  without an active session, because streaming does not depend on the hub.

## License

MIT — do whatever you like with it.
