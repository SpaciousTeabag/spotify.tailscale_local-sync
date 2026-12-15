# Architecture

This document is written for **new contributors and LLM coding agents**. It explains
how the system fits together, the invariants that must not be broken, where the
tests live, and what to edit for common changes. Read it before touching code.

Companion documents:

- [`README.md`](README.md) — what the project is, quick start, repository map
- [`docs/USAGE.md`](docs/USAGE.md) — full user guide (setup steps, FAQ, troubleshooting)
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — git workflow, PR checklist, code conventions
- [`CHANGELOG.md`](CHANGELOG.md) — release history and rationale

---

## 1. What this is (one paragraph)

A **host** PC runs a small Node daemon that indexes its local audio files (Spotify
"local files", `spotify:local:` URIs) and exposes them over an HTTPS endpoint on the
host's **Tailscale** tailnet. A **guest** PC runs a Spicetify extension inside Spotify.
When the host plays a local file, the extension tells the guest what to play; catalog
(`spotify:track:`) tracks play natively in Spotify on both ends. The guest plays local
files through an `HTMLAudioElement` fed by an HTTP Range request to the host's daemon.

There is no server on the internet. Everything is peer-to-peer over the tailnet.

## 2. Hard invariants (do not break these)

1. **One host, many guests.** The host drives every position/seek/pause. Guests never
   send playback commands. The daemon enforces this (`NOT_HOST`, `NOT_GUEST` errors).
2. **The guest never plays local audio through Spotify's player.** Spotify's page is
   `https://xpui.app.spotify.com`; Chromium blocks `http://`/`ws://` to non-localhost.
   Guest media must come from an **`https://`** origin (Tailscale Serve). The bottom
   player bar cannot display streamed media — the **floating miniplayer** is the only
   local-playback UI (a bar "mirror" was tried and removed in v2.1.1; do not reintroduce
   it without a design discussion).
3. **Only one tailnet-facing port by default.** The daemon binds `127.0.0.1` by
   default; `tailscale serve` terminates TLS on `servePort` (default `8443`) and proxies
   to `http://127.0.0.1:<daemonPort>`. `servePort === port` is rejected at config
   validation and by `POST /api/settings` (`PORT_CONFLICT`): sharing the port makes the
   daemon answer TLS with plain HTTP and every guest fails.
4. **The setup API is local-only.** Every `/api/*` route requires a loopback client and
   the header `X-Local-Sync: 1`. Never relax this. Mutations are POST.
5. **The extension is one file, no build step, no imports.** It must run unchanged
   inside Spotify's CEF. Guard newer browser APIs (`AbortSignal.timeout`, optional
   chaining is fine) and never depend on Node.
6. **Joining is always explicit.** No auto-join on Spotify start, no auto-reconnect
   after a session ends or a Disconnect, and retries are capped (`MAX_RECONNECT_ATTEMPTS`).
   The host may auto-resume hosting on load.
7. **No absolute file paths in public responses.** Track IDs are hashes derived from
   the relative path; `/library`, `/meta`, `/resolve` must never expose a local path.
   Config paths are only shown in the local panel.
8. **Errors are actionable.** When a write or a command fails, say which of the known
   causes it is (Spotify holds the file, restricted process token, Serve not registered,
   daemon not running). Tests assert the wording of three such messages.

## 3. System map

```
              HOST PC                                      GUEST PC
  ┌───────────────────────────────┐          ┌───────────────────────────────┐
  │ Spotify + Spicetify           │          │ Spotify + Spicetify           │
  │  └─ extension/local-sync.js   │          │  └─ extension/local-sync.js   │
  │       host engine             │          │       guest engine            │
  └──────────────┬────────────────┘          └──────────────┬────────────────┘
                 │ ws://127.0.0.1:47821/ws                 │ wss://host:8443/ws
                 ▼                                          │
  ┌───────────────────────────────┐                         │
  │ daemon (Node, 127.0.0.1:47821)│◄──────── tailscaled ───┘
  │  routes.js  ws-hub.js         │    TLS on 8443 → proxy 127.0.0.1:47821
  │  library.js match.js stream.js│
  │  setup.js   panel.js          │──► Tailscale Serve config (tailscale serve --bg)
  └───────────────────────────────┘
                 ▲
                 │ browser (loopback only)
        ┌───────────────────────────┐
        │ Control panel / (panel.js)│
        └───────────────────────────┘
```

