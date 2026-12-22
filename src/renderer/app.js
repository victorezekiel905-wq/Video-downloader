// ClipFetch — window logic.
const $ = (id) => document.getElementById(id);

const els = {
  form: $('urlForm'), input: $('urlInput'), paste: $('pasteBtn'), fetch: $('fetchBtn'), hint: $('hint'),
  preview: $('preview'), thumb: $('pvThumb'), duration: $('pvDuration'), site: $('pvSite'),
  uploader: $('pvUploader'), title: $('pvTitle'), quality: $('quality'), qualityWrap: $('qualityWrap'),
  playlistWrap: $('playlistWrap'), playlistAll: $('playlistAll'), playlistLabel: $('playlistLabel'),
  download: $('downloadBtn'), list: $('dlList'), empty: $('emptyState'),
  folder: $('folderPath'), engine: $('engineVersion'), toast: $('toast'),
};

let current = null;      // details of the link being previewed
let kind = 'video';      // 'video' | 'audio'
let lastClipboard = '';
const rows = new Map();  // download id -> row elements

const URL_RE = /^https?:\/\/\S+$/i;

// ---------- helpers ----------

function fmtDuration(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function qualityLabel(h) {
  const names = { 4320: '8K', 2160: '4K', 1440: '2K' };
  return names[h] ? `${h}p (${names[h]})` : `${h}p`;
}

function siteName(s) {
  if (!s) return '';
  const map = { Youtube: 'YouTube', YoutubeTab: 'YouTube', TikTok: 'TikTok', Instagram: 'Instagram',
    Facebook: 'Facebook', Twitter: 'X', Vimeo: 'Vimeo', Soundcloud: 'SoundCloud', Reddit: 'Reddit' };
  return map[s] || s.replace(/(Tab|Playlist|User|Channel)$/, '');
}

function setHint(text, { error = false, loading = false } = {}) {
  els.hint.textContent = '';
  els.hint.classList.toggle('error', error);
  if (loading) {
    const sp = document.createElement('span');
    sp.className = 'spinner';
    els.hint.appendChild(sp);
  }
  els.hint.appendChild(document.createTextNode(text));
}

let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 3200);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- fetching link details ----------

async function fetchInfo() {
  const url = els.input.value.trim();
  if (!URL_RE.test(url)) {
    setHint('Paste a full link that starts with http:// or https://', { error: true });
    return;
  }
  els.fetch.disabled = true;
  els.preview.classList.add('hidden');
  setHint('Getting video details…', { loading: true });

  const info = await window.api.info(url);
  els.fetch.disabled = false;

  if (info.error) {
    setHint(info.error, { error: true });
    return;
  }
  setHint('');
  current = info;
  showPreview(info);
}

function showPreview(info) {
  els.thumb.src = info.thumbnail || '';
  els.thumb.style.visibility = info.thumbnail ? 'visible' : 'hidden';
  els.duration.textContent = info.type === 'playlist' ? `${info.count} videos` : fmtDuration(info.duration);
  els.site.textContent = siteName(info.site);
  els.uploader.textContent = info.uploader || '';
  els.title.textContent = info.title;

  const videoTab = document.querySelector('.tab[data-kind="video"]');
  const isAudioOnly = info.type === 'video' && !info.hasVideo;
  videoTab.disabled = isAudioOnly;
  setKind(isAudioOnly ? 'audio' : 'video');

  els.playlistWrap.classList.toggle('hidden', info.type !== 'playlist');
  els.playlistAll.checked = true;
  els.playlistLabel.textContent = `Download all ${info.count} items`;

  els.preview.classList.remove('hidden');
}

function fillQualities() {
  const sel = els.quality;
  sel.textContent = '';
  if (kind === 'audio') {
    sel.appendChild(new Option('Best quality MP3', 'best'));
    return;
  }
  sel.appendChild(new Option('Best available', 'best'));
  const heights = current && current.heights ? current.heights : [];
  const list = heights.length ? heights : (current && current.type === 'playlist' ? [2160, 1440, 1080, 720, 480, 360] : []);
  for (const h of list) sel.appendChild(new Option(qualityLabel(h), String(h)));
  // Default to 1080p (or the closest below it) — good quality, sensible file size.
  const preferred = list.find((h) => h <= 1080);
  if (preferred) sel.value = String(preferred);
}

