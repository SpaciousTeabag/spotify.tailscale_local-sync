/**
 * The browser control panel served at `/`.
 *
 * It is a single page: the server renders static markup + a tiny client script
 * that talks to `/api/*`. All setup actions (install extension, apply Spicetify,
 * configure Tailscale Serve, restart) are buttons here rather than terminal
 * incantations.
 */

/**
 * @param {{version: string, nodeName: string, daemonPort: number}} options
 * @returns {string} HTML
 */
export function renderPanel({ version, nodeName, daemonPort }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tailscale Local Sync — ${escapeHtml(nodeName)}</title>
<style>
  :root { color-scheme: dark; --ok:#1ed760; --warn:#f5c542; --bad:#f57373; --muted:#a7a7a7; --line:#2a2a2a; --card:#1c1c1c; }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 20px 60px; background:#121212; color:#e8e8e8;
         font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:860px; margin:0 auto; }
  header { display:flex; align-items:center; gap:14px; flex-wrap:wrap; margin-bottom:6px; }
  h1 { font-size:24px; margin:0; letter-spacing:-.02em; }
  .pill { display:inline-flex; align-items:center; gap:7px; border:1px solid var(--line); border-radius:999px;
          padding:4px 11px; font-size:12px; font-weight:700; color:var(--muted); }
  .dot { width:9px; height:9px; border-radius:50%; background:var(--muted); }
  .sub { color:var(--muted); margin:0 0 22px; font-size:13px; }
  nav { display:flex; gap:6px; border-bottom:1px solid var(--line); margin-bottom:20px; }
  nav button { all:unset; cursor:pointer; padding:9px 14px; font-size:14px; font-weight:600; color:var(--muted);
               border-bottom:2px solid transparent; margin-bottom:-1px; }
  nav button.on { color:#fff; border-bottom-color:var(--ok); }
  section.pane { display:none; }
  section.pane.on { display:block; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin-bottom:14px; }
  .card > h2 { font-size:13px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 10px; }
  .step { display:flex; gap:12px; align-items:flex-start; }
  .step .num { flex:0 0 26px; height:26px; border-radius:50%; display:grid; place-items:center;
               font-size:12px; font-weight:800; background:#262626; color:var(--muted); }
  .step.done .num { background:var(--ok); color:#121212; }
  .step .body { flex:1; min-width:0; }
  .step h3 { margin:0 0 3px; font-size:15px; }
  .step p { margin:0; color:var(--muted); font-size:13px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }
  button.act { all:unset; cursor:pointer; padding:7px 13px; border-radius:999px; font-size:12px; font-weight:700;
               background:rgba(255,255,255,.1); color:#fff; }
  button.act:hover { background:rgba(255,255,255,.2); }
  button.act.primary { background:var(--ok); color:#121212; }
  button.act:disabled { opacity:.45; cursor:default; }
  button.act.small { padding:4px 10px; font-size:11px; }
  input[type=text] { flex:1 1 260px; min-width:0; background:#242424; color:#fff; border:1px solid #3d3d3d;
                     border-radius:6px; padding:7px 9px; font:inherit; font-size:13px; }
  code, pre { background:#0e0e0e; border:1px solid var(--line); border-radius:8px; }
  code { padding:1px 5px; font-size:12.5px; }
  pre { padding:10px 12px; overflow-x:auto; font-size:12.5px; line-height:1.5; margin:8px 0 0; }
  pre code { border:0; background:none; padding:0; }
  .guest { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:8px; }
  .guest .url { font-size:14px; font-weight:700; color:var(--ok); word-break:break-all; }
  .kv { display:grid; grid-template-columns:190px 1fr; gap:6px 16px; font-size:13px; }
  .kv dt { color:var(--muted); }
  .kv dd { margin:0; word-break:break-word; }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
  .muted { color:var(--muted); }
  #toast { position:fixed; right:18px; bottom:18px; max-width:520px; background:#1c1c1c; border:1px solid var(--line);
           border-left:3px solid var(--ok); border-radius:8px; padding:10px 14px; font-size:13px; display:none;
           white-space:pre-wrap; box-shadow:0 10px 30px rgba(0,0,0,.5); }
  #toast.bad { border-left-color:var(--bad); }
  details { border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin-bottom:10px; background:var(--card); }
  details summary { cursor:pointer; font-weight:700; font-size:14px; }
  details p, details ul { color:#d6d6d6; font-size:13.5px; }
  details code { font-size:12px; }
  a { color:var(--ok); }
</style>
</head>
<body>
<main>
  <header>
    <h1>Tailscale Local Sync</h1>
    <span class="pill"><span class="dot" id="dot"></span><span id="pill">checking…</span></span>
  </header>
  <p class="sub">Daemon <strong>${escapeHtml(nodeName)}</strong> · port ${daemonPort} · v${escapeHtml(version)}</p>
  <p class="sub" id="pc-role" style="margin-top:2px"></p>
  <div class="row" id="role-row" style="margin:6px 0 2px;gap:6px;align-items:center">
    <span class="muted" style="font-size:12px">This PC is:</span>
    <button class="act small" id="role-auto" data-role="auto">Auto</button>
    <button class="act small" id="role-host" data-role="host">Host</button>
    <button class="act small" id="role-listener" data-role="listener">Listener</button>
  </div>

  <div class="card" id="write-warning" style="display:none;border-color:#f57373">
    <h2 style="color:#f57373">This daemon cannot write to your profile</h2>
    <p class="muted" id="write-warning-msg" style="margin:0 0 10px">It was started in a restricted context, so installing
    the extension or patching Spotify will fail with <code>EPERM</code>. Start Local Sync by double-clicking
    <code>Start Local Sync.cmd</code> in Explorer (or the Desktop shortcut), then reload this page.</p>
    <div class="row">
      <button class="act" id="btn-copy-start">Copy the start command</button>
      <span class="muted" style="font-size:12px">A normal user process has the rights this needs.</span>
    </div>
  </div>

  <div class="card" id="serve-warning" style="display:none;border-color:#f5c542">
    <h2 style="color:#f5c542">Tailscale Serve is not answering</h2>
    <p class="muted" id="serve-warning-msg" style="margin:0 0 10px">Guests cannot join until Serve is registered again. Tailscale updates,
    reinstalls and <code>tailscale serve reset</code> can drop the mapping.</p>
    <div class="row">
      <button class="act primary" id="btn-repair-serve">Re-run Tailscale Serve</button>
      <button class="act small" id="btn-repair-full">Also fix firewall…</button>
      <span class="muted" style="font-size:12px">One UAC prompt each. The first only re-registers Serve.</span>
    </div>
  </div>

  <div class="card" id="offline" style="display:none;border-color:#f57373">
    <h2 class="bad" style="color:#f57373">Daemon not reachable</h2>
    <p id="offline-msg" class="muted" style="margin:0 0 10px">This page could not reach the helper daemon.</p>
    <div class="row">
      <button class="act primary" id="btn-reload">Reload page</button>
      <span class="muted" style="font-size:12px">Start the daemon first: Desktop shortcut, or <code>Start Local Sync.cmd</code>.</span>
    </div>
  </div>

  <nav>
    <button class="on" data-tab="setup">Setup</button>
    <button data-tab="listener">Listener</button>
    <button data-tab="status">Status</button>
    <button data-tab="faq">FAQ</button>
  </nav>

  <section class="pane on" id="pane-setup">
    <div class="card">
      <h2>Go live</h2>
      <p class="muted" style="margin-top:0">One action: install the extension, configure HTTPS, apply Spicetify, and hand you the invite.</p>
      <div class="row">
        <button class="act primary" id="btn-golive">Go live</button>
        <button class="act" id="btn-admin-fix" title="Opens a single Windows elevation prompt">Fix with admin</button>
        <button class="act small" id="btn-recheck">Re-check</button>
      </div>
      <div id="golive-log" style="margin-top:10px;font-size:12.5px;display:grid;gap:4px"></div>
    </div>

    <div class="card">
      <div class="step" id="step-library"><div class="num">1</div><div class="body">
        <h3>Local music folders</h3>
        <p id="library-note">—</p>
        <div class="row" id="dirs-list"></div>
        <div class="row">
          <button class="act" id="btn-add-folder">Browse…</button>
          <button class="act primary" id="btn-save-folders">Save folders</button>
          <span class="muted" id="folders-hint" style="font-size:12px"></span>
        </div>
        <div class="row">
          <input type="text" id="folder-path" placeholder="or paste a path, e.g. D:\\Music or \\\\nas\\music" spellcheck="false">
          <button class="act" id="btn-add-path">Add path</button>
        </div>
        <div id="browser" style="display:none;margin-top:12px">
          <div class="row" style="gap:8px;align-items:center">
            <button class="act small" id="btn-browser-up">↑ Up</button>
            <span class="muted" id="browser-path" style="font-size:12px;word-break:break-all;flex:1 1 240px"></span>
          </div>
          <div class="row" id="browser-shortcuts" style="gap:6px"></div>
          <div id="browser-list" style="max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:8px;margin-top:8px"></div>
          <div class="row">
            <button class="act primary small" id="btn-browser-use">Use this folder</button>
            <button class="act small" id="btn-browser-cancel">Cancel</button>
            <span class="muted" id="browser-note" style="font-size:12px"></span>
          </div>
        </div>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-extension"><div class="num">2</div><div class="body">
        <h3>Extension installed in Spicetify</h3>
        <p id="extension-note">—</p>
        <div class="row">
          <button class="act primary" id="btn-install">Install / reinstall</button>
          <span class="muted" id="install-hint" style="font-size:12px"></span>
        </div>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-apply"><div class="num">3</div><div class="body">
        <h3>Spicetify applied to Spotify</h3>
        <p id="apply-note">—</p>
        <div class="row">
          <button class="act" id="btn-apply">Run spicetify apply</button>
        </div>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-serve"><div class="num">4</div><div class="body">
        <h3>HTTPS for guests (Tailscale Serve)</h3>
        <p id="serve-note">—</p>
        <div class="row">
          <input type="text" id="public-host" placeholder="obz-laptop.tailbef6a.ts.net" spellcheck="false">
          <input type="text" id="serve-port" placeholder="8443" style="flex:0 0 90px" spellcheck="false">
          <button class="act" id="btn-save-host">Save</button>
          <button class="act" id="btn-serve">Configure Serve</button>
        </div>
        <pre><code id="serve-cmd"></code></pre>
        <div class="row"><button class="act small" id="btn-copy-serve">Copy command</button>
        <span class="muted" style="font-size:12px">Run it in an <strong>elevated</strong> PowerShell.</span></div>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-firewall"><div class="num">5</div><div class="body">
        <h3>Windows firewall</h3>
        <p id="firewall-note">Inbound TCP ${daemonPort} must be allowed on the Private profile. This cannot be verified from here.</p>
        <pre id="firewall-block"><code id="firewall-cmd"></code></pre>
        <div class="row" id="firewall-actions"><button class="act small" id="btn-copy-firewall">Copy command</button>
        <span class="muted" style="font-size:12px">Elevated PowerShell, once.</span></div>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-guest"><div class="num">6</div><div class="body">
        <h3>Guest link</h3>
        <p>Tell your guest to open Spotify → <strong>Local Sync</strong> → paste this → <strong>Join</strong>.</p>
        <div class="guest"><span class="url" id="guest-url">not configured yet</span>
          <button class="act small" id="btn-copy-guest">Copy</button>
          <button class="act small" id="btn-copy-invite">Copy invite</button></div>
      </div></div>
    </div>
  </section>

  <section class="pane" id="pane-listener">
    <div class="card">
      <h2>Listening only — no hosting</h2>
      <p class="muted" style="margin:0">You only need two things: the extension inside Spotify, and the guest link from whoever is hosting.
      You do <strong>not</strong> need to keep this app running to listen, and your own music files are never used.</p>
    </div>

    <div class="card">
      <div class="step" id="step-listener-ext"><div class="num">1</div><div class="body">
        <h3>Install the extension in Spotify</h3>
        <p id="listener-ext-note">—</p>
        <div class="row">
          <button class="act primary" id="btn-listener-install">Install extension</button>
          <button class="act" id="btn-listener-apply">Run spicetify apply</button>
        </div>
        <p class="muted" style="font-size:12px;margin:8px 0 0">Close Spotify first if Windows complains.
        It copies <code>extension/local-sync.js</code> into your Spicetify folder and registers it.</p>
      </div></div>
    </div>

    <div class="card">
      <div class="step" id="step-listener-join"><div class="num">2</div><div class="body">
        <h3>Join the host from Spotify</h3>
        <ol style="margin:8px 0 0;padding-left:20px;color:#d6d6d6;font-size:13.5px">
          <li>Open Spotify.</li>
          <li>Click the <strong>cast icon</strong> in the top bar, or press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>.</li>
          <li>Paste the host's guest link into <strong>Join a host</strong> and click <strong>Join</strong>.</li>
          <li>The status turns blue and whatever they play starts mirroring here.</li>
        </ol>
        <p class="muted" style="font-size:12px;margin:10px 0 0">The link must start with <code>https://</code> (Spotify refuses
        insecure connections). Paste it below to check it before trying Spotify:</p>
        <div class="row">
          <input type="text" id="link-input" placeholder="https://host.tailnet.ts.net:8443" spellcheck="false">
          <button class="act" id="btn-test-link">Test link</button>
        </div>
        <p id="link-note" style="font-size:12.5px;margin:8px 0 0"></p>
      </div></div>
    </div>

    <div class="card">
      <h2>Good to know</h2>
      <ul style="margin:0;padding-left:20px;color:#d6d6d6;font-size:13.5px">
        <li>After step 1 you can close this window — listening does not use the helper daemon.</li>
        <li>Spotify will be paused while the host's local file plays; the floating card shows what is playing.</li>
        <li>Only one machine hosts at a time. To host your own files later, use the <strong>Setup</strong> tab.</li>
      </ul>
    </div>
  </section>

  <section class="pane" id="pane-status">
    <div class="card"><h2>Daemon</h2><dl class="kv" id="kv-daemon"></dl></div>
    <div class="card"><h2>Library</h2><dl class="kv" id="kv-library"></dl></div>
    <div class="card"><h2>Session</h2><dl class="kv" id="kv-session"></dl></div>
    <div class="card"><h2>Extension in Spotify</h2><dl class="kv" id="kv-extension"></dl>
      <p class="muted" style="font-size:12px;margin:10px 0 0">If <code>ui</code> is empty, Spotify has not loaded the
      extension in this session — restart Spotify, or press Ctrl+Shift+L in Spotify.</p></div>
    <div class="card"><h2>Advanced</h2>
      <div class="row">
        <button class="act" id="btn-restart">Restart daemon</button>
        <button class="act" id="btn-quit">Stop daemon</button>
        <span class="muted" style="font-size:12px">Restart applies config.json changes; Stop shuts the helper down.</span>
      </div>
      <div class="row" style="margin-top:10px">
        <button class="act" id="btn-shortcut">Create Desktop shortcut</button>
        <span class="muted" style="font-size:12px">That shortcut is the "start" button: a page served by the daemon cannot show one when it is stopped.</span>
      </div>
      <div class="row" style="margin-top:10px">
        <button class="act" id="btn-exposure">Change exposure</button>
        <span class="muted" id="exposure-note" style="font-size:12px">…</span>
      </div>
      <div class="row" style="margin-top:10px">
        <button class="act" id="btn-autostart">Toggle start at sign-in</button>
        <span class="muted" id="autostart-note" style="font-size:12px">…</span>
      </div>
    </div>
  </section>

  <section class="pane" id="pane-faq">
    <details open><summary>The guest sees “insecure WebSocket connection … may not be initiated”</summary>
      <p>Spotify's UI is a HTTPS page, and browsers refuse <code>ws://</code>/<code>http://</code> to anything but
      <code>localhost</code>. The guest must use an <strong>https://</strong> link. Set up Tailscale Serve (step 4),
      then give them the Guest link.</p></details>
    <details><summary>How do I get an HTTPS certificate?</summary>
      <p>In the Tailscale admin console: <strong>DNS → HTTPS Certificates → Enable</strong>. MagicDNS must be on.
      Tailscale then issues a publicly trusted certificate for
      <code>&lt;machine&gt;.&lt;tailnet&gt;.ts.net</code> — no self-signed warnings, nothing to install on the guest.</p></details>
    <details><summary>Tailscale Serve says “Access is denied”</summary>
      <p>It talks to the Tailscale service through an admin-protected pipe. Run
      <code>tailscale serve --bg --https=8443 http://127.0.0.1:${daemonPort}</code> in an
      <strong>elevated</strong> PowerShell. The panel's Configure button can also fail the same way — that's expected
      when the daemon runs as a normal user.</p></details>
    <details><summary>The guest cannot reach the guest link at all</summary>
      <p>Allow inbound TCP ${daemonPort} on the Private profile (step 5), then from the guest run
      <code>curl.exe &lt;guest link&gt;/health</code>. If that fails, check Tailscale is connected on both machines
      (<code>tailscale status</code>) and that the link uses the MagicDNS name, not the Windows computer name.</p></details>
    <details><summary>I don't see the Local Sync button in Spotify</summary>
      <p>Press <strong>Ctrl+Shift+L</strong> — the panel always opens by shortcut. If nothing happens, the extension
      isn't loaded: install it (step 2), run <code>spicetify apply</code> with Spotify closed (step 3), then restart
      Spotify. Look for a small floating “Local Sync” pill at the bottom-left if the top bar can't host it.</p></details>
    <details><summary>Spotify doesn't list my local file</summary>
      <p>Add the folder in Spotify: <strong>Settings → Local Files → Add a source</strong>, pointing at the same folder
      as <code>musicDirs</code>. Then it appears under <em>Your Library → Local Files</em>. Playback works without it,
      but Spotify will not show the track.</p></details>
    <details><summary>The guest joins but hears nothing</summary>
      <p>The host's file probably didn't match an indexed track. Check
      <a href="/library?limit=25">/library</a> and compare with the URI in the host's state. Mismatches usually mean
      the folder isn't in <code>musicDirs</code>, or the file has no tags and an unexpected filename.</p></details>
    <details><summary>Spotify updated itself and the extension vanished</summary>
      <p>Spotify updates overwrite the patched UI. Close Spotify and press <strong>Run spicetify apply</strong>
      (step 3), then reopen Spotify.</p></details>
    <details><summary>Port already in use</summary>
      <p>Another daemon (or app) owns the port. Stop it, or change <code>port</code> in <code>config.json</code> and
      restart from the Status tab. Remember to update the Tailscale Serve target if you change it.</p></details>
    <details><summary>What does “Re-run Tailscale Serve” do?</summary>
      <p>It opens one elevated PowerShell that runs
      <code>tailscale serve --bg --https=&lt;servePort&gt; http://127.0.0.1:&lt;daemonPort&gt;</code>
      and prints <code>tailscale serve status</code> before and after. Nothing else — no firewall
      change, no Spicetify, no file writes. Use <em>Also fix firewall…</em> only if you have switched
      this PC to direct exposure; with the default loopback bind the firewall rule is not needed,
      which is why step 5 marks itself done.</p></details>
    <details><summary>How does the panel know if this PC is hosting or listening?</summary>
      <p>The extension reports its mode to the daemon every ~30 seconds (a small
      <code>/here</code> beacon plus on every state change). The panel shows the last report
      under the title: <em>hosting</em>, <em>listening</em>, <em>idle</em>, or
      <em>no extension has reported yet</em>, with how long ago it arrived. That is also why
      host-only warnings stay hidden on a listener machine: the extension says it is a guest,
      and a guest never needs Serve locally.</p></details>
    <details><summary>The guest link suddenly stopped working</summary>
      <p>Most often Tailscale Serve lost its mapping — a Tailscale update, a reinstall, logging the node
      out/in, or <code>tailscale serve reset</code> will do it. The panel then shows a
      <strong>“Tailscale Serve is not answering”</strong> banner: press <strong>Repair with admin</strong>
      (one UAC prompt) and re-check. Verify with <code>curl.exe &lt;guest link&gt;/health</code>.</p></details>
    <details><summary>Where is the Start button?</summary>
      <p>This page is served <em>by</em> the daemon, so it cannot exist while the daemon is stopped. Use the
      <strong>Desktop shortcut</strong> (Advanced → <em>Create Desktop shortcut</em>) or
      <code>Start Local Sync.cmd</code> to start it; this page then gives you <strong>Stop</strong> and
      <strong>Restart</strong>. Turn on <em>start at sign-in</em> if you never want to think about it again.</p></details>
    <details><summary>How do I stop it? (it runs without a window)</summary>
      <p>Panel → <strong>Status</strong> → <strong>Stop daemon</strong>. That shuts the helper down cleanly, even
      when it was started hidden or at sign-in. If you launched it from the console window instead, <kbd>Ctrl</kbd>+<kbd>C</kbd>
      works. <strong>Restart daemon</strong> is the one to use after editing <code>config.json</code>.
      If autostart is enabled, it will come back the next time you sign in.</p></details>
    <details><summary>Does the host have to keep this running?</summary>
      <p>Yes — the daemon serves the audio and relays state. Start it with <code>pnpm start</code> in the project folder
      and leave the terminal open, or keep this page open in a tab (it lives as long as the daemon).</p></details>
    <details><summary>Can two people host at once?</summary>
      <p>One host per daemon. A second host with a different name is rejected; reconnecting with the same node name
      replaces the stale session. Guests can be several.</p></details>
  </section>
</main>

<div id="toast"></div>

<script>
(function () {
  'use strict';
  var state = null;
  var folders = null;          // folders being edited
  var foldersInitialised = false;
  var browser = { open: false, path: null, parent: null };

  function text(id, value) { var el = document.getElementById(id); if (el) el.textContent = value; }
  function setStep(id, done) {
    var el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('done', Boolean(done));
  }
  function toast(message, bad) {
    var el = document.getElementById('toast');
    el.textContent = message;
    el.className = bad ? 'bad' : '';
    el.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.style.display = 'none'; }, 6000);
  }
  function bytes(n) { return n >= 1024 ? (Math.round(n / 1024) + ' KB') : (n + ' B'); }

  async function api(pathname, options) {
    var opts = options || {};
    var headers = Object.assign({ 'X-Local-Sync': '1' }, opts.headers || {});
    var response = await fetch(pathname, Object.assign({}, opts, { headers: headers }));
    var body = null;
    try { body = await response.json(); } catch (e) { body = { ok: false, error: 'bad json' }; }
    if (!response.ok) throw Object.assign(new Error(body.message || body.error || ('HTTP ' + response.status)), { body: body });
    return body;
  }

  function renderStatus(s) {
    // How the panel knows what this PC is doing: the extension beacons its mode
    // here every ~30s. Absent that, we cannot know and say so.
    var role = document.getElementById('pc-role');
    if (role) {
      var ext = s.extension || {};
      var ageMs = ext.seenAt ? Date.now() - ext.seenAt : null;
      var age = ageMs === null ? '' : ' · reported ' + Math.max(0, Math.round(ageMs / 1000)) + 's ago';
      var what;
      if (!ext.seenNode) what = 'no Local Sync extension has reported to this daemon yet';
      else if (ext.mode === 'host') what = 'hosting — this PC is the music source';
      else if (ext.mode === 'guest') what = 'listening — this PC is a guest of another host';
      else what = 'idle — the extension is open but not hosting or listening';
      role.textContent = 'This PC: ' + what + age + (role !== 'auto' ? '  ·  role set to ' + role : '');
      role.style.color = ext.mode === 'host' ? '#f5c542' : (ext.mode === 'guest' ? '#4c9aff' : '');
    }
    var phase = s.session.hostConnected ? 'hosting' : (s.extension.ui ? 'ready' : 'idle');
    var pill = document.getElementById('pill');
    var dot = document.getElementById('dot');
    if (s.session.hostConnected) {
      pill.textContent = 'Hosting · ' + s.session.guests + ' guest(s)';
      dot.style.background = 'var(--ok)';
    } else if (s.extension.ui) {
      pill.textContent = 'Extension ready · not hosting';
      dot.style.background = '#57b6ff';
    } else {
      pill.textContent = 'Extension not loaded in Spotify';
      dot.style.background = 'var(--warn)';
    }

    // 1. library -----------------------------------------------------------
    if (!foldersInitialised && Array.isArray(s.library.folders)) {
      folders = s.library.folders.slice();
      foldersInitialised = true;
    }
    setStep('step-library', s.library.tracks > 0);
    text('library-note', s.library.tracks + ' track(s) indexed from ' + s.library.dirs + ' folder(s) · '
      + (s.library.watching ? 'watching for changes' : 'watching disabled'));
    renderFolders();

    // 2. extension ---------------------------------------------------------
    var ext = s.setup;
    setStep('step-extension', ext.installed);
    text('extension-note', ext.installed
      ? 'Installed in ' + ext.extensionsDir + (ext.listed ? ' and registered in config-xpui.ini.' : '.')
      : (ext.spicetifyInstalled ? 'Not installed yet — click Install.' : 'Spicetify not detected for this user.'));
    var installHint = document.getElementById('install-hint');
    if (installHint) {
      installHint.textContent = ext.spotifyRunning
        ? 'Spotify is running — quit it first, or the file stays locked and the copy is refused.'
        : '';
    }

    // 3. apply -------------------------------------------------------------
    setStep('step-apply', ext.injected && ext.injectedCurrent);
    text('apply-note', ext.injected
      ? (ext.injectedCurrent ? 'Spotify is patched with the current extension build.' : 'Spotify has an older build — run apply to refresh it.')
      : 'Spotify is not patched yet.');
    var applyBtn = document.getElementById('btn-apply');
    applyBtn.disabled = ext.spotifyRunning;
    applyBtn.title = ext.spotifyRunning ? 'Close Spotify first' : '';

    // 4. serve -------------------------------------------------------------
    setStep('step-serve', s.setup.serveReachable);
    var serveWarning = document.getElementById('serve-warning');
    var role = s.setup.role || 'auto';
    var extMode = (s.extension && s.extension.mode) || '';
    if (serveWarning) {
      // Only a PC that intends to host needs Serve. "Auto" trusts the extension:
      // it warns only while that PC is actually hosting, and never on a listener.
      var needsServe = role === 'host' || (role === 'auto' && extMode === 'host');
      serveWarning.style.display = (needsServe && s.setup.publicHost && !s.setup.serveReachable) ? 'block' : 'none';
    }
    ['auto', 'host', 'listener'].forEach(function (name) {
      var button = document.getElementById('role-' + name);
      if (!button) return;
      var active = role === name;
      if (active) button.classList.add('primary'); else button.classList.remove('primary');
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    var writeWarning = document.getElementById('write-warning');
    if (writeWarning) {
      writeWarning.style.display = (s.setup.writeAccess === false) ? 'block' : 'none';
    }
    text('serve-note', s.setup.serveReachable
      ? 'Reachable at ' + s.setup.guestUrl
      : (s.setup.publicHost
        ? 'Not reachable yet: ' + (s.setup.serveError || 'check Tailscale Serve and firewall.')
        : 'Set your MagicDNS name (or click Configure Serve to detect it).'));
    var hostInput = document.getElementById('public-host');
    if (document.activeElement !== hostInput) hostInput.value = s.setup.publicHost || '';
    var portInput = document.getElementById('serve-port');
    if (document.activeElement !== portInput) portInput.value = s.setup.servePort;

    // 6. guest link --------------------------------------------------------
    setStep('step-guest', Boolean(s.setup.guestUrl) && s.setup.serveReachable);
    text('guest-url', s.setup.guestUrl || 'not configured yet');

    // listener tab ---------------------------------------------------------
    setStep('step-listener-ext', ext.installed);
    text('listener-ext-note', ext.installed
      ? ('Extension installed' + (ext.injected && ext.injectedCurrent
          ? ' and Spotify is patched with the current build.'
          : '. If Spotify still runs an older build, close it and click Run spicetify apply.'))
      : 'Not installed yet — click Install extension.');

    // status tab -----------------------------------------------------------
    fill('kv-daemon', [
      ['Node name', s.daemon.nodeName],
      ['Version', s.daemon.version],
      ['Port', String(s.daemon.port)],
      ['Uptime', s.daemon.uptimeSec + 's'],
      ['Spotify running', s.setup.spotifyRunning ? 'yes' : 'no'],
    ]);
    fill('kv-library', [
      ['Tracks', String(s.library.tracks)],
      ['Folders', String(s.library.dirs)],
      ['Watching', s.library.watching ? 'yes' : 'no'],
      ['Last scan', s.library.lastScanAt ? new Date(s.library.lastScanAt).toLocaleString() : 'never'],
    ]);
    fill('kv-session', [
      ['Host', s.session.hostConnected ? (s.session.hostNode || 'yes') : 'not hosting'],
      ['Guests', String(s.session.guests)],
      ['Last state', s.session.lastStateAt ? new Date(s.session.lastStateAt).toLocaleTimeString() : '—'],
    ]);
    fill('kv-extension', [
      ['Loaded', s.extension.helloCount ? 'yes' : 'no beacon since daemon start'],
      ['UI', s.extension.ui || '—'],
      ['Mounted', s.extension.mounted ? 'yes' : 'no'],
      ['On-screen box', s.extension.rect || '—'],
      ['Node', s.extension.seenNode || '—'],
    ]);
  }

  function fill(id, pairs) {
    var el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = '';
    pairs.forEach(function (pair) {
      var dt = document.createElement('dt');
      dt.textContent = pair[0];
      var dd = document.createElement('dd');
      dd.textContent = pair[1];
      el.appendChild(dt);
      el.appendChild(dd);
    });
  }

  function bindIsLocal(s) {
    var bind = String(s.daemon.bind || '');
    return bind.indexOf('127.') === 0 || bind === 'localhost' || bind.indexOf('::1') === 0;
  }

  function renderCommands(s) {
    var serve = 'tailscale serve --bg --https=' + s.setup.servePort + ' http://127.0.0.1:' + s.daemon.port;
    text('serve-cmd', serve);
    text('firewall-cmd', '.\\\\scripts\\\\firewall-rule.ps1 -Port ' + s.daemon.port);

    var localOnly = bindIsLocal(s);
    // With a loopback bind there is nothing to open: Serve reaches it locally.
    setStep('step-firewall', localOnly);
    text('firewall-note', localOnly
      ? 'Not needed: the daemon only listens on 127.0.0.1, so guests reach it through Tailscale Serve (port ' + s.setup.servePort + ') and nothing else.'
      : 'Inbound TCP ' + s.daemon.port + ' must be allowed on the Private profile for direct access.');

    var block = document.getElementById('firewall-block');
    var actions = document.getElementById('firewall-actions');
    if (block) block.style.display = localOnly ? 'none' : 'block';
    if (actions) actions.style.display = localOnly ? 'none' : 'flex';

    text('exposure-note', localOnly
      ? 'local-only — one tailnet port (' + s.setup.servePort + ', via Serve)'
      : 'directly reachable on ' + s.daemon.bind + ':' + s.daemon.port);
  }

  var refreshTimer = null;

  function showOffline() {
    var box = document.getElementById('offline');
    if (box) box.style.display = 'block';
    text('offline-msg', 'The page could not reach the daemon at ' + location.origin
      + '. It was stopped, restarted on another port, or exited. Start it (Desktop shortcut or Start Local Sync.cmd), then reload this page.');
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  async function refresh() {
    try {
      state = await api('/api/status');
      var box = document.getElementById('offline');
      if (box) box.style.display = 'none';
      renderStatus(state);
      renderCommands(state);
    } catch (error) {
      var network = error instanceof TypeError || /fetch/i.test(String(error.message || ''));
      if (network) showOffline();
      else toast('Status check failed: ' + error.message, true);
    }
  }

  async function copy(textValue, label) {
    try {
      await navigator.clipboard.writeText(textValue);
      toast(label + ' copied');
    } catch (error) {
      toast('Could not copy — select it manually', true);
    }
  }

  // folders ----------------------------------------------------------------
  function dirtyFolders() {
    if (!state || !folders) return false;
    var server = state.library.folders || [];
    if (folders.length !== server.length) return true;
    return folders.some(function (dir, index) { return dir !== server[index]; });
  }

  function renderFolders() {
    var list = document.getElementById('dirs-list');
    if (!list) return;
    list.innerHTML = '';
    (folders || []).forEach(function (dir) {
      var chip = document.createElement('span');
      chip.style.cssText = 'display:inline-flex;align-items:center;gap:6px;background:#242424;border:1px solid #3d3d3d;border-radius:6px;padding:4px 8px;font-size:12px;max-width:100%';
      var label = document.createElement('span');
      label.textContent = dir;
      label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:320px';
      var remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = 'Remove this folder';
      remove.style.cssText = 'all:unset;cursor:pointer;color:#f57373;font-weight:700';
      remove.addEventListener('click', function () {
        folders = folders.filter(function (entry) { return entry !== dir; });
        renderFolders();
      });
      chip.appendChild(label);
      chip.appendChild(remove);
      list.appendChild(chip);
    });

    var hint = document.getElementById('folders-hint');
    if (hint) hint.textContent = dirtyFolders() ? 'unsaved changes — click Save folders' : 'saved in config.json';
    var save = document.getElementById('btn-save-folders');
    if (save) save.disabled = !dirtyFolders() || !(folders && folders.length);
  }

  async function browse(folderPath) {
    document.getElementById('browser').style.display = 'block';
    try {
      var data = await api('/api/browse' + (folderPath ? '?path=' + encodeURIComponent(folderPath) : ''));
      browser.open = true;
      browser.path = data.path;
      browser.parent = data.parent;
      text('browser-path', data.path || 'Pick a drive or shortcut');
      text('browser-note', data.path
        ? (data.audioCount ? data.audioCount + ' audio file(s) directly here' : 'no audio files directly here')
        : '');
      var shortcuts = document.getElementById('browser-shortcuts');
      shortcuts.innerHTML = '';
      var groups = [
        { prefix: '💽 ', entries: data.drives || [] },
        { prefix: '📁 ', entries: data.shortcuts || [] },
      ];
      groups.forEach(function (group) {
        group.entries.forEach(function (entry) {
          var button = document.createElement('button');
          button.className = 'act small';
          button.textContent = group.prefix + entry.name + (entry.locked ? ' (locked)' : '');
          button.disabled = Boolean(entry.locked);
          if (!entry.locked) {
            button.addEventListener('click', function () { browse(entry.path); });
          }
          shortcuts.appendChild(button);
        });
      });
      var list = document.getElementById('browser-list');
      list.innerHTML = '';
      if (!data.dirs.length) {
        var empty = document.createElement('div');
        empty.className = 'muted';
        empty.style.cssText = 'padding:10px 12px;font-size:12px';
        empty.textContent = data.path ? 'No subfolders.' : 'Pick a drive above.';
        list.appendChild(empty);
      }
      (data.dirs || []).forEach(function (entry) {
        var row = document.createElement('button');
        row.className = 'act';
        row.style.cssText = 'display:block;width:100%;text-align:left;background:none;border-radius:0;border-bottom:1px solid #262626;padding:7px 12px;font-weight:500';
        row.textContent = '📁 ' + entry.name;
        row.addEventListener('click', function () { browse(entry.path); });
        list.appendChild(row);
      });
      document.getElementById('btn-browser-up').disabled = !data.parent;
    } catch (error) {
      toast('Could not open that folder: ' + error.message, true);
    }
  }

  function closeBrowser() {
    browser.open = false;
    document.getElementById('browser').style.display = 'none';
  }

  // tabs -------------------------------------------------------------------
  Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (button) {
    button.addEventListener('click', function () {
      Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.classList.remove('on'); });
      Array.prototype.forEach.call(document.querySelectorAll('section.pane'), function (p) { p.classList.remove('on'); });
      button.classList.add('on');
      document.getElementById('pane-' + button.dataset.tab).classList.add('on');
    });
  });

  // actions ----------------------------------------------------------------
  document.getElementById('btn-install').addEventListener('click', async function () {
    try {
      var result = await api('/api/extension/install', { method: 'POST' });
      toast(result.needsApply
        ? 'Extension installed. Now click "Run spicetify apply" (with Spotify closed).'
        : 'Extension reinstalled — restart Spotify to load it.');
      refresh();
    } catch (error) { toast('Install failed: ' + error.message, true); }
  });

  document.getElementById('btn-apply').addEventListener('click', async function () {
    this.disabled = true;
    toast('Running spicetify apply…');
    try {
      var result = await api('/api/spicetify/apply', { method: 'POST' });
      toast(result.ok ? 'spicetify apply succeeded — restart Spotify.' : ('spicetify apply failed: ' + (result.stderr || result.message || 'unknown')));
      refresh();
    } catch (error) {
      toast('spicetify apply failed: ' + (error.body && (error.body.message || error.body.stderr) || error.message), true);
      refresh();
    }
  });

  document.getElementById('btn-save-host').addEventListener('click', async function () {
    var host = document.getElementById('public-host').value.trim();
    var port = document.getElementById('serve-port').value.trim() || '8443';
    try {
      await api('/api/settings?publicHost=' + encodeURIComponent(host) + '&servePort=' + encodeURIComponent(port), { method: 'POST' });
      toast('Saved');
      refresh();
    } catch (error) { toast('Save failed: ' + error.message, true); }
  });

  document.getElementById('btn-serve').addEventListener('click', async function () {
    this.disabled = true;
    toast('Configuring Tailscale Serve…');
    try {
      var result = await api('/api/serve/configure', { method: 'POST' });
      toast(result.ok ? ('Serve configured. ' + (result.probe && result.probe.reachable ? 'Guest link verified.' : 'Verify with the guest link.'))
                      : (result.message || 'Serve configuration failed.'));
      refresh();
    } catch (error) {
      toast('Serve failed: ' + ((error.body && error.body.message) || error.message), true);
      refresh();
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('btn-restart').addEventListener('click', async function () {
    if (!confirm('Restart the daemon now? The page will disconnect for a moment.')) return;
    try {
      await api('/api/restart', { method: 'POST' });
      toast('Restarting… reload this page in a few seconds.');
    } catch (error) { toast('Restart failed: ' + error.message, true); }
  });

  document.getElementById('btn-copy-guest').addEventListener('click', function () {
    if (!state || !state.setup.guestUrl) return toast('No guest link yet', true);
    copy(state.setup.guestUrl, 'Guest link');
  });
  document.getElementById('btn-copy-serve').addEventListener('click', function () {
    copy(document.getElementById('serve-cmd').textContent, 'Serve command');
  });
  document.getElementById('btn-copy-firewall').addEventListener('click', function () {
    copy(document.getElementById('firewall-cmd').textContent, 'Firewall command');
  });

  // listener tab -----------------------------------------------------------
  document.getElementById('btn-listener-install').addEventListener('click', async function () {
    try {
      var result = await api('/api/extension/install', { method: 'POST' });
      toast(result.needsApply
        ? 'Extension installed. Close Spotify, then click Run spicetify apply.'
        : 'Extension installed — restart Spotify to load it.');
      refresh();
    } catch (error) {
      toast('Install failed: ' + error.message, true);
    }
  });

  document.getElementById('btn-listener-apply').addEventListener('click', async function () {
    this.disabled = true;
    toast('Running spicetify apply…');
    try {
      var result = await api('/api/spicetify/apply', { method: 'POST' });
      toast(result.ok ? 'Applied — open Spotify and join.' : ('spicetify apply failed: ' + (result.stderr || result.message || 'unknown')));
      refresh();
    } catch (error) {
      toast('spicetify apply failed: ' + ((error.body && (error.body.message || error.body.stderr)) || error.message), true);
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('btn-test-link').addEventListener('click', async function () {
    var input = document.getElementById('link-input');
    var note = document.getElementById('link-note');
    var value = String(input.value || '').trim();
    if (!value) {
      note.className = 'bad';
      note.textContent = 'Paste the guest link first.';
      return;
    }
    note.className = 'muted';
    note.textContent = 'Checking…';
    try {
      var result = await api('/api/check?url=' + encodeURIComponent(value));
      if (result.reachable) {
        note.className = 'ok';
        note.textContent = 'Reachable — host "' + (result.nodeName || 'unknown') + '", '
          + (result.tracks === null || result.tracks === undefined ? '?' : result.tracks) + ' track(s). '
          + (result.hostConnected ? 'They are hosting right now.' : 'They are not hosting yet.');
      } else {
        note.className = 'bad';
        note.textContent = result.error || 'Not reachable.';
      }
    } catch (error) {
      note.className = 'bad';
      note.textContent = 'Check failed: ' + ((error.body && error.body.message) || error.message);
    }
  });

  // folder picker ----------------------------------------------------------
  async function addTypedPath() {
    var input = document.getElementById('folder-path');
    var value = String(input.value || '').trim().replace(/^"+|"+$/g, '');
    if (!value) return toast('Paste a folder path first', true);
    try {
      var data = await api('/api/browse?path=' + encodeURIComponent(value));
      if (folders.indexOf(data.path) === -1) folders.push(data.path);
      renderFolders();
      input.value = '';
      toast('Added ' + data.path
        + (data.audioCount ? ' (' + data.audioCount + ' audio file(s) directly here)' : '')
        + ' — click Save folders to index it.');
    } catch (error) {
      toast('Cannot use that path: ' + ((error.body && error.body.message) || error.message), true);
    }
  }

  document.getElementById('btn-add-path').addEventListener('click', addTypedPath);  document.getElementById('folder-path').addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      addTypedPath();
    }
  });
  document.getElementById('btn-add-folder').addEventListener('click', function () {
    var start = (folders && folders[folders.length - 1]) || (state && state.library.folders && state.library.folders[0]) || null;
    browse(start);
  });
  document.getElementById('btn-browser-up').addEventListener('click', function () {
    if (browser.parent) browse(browser.parent);
    else browse(null);
  });
  document.getElementById('btn-browser-use').addEventListener('click', function () {
    if (!browser.path) return toast('Open a folder first', true);
    if (folders.indexOf(browser.path) === -1) folders.push(browser.path);
    renderFolders();
    closeBrowser();
  });
  document.getElementById('btn-browser-cancel').addEventListener('click', function () {
    closeBrowser();
  });
  document.getElementById('btn-save-folders').addEventListener('click', async function () {
    if (!folders || !folders.length) return toast('Add at least one folder', true);
    this.disabled = true;
    try {
      var query = folders.map(function (dir) { return 'dir=' + encodeURIComponent(dir); }).join('&');
      var result = await api('/api/library/dirs?' + query, { method: 'POST' });
      folders = result.dirs.slice();
      foldersInitialised = true;
      toast('Saved. Indexed ' + result.library.tracks + ' track(s) from ' + result.dirs.length + ' folder(s).');
      refresh();
    } catch (error) {
      toast('Could not save folders: ' + ((error.body && error.body.message) || error.message), true);
    } finally {
      this.disabled = false;
    }
  });

  // go live / admin / autostart ---------------------------------------------
  function renderGoLive(result) {
    var log = document.getElementById('golive-log');
    if (!log) return;
    log.innerHTML = '';
    (result.steps || []).forEach(function (step) {
      var row = document.createElement('div');
      row.className = step.ok ? 'ok' : 'bad';
      row.textContent = (step.ok ? 'OK  ' : 'FAIL  ') + step.name + ' — ' + step.message;
      log.appendChild(row);
    });
    if (result.needsRestart) {
      var note = document.createElement('div');
      note.className = 'muted';
      note.textContent = 'Restart Spotify so it picks up the updated extension.';
      log.appendChild(note);
    }
  }

  document.getElementById('btn-golive').addEventListener('click', async function () {
    this.disabled = true;
    toast('Working through the steps…');
    try {
      var result = await api('/api/golive', { method: 'POST' });
      renderGoLive(result);
      toast(result.ok ? 'Everything is set — copy the invite.' : 'Some steps need attention (see the list).', !result.ok);
      refresh();
    } catch (error) {
      toast('Go live failed: ' + ((error.body && error.body.message) || error.message), true);
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('btn-admin-fix').addEventListener('click', async function () {
    try {
      var result = await api('/api/admin-fix', { method: 'POST' });
      toast(result.message || 'Admin prompt opened.');
    } catch (error) {
      toast('Could not open the admin prompt: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-recheck').addEventListener('click', function () {
    refresh();
    toast('Re-checked');
  });

  document.getElementById('btn-quit').addEventListener('click', async function () {
    if (!confirm('Stop the helper daemon? Anyone listening will lose audio until it is started again.\\n\\nTo start it again, double-click the Desktop shortcut (or Start Local Sync.cmd).')) return;
    try {
      await api('/api/quit', { method: 'POST' });
      this.disabled = true;
      toast('Daemon stopped — close this tab. Start it again from the Desktop shortcut.');
      document.body.style.opacity = '0.55';
    } catch (error) {
      toast('Could not stop the daemon: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-shortcut').addEventListener('click', async function () {
    try {
      var result = await api('/api/shortcut', { method: 'POST' });
      toast(result.message || 'Desktop shortcut created.');
    } catch (error) {
      toast('Could not create the shortcut: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-copy-invite').addEventListener('click', function () {
    if (!state || !state.setup.guestUrl) return toast('No guest link yet', true);
    var text = 'Listen along with me:\\n'
      + '1. Open Spotify\\n'
      + '2. Press Ctrl+Shift+L (or click the cast icon in the top bar)\\n'
      + '3. Paste this into "Join a host" and click Join:\\n'
      + state.setup.guestUrl;
    copy(text, 'Invite');
  });

  var autostartEnabled = false;
  async function refreshAutostart() {
    try {
      var info = await api('/api/autostart');
      autostartEnabled = Boolean(info.enabled);
      var note = document.getElementById('autostart-note');
      if (note) note.textContent = info.enabled ? 'enabled — starts hidden at sign-in' : 'disabled';
    } catch (error) {
      /* the daemon may be too old for this endpoint */
    }
  }

  document.getElementById('btn-autostart').addEventListener('click', async function () {
    try {
      var result = await api('/api/autostart?enabled=' + (autostartEnabled ? '0' : '1'), { method: 'POST' });
      autostartEnabled = Boolean(result.enabled);
      toast(result.message || 'Updated');
      refreshAutostart();
    } catch (error) {
      toast('Could not change autostart: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-copy-start').addEventListener('click', function () {
    copy('Start Local Sync.cmd', 'Start command');
  });

  document.getElementById('btn-repair-serve').addEventListener('click', async function () {
    try {
      var result = await api('/api/serve/repair', { method: 'POST' });
      toast(result.message || 'Approve the Windows prompt, then press Re-check.');
    } catch (error) {
      toast('Could not open the admin prompt: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-repair-full').addEventListener('click', async function () {
    try {
      var result = await api('/api/admin-fix', { method: 'POST' });
      toast(result.message || 'Approve the Windows prompt, then press Re-check.');
    } catch (error) {
      toast('Could not open the admin prompt: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  ['auto', 'host', 'listener'].forEach(function (name) {
    document.getElementById('role-' + name).addEventListener('click', async function () {
      try {
        await api('/api/role?role=' + name, { method: 'POST' });
        toast('This PC is now treated as: ' + (name === 'auto' ? 'auto (from the extension)' : name));
        refresh();
      } catch (error) {
        toast('Could not save the role: ' + ((error.body && error.body.message) || error.message), true);
      }
    });
  });

  document.getElementById('btn-exposure').addEventListener('click', async function () {
    if (!state) return;
    var localOnly = bindIsLocal(state);
    var next = localOnly ? 'tailnet' : 'local';
    var message = localOnly
      ? 'Expose the daemon directly on the tailnet at port ' + state.daemon.port + '? You would then need the firewall rule.'
      : 'Make the daemon local-only? Guests will reach it only through Tailscale Serve (' + state.setup.servePort + ').';
    if (!confirm(message)) return;
    try {
      var result = await api('/api/bind?mode=' + next, { method: 'POST' });
      toast(result.needsRestart ? 'Saved — restart the daemon to apply.' : 'Already in that mode.');
      refresh();
    } catch (error) {
      toast('Could not change exposure: ' + ((error.body && error.body.message) || error.message), true);
    }
  });

  document.getElementById('btn-reload').addEventListener('click', function () {
    location.reload();
  });

  refresh();
  refreshAutostart();
  refreshTimer = setInterval(refresh, 4000);
})();
</script>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
