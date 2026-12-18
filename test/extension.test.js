import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { rm } from 'node:fs/promises';
import { makeDefaultLibrary, makeTempMusicDir, startTestDaemon } from './helpers/harness.js';
import { makeMp3 } from './helpers/fixtures.js';
import { loadExtension, readExtensionSource, waitUntil } from './helpers/extension-loader.js';
import { TestClient } from './helpers/ws-client.js';

let daemon;
let musicDir;
let tracks;

before(async () => {
  musicDir = await makeDefaultLibrary();
  daemon = await startTestDaemon({ musicDirs: [musicDir] });
  tracks = daemon.library.publicTracks();
});

after(async () => {
  try {
    await daemon?.dispose();
  } finally {
    await rm(musicDir, { recursive: true, force: true });
  }
});

function localUriFor(track) {
  return `spotify:local:${encodeURIComponent(track.artist || '')}:${encodeURIComponent(track.album || '')}:${encodeURIComponent(track.title)}:${Math.round(track.durationMs / 1000)}`;
}

function hostItemFor(track) {
  return {
    uri: localUriFor(track),
    // Spotify leaves these empty for local files; the extension must fall back
    // to the URI's own components.
    metadata: { title: '', artist_name: '', album_title: '', duration: track.durationMs },
    duration: { milliseconds: track.durationMs },
  };
}

function syncFrame({ localTrackId, trackType = 'local', isPlaying = true, positionMs = 42000, spotifyUri = 'spotify:local:A:B:C:180', metadata }) {
  return {
    type: 'SYNC_STATE',
    timestamp: Date.now(),
    payload: {
      sourceNode: 'host-test',
      isPlaying,
      positionMs,
      trackType,
      spotifyUri,
      localTrackId,
      metadata: metadata ?? { title: 'First Song', artist: 'Artist One', album: 'Album A', durationMs: 180000 },
    },
  };
}

describe('extension module', () => {
  it('is valid JavaScript', async () => {
    const source = await readExtensionSource();
    assert.ok(source.includes('Tailscale Local Sync'));
    assert.doesNotThrow(() => new vm.Script(source, { filename: 'local-sync.js' }));
  });

  it('exposes debug internals', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      assert.equal(typeof extension.api.version, 'string');
      assert.equal(typeof extension.internals.parseLocalUri, 'function');
      assert.equal(extension.internals.status.phase, 'off');
    } finally {
      extension.internals.dispose();
    }
  });
});

describe('extension helpers', () => {
  let extension;
  let internals;

  before(async () => {
    extension = await loadExtension({ settings: { mode: 'off' } });
    internals = extension.internals;
  });

  after(() => {
    extension?.internals.dispose();
  });

  it('normalizes host addresses', () => {
    assert.equal(internals.normalizeBaseUrl('my-pc'), 'http://my-pc:47821');
    assert.equal(internals.normalizeBaseUrl('my-pc:9000'), 'http://my-pc:9000');
    assert.equal(internals.normalizeBaseUrl('http://my-pc:8080/'), 'http://my-pc:8080');
    // https keeps the implied 443 (e.g. behind `tailscale serve`)
    assert.equal(internals.normalizeBaseUrl('https://host.tailnet.ts.net'), 'https://host.tailnet.ts.net');
    assert.equal(internals.normalizeBaseUrl('https://host.tailnet.ts.net:8443'), 'https://host.tailnet.ts.net:8443');
    assert.equal(internals.normalizeBaseUrl('   '), '');
  });

  it('derives the websocket url', () => {
    assert.equal(internals.wsUrlFor('http://my-pc:47821'), 'ws://my-pc:47821/ws');
    assert.equal(internals.wsUrlFor('https://host:443'), 'wss://host:443/ws');
    assert.equal(internals.wsUrlFor('https://host.tailnet.ts.net'), 'wss://host.tailnet.ts.net/ws');
    assert.equal(internals.wsUrlFor(''), '');
  });

  it('parses spotify:local URIs', () => {
    const parsed = internals.parseLocalUri('spotify:local:Artist%20One:Album%20A:First+Song:180');
    assert.equal(parsed.artist, 'Artist One');
    assert.equal(parsed.album, 'Album A');
    assert.equal(parsed.title, 'First Song');
    assert.equal(parsed.durationMs, 180000);
    assert.equal(internals.parseLocalUri('spotify:track:abc'), null);
  });

  it('classifies track types', () => {
    assert.equal(internals.classifyUri('spotify:local:A:B:C:1'), 'local');
    assert.equal(internals.classifyUri('spotify:track:4uLU6hMCjMI75M1A2tKUQC'), 'catalog');
    assert.equal(internals.classifyUri(undefined), 'catalog');
  });

  it('computes latency-compensated positions', () => {
    const payload = { positionMs: 10000, isPlaying: true, metadata: { durationMs: 60000 } };
    assert.equal(internals.computeTargetPosition(payload, 1000, 2000), 11000);
    assert.equal(internals.computeTargetPosition({ ...payload, isPlaying: false }, 1000, 9000), 10000);
    assert.equal(internals.computeTargetPosition(payload, 1000, 120000), 60000);
  });

  it('applies the 1.5s drift tolerance', () => {
    assert.equal(internals.shouldCorrectDrift(10000, 11000), false);
    assert.equal(internals.shouldCorrectDrift(10000, 11600), true);
    assert.equal(internals.shouldCorrectDrift(10000, 8600), false);
    assert.equal(internals.shouldCorrectDrift(Number.NaN, 1000), false);
  });

  it('formats times like the player bar', () => {
    assert.equal(internals.formatTime(0), '0:00');
    assert.equal(internals.formatTime(61000), '1:01');
    assert.equal(internals.formatTime(3599000), '59:59');
  });

  it('builds a copy-pasteable invite', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const text = extension.internals.buildInvite('https://host.tailnet.ts.net:8443');
      assert.match(text, /https:\/\/host\.tailnet\.ts\.net:8443/);
      assert.match(text, /Ctrl\+Shift\+L/);
      assert.match(text, /Join a host/);
    } finally {
      extension.internals.dispose();
    }
  });

  it('mints a stable node name', () => {
    assert.match(internals.settings.nodeName, /^spotify-[a-z0-9]{4}$/);
    const stored = JSON.parse(extension.storage.get(internals.STORAGE_KEY));
    assert.equal(stored.nodeName, internals.settings.nodeName);
  });
});

