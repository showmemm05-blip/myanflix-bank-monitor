const { contextBridge, ipcRenderer } = require('electron');

const channels = [
  'snapshot', 'connect-server', 'refresh-accounts', 'pair', 'name-phone', 'set-monitoring', 'sync-now',
  'rematch', 'add-receipts', 'capture-receipt', 'save-receipt', 'preview-tap', 'start-taps', 'stop-taps',
];
contextBridge.exposeInMainWorld('monitor', Object.fromEntries(
  channels.map(channel => [channel, value => ipcRenderer.invoke(channel, value)]),
));
