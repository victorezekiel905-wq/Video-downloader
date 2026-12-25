// Swift Cipher — window logic.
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

// Every lookup gets a number; only the newest one may change the screen. The Fetch
// button is never locked, so a slow lookup can't swallow the next link.
let fetchSeq = 0;
let fetchingUrl = '';
async function fetchInfo() {
  const url = els.input.value.trim();
  if (!URL_RE.test(url)) {
    setHint('Paste a full link that starts with http:// or https://', { error: true });
    return;
  }
  if (url === fetchingUrl) return; // this exact link is already being looked up
  const my = ++fetchSeq;
  fetchingUrl = url;
  els.preview.classList.add('hidden');
  setHint('Getting video details…', { loading: true });
  // Unknown sites take longer (the page is opened and searched for the video): say so.
  const slow = setTimeout(() => { if (my === fetchSeq) setHint('Still looking: opening the page to find the video…', { loading: true }); }, 7000);

  let info;
  try { info = await window.api.info(url); } catch { info = { error: 'Something went wrong. Please try again.' }; }
  clearTimeout(slow);
  if (my !== fetchSeq) return; // a newer link was asked for meanwhile
  fetchingUrl = '';

  if (info.error) {
    setHint(info.error, { error: true });
    return;
  }
  setHint(info.recorded
    ? 'Found the video. This site hides the file, so Swift Cipher will pull it straight out of the page player. Keep Swift Cipher open until it finishes.'
    : '');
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
  els.playlistLabel.textContent = `Download all ${info.count} items (untick to get only the first one)`;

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
  const sizes = (current && current.sizes) || {};
  const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  for (const h of list) sel.appendChild(new Option(sizes[h] ? `${qualityLabel(h)} · about ${mb(sizes[h])}` : qualityLabel(h), String(h)));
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
  els.download.disabled = true;
  const res = await window.api.download(opts);
  els.download.disabled = false;
  if (res.account) renderAccount(res.account);
  if (res.blocked) { handleBlocked(res); return; }
  const id = res.id;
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
  row.status.textContent = cancelled ? (message ? `Stopped: ${message}` : 'Cancelled') : message;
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
    fetchInfo(); // link found on the clipboard: look it up straight away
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

// ---------- account: sign-in, free downloads, subscription ----------

const acct = {
  bar: $('acctBar'), chip: $('planChip'), email: $('acctEmail'), topSub: $('subscribeTopBtn'),
  si: $('signInModal'), siForm: $('siForm'), siEmail: $('siEmail'), siPassword: $('siPassword'),
  siPassword2: $('siPassword2'), siError: $('siError'), siIntro: $('siIntro'), siSubmit: $('siSubmitBtn'),
  pay: $('payModal'), payIntro: $('payIntro'), payBtn: $('payBtn'), payWaiting: $('payWaiting'), payError: $('payError'),
};
let accountState = null;
let payPoll = null;

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

function renderAccount(state) {
  accountState = state;
  const s = state && state.status;
  if (!state || !state.signedIn || !s) { acct.bar.classList.add('hidden'); return; }
  acct.bar.classList.remove('hidden');
  acct.email.textContent = s.email || state.email;
  acct.chip.className = 'chip';
  $('adminBtn').classList.toggle('hidden', !s.is_admin);
  acct.topSub.classList.remove('hidden');
  if (s.is_admin) {
    acct.chip.classList.add('admin');
    acct.chip.textContent = 'Admin · unlimited';
    acct.topSub.classList.add('hidden');
  } else if (s.suspended) {
    acct.chip.classList.add('stopped');
    acct.chip.textContent = s.free_left > 0 ? `Premium stopped · ${s.free_left} free left` : 'Premium stopped';
    acct.topSub.classList.add('hidden');
  } else if (s.unlimited) {
    acct.chip.classList.add('premium');
    acct.chip.textContent = 'Unlimited';
    acct.topSub.classList.add('hidden');
  } else if (s.subscribed) {
    acct.chip.classList.add('premium');
    acct.chip.textContent = `Premium · until ${fmtDate(s.sub_expires_at)}`;
    acct.topSub.textContent = 'Renew';
  } else {
    if (s.free_left === 0) acct.chip.classList.add('empty');
    acct.chip.textContent = s.sub_expires_at && s.free_left === 0
      ? `Premium ended ${fmtDate(s.sub_expires_at)}`
      : `${s.free_left} of ${s.free_limit} free downloads left`;
    acct.topSub.textContent = s.sub_expires_at ? 'Renew' : 'Go Premium';
  }
  scheduleExpiryCheck(s);
}

// ---- keep the plan up to date by itself ----
// The server decides on every download, to the second. These only keep the label honest:
// re-check when Premium is due to end, when the window gets focus, and every 5 minutes.
let expiryTimer = null;
function scheduleExpiryCheck(s) {
  clearTimeout(expiryTimer); expiryTimer = null;
  if (!s || !s.subscribed || s.unlimited || s.is_admin || !s.sub_expires_at) return;
  // Use the server's clock, so a wrong PC clock doesn't matter.
  const skew = s.server_time ? Date.now() - new Date(s.server_time).getTime() : 0;
  const ms = new Date(s.sub_expires_at).getTime() + skew - Date.now() + 1500;
  if (ms > 0x7fffffff) return;                   // more than ~24 days away; periodic checks cover it
  expiryTimer = setTimeout(() => silentRefresh(true), Math.max(ms, 1000));
}

let lastRefresh = 0;
async function silentRefresh(force) {
  if (!accountState || !accountState.signedIn) return;
  if (!force && Date.now() - lastRefresh < 60_000) return;
  lastRefresh = Date.now();
  const before = accountState.status;
  const r = await window.api.refreshAccount();
  if (!r.ok) return;
  renderAccount(r.account);
  const now = r.account.status;
  if (before && now && before.subscribed && !now.subscribed) {
    if (now.suspended) toast('Your Premium has been stopped.');
    else openPaywall(true);                       // Premium just ran out: show the payment window at once
  } else if (before && now && !before.subscribed && now.subscribed) {
    toast(now.unlimited ? 'Unlimited downloads are now on.' : `Premium is active until ${fmtDate(now.sub_expires_at)}.`);
  }
}
window.api.onFocus(() => silentRefresh(false));
// Main process stopped Premium downloads because Premium just ended: update and show the payment window.
window.api.onPremiumEnded(() => silentRefresh(true));
setInterval(() => silentRefresh(true), 5 * 60_000);

// The sign-in window has three modes: 'up' (create account), 'in' (sign in), 'reset' (forgot password).
let siMode = 'up';
function setSignInMode(mode) {
  siMode = mode;
  const up = mode === 'up', reset = mode === 'reset';
  $('siTitle').textContent = up ? 'Create your Swift Cipher account' : reset ? 'Set a new password' : 'Sign in to Swift Cipher';
  acct.siIntro.textContent = up ? 'Sign up with your email and a password. Your first 7 downloads are free.'
    : reset ? 'Choose a new password. This works on the computer where you created your account.'
    : 'Welcome back. Sign in with your email and password.';
  $('siTabs').classList.toggle('hidden', reset);
  for (const [id, on] of [['siTabUp', up], ['siTabIn', mode === 'in']]) {
    $(id).classList.toggle('active', on);
    $(id).setAttribute('aria-selected', String(on));
  }
  acct.siPassword.placeholder = reset ? 'New password (at least 6 characters)' : up ? 'Password (at least 6 characters)' : 'Password';
  acct.siPassword.autocomplete = up || reset ? 'new-password' : 'current-password';
  acct.siPassword2.classList.toggle('hidden', !(up || reset));
  acct.siPassword.value = ''; acct.siPassword2.value = '';
  acct.siSubmit.textContent = up ? 'Create account' : reset ? 'Save password and sign in' : 'Sign in';
  $('siForgotBtn').classList.toggle('hidden', up);
  $('siForgotBtn').textContent = reset ? 'Back to sign in' : 'Forgot your password?';
  acct.siError.textContent = '';
}

function showSignIn(message, mode) {
  setSignInMode(mode || siMode);
  acct.siError.textContent = message || '';
  acct.si.classList.remove('hidden');
  setTimeout(() => (acct.siEmail.value ? acct.siPassword : acct.siEmail).focus(), 50);
}

function handleBlocked(res) {
  switch (res.blocked) {
    case 'limit_reached': openPaywall(true); break;
    case 'not_enough_free': toast(res.message); openPaywall(false); break;
    case 'signed_out': showSignIn(res.message || 'Please sign in to download.', 'in'); break;
    default: toast(res.message || 'Could not start the download. Please try again.');
  }
}

$('siTabUp').addEventListener('click', () => { setSignInMode('up'); acct.siEmail.focus(); });
$('siTabIn').addEventListener('click', () => { setSignInMode('in'); acct.siEmail.focus(); });
$('siForgotBtn').addEventListener('click', () => { setSignInMode(siMode === 'reset' ? 'in' : 'reset'); acct.siEmail.focus(); });

acct.siForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = siMode;
  const email = acct.siEmail.value, password = acct.siPassword.value;
  if ((mode === 'up' || mode === 'reset') && password !== acct.siPassword2.value) {
    acct.siError.textContent = 'The two passwords are not the same. Please type them again.';
    return;
  }
  acct.siSubmit.disabled = true; acct.siError.textContent = '';
  const r = mode === 'up' ? await window.api.signUp(email, password)
    : mode === 'reset' ? await window.api.resetPassword(email, password)
    : await window.api.signIn(email, password);
  acct.siSubmit.disabled = false;
  if (!r.ok) {
    if (r.code === 'email_taken') setSignInMode('in');       // already has an account: switch to Sign in
    acct.siError.textContent = r.error;
    return;
  }
  // Signed in: straight to the app, no email code.
  acct.siPassword.value = ''; acct.siPassword2.value = '';
  acct.si.classList.add('hidden');
  renderAccount(r.account);
  if (isExpired(r.account.status)) { openPaywall(true); return; }
  const s = r.account.status;
  const left = s ? s.free_left : 7;
  toast(mode === 'up' ? `Welcome to Swift Cipher! You have ${left} free downloads.`
    : s && s.subscribed ? 'Welcome back! Premium is active.' : `Signed in. You have ${left} free downloads.`);
});

