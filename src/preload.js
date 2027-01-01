// Safe bridge between the window (renderer) and the main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('get-state'),
  readClipboard: () => ipcRenderer.invoke('read-clipboard'),
  info: (url) => ipcRenderer.invoke('info', url),
  download: (opts) => ipcRenderer.invoke('download', opts),
  cancel: (id) => ipcRenderer.invoke('cancel', id),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  openFile: (f) => ipcRenderer.invoke('open-file', f),
  showFile: (f) => ipcRenderer.invoke('show-file', f),
  removeHistory: (id) => ipcRenderer.invoke('remove-history', id),
  clearHistory: () => ipcRenderer.invoke('clear-history'),
  updateEngine: () => ipcRenderer.invoke('update-engine'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  accountState: () => ipcRenderer.invoke('account-state'),
  signUp: (email, password) => ipcRenderer.invoke('account-sign-up', email, password),
  signIn: (email, password) => ipcRenderer.invoke('account-sign-in', email, password),
  resetPassword: (email, password) => ipcRenderer.invoke('account-reset-password', email, password),
  signOut: () => ipcRenderer.invoke('account-sign-out'),
  refreshAccount: () => ipcRenderer.invoke('account-refresh'),
  subscribe: (autoRenew, months) => ipcRenderer.invoke('account-subscribe', autoRenew === true, Number(months) || 1),
  setAutoRenew: (on) => ipcRenderer.invoke('account-auto-renew', on === true),
  checkPayment: () => ipcRenderer.invoke('account-check-payment'),
  adminList: (search, filter) => ipcRenderer.invoke('admin-list', search, filter),
  adminPayments: () => ipcRenderer.invoke('admin-payments'),
  adminUpdate: (email, action, amount, unit) => ipcRenderer.invoke('admin-update', email, action, amount, unit),
  adminSetPassword: (email, password) => ipcRenderer.invoke('admin-set-password', email, password),

  onProgress: (cb) => ipcRenderer.on('dl-progress', (_e, d) => cb(d)),
  onFinished: (cb) => ipcRenderer.on('dl-finished', (_e, d) => cb(d)),
  onEngine: (cb) => ipcRenderer.on('engine', (_e, d) => cb(d)),
  onFocus: (cb) => ipcRenderer.on('window-focus', () => cb()),
  onPremiumEnded: (cb) => ipcRenderer.on('premium-ended', (_e, d) => cb(d)),
});
