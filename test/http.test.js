import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { startTestDaemon, makeDefaultLibrary, TMP_ROOT } from './helpers/harness.js';
import { makeMp3 } from './helpers/fixtures.js';
import { createRequestHandler } from '../daemon/lib/routes.js';

let daemon;
let musicDir;
let firstTrack;
let wavTrack;
let fakeAppData;
let configPath;

before(async () => {
  musicDir = await makeDefaultLibrary();
  // A throwaway Spicetify profile so setup actions never touch the real one.
  fakeAppData = await mkdtemp(path.join(TMP_ROOT, 'http-appdata-'));
  await mkdir(path.join(fakeAppData, 'spicetify', 'Extensions'), { recursive: true });
  await mkdir(path.join(fakeAppData, 'Spotify', 'Apps', 'xpui', 'extensions'), { recursive: true });
  await writeFile(path.join(fakeAppData, 'spicetify', 'config-xpui.ini'), '[Setting]\nextensions            = adblock.js\n', 'utf8');
  configPath = path.join(fakeAppData, 'config.json');
  await writeFile(configPath, JSON.stringify({ port: 8080, musicDirs: [musicDir] }, null, 2), 'utf8');

  const fakeExec = async (command) => {
    if (command === 'tasklist') return { code: 0, stdout: 'INFO: No tasks are running which match the specified criteria.', stderr: '' };
    return { code: 1, stdout: '', stderr: 'not available in tests' };
  };

  daemon = await startTestDaemon({
    musicDirs: [musicDir],
    configPath,
    setupOptions: { env: { APPDATA: fakeAppData }, exec: fakeExec },
  });
  firstTrack = daemon.library.publicTracks().find((track) => track.title === 'First Song');
  wavTrack = daemon.library.publicTracks().find((track) => track.title === 'Live Recording');
});

after(async () => {
  await daemon?.dispose();
  await rm(musicDir, { recursive: true, force: true });
  await rm(fakeAppData, { recursive: true, force: true });
});