describe('top bar button', () => {
  it('creates a working button that survives Spicetify re-mounting', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const buttons = extension.spicetify.topbarButtons;
      assert.equal(buttons.length, 1, 'exactly one top bar button');

      const button = buttons[0];
      assert.equal(typeof button.button, 'object', 'wrapper exposes .button');
      assert.ok(button.button.innerHTML.includes('<svg'), 'icon SVG is written into the inner button');
      assert.ok(button.element.isConnected, 'button element is mounted in the action bar');

      // The regression: assigning element.innerHTML used to delete the inner
      // button, so this remount pass threw and the button never appeared.
      assert.doesNotThrow(() => extension.spicetify.Spicetify.Topbar.__remount());
      assert.ok(button.element.querySelector('button'), 'inner <button> still present after remount');

      assert.match(button.button.getAttribute('aria-label'), /Local Sync/);
      assert.equal(button.button.style.color, '#a7a7a7', 'disconnected state colours the icon');
    } finally {
      extension.internals.dispose();
    }
  });

  it('opens the settings modal when clicked', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const button = extension.spicetify.topbarButtons[0];
      button.button.onclick();
      assert.equal(extension.spicetify.calls.popups.length, 1);
      assert.equal(extension.spicetify.calls.popups[0].title, 'Tailscale Local Sync');
      assert.ok(extension.spicetify.calls.popups[0].content, 'modal gets a DOM element');
    } finally {
      extension.internals.dispose();
    }
  });

  it('recolours when the session state changes', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const button = extension.spicetify.topbarButtons[0];
      extension.internals.setPhase('hosting');
      extension.internals.status.guests = 2;
      extension.internals.renderTopbar();
      assert.equal(button.button.style.color, '#1ed760');
      assert.match(button.button.getAttribute('aria-label'), /Hosting · 2 guests/);

      extension.internals.setPhase('off');
      assert.equal(button.button.style.color, '#a7a7a7');
      assert.match(button.button.getAttribute('aria-label'), /Disconnected/);
    } finally {
      extension.internals.dispose();
    }
  });
  it('registers Ctrl+Shift+L as an entry point', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const shortcuts = extension.spicetify.calls.shortcuts;
      assert.equal(shortcuts.length, 1);
      assert.equal(shortcuts[0].keys.key, 'L');
      assert.equal(shortcuts[0].keys.ctrl, true);
      assert.equal(shortcuts[0].keys.shift, true);

      shortcuts[0].callback();
      assert.equal(extension.spicetify.calls.popups.length, 1);
      assert.equal(extension.spicetify.calls.popups[0].title, 'Tailscale Local Sync');
    } finally {
      extension.internals.dispose();
    }
  });

  it('falls back to the floating pill when the top bar has no layout box', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const button = extension.spicetify.topbarButtons[0];
      // Simulate a collapsed/hidden action bar: attached, but zero-sized.
      button.element.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });

      assert.equal(extension.internals.verifyTopbarVisible(), true, 'fallback creation succeeds');
      const fallback = extension.dom.document.getElementById('tls-fallback-btn');
      assert.ok(fallback, 'a floating Local Sync button should exist');
      assert.equal(fallback.isConnected, true);
      assert.match(fallback.title, /Tailscale Local Sync/);
    } finally {
      extension.internals.dispose();
    }
  });
});

