/** Loads the real extension file into a vm sandbox with a fake DOM + Spicetify. */

import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createFakeDom, createSpicetifyMock } from './fake-dom.js';

const EXTENSION_PATH = path.join(process.cwd(), 'extension', 'local-sync.js');
export const STORAGE_KEY = 'tailscale-local-sync/settings/v1';

let cachedSource = null;

export async function readExtensionSource() {
  cachedSource ??= await readFile(EXTENSION_PATH, 'utf8');
  return cachedSource;
}

/**
 * @param {{settings?: object, daemonBase?: string,
 *          player?: {data?: object|null, playing?: boolean, progress?: number, volume?: number}}} [options]
 */
export async function loadExtension({ settings = {}, daemonBase = 'http://127.0.0.1:1', player = {} } = {}) {
  const source = await readExtensionSource();
  const dom = createFakeDom();
  const spicetify = createSpicetifyMock(dom);

  // Seed the player before the extension boots so the host engine's first
  // frame sees a realistic now-playing item instead of racing the test.
  if (player.data !== undefined) spicetify.state.data = player.data;
  if (player.playing !== undefined) spicetify.state.playing = player.playing;
  if (player.progress !== undefined) spicetify.state.progress = player.progress;
  if (player.volume !== undefined) spicetify.state.volume = player.volume;

  const storage = new Map();
  const prefs = {
    mode: 'off',
    hostBase: daemonBase,
    joinBase: daemonBase,
    autoConnect: true,
    ...settings,
  };
  storage.set(STORAGE_KEY, JSON.stringify(prefs));

  const windowListeners = new Map();
  const sandbox = {
    document: dom.document,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    location: { hostname: 'xpui.app.spotify.com', href: 'https://xpui.app.spotify.com/', protocol: 'https:' },
    Spicetify: spicetify.Spicetify,
    navigator: { userAgent: 'node-test' },
    console,
    fetch,
    WebSocket,
    AbortSignal,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener(type, handler) {
      const list = windowListeners.get(type) ?? [];
      list.push(handler);
      windowListeners.set(type, list);
    },
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'extension/local-sync.js' });

  return {
    sandbox,
    api: sandbox.TailscaleLocalSync,
    internals: sandbox.TailscaleLocalSync.internals,
    dom,
    spicetify,
    storage,
    prefs,
    /** Elements created by the extension. */
    audioElements: () => dom.byTag('audio'),
  };
}

/**
 * Poll until `predicate` is truthy.
 * @param {() => boolean} predicate
 * @param {{timeoutMs?: number, intervalMs?: number, label?: string}} [options]
 */
export async function waitUntil(predicate, { timeoutMs = 6000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}
