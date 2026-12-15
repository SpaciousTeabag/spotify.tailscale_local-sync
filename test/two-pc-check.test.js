import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { advanced, checkPair, summarizeHealth, waitForTakeover } from '../scripts/two-pc-check.mjs';

function beacon(overrides = {}) {
  return {
    seenNode: 'node-a',
    seenAt: Date.now(),
    acting: 'source',
    sourceNode: 'node-a',
    playing: true,
    uri: 'spotify:local:Artist:Album:Track:180',
    positionMs: 1000,
    audio: false,
    audioPaused: null,
    audioTime: null,
    audioDuration: null,
    ...overrides,
  };
}

function health(extension) {
  return { ok: true, service: 'tailscale-local-sync', extension };
}

function startBeaconServer(getExtension) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const body = JSON.stringify(health(getExtension()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

describe('two-pc-check assertions', () => {
  it('accepts a local-file listener that is paused with audio advancing', () => {
    const source = summarizeHealth(health(beacon()));
    const listener = summarizeHealth(health(beacon({
      seenNode: 'node-b',
      acting: 'listener',
      playing: false,
      audio: true,
      audioPaused: false,
      audioTime: 5000,
      audioDuration: 180000,
    })));
    assert.equal(checkPair(source, listener), null);
    const step = advanced(
      { source, listener, trackType: 'local' },
      {
        source: { ...source, positionMs: 1600 },
        listener: { ...listener, audioTime: 5600 },
        trackType: 'local',
      },
    );
    assert.equal(step.ok, true);
    assert.equal(step.kind, 'audio');
  });

  it('rejects a listener whose Spotify is not paused during a local stream', () => {
    const source = summarizeHealth(health(beacon()));
    const listener = summarizeHealth(health(beacon({
      seenNode: 'node-b',
      acting: 'listener',
      playing: true,
      audio: true,
      audioPaused: false,
      audioTime: 5000,
    })));
    assert.match(checkPair(source, listener), /not paused/);
  });

  it('accepts and checks a catalog listener', () => {
    const uri = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
    const source = summarizeHealth(health(beacon({ uri, positionMs: 20000 })));
    const listener = summarizeHealth(health(beacon({
      seenNode: 'node-b',
      acting: 'listener',
      uri,
      playing: true,
      positionMs: 20050,
      audio: false,
    })));
    assert.equal(checkPair(source, listener), null);
    const stalled = advanced(
      { source, listener, trackType: 'catalog' },
      { source: { ...source, positionMs: 20500 }, listener: { ...listener, positionMs: 20100 }, trackType: 'catalog' },
    );
    assert.equal(stalled.ok, false);
    const moving = advanced(
      { source, listener, trackType: 'catalog' },
      { source: { ...source, positionMs: 20500 }, listener: { ...listener, positionMs: 20600 }, trackType: 'catalog' },
    );
    assert.equal(moving.ok, true);
  });

  it('polls two daemons until the listener is paused and both clocks advance', async () => {
    const start = Date.now();
    const a = await startBeaconServer(() => beacon({
      seenNode: 'node-a',
      acting: 'source',
      playing: true,
      uri: 'spotify:local:Artist:Album:Track:180',
      positionMs: 1000 + (Date.now() - start),
    }));
    const b = await startBeaconServer(() => beacon({
      seenNode: 'node-b',
      acting: 'listener',
      sourceNode: 'node-a',
      playing: false,
      audio: true,
      audioPaused: false,
      audioTime: 5000 + (Date.now() - start),
      audioDuration: 180000,
    }));
    try {
      const result = await waitForTakeover({ a: a.url, b: b.url, source: 'a', timeoutMs: 5000, intervalMs: 50 });
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.source, 'node-a');
      assert.equal(result.listener, 'node-b');
      assert.equal(result.trackType, 'local');
    } finally {
      await new Promise((resolve) => a.server.close(resolve));
      await new Promise((resolve) => b.server.close(resolve));
    }
  });

  it('fails with a reason when the listener never listens', async () => {
    const a = await startBeaconServer(() => beacon({ seenNode: 'node-a', acting: 'source', playing: true }));
    const b = await startBeaconServer(() => beacon({
      seenNode: 'node-b',
      acting: 'listener',
      sourceNode: 'node-a',
      playing: true, // still playing over the local source
      audio: true,
      audioPaused: false,
      audioTime: 5000,
    }));
    try {
      const result = await waitForTakeover({ a: a.url, b: b.url, source: 'a', timeoutMs: 300, intervalMs: 50 });
      assert.equal(result.ok, false);
      assert.match(result.reason, /not paused/);
    } finally {
      await new Promise((resolve) => a.server.close(resolve));
      await new Promise((resolve) => b.server.close(resolve));
    }
  });
});
