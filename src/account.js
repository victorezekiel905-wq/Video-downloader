// Swift Cipher account: device fingerprint, email + password sign-in, free-download counter and
// subscription checks. All decisions are made by the server (Supabase), so reinstalling the
// app or editing local files can't reset the free downloads.

const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { app, safeStorage } = require('electron');
const INSTALLED = require('./installed');
const config = { ...require('./config') };

// Developer-only: point at a local test server (ignored in installed copies, even if the .exe is renamed).
if (!INSTALLED && process.env.SWIFTCIPHER_TEST_SERVER) {
  config.SUPABASE_URL = process.env.SWIFTCIPHER_TEST_SERVER;
  config.SUPABASE_ANON_KEY = 'sb_publishable_swiftcipher_test';   // behaves like a new-style key
}

const configured = !/YOUR-/.test(config.SUPABASE_URL + config.SUPABASE_ANON_KEY);

class AccountError extends Error {
  constructor(message, code, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

// ---------- device fingerprint ----------

function sha(s) { return crypto.createHash('sha256').update(`swiftcipher:${s}`).digest('hex'); }

function machineGuid() {
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { windowsHide: true }, (err, out) => {
        const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out || '');
        resolve(m ? m[1].toLowerCase() : null);
      });
  });
}

// The computer's main network card MAC address (skips virtual adapters: VPN, Hyper-V, VMs, WSL).
function primaryMac() {
  const skip = /virtual|vmware|vbox|hyper-v|vethernet|loopback|bluetooth|tap|tun|wsl|docker|npcap|zerotier|tailscale/i;
  const cards = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const a of addrs || []) {
      if (a.internal || !a.mac || a.mac === '00:00:00:00:00:00') continue;
      cards.push({ name, mac: a.mac.toUpperCase() });
    }
  }
  const preferred = cards.filter((c) => /ethernet|wi-?fi|wlan|wireless/i.test(c.name));
  const list = (preferred.length ? preferred : cards).sort((a, b) => a.name.localeCompare(b.name));
  return list.length ? list[0].mac : null;
}

// One look at the hardware (one PowerShell, ~1.5 s): the motherboard's SMBIOS UUID, the serial numbers of
// the system disk, BIOS and motherboard, and the maker/model names used to spot virtual machines.
const HW_SCRIPT = `$ErrorActionPreference='SilentlyContinue'
$cs=Get-CimInstance Win32_ComputerSystem; $p=Get-CimInstance Win32_ComputerSystemProduct
$b=Get-CimInstance Win32_BIOS; $bb=Get-CimInstance Win32_BaseBoard
$d=@(Get-CimInstance Win32_DiskDrive | Sort-Object Index | Select-Object -First 6)
$v=@(Get-CimInstance Win32_VideoController)
[pscustomobject]@{ uuid=[string]$p.UUID; vendor=[string]$p.Vendor; man=[string]$cs.Manufacturer; model=[string]$cs.Model
  bios=(@($b.Manufacturer,$b.SMBIOSBIOSVersion,$b.Version) -join ' '); biosSerial=[string]$b.SerialNumber
  board=(@($bb.Manufacturer,$bb.Product) -join ' '); boardSerial=[string]$bb.SerialNumber
  disks=@($d | ForEach-Object { @{ m=[string]$_.Model; t=[string]$_.MediaType; i=[string]$_.InterfaceType; s=[string]$_.SerialNumber } })
  video=@($v | ForEach-Object { [string]$_.Name }) } | ConvertTo-Json -Compress -Depth 4`;

function hardwareInfo() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HW_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 20000 }, (err, out) => {
        try { resolve(JSON.parse(String(out || '').trim()) || {}); } catch { resolve({}); }
      });
  });
}

// The SMBIOS UUID: burned into the hardware, so it survives reinstalling Windows, changing the MAC
// address and wiping the registry. Placeholder values some cheap motherboards ship with are ignored.
function cleanUuid(v) {
  const u = String(v || '').trim().toUpperCase();
  const bogus = !/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(u)
    || /^([0F-])+$/.test(u) || u === '03000200-0400-0500-0006-000700080009';
  return bogus ? null : u;
}

