import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { makeDefaultLibrary, startTestDaemon } from './helpers/harness.js';
import { TestClient } from './helpers/ws-client.js';

let daemon;
let musicDir;

before(async () => {
  musicDir = await makeDefaultLibrary();
  daemon = await startTestDaemon({ musicDirs: [musicDir] });
});

after(async () => {
  await daemon?.dispose();
  await rm(musicDir, { recursive: true, force: true });
});

function syncState(overrides = {}) {
  return {
    type: 'SYNC_STATE',
    timestamp: Date.now(),
    payload: {
      sourceNode: 'host-a',
      isPlaying: true,
      positionMs: 45200,
      trackType: 'local',
      spotifyUri: 'spotify:local:Artist:Album:Track:180',
      localTrackId: 'abcdef123456',
      metadata: { title: 'Track', artist: 'Artist', album: 'Album', durationMs: 180000 },
      ...overrides,
    },
  };
}

async function withClients(specs, run) {
  const clients = [];
  try {
    for (const spec of specs) {
      clients.push(await TestClient.connect(daemon.wsUrl, spec));
    }
    await run(clients);
  } finally {
    for (const client of clients) client.close();
  }
}

describe('handshake', () => {
  it('greets a host with server capabilities', async () => {
    await withClients([{ role: 'host', nodeName: 'host-a' }], async ([host]) => {
      assert.equal(host.welcome.payload.role, 'host');
      assert.equal(host.welcome.payload.protocolVersion, 1);
      assert.equal(host.welcome.payload.libraryCount, 4);
      assert.equal(host.welcome.payload.nodeName, daemon.config.nodeName);
      assert.equal(typeof host.welcome.payload.serverId, 'string');
    });
  });

  it('reports host absence to a lone guest', async () => {
    await withClients([{ role: 'guest', nodeName: 'guest-a' }], async ([guest]) => {
      assert.equal(guest.welcome.payload.role, 'guest');
      assert.equal(guest.welcome.payload.hostConnected, false);
      const state = await guest.waitFor('HOST_STATE');
      assert.equal(state.payload.connected, false);
    });
  });

  it('rejects a duplicate HELLO on one connection', async () => {
    await withClients([{ role: 'guest', nodeName: 'double-hello' }], async ([guest]) => {
      guest.send({ type: 'HELLO', payload: { role: 'host', nodeName: 'impostor' } });
      const error = await guest.waitFor('ERROR');
      assert.equal(error.payload.code, 'ALREADY_GREETED');
    });
  });
});

describe('state relay', () => {
  it('broadcasts SYNC_STATE to guests with server metadata', async () => {
    await withClients(
      [
        { role: 'host', nodeName: 'host-a' },
        { role: 'guest', nodeName: 'guest-a' },
      ],
      async ([host, guest]) => {
        const joined = await host.waitFor('GUEST_JOINED');
        assert.equal(joined.payload.guests, 1);
        await host.waitFor('REQUEST_STATE');

        host.send(syncState());
        const received = await guest.waitFor('SYNC_STATE');
        assert.equal(received.payload.positionMs, 45200);
        assert.equal(received.payload.trackType, 'local');
        assert.equal(received.payload.localTrackId, 'abcdef123456');
        assert.equal(received.payload.sourceNode, 'host-a');
        assert.equal(typeof received.payload.serverTimestamp, 'number');
      },
    );
  });

  it('replays the last state to a late-joining guest', async () => {
    await withClients([{ role: 'host', nodeName: 'host-late' }], async ([host]) => {
      host.send(syncState({ positionMs: 120000 }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'guest-late' });
      const replayed = await guest.waitFor('SYNC_STATE');
      assert.equal(replayed.payload.positionMs, 120000);
      guest.close();
    });
  });

  it('notifies the host when a guest leaves', async () => {
    await withClients([{ role: 'host', nodeName: 'host-leave' }], async ([host]) => {
      const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'guest-leave' });
      await host.waitFor('GUEST_JOINED');
      guest.close();
      const left = await host.waitFor('GUEST_LEFT');
      assert.equal(left.payload.guests, 0);
    });
  });

  it('ends the session when the host disconnects', async () => {
    await withClients(
      [
        { role: 'host', nodeName: 'host-end' },
        { role: 'guest', nodeName: 'guest-end' },
      ],
      async ([host, guest]) => {
        host.send(syncState());
        await guest.waitFor('SYNC_STATE');
        host.close();
        const ended = await guest.waitFor('SESSION_END');
        assert.equal(ended.payload.reason, 'host-disconnected');
      },
    );
  });

  it('ends the session when the host asks to', async () => {
    await withClients(
      [
        { role: 'host', nodeName: 'host-stop' },
        { role: 'guest', nodeName: 'guest-stop' },
      ],
      async ([host, guest]) => {
        host.send({ type: 'SESSION_END', payload: {} });
        const ended = await guest.waitFor('SESSION_END');
        assert.equal(ended.payload.reason, 'host-ended');
      },
    );
  });
});

