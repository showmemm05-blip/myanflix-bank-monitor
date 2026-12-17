const { app, BrowserWindow, dialog, ipcMain, protocol, net, nativeImage, safeStorage, session } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Ledger } = require('./ledger.cjs');
const { prepareOrRecoverPayout, reportPayoutCheckpoint } = require('./payout-attempt.cjs');

const { Server, baseUrlOf } = require('./server.cjs');
const { BATCH_SIZE, flush, refreshStatuses } = require('./sync.cjs');
const { digest, manualFields, parseReceipt, ready, receiptMatches, keyFor } = require('./payments.cjs');
const { depositBatch, retryDelay, RECOVERY_INTERVAL } = require('./deposit-history.cjs');
const { createDepositMonitor } = require('./deposit-performance.cjs');
const phone = require('./phone.cjs');

const ORIGIN = 'bank-monitor://desktop';
const assets = new Set(['/index.html', '/styles.css', '/renderer.js']);
const TAP_INTERVAL = 4 * 60_000;
const STATUS_REFRESH_INTERVAL = 15_000;
const MAX_SCREENSHOT = 5 * 1024 * 1024;
const PAYOUT_POLL_INTERVAL = 5_000;
const PAYOUT_RECEIPT_WINDOW = 30 * 60_000;
const WAITING_FOR_PIN = 'KBZPay is waiting for PIN entry on this phone';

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
let depositMonitor;
const payoutChecks = new Map();
let monitoring = true;
let serverStatus = 'Connect to MyanFlix in Settings';
let accounts = [];
let accountRequest;
let activeSync = false;
let syncGeneration = 0;
let monitoringGeneration = 0;
const pairingGenerations = new Map();
let nextStatusRefresh = 0;
let statusOffset = 0;
const keepAwake = new Map();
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
  request.promise = server()
    .accounts()
    .then(nextAccounts => {
      if (generation === syncGeneration) accounts = nextAccounts;
    })
    .finally(() => {
      if (accountRequest === request) accountRequest = undefined;
    });
  accountRequest = request;
  return request.promise;
}

function accountNoteOptions() {
  const { baseUrl, pairings } = ledger.state.settings;
  const options = new Map(
    pairings
      .filter(account => account.baseUrl === baseUrl)
      .map(account => [account.paymentAccountId, account.accountLabel]),
  );
  for (const account of accounts) {
    const label =
      [account.subname, account.accountName, account.accountNumber].filter(Boolean).join(' · ') || account.type;
    options.set(account.id, label);
  }
  return options;
}

function snapshot() {
  const { baseUrl, monitorSerial, pairings, phoneNames = {} } = ledger.state.settings;
  const noteAccounts = [...accountNoteOptions()].map(([paymentAccountId, label]) => ({
    paymentAccountId,
    label,
    notes: ledger.accountNote({ baseUrl, paymentAccountId }),
  }));
  const notesByAccount = new Map(noteAccounts.map(account => [account.paymentAccountId, account.notes]));
  const rows = ledger.state.rows.map(({ evidence, key, conflictingKey, nextAttempt, attempts, ...row }) => ({
    ...row,
    phoneName: ledger.phoneNameFor(row.phoneSerial),
    hasEvidence: Boolean(evidence || row.evidenceUploaded),
  }));
  const devices = new Map(phoneStatus.phones.map(device => [device.serial, device]));
  const knownSerials = new Set([
    ...pairings.map(pairing => pairing.phoneSerial),
    ...Object.keys(phoneNames),
    ...seenPhones.keys(),
  ]);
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
    const pairing = ledger.pairingFor(device.serial);
    const notes = pairing?.baseUrl === baseUrl ? notesByAccount.get(pairing.paymentAccountId) : undefined;
    const tap = monitoring && device.state === 'device' ? keepAwake.get(device.serial) : undefined;
    const receipt = receiptChecks.get(device.serial);
    const receiptStatus =
      monitoring && device.state === 'device' && receipt?.transportId === device.transportId
        ? receipt?.label
        : undefined;
    const payoutStatus = device.state === 'device' ? payoutChecks.get(device.serial)?.label : undefined;
    return {
      ...device,
      name: ledger.phoneNameFor(device.serial),
      pairing: pairing && { ...pairing, notes: notes ?? '' },
      pinSaved: Boolean(pairing && ledger.encryptedAccountPin(pairing)),
      tap: tap && { label: tap.label, nextAt: tap.nextAt },
      receiptStatus,
      payoutStatus,
    };
  });
  return {
    baseUrl,
    monitorSerial,
    pairings,
    accounts: accounts.map(account => ({ ...account, notes: notesByAccount.get(account.id) ?? '' })),
    noteAccounts,
    tokenSaved: Boolean(token),
    phones,
    usbStatus: phoneStatus.label,
    monitoring,
    serverStatus,
    syncing: activeSync,
    rows,
  };
}