/** Request a literal path (fetch/URL would normalise traversal attempts). */
function rawRequest(urlPath, { method = 'GET', headers = {} } = {}) {
  const { hostname, port } = new URL(daemon.baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Minimal ServerResponse stand-in for direct handler tests. */
function createResponse() {
  return {
    status: null,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    },
    end(body = '') {
      this.body = String(body ?? '');
    },
    destroy() {},
  };
}

describe('GET /health', () => {
  it('reports library and session state', async () => {
    const response = await fetch(`${daemon.baseUrl}/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'tailscale-local-sync');
    assert.equal(body.library.tracks, 4);
    assert.equal(body.length, undefined);
    assert.equal(body.session.hostConnected, false);
    assert.equal(typeof body.nodeName, 'string');
    assert.ok(Array.isArray(body.tailscale.ips));
    assert.equal(body.endpoints.websocket, '/ws');
  });

  it('allows cross-origin reads', async () => {
    const response = await fetch(`${daemon.baseUrl}/health`, { headers: { Origin: 'https://xpui.app.spotify.com' } });
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-expose-headers'), /Content-Range/);
    assert.match(response.headers.get('access-control-allow-headers'), /X-Local-Sync/i);
  });

  it('answers CORS preflight', async () => {
    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://xpui.app.spotify.com', 'Access-Control-Request-Headers': 'range' },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-allow-headers'), /Range/i);
  });

  it('rejects unsupported methods with 405', async () => {
    const response = await fetch(`${daemon.baseUrl}/health`, { method: 'POST' });
    assert.equal(response.status, 405);
  });
});

describe('GET / (control panel)', () => {
  it('serves the panel with setup, status and FAQ tabs', async () => {
    const response = await fetch(`${daemon.baseUrl}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const html = await response.text();
    assert.match(html, /Tailscale Local Sync/);
    assert.match(html, /data-tab="setup"/);
    assert.match(html, /data-tab="listener"/);
    assert.match(html, /data-tab="status"/);
    assert.match(html, /data-tab="faq"/);
    assert.match(html, /Listening only/);
    assert.match(html, /Test link/);
    assert.match(html, /Join a host/);
    assert.match(html, /Go live/);
    assert.match(html, /Copy invite/);
    assert.match(html, /Fix with admin/);
    assert.match(html, /start at sign-in/i);
    assert.match(html, /Guest link/);
    assert.match(html, /api\/status/);
    assert.match(html, /tailscale serve --bg --https=/);
    assert.match(html, /insecure WebSocket/);
    assert.match(html, /Add folder|Browse/);
    assert.match(html, /id="folder-path"/);
    assert.match(html, /Add path/);
    assert.match(html, /browser-list/);
    assert.match(html, /Save folders/);
    assert.match(html, /id="library-spotify-note"/);
    assert.match(html, /Settings → Local Files → Add a source/);
    assert.match(html, /bidirectional playback/i);
    assert.match(html, /id="step-guest"><div class="num">5<\/div>/);
    assert.doesNotMatch(html, /id="step-firewall"/);
    assert.doesNotMatch(html, /Windows firewall/);
    assert.doesNotMatch(html, /firewall-note/);
    assert.doesNotMatch(html, /firewall-cmd/);
    assert.doesNotMatch(html, /btn-copy-firewall/);

    // The panel is one inline script; a typo there would silently break every
    // button, so compile it here.
    const script = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(script, 'panel should contain an inline script');
    assert.doesNotThrow(() => new vm.Script(script[1], { filename: 'panel.js' }));
  });
});

describe('setup API', () => {
  it('reports status as JSON for the panel', async () => {
    const body = await (await fetch(`${daemon.baseUrl}/api/status`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.daemon.port, daemon.port);
    assert.equal(body.library.tracks, 4);
    assert.equal(typeof body.setup.installed, 'boolean');
    assert.equal(body.setup.servePort, 8443);
    assert.equal(body.setup.spotifyRunning, false);
    // The panel needs to know whether this process can touch the profile at all.
    assert.equal(typeof body.setup.writeAccess, 'boolean');
  });

  it('guards setup actions with a local header', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/extension/install`, { method: 'POST' });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'MISSING_HEADER');
  });

  it('refuses setup actions from a non-loopback client even with the header', async () => {
    const handler = createRequestHandler({
      config: { allowOrigins: ['*'], logLevel: 'info', wsPath: '/ws', nodeName: 'test', port: 47821, bind: '127.0.0.1', extensions: [] },
      library: { stats: () => ({}), dirs: [], publicTracks: () => [], search: () => [], getRecord: () => null, publicTrack: () => ({}) },
      hubProvider: () => null,
      portProvider: () => 47821,
      startedAt: Date.now(),
      version: 'test',
      tailscaleIps: [],
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      setup: { role: () => 'auto', setRole: () => 'auto' },
    });
    const response = createResponse();
    await handler(
      { method: 'GET', url: '/api/role', headers: { 'x-local-sync': '1' }, socket: { remoteAddress: '100.64.0.9' } },
      response,
    );
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).error.code, 'LOCAL_ONLY');
  });

  it('rejects GET on setup actions', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/extension/install`, { headers: { 'X-Local-Sync': '1' } });
    assert.equal(response.status, 405);
  });

  it('installs the extension into the Spicetify profile', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/extension/install`, {
      method: 'POST',
      headers: { 'X-Local-Sync': '1' },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.configChanged, true);

    const config = await readFile(path.join(fakeAppData, 'spicetify', 'config-xpui.ini'), 'utf8');
    assert.match(config, /adblock\.js\|local-sync\.js/);

    const status = await (await fetch(`${daemon.baseUrl}/api/status`)).json();
    assert.equal(status.setup.installed, true);
  });

  it('saves the guest host and returns the computed link', async () => {
    const response = await fetch(
      `${daemon.baseUrl}/api/settings?publicHost=${encodeURIComponent('obz-laptop.tailbef6a.ts.net')}&servePort=8443`,
      { method: 'POST', headers: { 'X-Local-Sync': '1' } },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.setup.guestUrl, 'https://obz-laptop.tailbef6a.ts.net:8443');

    const health = await (await fetch(`${daemon.baseUrl}/health`)).json();
    assert.equal(health.guestUrl, 'https://obz-laptop.tailbef6a.ts.net:8443');
  });

  it('refuses to put the HTTPS port on the daemon port', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/settings?servePort=${daemon.port}`, {
      method: 'POST',
      headers: { 'X-Local-Sync': '1' },
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, 'PORT_CONFLICT');
  });

  it('404s unknown API routes', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/nope`, { method: 'POST', headers: { 'X-Local-Sync': '1' } });
    assert.equal(response.status, 404);
  });
});

describe('fresh peer setup', () => {
  it('turns the Serve step and guest link green on a fresh peer without saving publicHost', async () => {
    const peerAppData = await mkdtemp(path.join(TMP_ROOT, 'http-peer-appdata-'));
    await mkdir(path.join(peerAppData, 'spicetify', 'Extensions'), { recursive: true });
    await mkdir(path.join(peerAppData, 'Spotify', 'Apps', 'xpui', 'extensions'), { recursive: true });
    await writeFile(path.join(peerAppData, 'spicetify', 'config-xpui.ini'), '[Setting]\nextensions = adblock.js\n', 'utf8');

    let served = false;
    const probed = [];
    const exec = async (command, args = []) => {
      if (command === 'tailscale' && args[0] === 'status') {
        return { code: 0, stdout: JSON.stringify({ Self: { DNSName: 'peer.tailnet.test.' } }), stderr: '' };
      }
      if (command === 'tailscale' && args[0] === 'serve' && args[1] === '--bg') {
        served = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'tasklist') return { code: 0, stdout: 'INFO: No tasks', stderr: '' };
      if (command === 'spicetify') return { code: 0, stdout: 'ok', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const fetchImpl = async (url) => {
      probed.push(url);
      if (!served) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ service: 'tailscale-local-sync' }) };
    };

    const localDaemon = await startTestDaemon({
      musicDirs: [musicDir],
      extraConfig: { publicHost: '', servePort: 8443 },
      setupOptions: { env: { APPDATA: peerAppData }, exec, fetchImpl },
    });
    try {
      const first = await (await fetch(`${localDaemon.baseUrl}/api/status`)).json();
      assert.equal(first.setup.publicHost, 'peer.tailnet.test');
      assert.equal(first.setup.guestUrl, 'https://peer.tailnet.test:8443');
      assert.equal(first.setup.serveReachable, false);
      assert.ok(probed.includes('https://peer.tailnet.test:8443/health'));

      const goLiveResponse = await fetch(`${localDaemon.baseUrl}/api/golive`, {
        method: 'POST',
        headers: { 'X-Local-Sync': '1' },
      });
      const live = await goLiveResponse.json();
      assert.equal(goLiveResponse.status, 200);
      assert.equal(live.ok, true);
      assert.equal(live.guestUrl, 'https://peer.tailnet.test:8443');
      assert.equal(live.serveReachable, true);

      const after = await (await fetch(`${localDaemon.baseUrl}/api/status`)).json();
      assert.equal(after.setup.publicHost, 'peer.tailnet.test');
      assert.equal(after.setup.guestUrl, 'https://peer.tailnet.test:8443');
      assert.equal(after.setup.serveReachable, true);

      const health = await (await fetch(`${localDaemon.baseUrl}/health`)).json();
      assert.equal(health.guestUrl, 'https://peer.tailnet.test:8443');
    } finally {
      await localDaemon.dispose();
      await rm(peerAppData, { recursive: true, force: true });
    }
  });
});

describe('folder picker', () => {
  const headers = { 'X-Local-Sync': '1' };

  async function browseApi(target) {
    const suffix = target ? `?path=${encodeURIComponent(target)}` : '';
    const response = await fetch(`${daemon.baseUrl}/api/browse${suffix}`, { headers });
    return { status: response.status, body: await response.json() };
  }

  it('lists drives and shortcuts at the root', async () => {
    const { status, body } = await browseApi();
    assert.equal(status, 200);
    assert.equal(body.path, null);
    assert.ok(Array.isArray(body.drives));
    assert.ok(Array.isArray(body.shortcuts));
    assert.ok(body.drives.length >= 1, 'at least the system drive should be listed');
    // Every drive reports whether it is readable, so locked volumes still show up.
    for (const drive of body.drives) assert.equal(typeof drive.locked, 'boolean');
  });

  it('accepts a pasted absolute path', async () => {
    const { status, body } = await browseApi(musicDir);
    assert.equal(status, 200);
    assert.equal(body.path, musicDir);
    assert.ok(Array.isArray(body.dirs));
  });

  it('lists subfolders of a music directory', async () => {
    const { status, body } = await browseApi(musicDir);
    assert.equal(status, 200);
    assert.equal(body.path, musicDir);
    assert.ok(body.dirs.some((entry) => entry.name === 'Artist One'), 'expected the album folder');
    assert.ok(body.dirs.every((entry) => !entry.name.startsWith('.')), 'no hidden folders');
    assert.equal(typeof body.parent, 'string');
    // Drives must remain reachable from inside a folder, not only at the root.
    assert.ok(Array.isArray(body.drives) && body.drives.length > 0, 'drives are included for any path');
    assert.ok(Array.isArray(body.shortcuts));
  });

  it('rejects a path that is not a folder', async () => {
    const notADir = path.join(musicDir, 'notes.txt');
    const { status } = await browseApi(notADir);
    assert.equal(status, 400);
  });

  it('requires the local header like other setup calls', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/browse`);
    assert.equal(response.status, 400);
  });

  it('changes folders live and persists them to config.json', async () => {
    const otherDir = await mkdtemp(path.join(TMP_ROOT, 'other-lib-'));
    await writeFile(path.join(otherDir, 'only.mp3'), makeMp3({ title: 'Only One' }));

    const response = await fetch(`${daemon.baseUrl}/api/library/dirs?dir=${encodeURIComponent(otherDir)}`, {
      method: 'POST',
      headers,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.library.tracks, 1);
    assert.equal(body.persisted, true);

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(saved.musicDirs, [otherDir]);

    // Restore for the remaining tests.
    const restore = await fetch(`${daemon.baseUrl}/api/library/dirs?dir=${encodeURIComponent(musicDir)}`, {
      method: 'POST',
      headers,
    });
    assert.equal((await restore.json()).library.tracks, 4);
  });

  it('rejects a folder that does not exist', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/library/dirs?dir=${encodeURIComponent('C:\\definitely-not-here')}`, {
      method: 'POST',
      headers,
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'BAD_DIR');
  });

  it('rejects an empty folder list', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/library/dirs`, { method: 'POST', headers });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'NO_DIRS');
  });
});

