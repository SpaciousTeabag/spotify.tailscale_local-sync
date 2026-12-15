#!/usr/bin/env node
/**
 * Rerunnable two-PC takeover check.
 *
 * Reads each PC's local daemon /health (the extension's /here beacon carries
 * acting role, native Spotify state and the HTMLAudioElement clock) and asserts
 * that after one side starts playback:
 *   - the source PC is the active source and its player is advancing;
 *   - the listener PC's native Spotify is paused while its audio element is
 *     advancing (local file), or its Spotify is playing the source catalog
 *     track and advancing (catalog track).
 *
 * Usage:
 *   node scripts/two-pc-check.mjs --a https://pc-a.tailnet.ts.net:8443 \
 *     --b https://pc-b.tailnet.ts.net:8443 --source a [--timeout 30000]
 *
 * Press play on the --source PC (local file or catalog track) while the script
 * waits. Run again with --source b after the other person presses play.
 */

import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function summarizeHealth(health) {
  const ext = health?.extension ?? {};
  return {
    node: ext.seenNode ?? null,
    seenAt: ext.seenAt ?? null,
    acting: ext.acting ?? null,
    sourceNode: ext.sourceNode ?? null,
    playing: ext.playing ?? null,
    uri: ext.uri ?? null,
    positionMs: ext.positionMs ?? null,
    audio: ext.audio ?? null,
    audioPaused: ext.audioPaused ?? null,
    audioTime: ext.audioTime ?? null,
    audioDuration: ext.audioDuration ?? null,
  };
}

/** Static checks for a source/listener pair; null when valid, else a reason. */
export function checkPair(source, listener) {
  if (!source.node || !listener.node) return 'one side has no extension beacon yet';
  if (source.acting !== 'source') return `source side (${source.node}) is acting as "${source.acting}", not source`;
  if (listener.acting !== 'listener') return `listener side (${listener.node}) is acting as "${listener.acting}", not listener`;
  if (listener.sourceNode !== source.node) {
    return `listener follows "${listener.sourceNode}", expected "${source.node}"`;
  }
  if (source.playing !== true) return 'source Spotify is not playing';
  if (!source.uri) return 'source has no now-playing URI';
  if (typeof source.positionMs !== 'number') return 'source has no progress position';

  if (source.uri.startsWith('spotify:local:')) {
    if (listener.playing !== false) return 'listener Spotify is not paused for the local stream';
    if (listener.audio !== true) return 'listener has no audio element loaded';
    if (listener.audioPaused !== false) return 'listener audio element is paused';
    if (typeof listener.audioTime !== 'number') return 'listener audio element has no clock';
    return null;
  }
  if (listener.playing !== true) return 'listener Spotify is not playing the catalog track';
  if (listener.uri !== source.uri) return `listener URI "${listener.uri}" differs from source "${source.uri}"`;
  if (typeof listener.positionMs !== 'number') return 'listener has no Spotify progress position';
  return null;
}

/** Did both sides advance between two valid samples? */
export function advanced(prev, next) {
  const sourceDelta = (next.source.positionMs ?? 0) - (prev.source.positionMs ?? 0);
  if (sourceDelta <= 250) return { ok: false, reason: `source position did not advance (delta ${sourceDelta}ms)` };
  if (prev.trackType === 'local') {
    const listenerDelta = (next.listener.audioTime ?? 0) - (prev.listener.audioTime ?? 0);
    if (listenerDelta <= 250) return { ok: false, reason: `listener audio did not advance (delta ${listenerDelta}ms)` };
    if (next.listener.playing !== false) return { ok: false, reason: 'listener Spotify started playing during the local stream' };
    return { ok: true, sourceDelta, listenerDelta, kind: 'audio' };
  }
  const listenerDelta = (next.listener.positionMs ?? 0) - (prev.listener.positionMs ?? 0);
  if (listenerDelta <= 250) return { ok: false, reason: `listener Spotify position did not advance (delta ${listenerDelta}ms)` };
  return { ok: true, sourceDelta, listenerDelta, kind: 'catalog' };
}

