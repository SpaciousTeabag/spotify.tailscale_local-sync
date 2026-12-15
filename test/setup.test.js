import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSetupService, describeWriteFailure, EXTENSION_NAME, parseExtensionList, withExtension, writeFileWithRetry } from '../daemon/lib/setup.js';
import { TMP_ROOT } from './helpers/harness.js';

const EXTENSION_SOURCE = path.join(process.cwd(), 'extension', 'local-sync.js');

describe('withExtension', () => {
  it('appends to an existing list and preserves the other entries', () => {
    const { text, changed, list } = withExtension('extensions            = adblock.js|beautiful-lyrics.js\n', EXTENSION_NAME);
    assert.equal(changed, true);
    assert.deepEqual(list, ['adblock.js', 'beautiful-lyrics.js', EXTENSION_NAME]);
    assert.match(text, /^extensions\s*=\s*adblock\.js\|beautiful-lyrics\.js\|local-sync\.js$/m);
  });

  it('is idempotent', () => {
    const first = withExtension('extensions            = adblock.js\n', EXTENSION_NAME);
    const second = withExtension(first.text, EXTENSION_NAME);
    assert.equal(second.changed, false);
    assert.equal(second.text, first.text);
  });

  it('adds the key when the file has none', () => {
    const { text, changed } = withExtension('[Setting]\nspotify_path = C:\\Spotify\n', EXTENSION_NAME);
    assert.equal(changed, true);
    assert.match(text, /extensions\s*=\s*local-sync\.js/);
  });

  it('preserves CRLF line endings', () => {
    const { text } = withExtension('a = 1\r\nextensions = adblock.js\r\n', EXTENSION_NAME);
    assert.ok(text.includes('\r\n'), 'should stay CRLF');
    assert.ok(!/[^\r]\n/.test(text), 'no bare LF introduced');
  });

  it('parses an existing list', () => {
    assert.deepEqual(parseExtensionList('extensions = a.js|b.js\n'), ['a.js', 'b.js']);
    assert.equal(parseExtensionList('nothing here'), null);
  });
});