function setKind(k) {
  kind = k;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.kind === k));
  fillQualities();
}

// ---------- downloads ----------

async function startDownload() {
  if (!current) return;
  const isPlaylist = current.type === 'playlist' && els.playlistAll.checked;
  const opts = {
    url: current.url,
    kind,
    quality: els.quality.value === 'best' ? 0 : Number(els.quality.value),
    playlist: isPlaylist,
    title: current.title,
    thumbnail: current.thumbnail,
    site: siteName(current.site),
  };
  const id = await window.api.download(opts);
  const row = createRow({ id, title: opts.title, thumbnail: opts.thumbnail, kind, site: opts.site, url: opts.url });
  els.list.prepend(row.li);
  rows.set(id, row);
  setActive(row);
  updateEmpty();
  toast('Download started');

  els.preview.classList.add('hidden');
  els.input.value = '';
  current = null;
}

function createRow(item) {
  const li = el('li', 'dl-item');
  const img = el('img', 'dl-thumb');
  img.referrerPolicy = 'no-referrer';
  img.alt = '';
  if (item.thumbnail) img.src = item.thumbnail;
  img.onerror = () => { img.removeAttribute('src'); };

  const main = el('div', 'dl-main');
  const title = el('div', 'dl-title', item.title);
  title.title = item.title;
  const status = el('div', 'dl-status');
  const bar = el('div', 'bar');
  bar.appendChild(el('span'));
  main.append(title, status, bar);

  const actions = el('div', 'dl-actions');
  li.append(img, main, actions);
  return { li, status, bar, actions, item };
}

function setActive(row) {
  row.status.className = 'dl-status';
  row.status.textContent = 'Starting…';
  row.bar.classList.remove('hidden');
  row.bar.classList.add('indeterminate');
  row.actions.textContent = '';
  const cancel = el('button', 'icon-btn danger', 'Cancel');
  cancel.onclick = () => { cancel.disabled = true; window.api.cancel(row.item.id); };
  row.actions.appendChild(cancel);
}

function setFinished(row, entry) {
  row.item = { ...row.item, ...entry };
  row.status.className = 'dl-status done';
  const parts = [entry.kind === 'audio' ? 'MP3' : (entry.quality && entry.quality !== 'best' && entry.quality !== 0 ? `${entry.quality}p MP4` : 'MP4')];
  if (entry.files && entry.files.length > 1) parts.push(`${entry.files.length} files`);
  if (entry.site) parts.push(entry.site);
  parts.push(new Date(entry.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }));
  row.status.textContent = `✓ ${parts.join(' · ')}`;
  row.bar.classList.add('hidden');
  row.actions.textContent = '';

  const file = entry.files && entry.files[0];
  if (file && entry.files.length === 1) {
    const play = el('button', 'icon-btn', 'Play');
    play.onclick = async () => {
      if (await window.api.openFile(file) === 'missing') {
        await window.api.showFile(file);
        toast("Couldn't find the file, so the download folder was opened");
      }
    };
    row.actions.appendChild(play);
  }
  if (file) {
    const show = el('button', 'icon-btn', 'Show in folder');
    show.onclick = async () => { if (await window.api.showFile(file) === 'folder') toast('Opened the download folder'); };
    row.actions.appendChild(show);
  }
  const remove = el('button', 'icon-btn danger', 'Remove');
  remove.title = 'Remove from list (keeps the file)';
  remove.onclick = async () => {
    await window.api.removeHistory(entry.id);
    row.li.remove();
    rows.delete(entry.id);
    updateEmpty();
  };
  row.actions.appendChild(remove);
}

