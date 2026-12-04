const { contextBridge, ipcRenderer } = require('electron');

const channels = [
  'snapshot', 'connect-server', 'refresh-accounts', 'pair', 'name-phone', 'save-account-pin', 'save-account-note', 'set-monitoring', 'sync-now',
  'rematch', 'add-receipts', 'capture-receipt', 'save-receipt',
];
contextBridge.exposeInMainWorld('monitor', Object.fromEntries(
  channels.map(channel => [channel, value => ipcRenderer.invoke(channel, value)]),
));