acct.email.addEventListener('click', async () => {
  if (!confirm(`Sign out of ${acct.email.textContent}?`)) return;
  const r = await window.api.signOut();
  renderAccount(r.account);
  showSignIn('', 'in');
});

function openPaywall(limitReached) {
  const s = accountState && accountState.status;
  if (s && s.suspended) {
    toast('Premium on this account was stopped by Swift Cipher. Please contact support.');
    return;
  }
  acct.payIntro.textContent = limitReached
    ? s && s.sub_expires_at
      ? `Your Premium ended on ${fmtDate(s.sub_expires_at)}. Renew to keep downloading.`
      : "You've used your 7 free downloads. Subscribe to keep downloading."
    : s && s.subscribed
      ? `Premium is active until ${fmtDate(s.sub_expires_at)}. Paying again adds 30 more days.`
      : 'Unlimited downloads for a month.';
  const price = (accountState && accountState.price) || { currency: 'USD', label: '$1.07' };
  $('payPrice').textContent = price.label;
  acct.payBtn.textContent = `Subscribe for ${price.label}`;
  $('payMethods').textContent = price.currency === 'NGN'
    ? 'Pay by card, bank transfer or USSD (Flutterwave)'
    : 'Pay by card: Visa, Mastercard and more (Flutterwave)';
  acct.payError.textContent = '';
  acct.payWaiting.classList.add('hidden');
  acct.payBtn.disabled = false;
  acct.pay.classList.remove('hidden');
}

