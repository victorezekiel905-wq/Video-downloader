// Preload for the hidden capture windows only (never the app window).
// Before the page's own scripts run, it notes the video data the page hands to its player:
//  - a whole video file given to the player as a Blob (URL.createObjectURL), and
//  - the pieces fed to the player through Media Source Extensions (SourceBuffer.appendBuffer).
// That is the original data the site sent, so it is saved at full quality without re-recording.
const { contextBridge, webFrame } = require('electron');

function scHook() {
  if (window.__sc) return;
  // urls: player address -> what it plays, so only the main video's data is used (not an ad's).
  const S = (window.__sc = { blobs: [], tracks: [], drm: false, bytes: 0, urls: new Map() });
  const LIMIT = 3e9; // stop keeping pieces past 3 GB
  try {
    const oc = URL.createObjectURL;
    URL.createObjectURL = function (o) {
      const u = oc.apply(this, arguments);
      try {
        if (o instanceof Blob && (/^(video|audio)\//i.test(o.type) || (!o.type && o.size > 512e3))) { S.blobs.push(o); S.urls.set(u, o); }
        else if (window.MediaSource && o instanceof window.MediaSource) S.urls.set(u, o);
      } catch {}
      return u;
    };
  } catch {}
  try {
    const MS = window.MediaSource;
    if (MS && window.SourceBuffer) {
      const add = MS.prototype.addSourceBuffer;
      MS.prototype.addSourceBuffer = function (mime) {
        const sb = add.apply(this, arguments);
        try { Object.defineProperty(sb, '__scT', { value: { mime: String(mime), parts: [], size: 0, ms: this } }); S.tracks.push(sb.__scT); } catch {}
        return sb;
      };
      const eos = MS.prototype.endOfStream;
      MS.prototype.endOfStream = function () { S.eos = true; return eos.apply(this, arguments); };
      const ap = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function (d) {
        try {
          const t = this.__scT;
          if (t && S.bytes < LIMIT && d) {
            const u = d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
            t.parts.push(u); t.size += u.length; S.bytes += u.length;
          }
        } catch {}
        return ap.apply(this, arguments);
      };
    }
  } catch {}
  try {
    const rk = navigator.requestMediaKeySystemAccess;
    if (rk) navigator.requestMediaKeySystemAccess = function () { S.drm = true; return rk.apply(this, arguments); };
  } catch {}

  // Stream lists (HLS .m3u8 / DASH .mpd) recognised by what they CONTAIN, not by their name: many sites
  // disguise them (".txt", ".dat", no extension, odd content types) so the player fetches them by script.
  // With the list's address the whole video downloads directly, many pieces at once, instead of playing it.
  S.manifests = [];
  const isList = (t) => typeof t === 'string' && (/^\s*#EXTM3U/.test(t) || /<MPD[\s>]/i.test(t.slice(0, 4000)));
  const note = (url, head) => {
    try {
      if (!isList(head)) return;
      const abs = new URL(url, location.href).href;
      if (/^https?:/i.test(abs) && !S.manifests.includes(abs)) S.manifests.push(abs);
    } catch {}
  };
  const textual = (ct) => !/^(video|audio|image|font)\//i.test(ct || '');
  try {
    const of = window.fetch;
    if (of) {
      window.fetch = function () {
        const p = of.apply(this, arguments);
        p.then((r) => {
          try {
            const len = Number(r.headers.get('content-length') || 0);
            if (!r.ok || !r.body || !textual(r.headers.get('content-type')) || len > 8e6) return;
            // Read only the start of the reply (a copy, so the page gets its data untouched).
            const rd = r.clone().body.getReader();
            rd.read().then(({ value }) => {
              try { rd.cancel(); } catch {}
              if (value) note(r.url, new TextDecoder().decode(value.subarray(0, 4096)));
            }).catch(() => {});
          } catch {}
        }, () => {});
        return p;
      };
    }
  } catch {}
  try {
    const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { try { this.__scU = u; } catch {} return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener('load', () => {
          try {
            if (this.status >= 400 || !textual(this.getResponseHeader('content-type'))) return;
            const url = this.responseURL || this.__scU;
            const rt = this.responseType;
            if (rt === '' || rt === 'text') note(url, String(this.responseText || '').slice(0, 4096));
            else if (rt === 'arraybuffer' && this.response) note(url, new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(4096, this.response.byteLength))));
          } catch {}
        });
      } catch {}
      return XS.apply(this, arguments);
    };
  } catch {}
}

try {
  if (contextBridge.executeInMainWorld) contextBridge.executeInMainWorld({ func: scHook });
  else webFrame.executeJavaScript(`(${scHook.toString()})()`);
} catch {
  try { webFrame.executeJavaScript(`(${scHook.toString()})()`); } catch {}
}