export async function fetchHealth(baseUrl, timeoutMs = 5000) {
  const response = await fetch(`${String(baseUrl).replace(/\/$/, '')}/health`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${baseUrl}/health answered HTTP ${response.status}`);
  return response.json();
}

/**
 * Poll both daemons until `sourceKey` is the source and playback is advancing.
 * @param {{a: string, b: string, source: 'a'|'b', timeoutMs?: number, intervalMs?: number, log?: (line: string) => void}} options
 */
export async function waitForTakeover({ a, b, source, timeoutMs = 30_000, intervalMs = 400, log = () => {} }) {
  const deadline = Date.now() + timeoutMs;
  let firstValid = null;
  let lastReason = 'waiting for both extensions to report';
  while (Date.now() < deadline) {
    const [healthA, healthB] = await Promise.all([
      fetchHealth(a).catch((error) => ({ error: error.message })),
      fetchHealth(b).catch((error) => ({ error: error.message })),
    ]);
    if (healthA.error || healthB.error) {
      lastReason = `health fetch failed: ${healthA.error ?? healthB.error}`;
      log(`  ${lastReason}`);
      await sleep(intervalMs);
      continue;
    }
    const sideA = summarizeHealth(healthA);
    const sideB = summarizeHealth(healthB);
    const sourceSide = source === 'a' ? sideA : sideB;
    const listenerSide = source === 'a' ? sideB : sideA;
    const problem = checkPair(sourceSide, listenerSide);
    if (problem) {
      lastReason = problem;
      log(`  waiting: ${problem}`);
      await sleep(intervalMs);
      continue;
    }
    const trackType = sourceSide.uri.startsWith('spotify:local:') ? 'local' : 'catalog';
    const sample = { source: sourceSide, listener: listenerSide, trackType };
    if (!firstValid) {
      firstValid = sample;
      log(`  matched: source=${sourceSide.node} uri=${sourceSide.uri} listener=${listenerSide.node} kind=${trackType}`);
      log(`  sampling advancement...`);
    } else {
      const check = advanced(firstValid, sample);
      if (check.ok) {
        return { ok: true, source: sourceSide.node, listener: listenerSide.node, trackType, check, first: firstValid, last: sample };
      }
      lastReason = check.reason;
    }
    await sleep(intervalMs);
  }
  return { ok: false, reason: lastReason, timeoutMs };
}

function parseArgs(argv) {
  const options = { timeoutMs: 30_000, intervalMs: 400 };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--a') options.a = argv[++i];
    else if (token === '--b') options.b = argv[++i];
    else if (token === '--source') options.source = argv[++i];
    else if (token === '--both') options.both = true;
    else if (token === '--timeout') options.timeoutMs = Number(argv[++i]);
    else if (token === '--help' || token === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (options.help || !options.a || !options.b || (!options.both && !['a', 'b'].includes(options.source))) {
    console.log(
      'Usage: node scripts/two-pc-check.mjs --a <url> --b <url> (--source a|b | --both) [--timeout 30000]\n' +
        '  --a / --b   daemon base URLs (https://<pc>.<tailnet>.ts.net:8443)\n' +
        '  --source    which side just pressed play; the other must be paused and listening\n' +
        '  --both      wait for a to take the floor, then for b to take it back',
    );
    process.exit(options.help ? 0 : 2);
  }
  const order = options.both ? ['a', 'b'] : [options.source];
  for (const source of order) {
    const url = source === 'a' ? options.a : options.b;
    console.log(`Checking takeover: source=${source} (${url}). Press play on ${url} if not already playing.`);
    const result = await waitForTakeover({ ...options, source, log: (line) => console.log(line) });
    if (!result.ok) {
      console.error(`FAIL: ${result.reason}`);
      process.exit(1);
    }
    console.log(
      `PASS: ${result.source} is the source (${result.trackType}); ${result.listener} is listening. ` +
        `source +${result.check.sourceDelta}ms, ${result.check.kind} +${result.check.listenerDelta}ms.`,
    );
    if (result.trackType === 'local') {
      console.log(`  listener Spotify paused=${result.last.listener.playing === false}, audioPaused=${result.last.listener.audioPaused === false}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