- **Extension → daemon:** `/health`, `/library`, `/resolve`, `/meta/:id`, `/art/:id`,
  `/stream/:id` (Range), `/ws` (host or guest), `/here` (presence beacon).
- **Browser → daemon:** panel at `/`, setup API at `/api/*`.
- **Guest extension talks to the host's daemon**, never to its own daemon. The local
  daemon only matters on a PC that hosts.
- **Tailscale Serve** is the only tailnet-facing listener. It is configured by
  `tailscale serve --bg --https=<servePort> http://127.0.0.1:<daemonPort>` and can be
  dropped by Tailscale updates/reinstalls/`tailscale serve reset` — hence the repair path.

## 4. Repository map

| Path | Role |
|---|---|
| `daemon/index.js` | CLI entry: parse args/config, start daemon, `--open` browser, `--print-config` |
| `daemon/server.js` | Composition: creates Library, SyncHub, setup service, HTTP server; `listenWithFallback` (+1..+10 ports); `startDaemon`/`close`; restart helper spawn; `SERVICE_VERSION` |
| `daemon/lib/config.js` | Defaults, arg/env/file layering, validation, persistence helpers (`persistConfigValue`, `persistMusicDirs`), help text |
| `daemon/lib/library.js` | Recursive scan, metadata + embedded art, disk index cache (`index-v2.json`), art cache, `fs.watch` debounce, `resolve` and `search` |
| `daemon/lib/match.js` | URI parsing, normalization, key building, fuzzy scoring (`MATCH_THRESHOLD = 0.62`) |
| `daemon/lib/stream.js` | Range parsing, MIME types, ETag helpers, safe id segments |
| `daemon/lib/routes.js` | All HTTP endpoints, CORS, folder browser, panel/status payloads, setup endpoints (local-only) |
| `daemon/lib/setup.js` | Setup service: paths, panel settings, install extension (writeFileWithRetry), apply, serve configure/repair, go live, role, write-access probe, diagnose helpers |
| `daemon/lib/panel.js` | Server-rendered control panel (tabs Setup/Listener/Status/FAQ) + client JS |
| `daemon/lib/ws-hub.js` | WebSocket relay: HELLO/WELCOME, host/guest routing, late-join replay, heartbeat, close codes |
| `daemon/lib/protocol.js` | Message grammar, validation, limits, close codes |
| `daemon/lib/http-util.js` | JSON/HTML responses, CORS, path/body helpers |
| `daemon/lib/guest-installer.js` | Generates the self-contained guest installer script |
| `daemon/lib/logger.js`, `errors.js` | Small logging + HttpError |
| `daemon/restart-helper.js` | Detached restarter ("Restart daemon") |
| `extension/local-sync.js` | The whole Spicetify extension (single file, ~2100 lines). **Read section 6 before editing.** |
| `scripts/` | PowerShell/Node helpers: `serve-repair.ps1`, `admin-fix.ps1`, `firewall-rule.ps1`, `install-extension.ps1`, `diagnose.ps1`, `create-shortcut.ps1`, `set-autostart.ps1`, `start-background.vbs`, `make-portable.ps1`/`.mjs`, `download-file.mjs` |
| `test/` | `node:test` suites: config, match, stream, library, http, ws, extension, setup; helpers in `test/helpers/` |
| `docs/` | This file lives at the root; `docs/USAGE.md` is the long user guide |
| `config.example.json` | Template; real `config.json` is gitignored |
| `CHANGELOG.md` | Every user-visible change, newest first; newest is the shipped version |
| `dist/` | Build output (gitignored): portable zip, stable source snapshots |

## 5. Daemon internals

### 5.1 Config (`daemon/lib/config.js`)

Defaults (`buildDefaults`):