describe('mixed content guard', () => {
  it('explains an blocked ws:// join instead of retrying forever', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      // Chromium throws synchronously for ws:// from an https:// page.
      extension.sandbox.WebSocket = function BlockedWebSocket() {
        throw new Error("Failed to construct 'WebSocket': An insecure WebSocket connection may not be initiated from a page loaded over HTTPS.");
      };

      extension.internals.joinSession('desktop-f1buu3o:8080');

      assert.match(extension.internals.status.lastError, /ws:\/\//);
      assert.match(extension.internals.status.lastError, /https:\/\//);
      assert.equal(extension.internals.status.phase, 'error', 'phase must show the error, not "connecting"');
    } finally {
      extension.internals.dispose();
    }
  });

  it('treats localhost ws:// as fine and flags remote ws://', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      assert.equal(extension.internals.insecureWebSocketHint('ws://127.0.0.1:8080/ws'), '');
      assert.equal(extension.internals.insecureWebSocketHint('wss://desktop:8443/ws'), '');
      assert.match(extension.internals.insecureWebSocketHint('ws://desktop:8080/ws'), /https/);
    } finally {
      extension.internals.dispose();
    }
  });

  it('refuses a non-loopback http:// host link before probing it', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const remote = await extension.internals.checkHost('http://192.168.1.50:47821');
      assert.equal(remote.reachable, false);
      assert.match(remote.error, /must start with https:\/\//);

      // Loopback http:// is the local daemon path and is probed (and fails on port 1,
      // not with the mixed-content refusal).
      const local = await extension.internals.checkHost('http://127.0.0.1:1');
      assert.equal(local.reachable, false);
      assert.doesNotMatch(local.error, /must start with https:\/\//);
    } finally {
      extension.internals.dispose();
    }
  });
});

describe('daemon info', () => {
  it('reads the HTTPS guest link the daemon computed', async () => {
    const localDaemon = await startTestDaemon({
      musicDirs: [musicDir],
      extraConfig: { publicHost: 'obz-laptop.tailbef6a.ts.net', servePort: 8443 },
    });
    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'off', hostBase: localDaemon.baseUrl },
        daemonBase: localDaemon.baseUrl,
      });
      await extension.internals.refreshDaemonInfo();
      assert.equal(extension.internals.status.guestUrl, 'https://obz-laptop.tailbef6a.ts.net:8443');
      assert.equal(extension.internals.status.libraryTracks, 4);
    } finally {
      extension?.internals.dispose();
      await localDaemon.dispose();
    }
  });
});

