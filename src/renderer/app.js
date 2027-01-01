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
    acct.chip.textContent = s.auto_renew
      ? `Premium · renews ${fmtDate(s.sub_expires_at)}`
      : `Premium · until ${fmtDate(s.sub_expires_at)}`;
    acct.topSub.textContent = s.auto_renew ? 'Manage' : 'Renew';
  } else {
    if (s.free_left === 0) acct.chip.classList.add('empty');
    acct.chip.textContent = s.sub_expires_at && s.free_left === 0
      ? `Premium ended ${fmtDate(s.sub_expires_at)}`
      : s.device_trial_used ? 'No free downloads on this computer'
      : s.trial_hold === 'virtual' ? 'No free downloads on virtual machines'
      : s.trial_hold === 'network' ? 'No free downloads on this internet connection'
      : s.trial_hold === 'update' ? 'Update Swift Cipher to get free downloads'
      : s.trial_hold ? 'Setting up free downloads…'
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
    closePaywall();                               // e.g. auto-renew went through while it was open
    toast(now.unlimited ? 'Unlimited downloads are now on.' : `Premium is active until ${fmtDate(now.sub_expires_at)}.`);
  }
}
window.api.onFocus(() => silentRefresh(false));
// Main process stopped Premium downloads because Premium just ended: update and show the payment window.
window.api.onPremiumEnded(() => silentRefresh(true));
setInterval(() => silentRefresh(true), 5 * 60_000);

