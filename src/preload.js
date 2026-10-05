const { contextBridge, ipcRenderer } = require('electron');

const on = (ch) => (fn) => {
  const h = (_e, d) => fn(d);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  places: () => ipcRenderer.invoke('places'),
  pickFolders: () => ipcRenderer.invoke('pick-folders'),
  scanStart: (roots, opts) => ipcRenderer.invoke('scan-start', roots, opts),
  scanCancel: () => ipcRenderer.invoke('scan-cancel'),
  onScanProgress: on('scan-progress'),
  getSettings: () => ipcRenderer.invoke('settings-get'),
  setSettings: (patch) => ipcRenderer.invoke('settings-set', patch),
  aiModels: (key) => ipcRenderer.invoke('ai-models', key),
  aiAnalyze: (args) => ipcRenderer.invoke('ai-analyze', args),
  aiCancel: () => ipcRenderer.invoke('ai-cancel'),
  onAiProgress: on('ai-progress'),
  deleteItems: (args) => ipcRenderer.invoke('delete', args),
  onDeleteProgress: on('delete-progress'),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  exportCsv: (args) => ipcRenderer.invoke('export-csv', args),
});
