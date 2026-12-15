# Changelog

## 1.1.0 — stable baseline

The version that first worked end to end on a real tailnet (90-track library,
guest joined over Tailscale Serve). Frozen as the rollback point.

**Daemon**
- Library index (mp3/flac/m4a/ogg/opus/wav/wma/aiff/ape/wv), metadata + embedded art, disk cache keyed by size+mtime, filesystem watching
- HTTP Range streaming with CORS, `/meta`, `/art`, `/library`, `/resolve`, `/health`
- WebSocket relay: one host, many guests, late-join replay, heartbeat with 3-strike tolerance
- Control panel (`/`): Go live, six setup steps, Status, Listener, FAQ
- Setup automation: install/reinstall extension, `spicetify apply`, `tailscale serve`, firewall rule, Desktop shortcut, autostart, restart, stop
- Exposure control: loopback bind by default (one tailnet port), or direct
- Diagnostics: presence beacon, port discovery, `scripts/diagnose.ps1`

**Extension (v1.1.0)**
- Top bar button with status colours, `Ctrl+Shift+L`, floating fallback
- Host mode: player hooks, seek detection, daemon-side metadata (real durations)
- Guest mode: catalog via Spotify, local files streamed over HTTPS, 1.5 s drift tolerance, overlay with cover art
- Mixed-content guard, reconnect backoff, guest link + invite copy

**Fixes worth remembering**
- Top bar button vanished because `element.innerHTML` destroyed the inner `<button>`
- Default port moved off 8080 (Steam's CEF debug server occupies it); auto-fallback added
- Guests must use `https://` — Spotify's page blocks `ws://` to non-localhost
- Installer retries via temp+rename when Spotify holds the extension file open
- Firewall script now defaults to 47821 and removes the retired 8080 rule

## 2.1.1

- **The player-bar mirror is gone.** It covered Spotify's real transport with a
  painted copy, which fought the theme and lost the native feel; the floating
  miniplayer (cover, title, artist, elapsed / total, progress, Resync, Disconnect)
  is the only local-playback UI again. Nothing else changed.

## 2.1.0

- **The bottom player bar now reflects the local track.** Spotify's now-playing bar
  renders Spotify's own player, which is paused while we stream, so a mirror is
  painted over the left/centre of the bar: cover art, title, artist · album, elapsed /
  total time and a progress fill driven by the actual audio element. It is
  `pointer-events: none`, so the real transport, volume and queue controls underneath
  still work, and it removes itself the moment a catalog track takes over. Position is
  recomputed on every guest tick, so resizing the window or Spotify re-rendering the bar
  does not leave it misplaced.
- Version bumped so this build is distinguishable from the 2.0.0 "no autojoin" build.

## 2.0.0

Consent and control fixes after the first two-PC session:

- **Host / listener role is explicit.** The panel header has **Auto · Host · Listener**.
  *Auto* infers from the extension's beacon; *Host* or *Listener* overrides it and is
  remembered. The Serve banner only appears for a PC that intends to host, so a
  listener machine is never told to repair Serve. `GET/POST /api/role`.
- **Serve repair does exactly one thing.** The banner's button now runs the new
  `scripts/serve-repair.ps1`: `tailscale serve --bg --https=<servePort>
  http://127.0.0.1:<daemonPort>` plus `tailscale serve status`, with no firewall
  change. The firewall variant moved to a secondary **Also fix firewall…** button
  (`scripts/admin-fix.ps1`), since with the loopback bind it is not needed.

- **Install failures are diagnosed, not guessed.** The daemon probes whether it can
  write to `%APPDATA%` at all; when it cannot (a sandboxed terminal, a service, or
  another account) the panel shows *“This daemon cannot write to your profile”* and the
  install error says to start the app by double-clicking `Start Local Sync.cmd`.
  `describeWriteFailure`/`scripts/diagnose.ps1` report the same, and the distinction
  between “Spotify holds the file” and “this process has no rights” is now explicit.

- **No more auto-join.** A guest never connects on its own: not on Spotify start, not
  when the host begins hosting, not after a drop. The saved host stays prefilled and
  the Join button is the only way in. (`autoConnect` is gone; saved guest sessions are
  downgraded to idle on load.)
- **Disconnect is final.** The overlay button is now **Disconnect** (was *Leave*), the
  modal's Join turns into **Disconnect** while joined, and either one stops the client
  so nothing reconnects until Join is pressed again.
- **Session end stops the loop.** When the host ends the session, the guest goes idle
  with *“The host ended the session — press Join to reconnect”* instead of retrying.
- **Retry cap.** A join gives up after 6 attempts (~75 s) with
  *“Could not reach the host — press Join to try again”*, rather than a permanent
  “connecting…”.
- **The panel now says what this PC is doing.** Under the title:
  *hosting / listening / idle / no extension has reported yet*, plus how long ago the
  extension last checked in — that beacon is exactly how the panel knows the mode.

## 1.2.0

Field feedback from the first real two-machine session:

- **Listener machines are left alone.** The “no daemon detected” warning now appears
  only when this PC actually wants to host (host mode, or after a failed Start
  hosting). The panel also stops showing the Serve banner when the extension reports
  guest mode, because a listener never needs Serve locally.
- **Drives are always browsable.** `/api/browse` returns drives and shortcuts for
  every path, not just the filesystem root, and the panel shows them as
  `💽 D:\` / `📁 Music` chips while you are inside a folder. Pasting a path is no
  longer the only way out of C:.
- **Host health check before joining.** The Join row gained **Test host**; Join now
  probes `/health` first and reports “Not reachable — <reason>” (timeout, HTTP status,
  wrong service, or an `http://` link that Spotify will block) instead of retrying
  forever.
- **Disconnect.** The Join button becomes **Disconnect** as soon as a join starts,
  including during the retry loop, so “connecting…” can always be cancelled.
- Panel: Serve repair banner, exposure toggle and stop control (shipped in 1.1.x
  builds but documented here), `scripts/diagnose.ps1`, and live `WELCOME.libraryCount`.