| Key | Default | Notes |
|---|---|---|
| `port` | `47821` | HTTP + WS. Not 8080 — Steam's CEF debug page occupies that. If busy, the server tries `+1`..`+10` and logs a warning |
| `bind` | `127.0.0.1` | Loopback = one tailnet port (Serve). `0.0.0.0` = direct access (needs firewall rule) |
| `servePort` | `8443` | Tailscale Serve HTTPS port; must differ from `port` |
| `publicHost` | `''` | MagicDNS name for guest links; falls back to `tailscale status` detection |
| `musicDirs` | `[]` | At least one is required at startup |
| `extensions` | audio list | See `DEFAULT_AUDIO_EXTENSIONS` |
| `cacheDir` | `.cache` | Index, art, `panel-settings.json` |
| `nodeName` | sanitized hostname | Identity used by host takeover |
| `watch` | `true` | `fs.watch` auto-rescan |
| `allowOrigins` | `['*']` | CORS for public GETs |
| `logLevel` | `info` | |
| `wsPath` | `/ws` | |

Layering: defaults ← config file ← env (`LOCALSYNC_*`) ← CLI flags. `resolveConfig` also
resolves relative `musicDirs` against the config file and dedupes case-insensitively.
Persisting a single key is `persistConfigValue(configPath, key, value)` (used by
`/api/bind` and `/api/library/dirs`).

### 5.2 Library (`daemon/lib/library.js`) and matching (`match.js`)

- IDs: stable hash of the case-folded relative path (`relative` to its music dir).
- Index cache: `<cacheDir>/index-v2.json` keyed by path+size+mtime; restarts only re-read
  changed files. Art cache: `<cacheDir>/art/`.
- Metadata via `music-metadata`; falls back to filename when tags are missing.
- `resolve(query)` builds keys from `spotify:local:` URIs (`parseSpotifyLocalUri`,
  percent/`+` decoding), scores candidates (`scoreTrack`), and returns the best above
  `MATCH_THRESHOLD` (0.62) or null.
- Public projection strips absolute paths.

### 5.3 Streaming (`stream.js`, routes `/stream/:id`, `/meta/:id`, `/art/:id`)

- `Range` (closed/open/suffix), `If-None-Match`/ETag, `HEAD`, CORS headers, audio MIME by
  extension. Unsatisfiable ranges → 416. Multi-range → whole file.
- `safeSegment` rejects traversal; ids are validated before any path is built.
- Art is served from the cache; no art → 404 (guest UI tolerates it).

### 5.4 Routes (`daemon/lib/routes.js`)

Public (CORS-enabled, no auth beyond tailnet ACLs):
`/`, `/health`, `/library`, `/resolve`, `/here`, `/extension.js`, `/install.ps1`,
`/stream/:id`, `/meta/:id`, `/art/:id`, `/ws` (upgrade).

Setup API — **loopback client + `X-Local-Sync: 1`**, mutations POST:
`/api/status`, `/api/browse`, `/api/check`, `/api/library/dirs`,
`/api/extension/install`, `/api/spicetify/apply`, `/api/serve/configure`,
`/api/serve/repair`, `/api/settings`, `/api/bind`, `/api/role`, `/api/golive`,
`/api/admin-fix`, `/api/shortcut`, `/api/autostart`, `/api/quit`, `/api/restart`.

Response shapes that the panel depends on:

- `/health`: `service`, `version`, `nodeName`, `uptimeSec`, `library` (+`tracks`,
  `folders`, `watching`), `session` (`hostConnected`, `hostNode`, `guests`),
  `extension` (see beacon below), `guestUrl`. No paths.
- `/api/status`: `daemon` (`nodeName`, `version`, `port`, `bind`, …), `library`,
  `session`, `extension`, `setup` (everything `setup.inspect()` returns, including
  `installed`, `extensionsDir`, `serveReachable`, `spotifyRunning`, `publicHost`,
  `servePort`, `writeAccess`, `role`).
- `/api/browse`: `{path, parent, dirs, drives, shortcuts, audioCount}` — **drives and
  shortcuts are included for every path**, not just the root (this was a bug: the browser
  opens inside the current music folder, so other drives were unreachable).