// A serial number, or null for the placeholders makers leave in ("To be filled by O.E.M.", "Default string", ...),
// which many different computers share.
function cleanSerial(v) {
  const s = String(v || '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (s.length < 5 || s.length > 100) return null;
  if (/^[\s0fFxX._-]+$/.test(s)) return null;
  if (/o\.?e\.?m|to be filled|default string|system serial|serial ?number|not (specified|applicable|available)|^none$|^n\/?a$|chassis|base ?board|invalid|^0123456789|^123456789|^1234567890|^abcdef/i.test(s)) return null;
  return s.toUpperCase();
}

// Signs of a virtual machine (VMware, VirtualBox, Hyper-V, QEMU/KVM, Xen, Parallels, cloud PCs).
// A real PC that merely HAS Hyper-V or VirtualBox installed is not one: only the computer's own
// maker/model/BIOS/disk/graphics names and its main network card are looked at.
const VM_NAMES = /vmware|virtualbox|\bvbox\b|qemu|\bkvm\b|\bxen\b|bochs|parallels|innotek|bhyve|virtual machine|hyper-v|amazon ec2|google compute engine|openstack|nutanix|virtio/i;
const VM_MACS = ['00:05:69', '00:0C:29', '00:1C:14', '00:50:56', '08:00:27', '0A:00:27', '00:15:5D', '52:54:00', '00:1C:42', '00:16:3E', '00:03:FF'];

function vmSigns(h, mac) {
  const signs = [];
  const look = [['maker', h.man], ['maker', h.vendor], ['model', h.model], ['bios', h.bios], ['board', h.board],
    ...(h.video || []).map((v) => ['graphics', v]), ...(h.disks || []).map((d) => ['disk', d && d.m])];
  for (const [what, v] of look) {
    const m = VM_NAMES.exec(String(v || ''));
    if (m && !signs.some((x) => x.startsWith(what))) signs.push(`${what}:${m[0].toLowerCase()}`);
  }
  if (mac && VM_MACS.includes(mac.slice(0, 8))) signs.push(`network card:${mac.slice(0, 8)}`);
  return signs.slice(0, 6);
}

async function getDevice() {
  const [guid, h] = await Promise.all([machineGuid(), hardwareInfo()]);
  const hw = cleanUuid(h.uuid);
  const mac = primaryMac();
  // The system disk: the first built-in disk (USB disks move between computers, so they don't count).
  const disk = (h.disks || []).find((d) => d && !/usb/i.test(d.i || '') && /fixed/i.test(d.t || '') && cleanSerial(d.s));
  const extra = [
    disk && sha(`disk:${cleanSerial(disk.s)}`),
    cleanSerial(h.biosSerial) && sha(`bios:${cleanSerial(h.biosSerial)}`),
    cleanSerial(h.boardSerial) && sha(`board:${cleanSerial(h.boardSerial)}`),
  ].filter(Boolean);
  const signs = vmSigns(h, mac);
  // The Windows machine ID is the anchor; the MAC address and the hardware IDs are registered too,
  // so the same computer is recognised if some of them change (or are faked).
  const anchor = guid || hw || mac || os.hostname();
  return {
    id: sha(`win:${anchor}`),
    macHash: mac ? sha(`mac:${mac}`) : null,
    hwHash: hw ? sha(`hw:${hw}`) : null,
    extra,
    check: { virtual: signs.length > 0, signs, v: 1 },
    label: `${os.hostname()} (Windows)`,
  };
}

// Only from a database older than 2026-12-30 (it refused a second email on a computer outright).
const takenMessage = (email) =>
  `This computer is already registered to ${email}, and its free downloads have been used by that account. ` +
  'Please sign in with that email. Using another email on this computer is not allowed.';

// ---------- account ----------

class Account {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'session.bin');
    this.session = null;
    this.device = null;
    this.status = null;
    this.configured = configured;
  }

  async init() {
    this.device = await getDevice();
    this.session = this.loadSession();
  }

  get signedIn() { return !!this.session?.refresh_token; }

  // Every status change is reported (main.js uses it to stop Premium downloads the moment Premium ends).
  get status() { return this._status; }
  set status(v) { this._status = v; if (this.onStatus) this.onStatus(v); }

  // Sessions are encrypted with Windows' per-user key (DPAPI) when available.
  loadSession() {
    try {
      const raw = fs.readFileSync(this.file);
      const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
      return JSON.parse(text);
    } catch { return null; }
  }

  saveSession(s) {
    // Time the token by this computer's own clock (expires_in), so a PC clock that is wrong
    // doesn't make a fresh token look expired, or an expired one look fresh.
    if (s && Number(s.expires_in) > 0) s = { ...s, expires_at: Math.floor(Date.now() / 1000) + Number(s.expires_in) };
    this.session = s;
    try {
      if (!s) { fs.rmSync(this.file, { force: true }); return; }
      const text = JSON.stringify(s);
      fs.writeFileSync(this.file, safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : text);
    } catch (e) { console.error(e); }
  }

  async request(p, { method = 'POST', body, auth = true, retried = false } = {}) {
    if (!configured) throw new AccountError('The Swift Cipher account server is not set up yet.', 'not_configured');
    const headers = { apikey: config.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' };
    if (auth) {
      await this.ensureFreshToken();
      headers.Authorization = `Bearer ${this.session.access_token}`;
    } else if (isJwt(config.SUPABASE_ANON_KEY)) {
      // Only the legacy "anon" key (a JWT) may also go in Authorization. New publishable keys
      // (sb_publishable_...) are rejected there, so before sign-in they go in apikey only.
      headers.Authorization = `Bearer ${config.SUPABASE_ANON_KEY}`;
    }
    let res;
    try {
      res = await fetch(config.SUPABASE_URL + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new AccountError("Can't reach the Swift Cipher server. Check your internet connection.", 'network');
    }
    const text = await res.text();
    let data, isJson = true;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; isJson = false; }
    // The server always answers in JSON. Anything else (e.g. a hotel/airport Wi-Fi login page) is not it.
    if (res.ok && !isJson) {
      throw new AccountError("Can't reach the Swift Cipher server. Check your internet connection.", 'network');
    }
    if (res.status === 401 && auth) {
      // The server turned the token down early: get a new one and try once more before signing out.
      if (!retried && this.session) {
        this.session = { ...this.session, expires_at: 0 };
        return this.request(p, { method, body, auth, retried: true });
      }
      this.saveSession(null);
      throw new AccountError('Your session has expired. Please sign in again.', 'signed_out');
    }
    if (!res.ok) {
      const msg = data?.msg || data?.message || data?.error_description || data?.error || `Server error (${res.status})`;
      // Supabase's machine-readable reason, e.g. "invalid_credentials" or "user_already_exists".
      const reason = data?.error_code || (typeof data?.code === 'string' ? data.code : undefined);
      throw new AccountError(String(msg), 'server', { status: res.status, reason });
    }
    return data;
  }

  ensureFreshToken() {
    if (!this.session) return Promise.reject(new AccountError('Please sign in first.', 'signed_out'));
    const expiresAt = (this.session.expires_at || 0) * 1000;
    if (expiresAt - Date.now() > 60_000) return Promise.resolve();
    // One renewal at a time: each refresh token works only once.
    if (!this._renewing) this._renewing = this.renewToken().finally(() => { this._renewing = null; });
    return this._renewing;
  }

  async renewToken() {
    const refreshToken = this.session?.refresh_token;
    if (!refreshToken) throw new AccountError('Please sign in first.', 'signed_out');
    let res;
    try {
      res = await fetch(`${config.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { apikey: config.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
    } catch {
      throw new AccountError("Can't reach the Swift Cipher server. Check your internet connection.", 'network');
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      // The sign-in itself is no longer valid (signed out elsewhere, or removed by the server).
      this.saveSession(null);
      throw new AccountError('Your session has expired. Please sign in again.', 'signed_out');
    }
    if (!res.ok) {
      // Server busy or down: keep the sign-in and let the user try again.
      throw new AccountError(`The Swift Cipher server is busy (${res.status}). Please try again in a moment.`, 'server', { status: res.status });
    }
    let session = null;
    try { session = await res.json(); } catch {}
    // Not a real answer from the server (e.g. a Wi-Fi login page): keep the sign-in, report a network problem.
    if (!session?.access_token || !session?.refresh_token) {
      throw new AccountError("Can't reach the Swift Cipher server. Check your internet connection.", 'network');
    }
    this.saveSession(session);
  }

  rpc(fn, args, auth = true) { return this.request(`/rest/v1/rpc/${fn}`, { body: args, auth }); }

  /**
   * Has this computer's free trial been used? Returns { registered, email (masked first account) }.
   * Another email can still sign in here, but the server gives it no free downloads on this
   * computer: it goes straight to the payment window.
   */
  ownerHint() {
    const base = { p_device_id: this.device.id, p_mac_hash: this.device.macHash, p_hw_hash: this.device.hwHash };
    return this.rpcCompat('device_owner_hint', { ...base, p_extra: this.device.extra }, base, false);
  }

  /** Ties this computer to the account, with its extra hardware IDs and virtual-machine check. */
  registerDevice() {
    const d = this.device;
    const base = { p_device_id: d.id, p_mac_hash: d.macHash, p_hw_hash: d.hwHash, p_platform: 'windows', p_label: d.label };
    return this.rpcCompat('register_device', { ...base, p_extra: d.extra, p_check: d.check }, base);
  }

  /** Calls with the new arguments; a server without the 2026-12-31 update doesn't know them (404), so then without. */
  async rpcCompat(fn, args, oldArgs, auth = true) {
    if (!this._oldServer) {
      try { return await this.rpc(fn, args, auth); } catch (e) {
        if (!(e.status === 404 && /PGRST202|function/i.test(`${e.reason} ${e.message}`))) throw e;
        this._oldServer = true;
      }
    }
    return this.rpc(fn, oldArgs, auth);
  }

  /** New account: email + password. No email code: the person is signed in straight away. */
  async signUp(email, password) {
    email = cleanEmail(email);
    checkNewPassword(password);
    let session;
    try {
      session = await this.request('/auth/v1/signup', { body: { email, password }, auth: false });
    } catch (e) {
      if (e.reason === 'user_already_exists' || /already (registered|exists)/i.test(e.message)) {
        throw new AccountError('This email already has a Swift Cipher account. Sign in instead.', 'email_taken');
      }
      throw authError(e);
    }
    // No session means "Confirm email" is still switched on in Supabase (see SETUP-PAYMENTS.md).
    if (!session?.access_token) throw new AccountError(NOT_OPEN, 'confirm_email_on');
    return this.finishSignIn(session);
  }

  /** Existing account: email + password. */
  async signIn(email, password) {
    email = cleanEmail(email);
    if (!password) throw new AccountError('Enter your password.', 'bad_password');
    let session;
    try {
      session = await this.request('/auth/v1/token?grant_type=password', { body: { email, password }, auth: false });
    } catch (e) {
      throw authError(e);
    }
    return this.finishSignIn(session);
  }

  /**
   * Forgotten password: sets a new one, but only on a computer that is registered to that
   * email (anywhere else, Swift Cipher support resets it from the admin panel).
   */
  async resetPassword(email, password) {
    email = cleanEmail(email);
    checkNewPassword(password);
    const r = await this.rpc('reset_password_on_device', { p_email: email, p_device_id: this.device.id, p_new_password: password }, false);
    if (!r?.ok) throw new AccountError(r?.message || 'Could not change the password.', r?.error || 'reset_failed');
    return this.signIn(email, password);
  }

  /** Keeps the sign-in and ties this computer to the account. */
  async finishSignIn(session) {
    this.saveSession(session);
    const r = await this.registerDevice();
    if (!r.ok) {
      await this.signOut();
      if (r.error === 'too_many_devices') throw new AccountError(r.message, 'too_many_devices');
      throw new AccountError(takenMessage(r.registered_email), 'device_taken', { registeredEmail: r.registered_email });
    }
    this.status = r;
    return r;
  }

  async refreshStatus() {
    if (!this.signedIn) { this.status = null; return null; }
    const r = await this.rpc('get_status', { p_device_id: this.device.id });
    if (!r.ok && r.error === 'device_not_registered') {
      // Re-bind (e.g. after the database was reset) — still refuses if another account owns it.
      const reg = await this.registerDevice();
      if (!reg.ok) {
        await this.signOut();
        if (reg.error === 'too_many_devices') throw new AccountError(reg.message, 'too_many_devices');
        throw new AccountError(takenMessage(reg.registered_email), 'device_taken');
      }
      this.status = reg;
      return reg;
    }
    this.status = r;
    return r;
  }

  /** Uses one download. Returns { ok, use_id } or { ok:false, error:'limit_reached' }. */
  async consume(kind, url, units = 1) {
    const r = await this.rpc('consume_use', { p_device_id: this.device.id, p_kind: kind, p_url: url, p_units: units });
    if (r.email) this.status = r;
    return r;
  }

  async refund(useId) {
    try {
      const r = await this.rpc('refund_use', { p_use_id: useId });
      // refund_use answers with the plain account status: keep this device's and auto-renew details.
      if (r.email) this.status = { ...this.status, ...r };
    } catch (e) { console.error('refund failed', e.message); }
  }

  /** The user's country from Windows' region setting (e.g. "NG"). Decides naira vs US dollars. */
  country() {
    try { return (app.getLocaleCountryCode() || '').toUpperCase(); } catch { return ''; }
  }

  /** { currency, amount, label } for this user, e.g. NGN 1499 "₦1,499" or USD 1.07 "$1.07". */
  price() {
    const currency = this.country() === 'NG' ? 'NGN' : 'USD';
    const prices = this.status?.prices || config.PRICES;
    const amount = Number(prices[currency] ?? config.PRICES[currency]);
    const label = currency === 'NGN'
      ? `₦${amount.toLocaleString('en-NG', { maximumFractionDigits: 0 })}`
      : `$${amount.toFixed(2)}`;
    return { currency, amount, label };
  }

  /**
   * Creates a Flutterwave checkout and returns its link. autoRenew: the customer ticked "Renew
   * automatically", so a card payment saves the card and Premium renews by itself every 30 days.
   */
  async createPayment(autoRenew = false, months = 1) {
    const plan = [1, 3, 6, 12].includes(Number(months)) ? Number(months) : 1;
    // A server that can't sell the plan answers with a message the customer can read.
    const r = await this.request('/functions/v1/create-payment', {
      body: { device_id: this.device.id, country: this.country(), auto_renew: autoRenew === true, months: plan },
    });
    if (!r?.link) throw new AccountError('Could not start the payment. Please try again.', 'payment');
    // An older payment server ignores the plan and would sell 1 month: don't open a checkout that
    // doesn't match what the customer picked.
    if ((Number(r.months) || 1) !== plan) {
      throw new AccountError('Longer plans are not available yet. Please choose 1 month.', 'plans_not_ready');
    }
    return r.link;
  }

  /** Turns auto-renew off (the saved card is deleted) or back on. */
  async setAutoRenew(on) {
    let r;
    try {
      r = await this.rpc('set_auto_renew', { p_device_id: this.device.id, p_on: !!on });
    } catch (e) {
      if (e.status === 404) throw new AccountError('Auto-renew is not available yet. Please try again later.', 'not_ready');
      throw e;
    }
    if (r.email) this.status = r;
    if (!r.ok) throw new AccountError(r.message || 'Could not change auto-renew. Please try again.', r.error || 'auto_renew');
    return r;
  }

  /**
   * "I have paid": the server asks Flutterwave directly about this account's recent checkouts (in case
   * Flutterwave's notice was slow or lost) and turns Premium on for any that really succeeded.
   * For admins it also returns { health } (Test/Live mode, key accepted, webhook secret set).
   */
  async checkPayments() {
    try {
      return await this.request('/functions/v1/check-payment', { body: {} });
    } catch (e) {
      if (e.status === 404) return { ok: false, missing: true };   // function not uploaded yet
      throw e;
    }
  }

  // ---------- admin (the server refuses these for non-admins) ----------

  get isAdmin() { return !!this.status?.is_admin; }

  /** filter: all | active | expired | trial | trial_over | unlimited | stopped | paid | admins */
  adminList(search, filter) {
    return this.rpc('admin_list_accounts', {
      p_search: String(search || '').trim().slice(0, 100), p_limit: 500, p_filter: String(filter || 'all'),
    });
  }

  adminPayments() {
    return this.rpc('admin_list_payments', { p_limit: 100 });
  }

  /** Gives a customer a new password (they forgot it and can't use their registered device). */
  async adminSetPassword(email, password) {
    checkNewPassword(password);
    const r = await this.rpc('admin_set_password', { p_email: String(email || '').trim().toLowerCase(), p_new_password: password });
    if (!r.ok) throw new AccountError(r.message || 'Could not set that password.', r.error || 'admin');
    return r;
  }

  /** amount + unit (days | weeks | months | years) are used by 'grant' (promo / approval time). */
  async adminUpdate(email, action, amount, unit) {
    const allowed = ['grant', 'grant_days', 'end_premium', 'unlimited_on', 'unlimited_off', 'stop', 'resume', 'release_devices'];
    if (!allowed.includes(action)) throw new AccountError('Unknown action.', 'bad_action');
    const units = ['days', 'weeks', 'months', 'years'];
    const r = await this.rpc('admin_update_account', {
      p_email: email, p_action: action, p_days: Math.round(Number(amount)) || 30,
      p_unit: units.includes(unit) ? unit : 'days',
    });
    if (!r.ok) throw new AccountError(r.message || 'Could not update that account.', r.error || 'admin');
    return r;
  }

  async signOut() {
    try { if (this.session) await this.request('/auth/v1/logout', { body: {} }); } catch {}
    this.saveSession(null);
    this.status = null;
  }

  publicState() {
    return {
      configured,
      signedIn: this.signedIn,
      email: this.session?.user?.email || this.status?.email || '',
      status: this.status,
      price: this.price(),
      freeLimit: config.FREE_DOWNLOADS,
    };
  }
}

const NOT_OPEN = 'Sign-up is not open yet. Please try again later or contact Swift Cipher support.';
const MIN_PASSWORD = 6;   // Supabase's default minimum

function cleanEmail(email) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AccountError('Enter a valid email address.', 'bad_email');
  return email;
}

function checkNewPassword(password) {
  if (String(password || '').length < MIN_PASSWORD) {
    throw new AccountError(`Choose a password with at least ${MIN_PASSWORD} characters.`, 'weak_password');
  }
}

/** Plain-language messages for Supabase sign-in / sign-up errors. */
function authError(e) {
  if (e.code !== 'server') return e;                       // network problems keep their own message
  if (e.reason === 'invalid_credentials' || /invalid login credentials/i.test(e.message)) {
    return new AccountError('Wrong email or password.', 'bad_login');
  }
  if (e.reason === 'email_not_confirmed' || /not confirmed/i.test(e.message)) return new AccountError(NOT_OPEN, 'confirm_email_on');
  if (e.reason === 'signup_disabled' || /signups not allowed/i.test(e.message)) return new AccountError(NOT_OPEN, 'signup_disabled');
  if (e.reason === 'weak_password' || /password should/i.test(e.message)) return new AccountError(e.message, 'weak_password');
  if (e.reason === 'email_address_invalid' || /email address .* is invalid/i.test(e.message)) {
    return new AccountError("That email address isn't accepted. Please use your real email address.", 'bad_email');
  }
  if (e.status === 429) return new AccountError('Too many attempts. Please wait a few minutes and try again.', 'rate_limited');
  return e;
}

function isJwt(key) {
  return /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(String(key || ''));
}

module.exports = { Account, AccountError, getDevice, vmSigns, cleanSerial };
