// Preload for the hidden "pull the video out of the page" window only (never the app window).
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
}

try {
  if (contextBridge.executeInMainWorld) contextBridge.executeInMainWorld({ func: scHook });
  else webFrame.executeJavaScript(`(${scHook.toString()})()`);
} catch {
  try { webFrame.executeJavaScript(`(${scHook.toString()})()`); } catch {}
}