function closePaywall() {
  acct.pay.classList.add('hidden');
  clearInterval(payPoll); payPoll = null;
}

async function checkPayment(manual) {
  const before = accountState && accountState.status && accountState.status.sub_expires_at;
  const r = await window.api.refreshAccount();
  if (!r.ok) { if (manual) acct.payError.textContent = r.error; return; }
  renderAccount(r.account);
  const s = r.account.status;
  if (s && s.subscribed && s.sub_expires_at !== before) {
    closePaywall();
    toast(`Payment received. Premium is active until ${fmtDate(s.sub_expires_at)}.`);
  } else if (manual) {
    acct.payError.textContent = "We haven't received the payment yet. It can take a minute or two after paying.";
  }
}

acct.payBtn.addEventListener('click', async () => {
  acct.payBtn.disabled = true; acct.payError.textContent = '';
  const r = await window.api.subscribe();
  if (!r.ok) { acct.payBtn.disabled = false; acct.payError.textContent = r.error; return; }
  acct.payWaiting.classList.remove('hidden');
  clearInterval(payPoll);
  const started = Date.now();
  payPoll = setInterval(() => {
    if (Date.now() - started > 20 * 60 * 1000) { clearInterval(payPoll); acct.payBtn.disabled = false; return; }
    checkPayment(false);
  }, 5000);
});
$('payCheckBtn').addEventListener('click', () => checkPayment(true));
$('payClose').addEventListener('click', closePaywall);
acct.topSub.addEventListener('click', () => openPaywall(false));

// ---------- admin panel ----------

const admin = { modal: $('adminModal'), rows: $('adminRows'), search: $('adminSearch'), days: $('adminDays'),
  totals: $('adminTotals'), error: $('adminError') };
let adminSearchTimer = null;

function adminStatus(a) {
  if (a.is_admin) return ['Admin', 'admin'];
  if (a.suspended) return ['Stopped', 'off'];
  if (a.unlimited) return ['Unlimited', 'on'];
  if (a.premium) return [`Premium to ${fmtDate(a.sub_expires_at)}`, 'on'];
  if (a.sub_expires_at) return [`Ended ${fmtDate(a.sub_expires_at)}`, ''];
  return ['Free', ''];
}