describe('port handling', () => {
  it('moves to the next free port when the requested one is taken', async () => {
    const otherDir = await mkdtemp(path.join(TMP_ROOT, 'port-lib-'));
    await writeFile(path.join(otherDir, 'p.mp3'), makeMp3({ title: 'P' }));

    // Ask a second daemon to bind the port the first one already holds.
    const second = await startTestDaemon({ musicDirs: [otherDir], port: daemon.port });
    try {
      assert.notEqual(second.port, daemon.port, 'must not share a port');
      assert.ok(second.port > daemon.port, `expected a later port, got ${second.port}`);
      const health = await (await fetch(`http://127.0.0.1:${second.port}/health`)).json();
      assert.equal(health.service, 'tailscale-local-sync');
    } finally {
      await second.dispose();
      await rm(otherDir, { recursive: true, force: true });
    }
  });
});

describe('listener link check', () => {
  const headers = { 'X-Local-Sync': '1' };

  async function check(target) {
    const suffix = target === undefined ? '' : `?url=${encodeURIComponent(target)}`;
    const response = await fetch(`${daemon.baseUrl}/api/check${suffix}`, { headers });
    return { status: response.status, body: await response.json() };
  }

  it('confirms a working guest link and reports the host', async () => {
    const { status, body } = await check(daemon.baseUrl);
    assert.equal(status, 200);
    assert.equal(body.reachable, true);
    assert.equal(body.tracks, 4);
    assert.equal(typeof body.nodeName, 'string');
    assert.equal(typeof body.hostConnected, 'boolean');
  });

  it('explains an unreachable link instead of throwing', async () => {
    const { status, body } = await check('http://127.0.0.1:1');
    assert.equal(status, 200);
    assert.equal(body.reachable, false);
    assert.match(body.error, /Could not reach|Timed out/);
  });

  it('validates the pasted value', async () => {
    const missing = await check();
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'MISSING_URL');

    const bad = await check('not a url at all');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'BAD_URL');
  });

  it('requires the local header', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/check?url=${encodeURIComponent(daemon.baseUrl)}`);
    assert.equal(response.status, 400);
  });
});

describe('go live, admin fix and autostart', () => {
  const headers = { 'X-Local-Sync': '1' };

  it('reports every go-live step', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/golive`, { method: 'POST', headers });
    // 200 when everything is ready, 409 when a step needs attention. Either way
    // the report must be complete, which is what this test is about.
    assert.ok([200, 409].includes(response.status), `unexpected status ${response.status}`);
    const body = await response.json();
    assert.equal(body.ok, response.status === 200);
    assert.equal(body.steps.length, 5);
    assert.deepEqual(
      body.steps.map((step) => step.name),
      ['install', 'serve', 'apply', 'invite', 'serve-check'],
    );
    for (const step of body.steps) {
      assert.equal(typeof step.ok, 'boolean');
      assert.equal(typeof step.message, 'string');
    }
    // The extension install succeeds in the fake profile.
    assert.equal(body.steps[0].ok, true);
    assert.equal(typeof body.needsRestart, 'boolean');
  });

  it('asks for one elevation prompt and says so', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/admin-fix`, { method: 'POST', headers });
    const body = await response.json();
    assert.equal(body.prompted, true);
    assert.match(body.message, /prompt|admin/i);
  });

  it('reports and toggles autostart', async () => {
    const before = await (await fetch(`${daemon.baseUrl}/api/autostart`, { headers })).json();
    assert.equal(typeof before.enabled, 'boolean');
    assert.match(before.path, /Startup/i);

    const toggled = await (await fetch(`${daemon.baseUrl}/api/autostart?enabled=1`, { method: 'POST', headers })).json();
    assert.equal(toggled.enabled, true);
    assert.equal(typeof toggled.message, 'string');
  });

  it('guards these actions like the rest', async () => {
    const golive = await fetch(`${daemon.baseUrl}/api/golive`, { method: 'POST' });
    assert.equal(golive.status, 400);
    const admin = await fetch(`${daemon.baseUrl}/api/admin-fix`, { method: 'POST' });
    assert.equal(admin.status, 400);
  });
});

describe('role and serve repair', () => {
  const headers = { 'X-Local-Sync': '1' };

  it('remembers whether this PC is a host or a listener', async () => {
    const initial = await (await fetch(`${daemon.baseUrl}/api/role`, { headers })).json();
    assert.equal(initial.role, 'auto');

    const host = await (await fetch(`${daemon.baseUrl}/api/role?role=host`, { method: 'POST', headers })).json();
    assert.equal(host.role, 'host');
    assert.equal((await (await fetch(`${daemon.baseUrl}/api/role`, { headers })).json()).role, 'host');

    const listener = await (await fetch(`${daemon.baseUrl}/api/role?role=listener`, { method: 'POST', headers })).json();
    assert.equal(listener.role, 'listener');

    const status = await (await fetch(`${daemon.baseUrl}/api/status`, { headers })).json();
    assert.equal(status.setup.role, 'listener', 'the panel reads it back');

    await fetch(`${daemon.baseUrl}/api/role?role=auto`, { method: 'POST', headers });
  });

  it('rejects an unknown role', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/role?role=server`, { method: 'POST', headers });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'BAD_ROLE');
  });

  it('re-runs Serve on request without touching anything else', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/serve/repair`, { method: 'POST', headers });
    const body = await response.json();
    // The fake exec cannot elevate, so this asserts the wiring and the message shape.
    assert.equal(typeof body.ok, 'boolean');
    assert.equal(body.prompted, true);
    assert.match(body.message, /prompt|Serve|admin/i);
    assert.equal(typeof body.servePort, 'number');
    assert.match(body.target, /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('guards both endpoints', async () => {
    assert.equal((await fetch(`${daemon.baseUrl}/api/serve/repair`, { method: 'POST' })).status, 400);
    assert.equal((await fetch(`${daemon.baseUrl}/api/role?role=host`, { method: 'POST' })).status, 400);
  });
});

describe('exposure', () => {
  it('reports and switches between local-only and tailnet', async () => {
    const status = await (await fetch(`${daemon.baseUrl}/api/status`)).json();
    assert.match(status.daemon.bind, /127\.0\.0\.1|0\.0\.0\.0/);

    const toTailnet = await fetch(`${daemon.baseUrl}/api/bind?mode=tailnet`, {
      method: 'POST',
      headers: { 'X-Local-Sync': '1' },
    });
    const body = await toTailnet.json();
    assert.equal(body.ok, true);
    assert.equal(body.bind, '0.0.0.0');
    assert.equal(body.needsRestart, true, 'the running socket cannot change without a restart');
    assert.equal(body.persisted, true);

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.bind, '0.0.0.0');

    // Back to local-only so later assertions see the default posture.
    await fetch(`${daemon.baseUrl}/api/bind?mode=local`, { method: 'POST', headers: { 'X-Local-Sync': '1' } });
    const again = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(again.bind, '127.0.0.1');
  });

  it('guards the exposure change', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/bind?mode=tailnet`, { method: 'POST' });
    assert.equal(response.status, 400);
  });
});

