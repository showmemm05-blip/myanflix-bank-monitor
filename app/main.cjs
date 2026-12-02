const { app, BrowserWindow, dialog, ipcMain, protocol, net, nativeImage, safeStorage, session } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Ledger } = require('./ledger.cjs');
const { Server, baseUrlOf } = require('./server.cjs');
const { flush } = require('./sync.cjs');
const { digest, manualFields, parseReceipt, ready, receiptMatches, keyFor } = require('./payments.cjs');
const phone = require('./phone.cjs');

const ORIGIN = 'bank-monitor://desktop';
const assets = new Set(['/index.html', '/styles.css', '/renderer.js']);
const TAP_INTERVAL = 5 * 60_000;
const RECEIPT_RETRY = 10_000;
const MAX_SCREENSHOT = 5 * 1024 * 1024;

protocol.registerSchemesAsPrivileged([
  { scheme: 'bank-monitor', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let window;
let ledger;
let phoneStatus = { phones: [], available: false, label: 'Checking USB' };
const seenPhones = new Map();
const phoneQueues = new Map();
const notificationReads = new Map();
const receiptChecks = new Map();
let monitoring = true;
let serverStatus = 'Connect to MyanFlix in Settings';
let accounts = [];
let accountRequest;
let activeSync = false;
let syncGeneration = 0;
let latestPreview;
const keepAwake = new Map();
const tapScheduled = new Set();
let receiptCache;
let token;

function withPhone(serial, operation) {
  const result = (phoneQueues.get(serial) ?? Promise.resolve()).then(operation);
  const queued = result.catch(() => {});
  phoneQueues.set(serial, queued);
  void queued.then(() => {
    if (phoneQueues.get(serial) === queued) phoneQueues.delete(serial);
  });
  return result;
}

function server() {
  const { baseUrl, monitorSerial } = ledger.state.settings;
  return new Server(baseUrl, monitorSerial, token);
}

async function refreshAccounts() {
  const generation = syncGeneration;
  if (accountRequest?.generation === generation) return accountRequest.promise;
  const request = { generation };
  request.promise = server().accounts().then(nextAccounts => {
    if (generation === syncGeneration) accounts = nextAccounts;
  }).finally(() => {
    if (accountRequest === request) accountRequest = undefined;
  });
  accountRequest = request;
  return request.promise;
}

function snapshot() {
  const { baseUrl, monitorSerial, pairings, phoneNames = {} } = ledger.state.settings;
  const rows = ledger.state.rows.map(({ evidence, key, conflictingKey, nextAttempt, attempts, ...row }) => ({
    ...row,
    phoneName: ledger.phoneNameFor(row.phoneSerial),
    hasEvidence: Boolean(evidence || row.evidenceUploaded),
  }));
  const devices = new Map(phoneStatus.phones.map(device => [device.serial, device]));
  const knownSerials = new Set([...pairings.map(pairing => pairing.phoneSerial), ...Object.keys(phoneNames), ...seenPhones.keys()]);
  for (const serial of knownSerials) {
    if (devices.has(serial)) continue;
    devices.set(serial, {
      serial,
      model: seenPhones.get(serial) ?? ledger.pairingFor(serial)?.model,
      state: phoneStatus.available ? 'disconnected' : 'unknown',
      label: phoneStatus.available ? 'USB disconnected' : phoneStatus.label,
    });
  }
  const phones = [...devices.values()].map(device => {
    const { label = 'Off', nextAt } = keepAwake.get(device.serial) ?? {};
    return {
      ...device, name: ledger.phoneNameFor(device.serial), pairing: ledger.pairingFor(device.serial), tap: { label, nextAt },
    };
  });
  return {
    baseUrl, monitorSerial, pairings, accounts, tokenSaved: Boolean(token),
    phones, usbStatus: phoneStatus.label, monitoring, serverStatus, syncing: activeSync, rows,
  };
}

function register(name, handler) {
  ipcMain.handle(name, (event, value) => {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== `${ORIGIN}/index.html`) {
      throw new Error('Request is outside the Bank Monitor window.');
    }
    return handler(value);
  });
}

function requireVisibleImage(buffer) {
  const image = nativeImage.createFromBuffer(buffer);
  const { width, height } = image.getSize();
  const pixels = image.toBitmap();
  if (width < 100 || height < 100 || pixels.length !== width * height * 4) {
    throw new Error('The phone did not provide a usable screen image.');
  }
  let darkest = 765;
  let brightest = 0;
  for (let y = Math.floor(height * 0.12); y < height * 0.88; y += 6) {
    for (let x = Math.floor(width * 0.08); x < width * 0.92; x += 6) {
      const offset = (y * width + x) * 4;
      const brightness = pixels[offset] + pixels[offset + 1] + pixels[offset + 2];
      darkest = Math.min(darkest, brightness);
      brightest = Math.max(brightest, brightness);
    }
  }
  if (brightest - darkest < 60) throw new Error('KPay’s screen image is blank or protected.');
}

function installHandlers() {
  register('snapshot', snapshot);
  register('name-phone', ({ phoneSerial, name }) => {
    if (!seenPhones.has(phoneSerial) && !ledger.pairingFor(phoneSerial) && !ledger.phoneNameFor(phoneSerial)) {
      throw new Error('Connect the phone by USB before naming it.');
    }
    ledger.setPhoneName(phoneSerial, name);
    return snapshot();
  });
  register('refresh-accounts', async () => {
    await refreshAccounts();
    return snapshot();
  });
  register('connect-server', async input => {
    const baseUrl = baseUrlOf(input.baseUrl);
    const entered = String(input.token ?? '').trim();
    const nextToken = entered || (baseUrl === ledger.state.settings.baseUrl ? token : undefined);
    if (!nextToken || nextToken.length < 32) throw new Error('Enter the Bank Monitor token from your MyanFlix server.');
    const settings = ledger.state.settings;
    if (baseUrl !== settings.baseUrl && ledger.state.rows.some(row => row.baseUrl === settings.baseUrl &&
        (row.status === 'queued' || row.status === 'needs-receipt' || row.detailsPending ||
         (row.evidence && !row.evidenceUploaded && row.screenshotWanted !== false)))) {
      throw new Error('Finish the existing queue before changing the API address.');
    }
    let tokenEncrypted = settings.tokenEncrypted;
    if (entered) {
      if ((process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') ||
          !await safeStorage.isAsyncEncryptionAvailable()) {
        throw new Error('Unlock your system credential store before saving the token.');
      }
      tokenEncrypted = (await safeStorage.encryptStringAsync(entered)).toString('base64');
    }
    const nextAccounts = await new Server(baseUrl, settings.monitorSerial, nextToken).accounts();
    ledger.updateSettings({
      baseUrl, tokenEncrypted,
      pairings: baseUrl !== settings.baseUrl ? [] : settings.pairings,
    });
    token = nextToken;
    accounts = nextAccounts;
    syncGeneration += 1;
    serverStatus = 'Connected';
    if (baseUrl !== settings.baseUrl) pauseAllTaps();
    void sync(true);
    return snapshot();
  });
  register('pair', ({ phoneSerial, paymentAccountId }) => withPhone(phoneSerial, async () => {
    const generation = syncGeneration;
    await refreshAccounts();
    const selected = accounts.find(row => row.id === paymentAccountId);
    if (!selected) throw new Error('Choose an active KPay receiving account from the server.');
    const current = await currentUsb(phoneSerial);
    if (generation !== syncGeneration) throw new Error('MyanFlix connection changed. Choose the receiving account again.');
    const currentSettings = ledger.state.settings;
    const prior = ledger.pairingFor(phoneSerial);
    ledger.pairAccount({
      phoneSerial, model: current.model, paymentAccountId: selected.id,
      baseUrl: currentSettings.baseUrl,
      accountLabel: [selected.subname, selected.accountName].filter(Boolean).join(' · ') || selected.type,
    });
    if (prior?.paymentAccountId !== selected.id) pauseTap(phoneSerial);
    void sync();
    return snapshot();
  }));
  register('set-monitoring', value => {
    monitoring = value === true;
    if (!monitoring) pauseAllTaps();
    return snapshot();
  });
  register('sync-now', async () => {
    await sync(true);
    return snapshot();
  });
  register('rematch', async id => {
    const row = ledger.state.rows.find(entry => entry.id === id);
    if (!row || !['stored', 'ambiguous'].includes(row.status)) throw new Error('Only stored payments awaiting a match can be checked again.');
    ledger.updateRows(new Map([[id, { detailsPending: true, nextAttempt: 0 }]]));
    await sync(true);
    return snapshot();
  });
  register('add-receipts', ({ phoneSerial, text: value }) => {
    const account = linkedAccount(phoneSerial);
    if (typeof value !== 'string' || value.length > 800_000) throw new Error('Paste up to 500 KPay receipts at a time.');
    const blocks = value.trim().split(/\r?\n[ \t]*\r?\n/);
    if (blocks.length > 500 || !value.trim()) throw new Error('Paste one or more receipts separated by blank lines.');
    const entries = blocks.map((text, index) => {
      const result = parseReceipt(text);
      if (!result?.incoming || result.multipleCodes || !ready(result)) {
        throw new Error(`Receipt ${index + 1} needs one incoming Txn ID, amount and bank time. No receipts were added.`);
      }
      const { incoming, multipleCodes, ...fields } = result;
      return { fields, source: 'Receipt text' };
    });
    ledger.addReceipts(account, entries);
    void sync();
    return snapshot();
  });
  register('capture-receipt', ({ id, phoneSerial }) => withPhone(phoneSerial, async () => {
    const account = linkedAccount(phoneSerial);
    if (id != null) {
      const row = ledger.state.rows.find(item => item.id === id);
      if (!row || (row.status !== 'needs-receipt' && (row.status !== 'rejected' || row.transactionId)) ||
          row.phoneSerial !== account.phoneSerial ||
          row.paymentAccountId !== account.paymentAccountId || row.baseUrl !== account.baseUrl) {
        throw new Error('Connect the phone and account from this payment alert.');
      }
    }
    await currentUsb(phoneSerial);
    const { fields, png } = await phone.captureReceipt(account.phoneSerial);
    if (png.length > MAX_SCREENSHOT) throw new Error('The phone image is too large to attach.');
    requireVisibleImage(png);
    receiptCache = { id: randomUUID(), account, paymentId: id, fields, png };
    return {
      id: receiptCache.id,
      fields,
      image: `data:image/png;base64,${png.toString('base64')}`,
    };
  }));
  register('save-receipt', input => {
    if (input.captureId) {
      if (!receiptCache || receiptCache.id !== input.captureId || receiptCache.paymentId !== input.id) {
        throw new Error('Capture the KPay receipt again.');
      }
      const { account, fields, png } = receiptCache;
      const pairing = linkedAccount(account.phoneSerial);
      if (pairing.paymentAccountId !== account.paymentAccountId || pairing.baseUrl !== account.baseUrl) {
        throw new Error('The phone’s receiving account changed. Read the receipt again.');
      }
      const evidence = digest(account.phoneSerial, fields.txCode, png.toString('base64'));
      ledger.saveEvidence(evidence, png);
      if (input.id) ledger.complete(input.id, fields, evidence);
      else ledger.addReceipts(account, [{ fields, source: 'Phone receipt', evidence }]);
      receiptCache = undefined;
    } else {
      if (!input.id) throw new Error('Choose a phone alert to complete.');
      ledger.complete(input.id, manualFields(input));
    }
    void sync();
    return snapshot();
  });
  register('preview-tap', phoneSerial => withPhone(phoneSerial, async () => {
    const account = linkedAccount(phoneSerial);
    const device = await currentUsb(phoneSerial);
    const { image, ...info } = await phone.previewHistory(phoneSerial);
    requireVisibleImage(Buffer.from(image.split(',')[1], 'base64'));
    latestPreview = {
      ...info, phoneSerial, account, transportId: device.transportId, id: randomUUID(), expiresAt: Date.now() + 120_000,
    };
    return { id: latestPreview.id, image, width: info.width, height: info.imageHeight };
  }));
  register('start-taps', async input => {
    if (!monitoring) throw new Error('Resume monitoring before enabling the five-minute tap.');
    const { phoneSerial } = input;
    const device = await currentUsb(phoneSerial);
    const preview = latestPreview;
    const account = ledger.pairingFor(phoneSerial);
    if (!monitoring || !preview || preview.id !== input.id || preview.phoneSerial !== phoneSerial ||
        preview.account.paymentAccountId !== account?.paymentAccountId ||
        preview.account.baseUrl !== account.baseUrl || preview.transportId !== device.transportId ||
        preview.expiresAt < Date.now()) throw new Error('Refresh the phone preview and choose a blank spot.');
    phone.checkPoint(preview, input.x, input.y);
    keepAwake.set(phoneSerial, {
      label: 'On', transportId: device.transportId, nextAt: Date.now() + TAP_INTERVAL,
      target: { signature: preview.signature, x: input.x, y: input.y },
    });
    latestPreview = undefined;
    return snapshot();
  });
  register('stop-taps', phoneSerial => { pauseTap(phoneSerial); return snapshot(); });
}

function linkedAccount(phoneSerial) {
  const account = ledger.pairingFor(phoneSerial);
  if (!account) throw new Error('Select a Samsung paired with a KPay receiving account.');
  return account;
}

async function currentUsb(serial) {
  const result = await phone.usbStatus();
  const device = result.phones.find(item => item.serial === serial);
  if (!device) throw new Error('Connect the selected Samsung phone by USB.');
  if (device.state !== 'device') throw new Error(device.label);
  return device;
}

function pauseTap(serial, label = 'Off') {
  if (latestPreview?.phoneSerial === serial) latestPreview = undefined;
  keepAwake.set(serial, { label });
}

function pauseAllTaps() {
  latestPreview = undefined;
  keepAwake.clear();
}

function connectedDevice(serial, transportId) {
  return phoneStatus.phones.find(item =>
    item.serial === serial && item.transportId === transportId && item.state === 'device');
}

async function readNotifications({ serial, transportId }) {
  const baseUrl = ledger.state.settings.baseUrl;
  const account = ledger.pairingFor(serial);
  try {
    const { events, hidden } = await phone.notifications(serial);
    const device = connectedDevice(serial, transportId);
    if (!device || !monitoring) return;
    const current = ledger.pairingFor(serial);
    if (baseUrl === ledger.state.settings.baseUrl &&
        (!account || account.paymentAccountId === current?.paymentAccountId)) {
      ledger.ingestAlerts(current ?? { phoneSerial: serial }, events);
    }
    device.label = hidden ? 'Some KPay alerts are hidden' : 'Reading KPay alerts over USB';
    device.listening = !hidden;
  } catch {
    const device = connectedDevice(serial, transportId);
    if (device) {
      device.label = 'Cannot read KPay alerts · retrying';
      device.listening = false;
    }
  } finally {
    if (notificationReads.get(serial) === transportId) notificationReads.delete(serial);
    void sync();
  }
}

function awaitsScreenshot(row, account) {
  return row.phoneSerial === account.phoneSerial && row.paymentAccountId === account.paymentAccountId &&
    row.baseUrl === account.baseUrl && row.source === 'Phone alert' && !row.conflictingKey &&
    (row.txCode || (row.amount && (row.occurredAt || row.postedAt))) &&
    !row.evidence && !row.evidenceUploaded && row.screenshotWanted !== false &&
    ['needs-receipt', 'queued', 'stored', 'matched', 'ambiguous'].includes(row.status);
}

function scheduleReceiptCapture({ serial, transportId }) {
  const check = receiptChecks.get(serial);
  const account = ledger.pairingFor(serial);
  if (check?.running || check?.retryAt > Date.now() || !account ||
      !ledger.state.rows.some(row => awaitsScreenshot(row, account))) return;
  receiptChecks.set(serial, { running: true });
  const samePhone = () => {
    const current = ledger.pairingFor(serial);
    return connectedDevice(serial, transportId) && current?.baseUrl === account.baseUrl &&
      current.paymentAccountId === account.paymentAccountId;
  };
  const shouldCapture = () => monitoring && samePhone() &&
    !(latestPreview?.phoneSerial === serial && latestPreview.expiresAt > Date.now());
  void withPhone(serial, async () => {
    let saved = false;
    let cursor = check?.cursor ?? 0;
    try {
      if (!shouldCapture()) return;
      const pending = ledger.state.rows.filter(row => awaitsScreenshot(row, account));
      if (!pending.length) return;
      cursor %= pending.length;
      const order = [...pending.slice(cursor), ...pending.slice(0, cursor)];
      const receipt = await phone.capturePendingReceipt(serial, order, shouldCapture, samePhone);
      if (!receipt || !shouldCapture()) return;
      const { id, fields, png } = receipt;
      const row = ledger.state.rows.find(item => item.id === id);
      if (!row || !awaitsScreenshot(row, account) || !receiptMatches(row, fields) || png.length > MAX_SCREENSHOT) return;
      const key = keyFor(account.paymentAccountId, fields.txCode);
      if (!row.txCode && ledger.state.rows.some(item => item.id !== id && item.baseUrl === account.baseUrl && item.key === key)) return;
      requireVisibleImage(png);
      const evidence = digest(serial, fields.txCode, png.toString('base64'));
      ledger.saveEvidence(evidence, png);
      if (row.status === 'needs-receipt') ledger.complete(id, fields, evidence);
      else ledger.addReceipts(account, [{ fields, evidence, source: 'Phone receipt' }]);
      saved = true;
    } catch {
      // Leave the payment in the existing queue while the correct receipt is unavailable.
    } finally {
      receiptChecks.set(serial, { retryAt: saved ? 0 : Date.now() + RECEIPT_RETRY, cursor: saved ? 0 : cursor + 1 });
      if (saved) void sync();
    }
  });
}

function scheduleTap({ serial, transportId }) {
  const tap = keepAwake.get(serial);
  if (!tap?.nextAt || tap.nextAt > Date.now() || tapScheduled.has(serial)) return;
  tapScheduled.add(serial);
  const readyToTap = () => monitoring && keepAwake.get(serial) === tap && Boolean(connectedDevice(serial, transportId));
  void withPhone(serial, async () => {
    try {
      if (!readyToTap()) return;
      await phone.tapHistory(serial, tap.target, readyToTap);
      if (readyToTap()) tap.nextAt = Date.now() + TAP_INTERVAL;
    } catch {
      if (keepAwake.get(serial) === tap) pauseTap(serial, 'Paused · check KPay history');
    } finally {
      tapScheduled.delete(serial);
    }
  });
}

async function checkPhones() {
  const previous = phoneStatus.phones;
  phoneStatus = await phone.usbStatus();
  for (const device of phoneStatus.phones) {
    device.model ??= seenPhones.get(device.serial) ?? ledger.pairingFor(device.serial)?.model;
    seenPhones.set(device.serial, device.model);
  }
  for (const [serial, tap] of keepAwake) {
    if (tap.target && !connectedDevice(serial, tap.transportId)) pauseTap(serial, 'Paused · USB disconnected');
  }
  if (!monitoring) return;
  for (const device of phoneStatus.phones.filter(item => item.state === 'device')) {
    const { serial, transportId } = device;
    const before = previous.find(item => item.serial === serial && item.transportId === transportId && item.state === 'device');
    if (before) {
      device.label = before.label;
      device.listening = before.listening;
    }
    if (notificationReads.get(serial) !== transportId) {
      notificationReads.set(serial, transportId);
      void readNotifications(device);
    }
    scheduleReceiptCapture(device);
    scheduleTap(device);
  }
}

async function sync(force = false) {
  if (activeSync || !token || (!force && !monitoring)) return;
  const baseUrl = ledger.state.settings.baseUrl;
  const rows = ledger.state.rows.filter(row => row.baseUrl === baseUrl && (
    row.status === 'queued' || row.detailsPending ||
    (row.evidence && row.screenshotWanted && !row.evidenceUploaded)
  ));
  if (!force && !rows.some(row => row.nextAttempt <= Date.now())) return;
  if (force && rows.length) ledger.updateRows(new Map(rows.map(row => [row.id, { nextAttempt: 0 }])));
  const generation = syncGeneration;
  activeSync = true;
  try {
    const client = server();
    if (force || !accounts.length) await refreshAccounts();
    if (generation !== syncGeneration) return;
    await flush(client, ledger);
    if (generation === syncGeneration) serverStatus = 'Connected';
  } catch (error) {
    if (generation === syncGeneration) serverStatus = error.message;
  } finally {
    activeSync = false;
  }
}

function openWindow() {
  window = new BrowserWindow({
    title: 'MyanFlix Bank Monitor',
    width: 1220, height: 800, minWidth: 820, minHeight: 580,
    backgroundColor: '#f5f7fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true,
      sandbox: true, nodeIntegration: false,
    },
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  void window.loadURL(`${ORIGIN}/index.html`);
}

async function launch() {
  ledger = new Ledger(app.getPath('userData'));
  const envApi = baseUrlOf(process.env.BANK_MONITOR_API_URL ?? 'http://localhost:3001/api');
  if (process.env.BANK_MONITOR_API_URL && ledger.state.rows.length === 0 &&
      !ledger.state.settings.pairings.length && !ledger.state.settings.tokenEncrypted) {
    ledger.updateSettings({ baseUrl: envApi });
  }
  token = ledger.state.settings.baseUrl === envApi ? process.env.BANK_MONITOR_TOKEN : undefined;
  const encrypted = ledger.state.settings.tokenEncrypted;
  if (!token && encrypted) {
    try {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
      token = decrypted.result;
    } catch {
      serverStatus = 'Unlock the system credential store or enter the token again';
    }
  }
  protocol.handle('bank-monitor', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'desktop' || !assets.has(url.pathname)) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(path.join(__dirname, url.pathname.slice(1))).href);
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  installHandlers();
  openWindow();
  void sync(true);
  async function tick() {
    try {
      await checkPhones();
    } finally {
      void sync();
      setTimeout(tick, phoneStatus.phones.length && monitoring ? 1_200 : 2_500).unref();
    }
  }
  void tick();
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox('Bank Monitor could not start', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
} else {
  app.quit();
}