async function loadAdmin() {
  admin.error.textContent = '';
  const r = await window.api.adminList(admin.search.value);
  if (!r.ok) { admin.error.textContent = r.error; return; }
  const t = r.totals || {};
  admin.totals.textContent =
    `${t.accounts || 0} accounts · ${t.premium || 0} with Premium · ${t.unlimited || 0} unlimited · ${t.stopped || 0} stopped`;
  admin.rows.replaceChildren();
  if (!r.accounts.length) {
    const tr = el('tr'); const td = el('td', 'empty-row', 'No accounts found.'); td.colSpan = 5; tr.append(td);
    admin.rows.append(tr); return;
  }
  for (const a of r.accounts) {
    const tr = el('tr');
    const email = el('td', 'email', a.email); email.title = a.email;
    const [label, cls] = adminStatus(a);
    const st = el('td'); st.append(el('span', `tag ${cls}`, label));
    const acts = el('div', 'acts');
    const action = (text, act, extraCls) => {
      const b = el('button', `ghost ${extraCls || ''}`, text);
      b.dataset.email = a.email; b.dataset.action = act;
      acts.append(b);
    };
    if (!a.is_admin) {
      action('Give days', 'grant_days');
      action(a.unlimited ? 'Unlimited off' : 'Unlimited on', a.unlimited ? 'unlimited_off' : 'unlimited_on');
      action(a.suspended ? 'Continue' : 'Stop', a.suspended ? 'resume' : 'stop', a.suspended ? '' : 'danger');
      if (a.devices > 0) action('Free devices', 'release_devices');
      action('Set password', 'set_password');
    }
    const actTd = el('td'); actTd.append(acts);
    tr.append(email, st, el('td', '', String(a.free_used)), el('td', '', String(a.devices)), actTd);
    admin.rows.append(tr);
  }
}

admin.rows.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-action]');
  if (!b) return;
  const { email, action } = b.dataset;
  const days = Math.round(Number(admin.days.value));
  const words = {
    grant_days: `Give ${email} ${days} day(s) of Premium?`,
    unlimited_on: `Give ${email} unlimited downloads with no end date?`,
    unlimited_off: `Turn off unlimited downloads for ${email}?`,
    stop: `Stop Premium for ${email} now? Their remaining days are kept until you continue it.`,
    resume: `Continue Premium for ${email}?`,
    release_devices: `Free all devices of ${email}? Use this only to move a customer to a new computer or phone. A freed device can be registered to another email (with new free downloads).`,
  };
  if (action === 'grant_days' && !(days >= 1 && days <= 3650)) { admin.error.textContent = 'Days must be between 1 and 3650.'; return; }
  if (action === 'set_password') {
    const pw = $('adminPassword').value;
    if (pw.length < 6) { admin.error.textContent = 'Type the new password (at least 6 characters) in "New password" first.'; return; }
    if (!confirm(`Change the password of ${email} to "${pw}"? Tell them the new password; they can sign in with it straight away.`)) return;
    b.disabled = true;
    const r = await window.api.adminSetPassword(email, pw);
    b.disabled = false;
    if (!r.ok) { admin.error.textContent = r.error; return; }
    $('adminPassword').value = '';
    admin.error.textContent = '';
    toast(`New password set for ${email}.`);
    return;
  }
  if (!confirm(words[action])) return;
  b.disabled = true;
  const r = await window.api.adminUpdate(email, action, days);
  if (!r.ok) { admin.error.textContent = r.error; b.disabled = false; return; }
  renderAccount(r.account);
  toast(`Updated ${email}.`);
  loadAdmin();
});

$('adminBtn').addEventListener('click', () => { admin.modal.classList.remove('hidden'); loadAdmin(); });
$('adminClose').addEventListener('click', () => admin.modal.classList.add('hidden'));
$('adminReload').addEventListener('click', loadAdmin);
admin.search.addEventListener('input', () => { clearTimeout(adminSearchTimer); adminSearchTimer = setTimeout(loadAdmin, 300); });

async function initAccount() {
  const r = await window.api.accountState();
  if (r.licensingOff) return;
  renderAccount(r.account);
  if (!r.account.configured) {
    showSignIn('The Swift Cipher account server is not set up yet (see SETUP-PAYMENTS.md).');
    acct.siSubmit.disabled = true;
    return;
  }
  if (!r.account.signedIn) {
    // A computer that already has an account opens on "Sign in"; a new one on "Create account".
    if (r.deviceOwner) showSignIn(`This computer is registered to ${r.deviceOwner}. Sign in with that email.`, 'in');
    else showSignIn('', 'up');
  }
  else if (!r.ok) toast(r.error);
  else if (isExpired(r.account.status)) openPaywall(true);   // opened the app after Premium ended
}

// Had Premium before, it has run out, and nothing else gives them downloads.
function isExpired(s) {
  return !!(s && s.sub_expires_at && !s.subscribed && !s.suspended && !s.is_admin && !s.unlimited);
}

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
  initAccount();
})();