describe('stopping the daemon', () => {
  it('answers first, then shuts down', async () => {
    let quitCalled = false;
    const localDaemon = await startTestDaemon({
      musicDirs: [musicDir],
      quitDaemon: () => {
        quitCalled = true;
      },
    });
    try {
      const response = await fetch(`${localDaemon.baseUrl}/api/quit`, {
        method: 'POST',
        headers: { 'X-Local-Sync': '1' },
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).stopping, true);
      assert.equal(quitCalled, false, 'the response must not be blocked by shutdown');

      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(quitCalled, true, 'shutdown runs shortly after the response');
    } finally {
      await localDaemon.dispose();
    }
  });

  it('guards the stop action', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/quit`, { method: 'POST' });
    assert.equal(response.status, 400);
  });

  it('offers a Stop button in the panel', async () => {
    const html = await (await fetch(`${daemon.baseUrl}/`)).text();
    assert.match(html, /Stop daemon/);
    assert.match(html, /How do I stop it/);
    assert.match(html, /Where is the Start button/);
    assert.match(html, /Create Desktop shortcut/);
    assert.match(html, /Daemon not reachable/);
    assert.match(html, /Reload page/);
    assert.match(html, /Change exposure/);
    assert.doesNotMatch(html, /firewall-note/);
    assert.match(html, /Tailscale Serve is not answering/);
    assert.match(html, /Re-run Tailscale Serve/);
    assert.doesNotMatch(html, /Also fix firewall/);
    assert.doesNotMatch(html, /btn-repair-full/);
    assert.match(html, /This PC is:/);
    assert.match(html, /role-listener/);
    assert.match(html, /stopped working/);
  });

  it('creates a Desktop shortcut on request', async () => {
    const response = await fetch(`${daemon.baseUrl}/api/shortcut`, {
      method: 'POST',
      headers: { 'X-Local-Sync': '1' },
    });
    const body = await response.json();
    // The fake exec reports failure, so this asserts the wiring and message shape.
    assert.equal(typeof body.ok, 'boolean');
    assert.equal(typeof body.message, 'string');
  });
});

describe('GET /library', () => {
  it('lists tracks without leaking paths', async () => {
    const response = await fetch(`${daemon.baseUrl}/library`);
    const body = await response.json();
    assert.equal(body.total, 4);
    assert.equal(body.tracks.length, 4);
    for (const track of body.tracks) {
      assert.equal('path' in track, false);
      assert.ok(track.id);
    }
  });

  it('supports search and paging', async () => {
    const search = await (await fetch(`${daemon.baseUrl}/library?q=first`)).json();
    assert.ok(search.tracks.some((track) => track.title === 'First Song'));

    const page = await (await fetch(`${daemon.baseUrl}/library?limit=2&offset=1`)).json();
    assert.equal(page.tracks.length, 2);
    assert.equal(page.offset, 1);
  });
});

describe('GET /stream/:id', () => {
  it('serves the whole file with audio headers', async () => {
    const record = daemon.library.getRecord(firstTrack.id);
    const expected = await readFile(record.path);
    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(Number(response.headers.get('content-length')), expected.length);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.equals(expected), 'body must match the file bytes');
  });

  it('serves partial content for range requests', async () => {
    const record = daemon.library.getRecord(firstTrack.id);
    const expected = await readFile(record.path);

    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, { headers: { Range: 'bytes=10-29' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes 10-29/${expected.length}`);
    assert.equal(Number(response.headers.get('content-length')), 20);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.equals(expected.subarray(10, 30)));
  });

  it('serves suffix ranges', async () => {
    const record = daemon.library.getRecord(firstTrack.id);
    const expected = await readFile(record.path);
    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, { headers: { Range: 'bytes=-16' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${expected.length - 16}-${expected.length - 1}/${expected.length}`);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.equals(expected.subarray(expected.length - 16)));
  });

  it('rejects unsatisfiable ranges with 416', async () => {
    const record = daemon.library.getRecord(firstTrack.id);
    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, {
      headers: { Range: `bytes=${record.size + 10}-` },
    });
    assert.equal(response.status, 416);
    assert.match(response.headers.get('content-range'), /^bytes \*\//);
  });

  it('answers HEAD without a body', async () => {
    const response = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, { method: 'HEAD' });
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length, 0);
  });

  it('uses the WAV content type for wav files', async () => {
    const response = await fetch(`${daemon.baseUrl}/stream/${wavTrack.id}`);
    assert.equal(response.headers.get('content-type'), 'audio/wav');
  });

  it('supports conditional requests via ETag', async () => {
    const first = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const second = await fetch(`${daemon.baseUrl}/stream/${firstTrack.id}`, { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);
  });
});

describe('GET /meta and /art', () => {
  it('returns metadata with stream and art links', async () => {
    const response = await fetch(`${daemon.baseUrl}/meta/${firstTrack.id}`);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.track.title, 'First Song');
    assert.equal('path' in body.track, false);
    assert.equal(body.links.stream, `/stream/${firstTrack.id}`);
    assert.equal(body.links.art, `/art/${firstTrack.id}`);
  });

  it('serves cached cover art', async () => {
    const response = await fetch(`${daemon.baseUrl}/art/${firstTrack.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.ok(Number(response.headers.get('content-length')) > 0);
    const etag = response.headers.get('etag');
    await response.arrayBuffer();

    const cached = await fetch(`${daemon.baseUrl}/art/${firstTrack.id}`, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
  });

  it('404s when a track has no art', async () => {
    const noArt = daemon.library.publicTracks().find((track) => !track.hasArt);
    const response = await fetch(`${daemon.baseUrl}/art/${noArt.id}`);
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, 'ART_NOT_FOUND');
  });
});

describe('GET /resolve', () => {
  it('resolves a spotify:local URI', async () => {
    const uri = `spotify:local:${encodeURIComponent('Artist One')}:${encodeURIComponent('Album A')}:${encodeURIComponent('First Song')}:2`;
    const response = await fetch(`${daemon.baseUrl}/resolve?uri=${encodeURIComponent(uri)}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.matched, true);
    assert.equal(body.track.id, firstTrack.id);
    assert.equal(body.score, 1);
  });

  it('reports a miss without failing', async () => {
    const response = await fetch(`${daemon.baseUrl}/resolve?uri=${encodeURIComponent('spotify:local:X:Y:Nothing Here:200')}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.matched, false);
    assert.equal(body.track, null);
  });

  it('resolves unstructured queries', async () => {
    const response = await fetch(`${daemon.baseUrl}/resolve?title=Live%20Recording&artist=Wav%20Artist&duration=1`);
    const body = await response.json();
    assert.equal(body.matched, true);
    assert.equal(body.track.title, 'Live Recording');
  });

  it('validates its inputs', async () => {
    const badUri = await fetch(`${daemon.baseUrl}/resolve?uri=${encodeURIComponent('spotify:track:abc')}`);
    assert.equal(badUri.status, 400);

    const missing = await fetch(`${daemon.baseUrl}/resolve`);
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error.code, 'MISSING_QUERY');
  });
});