- `/api/bind?mode=local|tailnet`: writes `bind` (127.0.0.1 / 0.0.0.0), returns
  `needsRestart` (an open socket cannot rebind).
- `/api/role?role=auto|host|listener`: panel role, persisted in
  `<cacheDir>/panel-settings.json`.
- `/api/serve/repair`: runs `scripts/serve-repair.ps1` elevated — **Serve only**.
  `/api/admin-fix`: runs `scripts/admin-fix.ps1` elevated — firewall + Serve.
  `/api/golive`: install → ensure Serve → apply Spicetify → report `steps[]`.

### 5.5 Presence beacon (`/here`)

The extension posts its own state every ~30 s and on state changes:
`node`, `version`, `mode` (`host`/`guest`/`off`), `stage`, `ui` (`topbar`/`fallback`),
`mounted`, `rect`, `parent`, `offsetParent`, `reconnects`, `lastClose`. The daemon stores
the last values (`extensionSeen`) and exposes them in `/health` → `extension`. That is
**the only way the panel knows host vs listener**, and why the panel displays
*"no extension has reported yet"* when there is no beacon. `seenAt` is an epoch ms.

### 5.6 Sync hub (`ws-hub.js` + `protocol.js`)

- Envelope `{ type, timestamp?, payload? }`. Types: `HELLO`, `WELCOME`, `SYNC_STATE`,
  `GUEST_JOINED`, `GUEST_LEFT`, `HOST_STATE`, `SESSION_END`, `REQUEST_STATE`, `PING`,
  `PONG`, `ERROR`.
- `SYNC_STATE.payload`: `{ event, spotifyUri, trackType, localTrackId, isPlaying,
  positionMs, timestamp, durationMs?, metadata? }`; `event` ∈ PLAY/PAUSE/SEEK/
  TRACK_CHANGE/PROGRESS/STOP. `localTrackId` is null when the host's file is unresolved.
- Roles: first `HELLO{role:'host'}` claims the host slot. A second host with a different
  `nodeName` is rejected (`HOST_TAKEN`, close 4003); the **same** node name replaces the
  old connection (`HOST_REPLACED`, close 4002). Guests get `WELCOME` (live
  `libraryCount`, `hostConnected`) and the last state is replayed to late joiners.
- Host-only: `SYNC_STATE`, `SESSION_END`. Guest-only: `REQUEST_STATE`. Others are
  rejected with `ERROR` (`UNSUPPORTED`, `NOT_HOST`, `NOT_GUEST`).
- Heartbeat: server sends WS `ping`; a client is dropped after **3 missed pongs**.
  The extension sends app-level `PING` → `PONG`, and pings immediately on window
  `visibilitychange`.
- When the host disconnects or sends `SESSION_END`, guests receive `SESSION_END`. The
  guest extension **stops there** (v2): no automatic retry loop, idle state, message
  *"The host ended the session — press Join to reconnect"*.
- Limits (protocol.js): 256 KiB messages, 1024-char text fields, 24 h position cap.

### 5.7 Setup service (`setup.js`)

Everything user-facing about installation lives here:

- `paths()` derives `%APPDATA%\spicetify\Extensions`, `config-xpui.ini`, Spotify's
  `Apps\xpui\index.html` + injected extension path.
- `writeFileWithRetry` copies straight, then falls back to temp+rename for `EPERM/EACCES/
  EBUSY` (Spotify holds the extension file open while running).
- `describeWriteFailure({code, running, restricted})` produces the three actionable
  messages; `profileWriteAccess()` probes `%APPDATA%\spicetify` at startup. When false, the
  panel shows **"This daemon cannot write to your profile"** — the daemon was started
  from a restricted token (sandboxed terminal, service, other user). Do not blame the
  folder's ACLs in that case. (Field diagnosis: a sandboxed daemon could write `.cache`
  inside the workspace but got `EPERM` on `%APPDATA%`; an unsandboxed shell wrote fine.)
