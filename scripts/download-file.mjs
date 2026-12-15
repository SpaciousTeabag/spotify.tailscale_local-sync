/**
 * Download a URL to a file using Node's fetch (works where PowerShell's
 * Invoke-WebRequest hits TLS/interop problems).
 *
 *   node scripts/download-file.mjs <url> <destination>
 */
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [url, destination] = process.argv.slice(2);
if (!url || !destination) {
  console.error('usage: node scripts/download-file.mjs <url> <destination>');
  process.exit(2);
}

const response = await fetch(url);
if (!response.ok || !response.body) {
  console.error(`download failed: HTTP ${response.status} for ${url}`);
  process.exit(1);
}

await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
console.log(`downloaded ${url} -> ${destination}`);