describe('daemon discovery', () => {
  it('builds a probe list from the configured port plus the default range', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const ports = extension.internals.candidatePorts('http://127.0.0.1:47825');
      assert.equal(ports[0], 47825, 'configured port is tried first');
      assert.ok(ports.includes(47826), 'the next port is tried (daemon fallback)');
      assert.ok(ports.includes(47821), 'the default port range is tried too');
      assert.equal(new Set(ports).size, ports.length, 'no duplicates');
    } finally {
      extension.internals.dispose();
    }
  });

  it('keeps the configured address when it answers', async () => {
    const localDaemon = await startTestDaemon({ musicDirs: [musicDir] });
    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'off', hostBase: localDaemon.baseUrl },
        daemonBase: localDaemon.baseUrl,
      });
      assert.equal(await extension.internals.resolveDaemonBase(), localDaemon.baseUrl);
    } finally {
      extension?.internals.dispose();
      await localDaemon.dispose();
    }
  });

  it('health-checks a host before joining', async () => {
    const extension = await loadExtension({ settings: { mode: 'off' } });
    try {
      const good = await extension.internals.checkHost(daemon.baseUrl);
      assert.equal(good.reachable, true);
      assert.equal(typeof good.nodeName, 'string');
      assert.equal(typeof good.tracks, 'number');

      const bad = await extension.internals.checkHost('https://203.0.113.9:8443');
      assert.equal(bad.reachable, false);
      assert.equal(typeof bad.error, 'string');
      assert.ok(bad.error.length > 0);
    } finally {
      extension.internals.dispose();
    }
  });

  it('never joins a host without an explicit click', async () => {
    const localDaemon = await startTestDaemon({ musicDirs: [musicDir] });
    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: localDaemon.baseUrl },
        daemonBase: localDaemon.baseUrl,
      });
      // A saved guest session must not reconnect on load; the address is kept for
      // convenience but the user has to press Join.
      assert.equal(extension.internals.settings.mode, 'off');
      assert.equal(extension.internals.status.phase, 'off');
      assert.equal(extension.internals.guestEngine?.client ?? null, null);
      assert.equal(extension.internals.settings.joinBase, localDaemon.baseUrl, 'the last host stays prefilled');
    } finally {
      extension?.internals.dispose();
      await localDaemon.dispose();
    }
  });

  it('says so when there is no daemon to host with', async () => {
    // TEST-NET-3: guaranteed unreachable, and not loopback, so port discovery
    // never runs and picks up whatever daemon happens to be on this machine.
    const extension = await loadExtension({
      settings: { mode: 'off', hostBase: 'http://203.0.113.9:47821' },
      daemonBase: 'http://203.0.113.9:47821',
    });
    try {
      await extension.internals.startHosting();
      assert.equal(extension.internals.status.phase, 'error');
      assert.match(extension.internals.status.lastError, /No Local Sync daemon/i);
      assert.match(extension.internals.status.lastError, /Start the app/i);
    } finally {
      extension.internals.dispose();
    }
  });

  it('never scans for a remote host', async () => {
    // TEST-NET-3 address: unreachable, and not loopback, so no probing should occur.
    const extension = await loadExtension({
      settings: { mode: 'off', hostBase: 'http://203.0.113.9:47821' },
      daemonBase: 'http://203.0.113.9:47821',
    });
    try {
      assert.equal(await extension.internals.resolveDaemonBase(), 'http://203.0.113.9:47821');
    } finally {
      extension.internals.dispose();
    }
  });
});

describe('host mode against a live daemon', () => {
  it('resolves the local file and broadcasts it to guests', async () => {
    const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'guest-host-test' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'host', hostBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { data: { item: hostItemFor(track) }, playing: true, progress: 42000 },
      });
      const frame = await guest.waitFor('SYNC_STATE', 8000);
      assert.equal(frame.payload.trackType, 'local');
      assert.equal(frame.payload.localTrackId, track.id, 'host must resolve the real daemon track id');
      assert.equal(frame.payload.spotifyUri, hostItemFor(track).uri);
      assert.equal(frame.payload.metadata.title, 'First Song', 'falls back to URI metadata');
      assert.equal(frame.payload.metadata.artist, 'Artist One');
      assert.ok(Math.abs(frame.payload.positionMs - 42000) < 1500, `position ${frame.payload.positionMs}`);

      await waitUntil(() => extension.internals.status.phase === 'hosting', { label: 'hosting phase' });
      await waitUntil(() => extension.internals.status.guests === 1, { label: 'guest count' });
    } finally {
      extension?.internals.dispose();
      guest.close();
    }
  });

  it('takes the duration from the daemon when Spotify reports none', async () => {
    const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'guest-duration' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'host', hostBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        // No duration anywhere in Spotify's own item, like a real local file.
        player: {
          data: { item: { uri: localUriFor(track), metadata: { title: '', artist_name: '', album_title: '' } } },
          playing: true,
          progress: 1000,
        },
      });
      const frame = await guest.waitFor('SYNC_STATE', 8000);
      assert.equal(frame.payload.metadata.durationMs, track.durationMs);
      assert.ok(frame.payload.metadata.durationMs > 0, 'duration must not be zero');
    } finally {
      extension?.internals.dispose();
      guest.close();
    }
  });

  it('reports catalog tracks and player events', async () => {
    const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'guest-events' });
    const track = tracks.find((candidate) => candidate.title === 'Second Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'host', hostBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: {
          data: {
            item: {
              uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
              metadata: { title: 'Catalog Track', artist_name: 'Someone', album_title: 'Some Album', duration: 200000 },
            },
          },
          playing: true,
          progress: 10000,
        },
      });
      const first = await guest.waitFor('SYNC_STATE', 8000);
      assert.equal(first.payload.trackType, 'catalog');
      assert.equal(first.payload.localTrackId, null);

      // The host tick re-sends roughly once a second with the fresh position.
      extension.spicetify.state.progress = 60000;
      const second = await guest.waitFor('SYNC_STATE', 6000);
      assert.ok(second.payload.positionMs >= 59000, `got ${second.payload.positionMs}`);

      extension.spicetify.state.data = { item: hostItemFor(track) };
      extension.spicetify.player.emit('songchange');
      const third = await guest.waitFor('SYNC_STATE', 6000);
      assert.equal(third.payload.event, 'TRACK_CHANGE');
      assert.equal(third.payload.localTrackId, track.id);

      extension.spicetify.state.playing = false;
      extension.spicetify.player.emit('onplaypause');
      const fourth = await guest.waitFor('SYNC_STATE', 6000);
      assert.equal(fourth.payload.event, 'PAUSE');
      assert.equal(fourth.payload.isPlaying, false);
    } finally {
      extension?.internals.dispose();
      guest.close();
    }
  });
});

