// Swift Cipher — main process.
// Runs yt-dlp (the download engine, 1,000+ sites) and ffmpeg on the user's own
// machine, so downloads use the user's internet connection and no server is needed.

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { Account } = require('./account');
const INSTALLED = require('./installed');

// Developer-only switch to skip the account checks while working on the app (never in installed
// copies, even if the .exe is renamed: see installed.js).
let LICENSING_OFF = !INSTALLED && process.env.SWIFTCIPHER_DEV_NO_LICENSE === '1';
// Owner preview builds only: src/owner-preview.json holds a hash of ONE computer's Windows MachineGuid. On that
// computer the account checks are skipped so the owner can test before the account server exists; on any other
// computer the file does nothing. Normal builds don't contain this file.
let OWNER_PREVIEW = false;
async function checkOwnerPreview() {
  let want; try { want = require('./owner-preview.json').machine; } catch { return; }
  const guid = await new Promise((resolve) => execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    { windowsHide: true }, (err, out) => resolve((/MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out || '') || [])[1] || '')));
  if (guid && crypto.createHash('sha256').update(`swiftcipher-preview:${guid.toLowerCase()}`).digest('hex') === want) {
    LICENSING_OFF = true; OWNER_PREVIEW = true;
  }
}
let account = null;

// Bundled binaries: <project>/bin in development, <install>/resources/bin when installed.
const BUNDLED_BIN = INSTALLED
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, '..', 'bin');

let USER_BIN, SETTINGS_FILE, HISTORY_FILE;
let settings = {};
let history = [];
let win = null;
const jobs = new Map(); // id -> { proc, cancelled, free }
const infoCache = new Map(); // url -> { type, count } as seen by the engine

// ---------- persistence ----------

function readJson(file, fallback) {
  // Strip a UTF-8 BOM (added by Notepad/PowerShell) so the file still parses.
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}
function writeJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch (e) { console.error(e); }
}
function saveSettings() { writeJson(SETTINGS_FILE, settings); }
function saveHistory() { writeJson(HISTORY_FILE, history.slice(0, 300)); }

// ---------- engine ----------

// yt-dlp is copied into the user's AppData so it can update itself without admin rights.
// The ready-unpacked build (folder "yt-dlp-win") starts in ~2 s; the single-file yt-dlp.exe has to
// unpack itself on every run (7-9 s on this kind of PC), so it is only kept as a fallback.
function engineDir() { return path.join(USER_BIN, 'yt-dlp-win'); }
function ytdlpPath() {
  const fast = path.join(engineDir(), 'yt-dlp.exe');
  return fs.existsSync(fast) ? fast : path.join(USER_BIN, 'yt-dlp.exe');
}

function prepareEngine() {
  fs.mkdirSync(USER_BIN, { recursive: true });
  if (!fs.existsSync(path.join(USER_BIN, 'yt-dlp.exe')) && fs.existsSync(path.join(BUNDLED_BIN, 'yt-dlp.exe'))) {
    fs.copyFileSync(path.join(BUNDLED_BIN, 'yt-dlp.exe'), path.join(USER_BIN, 'yt-dlp.exe'));
  }
  const src = path.join(BUNDLED_BIN, 'yt-dlp-win');
  if (!fs.existsSync(path.join(engineDir(), 'yt-dlp.exe')) && fs.existsSync(path.join(src, 'yt-dlp.exe'))) {
    try { fs.cpSync(src, engineDir(), { recursive: true }); } catch (e) { console.error(e); }
  }
}

