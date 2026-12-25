// Demo stand-in for the Swift Cipher main process, used only to film the real app window for the pitch video.
// The video page drives it through window.CF (see pitch.html).
(function () {
  // Timers longer than 1 s (toast auto-hide, status polling) would run on wall-clock time while frames are
  // captured slowly, so they are switched off; the video timeline hides things itself.
  const st = window.setTimeout, si = window.setInterval;
  window.setTimeout = (fn, ms, ...a) => (ms > 1000 ? 0 : st(fn, ms, ...a));
  window.setInterval = (fn, ms, ...a) => (ms > 1000 ? 0 : si(fn, ms, ...a));

  const T = (n) => `/video/thumbs/${n}.svg`;
  const date = '2026-12-24T10:24:00';
  const account = (freeLeft) => ({
    configured: true, signedIn: true, email: 'ada.okafor@example.com', freeLimit: 7,
    price: { currency: 'NGN', amount: 1499, label: '₦1,499' },
    status: { email: 'ada.okafor@example.com', free_limit: 7, free_used: 7 - freeLeft, free_left: freeLeft,
      subscribed: false, is_admin: false, unlimited: false, suspended: false, sub_expires_at: null },
  });
  const listeners = { progress: [], finished: [] };
  let infoResolve = null;

  window.CF = {
    account,
    info: {
      type: 'video', title: "Physics Made Easy: Newton's Laws of Motion (Full Class)", uploader: 'Learn With Tolu',
      duration: 2908, thumbnail: T('physics'), site: 'Youtube', url: 'https://youtu.be/xN3wtLaws01',
      heights: [2160, 1440, 1080, 720, 480, 360], hasVideo: true,
    },
    resolveInfo() { if (infoResolve) { infoResolve(window.CF.info); infoResolve = null; } },
    emit(type, data) { listeners[type].forEach((cb) => cb(data)); },
    history: [
      { id: 'h2', title: 'Morning Devotion (Full Audio)', kind: 'audio', quality: 'best', files: ['C:\\x\\a.mp3'],
        thumbnail: T('devotion'), site: 'Facebook', url: 'https://x', date: '2026-12-23T07:15:00' },
      { id: 'h1', title: 'Party Jollof in 20 Minutes: Easy Step-by-Step', kind: 'video', quality: 720, files: ['C:\\x\\b.mp4'],
        thumbnail: T('jollof'), site: 'Instagram', url: 'https://x', date: '2026-12-22T19:40:00' },
    ],
    freeLeft: 5,
  };

  const ok = async () => ({ ok: true });
  window.api = {
    getState: async () => ({ folder: 'C:\\Users\\Ada\\Downloads\\Swift Cipher', history: window.CF.history, version: '2026.12.20' }),
    readClipboard: async () => '',
    info: () => new Promise((r) => { infoResolve = r; }),
    download: async () => { window.CF.freeLeft -= 1; return { id: 'demo-1', account: account(window.CF.freeLeft) }; },
    cancel: ok, chooseFolder: ok, openFolder: ok, openFile: ok, showFile: ok, removeHistory: ok, clearHistory: ok,
    updateEngine: ok, openExternal: ok, signOut: ok, subscribe: ok, adminList: ok, adminUpdate: ok, adminSetPassword: ok,
    signUp: ok, signIn: ok, resetPassword: ok,
    accountState: async () => ({ ok: true, account: account(window.CF.freeLeft) }),
    refreshAccount: async () => ({ ok: true, account: account(window.CF.freeLeft) }),
    onProgress: (cb) => listeners.progress.push(cb),
    onFinished: (cb) => listeners.finished.push(cb),
    onEngine: () => {}, onFocus: () => {}, onPremiumEnded: () => {},
  };
})();