describe('guest mode against a live daemon', () => {
  it('streams a local file from the host and pauses Spotify', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-mode-host' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: true, progress: 0 },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({ localTrackId: track.id }));
      await waitUntil(() => extension.internals.status.phase === 'connected', { label: 'connected phase' });

      await waitUntil(() => extension.audioElements()[0]?.src, { label: 'audio element' });
      const audio = extension.audioElements()[0];
      assert.equal(audio.src, `${daemon.baseUrl}/stream/${track.id}`);
      assert.ok(extension.spicetify.calls.pause > 0, 'Spotify should be paused while streaming');

      audio.dispatchEvent({ type: 'canplay' });
      assert.equal(audio.paused, false, 'audio should be playing after canplay');
      assert.ok(audio.currentTime > 40 && audio.currentTime < 50, `expected ~42s, got ${audio.currentTime}`);

      const overlay = extension.dom.document.getElementById('tls-overlay');
      assert.ok(overlay, 'overlay should exist');
      assert.equal(overlay.style.display, 'block');
      assert.equal(overlay.querySelector('.tls-ov-title').textContent, 'First Song');
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });

  it('corrects drift beyond 1.5s without chasing small offsets', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-drift-host' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: false },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({ localTrackId: track.id, positionMs: 30000 }));
      await waitUntil(() => extension.audioElements()[0]?.src, { label: 'audio element' });
      const audio = extension.audioElements()[0];
      audio.dispatchEvent({ type: 'canplay' });
      await waitUntil(() => audio.currentTime > 25, { label: 'initial seek' });

      // 1s of drift: below tolerance, the playhead must merely keep running.
      const before = audio.currentTime;
      audio.currentTime = before - 1;
      host.send(syncFrame({ localTrackId: track.id, positionMs: 30000 }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const advanced = audio.currentTime - (before - 1);
      assert.ok(advanced < 1.4, `small drift should not be chased (advanced ${advanced.toFixed(2)}s)`);

      // 6s of drift: must be corrected back to the host position.
      audio.currentTime = 5;
      host.send(syncFrame({ localTrackId: track.id, positionMs: 30000 }));
      await waitUntil(() => audio.currentTime > 20, { label: 'drift correction', timeoutMs: 4000 });
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });

  it('learns the duration from the stream when the host sends none', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-duration-host' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: false },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({
        localTrackId: track.id,
        metadata: { title: 'First Song', artist: 'Artist One', album: 'Album A', durationMs: null },
      }));
      await waitUntil(() => extension.audioElements()[0]?.src, { label: 'audio element' });

      const audio = extension.audioElements()[0];
      audio.duration = 180; // the stream reports 3:00
      audio.dispatchEvent({ type: 'durationchange' });

      const overlay = extension.dom.document.getElementById('tls-overlay');
      const time = overlay.querySelector('.tls-ov-time');
      await waitUntil(() => /3:00/.test(time.textContent), { label: 'duration from the stream' });
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });

  it('switches back to native Spotify playback for catalog tracks', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-catalog-host' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');

    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: true },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({ localTrackId: track.id }));
      await waitUntil(() => extension.audioElements()[0]?.src, { label: 'audio src' });
      const audio = extension.audioElements()[0];

      const catalogUri = 'spotify:track:0BxE4FqsDD1Ot4YuBXwAPp';
      host.send(syncFrame({ trackType: 'catalog', localTrackId: null, spotifyUri: catalogUri, positionMs: 30000 }));
      await waitUntil(() => extension.spicetify.calls.playUri.includes(catalogUri), { label: 'playUri' });
      await waitUntil(() => audio.src === '', { label: 'audio teardown' });
      assert.equal(audio.paused, true, 'local stream must stop when Spotify takes over');

      const overlay = extension.dom.document.getElementById('tls-overlay');
      assert.equal(overlay.style.display, 'none', 'overlay hides for catalog playback');
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });

  it('warns instead of playing when the host file is unresolved', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-missing-host' });
    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: false },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({ localTrackId: null, metadata: { title: 'Mystery Track' } }));
      await waitUntil(
        () => extension.spicetify.calls.notifications.some((entry) => /not in its library/i.test(entry.message)),
        { label: 'missing-file notification' },
      );
      assert.equal(extension.audioElements().length, 0, 'no audio element should be created');
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });


  it('stops the stream when the host ends the session', async () => {
    const host = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'guest-end-host' });
    const track = tracks.find((candidate) => candidate.title === 'First Song');
    let extension;
    try {
      extension = await loadExtension({
        settings: { mode: 'guest', joinBase: daemon.baseUrl },
        daemonBase: daemon.baseUrl,
        player: { playing: true },
      });
      // v2: joining is explicit — a saved session never connects on its own.
      await extension.internals.joinSession(daemon.baseUrl);
      await host.waitFor('GUEST_JOINED', 8000);
      host.send(syncFrame({ localTrackId: track.id }));
      await waitUntil(() => extension.audioElements()[0]?.src, { label: 'audio element' });
      const audio = extension.audioElements()[0];

      host.send({ type: 'SESSION_END', payload: {} });
      await waitUntil(() => audio.src === '', { label: 'stream stopped' });
      assert.equal(audio.paused, true);
    } finally {
      extension?.internals.dispose();
      host.close();
    }
  });
});

