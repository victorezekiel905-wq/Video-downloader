// ClipFetch — main process.
// Runs yt-dlp (the download engine, 1,000+ sites) and ffmpeg on the user's own
// machine, so downloads use the user's internet connection and no server is needed.

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

// Bundled binaries: <project>/bin in development, <install>/resources/bin when installed.
const BUNDLED_BIN = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, '..', 'bin');

let USER_BIN, SETTINGS_FILE, HISTORY_FILE;
let settings = {};
let history = [];
let win = null;
const jobs = new Map(); // id -> { proc, cancelled }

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
function ytdlpPath() { return path.join(USER_BIN, 'yt-dlp.exe'); }

function prepareEngine() {
  fs.mkdirSync(USER_BIN, { recursive: true });
  if (!fs.existsSync(ytdlpPath())) {
    fs.copyFileSync(path.join(BUNDLED_BIN, 'yt-dlp.exe'), ytdlpPath());
  }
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

// Turn yt-dlp's technical errors into messages a normal user understands.
function friendlyError(stderr) {
  const s = String(stderr || '');
  const rules = [
    [/Unsupported URL/i, "This link isn't supported. Check that you copied the full video link."],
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
    const r = await capture([...baseArgs(), '-J', '--flat-playlist', '--no-playlist', '--no-warnings', '--', url]);
    if (r.code !== 0) return { error: friendlyError(r.stderr) };
    let d;
    try { d = JSON.parse(r.stdout); } catch { return { error: 'Could not read video details. Please try again.' }; }

    if (d._type === 'playlist') {
      const entries = d.entries || [];
      const first = entries.find((e) => e && (e.thumbnail || (e.thumbnails && e.thumbnails.length)));
      return {
        type: 'playlist',
        title: d.title || 'Playlist',
        uploader: d.uploader || d.channel || '',
        count: d.playlist_count || entries.length,
        thumbnail: bestThumb(d) || (first && bestThumb(first)) || '',
        site: d.extractor_key || d.extractor || '',
        url: d.webpage_url || url,
      };
    }

    const formats = d.formats || [];
    const heights = [...new Set(formats
      .filter((f) => f.height && f.vcodec !== 'none')
      .map((f) => f.height))].sort((a, b) => b - a);
    const hasVideo = heights.length > 0 || (d.vcodec !== 'none' && formats.some((f) => f.vcodec !== 'none'));
    return {
      type: 'video',
      title: d.title || d.id || 'Video',
      uploader: d.uploader || d.channel || d.uploader_id || '',
      duration: d.duration || 0,
      thumbnail: bestThumb(d),
      site: d.extractor_key || d.extractor || '',
      url: d.webpage_url || url,
      heights,
      hasVideo,
    };
  });

  ipcMain.handle('download', (_e, opts) => startDownload(opts));

  ipcMain.handle('cancel', (_e, id) => {
    const job = jobs.get(id);
    if (!job) return false;
    job.cancelled = true;
    // Kill yt-dlp and any ffmpeg it started.
    execFile('taskkill', ['/PID', String(job.proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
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
  ipcMain.handle('open-file', (_e, file) => (fs.existsSync(file) ? shell.openPath(file) : 'missing'));
  ipcMain.handle('show-file', (_e, file) => {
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

function bestThumb(d) {
  if (d.thumbnail) return d.thumbnail;
  const t = (d.thumbnails || []).filter((x) => x.url && /^https?:/.test(x.url));
  return t.length ? t[t.length - 1].url : '';
}

// ---------- downloads ----------

function startDownload(opts) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const dir = settings.folder;
  fs.mkdirSync(dir, { recursive: true });

  const args = [
    ...baseArgs(),
    '--newline', '--progress', '--no-simulate', '--no-mtime', '--no-warnings',
    '-P', dir,
    '--progress-template',
    'download:[CF]%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.playlist_autonumber)s|%(info.playlist_count)s',
    '--print', 'after_move:[CFDONE]%(filepath)s',
  ];

  if (opts.playlist) {
    args.push('--yes-playlist', '-o', '%(playlist_title).80B/%(playlist_index)03d - %(title).120B.%(ext)s');
  } else {
    args.push('--no-playlist', '-o', '%(title).150B [%(id)s].%(ext)s');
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
  args.push('--', opts.url);

  const proc = spawn(ytdlpPath(), args, { env: engineEnv(), windowsHide: true });
  const job = { proc, cancelled: false };
  jobs.set(id, job);

  const files = [];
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
    if (line.startsWith('[CF]')) {
      const [pct, speed, eta, idx, count] = line.slice(4).split('|').map((s) => s.trim());
      const percent = parseFloat(pct);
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

  proc.on('close', (code) => {
    if (buf) handleLine(buf);
    jobs.delete(id);
    if (job.cancelled) {
      send('dl-finished', { id, status: 'cancelled' });
      return;
    }
    if (code === 0 && files.length) {
      const entry = {
        id,
        title: opts.title || path.basename(files[0]),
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
      send('dl-finished', { id, status: 'error', error: friendlyError(stderr) });
    }
  });

  proc.on('error', (err) => {
    jobs.delete(id);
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
    title: 'ClipFetch',
    backgroundColor: '#0f1115',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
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

// Automated tests run with a separate data folder so they never touch real settings/history.
if (process.env.CLIPFETCH_USER_DATA) app.setPath('userData', process.env.CLIPFETCH_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(() => {
    const data = app.getPath('userData');
    USER_BIN = path.join(data, 'bin');
    SETTINGS_FILE = path.join(data, 'settings.json');
    HISTORY_FILE = path.join(data, 'history.json');

    settings = readJson(SETTINGS_FILE, {});
    if (!settings.folder) settings.folder = path.join(app.getPath('downloads'), 'ClipFetch');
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

  app.on('window-all-closed', () => {
    for (const job of jobs.values()) {
      execFile('taskkill', ['/PID', String(job.proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
    }
    app.quit();
  });
}