- `installExtension`: copies the extension, appends it to `extensions=` in
  `config-xpui.ini` (never use `spicetify config extensions` — it appends a duplicate key
  and does not work for this), refreshes the injected copy, reports `needsApply`.
- `applySpicetify`: refuses while Spotify runs; runs the `spicetify` CLI.
- `configureServe` / `repairServe`: run `tailscale serve ...` (and the firewall only in
  `admin-fix`). `needsAdmin` detection is surfaced to the panel.
- `goLive`: orchestrates install → serve → apply and returns a `steps[]` report.
- `role()`/`setRole()`: `auto|host|listener` (auto is inferred from the extension beacon
  by the panel JS).
- `guestUrl()`: `https://<publicHost>:<servePort>` when Serve is reachable.
- Helpers run through an injectable `exec`, so tests can stub CLI results.

### 5.8 Panel (`panel.js`)

Server-rendered HTML + inline client JS (compiled by a test via `new Script`). Tabs:
**Setup** (Go live card, steps 1 folders → 2 install → 3 apply → 4 Serve →
5 firewall → 6 guest link), **Listener** (install + apply + join instructions + test
link), **Status**, **FAQ**. Header shows daemon name/port/version, current role line
(`This PC: hosting/listening/idle … reported Ns ago`), role buttons (Auto/Host/Listener),
and warning cards:

- **Serve not answering** — shown only when the role intends to host (`host`, or `auto`
  **and** the extension beacon says `host`) and a `publicHost` exists; buttons
  *Re-run Tailscale Serve* (`/api/serve/repair`) and *Also fix firewall…*.
- **Daemon not reachable** (page opened but API calls fail) — stop polling, **Reload**.
- **Cannot write to profile** — `setup.writeAccess === false`.
- **Step 5 firewall** marks itself done when `bind` is loopback (the common case).

When editing panel JS remember it lives inside a template literal: escape `\n` as `\\n`,
backslashes as `\\\\`. The compile test catches mistakes; it has caught two.

## 6. Extension internals (`extension/local-sync.js`)

Single IIFE; **no imports**; entry is `init()` after `window.Spicetify` exists.
`VERSION` must match `SERVICE_VERSION` and `package.json`. Settings live in
`localStorage` under `tailscale-local-sync/settings/v1` (`mode`, `hostBase`, `joinBase`,
`showOverlay`, …). `status.phase` ∈ `off | connecting | connected | hosting | error`.

- **Host engine**: reads `Spicetify.Player.data.item`, `getProgress()`, `isPlaying()`;
  listens to `songchange`, `onplaypause`, `onprogress`; detects seeks; sends
  `SYNC_STATE` roughly once per second. For `spotify:local:` it calls the daemon's
  `/resolve` and **merges the daemon's metadata (authoritative `durationMs`, title,
  artist, album)** into the payload; the raw URI has no duration. Never remove this
  merge — the "duration stuck at 0:00" bug was caused by dropping it.
- **Guest engine**: for `trackType: 'local'`, pauses Spotify and plays an
  `HTMLAudioElement` from `<joinBase>/stream/<id>`; 1.5 s drift tolerance with
  latency-compensated target (`computeTargetPosition`); catalog tracks stop the audio and
  use `Spicetify.Player.playUri` + seek. `durationMs` comes from the host metadata or the
  audio element's `durationchange`/`loadedmetadata`. The miniplayer overlay
  (`#tls-overlay`) shows cover/title/artist/time/progress, **Resync** and **Disconnect**.
  Do not reintroduce a bottom-bar takeover.
- **Top bar button**: `Spicetify.Topbar.Button(label, icon, onClick, ...)`; pass the SVG
  through the `icon` argument and **never** assign `element.innerHTML` (the wrapper
  re-mounts an inner `<button>`; replacing it deletes the button). Mount-poll every
  100 ms until present; if no layout box (`rect`), show the bottom-left fallback pill;
  `verifyTopbarVisible` reports `ui`/`mounted`/`rect` through the beacon.
  `Ctrl+Shift+L` always opens the modal.