function setFailed(row, message, cancelled) {
  row.status.className = cancelled ? 'dl-status' : 'dl-status error';
  row.status.textContent = cancelled ? 'Cancelled' : message;
  row.bar.classList.add('hidden');
  row.actions.textContent = '';
  const retry = el('button', 'icon-btn', 'Retry');
  retry.onclick = () => {
    els.input.value = row.item.url || els.input.value;
    row.li.remove();
    rows.delete(row.item.id);
    updateEmpty();
    fetchInfo();
  };
  const dismiss = el('button', 'icon-btn danger', 'Dismiss');
  dismiss.onclick = () => { row.li.remove(); rows.delete(row.item.id); updateEmpty(); };
  if (row.item.url) row.actions.appendChild(retry);
  row.actions.appendChild(dismiss);
}

function updateEmpty() {
  els.empty.classList.toggle('hidden', els.list.children.length > 0);
}

window.api.onProgress((p) => {
  const row = rows.get(p.id);
  if (!row) return;
  const prefix = p.count > 1 && p.index ? `Item ${p.index} of ${p.count} · ` : '';
  if (p.status === 'processing') {
    row.status.textContent = `${prefix}Finishing up…`;
    row.bar.classList.add('indeterminate');
    return;
  }
  if (p.percent == null) return;
  row.bar.classList.remove('indeterminate');
  row.bar.firstChild.style.width = `${Math.min(100, p.percent)}%`;
  const bits = [`${p.percent.toFixed(1)}%`];
  if (p.speed) bits.push(p.speed);
  if (p.eta) bits.push(`${p.eta} left`);
  row.status.textContent = prefix + (p.percent >= 100 ? 'Processing…' : bits.join(' · '));
});

window.api.onFinished((f) => {
  const row = rows.get(f.id);
  if (!row) return;
  if (f.status === 'done') {
    setFinished(row, f.entry);
    toast('Download complete');
  } else {
    setFailed(row, f.error, f.status === 'cancelled');
  }
});

// ---------- clipboard auto-detect ----------

async function checkClipboard() {
  const text = await window.api.readClipboard();
  if (!text || text === lastClipboard || !URL_RE.test(text)) return;
  lastClipboard = text;
  if (!els.input.value.trim()) {
    els.input.value = text;
    setHint('Link pasted from your clipboard. Click "Get video" to continue.');
  }
}

// ---------- engine ----------

window.api.onEngine((r) => {
  els.engine.textContent = r.version;
  if (r.updated) toast(r.message);
});

// ---------- wiring ----------

els.form.addEventListener('submit', (e) => { e.preventDefault(); fetchInfo(); });
els.paste.addEventListener('click', async () => {
  const text = await window.api.readClipboard();
  if (!text) { toast('Clipboard is empty'); return; }
  els.input.value = text;
  lastClipboard = text;
  fetchInfo();
});
els.input.addEventListener('paste', () => setTimeout(() => {
  if (URL_RE.test(els.input.value.trim())) fetchInfo();
}, 0));
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { if (!t.disabled) setKind(t.dataset.kind); }));
els.download.addEventListener('click', startDownload);

$('openFolderBtn').addEventListener('click', () => window.api.openFolder());
$('changeFolderBtn').addEventListener('click', async () => {
  els.folder.textContent = await window.api.chooseFolder();
  els.folder.title = els.folder.textContent;
});
$('updateBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  const r = await window.api.updateEngine();
  els.engine.textContent = r.version;
  toast(r.message);
  btn.disabled = false;
  btn.textContent = 'Check for updates';
});
$('clearBtn').addEventListener('click', async () => {
  await window.api.clearHistory();
  for (const [id, row] of rows) {
    if (!row.li.querySelector('.bar:not(.hidden)')) { row.li.remove(); rows.delete(id); }
  }
  updateEmpty();
});
window.api.onFocus(checkClipboard);

// ---------- start ----------

(async function init() {
  const state = await window.api.getState();
  els.folder.textContent = state.folder;
  els.folder.title = state.folder;
  els.engine.textContent = state.version;
  for (const entry of state.history) {
    const row = createRow(entry);
    els.list.appendChild(row.li);
    rows.set(entry.id, row);
    setFinished(row, entry);
  }
  updateEmpty();
  els.input.focus();
  checkClipboard();
})();
