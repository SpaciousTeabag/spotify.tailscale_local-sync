/**
 * Builds a portable, self-contained copy of the app for handing to another
 * machine (e.g. a friend who wants to host their own local files).
 *
 *   node scripts/make-portable.mjs [outputDir]
 *
 * What it does:
 *  - copies the app (daemon, extension, scripts, launcher, docs)
 *  - flattens node_modules into real directories (pnpm's store uses junctions,
 *    which do not survive copying to another machine)
 *  - expects runtime/node.exe to be added separately (see scripts/make-portable.ps1)
 *  - writes README-PORTABLE.md with the friend-facing instructions
 */

import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outputDir = path.resolve(process.argv[2] ?? 'dist/portable');

const APP_FILES = [
  'daemon',
  'extension',
  'scripts',
  'Start Local Sync.cmd',
  'README.md',
  'LICENSE',
  'config.example.json',
  'package.json',
];

const PORTABLE_README = `# Tailscale Local Sync — portable copy

This folder is a complete copy of the app. It runs the **host** side: indexing
local audio files on this PC and streaming them to someone else over Tailscale.

## Start it

1. Make sure **Spicetify** is installed and working on this PC (this app patches
   Spotify through it): https://spicetify.app
2. Double-click **\`Start Local Sync.cmd\`**.
3. A control panel opens at http://127.0.0.1:8080/ — follow the six steps.

On first run it creates \`config.json\` and indexes \`%USERPROFILE%\\Music\`. To use
your own folders, open the panel and click **Add folder…** next to step 1 — it has a
folder browser, and **Save folders** re-indexes immediately (no restart needed).

## What you need on this PC

| Requirement | Notes |
| --- | --- |
| Spotify + Spicetify | The extension lives inside Spotify |
| Tailscale (same tailnet as your friend) | \`tailscale status\` must show both machines |
| HTTPS certificates enabled for the tailnet | Admin console → **DNS → HTTPS Certificates** |
| Tailscale Serve | Panel step 4 runs \`tailscale serve --bg --https=8443 http://127.0.0.1:8080\` (needs Administrator) |
| Inbound firewall rule | Panel step 5 gives you the command (needs Administrator) |
| Local audio files | mp3, flac, m4a, ogg, opus, wav, wma, aiff, ape, wv |

Node.js is bundled in \`runtime\\\`, so nothing needs installing.

## Then

1. Panel step 6 shows your guest link, e.g.
   \`https://your-pc.yourtailnet.ts.net:8443\`. Send it to your friend.
2. In Spotify: the cast icon in the top bar (or Ctrl+Shift+L) → **Test daemon** →
   **Start hosting**.
3. Your friend opens Spotify → Local Sync → pastes that link → **Join**.

They will hear whatever local file you play, and normal Spotify tracks keep
playing through Spotify itself.

## Only here to listen?

If you never want to host, you do not need the daemon at all. Open the panel, go to
the **Listener** tab, click **Install extension**, then follow the two steps there:
open Spotify, press Ctrl+Shift+L, paste the host's \`https://…\` link and Join. After
that you can close the app — and step 2's **Test link** button will confirm the URL
works before you try Spotify.

## New feature in v2 (why this matters)

If your friend also runs this portable copy, you can both host and take turns —
whoever has the file runs the daemon, the other joins with that person's link.

## Troubleshooting

The control panel's **FAQ** tab covers the common ones, including:

- “insecure WebSocket connection may not be initiated” → use the https link
- “Access is denied” when configuring Serve → run elevated
- The Local Sync button is missing in Spotify → Ctrl+Shift+L
- Spotify does not list your file → Settings → Local Files → Add a source
- After a Spotify update → panel step 3, run \`spicetify apply\`

Three that come up often:

- **The guest link suddenly stops working.** Tailscale updates, reinstalls and
  \`tailscale serve reset\` drop the Serve mapping. The panel then shows
  “Tailscale Serve is not answering” — press **Repair with admin** (one UAC prompt).
- **Stopping the app.** It runs without a window (especially with start-at-sign-in).
  Panel → Status → **Stop daemon** shuts it down cleanly; the Desktop shortcut starts
  it again.
- **Only one port is exposed.** The daemon listens on 127.0.0.1; guests reach it
  through Tailscale Serve on 8443. Nothing else on the tailnet can connect, which is
  deliberate. Status → **Change exposure** switches that if you need it.

Everything is documented in \`README.md\` as well.
`;

function copyApp() {
  for (const entry of APP_FILES) {
    const source = path.join(root, entry);
    if (!existsSync(source)) throw new Error(`missing app file: ${entry}`);
    cpSync(source, path.join(outputDir, entry), { recursive: true });
  }
  // The demo generator depends on test fixtures, which are not shipped.
  const demo = path.join(outputDir, 'scripts', 'make-demo-library.mjs');
  if (existsSync(demo)) rmSync(demo, { force: true });
}

function copyFlatModules() {
  const sourceModules = path.join(root, 'node_modules');
  const targetModules = path.join(outputDir, 'node_modules');
  mkdirSync(targetModules, { recursive: true });

  const skip = new Set(['.pnpm', '.bin', '.modules.yaml', '.package-lock.json']);
  const copyPackage = (from, to) => {
    if (!existsSync(from)) return;
    if (!statSync(from).isDirectory()) return;
    if (existsSync(path.join(to, 'package.json'))) return;
    cpSync(realpathSync(from), to, { recursive: true });
  };

  const walk = (baseDir, targetBase) => {
    for (const name of readdirSync(baseDir)) {
      if (skip.has(name)) continue;
      const from = path.join(baseDir, name);
      if (name.startsWith('@')) {
        for (const child of readdirSync(from)) {
          copyPackage(path.join(from, child), path.join(targetBase, name, child));
        }
        continue;
      }
      copyPackage(from, path.join(targetBase, name));
    }
  };

  // Direct dependencies (junctions at the top level) …
  walk(sourceModules, targetModules);
  // … then every transitive dependency from the store root.
  const store = path.join(sourceModules, '.pnpm', 'node_modules');
  if (existsSync(store)) walk(store, targetModules);

  for (const required of ['ws', 'music-metadata']) {
    if (!existsSync(path.join(targetModules, required, 'package.json'))) {
      throw new Error(`dependency ${required} was not copied`);
    }
  }
}

function verifyRuntime() {
  const nodeExe = path.join(outputDir, 'runtime', 'node.exe');
  if (!existsSync(nodeExe)) {
    console.warn('note: runtime/node.exe is absent — run scripts/make-portable.ps1 to add it');
    return false;
  }
  return true;
}

rmSync(outputDir, { recursive: true, force: true });
mkdirSync(outputDir, { recursive: true });
copyApp();
copyFlatModules();
writeFileSync(path.join(outputDir, 'README-PORTABLE.md'), PORTABLE_README, 'utf8');
const hasRuntime = verifyRuntime();

console.log(`portable build ready: ${outputDir}`);
console.log(`  bundled node runtime: ${hasRuntime ? 'yes' : 'no'}`);