describe('bidirectional takeover', () => {
  let daemonA;
  let daemonB;
  let dirB;
  let tracksA;
  let trackA;
  let trackB;
  let streamBaseA;
  let streamBaseB;

  before(async () => {
    dirB = await makeTempMusicDir({
      'Guest Artist/Guest Album/01 - Guest Only.mp3': makeMp3({
        title: 'Guest Only',
        artist: 'Guest Artist',
        album: 'Guest Album',
        frames: 60,
      }),
    });
    daemonA = await startTestDaemon({
      musicDirs: [musicDir],
      extraConfig: { publicHost: 'a.tailnet.test', servePort: 8443 },
    });
    daemonB = await startTestDaemon({
      musicDirs: [dirB],
      extraConfig: { publicHost: 'b.tailnet.test', servePort: 8443 },
    });
    tracksA = daemonA.library.publicTracks();
    trackA = tracksA.find((candidate) => candidate.title === 'First Song');
    trackB = daemonB.library.publicTracks().find((candidate) => candidate.title === 'Guest Only');
    streamBaseA = 'https://a.tailnet.test:8443';
    streamBaseB = 'https://b.tailnet.test:8443';
  });

  after(async () => {
    try {
      await daemonA?.dispose();
    } finally {
      try {
        await daemonB?.dispose();
      } finally {
        await rm(dirB, { recursive: true, force: true });
      }
    }
  });

  function catalogItem(uri, title) {
    return { uri, metadata: { title, artist_name: 'Catalog Artist', album_title: 'Catalog Album', duration: 200000 } };
  }

  it('hands playback both ways with a local file that exists on only the new source disk', async () => {
    const hostExt = await loadExtension({
      settings: { mode: 'host', hostBase: daemonA.baseUrl, nodeName: 'node-a' },
      daemonBase: daemonA.baseUrl,
      player: { data: { item: hostItemFor(trackA) }, playing: true, progress: 42000, volume: 0.7 },
    });
    let guestExt;
    try {
      guestExt = await loadExtension({
        settings: { mode: 'off', hostBase: daemonB.baseUrl, joinBase: daemonA.baseUrl, nodeName: 'node-b' },
        daemonBase: daemonB.baseUrl,
        player: { data: { item: hostItemFor(trackB) }, playing: false, progress: 5000, volume: 0.7 },
      });
      await waitUntil(() => hostExt.internals.status.phase === 'hosting' && hostExt.internals.status.actingAs === 'source', {
        label: 'host source',
      });
      await guestExt.internals.joinSession(daemonA.baseUrl);
      await waitUntil(() => guestExt.internals.status.phase === 'connected' && guestExt.internals.status.actingAs === 'listener', {
        label: 'guest listener',
      });
      await waitUntil(() => guestExt.audioElements()[0]?.src, { label: 'guest loads host stream' });
      assert.equal(guestExt.audioElements()[0].src, `${streamBaseA}/stream/${trackA.id}`);

      // The listener presses play on its own local file: it takes the floor.
      guestExt.spicetify.state.playing = true;
      guestExt.spicetify.player.emit('onplaypause');

      await waitUntil(() => hostExt.audioElements()[0]?.src === `${streamBaseB}/stream/${trackB.id}`, {
        label: 'old source now listens to the guest file',
      });
      assert.equal(guestExt.internals.status.actingAs, 'source');
      assert.equal(hostExt.internals.status.actingAs, 'listener');
      assert.equal(hostExt.spicetify.state.playing, false, 'the old source Spotify is paused');
      assert.ok(hostExt.spicetify.calls.pause > 0, 'Spicetify.Player.pause was called');
      assert.equal(guestExt.audioElements()[0].src, '', 'the new source stops its listener stream');
      const guestAudio = guestExt.audioElements()[0];
      assert.ok(guestAudio);

      const hostOverlay = hostExt.dom.document.getElementById('tls-overlay');
      await waitUntil(() => hostOverlay?.querySelector('.tls-ov-title')?.textContent === 'Guest Only', {
        label: 'host overlay shows guest track',
      });

      // Now the original host presses play on its own file: the floor flips back.
      hostExt.spicetify.state.data = { item: hostItemFor(trackA) };
      hostExt.spicetify.state.progress = 7000;
      hostExt.spicetify.state.playing = true;
      hostExt.spicetify.player.emit('onplaypause');

      await waitUntil(() => guestExt.audioElements()[0]?.src === `${streamBaseA}/stream/${trackA.id}`, {
        label: 'guest now listens to the host file',
      });
      assert.equal(hostExt.internals.status.actingAs, 'source');
      assert.equal(guestExt.internals.status.actingAs, 'listener');
      assert.equal(guestExt.spicetify.state.playing, false, 'the guest Spotify is paused');
      assert.ok(guestExt.spicetify.calls.pause > 0, 'Spicetify.Player.pause was called on the guest');
    } finally {
      guestExt?.internals.dispose();
      hostExt.internals.dispose();
    }
  });

  it('does not flip the floor when both fake players emit PROGRESS ticks', async () => {
    const hostExt = await loadExtension({
      settings: { mode: 'host', hostBase: daemonA.baseUrl, nodeName: 'tick-a' },
      daemonBase: daemonA.baseUrl,
      player: { data: { item: hostItemFor(trackA) }, playing: true, progress: 1000, volume: 0.7 },
    });
    let guestExt;
    try {
      guestExt = await loadExtension({
        settings: { mode: 'off', hostBase: daemonB.baseUrl, joinBase: daemonA.baseUrl, nodeName: 'tick-b' },
        daemonBase: daemonB.baseUrl,
        player: { data: { item: hostItemFor(trackB) }, playing: false, progress: 2000, volume: 0.7 },
      });
      const tickBoth = async () => {
        for (let i = 0; i < 9; i += 1) {
          hostExt.spicetify.state.progress += 150;
          hostExt.spicetify.player.emit('onprogress');
          guestExt.spicetify.state.progress += 150;
          guestExt.spicetify.player.emit('onprogress');
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      };
      await waitUntil(() => hostExt.internals.status.actingAs === 'source', { label: 'host source' });
      await guestExt.internals.joinSession(daemonA.baseUrl);
      await waitUntil(() => guestExt.internals.status.actingAs === 'listener', { label: 'guest listener' });
      const hostAudioBefore = guestExt.audioElements()[0]?.src;
      await tickBoth();
      assert.equal(hostExt.internals.status.actingAs, 'source', 'PROGRESS must not steal the floor');
      assert.equal(guestExt.internals.status.actingAs, 'listener');
      assert.equal(guestExt.audioElements()[0]?.src, hostAudioBefore);

      // Only a transport event takes the floor.
      guestExt.spicetify.state.playing = true;
      guestExt.spicetify.player.emit('onplaypause');
      await waitUntil(() => guestExt.internals.status.actingAs === 'source' && hostExt.internals.status.actingAs === 'listener', {
        label: 'guest takes floor',
      });
      await tickBoth();
      assert.equal(guestExt.internals.status.actingAs, 'source', 'PROGRESS must not flip the floor back');
      assert.equal(hostExt.internals.status.actingAs, 'listener');
    } finally {
      guestExt?.internals.dispose();
      hostExt.internals.dispose();
    }
  });

  it('keeps pause, playUri and seek working after catalog playback flips roles', async () => {
    const catalogA = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
    const catalogB = 'spotify:track:0BxE4FqsDD1Ot4YuBXwAPp';
    const hostExt = await loadExtension({
      settings: { mode: 'host', hostBase: daemonA.baseUrl, nodeName: 'cat-a' },
      daemonBase: daemonA.baseUrl,
      player: { data: { item: catalogItem(catalogA, 'Catalog A') }, playing: true, progress: 30000, volume: 0.7 },
    });
    let guestExt;
    try {
      guestExt = await loadExtension({
        settings: { mode: 'off', hostBase: daemonB.baseUrl, joinBase: daemonA.baseUrl, nodeName: 'cat-b' },
        daemonBase: daemonB.baseUrl,
        player: { data: { item: catalogItem(catalogB, 'Catalog B') }, playing: false, progress: 0, volume: 0.7 },
      });
      await waitUntil(() => hostExt.internals.status.phase === 'hosting' && hostExt.internals.status.actingAs === 'source', {
        label: 'host catalog source',
      });
      await guestExt.internals.joinSession(daemonA.baseUrl);
      await waitUntil(() => guestExt.spicetify.calls.playUri.includes(catalogA), { label: 'guest playUri for host catalog' });
      assert.ok(guestExt.spicetify.calls.seek.length > 0, 'guest seeks to the host position');
      assert.equal(guestExt.spicetify.state.playing, true);

      // The programmatic play echo (real Spotify fires onplaypause) must not steal the floor.
      guestExt.spicetify.player.emit('onplaypause');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(guestExt.internals.status.actingAs, 'listener');

      // Wait past the guard, then the listener picks track B and presses play.
      await new Promise((resolve) => setTimeout(resolve, 750));
      guestExt.spicetify.state.data = { item: catalogItem(catalogB, 'Catalog B') };
      guestExt.spicetify.state.progress = 10000;
      guestExt.spicetify.state.playing = true;
      guestExt.spicetify.player.emit('onplaypause');

      await waitUntil(() => hostExt.spicetify.calls.playUri.includes(catalogB), { label: 'old source playUri for guest catalog' });
      await waitUntil(() => hostExt.internals.status.actingAs === 'listener', { label: 'host becomes listener' });
      assert.ok(hostExt.spicetify.calls.seek.length > 0, 'host seeks after the flip');
      assert.equal(guestExt.internals.status.actingAs, 'source');

      // The new source pauses; the old source follows with Spicetify.Player.pause.
      const pausesBefore = hostExt.spicetify.calls.pause;
      guestExt.spicetify.state.playing = false;
      guestExt.spicetify.player.emit('onplaypause');
      await waitUntil(() => hostExt.spicetify.state.playing === false && hostExt.spicetify.calls.pause > pausesBefore, {
        label: 'host paused by remote pause',
      });

      // Wait past the host's programmatic guard, then the host takes the floor back.
      await new Promise((resolve) => setTimeout(resolve, 950));
      const guestPlayUris = guestExt.spicetify.calls.playUri.length;
      const guestSeeks = guestExt.spicetify.calls.seek.length;
      hostExt.spicetify.state.data = { item: catalogItem(catalogA, 'Catalog A') };
      hostExt.spicetify.state.progress = 20000;
      hostExt.spicetify.state.playing = true;
      hostExt.spicetify.player.emit('onplaypause');

      await waitUntil(() => guestExt.spicetify.calls.playUri.length > guestPlayUris, { label: 'guest playUri after flip back' });
      assert.equal(guestExt.spicetify.calls.playUri.at(-1), catalogA);
      await waitUntil(() => guestExt.spicetify.calls.seek.length > guestSeeks, { label: 'guest seeks after flip back' });
      assert.equal(hostExt.internals.status.actingAs, 'source');
      assert.equal(guestExt.internals.status.actingAs, 'listener');
      assert.equal(guestExt.spicetify.state.playing, true);
    } finally {
      guestExt?.internals.dispose();
      hostExt.internals.dispose();
    }
  });
});