describe('host exclusivity', () => {
  it('rejects a second host with a different name', async () => {
    await withClients([{ role: 'host', nodeName: 'owner' }], async () => {
      const intruder = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'other', expectWelcome: false });
      const error = await intruder.waitFor('ERROR');
      assert.equal(error.payload.code, 'HOST_TAKEN');
      const closed = await intruder.waitForClose();
      assert.equal(closed.code, 4003);
    });
  });

  it('lets the same node name replace a stale session', async () => {
    await withClients([{ role: 'host', nodeName: 'rejoin-host' }], async ([first]) => {
      const second = await TestClient.connect(daemon.wsUrl, { role: 'host', nodeName: 'rejoin-host' });
      const closed = await first.waitForClose();
      assert.equal(closed.code, 4002);

      const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'rejoin-guest' });
      second.send(syncState({ positionMs: 9000 }));
      const received = await guest.waitFor('SYNC_STATE');
      assert.equal(received.payload.positionMs, 9000);
      guest.close();
      second.close();
    });
  });
});

describe('protocol validation', () => {
  it('rejects malformed JSON', async () => {
    const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'bad-json' });
    guest.sendRaw('not json at all');
    const error = await guest.waitFor('ERROR');
    assert.equal(error.payload.code, 'PROTOCOL_ERROR');
    const closed = await guest.waitForClose();
    assert.equal(closed.code, 4000);
  });

  it('rejects unknown message types', async () => {
    const guest = await TestClient.connect(daemon.wsUrl, { role: 'guest', nodeName: 'bad-type' });
    guest.send({ type: 'DANCE', payload: {} });
    const error = await guest.waitFor('ERROR');
    assert.equal(error.payload.code, 'PROTOCOL_ERROR');
    guest.close();
  });

  it('does not let guests broadcast state', async () => {
    await withClients([{ role: 'guest', nodeName: 'pushy-guest' }], async ([guest]) => {
      guest.send(syncState());
      const error = await guest.waitFor('ERROR');
      assert.equal(error.payload.code, 'NOT_HOST');

      guest.send({ type: 'PING', timestamp: 123 });
      const pong = await guest.waitFor('PONG');
      assert.equal(pong.payload.timestamp, 123);
    });
  });

  it('validates the sync payload', async () => {
    await withClients(
      [
        { role: 'host', nodeName: 'host-validate' },
        { role: 'guest', nodeName: 'guest-validate' },
      ],
      async ([host, guest]) => {
        host.send(syncState({ trackType: 'streaming' }));
        const error = await host.waitFor('ERROR');
        assert.equal(error.payload.code, 'INVALID_PAYLOAD');

        host.send(syncState({ positionMs: -5 }));
        const second = await host.waitFor('ERROR');
        assert.equal(second.payload.code, 'INVALID_PAYLOAD');

        host.send(syncState({ positionMs: 5000 }));
        const ok = await guest.waitFor('SYNC_STATE');
        assert.equal(ok.payload.positionMs, 5000);
      },
    );
  });

  it('answers heartbeat pings', async () => {
    await withClients([{ role: 'host', nodeName: 'host-ping' }], async ([host]) => {
      host.send({ type: 'PING', timestamp: 42 });
      const pong = await host.waitFor('PONG');
      assert.equal(pong.payload.timestamp, 42);
    });
  });
});

describe('health integration', () => {
  it('reflects the live session', async () => {
    await withClients(
      [
        { role: 'host', nodeName: 'health-host' },
        { role: 'guest', nodeName: 'health-guest' },
      ],
      async () => {
        const health = await (await fetch(`${daemon.baseUrl}/health`)).json();
        assert.equal(health.session.hostConnected, true);
        assert.equal(health.session.hostNode, 'health-host');
        assert.equal(health.session.guests, 1);
      },
    );
  });
});
