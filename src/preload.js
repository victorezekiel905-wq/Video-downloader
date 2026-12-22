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

  onProgress: (cb) => ipcRenderer.on('dl-progress', (_e, d) => cb(d)),
  onFinished: (cb) => ipcRenderer.on('dl-finished', (_e, d) => cb(d)),
  onEngine: (cb) => ipcRenderer.on('engine', (_e, d) => cb(d)),
  onFocus: (cb) => ipcRenderer.on('window-focus', () => cb()),
});