// The sign-in window has three modes: 'up' (create account), 'in' (sign in), 'reset' (forgot password).
let siMode = 'up';
let deviceOwnerHint = null;   // masked email of the account that used this computer's free downloads
function setSignInMode(mode) {
  siMode = mode;
  const up = mode === 'up', reset = mode === 'reset';
  $('siTitle').textContent = up ? 'Create your Swift Cipher account' : reset ? 'Set a new password' : 'Sign in to Swift Cipher';
  acct.siIntro.textContent = up
    ? deviceOwnerHint
      ? `The free downloads on this computer were already used by ${deviceOwnerHint}. A new account here can download after subscribing.`
      : 'Sign up with your email and a password. Your first 7 downloads are free.'
    : reset ? 'Choose a new password. This works only on the computer where this account was first used.'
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
    case 'limit_reached': openPaywall(res.reason === 'device_trial_used' ? 'device' : true); break;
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
  if (needsDevicePay(s)) { openPaywall('device'); return; }   // this computer's free trial was used by another account
  if (mustPay(s)) { openPaywall(true); return; }               // free downloads already used up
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

// limitReached: true (free downloads used up / Premium ended), 'device' (this computer's free downloads
// were used by another account), or false (the person chose to subscribe).
function openPaywall(limitReached) {
  const s = accountState && accountState.status;
  if (s && s.suspended) {
    toast('Premium on this account was stopped by Swift Cipher. Please contact support.');
    return;
  }
  const deviceUsed = limitReached === 'device' && !(s && s.sub_expires_at);
  // No free trial yet: virtual machine, or too many new accounts on this internet connection (server's words).
  const held = limitReached && s && s.trial_hold && s.trial_message && !s.sub_expires_at && !s.subscribed;
  acct.payIntro.textContent = deviceUsed
    ? `The free downloads on this computer were already used by ${(s && s.device_owner) || 'another account'}. Subscribe to download with this account.`
    : held ? s.trial_message
    : limitReached
    ? s && s.sub_expires_at
      ? `Your Premium ended on ${fmtDate(s.sub_expires_at)}. Renew to keep downloading.`
      : "You've used your 7 free downloads. Subscribe to keep downloading."
    : s && s.subscribed
      ? `Premium is active until ${fmtDate(s.sub_expires_at)}. Paying again adds the new plan on top.`
      : 'Unlimited downloads. Choose how long.';
  const price = (accountState && accountState.price) || { currency: 'USD', amount: 1.07, label: '$1.07' };
  renderPlans(s, price);
  renderRenew(s, price);
  $('payMethods').textContent = price.currency === 'NGN'
    ? 'Pay by card, bank transfer or USSD (Flutterwave)'
    : 'Pay by card: Visa, Mastercard and more (Flutterwave)';
  acct.payError.textContent = '';
  acct.payWaiting.classList.add('hidden');
  acct.payBtn.disabled = false;
  acct.pay.classList.remove('hidden');
}

// ---- plans: 1, 3, 6 or 12 months; price = monthly price x months (the server sets the real charge) ----
const PLANS = [
  { months: 1, name: '1 month', span: '30 days', every: '30 days' },
  { months: 3, name: '3 months', span: '3 months', every: '3 months' },
  { months: 6, name: '6 months', span: '6 months', every: '6 months' },
  { months: 12, name: '1 year', span: '1 year', every: 'year' },
];
let payMonths = 1;
const planOf = (m) => PLANS.find((p) => p.months === m) || PLANS[0];
function planPrice(price, months) {
  const amount = Math.round(Number(price.amount ?? 1.07) * months * 100) / 100;
  return price.currency === 'NGN'
    ? `₦${amount.toLocaleString('en-NG', { maximumFractionDigits: 0 })}`
    : `$${amount.toFixed(2)}`;
}

// The plan buttons appear only when the server sells plans (status.plans); otherwise 1 month as before.
function renderPlans(s, price) {
  const offered = s && Array.isArray(s.plans) ? PLANS.filter((p) => s.plans.includes(p.months)) : [];
  if (!offered.some((p) => p.months === payMonths)) payMonths = 1;
  const box = $('payPlans');
  box.replaceChildren();
  box.classList.toggle('hidden', offered.length < 2);
  for (const p of offered) {
    const b = el('button', 'plan');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.months = String(p.months);
    b.append(el('strong', '', p.name), el('span', '', planPrice(price, p.months)));
    b.addEventListener('click', () => { payMonths = p.months; updatePlanUI(s, price); });
    box.append(b);
  }
  updatePlanUI(s, price);
}

function updatePlanUI(s, price) {
  const p = planOf(payMonths);
  for (const b of $('payPlans').children) {
    const on = Number(b.dataset.months) === payMonths;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  const label = planPrice(price, p.months);
  $('payPrice').textContent = label;
  $('payPer').textContent = p.months === 1 ? '/ month' : `/ ${p.name}`;
  $('payPerk1').textContent = `Unlimited downloads for ${p.span}`;
  $('payRenewEvery').textContent = `every ${p.every}`;
  acct.payBtn.textContent = s && s.auto_renew && s.subscribed
    ? `Pay ${label} now for ${p.span} more`
    : `Subscribe for ${label}${p.months === 1 ? '' : ` (${p.name})`}`;
}

// Auto-renew in the payment window: the choice before paying, or the saved card (and any problem).
// Hidden when the server doesn't support it yet (no auto_renew_supported in the status).
function renderRenew(s, price) {
  const supported = !!(s && s.auto_renew_supported);
  const on = supported && s.auto_renew;
  const paused = supported && !!s.renew_card && s.renew_paused;
  $('payRenewChoice').classList.toggle('hidden', !supported || on);
  $('payRenewOn').classList.toggle('hidden', !(on || paused));
  $('payRenewRetry').classList.toggle('hidden', !paused);
  $('payRenewOff').textContent = paused ? 'Remove my saved card' : 'Turn off auto-renew';
  if (on || paused) {
    const card = s.renew_card || 'your card';
    $('payRenewText').textContent = paused
      ? `Auto-renew is paused for ${card}.`
      : s.subscribed
        ? `Auto-renew is on: ${card} will be charged ${planPrice(price, s.renew_months || 1)} on ${fmtDate(s.sub_expires_at)} for ${planOf(s.renew_months || 1).span} more.`
        : s.renew_problem ? `Auto-renew is on with ${card}.`
        : `Auto-renew is on: we are renewing Premium with ${card}.`;
  }
  const problem = supported && (on || paused) ? s.renew_problem : null;
  $('payRenewProblem').textContent = problem || '';
  $('payRenewProblem').classList.toggle('hidden', !problem);
}

async function changeAutoRenew(on) {
  if (!on && !confirm('Turn off auto-renew? Your saved card will be removed. Premium stays on until its end date.')) return;
  acct.payError.textContent = '';
  const r = await window.api.setAutoRenew(on);
  renderAccount(r.account);
  if (!r.ok) { acct.payError.textContent = r.error; return; }
  const s = r.account.status;
  const price = (accountState && accountState.price) || { currency: 'USD', amount: 1.07, label: '$1.07' };
  renderRenew(s, price);
  updatePlanUI(s, price);
  toast(on ? 'Auto-renew is on again. We will try your card shortly.' : 'Auto-renew is off and your card was removed.');
  if (on) checkPayment(false, true);
}
$('payRenewOff').addEventListener('click', () => changeAutoRenew(false));
$('payRenewRetry').addEventListener('click', () => changeAutoRenew(true));

function closePaywall() {
  acct.pay.classList.add('hidden');
  clearInterval(payPoll); payPoll = null;
}

// manual ("I have paid") or askFlutterwave: the server also asks Flutterwave directly about this
// account's checkouts, in case Flutterwave's payment notice is slow or never arrives.
async function checkPayment(manual, askFlutterwave) {
  const before = accountState && accountState.status && accountState.status.sub_expires_at;
  const r = manual || askFlutterwave ? await window.api.checkPayment() : await window.api.refreshAccount();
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
  const st = accountState && accountState.status;
  // Ticked box, or auto-renew already on (a new card payment then replaces the saved card).
  const autoRenew = !!(st && st.auto_renew_supported &&
    (st.auto_renew || (!$('payRenewChoice').classList.contains('hidden') && $('payRenewBox').checked)));
  const r = await window.api.subscribe(autoRenew, payMonths);
  if (!r.ok) { acct.payBtn.disabled = false; acct.payError.textContent = r.error; return; }
  acct.payWaiting.classList.remove('hidden');
  clearInterval(payPoll);
  const started = Date.now();
  let ticks = 0;
  payPoll = setInterval(() => {
    if (Date.now() - started > 20 * 60 * 1000) { clearInterval(payPoll); acct.payBtn.disabled = false; return; }
    checkPayment(false, ++ticks % 6 === 0);          // every 30 s, ask Flutterwave directly too
  }, 5000);
});
$('payCheckBtn').addEventListener('click', () => checkPayment(true));
$('payClose').addEventListener('click', closePaywall);
acct.topSub.addEventListener('click', () => openPaywall(false));

// ---------- admin dashboard ----------

const admin = { modal: $('adminModal'), rows: $('adminRows'), search: $('adminSearch'), amount: $('adminAmount'),
  unit: $('adminUnit'), totals: $('adminTotals'), stats: $('adminStats'), money: $('adminMoney'), error: $('adminError'),
  payRows: $('admPayRows'), health: $('admHealth'), payError: $('admPayError') };
let adminSearchTimer = null;
let adminFilter = 'all';
let adminTab = 'accounts';
let adminLoadSeq = 0;
const FREE_LIMIT = 7;
const UNIT_MAX = { days: 3650, weeks: 520, months: 120, years: 10 };

// What each account is right now (the server sends it; older databases don't, so work it out here too).
function adminState(a) {
  if (a.state) return a.state;
  if (a.is_admin) return 'admin';
  if (a.suspended) return 'stopped';
  if (a.unlimited) return 'unlimited';
  if (a.premium) return 'active';
  if (a.sub_expires_at) return 'expired';
  return a.free_used >= FREE_LIMIT ? 'trial_over' : 'trial';
}
const STATE_TAG = {
  admin: ['Admin', 'admin'], stopped: ['Stopped', 'off'], unlimited: ['Unlimited', 'on'], active: ['Premium', 'on'],
  expired: ['Expired', 'warn'], trial_over: ['Trial used up', 'warn'], trial: ['Free trial', ''],
};
const FILTERS = [
  ['all', 'All accounts', 'accounts'], ['active', 'Active Premium', 'active'], ['expired', 'Expired', 'expired'],
  ['paid', 'Paying customers', 'paid'], ['trial', 'Free trial', 'trial'], ['trial_over', 'Trial used up', 'trial_over'],
  ['unlimited', 'Unlimited', 'unlimited'], ['stopped', 'Stopped', 'stopped'],
  ['flagged', 'Flagged: shared device', 'flagged'],
];

function fmtDateTime(iso) {
  return new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtAgo(iso) {
  if (!iso) return 'never';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)} days ago`;
  return fmtDate(iso);
}
function fmtMoney(currency, amount) {
  const n = Number(amount) || 0;
  return currency === 'NGN' ? `₦${n.toLocaleString('en-NG', { maximumFractionDigits: 0 })}`
    : currency === 'USD' ? `$${n.toFixed(2)}` : `${n} ${currency}`;
}
function platformsLabel(p) {
  return String(p || '').split(',').filter(Boolean).map((x) => (x === 'android' ? 'Android' : x === 'windows' ? 'Windows' : x)).join(', ');
}
function promoText() {
  const n = Math.round(Number(admin.amount.value));
  const unit = admin.unit.value;
  return `${n} ${n === 1 ? unit.replace(/s$/, '') : unit}`;
}

function renderStats(t, revenue) {
  admin.stats.replaceChildren();
  for (const [key, label, field] of FILTERS) {
    const b = el('button', `stat${adminFilter === key ? ' active' : ''}`);
    b.type = 'button'; b.dataset.filter = key;
    b.append(el('b', '', String(t[field] ?? 0)), el('span', '', label));
    admin.stats.append(b);
  }
  admin.totals.textContent = `${t.accounts || 0} accounts · ${t.active || 0} with active Premium · ${t.expired || 0} expired · ` +
    `${t.trial || 0} on the free trial · ${t.seen_7d ?? 0} used the app in the last 7 days`;
  admin.money.replaceChildren();
  const cur = Object.keys(revenue || {});
  if (!cur.length) { admin.money.textContent = 'Money received (Live payments): none yet.'; return; }
  admin.money.append('Money received (Live payments): ');
  cur.forEach((c, i) => {
    const v = revenue[c];
    if (i) admin.money.append(' · ');
    admin.money.append(el('strong', '', fmtMoney(c, v.last_30_days)), ` in the last 30 days, `,
      el('strong', '', fmtMoney(c, v.all_time)), ` in total (${v.payments} payment${v.payments === 1 ? '' : 's'})`);
  });
}

async function loadAdmin() {
  const seq = ++adminLoadSeq;
  admin.error.textContent = '';
  const r = await window.api.adminList(admin.search.value, adminFilter);
  if (seq !== adminLoadSeq) return;                 // a newer search / filter is already loading
  if (!r.ok) { admin.error.textContent = r.error; return; }
  renderStats(r.totals || {}, r.revenue);
  admin.rows.replaceChildren();
  if (!r.accounts.length) {
    const tr = el('tr'); const td = el('td', 'empty-row', 'No accounts here.'); td.colSpan = 8; tr.append(td);
    admin.rows.append(tr); return;
  }
  for (const a of r.accounts) {
    const state = adminState(a);
    const tr = el('tr'); tr.dataset.email = a.email; tr.dataset.state = state;
    const email = el('td', 'email', a.email); email.title = `${a.email}\nJoined ${fmtDate(a.created_at)}`;
    const [label, cls] = STATE_TAG[state] || [state, ''];
    const st = el('td'); st.append(el('span', `tag ${cls}`, label));
    if (a.shared_device) {
      // Signed in on a computer or phone whose free trial another account used: no free downloads there.
      const flag = el('span', 'tag warn flag', 'Shared device');
      flag.title = `Uses a device first used by ${a.device_owner || 'a deleted account'}. No free downloads there: must pay.`;
      st.append(' ', flag);
    }
    const HOLD_TAG = {
      virtual: ['Virtual machine', 'Signed up on a virtual machine, emulator or rooted phone: no free downloads there, must pay.'],
      network: ['Connection limit', 'This internet connection already used its new-account free trials: no free downloads, must pay.'],
      update: ['Old app', 'Signed up on an app older than 0.1.3: no free downloads until they update, or pay.'],
    };
    if (HOLD_TAG[a.trial_hold]) {
      // No free trial for this new account (see SETUP-PAYMENTS.md, "Limits to know").
      const flag = el('span', 'tag warn flag', HOLD_TAG[a.trial_hold][0]);
      flag.title = HOLD_TAG[a.trial_hold][1];
      st.append(' ', flag);
    }
    const until = el('td', 'small', state === 'active' ? fmtDate(a.sub_expires_at)
      : state === 'expired' ? `ended ${fmtDate(a.sub_expires_at)}`
      : (state === 'stopped' && a.sub_expires_at) ? `paused (${fmtDate(a.sub_expires_at)})`
      : state === 'unlimited' || state === 'admin' ? 'no end date' : '—');
    const dev = el('td', 'small', `${a.devices}${a.platforms ? ` (${platformsLabel(a.platforms)})` : ''}`);
    const paid = el('td', 'small', String(a.paid_count ?? 0));
    if (a.last_paid_at) paid.title = `Last paid ${fmtDateTime(a.last_paid_at)}`;
    const seen = el('td', 'small', fmtAgo(a.last_seen));
    const acts = el('div', 'acts');
    const action = (text, act, extraCls) => {
      const b = el('button', `ghost ${extraCls || ''}`, text);
      b.dataset.email = a.email; b.dataset.action = act; b.dataset.state = state;
      acts.append(b);
    };
    if (state !== 'admin') {
      action('Give time', 'grant');
      if (state === 'active' || (state === 'stopped' && a.sub_expires_at && new Date(a.sub_expires_at) > new Date())) action('End Premium', 'end_premium', 'danger');
      action(a.unlimited ? 'Unlimited off' : 'Unlimited on', a.unlimited ? 'unlimited_off' : 'unlimited_on');
      action(a.suspended ? 'Continue' : 'Stop', a.suspended ? 'resume' : 'stop', a.suspended ? '' : 'danger');
      if (a.devices > 0) action('Free devices', 'release_devices');
      action('Set password', 'set_password');
    }
    const actTd = el('td'); actTd.append(acts);
    tr.append(email, st, until, el('td', 'small', `${a.free_used}/${FREE_LIMIT}`), dev, paid, seen, actTd);
    admin.rows.append(tr);
  }
}

async function loadPayments() {
  admin.payError.textContent = '';
  admin.health.replaceChildren(el('span', '', 'Checking payment setup…'));
  const r = await window.api.adminPayments();
  if (!r.ok) { admin.payError.textContent = r.error; admin.health.replaceChildren(); return; }
  const h = r.health;
  const parts = [];
  if (r.functionMissing) parts.push(['bad', 'Payment check is not uploaded yet: run "Swift Cipher - upload payment functions.cmd".']);
  else if (!h) parts.push(['bad', 'Could not check the payment setup.']);
  else {
    parts.push(h.mode === 'live' ? ['ok', 'Flutterwave: LIVE mode (real money)']
      : h.mode === 'test' ? ['warn', 'Flutterwave: TEST mode (test cards only, no real money). Switch to Live keys before customers pay.']
      : ['bad', 'Flutterwave secret key is missing in Supabase.']);
    parts.push(h.key_ok ? ['ok', 'Secret key accepted by Flutterwave'] : ['bad', 'Flutterwave did not accept the secret key']);
    parts.push(h.webhook_secret_set ? ['ok', 'Webhook secret hash set'] : ['bad', 'Webhook secret hash (FLW_SECRET_HASH) is not set']);
  }
  const w = r.lastWebhook;
  parts.push(w ? ['', `Last payment notice from Flutterwave: ${fmtDateTime(w.at)} (${w.result})`]
    : ['', 'No payment notice from Flutterwave received yet.']);
  const ar = r.autoRenew;
  if (!ar) parts.push(['warn', 'Auto-renew: run the database update to turn it on.']);
  else {
    parts.push(ar.timer && ar.url_set ? ['ok', 'Auto-renew timer is running (every 15 minutes)']
      : ['warn', 'Auto-renew timer is not set up: renewals happen only while the customer has the app open.']);
    parts.push(['', `Auto-renew: ${ar.cards} card(s) on, ${ar.paused} paused, ${ar.renewed_30d} renewed in the last 30 days`]);
  }
  admin.health.replaceChildren(...parts.map(([c, t]) => el('span', c, t)));

  admin.payRows.replaceChildren();
  if (!r.payments.length) {
    const tr = el('tr'); const td = el('td', 'empty-row', 'No payments yet.'); td.colSpan = 6; tr.append(td);
    admin.payRows.append(tr); return;
  }
  for (const p of r.payments) {
    const tr = el('tr'); tr.dataset.ref = p.tx_ref;
    const st = el('td');
    st.append(el('span', `tag ${p.status === 'paid' ? 'on' : p.status === 'failed' ? 'off' : ''}`,
      p.status === 'paid' ? 'Paid' : p.status === 'failed' ? 'Declined' : 'Waiting'));
    if (p.kind === 'renewal') st.append(' ', el('span', 'tag', 'Auto-renew'));
    tr.append(el('td', 'small', fmtDateTime(p.created_at)), el('td', 'email', p.email || '—'),
      el('td', 'small', fmtMoney(p.currency, p.amount) + (p.months > 1 ? ` · ${p.months === 12 ? '1 year' : `${p.months} months`}` : '')), st,
      el('td', 'small', p.paid_at ? fmtDateTime(p.paid_at) : '—'),
      el('td', 'small', p.live === false ? 'Test' : p.live === true ? 'Live' : '—'));
    admin.payRows.append(tr);
  }
}

function setAdminTab(tab) {
  adminTab = tab;
  $('admTabAccounts').classList.toggle('active', tab === 'accounts');
  $('admTabPayments').classList.toggle('active', tab === 'payments');
  $('admTabAccounts').setAttribute('aria-selected', String(tab === 'accounts'));
  $('admTabPayments').setAttribute('aria-selected', String(tab === 'payments'));
  $('admAccountsView').classList.toggle('hidden', tab !== 'accounts');
  $('admPaymentsView').classList.toggle('hidden', tab !== 'payments');
  if (tab === 'payments') loadPayments(); else loadAdmin();
}

admin.stats.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-filter]');
  if (!b) return;
  adminFilter = b.dataset.filter;
  if (adminTab !== 'accounts') setAdminTab('accounts'); else loadAdmin();
});
$('admTabAccounts').addEventListener('click', () => setAdminTab('accounts'));
$('admTabPayments').addEventListener('click', () => setAdminTab('payments'));
admin.unit.addEventListener('change', () => { admin.amount.max = String(UNIT_MAX[admin.unit.value]); });

admin.rows.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-action]');
  if (!b) return;
  const { email, action, state } = b.dataset;
  const amount = Math.round(Number(admin.amount.value));
  const unit = admin.unit.value;
  const words = {
    grant: `Approve ${email} with ${promoText()} of Premium?` +
      (state === 'active' ? ' It is added on top of the time they have left.' : '') +
      (state === 'stopped' ? ' This also lifts the Stop on their account.' : ''),
    end_premium: `End the Premium time of ${email} now? They go back to the payment window (their free downloads are not given back).`,
    unlimited_on: `Give ${email} unlimited downloads with no end date?`,
    unlimited_off: `Turn off unlimited downloads for ${email}?`,
    stop: `Stop Premium for ${email} now? Their remaining time is kept until you continue it.`,
    resume: `Continue Premium for ${email}?`,
    release_devices: `Free all devices of ${email}? Use this only to move a customer to a new computer or phone. (A device's free downloads are never given again, even to another email.)`,
  };
  if (action === 'grant' && !(amount >= 1 && amount <= UNIT_MAX[unit])) {
    admin.error.textContent = `Choose between 1 and ${UNIT_MAX[unit]} ${unit}.`; return;
  }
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
  const r = await window.api.adminUpdate(email, action, amount, unit);
  if (!r.ok) { admin.error.textContent = r.error; b.disabled = false; return; }
  renderAccount(r.account);
  const t = r.target || {};
  toast(action === 'grant' && t.sub_expires_at ? `${email}: Premium until ${fmtDate(t.sub_expires_at)}.` : `Updated ${email}.`);
  loadAdmin();
});