describe('writeFileWithRetry', () => {
  it('creates and overwrites the target file', async () => {
    const dir = await mkdtemp(path.join(TMP_ROOT, 'write-'));
    const target = path.join(dir, 'local-sync.js');

    const first = writeFileWithRetry(EXTENSION_SOURCE, target);
    assert.equal(first.ok, true);
    assert.ok((await readFile(target, 'utf8')).includes('Tailscale Local Sync'));

    // Overwriting an existing file (the reinstall path) must also work.
    const second = writeFileWithRetry(EXTENSION_SOURCE, target);
    assert.equal(second.ok, true);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('describeWriteFailure', () => {
  it('explains a file held open by Spotify', () => {
    const message = describeWriteFailure({ code: 'EPERM', running: true, directory: 'C:\\x' });
    assert.match(message, /Spotify currently has the extension file open/i);
    assert.match(message, /Quit Spotify/i);
  });

  it('explains a plain access denial', () => {
    const message = describeWriteFailure({ code: 'EPERM', running: false, directory: 'C:\\x' });
    assert.match(message, /Windows refused the write/i);
    assert.doesNotMatch(message, /Spotify currently has/i);
  });

  it('explains a restricted process instead of blaming the folder', () => {
    const message = describeWriteFailure({ code: 'EPERM', restricted: true, directory: 'C:\\x' });
    assert.match(message, /cannot write to your Windows profile/i);
    assert.match(message, /Start Local Sync\.cmd/i);
    assert.doesNotMatch(message, /Spotify currently has/i);
  });

  it('falls back to a generic message', () => {
    const message = describeWriteFailure({ code: 'EIO', directory: 'C:\\x' });
    assert.match(message, /EIO/);
  });
});

describe('bundled scripts', () => {
  it('default the firewall rule to the daemon default port', async () => {
    const scripts = await Promise.all(
      ['firewall-rule.ps1', 'admin-fix.ps1'].map((name) => readFile(path.join(process.cwd(), 'scripts', name), 'utf8')),
    );
    for (const script of scripts) {
      assert.match(script, /\$Port = 47821/, 'scripts must default to the same port as the daemon');
      assert.match(script, /-LocalPort \$Port/, 'the rule must use the parameter, not a hard-coded port');
    }
  });

  it('clears the retired 8080 rule', async () => {
    const firewall = await readFile(path.join(process.cwd(), 'scripts', 'firewall-rule.ps1'), 'utf8');
    assert.match(firewall, /Tailscale Local Sync \(TCP 8080\)/);
    assert.match(firewall, /Remove-NetFirewallRule -DisplayName \$legacyName/);
  });
});

describe('createSetupService', () => {
  let appData;
  let cacheDir;

  before(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    appData = await mkdtemp(path.join(TMP_ROOT, 'appdata-'));
    cacheDir = await mkdtemp(path.join(TMP_ROOT, 'cache-'));
    await mkdir(path.join(appData, 'spicetify', 'Extensions'), { recursive: true });
    await mkdir(path.join(appData, 'Spotify', 'Apps', 'xpui', 'extensions'), { recursive: true });
    await writeFile(
      path.join(appData, 'spicetify', 'config-xpui.ini'),
      '[Setting]\nspotify_path = C:\\Spotify\nextensions            = adblock.js\n',
      'utf8',
    );
    await writeFile(
      path.join(appData, 'Spotify', 'Apps', 'xpui', 'index.html'),
      "<script defer src='extensions/local-sync.js'></script>",
      'utf8',
    );
  });

  after(async () => {
    await rm(appData, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  });

  function makeService(exec = async () => ({ code: 0, stdout: '', stderr: '' })) {
    return createSetupService({
      config: { cacheDir, servePort: 8443, publicHost: '', port: 8080 },
      extensionFile: EXTENSION_SOURCE,
      env: { APPDATA: appData },
      exec,
      portProvider: () => 8080,
    });
  }

  it('installs the extension, registers it and copies it into Spotify', async () => {
    const setup = makeService();
    const result = await setup.installExtension();
    assert.equal(result.ok, true);
    assert.equal(result.configChanged, true);
    assert.equal(result.copiedIntoApp, true);

    const installed = await readFile(path.join(appData, 'spicetify', 'Extensions', EXTENSION_NAME), 'utf8');
    const source = await readFile(EXTENSION_SOURCE, 'utf8');
    assert.equal(installed, source);

    const config = await readFile(path.join(appData, 'spicetify', 'config-xpui.ini'), 'utf8');
    assert.match(config, /adblock\.js\|local-sync\.js/);

    const state = setup.extensionState();
    assert.equal(state.installed, true);
    assert.equal(state.listed, true);
    assert.equal(state.injectedCurrent, true);
  });

  it('reports a Spotify-running refusal for apply', async () => {
    const setup = makeService(async (command, args) => {
      if (command === 'tasklist') return { code: 0, stdout: 'Spotify.exe   1234 Console', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const result = await setup.applySpicetify();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'spotify-running');
  });

  it('runs spicetify apply when Spotify is closed', async () => {
    const calls = [];
    const setup = makeService(async (command, args) => {
      calls.push([command, ...args].join(' '));
      if (command === 'tasklist') return { code: 0, stdout: 'INFO: No tasks', stderr: '' };
      if (command === 'spicetify') return { code: 0, stdout: 'success', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const result = await setup.applySpicetify();
    assert.equal(result.ok, true);
    assert.ok(calls.some((call) => call.startsWith('spicetify apply')));
  });

  it('detects the MagicDNS name from tailscale status', async () => {
    const setup = makeService(async (command) => {
      if (command === 'tailscale') {
        return { code: 0, stdout: JSON.stringify({ Self: { DNSName: 'obz-laptop.tailbef6a.ts.net.' }, CurrentTailnet: { Name: 'tailbef6a.ts.net' } }), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const detected = await setup.detectTailscale(true);
    assert.equal(detected.ok, true);
    assert.equal(detected.dnsName, 'obz-laptop.tailbef6a.ts.net');
    assert.equal(setup.guestUrl(), 'https://obz-laptop.tailbef6a.ts.net:8443');
  });

  it('remembers a pasted guest host', async () => {
    const setup = makeService();
    setup.updateSettings({ publicHost: 'https://obz-laptop.tailbef6a.ts.net:9443/' });
    assert.equal(setup.effectivePublicHost(), 'obz-laptop.tailbef6a.ts.net:9443');
    assert.equal(setup.guestUrl(), 'https://obz-laptop.tailbef6a.ts.net:9443');
  });

  it('explains a serve permission failure', async () => {
    const setup = makeService(async (command, args) => {
      if (command === 'tailscale' && args.includes('serve') && !args.includes('status')) {
        return { code: 1, stdout: '', stderr: 'Access is denied.' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const result = await setup.configureServe();
    assert.equal(result.ok, false);
    assert.equal(result.needsAdmin, true);
    assert.match(result.message, /Administrator/);
  });
});

describe('fresh peer host detection', () => {
  const DNS_NAME = 'peer.tailnet.test';

  async function makeFreshPeer({ serveReachableFromStart = false } = {}) {
    const root = await mkdtemp(path.join(TMP_ROOT, 'fresh-peer-'));
    const appData = path.join(root, 'appdata');
    const cacheDir = path.join(root, 'cache');
    await mkdir(path.join(appData, 'spicetify', 'Extensions'), { recursive: true });
    await mkdir(path.join(appData, 'Spotify', 'Apps', 'xpui', 'extensions'), { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(appData, 'spicetify', 'config-xpui.ini'), '[Setting]\nextensions            = adblock.js\n', 'utf8');

    let served = serveReachableFromStart;
    const calls = [];
    const exec = async (command, args = []) => {
      calls.push([command, ...args].join(' '));
      if (command === 'tailscale' && args[0] === 'status') {
        return { code: 0, stdout: JSON.stringify({ Self: { DNSName: `${DNS_NAME}.` } }), stderr: '' };
      }
      if (command === 'tailscale' && args[0] === 'serve' && args[1] === '--bg') {
        served = true;
        return { code: 0, stdout: `https://${DNS_NAME}:8443`, stderr: '' };
      }
      if (command === 'tasklist') return { code: 0, stdout: 'INFO: No tasks', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const fetchImpl = async (url) => {
      calls.push(`fetch ${url}`);
      if (!served) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ service: 'tailscale-local-sync' }) };
    };
    const setup = createSetupService({
      config: { cacheDir, servePort: 8443, publicHost: '', port: 47821 },
      extensionFile: EXTENSION_SOURCE,
      env: { APPDATA: appData },
      exec,
      fetchImpl,
      portProvider: () => 47821,
    });
    return {
      setup,
      calls,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  }

  it('resolves the MagicDNS name before probing on the first inspect', async () => {
    const peer = await makeFreshPeer({ serveReachableFromStart: true });
    try {
      const state = await peer.setup.inspect();
      assert.equal(state.tailscale.dnsName, DNS_NAME);
      assert.equal(state.publicHost, DNS_NAME);
      assert.equal(state.guestUrl, `https://${DNS_NAME}:8443`);
      assert.equal(state.serveReachable, true);
      assert.equal(state.serveError, '');
      assert.ok(peer.calls.includes(`fetch https://${DNS_NAME}:8443/health`));
    } finally {
      await peer.cleanup();
    }
  });

  it('keeps the guest link configured on the first inspect before Serve is reachable', async () => {
    const peer = await makeFreshPeer({ serveReachableFromStart: false });
    try {
      const state = await peer.setup.inspect();
      assert.equal(state.publicHost, DNS_NAME);
      assert.equal(state.guestUrl, `https://${DNS_NAME}:8443`);
      assert.equal(state.serveReachable, false);
      assert.match(state.serveError, new RegExp(`Cannot reach https://${DNS_NAME}:8443`));
    } finally {
      await peer.cleanup();
    }
  });

  it('goLive detects the MagicDNS name on a fresh service without a prior inspect', async () => {
    const peer = await makeFreshPeer({ serveReachableFromStart: false });
    try {
      const result = await peer.setup.goLive();
      assert.equal(result.ok, true);
      assert.equal(result.guestUrl, `https://${DNS_NAME}:8443`);
      assert.equal(result.serveReachable, true);
      const serveCheck = result.steps.find((step) => step.name === 'serve-check');
      assert.equal(serveCheck.ok, true);
      const invite = result.steps.find((step) => step.name === 'invite');
      assert.equal(invite.ok, true);
    } finally {
      await peer.cleanup();
    }
  });
});
