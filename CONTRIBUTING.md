# Contributing

Thanks for helping. This project is small but has a few sharp edges learned the hard
way; the notes below are the short version of "don't step on these".

## Before you start

- **Node 20+**, and a package manager (`pnpm` preferred; the lockfile is pnpm v9).
- **Windows** is the primary platform for the setup scripts (PowerShell). The daemon,
  extension and test suite are cross-platform in principle; CI runs on Windows.
- Read [`ARCHITECTURE.md`](ARCHITECTURE.md) first — especially **§2 Hard invariants** and
  **§13 Gotchas**.
- For anything that needs Tailscale: you can develop and test without it. `tailscale
  serve` is only needed for a real guest session.

```powershell
git clone <your-fork-url> tailscale-local-sync
cd tailscale-local-sync
pnpm install
pnpm test
pnpm app     # control panel at http://127.0.0.1:47821
```

## Git workflow

| Branch | Purpose |
|---|---|
| `main` | Always releasable. Matches the latest tagged stable release |
| `feat/<short-name>` | New capability |
| `fix/<short-name>` | Bug fix |
| `docs/<short-name>` | Documentation only |
| `release/vX.Y.Z` (optional) | Version bump + changelog + portable build, merged to `main` and tagged |

1. Branch from `main`.
2. Keep changes focused; one topic per PR.
3. Run the full suite before pushing: `pnpm test`.
4. Open a PR with **what changed, why, and how you verified it** (command output or a
   description of a real two-PC test).
5. Squash or rebase-merge so `main` history stays readable.
6. Maintainer tags the merge: `git tag vX.Y.Z && git push origin vX.Y.Z`.

Do **not** bump the version or edit `CHANGELOG.md` in a feature PR unless asked — the
release commit does all three version locations at once (see "Releasing" below).

## Tests

- Runner is `node:test`; no test framework, no mocks for HTTP/WebSocket (real servers on
  ephemeral ports, temp directories for libraries).
- `pnpm test` runs `node --test test/`. Where subprocess spawning is restricted (some
  sandboxes), run `pnpm test:inproc`.
- **Add a regression test** for every fix. If you can't test a thing directly (e.g. the
  Windows UAC prompt), test the contract: the assembled command line, the message, the
  status code.
- **Tests must be environment-independent.** Use `port: 0` and temp dirs; use
  `203.0.113.x` (TEST-NET-3) for "unreachable". Do not assume a port is free because it
  is free on your machine. (Two real tests broke this way.)
- Expected count is printed at the end; it grows with every fix. Mention the count in
  your PR description.
- If the extension needs a new DOM selector, extend `test/helpers/fake-dom.js`. Don't
  weaken the extension to please a fake.

## Code conventions

- **ES modules everywhere.** No TypeScript, no build step for the daemon or extension.
- **Daemon dependencies** are deliberately few (`ws`, `music-metadata`). Ask before adding
  one, and never add one to the extension — it must stay a single importable-free file.
- 2-space indent, single quotes, semicolons, JSDoc on exported functions and on
  non-obvious helpers.
- Errors by users are messages, not stack traces. Follow `describeWriteFailure` /
  `HttpError` patterns; keep messages actionable and accurate.
- `daemon/lib/protocol.js` is the single source of truth for message names and limits.
- Extension code must run in Spotify's CEF: avoid APIs that may be missing without a
  guard (see `AbortSignal.timeout`), never use Node built-ins, never assume
  `requestIdleCallback`.
- Panel client JS lives inside a template literal in `daemon/lib/panel.js`: escape
  backslashes (`\\n`, `\\\\`). The compile test catches sloppy edits.
- Comments should explain *why* when the reason is non-obvious (the code already has
  several such notes; keep that style).

## Extension-specific rules

1. One file, no imports, no build.
2. Top bar button: pass the SVG as the **`icon` argument**; never set `element.innerHTML`.
3. Guest UI for local playback is the **miniplayer overlay only** (the player-bar mirror
   was removed in 2.1.1 — don't reintroduce without discussion).
4. Joining is explicit. No auto-join, no auto-reconnect after `SESSION_END` or Disconnect.
5. Any `http://`/`ws://` link to a non-loopback host is rejected with a clear message
   (mixed content).
6. `VERSION` in the extension and `SERVICE_VERSION` in the daemon must match
   `package.json`.

## Releases

1. `pnpm test` is green; CI is green.
2. Bump the version in **three** places:
   - `daemon/server.js` → `SERVICE_VERSION`
   - `extension/local-sync.js` → `VERSION`
   - `package.json` → `version`
3. Add a `CHANGELOG.md` section (what + why, user-facing language, newest at the top).
4. Build the portable package: `./scripts/make-portable.ps1` (Windows) →
   `dist/tailscale-local-sync-portable.zip`. Verify `/health` and one host+guest join.
5. Optional stable snapshot: zip `daemon extension scripts test package.json
   config.example.json README.md CHANGELOG.md LICENSE` to
   `dist/tailscale-local-sync-vX.Y.Z-source.zip` (the rollback point).
6. Commit, tag `vX.Y.Z`, push both.
7. GitHub Releases: attach the portable zip and summarize from the changelog.

## Editing the docs

- User-facing behaviour → `docs/USAGE.md` (long guide) and `README.md` (overview).
- Architecture, protocol, invariants, gotchas → `ARCHITECTURE.md`.
- Process/conventions → `CONTRIBUTING.md` (this file).
- Every user-visible change → `CHANGELOG.md`.

Keep both files accurate when you change behaviour — future contributors (and LLMs)
will trust them.

## Security reports

See [SECURITY.md](SECURITY.md). Don't open a public issue for a vulnerability; describe it
privately first.