function register(name, handler) {
  ipcMain.handle(name, (event, value) => {
    if (
      event.sender !== window?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== `${ORIGIN}/index.html`
    ) {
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
  register('save-account-pin', async ({ phoneSerial, paymentAccountId, baseUrl, pin }) => {
    const account = linkedAccount(phoneSerial);
    if (account.paymentAccountId !== paymentAccountId || account.baseUrl !== baseUrl) {
      throw new Error('The phone’s paired account changed. Reopen its PIN settings.');
    }
    if (pin === null) {
      ledger.setEncryptedAccountPin(account, undefined);
      return snapshot();
    }
    if (typeof pin !== 'string' || !/^\d{1,16}$/.test(pin)) throw new Error('Enter the PIN using digits only.');

    const prior = ledger.encryptedAccountPin(account);
    let encrypted;
    try {
      if (
        !(await safeStorage.isAsyncEncryptionAvailable()) ||
        (process.platform === 'linux' &&
          !/^(?:gnome_libsecret|kwallet[56]?)$/.test(safeStorage.getSelectedStorageBackend()))
      ) {
        throw new Error('Credential storage is unavailable.');
      }
      encrypted = (await safeStorage.encryptStringAsync(pin)).toString('base64');
    } catch {
      throw new Error('Unlock your computer’s credential store before saving the PIN.');
    }
    const current = ledger.pairingFor(phoneSerial);
    if (
      current?.paymentAccountId !== paymentAccountId ||
      current.baseUrl !== baseUrl ||
      ledger.encryptedAccountPin(account) !== prior
    ) {
      throw new Error('The PIN or paired account changed. Reopen its PIN settings.');
    }
    ledger.setEncryptedAccountPin(account, encrypted);
    return snapshot();
  });
  register('save-account-note', ({ baseUrl, paymentAccountId, notes }) => {
    if (baseUrl !== ledger.state.settings.baseUrl || !accountNoteOptions().has(paymentAccountId)) {
      throw new Error('Choose a bank account from the current MyanFlix connection.');
    }
    ledger.setAccountNote({ baseUrl, paymentAccountId }, notes);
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
    const generation = syncGeneration;
    if (
      baseUrl !== settings.baseUrl &&
      ledger.state.rows.some(
        row =>
          row.baseUrl === settings.baseUrl &&
          (row.status === 'queued' ||
            row.status === 'needs-receipt' ||
            row.detailsPending ||
            (row.evidence && !row.evidenceUploaded && row.screenshotWanted !== false)),
      )
    ) {
      throw new Error('Finish the existing queue before changing the API address.');
    }
    let tokenEncrypted = settings.tokenEncrypted;
    if (entered) {
      if (
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') ||
        !(await safeStorage.isAsyncEncryptionAvailable())
      ) {
        throw new Error('Unlock your system credential store before saving the token.');
      }
      tokenEncrypted = (await safeStorage.encryptStringAsync(entered)).toString('base64');
    }
    const nextAccounts = await new Server(baseUrl, settings.monitorSerial, nextToken).accounts();
    if (syncGeneration !== generation) throw new Error('The connection changed. Reopen Settings.');
    if (baseUrl !== settings.baseUrl && Object.values(ledger.state.payouts ?? {}).some(payout => payout.baseUrl === settings.baseUrl)) {
      throw new Error('Reconcile the pending payouts before changing the API address.');
    }
    ledger.updateSettings({
      baseUrl,
      tokenEncrypted,
      pairings: baseUrl !== settings.baseUrl ? [] : ledger.state.settings.pairings,
    });
    token = nextToken;
    accounts = nextAccounts;
    syncGeneration += 1;
    nextStatusRefresh = 0;
    statusOffset = 0;
    serverStatus = 'Connected';
    if (baseUrl !== settings.baseUrl) keepAwake.clear();
    void sync(true);
    return snapshot();
  });
  register('pair', ({ phoneSerial, paymentAccountId }) =>
    withPhone(phoneSerial, async () => {
      const generation = syncGeneration;
      await refreshAccounts();
      const selected = accounts.find(row => row.id === paymentAccountId);
      if (!selected) throw new Error('Choose an active KPay receiving account from the server.');
      const current = await currentUsb(phoneSerial);
      if (generation !== syncGeneration)
        throw new Error('MyanFlix connection changed. Choose the receiving account again.');
      const currentSettings = ledger.state.settings;
      const prior = ledger.pairingFor(phoneSerial);
      const pending = ledger.payoutFor(phoneSerial);
      if (pending && (pending.paymentAccountId !== selected.id || pending.baseUrl !== currentSettings.baseUrl)) {
        throw new Error('Reconcile the pending withdrawal before pairing this phone to another account.');
      }
      ledger.pairAccount({
        phoneSerial,
        model: current.model,
        paymentAccountId: selected.id,
        baseUrl: currentSettings.baseUrl,
        accountLabel: [selected.subname, selected.accountName].filter(Boolean).join(' · ') || selected.type,
      });
      if (prior?.paymentAccountId !== selected.id || prior.baseUrl !== currentSettings.baseUrl) {
        keepAwake.delete(phoneSerial);
        pairingGenerations.set(phoneSerial, (pairingGenerations.get(phoneSerial) ?? 0) + 1);
      }
      void sync();
      return snapshot();
    }),
  );
  register('set-monitoring', value => {
    if (monitoring !== (value === true)) monitoringGeneration++;
    monitoring = value === true;
    if (!monitoring) keepAwake.clear();
    return snapshot();
  });
  register('sync-now', async () => {
    await sync(true);
    return snapshot();
  });
  register('rematch', async id => {
    const row = ledger.state.rows.find(entry => entry.id === id);
    if (!row || !['stored', 'ambiguous'].includes(row.status))
      throw new Error('Only stored payments awaiting a match can be checked again.');
    ledger.updateRows(new Map([[id, { detailsPending: true, nextAttempt: 0 }]]));
    await sync(true);
    return snapshot();
  });
  register('add-receipts', ({ phoneSerial, text: value }) => {
    const account = linkedAccount(phoneSerial);
    if (typeof value !== 'string' || value.length > 800_000)
      throw new Error('Paste up to 500 KPay receipts at a time.');
    const blocks = value.trim().split(/\r?\n[ \t]*\r?\n/);
    if (blocks.length > 500 || !value.trim()) throw new Error('Paste one or more receipts separated by blank lines.');
    const entries = blocks.map((text, index) => {
      const result = parseReceipt(text);
      if (!result?.incoming || result.multipleCodes || !ready(result)) {
        throw new Error(
          `Receipt ${index + 1} needs one incoming Txn ID, amount and bank time. No receipts were added.`,
        );
      }
      const { incoming, multipleCodes, ...fields } = result;
      return { fields, source: 'Receipt text' };
    });
    ledger.addReceipts(account, entries);
    void sync();
    return snapshot();
  });
  register('capture-receipt', ({ id, phoneSerial }) =>
    withPhone(phoneSerial, async () => {
      const account = linkedAccount(phoneSerial);
      if (id != null) {
        const row = ledger.state.rows.find(item => item.id === id);
        if (
          !row ||
          (row.status !== 'needs-receipt' && (row.status !== 'rejected' || row.transactionId)) ||
          row.phoneSerial !== account.phoneSerial ||
          row.paymentAccountId !== account.paymentAccountId ||
          row.baseUrl !== account.baseUrl
        ) {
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
    }),
  );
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

function connectedDevice(serial, transportId) {
  return phoneStatus.phones.find(
    item => item.serial === serial && item.transportId === transportId && item.state === 'device',
  );
}

async function readNotifications({ serial, transportId }) {
  const baseUrl = ledger.state.settings.baseUrl;
  const account = ledger.pairingFor(serial);
  try {
    const detected = depositMonitor.notificationPoll();
    const { events, hidden } = await phone.notifications(serial);
    const device = connectedDevice(serial, transportId);
    if (!device || !monitoring) return;
    const current = ledger.pairingFor(serial);
    if (
      baseUrl === ledger.state.settings.baseUrl &&
      (!account || account.paymentAccountId === current?.paymentAccountId)
    ) {
      const added = ledger.ingestAlerts(current ?? { phoneSerial: serial }, events);
      if (added) {
        detected();
        scheduleReceiptCapture(device, true);
      }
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
  return (
    row.phoneSerial === account.phoneSerial &&
    row.paymentAccountId === account.paymentAccountId &&
    row.baseUrl === account.baseUrl &&
    row.source === 'Phone alert' &&
    !row.conflictingKey &&
    (row.txCode || (row.amount && row.occurredAt) || row.postedAt) &&
    !row.evidence &&
    !row.evidenceUploaded &&
    row.screenshotWanted !== false &&
    ['needs-receipt', 'queued', 'stored', 'matched', 'ambiguous'].includes(row.status)
  );
}

function payoutOwnsScreen(serial) {
  if (payoutChecks.get(serial)?.staging) return true;
  const payout = ledger.payoutFor(serial);
  return Boolean(payout && !payout.screenReleased && (
    payout.reportPending || payout.evidence || payout.readyAt + PAYOUT_RECEIPT_WINDOW > Date.now()
  ));
}

function scheduleReceiptCapture({ serial, transportId }, expedite = false) {
  const previous = receiptChecks.get(serial);
  const account = ledger.pairingFor(serial);
  if (!account) return;
  const check =
    previous &&
    previous.transportId === transportId &&
    previous.paymentAccountId === account.paymentAccountId &&
    previous.baseUrl === account.baseUrl
      ? previous
      : undefined;
  // A notification can arrive while an old History page is being read.
  // Yield before another gesture and re-plan as soon as the current read ends.
  if (expedite && check) check.incoming = true;
  if (check?.running || payoutOwnsScreen(serial)) return;
  const restart = expedite || check?.incoming;
  if (!restart && check?.retryAt > Date.now()) return;
  const pending = ledger.state.rows.filter(row => awaitsScreenshot(row, account));
  const scan = !restart && check ? check.scan : {};
  if (restart && check?.scan?.depth) scan.depth = check.scan.depth;
  if (!pending.length && !scan.depth) return;
  const batch = depositBatch(pending);
  if (scan.depth && !batch.recent && (check?.recent || !pending.length)) scan.returning = true;
  if (!batch.recent && !restart && !scan.depth && check?.recoverAt > Date.now()) return;
  const active = {
    running: true,
    transportId,
    paymentAccountId: account.paymentAccountId,
    baseUrl: account.baseUrl,
    chatBackIds: check?.chatBackIds,
    label: 'Checking KPay receipts',
  };
  receiptChecks.set(serial, active);
  const samePhone = () => {
    const current = ledger.pairingFor(serial);
    return (
      connectedDevice(serial, transportId) &&
      current?.baseUrl === account.baseUrl &&
      current.paymentAccountId === account.paymentAccountId
    );
  };
  const generation = monitoringGeneration;
  const shouldCapture = () =>
    monitoring && generation === monitoringGeneration && samePhone() && !payoutOwnsScreen(serial);
  const canNavigate = () => !active.incoming && shouldCapture();
  // Recheck the live ledger at the gesture, after any queued device work.
  // Keep one attempt per pending batch across retries and History resets.
  const claimChatBack = () => {
    if (!canNavigate() || receiptChecks.get(serial) !== active || scan.returning) return false;
    const eligible = new Set(batch.searchable.map(row => row.id));
    const waiting = ledger.state.rows.filter(row => awaitsScreenshot(row, account));
    if (!waiting.some(row => eligible.has(row.id) && !active.chatBackIds?.has(row.id))) return false;
    active.chatBackIds = new Set(waiting.map(row => row.id));
    return true;
  };
  const timing = depositMonitor.begin();
  void withPhone(serial, async () => {
    timing.queued();
    let recorded;
    let saved = false;
    let interrupted = false;
    scan.fastRetry = false;
    let label = 'Waiting for a matching KPay receipt';
    try {
      if (!canNavigate()) return;
      const receipt = await phone.capturePendingReceipt(
        serial,
        batch,
        shouldCapture,
        canNavigate,
        scan,
        claimChatBack,
        timing,
      );
      if (!receipt || !shouldCapture()) return;
      const { id, fields, png, historyVerified } = receipt;
      const row = ledger.state.rows.find(item => item.id === id);
      if (
        !row ||
        !awaitsScreenshot(row, account) ||
        !receiptMatches(row, fields, historyVerified) ||
        png.length > MAX_SCREENSHOT
      )
        return;
      const key = keyFor(account.paymentAccountId, fields.txCode);
      if (
        !row.txCode &&
        ledger.state.rows.some(item => item.id !== id && item.baseUrl === account.baseUrl && item.key === key)
      )
        return;
      const endSave = timing.start('save');
      requireVisibleImage(png);
      const evidence = digest(serial, fields.txCode, png.toString('base64'));
      ledger.saveEvidence(evidence, png);
      if (row.status === 'needs-receipt') ledger.complete(id, fields, evidence);
      else ledger.addReceipts(account, [{ fields, evidence, source: 'Phone receipt' }]);
      endSave();
      recorded = { detectedAt: row.capturedAt, postedAt: row.postedAt, evidence };
      saved = true;
    } catch (error) {
      interrupted = true;
      label = error instanceof phone.ReceiptScreenError ? error.message : 'Waiting for a readable KPay receipt';
    } finally {
      if (batch.recent || saved || !batch.historyOnly) {
        const result = saved ? 'saved' : interrupted ? 'error' : !canNavigate() ? 'interrupted' : 'waiting';
        timing.finish(result, recorded?.detectedAt, recorded?.postedAt, recorded?.evidence);
      }
      if (saved) void sync();
      if (receiptChecks.get(serial) !== active) return;
      const now = Date.now();
      const cooldown = retryDelay(batch, scan, saved, interrupted);
      receiptChecks.set(serial, {
        ...active,
        running: false,
        recent: batch.recent,
        scan: cooldown === RECOVERY_INTERVAL || (scan.returning && !scan.depth) ? {} : scan,
        retryAt: now + cooldown,
        // Give a burst of new deposits a quiet period before old recovery.
        recoverAt: batch.recent ? now + 60_000 : 0,
        label: saved ? 'Receipt captured' : label,
      });
      if (saved || active.incoming) {
        const device = samePhone() && connectedDevice(serial, transportId);
        if (monitoring && device) scheduleReceiptCapture(device);
      }
    }
  });
}

function scheduleTap({ serial, transportId }) {
  if (!ledger.pairingFor(serial)) return;
  const previous = keepAwake.get(serial);
  if (previous?.running || previous?.nextAt > Date.now()) return;
  const tap = { transportId, running: true, label: previous?.label ?? 'Checking screen' };
  keepAwake.set(serial, tap);
  const readyToTap = () => monitoring && !payoutOwnsScreen(serial) &&
    keepAwake.get(serial) === tap && Boolean(connectedDevice(serial, transportId));
  void withPhone(serial, async () => {
    try {
      if (!readyToTap()) return;
      tap.label = await phone.keepScreenAwake(serial, transportId, readyToTap);
    } catch (error) {
      tap.label =
        error instanceof phone.ReceiptScreenError && error.message.includes('locked or asleep')
          ? 'Unlock the phone to resume taps'
          : 'Waiting for a clear KPay screen';
    } finally {
      tap.running = false;
      tap.nextAt = Date.now() + TAP_INTERVAL;
    }
  });
}

function schedulePayout({ serial, transportId }) {
  const account = ledger.pairingFor(serial);

  if (!token || !account) return;
  let pending = ledger.payoutFor(serial);
  if (pending && (pending.baseUrl !== account.baseUrl || pending.paymentAccountId !== account.paymentAccountId)) {
    return;
  }
  const previous = payoutChecks.get(serial);
  const uniquelyPaired = () => !ledger.state.settings.pairings.some(other =>
    other.baseUrl === account.baseUrl && other.paymentAccountId === account.paymentAccountId && other.phoneSerial !== serial);
  if (!pending && !uniquelyPaired()) {
    payoutChecks.set(serial, { label: 'Pair this payout account with one phone before preparing a transfer' });
    return;
  }
  if (previous?.running || previous?.nextAt > Date.now()) return;
  const check = { label: previous?.label, running: true };
  payoutChecks.set(serial, check);
  const connection = syncGeneration;
  const monitoringSession = monitoringGeneration;
  const pairingSession = pairingGenerations.get(serial);
  const active = () => {
    const pairing = ledger.pairingFor(serial);
    return monitoring && monitoringGeneration === monitoringSession && syncGeneration === connection &&
      pairingGenerations.get(serial) === pairingSession && Boolean(connectedDevice(serial, transportId)) &&
      pairing?.paymentAccountId === account.paymentAccountId && pairing.baseUrl === account.baseUrl &&
      ledger.state.settings.baseUrl === account.baseUrl;
  };
  void (async () => {
    try {
      if (!active()) return;
      const api = server();
      pending = await prepareOrRecoverPayout({
        ledger, serial, account, api, active,
        needsSelection: () => { check.label = 'Several withdrawals await receipts · select the paid transfer in MyanFlix admin'; },
        stage: async (job, authorizeDispatch) => {
          const canSend = () => active() && uniquelyPaired();
          if (!canSend()) throw new phone.PayoutCheckError('The payout account pairing changed.');
          check.label = 'Checking a KBZPay payout';
          check.staging = true;
          let stage;
          try {
            const request = {
              ...job,
              accountLabel: account.accountLabel,
              paymentAccountId: account.paymentAccountId,
              phoneModel: account.model,
              hasAccountNotes: Boolean(ledger.accountNote(account)),
            };
            stage = await withPhone(serial, () => phone.stagePayout(serial, transportId, request, canSend, authorizeDispatch));
          } finally {
            check.staging = false;
          }
          if (stage?.pinPromptVisible) check.label = WAITING_FOR_PIN;
        },
      });
      if (!pending) return;
      let pinPromptVisible = false;
      const canHaveReceipt = !pending.reason || pending.dispatchIntent || pending.protocolVersion !== 2;
      if (canHaveReceipt && !pending.evidence && active()) {
        const result = await withPhone(serial, () =>
          phone.capturePayoutReceipt(serial, pending, active, PAYOUT_RECEIPT_WINDOW),
        ).catch(() => undefined);
        pinPromptVisible = result?.pinPromptVisible === true;
        if ((result?.needsReview || (result?.png && result.png.length > MAX_SCREENSHOT)) && !pending.receiptNeedsReview) {
          pending = { ...pending, receiptNeedsReview: true, receiptReviewPending: true };
          ledger.setPayout(serial, pending);
        }
        if (result?.png && result.png.length <= MAX_SCREENSHOT) {
          requireVisibleImage(result.png);
          const evidence = digest('payout', pending.id, result.txCode);
          ledger.saveEvidence(evidence, result.png);
          pending = {
            ...pending, evidence, txCode: result.txCode, occurredAt: result.occurredAt,
            receiptAmount: result.amount, receiptDevice: serial,
          };
          ledger.setPayout(serial, pending);
        }
      }
      if (pending.evidence && !pending.screenReleased && active()) {
        const idleScreen = await withPhone(serial, () =>
          phone.dismissPayoutReceipt(serial, transportId, pending, active),
        ).catch(() => undefined);
        if (idleScreen && active()) {
          // Evidence and the upload job are already on disk. The phone can
          // handle deposits even while the payout upload is waiting or retrying.
          pending = { ...pending, screenReleased: true };
          ledger.setPayout(serial, pending);
          scheduleReceiptCapture(connectedDevice(serial, transportId), true);
        }
      }
      const reportedReason = pending.reason;
      pending = await reportPayoutCheckpoint(api, ledger, serial, pending);
      if (!pending) {
        check.label = reportedReason || 'Payout already reconciled';
        return;
      }
      if (pending.evidence) {
        await api.savePayoutReceipt(
          pending.id,
          pending.txCode,
          ledger.evidenceFile(pending.evidence),
          pending.occurredAt,
          pending.receiptAmount,
          pending.receiptDevice,
        );
        check.label = 'Payout receipt saved';
        const resumed = !pending.screenReleased && active() && await withPhone(serial, () =>
          phone.dismissPayoutReceipt(serial, transportId, pending, active),
        ).catch(() => undefined);
        ledger.setPayout(serial, undefined);
        if (resumed && active()) {
          scheduleReceiptCapture(connectedDevice(serial, transportId), true);
        }
      } else {
        const receiptOverdue = pending.readyAt + PAYOUT_RECEIPT_WINDOW <= Date.now();
        if (receiptOverdue && !pending.receiptNeedsReview) {
          pending = { ...pending, receiptNeedsReview: true, receiptReviewPending: true };
          ledger.setPayout(serial, pending);
        }
        if (pending.receiptNeedsReview && !pending.receiptReviewPending) {
          const status = await api.payoutAttemptStatus(pending.paymentAccountId, pending.id);
          if (!status.job && ['BLOCKED', 'CLOSED', 'SETTLED', 'RECEIPT_SAVED'].includes(status.state)) {
            ledger.setPayout(serial, undefined);
            check.label = 'Payout reconciliation completed';
            return;
          }
        }
        if (pending.receiptReviewPending) {
          await api.flagPayoutReceiptForReview(pending.id);
          pending = { ...pending, receiptReviewPending: false };
          ledger.setPayout(serial, pending);
        }
        if (pinPromptVisible) check.label = WAITING_FOR_PIN;
        else if (pending.receiptNeedsReview || receiptOverdue) {
          check.label = 'KBZPay payout receipt needs review';
        } else check.label = 'Payout prepared · waiting for the KBZPay receipt';
        if (pending.expectedTxCode) check.label = 'Open the selected outgoing KBZPay receipt on this phone';
      }
    } catch (error) {
      if (error.status === 404 && !pending) return;
      if (error.status === 409 && pending?.evidence) {
        if (!pending.evidenceConflict) ledger.setPayout(serial, { ...pending, evidenceConflict: true });
        check.label = 'Receipt needs bank review · verify the full transaction ID in MyanFlix admin';
        return;
      }
      check.label = 'Payout check paused · check the MyanFlix connection';
    } finally {
      check.running = false;
      check.nextAt = Date.now() + PAYOUT_POLL_INTERVAL;
    }
  })();
}

async function checkPhones() {
  const previous = phoneStatus.phones;
  phoneStatus = await phone.usbStatus();
  for (const device of phoneStatus.phones) {
    device.model ??= seenPhones.get(device.serial) ?? ledger.pairingFor(device.serial)?.model;
    seenPhones.set(device.serial, device.model);
  }
  for (const [serial, tap] of keepAwake) {
    if (!connectedDevice(serial, tap.transportId)) keepAwake.delete(serial);
  }
  if (!monitoring) return;
  for (const device of phoneStatus.phones.filter(item => item.state === 'device')) {
    const { serial, transportId } = device;
    const before = previous.find(
      item => item.serial === serial && item.transportId === transportId && item.state === 'device',
    );
    if (before) {
      device.label = before.label;
      device.listening = before.listening;
    }
    if (notificationReads.get(serial) !== transportId) {
      notificationReads.set(serial, transportId);
      void readNotifications(device);
    }
    schedulePayout(device);
    if (!payoutOwnsScreen(serial)) {
      scheduleTap(device);
      scheduleReceiptCapture(device);
    }
  }
}

async function sync(force = false) {
  if (activeSync || !token || (!force && !monitoring)) return;
  const baseUrl = ledger.state.settings.baseUrl;
  const rows = ledger.state.rows.filter(
    row =>
      row.baseUrl === baseUrl &&
      (row.status === 'queued' ||
        row.detailsPending ||
        (row.evidence && row.screenshotWanted && !row.evidenceUploaded)),
  );
  const now = Date.now();
  const tracked =
    force || now >= nextStatusRefresh
      ? ledger.state.rows.filter(
          row =>
            row.baseUrl === baseUrl &&
            row.transactionId &&
            row.key &&
            ['stored', 'ambiguous', 'matched'].includes(row.status),
        )
      : [];
  if (!force && !tracked.length && !rows.some(row => row.nextAttempt <= now)) return;
  if (force && rows.length) ledger.updateRows(new Map(rows.map(row => [row.id, { nextAttempt: 0 }])));
  const generation = syncGeneration;
  activeSync = true;
  try {
    const client = server();
    if (force || !accounts.length) await refreshAccounts();
    if (generation !== syncGeneration) return;
    await flush(client, ledger, undefined, depositMonitor);
    if (generation === syncGeneration && tracked.length) {
      const start = statusOffset % tracked.length;
      const batch = tracked.slice(start, start + BATCH_SIZE);
      nextStatusRefresh = Date.now() + STATUS_REFRESH_INTERVAL;
      await refreshStatuses(client, ledger, batch);
      if (generation === syncGeneration) statusOffset = (start + batch.length) % tracked.length;
    }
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
    width: 1220,
    height: 800,
    minWidth: 820,
    minHeight: 580,
    backgroundColor: '#f5f7fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  void window.loadURL(`${ORIGIN}/index.html`);
}

async function launch() {
  ledger = new Ledger(app.getPath('userData'));
  depositMonitor = createDepositMonitor(app.getPath('userData'));

  const envApi = baseUrlOf(process.env.BANK_MONITOR_API_URL ?? 'http://localhost:3001/api');
  if (
    process.env.BANK_MONITOR_API_URL &&
    ledger.state.rows.length === 0 &&
    !ledger.state.settings.pairings.length &&
    !ledger.state.settings.tokenEncrypted
  ) {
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
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app
    .whenReady()
    .then(launch)
    .catch(error => {
      dialog.showErrorBox('Bank Monitor could not start', error.message);
      app.quit();
    });
  app.on('window-all-closed', () => app.quit());
} else {
  app.quit();
}