- **Join**: `checkHost(base)` runs `GET <base>/health` before joining and refuses
  non-loopback `http://` links (mixed content) with a clear message; `Test host` runs the
  same check. Join button becomes **Disconnect** for the whole join; `stopGuest()` clears
  timers and sets `mode: 'off'`. There is **no auto-join** (`autoConnect` is gone;
  `restoreSession` downgrades saved guest sessions to off). Retries are capped
  (`MAX_RECONNECT_ATTEMPTS = 6`); give-up messages differ for host vs guest.
- **Hosting**: `startHosting` resolves the daemon base, checks `/health` (says *"No Local
  Sync daemon … start the app first"* when absent), starts the host engine and tries
  `tailscale serve` setup from the panel. Host mode auto-resumes on load when
  `mode === 'host'`.
- **Daemon discovery**: `candidatePorts(configured)` = configured, configured+1..+10,
  47821..47831; loopback only (never scans a remote host). `resolveDaemonBase()` adopts
  and persists the first base answering `/health` with our `service`.
- **Beacon**: `announcePresence()` sends node, version, mode, stage, UI state, rect,
  reconnects, lastClose to `<daemon>/here`; also sent on state changes and window focus.
- `internals` is exported on `window.__tailscaleLocalSync` for tests (do not remove).

## 7. End-to-end flows

**Host starts a session.** Panel/extension → `POST /api/golive` (panel) or the extension's
`Start hosting` → `/health` check → WS HELLO(host) → daemon WELCOME(host) → host engine
reads Spotify → each second (or on events) `SYNC_STATE` → hub relays to all guests.

**Guest joins.** Extension: `Test host`/`Join` → `checkHost` → WS `wss://<host>:<servePort>/ws`
→ HELLO(guest) → WELCOME → hub replays last state → engine plays. If the host's current
track is local but unresolved (`localTrackId: null`), the guest is told and stays idle.

**Guest playback of a local file.** `SYNC_STATE{localTrackId}` → `loadLocalTrack` sets
`audio.src = <joinBase>/stream/<id>`, pauses Spotify → `guestTick` every 500 ms corrects
drift if > 1.5 s, shows the miniplayer. On catalog state: audio torn down, Spotify
paused/played/seeking to the host position.

**Install/reinstall.** Panel → `/api/extension/install` → `writeFileWithRetry` into
`%APPDATA%\spicetify\Extensions\local-sync.js` → append to config-xpui.ini → refresh
injected copy → `needsApply` → `spicetify apply` (requires Spotify closed).

**Serve repair.** Banner (only when hosting) → *Re-run Tailscale Serve* → `/api/serve/repair`
→ elevated `scripts/serve-repair.ps1` → `tailscale serve --bg --https=<servePort>
http://127.0.0.1:<daemonPort>` + status. Only Serve; the firewall variant lives behind
*Also fix firewall…* (`admin-fix.ps1`).

**Stop/restart.** `/api/quit` answers `{stopping:true}` then closes hub/library/server and
exits; `/api/restart` spawns `daemon/restart-helper.js` detached and exits → the helper
re-launches after 400 ms. (A windowless daemon has no Ctrl+C, so the panel's Stop button
is the supported off switch.)

## 8. Persistence and files

| Where | What |
|---|---|
| `config.json` (repo/portable root, gitignored) | User config; `persistConfigValue` writes single keys preserving the rest |
| `<cacheDir>/index-v2.json` | Library index keyed by path+size+mtime |
| `<cacheDir>/art/` | Embedded cover art cache |
| `<cacheDir>/panel-settings.json` | `{publicHost, servePort, role}` |
| `extension localStorage` | `tailscale-local-sync/settings/v1` |
| `dist/` | Portable builds and stable source snapshots (gitignored) |

## 9. Security model

- Daemon default `bind: 127.0.0.1`; the **only** tailnet port is Serve's TLS port
  (`servePort`). One port unless the user chooses direct exposure (`bind: 0.0.0.0`).
- Guests authenticate only via tailnet ACLs; `/library`, `/stream`, `/art`, `/health` on
  the Serve host are readable by anyone on the tailnet allowed to reach that port. There is
  no per-guest token yet. Recommend tailnet ACLs.
- The setup API is loopback + `X-Local-Sync: 1`. CORS is for public GETs; wildcard
  `allowOrigins` is default for read-only endpoints. Do not add mutations to public routes.
- No absolute paths in public payloads; Range streaming uses IDs + `safeSegment`.
- Config validation rejects `servePort === port`. Values from URL query strings are
  validated before filesystem use (`/api/browse`, `/api/library/dirs`).
- Elevation: `admin-fix.ps1` and `serve-repair.ps1` are launched via
  `Start-Process -Verb RunAs` from the local panel; they only run `tailscale serve` and
  the firewall rule. See `SECURITY.md`.

## 10. Testing

- Runner: `node:test`; helper `test/helpers/startTestDaemon` starts a real daemon on an
  ephemeral port with a temp config/cache. No frameworks, no mocks for HTTP.
- Commands: `pnpm test` (`node --test test/`) or, in environments where child-process
  spawning is blocked, `node --test --test-isolation=none "test/*.test.js"` (what we used
  in this sandbox).
- `test/helpers/fake-dom.js` models the tiny DOM the extension uses (elements, style,
  events, querySelector for `.main-actionButtons`). `extension-loader.js` runs the
  extension in a `vm` sandbox with a mocked `Spicetify`/`fetch`/`WebSocket`/localStorage.
  Extend the fake DOM when a new selector is needed rather than weakening the extension.
- **Beware environment-dependent tests.** Tests must not depend on ports or hosts that a
  developer machine may have live. Use ephemeral ports (`port: 0`), temp dirs, and
  `203.0.113.x` (TEST-NET-3) for "unreachable" cases. Two tests were broken this way:
  extension discovery finding a real daemon on 47821, and a go-live probe hitting a real
  tailnet host. Both were fixed by asserting the contract/output rather than a specific
  network outcome where appropriate. The `--test-isolation=none` runner makes all files
  share one process.
- Regression tests worth knowing: `writeFileWithRetry` (create+overwrite),
  `describeWriteFailure` (all three messages), port-collision validation + `PORT_CONFLICT`,
  `role` round-trip, `/api/serve/repair` wiring, `/api/browse` includes drives for a
  subfolder, `never joins a host without an explicit click`, `mirrors` was removed with
  the feature, topbar mount/fallback, guest drift, duration from daemon metadata,
  `SESSION_END` stops the stream.
- Expected current count: **209 tests** (check the final line of output; it grows).

## 11. Build, versioning, release

- Three version places, keep in sync: `daemon/server.js` `SERVICE_VERSION`,
  `extension/local-sync.js` `VERSION`, `package.json` `version`. (The panel shows the
  daemon version; the beacon shows the extension version.)
- `CHANGELOG.md` newest-first; one section per version, plain language plus *why*.
- Stable baseline snapshot: `dist/tailscale-local-sync-vX.Y.Z-source.zip` (made manually;
  see the release checklist in `CONTRIBUTING.md`).
- Portable build: `scripts/make-portable.ps1` (Windows) or `scripts/make-portable.mjs`;
  bundles `runtime/node.exe` and dependencies into `dist/portable` and zips to
  `dist/tailscale-local-sync-portable.zip`. The zip excludes `config.json`.
- Release checklist: tests green → bump the three versions → CHANGELOG section → build
  portable → smoke-test `/health` and a host+guest join → commit + `git tag vX.Y.Z`.

## 12. Change recipes

| Change | Files |
|---|---|
| New HTTP route | `daemon/lib/routes.js` (public vs setup group), panel JS if it is a control, `test/http.test.js` |
| New WebSocket message | `daemon/lib/protocol.js` (`MSG`, validation), `daemon/lib/ws-hub.js` routing, `extension/local-sync.js` handlers, `test/ws.test.js` |
| New config key | `daemon/lib/config.js` (defaults, validate, help), `config.example.json`, `README`/`docs/USAGE.md`, `test/config.test.js` |
| New panel step/control | `daemon/lib/panel.js` (markup + client JS in the template literal), `daemon/lib/setup.js` + `routes.js` for the action, `test/http.test.js` markup assertions; escape `\\n` carefully |
| New audio format | `daemon/lib/config.js` `DEFAULT_AUDIO_EXTENSIONS`; `audioMimeForPath` in `daemon/lib/stream.js`; library test fixture |
| New Windows helper | `scripts/<name>.ps1`, wire a setup method + `/api/*` route + panel button; add to `scripts/make-portable.ps1` copy list if it ships |
| New extension setting | `DEFAULT_SETTINGS` / load-save in `extension/local-sync.js`, use in modal or engine, `extension.test.js` |
| New test fixture | `test/helpers/fixtures.js` (generates real WAV/MP3 bytes); use temp dirs |

## 13. Gotchas that already cost us time (read before debugging)

- **Windows file lock**: Spotify holds `local-sync.js` open. `copyFileSync` fails with
  `EPERM`; `writeFileWithRetry` temp+rename handles it when possible, otherwise the
  message tells the user to quit Spotify from the tray. Do not report this as an ACL
  problem.
- **Restricted daemon token**: same `EPERM` text, different cause. `setup.writeAccess`
  (probe of `%APPDATA%\spicetify`) distinguishes it; a daemon started from a sandboxed
  terminal/service can write inside its own folder but not the profile. Start from
  Explorer / the Desktop shortcut.
- **Mixed content**: `ws://`/`http://` from Spotify's HTTPS page only works to localhost.
  Guests need `https://` via Tailscale Serve. `checkHost` refuses non-loopback `http://`.
- **`spicetify config extensions`** does not append; edit `config-xpui.ini` directly
  (`withExtension`). Apply requires Spotify closed.
- **Top bar button**: pass the SVG as the `icon` argument; never replace the wrapper's
  innerHTML. Fallback pill covers missing layout boxes.
- **Spicetify.Topbar.Button** may be absent in some builds → fallback pill; modal always
  reachable via `Ctrl+Shift+L`.
- **Tailscale Serve disappears** after updates/reset — the banner and `serve-repair.ps1`
  exist for this; the firewall is *not* needed for the Serve path (loopback bind).
- **Port weirdness**: 8080 is taken by Steam's CEF debug page on gaming PCs; default is
  47821 with auto-fallback. The extension probes configured/+1..+10/47821..47831.
- **Duration 0:00** came from ignoring daemon metadata; the host merges `/resolve`
  metadata into `SYNC_STATE` and the guest falls back to `audio.duration`.
- **No auto-join**: saved guest sessions must not reconnect on load or after host start.
  That was the "listeners leave my session" bug; the leave popup was the overlay's
  Disconnect.
- **Player bar**: Spotify's bottom bar renders Spotify's player only. A mirror was added
  in 2.1.0 and removed in 2.1.1 — do not re-add without design; the miniplayer overlay is
  the supported UI.
- **Test environment**: `AbortSignal` is absent in some CEF builds, so guard
  `AbortSignal.timeout`; the test sandbox now provides it, but real CEF may not.
- **Never disable validation** to make a test pass; fix the fixture instead. Several tests
  assert exact error codes/messages (`PORT_CONFLICT`, `BAD_ROLE`, `No Local Sync daemon`,
  `Spotify currently has the extension file open`).

## 14. Glossary

- **Host**: PC running the daemon and the host engine; owns the library and playback.
- **Guest / listener**: PC joining `wss://<host>:<servePort>/ws`; streams local files.
- **Serve**: `tailscale serve --bg --https=<servePort> http://127.0.0.1:<daemonPort>`.
- **Beacon**: `/here` report from the extension; source of the panel's role knowledge.
- **golive**: panel action that chains install → serve → apply.
- **Miniplayer**: floating overlay shown while a local track plays on the guest.
- **Stable snapshot**: `dist/tailscale-local-sync-vX.Y.Z-source.zip` rollback archive.
- **Portable package**: zip with bundled `runtime/node.exe`, deps, launcher, README-PORTABLE.