// Updates the unpacked engine: newest official release, checked against its published SHA-256 before use.
async function updateFastEngine(current) {
  const gh = { headers: { 'User-Agent': 'SwiftCipher', Accept: 'application/vnd.github+json' } };
  const rel = await (await fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', gh)).json();
  const tag = String(rel?.tag_name || '');
  if (!/^\d{4}\.\d{2}\.\d{2}/.test(tag)) throw new Error('no release');
  if (tag === current) return false;
  if (jobs.size) throw new Error('busy'); // files are in use while downloading: try again next time
  const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/`;
  const sums = await (await fetch(base + 'SHA2-256SUMS')).text();
  const want = ((sums.split(/\r?\n/).find((l) => /\syt-dlp_win\.zip$/.test(l.trim())) || '').trim().split(/\s+/)[0] || '').toLowerCase();
  const zip = Buffer.from(await (await fetch(base + 'yt-dlp_win.zip')).arrayBuffer());
  if (!want || crypto.createHash('sha256').update(zip).digest('hex') !== want) throw new Error('checksum mismatch');
  const zipFile = path.join(USER_BIN, 'yt-dlp-update.zip');
  const next = path.join(USER_BIN, 'yt-dlp-win.new');
  const old = path.join(USER_BIN, 'yt-dlp-win.old');
  fs.rmSync(next, { recursive: true, force: true }); fs.mkdirSync(next, { recursive: true });
  fs.writeFileSync(zipFile, zip);
  try {
    await new Promise((res, rej) => execFile('tar', ['-xf', zipFile, '-C', next], { windowsHide: true }, (e) => (e ? rej(e) : res())));
  } finally { fs.rmSync(zipFile, { force: true }); }
  const v = await new Promise((res) => execFile(path.join(next, 'yt-dlp.exe'), ['--version'], { windowsHide: true, encoding: 'utf8' }, (e, out) => res(e ? '' : String(out).trim())));
  if (v !== tag) { fs.rmSync(next, { recursive: true, force: true }); throw new Error('new engine did not start'); }
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(engineDir())) fs.renameSync(engineDir(), old);
  fs.renameSync(next, engineDir());
  fs.rmSync(old, { recursive: true, force: true });
  return true;
}

// Environment for yt-dlp. ELECTRON_RUN_AS_NODE lets this app's own executable act as
// the JavaScript runtime YouTube now requires, so users don't need Node or Deno.
function engineEnv() {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
}

function baseArgs() {
  return [
    '--ffmpeg-location', BUNDLED_BIN,
    '--js-runtimes', `node:${process.execPath}`,
    '--color', 'no_color',
    // Without this, Windows mangles emoji and special characters in file names
    // (e.g. "🧠 …"), and the app can't find the finished file.
    '--encoding', 'utf-8',
  ];
}

// Run yt-dlp to completion and capture its output.
function capture(args) {
  return new Promise((resolve) => {
    execFile(ytdlpPath(), args, {
      env: engineEnv(), windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

// Stops a download: a recording is told to stop; the engine (and any ffmpeg it started) is killed.
function killJob(job) {
  if (typeof job.proc.stop === 'function') { job.proc.stop(); return; }
  execFile('taskkill', ['/PID', String(job.proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
}

// Turn yt-dlp's technical errors into messages a normal user understands.
function friendlyError(stderr) {
  const s = String(stderr || '');
  const rules = [
    [/Unsupported URL/i, "We couldn't find a video on this page. Check that you copied the full link of the video itself."],
    [/HTTP Error 404|HTTP Error 410/i, "This link doesn't work any more (the page or file was not found). Check that the link is complete."],
    // Must come before the login rule: this message also mentions --cookies.
    [/confirm you.?re not a bot|Sign in to confirm/i,
      'The site is temporarily limiting downloads. Wait a few minutes and try again.'],
    [/Private video|This video is private|login required|requires authentication|authentication is required|logged.in|--cookies|account/i,
      'This video is private, or the site requires you to be logged in to download it. That isn\'t supported yet.'],
    [/Video unavailable|has been removed|not available|404/i, 'This video is unavailable or has been removed.'],
    [/geo|not available in your country/i, "This video isn't available in your country."],
    [/DRM/i, "This video is copy-protected (DRM) and can't be downloaded."],
    [/getaddrinfo|Failed to resolve|Unable to download webpage|timed out|ConnectionError/i,
      'Network problem. Check your internet connection and try again.'],
    [/is not a valid URL|No such file/i, "That doesn't look like a valid link."],
  ];
  for (const [re, msg] of rules) if (re.test(s)) return msg;
  const line = s.split(/\r?\n/).reverse().find((l) => l.startsWith('ERROR:'));
  return line ? line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '') : 'Something went wrong. Please try again.';
}

async function engineVersion() {
  const r = await capture(['--version']);
  return r.code === 0 ? r.stdout.trim() : 'unknown';
}

async function updateEngine() {
  if (fs.existsSync(path.join(engineDir(), 'yt-dlp.exe'))) {
    const before = await engineVersion();
    try {
      const updated = await updateFastEngine(before);
      const version = await engineVersion();
      return { ok: true, updated, version, message: updated ? `Engine updated to ${version}` : `Engine is up to date (${version})` };
    } catch (e) {
      return { ok: false, updated: false, version: before, message: e.message === 'busy' ? 'The engine will update when no download is running.' : 'Could not check for updates. Check your internet connection.' };
    }
  }
  const r = await capture(['-U', '--update-to', 'stable']);
  const version = await engineVersion();
  const out = (r.stdout + r.stderr);
  const updated = /Updated yt-dlp to/i.test(out);
  return { ok: r.code === 0, updated, version, message: updated ? `Engine updated to ${version}` : (r.code === 0 ? `Engine is up to date (${version})` : 'Could not check for updates. Check your internet connection.') };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('get-state', async () => ({
    folder: settings.folder,
    history,
    version: await engineVersion(),
  }));

  ipcMain.handle('read-clipboard', () => clipboard.readText().trim());

  ipcMain.handle('info', async (_e, url) => {
    if (!LICENSING_OFF && !account.signedIn) return { error: 'Please sign in first.' };
    return resolveInfo(String(url || '').trim());
  });

  ipcMain.handle('download', async (_e, rawOpts) => {
    const opts = { ...rawOpts, url: String(rawOpts?.url || '') };
    if (!/^https?:\/\//i.test(opts.url)) return { blocked: 'error', message: "That doesn't look like a valid link." };
    // Not looked up yet (Download pressed straight away): look it up first, so the right way in is used
    // and a link with no video never costs a free download.
    if (!infoCache.has(opts.url)) {
      const info = await resolveInfo(opts.url);
      if (info.error) return { blocked: 'error', message: info.error };
    }
    // Playlist or not is decided here, from what the engine itself saw at this link, never by the window.
    // A link with several videos (a playlist, or a post with many videos) is counted per video; with
    // "Download all" unticked, only its first video is downloaded (and counted as one).
    const known = infoCache.get(opts.url);
    opts.playlist = known?.type === 'playlist' && !!rawOpts?.playlist;
    opts.firstOnly = known?.type === 'playlist' && !rawOpts?.playlist;
    // A download folder that can't be used (e.g. a removed USB drive) must not cost a free download.
    try { fs.mkdirSync(settings.folder, { recursive: true }); } catch {
      return { blocked: 'error', message: "Can't save to the download folder. Choose another folder and try again." };
    }
    if (LICENSING_OFF) return { id: startDownload(opts, null) };
    if (!account.signedIn) return { blocked: 'signed_out' };
    // Ask the server first: uses free downloads (one per video) or checks the subscription.
    let r;
    try {
      const freeLeft = account.status?.free_left ?? 0;
      const premium = !!account.status?.subscribed;
      const units = opts.playlist ? Math.max(1, known.count || (premium ? 1 : freeLeft) || 1) : 1;
      r = await account.consume(opts.playlist ? 'playlist' : opts.kind, opts.url, units);
      if (!r.ok) {
        if (r.error === 'device_not_registered') await account.refreshStatus();
        // reason 'device_trial_used': this computer's free downloads were used by another account.
        return { blocked: r.error, reason: r.reason, message: r.message, account: account.publicState() };
      }
      // Free downloads: never fetch more videos than were paid for with free downloads.
      opts.maxItems = r.subscribed ? 0 : units;
      return { id: startDownload(opts, r.use_id, !r.subscribed), account: account.publicState() };
    } catch (e) {
      // Counted, but the download couldn't even start: give the free download back.
      if (r?.ok && r.use_id) await account.refund(r.use_id);
      return { blocked: e.code || 'error', message: e.message, account: account.publicState() };
    }
  });

  // ---------- account ----------
  const wrap = (fn) => async (...args) => {
    try { return { ok: true, ...(await fn(...args)), account: account.publicState() }; } catch (e) {
      return { ok: false, code: e.code, error: e.message, account: account.publicState() };
    }
  };
  ipcMain.handle('account-state', wrap(async () => {
    if (account.signedIn) { await account.refreshStatus(); return { licensingOff: LICENSING_OFF }; }
    // Signed out: say whether this computer's free trial was already used, and by which (masked) email,
    // so the window opens on "Sign in" and warns that a new account here must subscribe.
    let deviceOwner = null;
    if (account.configured) { try { const h = await account.ownerHint(); if (h?.registered) deviceOwner = h.email || 'another account'; } catch {} }
    return { licensingOff: LICENSING_OFF, deviceOwner };
  }));
  ipcMain.handle('account-sign-up', wrap((_e, email, password) => account.signUp(email, password)));
  ipcMain.handle('account-sign-in', wrap((_e, email, password) => account.signIn(email, password)));
  ipcMain.handle('account-reset-password', wrap((_e, email, password) => account.resetPassword(email, password)));
  ipcMain.handle('account-sign-out', wrap(() => account.signOut()));
  ipcMain.handle('account-refresh', wrap(() => account.refreshStatus()));
  ipcMain.handle('account-subscribe', wrap(async (_e, autoRenew, months) => {
    const link = await account.createPayment(autoRenew === true, months);
    // Only ever open Flutterwave's own checkout pages.
    if (!/^https:\/\/([a-z0-9-]+\.)*flutterwave\.com\//i.test(link)) throw new Error('Unexpected payment link.');
    await shell.openExternal(link);
    return {};
  }));

  // "I have paid": ask the server to check with Flutterwave directly, then refresh the plan.
  ipcMain.handle('account-check-payment', wrap(async () => {
    let checked = null;
    try { checked = await account.checkPayments(); } catch {}
    await account.refreshStatus();
    return { applied: (checked?.applied || 0) + (checked?.renewed || 0) };
  }));

  // Auto-renew on/off (off deletes the saved card on the server).
  ipcMain.handle('account-auto-renew', wrap(async (_e, on) => {
    await account.setAutoRenew(on === true);
    return {};
  }));

  // Admin dashboard. The server checks the admin list itself; this is only a convenience gate.
  // A 404 means the database hasn't had the dashboard update yet.
  const needsUpdate = (e) => {
    if (e?.status === 404) throw new Error('The dashboard needs the database update first: run "Swift Cipher - admin dashboard update.sql" in the Supabase SQL Editor.');
    throw e;
  };
  ipcMain.handle('admin-list', wrap(async (_e, search, filter) => {
    if (!account.isAdmin) throw new Error('Admins only.');
    const r = await account.adminList(search, filter).catch(needsUpdate);
    return { totals: r.totals, revenue: r.revenue || {}, accounts: r.accounts, serverTime: r.server_time };
  }));
  ipcMain.handle('admin-payments', wrap(async () => {
    if (!account.isAdmin) throw new Error('Admins only.');
    const [r, check] = await Promise.all([
      account.adminPayments().catch(needsUpdate),
      account.checkPayments().catch(() => null),
    ]);
    return { payments: r.payments || [], lastWebhook: r.last_webhook || null, events: r.events || [],
      health: check?.health || null, functionMissing: !!check?.missing, autoRenew: r.auto_renew || null };
  }));
  ipcMain.handle('admin-update', wrap(async (_e, email, action, amount, unit) => {
    if (!account.isAdmin) throw new Error('Admins only.');
    const r = await account.adminUpdate(email, action, amount, unit).catch(needsUpdate);
    // Acting on your own account changes what this app shows too.
    if (r.email === account.status?.email) await account.refreshStatus();
    return { target: r };
  }));
  ipcMain.handle('admin-set-password', wrap(async (_e, email, password) => {
    if (!account.isAdmin) throw new Error('Admins only.');
    await account.adminSetPassword(email, password);
    return {};
  }));

  ipcMain.handle('cancel', (_e, id) => {
    const job = jobs.get(id);
    if (!job) return false;
    job.cancelled = true;
    // Kill yt-dlp and any ffmpeg it started.
    killJob(job);
    return true;
  });

  ipcMain.handle('choose-folder', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose download folder', defaultPath: settings.folder, properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return settings.folder;
    settings.folder = r.filePaths[0];
    saveSettings();
    return settings.folder;
  });

  ipcMain.handle('open-folder', () => {
    fs.mkdirSync(settings.folder, { recursive: true });
    return shell.openPath(settings.folder);
  });
  // Only files this app downloaded (listed in its history) can be opened from the window.
  const downloaded = (file) => history.some((h) => (h.files || []).includes(file));
  ipcMain.handle('open-file', (_e, file) => (downloaded(file) && fs.existsSync(file) ? shell.openPath(file) : 'missing'));
  ipcMain.handle('show-file', (_e, file) => {
    if (!downloaded(file)) { shell.openPath(settings.folder); return 'folder'; }
    if (fs.existsSync(file)) { shell.showItemInFolder(file); return ''; }
    // File was renamed or moved: open the folder it was saved in instead.
    const dir = path.dirname(file);
    shell.openPath(fs.existsSync(dir) ? dir : settings.folder);
    return 'folder';
  });

  ipcMain.handle('remove-history', (_e, id) => {
    history = history.filter((h) => h.id !== id);
    saveHistory();
    return true;
  });
  ipcMain.handle('clear-history', () => { history = []; saveHistory(); return true; });

  ipcMain.handle('update-engine', () => updateEngine());
  ipcMain.handle('open-external', (_e, url) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  });
}

// ---------- any link ----------
// yt-dlp knows 1,000+ sites by name and also reads ordinary pages. When it still can't handle a link,
// two more tries: (1) the same request posing as a real Chrome browser (gets past many "403 Forbidden"
// and bot walls), (2) Swift Cipher opens the page itself, finds the video files or players inside it
// (direct .mp4/.webm, HLS .m3u8, DASH .mpd, og:video, <video>/<source>, embedded player frames) and
// downloads that, sending the page as the referer like a browser would. What worked is remembered in
// `routes` so the download uses exactly the same way in.
const routes = new Map();
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

async function probe(url, extra = []) {
  const r = await capture([...baseArgs(), ...extra, '-J', '--flat-playlist', '--no-playlist', '--no-warnings', '--', url]);
  // Some pages make the engine answer "null" (nothing found) without an error: treat that as a failure so the
  // next way in is tried, instead of crashing on it.
  if (r.code === 0) {
    let d = null; try { d = JSON.parse(r.stdout); } catch {}
    if (!d || typeof d !== 'object') return { code: 1, stdout: '', stderr: `${r.stderr}\nERROR: No video formats found` };
  }
  return r;
}

// Errors where trying harder can't help (no internet, copy protection).
const HOPELESS = /getaddrinfo|Failed to resolve|Name or service not known|DRM|is not a valid URL/i;

// Reads a web page (max 5 MB, 20 s) the way a browser would. Returns the media links found in it.
async function sniffPage(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ctl.signal,
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } });
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const finalUrl = res.url || url;
    // The link itself is a media file.
    if (/^(video|audio)\/|mpegurl|dash\+xml|octet-stream/.test(type)) { ctl.abort(); return { media: [finalUrl], frames: [], title: '', finalUrl }; }
    const chunks = []; let size = 0;
    for await (const c of res.body) { chunks.push(c); size += c.length; if (size > 5e6) break; }
    ctl.abort();
    return { ...extractMedia(Buffer.concat(chunks).toString('utf8'), finalUrl), finalUrl };
  } catch { return { media: [], frames: [], title: '', finalUrl: url }; } finally { clearTimeout(timer); }
}

function extractMedia(html, base) {
  const t = html.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const abs = (u) => { try { const x = new URL(u.trim(), base).href; return /^https?:/i.test(x) ? x : null; } catch { return null; } };
  const media = new Set(); const frames = new Set();
  for (const m of t.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/(?:property|name)=["'](?:og:video(?::secure_url|:url)?|twitter:player:stream)["']/i.test(m[0])) continue;
    const c = /content=["']([^"']+)["']/i.exec(m[0]); const u = c && abs(c[1]); if (u) media.add(u);
  }
  for (const m of t.matchAll(/<(?:video|source|audio)\b[^>]*?\s(?:src|data-src)=["']([^"']+)["']/gi)) { const u = abs(m[1]); if (u) media.add(u); }
  for (const m of t.matchAll(/https?:\/\/[^\s"'<>()\\]+?\.(?:mp4|m4v|mov|webm|mkv|m3u8|mpd|mp3|m4a)(?:\?[^\s"'<>\\]*)?(?=["'\s<>)\\]|$)/gi)) media.add(m[0]);
  for (const m of t.matchAll(/<iframe\b[^>]*?\s(?:src|data-src)=["']([^"']+)["']/gi)) { const u = abs(m[1]); if (u) frames.add(u); }
  const og = /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i.exec(t);
  const tt = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(t);
  // Best first: streams (all qualities), then files with the biggest resolution in the name; ads last.
  const score = (u) => (/\.m3u8|\.mpd/i.test(u) ? 3000 : 0) + Math.max(0, ...[...u.matchAll(/(\d{3,4})p?/g)].map((x) => Math.min(+x[1], 2160)))
    - (/\b(ads?|preroll|promo|banner|sprite|thumb|preview)\b/i.test(u) ? 5000 : 0);
  return { media: [...media].sort((a, b) => score(b) - score(a)).slice(0, 6), frames: [...frames].slice(0, 4),
    title: (og?.[1] || tt?.[1] || '').trim() };
}

// Last resort: open the page in a hidden, locked-down browser window, start the video playing (muted) and
// catch the real video stream the page loads, the way a person watching it would get it. Handles players built
// by scripts that leave no trace in the HTML. The page's cookies are handed to the engine for the download.
// No access to the computer from the page: sandboxed, no Node, private in-memory session, pop-ups, downloads,
// permissions and navigating away all refused.
async function browserCapture(url, cancel = { aborted: false }) {
  const ses = session.fromPartition(`capture-${Date.now()}-${Math.random().toString(36).slice(2)}`); // in memory only
  ses.setUserAgent(BROWSER_UA);
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  ses.on('will-download', (e) => e.preventDefault());
  const found = new Map(); // url -> score
  const SEGMENT = /\.(ts|m4s|aac|vtt|srt|jpg|jpeg|png|gif|webp|svg|css|js|woff2?)(\?|$)/i;
  let lastFound = 0;
  ses.webRequest.onResponseStarted((d) => {
    if (!/^https?:/i.test(d.url) || d.statusCode >= 400) return;
    const h = d.responseHeaders || {};
    const type = String((h['content-type'] || h['Content-Type'] || [''])[0]).toLowerCase();
    const isManifest = /mpegurl|dash\+xml/.test(type) || /\.(m3u8|mpd)(\?|$)/i.test(d.url);
    const isFile = /^(video|audio)\//.test(type) || d.resourceType === 'media' || /\.(mp4|m4v|webm|mov|mkv|mp3|m4a)(\?|$)/i.test(d.url);
    if (!(isManifest || isFile) || (SEGMENT.test(d.url) && !isManifest)) return;
    // Pieces of adaptive players (picture and sound sent separately, e.g. YouTube): useless on their own.
    if (/googlevideo\.com|\/videoplayback\b|[?&](itag|bytestart|range)=/i.test(d.url) && !isManifest) return;
    const len = Number((h['content-length'] || h['Content-Length'] || ['0'])[0]) || 0;
    if (isFile && !isManifest && len && len < 150000 && !/content-range/i.test(Object.keys(h).join(','))) return; // tiny clips: ads/sounds
    const key = d.url.replace(/([?&])(range|bytestart|byteend)=[^&]*/gi, '$1');
    found.set(key, (isManifest ? 3000 : 1000) + Math.min(len / 1e6, 900) - (/\b(ads?|preroll|promo|vast)\b/i.test(d.url) ? 5000 : 0));
    lastFound = Date.now();
  });

  const w = new BrowserWindow({ show: false, width: 1280, height: 720,
    webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true,
      // Notes stream lists the page fetches by script under disguised names (see capture-preload.js).
      preload: path.join(__dirname, 'capture-preload.js'), nodeIntegrationInSubFrames: true,
      backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', javascript: true, webSecurity: true } });
  // Stream lists recognised by their content, in any frame: the best find of all (whole video, any quality).
  const lists = new Set();
  const collectLists = async () => {
    if (w.isDestroyed()) return;
    for (const f of w.webContents.mainFrame.framesInSubtree) {
      let list = null; try { list = await f.executeJavaScript('(window.__sc && window.__sc.manifests) || []', true); } catch {}
      for (const u of list || []) {
        if (lists.has(u)) continue;
        lists.add(u);
        found.set(u, 3500 - (/\b(ads?|preroll|promo|vast)\b/i.test(u) ? 5000 : 0)); lastFound = Date.now();
      }
    }
  };
  w.webContents.setAudioMuted(true);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  let loaded = false;
  w.webContents.on('will-navigate', (e) => { if (loaded) e.preventDefault(); }); // ad clicks can't take the page away
  const kick = () => {
    if (w.isDestroyed()) return;
    w.webContents.executeJavaScript(`(() => { for (const v of document.querySelectorAll('video,audio')) { try { v.muted = true; v.play().catch(() => {}); } catch {} }
      const b = document.querySelector('[class*="play" i],[aria-label*="play" i],[title*="play" i],.vjs-big-play-button,.jw-icon-display,.plyr__control--overlaid');
      if (b) try { b.click(); } catch {} })()`, true).catch(() => {});
    // A real click in the middle starts players inside frames from other sites, which scripts can't reach.
    for (const type of ['mouseDown', 'mouseUp']) w.webContents.sendInputEvent({ type, x: 640, y: 360, button: 'left', clickCount: 1 });
  };
  try {
    const nav = w.loadURL(url, { userAgent: BROWSER_UA }).catch(() => {});
    await Promise.race([nav, new Promise((r) => setTimeout(r, 15000))]);
    loaded = true;
    const start = Date.now();
    let kicks = 0; let playSeen = 0;
    while (Date.now() - start < 20000) {
      if (cancel.aborted) throw new Error('not needed'); // the engine found the video meanwhile
      if (kicks < 4 && Date.now() - start > kicks * 3000) { kick(); kicks++; }
      await new Promise((r) => setTimeout(r, 500));
      await collectLists();
      if (found.size && Date.now() - lastFound > 2500) break; // got it, and nothing new for 2.5 s
      // A video is plainly playing but no file shows up (streamed in pieces): stop waiting, it can be recorded.
      if (!found.size && Date.now() - start > 5000 && !w.isDestroyed()) {
        let v = null; try { v = await w.webContents.executeJavaScript(PROBE_VIDEO_JS, true); } catch {}
        playSeen = v ? playSeen + 1 : 0;
        if (playSeen >= 3) break;
      }
    }
    await collectLists();
    const finalUrl = w.isDestroyed() ? url : (w.webContents.getURL() || url);
    const title = w.isDestroyed() ? '' : w.getTitle();
    // Is a video actually playing somewhere on the page (any frame)? Then it can at least be recorded.
    let playing = null;
    if (!w.isDestroyed()) {
      for (const f of w.webContents.mainFrame.framesInSubtree) {
        try { const v = await f.executeJavaScript(PROBE_VIDEO_JS, true); if (v && (!playing || v.a > playing.a)) playing = v; } catch {}
      }
    }
    // Hand the page's cookies to the engine (Netscape cookie file in the private temp folder).
    let cookieFile = null;
    try {
      const cookies = await ses.cookies.get({});
      if (cookies.length) {
        const dir = path.join(app.getPath('temp'), 'swiftcipher'); fs.mkdirSync(dir, { recursive: true });
        cookieFile = path.join(dir, `cookies-${Date.now()}.txt`);
        fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n' + cookies.map((c) => [
          c.hostOnly ? c.domain.replace(/^\./, '') : (c.domain.startsWith('.') ? c.domain : `.${c.domain}`),
          c.hostOnly ? 'FALSE' : 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE',
          Math.round(c.expirationDate || (Date.now() / 1000 + 86400)), c.name, c.value].join('\t')).join('\n') + '\n');
      }
    } catch {}
    // Cookie header for checking a stream list without the engine (same cookies the page got).
    let cookieHeader = '';
    try { cookieHeader = (await ses.cookies.get({})).map((c) => `${c.name}=${c.value}`).join('; '); } catch {}
    return { media: [...found.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).slice(0, 6), title, finalUrl, cookieFile, playing,
      lists: [...lists].filter((u) => !/\b(ads?|preroll|promo|vast)\b/i.test(u)), cookieHeader };
  } catch {
    return { media: [], title: '', finalUrl: url, cookieFile: null, playing: null, lists: [], cookieHeader: '' };
  } finally {
    if (!w.isDestroyed()) w.destroy();
    ses.clearStorageData().catch(() => {});
  }
}

// ---------- record what plays (the general rule for any video) ----------
// If a video plays on the page, it can be saved: open the page in a hidden window, find the biggest playing
// <video> in any frame (embedded players from other sites included), restart it from the beginning and record
// it straight from the player (picture + sound) while it plays. Nothing is heard: the window's sound is muted at
// the output, which doesn't affect the recording. Runs at normal speed. Copy-protected (DRM) video records black
// and can't be saved this way. The recording is turned into a normal MP4 (or MP3) with ffmpeg.
const PROBE_VIDEO_JS = `(() => { let b = null; for (const v of document.querySelectorAll('video')) {
  const a = (v.videoWidth || 0) * (v.videoHeight || 0);
  if (a > 0 && (!b || a > b.a)) b = { a, w: v.videoWidth, h: v.videoHeight, dur: isFinite(v.duration) ? v.duration : 0, poster: v.poster || '' }; }
  return b; })()`;
// The hidden copy plays RATE times faster while it is recorded; the finished file is slowed back to
// normal speed, so saving takes about 1/RATE of the video's length. Recording pauses while the video
// buffers, so a slow connection doesn't leave frozen moments in the file.
const RECORD_SPEED = 4; // browsers keep the sound only up to 4x
const startRecordJs = (RATE) => `(async () => {
  const RATE = ${Number(RATE) || 1};
  const v = [...document.querySelectorAll('video')].filter((x) => x.videoWidth > 0)
    .sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)[0];
  if (!v) return { error: 'no video' };
  try { v.pause(); v.currentTime = 0; } catch {}
  v.muted = false; v.volume = 1; v.loop = false;
  try { v.preservesPitch = false; } catch {}
  const keepRate = () => { if (v.playbackRate !== RATE) try { v.playbackRate = RATE; v.defaultPlaybackRate = RATE; } catch {} };
  keepRate(); v.addEventListener('ratechange', keepRate);
  let stream; try { stream = v.captureStream(); } catch (e) { return { error: String(e) }; }
  const mt = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const rec = new MediaRecorder(stream, { mimeType: mt, audioBitsPerSecond: 192000,
    videoBitsPerSecond: Math.min(40e6, Math.max(3e6, v.videoWidth * v.videoHeight * 5) * RATE) });
  const chunks = []; let done = false; let err = '';
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onerror = (e) => { err = String((e && e.error) || e); };
  rec.onstop = () => { done = true; };
  v.addEventListener('ended', () => { try { rec.stop(); } catch {} }, { once: true });
  v.addEventListener('waiting', () => { try { if (rec.state === 'recording') rec.pause(); } catch {} });
  v.addEventListener('playing', () => { try { if (rec.state === 'paused') rec.resume(); } catch {} });
  window.__scTake = async () => {
    keepRate();
    if (v.paused && !v.ended && rec.state !== 'inactive') v.play().catch(() => {});
    const parts = chunks.splice(0); let b64 = '';
    if (parts.length) { const u = new Uint8Array(await new Blob(parts).arrayBuffer()); let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); b64 = btoa(s); }
    return { b64, t: v.currentTime, dur: isFinite(v.duration) ? v.duration : 0, done, err };
  };
  window.__scStop = () => { try { if (rec.state !== 'inactive') rec.stop(); } catch {} };
  rec.start(1000);
  await v.play().catch((e) => { err = String(e); });
  keepRate();
  return { ok: true, w: v.videoWidth, h: v.videoHeight, rate: v.playbackRate };
})()`;

// ---- Pull the video out of the page (fast, original quality) ----
// capture-preload.js notes the data the page gives its player. PUMP_JS reports it and keeps the player
// loading ahead (it jumps to the end of what is already loaded, so the next pieces are fetched at once:
// the speed is the internet's, not the video's length).
// Finds the main (biggest) video and the data that feeds it: a whole file (Blob) or its streamed tracks.
const SC_MAIN_JS = `const S = window.__sc;
  const v = [...document.querySelectorAll('video')].sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
  const src = v && (v.currentSrc || v.src); const o = src ? S.urls.get(src) : null;
  const tracks = S.tracks.filter((x) => x.size > 0 && (!o || x.ms === o));
  const blob = (o instanceof Blob) ? o : (o ? null : S.blobs.reduce((m, b) => (b.size > (m ? m.size : 0) ? b : m), null));
  const bytes = tracks.reduce((n, x) => n + x.size, 0);`;
const PUMP_JS = `(() => { if (!window.__sc) return null; ${SC_MAIN_JS}
  let t = 0, end = 0, dur = 0, ended = false;
  if (v) {
    t = v.currentTime; dur = isFinite(v.duration) ? v.duration : 0; ended = v.ended;
    try { v.muted = true; if (v.paused && !v.ended) v.play().catch(() => {}); } catch {}
    const b = v.buffered; for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 1) end = Math.max(end, b.end(i));
    if (tracks.length && end - t > 1.5 && !ended) { try { v.currentTime = end - 0.5; } catch {} }
  }
  return { t, end, dur, ended, eos: !!S.eos, bytes, tracks: tracks.length, blob: blob ? blob.size : 0, drm: S.drm }; })()`;
const PREP_JS = `(() => { ${SC_MAIN_JS}
  if (blob && blob.size > 0 && blob.size >= bytes) S.ready = [blob];
  else {
    // One track per kind (picture, sound): the biggest, in case a player switched tracks.
    const pick = new Map();
    for (const x of tracks) { const k = /^audio/i.test(x.mime) ? 'a' : 'v'; if (!pick.has(k) || pick.get(k).size < x.size) pick.set(k, x); }
    S.ready = [...pick.values()].map((x) => new Blob(x.parts, { type: x.mime }));
  }
  return S.ready.map((b) => ({ mime: b.type, size: b.size })); })()`;
const sliceJs = (i, off, len) => `(async () => { const b = window.__sc.ready[${i}].slice(${off}, ${off + len});
  const u = new Uint8Array(await b.arrayBuffer()); let s = '';
  for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode.apply(null, u.subarray(k, k + 0x8000));
  return btoa(s); })()`;

// Returns the saved file(s) (video and sound may be separate), or null if this page can't be pulled.
async function pullFromPage(frame, tmp, isStopped, progress) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now(); let lastGrow = Date.now(); let lastEnd = -1; let lastBytes = -1;
  for (;;) {
    if (isStopped()) throw new Error('cancelled');
    const s = await frame.executeJavaScript(PUMP_JS, true).catch(() => null);
    if (!s || s.drm) return null; // couldn't watch this frame, or the video is DRM-protected
    if (s.blob > 0 && s.blob >= s.bytes) break; // the whole file is already in the page
    if (!s.tracks) { if (Date.now() - t0 > 6000) return null; await sleep(500); continue; }
    const grew = s.end > lastEnd + 0.01 || s.bytes > lastBytes;
    if (grew) { lastGrow = Date.now(); lastEnd = s.end; lastBytes = s.bytes; }
    if (s.eos) break; // the player says the whole video has been given to it
    // At the end without that signal: wait until the last pieces have stopped arriving.
    if ((s.ended || (s.dur > 0 && s.end >= s.dur - 0.6)) && Date.now() - lastGrow > 2500) break;
    if (Date.now() - lastGrow > 25000) { if (s.dur > 0 && s.end >= s.dur * 0.97) break; return null; }
    progress(s.dur > 0 ? Math.min(99, (s.end / s.dur) * 100) : null);
    await sleep(400);
  }
  const items = await frame.executeJavaScript(PREP_JS, true).catch(() => null);
  if (!items?.length) return null;
  const files = [];
  const STEP = 8 * 1024 * 1024;
  for (let i = 0; i < items.length; i++) {
    const file = path.join(tmp, `pulled-${i}.part`);
    const fd = fs.openSync(file, 'w');
    try {
      for (let off = 0; off < items[i].size; off += STEP) {
        if (isStopped()) throw new Error('cancelled');
        const b64 = await frame.executeJavaScript(sliceJs(i, off, STEP), true);
        fs.writeSync(fd, Buffer.from(b64, 'base64'));
      }
    } finally { fs.closeSync(fd); }
    files.push(file);
  }
  return files;
}

function safeName(s) {
  return String(s || 'Video').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'Video';
}

// Looks like the yt-dlp process to startDownload: prints the same progress lines ([SC]…, [CFDONE]…), emits
// 'close', and stop() ends it. So cancelling, refunds, history and "Premium ended" all work unchanged.
function recordProc({ pageUrl, title, kind, outDir, tmp }) {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const p = new EventEmitter();
  p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.pid = 0;
  let stopped = false;
  p.stop = () => { stopped = true; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg) => { throw Object.assign(new Error(msg), { friendly: true }); };
  (async () => {
    let code = 1; let w = null; let ses = null; let fd = null;
    try {
      ses = session.fromPartition(`rec-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      ses.setUserAgent(BROWSER_UA);
      ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
      ses.on('will-download', (e) => e.preventDefault());
      // Full-HD sized, so players pick their HD picture.
      w = new BrowserWindow({ show: false, width: 1920, height: 1080, useContentSize: true,
        webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true,
          // Notes the video data the page gives its player (every frame), so it can be saved directly.
          preload: path.join(__dirname, 'capture-preload.js'), nodeIntegrationInSubFrames: true,
          backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', webSecurity: false } });
      w.webContents.setAudioMuted(true);
      w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      let loaded = false;
      w.webContents.on('will-navigate', (e) => { if (loaded) e.preventDefault(); });
      await Promise.race([w.loadURL(pageUrl, { userAgent: BROWSER_UA }).catch(() => {}), sleep(20000)]);
      loaded = true;
      p.stdout.write('[SC]0%|starting the video|NA|NA|NA\n');

      // Find the frame with the biggest playing video (start players the same way a viewer would).
      let frame = null; let best = null;
      for (let i = 0; i < 30 && !frame && !stopped; i++) {
        if (i % 3 === 0) {
          for (const f of w.webContents.mainFrame.framesInSubtree) {
            f.executeJavaScript(`(() => { for (const v of document.querySelectorAll('video')) { try { v.muted = true; v.play().catch(() => {}); } catch {} }
              const b = document.querySelector('[class*="play" i],[aria-label*="play" i],.vjs-big-play-button,.jw-icon-display,.plyr__control--overlaid');
              if (b) try { b.click(); } catch {} })()`, true).catch(() => {});
          }
          for (const type of ['mouseDown', 'mouseUp']) w.webContents.sendInputEvent({ type, x: 640, y: 360, button: 'left', clickCount: 1 });
        }
        await sleep(1000);
        for (const f of w.webContents.mainFrame.framesInSubtree) {
          try { const v = await f.executeJavaScript(PROBE_VIDEO_JS, true); if (v && (!best || v.a > best.a)) { best = v; frame = f; } } catch {}
        }
      }
      if (stopped) fail('cancelled');
      if (!frame) fail("The video on this page didn't start, so it couldn't be saved.");

      // FAST WAY: take the video data the page itself handed to its player (original quality, as fast as
      // the internet allows). Only if that isn't possible is the video recorded while it plays.
      let inputs = null; let rate = 1; let pulled = false;
      const got = await pullFromPage(frame, tmp, () => stopped, (pct) =>
        p.stdout.write(`[SC]${pct == null ? 'NA' : pct.toFixed(1) + '%'}|pulling the video from the page|NA|NA|NA\n`)).catch((e) => {
        if (e.message === 'cancelled') throw e;
        return null;
      });
      if (got?.length) { inputs = got; pulled = true; }

      if (!inputs) {
        // Last resort: record it as it plays, at 2x (higher speeds make hidden players freeze or drop frames).
        const want = Math.min(RECORD_SPEED, 2);
        const st0 = await frame.executeJavaScript(startRecordJs(want), true).catch((e) => ({ error: String(e) }));
        if (!st0 || st0.error) fail("This video is protected and can't be saved.");
        rate = st0.rate > 0 && Math.abs(st0.rate - want) < 0.01 ? want : 1; // a player that refuses: normal speed

        const part = path.join(tmp, 'recording.part');
        fd = fs.openSync(part, 'w');
        let lastT = -1; let stuck = 0; let done = false;
        const started = Date.now();
        while (!stopped && !done) {
          await sleep(1000);
          const st = await frame.executeJavaScript('window.__scTake ? window.__scTake() : null', true).catch(() => null);
          if (!st) fail('The page stopped playing the video.');
          if (st.b64) fs.writeSync(fd, Buffer.from(st.b64, 'base64'));
          if (st.err && !st.b64 && lastT < 0) fail("This video is protected and can't be saved.");
          done = st.done;
          stuck = st.t > lastT + 0.05 ? 0 : stuck + 1;
          lastT = Math.max(lastT, st.t);
          if (stuck > 90) fail('The video stopped playing (the connection may be too slow). Please try again.');
          if (Date.now() - started > 4 * 3600 * 1000) break; // 4-hour safety limit
          const pct = st.dur > 0 ? Math.min(99.5, (st.t / st.dur) * 100) : null;
          const left = st.dur > 0 ? Math.max(0, Math.round((st.dur - st.t) / rate)) : null;
          const eta = left == null ? 'NA' : `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
          p.stdout.write(`[SC]${pct == null ? 'NA' : pct.toFixed(1) + '%'}|${rate > 1 ? `saving at ${rate}x speed` : 'recording as it plays'}|${eta}|NA|NA\n`);
        }
        if (stopped && !done) {
          // Cancelled (or Premium ended): nothing is kept.
          fail('cancelled');
        }
        // Stopped by the 4-hour limit: keep what was recorded.
        await frame.executeJavaScript('window.__scStop && window.__scStop()', true).catch(() => {});
        for (let i = 0; i < 5; i++) {
          await sleep(400);
          const st = await frame.executeJavaScript('window.__scTake ? window.__scTake() : null', true).catch(() => null);
          if (st?.b64) fs.writeSync(fd, Buffer.from(st.b64, 'base64'));
          if (st?.done) break;
        }
        fs.closeSync(fd); fd = null;
        if (!fs.statSync(part).size) fail("This video is protected and can't be saved.");
        inputs = [part];
      }
      if (!w.isDestroyed()) w.destroy();

      // Turn it into a normal file in the download folder.
      p.stdout.write('[SC]100%|finishing|NA|NA|NA\n');
      const ext = kind === 'audio' ? '.mp3' : '.mp4';
      let out = path.join(outDir, safeName(title) + ext);
      for (let n = 2; fs.existsSync(out); n++) out = path.join(outDir, `${safeName(title)} (${n})${ext}`);
      const ffArgs = (copy) => {
        const args = ['-hide_banner', '-loglevel', 'error', '-y'];
        for (const f of inputs) args.push(...(pulled ? [] : ['-f', 'webm']), '-i', f);
        for (let i = 0; i < inputs.length; i++) args.push('-map', `${i}`);
        // Slow a sped-up recording back to normal: picture timing x rate, sound back to its true pitch and speed.
        const af = rate > 1 ? ['-af', `asetrate=${Math.round(48000 / rate)},aresample=48000`] : [];
        const vf = rate > 1 ? ['-vf', `setpts=PTS*${rate}`, '-fps_mode', 'vfr'] : [];
        if (kind === 'audio') args.push('-vn', ...af, '-c:a', 'libmp3lame', '-q:a', '0', out);
        else if (copy) args.push('-c', 'copy', '-movflags', '+faststart', out); // pulled data: kept exactly as sent (HD stays HD)
        else args.push(...vf, ...af, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', out);
        return args;
      };
      const runFf = (args) => new Promise((resolve) => {
        const ff = spawn(path.join(BUNDLED_BIN, 'ffmpeg.exe'), args, { windowsHide: true });
        p.stop = () => { stopped = true; try { ff.kill(); } catch {} };
        ff.on('close', (c) => resolve(c === 0)); ff.on('error', () => resolve(false));
      });
      let ok = await runFf(ffArgs(pulled && kind !== 'audio'));
      if (!ok && pulled && kind !== 'audio' && !stopped) ok = await runFf(ffArgs(false)); // codec MP4 can't hold: convert
      if (stopped) { try { fs.rmSync(out, { force: true }); } catch {} fail('cancelled'); }
      if (!ok) { try { fs.rmSync(out, { force: true }); } catch {} fail("The recording couldn't be saved. Please try again."); }
      p.stdout.write(`[CFDONE]${out}\n`);
      code = 0;
    } catch (e) {
      if (e.message !== 'cancelled') p.stderr.write(`ERROR: ${e.friendly ? e.message : "The video couldn't be saved. Please try again."}\n`);
    } finally {
      if (fd != null) try { fs.closeSync(fd); } catch {}
      if (w && !w.isDestroyed()) w.destroy();
      if (ses) ses.clearStorageData().catch(() => {});
      p.stdout.end();
      setTimeout(() => p.emit('close', code), 100); // after the last lines have been read
    }
  })();
  return p;
}

// ---------- Swift Cipher's own fast HLS downloader (stream lists found inside pages) ----------
// Starts at once (no engine start-up), fetches 12 pieces at the same time, decrypts AES-128 pieces (ordinary
// stream encryption, not copy protection), joins them in order and turns them into a normal MP4 with ffmpeg
// without re-encoding (original quality). Streams it doesn't handle go to the engine instead.
function hlsAttrs(s) {
  const o = {};
  for (const m of s.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) o[m[1]] = m[2].replace(/^"|"$/g, '');
  return o;
}

async function hlsFetch(u, headers, as = 'text', tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    try {
      const res = await fetch(u, { headers, redirect: 'follow', signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return as === 'text' ? await res.text() : Buffer.from(await res.arrayBuffer());
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    } finally { clearTimeout(timer); }
  }
  throw last;
}

// A media list -> { init, segs: [{ url, key, n }] }, or null if it isn't handled here.
function hlsMedia(text, base) {
  if (/#EXT-X-BYTERANGE|#EXT-X-MAP:[^\n]*BYTERANGE/i.test(text)) return null;
  let seq = 0; let key = null; let init = null; let pending = false; let keyed = false;
  const segs = [];
  for (const l of text.split(/\r?\n/).map((x) => x.trim())) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.slice(22), 10) || 0;
    else if (l.startsWith('#EXT-X-KEY:')) {
      const a = hlsAttrs(l.slice(11));
      if (!a.METHOD || a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128' && a.URI && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) { key = { uri: new URL(a.URI, base).href, iv: a.IV || null }; keyed = true; }
      else return null; // SAMPLE-AES / copy protection: not for us (nor anyone)
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = hlsAttrs(l.slice(11));
      if (!a.URI) return null;
      init = new URL(a.URI, base).href;
    } else if (l.startsWith('#EXTINF')) pending = true;
    else if (l && !l.startsWith('#') && pending) { segs.push({ url: new URL(l, base).href, key, n: seq + segs.length }); pending = false; }
  }
  if (init && keyed) return null; // encrypted start piece: let the engine do it
  return segs.length ? { init, segs } : null;
}

// A master list -> its qualities and separate sound tracks.
function hlsMaster(text, base) {
  const lines = text.split(/\r?\n/).map((x) => x.trim());
  const variants = []; const audio = {};
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = hlsAttrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) (audio[a['GROUP-ID']] ||= []).push({ url: new URL(a.URI, base).href, def: a.DEFAULT === 'YES' });
    } else if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = hlsAttrs(l.slice(18));
      let j = i + 1; while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
      if (j >= lines.length) continue;
      const h = Number((/x(\d+)/.exec(a.RESOLUTION || '') || [])[1] || 0);
      variants.push({ url: new URL(lines[j], base).href, bw: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0), h, audio: a.AUDIO || null });
    }
  }
  return { variants, audio };
}

// Downloads one media list into one file, many pieces at once, written in order.
async function hlsGet(media, headers, file, isStopped, onPiece) {
  const fd = fs.openSync(file, 'w');
  const keys = new Map();
  let failed = null;
  try {
    if (media.init) fs.writeSync(fd, await hlsFetch(media.init, headers, 'buf'));
    const N = media.segs.length; const done = new Array(N); let next = 0; let written = 0;
    const CONC = 12; const AHEAD = 36; // at most 36 pieces held in memory ahead of the writer
    const worker = async () => {
      for (;;) {
        if (failed) return;
        if (isStopped()) { failed = new Error('cancelled'); return; }
        if (next - written >= AHEAD) { await new Promise((r) => setTimeout(r, 40)); continue; }
        const i = next++;
        if (i >= N) return;
        const s = media.segs[i];
        try {
          let b = await hlsFetch(s.url, headers, 'buf');
          if (s.key) {
            if (!keys.has(s.key.uri)) keys.set(s.key.uri, hlsFetch(s.key.uri, headers, 'buf'));
            const k = await keys.get(s.key.uri);
            let iv;
            if (s.key.iv) iv = Buffer.from(s.key.iv.replace(/^0x/i, '').padStart(32, '0').slice(-32), 'hex');
            else { iv = Buffer.alloc(16); iv.writeUInt32BE(s.n >>> 0, 12); }
            const d = crypto.createDecipheriv('aes-128-cbc', k.subarray(0, 16), iv);
            b = Buffer.concat([d.update(b), d.final()]);
          }
          done[i] = b;
          onPiece(b.length);
          while (written < N && done[written]) { fs.writeSync(fd, done[written]); done[written] = null; written++; }
        } catch (e) { failed = failed || e; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, N) }, worker));
    if (failed) throw failed;
  } finally { fs.closeSync(fd); }
}

const fmtSpeed = (bps) => (bps >= 1048576 ? `${(bps / 1048576).toFixed(1)}MiB/s` : `${Math.round(bps / 1024)}KiB/s`);
const fmtEta = (s) => (s == null || !isFinite(s) ? 'NA' : `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.round(s % 60)).padStart(2, '0')}`);

// Looks like the engine process to startDownload (same progress lines, 'close', stop()), like recordProc.
// fallbackArgs: the engine's own arguments, used if this stream is one it doesn't handle.
function hlsProc({ hls, quality, kind, title, outDir, tmp, fallbackArgs }) {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const p = new EventEmitter();
  p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.pid = 0;
  let stopped = false; let handedOver = false;
  p.stop = () => { stopped = true; };
  const giveToEngine = () => {
    handedOver = true;
    const child = spawn(ytdlpPath(), fallbackArgs, { env: engineEnv(), windowsHide: true });
    p.pid = child.pid;
    p.stop = () => { stopped = true; execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}); };
    child.stdout.pipe(p.stdout); child.stderr.pipe(p.stderr);
    child.on('error', () => { p.stdout.end(); setTimeout(() => p.emit('close', 1), 100); });
    child.on('close', (c) => setTimeout(() => p.emit('close', c), 100));
  };
  (async () => {
    let code = 1;
    try {
      p.stdout.write('[SC]0%|starting|NA|NA|NA\n');
      const headers = hls.headers || {};
      const text = await hlsFetch(hls.url, headers);
      let video = null; let audio = null;
      if (/#EXT-X-STREAM-INF/.test(text)) {
        const m = hlsMaster(text, hls.url);
        const vs = m.variants.sort((a, b) => (a.h - b.h) || (a.bw - b.bw));
        if (vs.length) {
          const q = Number(quality) || 0;
          let v = vs[vs.length - 1];
          if (kind === 'audio') v = vs[0];
          else if (q > 0) v = [...vs].reverse().find((x) => x.h && x.h <= q) || vs[0];
          video = hlsMedia(await hlsFetch(v.url, headers), v.url);
          const group = v.audio && m.audio[v.audio];
          if (video && group?.length) {
            const a = group.find((x) => x.def) || group[0];
            audio = hlsMedia(await hlsFetch(a.url, headers), a.url);
            if (!audio) video = null;
          }
        }
      } else video = hlsMedia(text, hls.url);
      if (stopped) throw new Error('cancelled');
      if (!video) { giveToEngine(); return; }

      const total = video.segs.length + (audio ? audio.segs.length : 0);
      let pieces = 0; let bytes = 0; let lastLine = 0;
      const t0 = Date.now();
      const onPiece = (n) => {
        pieces++; bytes += n;
        if (Date.now() - lastLine < 250 && pieces < total) return;
        lastLine = Date.now();
        const el = Math.max((Date.now() - t0) / 1000, 0.5);
        p.stdout.write(`[SC]${Math.min(99.9, (pieces / total) * 100).toFixed(1)}%|${fmtSpeed(bytes / el)}|${fmtEta((total - pieces) * (el / pieces))}|NA|NA\n`);
      };
      const vFile = path.join(tmp, `stream-v${video.init ? '.mp4' : '.ts'}`);
      const aFile = audio ? path.join(tmp, `stream-a${audio.init ? '.mp4' : '.ts'}`) : null;
      await Promise.all([hlsGet(video, headers, vFile, () => stopped, onPiece),
        audio ? hlsGet(audio, headers, aFile, () => stopped, onPiece) : null]);
      if (stopped) throw new Error('cancelled');

      p.stdout.write('[SC]100%|finishing|NA|NA|NA\n');
      const ext = kind === 'audio' ? '.mp3' : '.mp4';
      let out = path.join(outDir, safeName(title) + ext);
      for (let n = 2; fs.existsSync(out); n++) out = path.join(outDir, `${safeName(title)} (${n})${ext}`);
      const inputs = aFile ? [vFile, aFile] : [vFile];
      const ffArgs = (mode) => {
        const a = ['-hide_banner', '-loglevel', 'error', '-y'];
        for (const f of inputs) a.push('-i', f);
        if (aFile) a.push('-map', '0:v:0?', '-map', '1:a:0?'); else a.push('-map', '0:v?', '-map', '0:a?');
        if (kind === 'audio') a.push('-vn', '-c:a', 'libmp3lame', '-q:a', '0', out);
        else if (mode === 'copy') a.push('-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', out);
        else if (mode === 'audio') a.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out);
        else a.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out);
        return a;
      };
      const runFf = (a) => new Promise((resolve) => {
        const ff = spawn(path.join(BUNDLED_BIN, 'ffmpeg.exe'), a, { windowsHide: true });
        p.stop = () => { stopped = true; try { ff.kill(); } catch {} };
        ff.on('close', (c) => resolve(c === 0)); ff.on('error', () => resolve(false));
      });
      let ok = false;
      for (const mode of kind === 'audio' ? ['audio-only'] : ['copy', 'audio', 'encode']) {
        if (stopped) break;
        ok = await runFf(ffArgs(mode));
        if (ok) break;
      }
      if (stopped) { try { fs.rmSync(out, { force: true }); } catch {} throw new Error('cancelled'); }
      if (!ok) { try { fs.rmSync(out, { force: true }); } catch {} throw Object.assign(new Error("The video couldn't be saved. Please try again."), { friendly: true }); }
      p.stdout.write(`[CFDONE]${out}\n`);
      code = 0;
    } catch (e) {
      if (e.message !== 'cancelled') p.stderr.write(`ERROR: ${e.friendly ? e.message : "The download was interrupted (the connection may have dropped). Please try again."}\n`);
    } finally {
      if (!handedOver) { p.stdout.end(); setTimeout(() => p.emit('close', code), 100); }
    }
  })();
  return p;
}

// Checks a stream list found in a page in well under a second, without starting the engine (which takes
// 5-12 s on some computers): it must really be a list of video pieces, and not copy-protected (DRM can't
// be saved by anyone). Returns 'hls', 'dash', 'drm' or null (couldn't tell: let the engine look at it).
async function checkList(u, referer, cookieHeader) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(u, { signal: ctl.signal, redirect: 'follow',
      headers: { 'User-Agent': BROWSER_UA, Referer: referer, ...(cookieHeader ? { Cookie: cookieHeader } : {}) } });
    if (!res.ok) return null;
    const t = (await res.text()).slice(0, 200000);
    if (/^\s*#EXTM3U/.test(t)) {
      if (/#EXT-X-(SESSION-)?KEY:[^\n]*(SAMPLE-AES|KEYFORMAT="(?!identity")|widevine|playready|streamingkeydelivery|skd:)/i.test(t)) return 'drm';
      return /#EXTINF|#EXT-X-STREAM-INF/.test(t) ? 'hls' : null;
    }
    if (/<MPD[\s>]/i.test(t)) return /<ContentProtection/i.test(t) ? 'drm' : 'dash';
    return null;
  } catch { return null; } finally { clearTimeout(timer); }
}

// Works out how to download a link and what it contains. Never throws.
async function resolveInfo(url) {
  if (!/^https?:\/\//i.test(url)) return { error: "That doesn't look like a valid link. It should start with http:// or https://" };
  // On a site the engine may not know, open the page in the hidden browser AT THE SAME TIME as asking the
  // engine (each engine start costs 5-12 s on some computers). If the engine finds the video, the hidden
  // page is closed at once. The big sites the engine always handles, and direct file links, skip this.
  const host = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
  const big = /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|vimeo\.com|dailymotion\.com|dai\.ly|soundcloud\.com|reddit\.com|redd\.it|twitch\.tv|bilibili\.com|pinterest\.[a-z.]+|pin\.it|linkedin\.com|snapchat\.com|threads\.net|tumblr\.com|vk\.com|ok\.ru|rumble\.com|bitchute\.com|odysee\.com|streamable\.com|imgur\.com|bandcamp\.com|mixcloud\.com|ted\.com|archive\.org)$/i.test(host);
  const direct = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|m3u8|mpd)(\?|$)/i.test(url);
  const spec = { aborted: false };
  const capSpec = big || direct ? null : browserCapture(url, spec);
  let r = await probe(url);
  if (r.code === 0 || HOPELESS.test(r.stderr)) spec.aborted = true;
  let route = null; let pageTitle = '';
  if (r.code !== 0 && !HOPELESS.test(r.stderr)) {
    const first = r;
    const imp = ['--impersonate', 'chrome'];
    // A known site said "sign in / not a bot / private": retrying the same way won't help,
    // so skip straight to opening the page in the hidden browser.
    const known = /^ERROR: \[(?!generic\])[^\]]+\]/im.test(first.stderr) && /sign in|not a bot|login|log in|cookies/i.test(first.stderr);
    // The page loaded fine but has no video the engine understands (a site that hides its player): asking
    // again "as a browser" gives the same answer, so skip that and open the page in the hidden browser at
    // once, while the page is read (each engine start costs 5-12 s on some computers).
    const unsupported = !known && /Unsupported URL/i.test(first.stderr);
    // Was the page itself refused (bot check, sign-in, 401/403)? Only then can the page's cookies help.
    const gated = known || /not a bot|sign in|log ?in|cookies|captcha|cloudflare|HTTP Error 40[13]/i.test(first.stderr);
    const capEarly = capSpec || (unsupported ? browserCapture(url) : null);
    // Ask again as a browser and read the page itself at the same time (saves waiting for one, then the other).
    const [ri, page] = known ? [first, { title: '', finalUrl: url, media: [], frames: [] }]
      : await Promise.all([unsupported ? Promise.resolve(first) : probe(url, imp),
        sniffPage(url).catch(() => ({ title: '', finalUrl: url, media: [], frames: [] }))]);
    r = ri;
    if (r.code === 0) { route = { target: url, extra: imp }; spec.aborted = true; }
    else {
      pageTitle = page.title;
      const hdr = ['--referer', page.finalUrl, '--add-headers', `User-Agent:${BROWSER_UA}`];
      for (const c of [...page.media, ...page.frames].slice(0, 4)) {
        for (const extra of [hdr, [...hdr, ...imp]]) {
          const t = await probe(c, extra);
          if (t.code === 0) { r = t; route = { target: c, extra }; break; }
        }
        if (route) break;
      }
      if (route) spec.aborted = true;
      let cap = null;
      if (!route) {
        cap = await (capEarly || browserCapture(url));
        if (cap.title) pageTitle = pageTitle || cap.title;
        // A stream list the page loaded by script (found by its content): checked here without the engine,
        // then downloaded directly, many pieces at once, at full quality. Much faster than recording.
        for (const u of cap.lists || []) {
          const ok = await checkList(u, cap.finalUrl, cap.cookieHeader);
          if (ok !== 'hls' && ok !== 'dash') continue;
          const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
          const title = pageTitle || cap.title || host || 'Video';
          routes.set(url, { target: u, title,
            extra: ['--referer', cap.finalUrl, '--add-headers', `User-Agent:${BROWSER_UA}`, ...(cap.cookieFile ? ['--cookies', cap.cookieFile] : [])],
            // HLS: saved by Swift Cipher's own fast downloader (falls back to the engine for unusual streams).
            hls: ok === 'hls' ? { url: u, headers: { 'User-Agent': BROWSER_UA, Referer: cap.finalUrl, ...(cap.cookieHeader ? { Cookie: cap.cookieHeader } : {}) } } : null });
          infoCache.set(url, { type: 'video' });
          return {
            type: 'video', sizes: {}, title, uploader: '',
            duration: Math.round(cap.playing?.dur || 0),
            thumbnail: /^https?:/i.test(cap.playing?.poster || '') ? cap.playing.poster : '',
            site: host, url,
            heights: cap.playing?.h ? [cap.playing.h] : [],
            hasVideo: true,
          };
        }
        // First choice: download the link directly (full quality, fast), now with the cookies the page
        // gave a normal visitor. This often clears "confirm you're not a bot" checks.
        if (cap.cookieFile && gated) {
          for (const extra of [['--cookies', cap.cookieFile], ['--cookies', cap.cookieFile, ...imp]]) {
            const t = await probe(url, extra);
            if (t.code === 0) { r = t; route = { target: url, extra }; break; }
          }
        }
        const base = ['--referer', cap.finalUrl, '--add-headers', `User-Agent:${BROWSER_UA}`, ...(cap.cookieFile ? ['--cookies', cap.cookieFile] : [])];
        for (const c of route ? [] : cap.media) {
          for (const extra of [base, [...base, ...imp]]) {
            const t = await probe(c, extra);
            if (t.code !== 0) continue;
            // A picture-only stream (no sound) isn't the video the person sees: record it instead.
            let d0 = null; try { d0 = JSON.parse(t.stdout); } catch {}
            const fm = (d0?.formats?.length ? d0.formats : [d0 || {}]);
            if (cap.playing && fm.every((f) => f.acodec === 'none' && f.vcodec && f.vcodec !== 'none')) break;
            r = t; route = { target: c, extra }; break;
          }
          if (route) break;
        }
      }
      // The general rule: a video plays on this page, so save it by recording it as it plays.
      if (!route && cap?.playing) {
        const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
        routes.set(url, { record: true, pageUrl: url });
        infoCache.set(url, { type: 'video' });
        return {
          type: 'video',
          title: pageTitle || cap.title || host || 'Video',
          uploader: '',
          duration: Math.round(cap.playing.dur || 0),
          thumbnail: /^https?:/i.test(cap.playing.poster || '') ? cap.playing.poster : '',
          site: host,
          url,
          heights: cap.playing.h ? [cap.playing.h] : [],
          hasVideo: true,
          recorded: true, // saved by recording while it plays (takes as long as the video)
        };
      }
      if (!route) {
        r = first;
        if (/HTTP Error 40[4]|HTTP Error 410/i.test(first.stderr)) return { error: friendlyError(first.stderr) };
        // Nothing playable on the page at all: say so plainly instead of "unsupported".
        if (/Unsupported URL|No video formats|Unable to extract|HTTP Error 40[34]/i.test(first.stderr)) {
          return { error: "We couldn't find a video on this page. Open the page, start the video playing, then copy the link from the address bar, or use the site's Share → Copy link button." };
        }
      }
    }
  }
  if (r.code !== 0) return { error: friendlyError(r.stderr) };
  let d;
  try { d = JSON.parse(r.stdout); } catch { return { error: 'Could not read video details. Please try again.' }; }
  if (route) routes.set(url, route); else routes.delete(url);
  // Media found inside a page: show the page's own title, not a file name.
  if (route && route.target !== url && pageTitle && /^generic$/i.test(d.extractor_key || d.extractor || '')) d.title = pageTitle;
  const site = route && route.target !== url ? (new URL(url).hostname.replace(/^www\./, '')) : (d.extractor_key || d.extractor || '');

  if (d._type === 'playlist') {
    const entries = d.entries || [];
    // Remember how many videos it has; the download charges one per video (decided here, never by the window).
    infoCache.set(url, { type: 'playlist', count: d.playlist_count || entries.length || 0 });
    const first = entries.find((e) => e && (e.thumbnail || (e.thumbnails && e.thumbnails.length)));
    return {
      type: 'playlist',
      title: d.title || pageTitle || 'Playlist',
      uploader: d.uploader || d.channel || '',
      count: d.playlist_count || entries.length,
      thumbnail: bestThumb(d) || (first && bestThumb(first)) || '',
      site,
      url, // always the link the user pasted; the route above says how to fetch it
    };
  }

  // Keep what was found, so pressing Download starts at once instead of looking the video up again.
  let infoFile = null;
  if (d.formats?.length) {
    try {
      const dir = path.join(app.getPath('temp'), 'swiftcipher'); fs.mkdirSync(dir, { recursive: true });
      infoFile = path.join(dir, `info-${crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)}.json`);
      fs.writeFileSync(infoFile, r.stdout);
    } catch { infoFile = null; }
  }
  infoCache.set(url, { type: 'video', infoFile, at: Date.now() });
  const formats = d.formats || [];
  const heights = [...new Set(formats
    .filter((f) => f.height && f.vcodec !== 'none')
    .map((f) => f.height))].sort((a, b) => b - a);
  const hasVideo = heights.length > 0 || (d.vcodec !== 'none' && formats.some((f) => f.vcodec !== 'none'));
  // Rough file size for each quality (shown in the menu, so people on slow internet can pick a smaller HD).
  const fsize = (f) => f.filesize || f.filesize_approx || (f.tbr && d.duration ? f.tbr * d.duration * 125 : 0);
  // The engine lists formats worst -> best; among equals the download prefers MP4/M4A, so take the last of those.
  const pickBest = (list) => (list.length ? list[list.length - 1] : null);
  const audios = formats.filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  const bestAudio = pickBest(audios.filter((f) => f.ext === 'm4a')) || pickBest(audios);
  const sizes = {};
  for (const h of heights) {
    const at = formats.filter((f) => f.height === h && f.vcodec !== 'none');
    const v = pickBest(at.filter((f) => f.ext === 'mp4')) || pickBest(at);
    const total = v ? fsize(v) + (v.acodec && v.acodec !== 'none' ? 0 : (bestAudio ? fsize(bestAudio) : 0)) : 0;
    if (total > 0) sizes[h] = Math.round(total);
  }
  return {
    type: 'video',
    sizes,
    title: d.title || d.id || pageTitle || 'Video',
    uploader: d.uploader || d.channel || d.uploader_id || '',
    duration: d.duration || 0,
    thumbnail: bestThumb(d),
    site,
    url,
    heights,
    hasVideo,
  };
}

function bestThumb(d) {
  if (d.thumbnail) return d.thumbnail;
  const t = (d.thumbnails || []).filter((x) => x.url && /^https?:/.test(x.url));
  return t.length ? t[t.length - 1].url : '';
}

// ---------- downloads ----------

// True if a finished video/audio stream is sitting in a download's temp folder (ignores unfinished
// .part pieces and cover images).
function hadCompletePart(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true }).some((f) => {
      const name = String(f).toLowerCase();
      if (/\.part|\.ytdl$|\.(jpe?g|png|webp)$/.test(name)) return false;
      try { const st = fs.statSync(path.join(dir, String(f))); return st.isFile() && st.size > 0; } catch { return false; }
    });
  } catch { return false; }
}

function startDownload(opts, useId, free = false) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const dir = settings.folder;
  fs.mkdirSync(dir, { recursive: true });
  // Unfinished pieces (separate video/audio streams, .part files) go to a private temp folder that
  // is deleted if the download doesn't finish, so a cancelled download leaves nothing usable behind.
  const tmp = path.join(app.getPath('temp'), 'swiftcipher', id);
  fs.mkdirSync(tmp, { recursive: true });
  const cleanup = () => fs.rm(tmp, { recursive: true, force: true }, () => {});
  // A free download is given back only if the video never finished downloading: nothing saved, and no part
  // (video, audio or playlist item) ever reached 100%. Cancelling after that still counts. Asked once per
  // download (the server also refuses repeats and caps refunds).
  const giveBack = () => {
    if (job.refundAsked || !useId || !account || files.length || job.gotFull) return null;
    job.refundAsked = true;
    return account.refund(useId);
  };

  const args = [
    ...baseArgs(),
    '--newline', '--progress', '--no-simulate', '--no-mtime', '--no-warnings',
    // Fetch 8 pieces of the video at the same time (most sites send videos in pieces): much faster.
    '--concurrent-fragments', '8',
    '-P', dir, '-P', `temp:${tmp}`,
    '--progress-template',
    'download:[SC]%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.playlist_autonumber)s|%(info.playlist_count)s',
    '--print', 'after_move:[CFDONE]%(filepath)s',
  ];

  if (opts.playlist) {
    args.push('--yes-playlist', '-o', '%(playlist_title).80B/%(playlist_index)03d - %(title).120B.%(ext)s');
    if (opts.maxItems > 0) args.push('--playlist-items', `1:${opts.maxItems}`);
  } else {
    // One video. "--no-playlist" alone isn't enough: on a link that is only a playlist (or a post with
    // several videos) it would still fetch them all, so "--playlist-items 1" keeps it to one.
    args.push('--no-playlist', '--playlist-items', '1', '-o', '%(title).150B [%(id)s].%(ext)s');
  }

  if (opts.kind === 'audio') {
    args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail', '--embed-metadata');
  } else {
    const q = Number(opts.quality) || 0;
    // Cap by real height (what the quality menu shows), so portrait videos get what was chosen.
    if (q) args.push('-f', `bv*[height<=${q}]+ba/b[height<=${q}]/bv*+ba/b`);
    // Highest resolution first; among equals prefer MP4/M4A so files play everywhere.
    args.push('-S', 'res,ext:mp4:m4a', '--merge-output-format', 'mp4', '--embed-metadata');
  }
  const route = routes.get(opts.url);
  if (route && !route.record) args.push(...route.extra);
  // A stream found inside a page has no real name of its own ("stream", "index"): use the page's title.
  if (route?.title && !opts.playlist) args.push('-o', `${safeName(route.title)}.%(ext)s`);
  // The video was looked up a moment ago: reuse those details (saves the engine a second lookup, often
  // 5-10 s). Video links expire after a while, so only within 20 minutes.
  const known = infoCache.get(opts.url);
  if (!opts.playlist && known?.infoFile && Date.now() - known.at < 20 * 60 * 1000 && fs.existsSync(known.infoFile)) {
    args.push('--load-info-json', known.infoFile);
  } else {
    args.push('--', route && !route.record ? route.target : opts.url);
  }

  const files = [];
  // The general rule (any page where a video plays): record it as it plays instead of running the engine.
  const proc = route?.record
    ? recordProc({ pageUrl: route.pageUrl, title: opts.title, kind: opts.kind, outDir: dir, tmp })
    // A stream list found inside a page: Swift Cipher's own fast downloader (the engine if it can't).
    : route?.hls && !opts.playlist
      ? hlsProc({ hls: route.hls, quality: opts.quality, kind: opts.kind, title: route.title || opts.title, outDir: dir, tmp, fallbackArgs: args })
      : spawn(ytdlpPath(), args, { env: engineEnv(), windowsHide: true });
  const job = { proc, cancelled: false, free, tmp, giveBack };
  jobs.set(id, job);

  let stderr = '';
  let buf = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n|\r/);
    buf = lines.pop();
    for (const line of lines) handleLine(line);
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (c) => { stderr += c; if (stderr.length > 200000) stderr = stderr.slice(-100000); });

  function handleLine(line) {
    if (line.startsWith('[CFDONE]')) {
      files.push(line.slice(8).trim());
      send('dl-progress', { id, status: 'processing', done: files.length });
      return;
    }
    if (line.startsWith('[SC]')) {
      const [pct, speed, eta, idx, count] = line.slice(4).split('|').map((s) => s.trim());
      const percent = parseFloat(pct);
      if (percent >= 100) job.gotFull = true;
      send('dl-progress', {
        id,
        status: 'downloading',
        percent: Number.isFinite(percent) ? percent : null,
        speed: speed && speed !== 'NA' && speed !== 'Unknown' ? speed : '',
        eta: eta && eta !== 'NA' && eta !== 'Unknown' ? eta : '',
        index: idx && idx !== 'NA' ? Number(idx) : null,
        count: count && count !== 'NA' ? Number(count) : null,
      });
    }
  }

  // 'error' (the engine couldn't start) can be followed by 'close': only the first one is handled.
  proc.on('close', (code) => {
    if (job.ended) return;
    job.ended = true;
    if (buf) handleLine(buf);
    jobs.delete(id);
    // A failed download with saved details: forget them, so "Retry" looks the video up fresh.
    if (code !== 0 && known?.infoFile) { try { fs.rmSync(known.infoFile, { force: true }); } catch {} infoCache.delete(opts.url); }
    if (!job.gotFull) job.gotFull = hadCompletePart(tmp);
    cleanup();
    if (job.cancelled && !files.length) {
      giveBack();
      send('dl-finished', { id, status: 'cancelled', error: job.reason });
      return;
    }
    // Finished, or a playlist that was stopped part-way: keep what was saved.
    if (files.length) {
      const entry = {
        id,
        // "First video only" of a playlist: name it after that video, not the playlist.
        title: (opts.firstOnly ? '' : opts.title) || path.basename(files[0]),
        kind: opts.kind,
        quality: opts.quality || 'best',
        playlist: !!opts.playlist,
        files,
        thumbnail: opts.thumbnail || '',
        site: opts.site || '',
        url: opts.url,
        date: new Date().toISOString(),
      };
      history.unshift(entry);
      saveHistory();
      send('dl-finished', { id, status: 'done', entry });
    } else {
      giveBack();
      send('dl-finished', { id, status: 'error', error: friendlyError(stderr) });
    }
  });

  proc.on('error', (err) => {
    if (job.ended) return;
    job.ended = true;
    jobs.delete(id);
    cleanup();
    giveBack();
    send('dl-finished', { id, status: 'error', error: `Could not start the download engine: ${err.message}` });
  });

  return id;
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    title: OWNER_PREVIEW ? 'Swift Cipher (owner preview, this computer only)' : 'Swift Cipher',
    backgroundColor: '#0f1115',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (OWNER_PREVIEW) win.on('page-title-updated', (e) => e.preventDefault()); // keep the "owner preview" label
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('focus', () => send('window-focus'));

  // Never navigate the app window away; open real links in the browser instead.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// ---------- Premium guard ----------
// The server refuses new downloads the second Premium ends. This also stops Premium downloads that
// are still running at that moment (e.g. a long playlist), using the server's clock.
let guardTimer = null;

function stopJob(id, reason) {
  const job = jobs.get(id);
  if (!job) return;
  job.cancelled = true;
  job.reason = reason;
  killJob(job);
}

function stopPremiumJobs() {
  let stopped = 0;
  for (const [id, job] of jobs) if (!job.free && !job.cancelled) { stopJob(id, 'Premium ended'); stopped++; }
  send('premium-ended', { stopped });
}

// Auto-renew: shortly before Premium ends, ask the server to renew with the saved card (the server's
// timer does it too; this makes it happen on time even if that timer is late). At most every 10 minutes.
let renewTimer = null, lastRenewAsk = 0;
async function askRenewal() {
  if (Date.now() - lastRenewAsk < 10 * 60_000) return;
  lastRenewAsk = Date.now();
  try {
    const r = await account.checkPayments();
    if (r?.renewed || r?.applied) await account.refreshStatus();
  } catch {}
}

function premiumGuard(s) {
  clearTimeout(guardTimer); guardTimer = null;
  clearTimeout(renewTimer); renewTimer = null;
  if (LICENSING_OFF || !s) return;
  if (!s.subscribed) {
    if ([...jobs.values()].some((j) => !j.free && !j.cancelled)) stopPremiumJobs();
    // Ended while a card is saved (e.g. the PC was off): renew now.
    if (s.auto_renew && s.sub_expires_at && !s.suspended && !s.unlimited) askRenewal();
    return;
  }
  if (s.unlimited || s.is_admin || !s.sub_expires_at) return;
  const skew = s.server_time ? Date.now() - new Date(s.server_time).getTime() : 0;
  const endsAt = new Date(s.sub_expires_at).getTime() + skew;          // expiry on this PC's clock
  if (s.auto_renew) {
    const askAt = endsAt - 45 * 60_000;                                // inside the server's 60-minute window
    const renewWait = askAt - Date.now();
    if (renewWait < 0x7fffffff) renewTimer = setTimeout(askRenewal, Math.max(renewWait, 0));
  }
  const wait = Math.min(endsAt - Date.now() + 500, 0x7fffffff);
  guardTimer = setTimeout(async () => {
    if (Date.now() < endsAt) return premiumGuard(account.status);     // timer cap reached; re-arm
    if (account.status?.auto_renew) { lastRenewAsk = 0; await askRenewal(); }
    try { await account.refreshStatus(); }                             // renewed in time? (re-runs this guard)
    catch { stopPremiumJobs(); }                                       // can't confirm: it has expired
  }, Math.max(wait, 0));
}

// Automated tests (developer copies only) run with a separate data folder so they never touch real settings/history.
if (!INSTALLED && process.env.SWIFTCIPHER_USER_DATA) app.setPath('userData', process.env.SWIFTCIPHER_USER_DATA);

// Installed copies refuse debugging switches that could be used to tamper with the running app.
const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk', 'js-flags'];
if (INSTALLED && DEBUG_SWITCHES.some((s) => app.commandLine.hasSwitch(s))) app.exit(1);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    const data = app.getPath('userData');
    await checkOwnerPreview();
    account = new Account(data);
    account.onStatus = premiumGuard;
    await account.init();
    USER_BIN = path.join(data, 'bin');
    SETTINGS_FILE = path.join(data, 'settings.json');
    HISTORY_FILE = path.join(data, 'history.json');
    // Unfinished pieces left behind if Windows or the app was closed mid-download.
    try { fs.rmSync(path.join(app.getPath('temp'), 'swiftcipher'), { recursive: true, force: true }); } catch {}

    settings = readJson(SETTINGS_FILE, {});
    if (!settings.folder) settings.folder = path.join(app.getPath('downloads'), 'Swift Cipher');
    history = readJson(HISTORY_FILE, []);

    prepareEngine();
    registerIpc();
    Menu.setApplicationMenu(null);
    createWindow();

    // Keep the engine current in the background: sites change often and yt-dlp
    // releases fixes every few weeks. Checked at most once every 12 hours.
    const last = settings.lastUpdateCheck || 0;
    if (Date.now() - last > 12 * 3600 * 1000) {
      setTimeout(async () => {
        const r = await updateEngine();
        if (r.ok) { settings.lastUpdateCheck = Date.now(); saveSettings(); }
        send('engine', r);
      }, 4000);
    }
  });

  app.on('window-all-closed', async () => {
    // Closing the app stops running downloads. Like Cancel, a free download that never finished is
    // given back (waiting a few seconds at most for the server).
    const refunds = [];
    for (const job of jobs.values()) {
      job.cancelled = true;
      killJob(job);
      if (!job.gotFull) job.gotFull = hadCompletePart(job.tmp);
      const asked = job.giveBack();
      if (asked) refunds.push(asked);
    }
    if (refunds.length) await Promise.race([Promise.allSettled(refunds), new Promise((r) => setTimeout(r, 5000))]);
    app.quit();
  });
}