$('adminBtn').addEventListener('click', () => { admin.modal.classList.remove('hidden'); setAdminTab(adminTab); });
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
    // A computer whose free trial was used opens on "Sign in"; a new one on "Create account".
    deviceOwnerHint = r.deviceOwner || null;
    if (r.deviceOwner) showSignIn(`This computer's free downloads were already used by ${r.deviceOwner}. Sign in with that email, or create a new account and subscribe.`, 'in');
    else showSignIn('', 'up');
  }
  else if (!r.ok) toast(r.error);
  else {
    // Paid, but closed the app before Premium showed (or Flutterwave's notice was lost): check once now.
    let s = r.account.status;
    if (s && !s.subscribed && !s.suspended && !s.is_admin && (s.free_left === 0 || s.sub_expires_at)) {
      const c = await window.api.checkPayment();
      if (c.ok) { renderAccount(c.account); s = c.account.status; }
      if (c.ok && c.applied && s && s.subscribed) { toast(`Payment received. Premium is active until ${fmtDate(s.sub_expires_at)}.`); return; }
    }
    if (isExpired(s)) openPaywall(true);                      // opened the app after Premium ended
    else if (needsDevicePay(s)) openPaywall('device');        // another account used this computer's free trial
    else if (mustPay(s)) openPaywall(true);                   // free downloads used up: nothing works until paid
  }
}

// No Premium and no free downloads left: nothing can be downloaded until a payment is made.
function mustPay(s) {
  return !!(s && !s.subscribed && !s.suspended && !s.is_admin && !s.unlimited && s.free_left <= 0);
}

// Had Premium before, it has run out, and nothing else gives them downloads.
function isExpired(s) {
  return !!(s && s.sub_expires_at && !s.subscribed && !s.suspended && !s.is_admin && !s.unlimited);
}

// Signed in on a computer whose free downloads another account already used, without Premium.
function needsDevicePay(s) {
  return !!(s && s.device_trial_used && !s.subscribed && !s.suspended && !s.is_admin && !s.unlimited);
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
