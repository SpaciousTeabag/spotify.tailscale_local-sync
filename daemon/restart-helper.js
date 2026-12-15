/**
 * Restart helper: waits briefly so the old daemon can release its port, then
 * launches a replacement detached from the current process tree.
 *
 * Usage: node restart-helper.js <delayMs> <cwd> <script> [args...]
 */
import { spawn } from 'node:child_process';

const delayMs = Number(process.argv[2] ?? 1200);
const cwd = process.argv[3];
const args = process.argv.slice(4);

setTimeout(() => {
  try {
    const child = spawn(process.execPath, args, { cwd, detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    /* nothing else we can do from a detached helper */
  }
}, Number.isFinite(delayMs) ? delayMs : 1200);