describe('guest distribution', () => {
  it('serves the extension file with a download filename', async () => {
    const response = await fetch(`${daemon.baseUrl}/extension.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/javascript/);
    assert.match(response.headers.get('content-disposition'), /filename="local-sync\.js"/);
    const text = await response.text();
    assert.match(text, /Tailscale Local Sync/);
    assert.ok(text.length > 10_000, `unexpected extension size ${text.length}`);
  });

  it('serves a self-contained installer addressed to this host', async () => {
    const response = await fetch(`${daemon.baseUrl}/install.ps1`);
    assert.equal(response.status, 200);
    const script = await response.text();
    assert.match(script, /param\(/);
    assert.match(script, /extension\.js/);
    assert.match(script, /config-xpui\.ini/);
    assert.match(script, /spicetify apply/);
    assert.ok(script.includes(`http://127.0.0.1:${daemon.port}`), 'installer should default to the serving host');
  });

  it('advertises both endpoints in /health', async () => {
    const health = await (await fetch(`${daemon.baseUrl}/health`)).json();
    assert.equal(health.endpoints.extension, '/extension.js');
    assert.equal(health.endpoints.installer, '/install.ps1');
  });
});

describe('extension presence beacon', () => {
  it('records a hello and reports it in /health', async () => {
    const before = await (await fetch(`${daemon.baseUrl}/health`)).json();
    assert.equal(before.extension.helloCount, 0);
    assert.equal(before.extension.seenAt, null);

    const hello = await fetch(
      `${daemon.baseUrl}/here?node=test-node&version=1.0.0&mode=host&stage=settled&ui=topbar&mounted=1&rect=1000,12%2024x24&parent=main-actionButtons&offset=yes&reconnects=3&lastClose=1006&acting=listener&sourceNode=node-a&playing=0&uri=spotify%3Atrack%3Aabc&positionMs=42000&audio=1&audioPaused=0&audioTime=43000&audioDuration=180000`,
    );
    assert.equal(hello.status, 204);

    const after = await (await fetch(`${daemon.baseUrl}/health`)).json();
    assert.equal(after.extension.helloCount, 1);
    assert.equal(after.extension.seenNode, 'test-node');
    assert.equal(after.extension.version, '1.0.0');
    assert.equal(after.extension.mode, 'host');
    assert.equal(after.extension.stage, 'settled');
    assert.equal(after.extension.ui, 'topbar');
    assert.equal(after.extension.mounted, true);
    assert.equal(after.extension.rect, '1000,12 24x24');
    assert.equal(after.extension.parent, 'main-actionButtons');
    assert.equal(after.extension.offsetParent, 'yes');
    assert.equal(after.extension.reconnects, 3);
    assert.equal(after.extension.lastClose, '1006');
    assert.equal(after.extension.acting, 'listener');
    assert.equal(after.extension.sourceNode, 'node-a');
    assert.equal(after.extension.playing, false);
    assert.equal(after.extension.uri, 'spotify:track:abc');
    assert.equal(after.extension.positionMs, 42000);
    assert.equal(after.extension.audio, true);
    assert.equal(after.extension.audioPaused, false);
    assert.equal(after.extension.audioTime, 43000);
    assert.equal(after.extension.audioDuration, 180000);
    assert.equal(typeof after.extension.seenAt, 'number');
  });
});

describe('error handling', () => {
  it('404s unknown track ids', async () => {
    const response = await fetch(`${daemon.baseUrl}/stream/abcdef123456`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'TRACK_NOT_FOUND');
  });

  it('refuses path traversal attempts', async () => {
    const encoded = await rawRequest('/stream/..%2F..%2Fsecret');
    assert.equal(encoded.status, 400);
    assert.equal(JSON.parse(encoded.body.toString()).error.code, 'INVALID_TRACK_ID');

    const dotted = await rawRequest('/stream/../../../windows/win.ini');
    assert.ok([400, 404].includes(dotted.status));

    const nul = await rawRequest('/stream/a%00b');
    assert.equal(nul.status, 400);
  });

  it('404s unknown routes', async () => {
    const response = await fetch(`${daemon.baseUrl}/nope`);
    assert.equal(response.status, 404);
  });

  it('tells plain HTTP clients to upgrade for /ws', async () => {
    const response = await fetch(`${daemon.baseUrl}/ws`);
    assert.equal(response.status, 426);
    assert.equal((await response.json()).error.code, 'UPGRADE_REQUIRED');
  });
});
