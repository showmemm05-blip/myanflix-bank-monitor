const path = require('node:path');
const { app, nativeImage } = require('electron');
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { SaxesParser } = require('saxes');
const { planDepositHistory } = require('./deposit-history.cjs');
const { historyRefresh, historyRegion, receiptRegion, stableRegion } = require('./deposit-screen.cjs');
const { digest, parseReceipt, ready, receiptMatches, historyTime } = require('./payments.cjs');
const { KPAY, parseNotifications } = require('./notifications.cjs');
const { Ledger } = require('./ledger.cjs');
const exec = promisify(execFile);
const HISTORY = /^(?:transaction history|transactions|history|ငွေလွှဲမှတ်တမ်း|ငွေစာရင်းမှတ်တမ်း|မှတ်တမ်း)$/iu;
const SENSITIVE =
  /\b(?:otp|pin|password|passcode|confirm|verify|log\s*in|sign\s*in|unlock)\b|dialog|popup|edittext|permission|စကားဝှက်|အတည်ပြု/iu;
const DIRECTORY = '/data/local/tmp/myanflix-bank-screen.xml';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const HISTORY_FIELDS = new Set(['tv_trans_type', 'tv_trans_time', 'tv_money']);
const HOME_ACTIVITY = '.MainActivityNew';
const HISTORY_ACTIVITY = '.RecordActivity';
const RECEIPT_ACTIVITY = '.HistoryDetailActivity';
const TRANSFER_ACTIVITY = '.TransferActivity';
const TRANSFER_FORM_ACTIVITY = '.TransferScanActivity';
const CHECKOUT_ACTIVITY = '.CheckOutActivity';
const PAYOUT_RESULT_ACTIVITY = '.PaymentResultSaveReceiptActivity';

class ReceiptScreenError extends Error {}

function program() {
  const executable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    process.env.BANK_MONITOR_ADB,
    ...[
      process.env.ANDROID_HOME,
      process.env.ANDROID_SDK_ROOT,
      path.join(os.homedir(), 'Library/Android/sdk'),
      path.join(os.homedir(), '.local/share/myanflix-android'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk'),
    ]
      .filter(Boolean)
      .map(dir => path.join(dir, 'platform-tools', executable)),
    '/opt/homebrew/bin/adb',
  ];
  return candidates.find(file => file && fs.existsSync(file)) ?? executable;
}

async function adb(args, options) {
  const { stdout } = await exec(program(), args, {
    timeout: 14_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    ...options,
  });
  return stdout;
}

function parseUsbPhones(output) {
  const devices = new Map();
  for (const line of output.split(/\r?\n/)) {
    const [serial, state, ...details] = line.trim().split(/\s+/);
    if (!/^[a-z0-9_.-]{1,64}$/i.test(serial) || !details.some(field => field.startsWith('usb:'))) continue;
    const transportId = details.find(field => /^transport_id:\d+$/.test(field))?.split(':')[1];
    if (!transportId) continue;
    const model = details
      .find(field => field.startsWith('model:'))
      ?.slice(6)
      .replaceAll('_', ' ');
    devices.set(serial, {
      serial,
      transportId,
      model,
      state,
      label:
        state === 'device'
          ? 'USB connected'
          : state === 'unauthorized'
            ? 'Allow USB debugging on the phone'
            : 'Phone is offline',
    });
  }
  return [...devices.values()];
}

async function usbStatus() {
  try {
    const phones = parseUsbPhones(await adb(['devices', '-l'], { timeout: 5_000 }));
    return { phones, available: true, label: 'Connect a Samsung phone by USB' };
  } catch (error) {
    return {
      phones: [],
      available: false,
      label: error.code === 'ENOENT' ? 'Android Platform Tools required' : 'Cannot check USB phones · retrying',
    };
  }
}

const onPhone = (serial, ...args) => adb(['-s', serial, ...args]);

async function notifications(serial) {
  const output = await adb(['-s', serial, 'shell', 'dumpsys', 'notification', '--noredact', '--package', KPAY], {
    timeout: 5_000,
  });
  return parseNotifications(output);
}

function screenUnlocked(power, trust, window) {
  const current = trust.split(/\r?\n/).find(line => /\(current\)/i.test(line));
  return (
    screenAwake(power) &&
    /\bdeviceLocked\s*[:=]\s*(?:0|false)\b/i.test(current ?? '') &&
    !/\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard)\s*[:=]\s*true\b/i.test(window)
  );
}

function screenAwake(power) {
  return /\bmWakefulness\s*[:=]\s*Awake\b/i.test(power);
}

async function unlockedFocus(serial, allowTransition = false) {
  const [window, power, trust] = await Promise.all([
    onPhone(serial, 'shell', 'dumpsys', 'window'),
    onPhone(serial, 'shell', 'dumpsys', 'power'),
    onPhone(serial, 'shell', 'dumpsys', 'trust'),
  ]);
  if (!screenUnlocked(power, trust, window)) {
    throw new ReceiptScreenError('Receipt capture paused · phone locked or asleep');
  }
  const focus = window.match(/mCurrentFocus\s*=\s*Window\{[^\n]*?\bu\d+\s+([^}\s]+)/)?.[1];
  if (!focus && !allowTransition) throw new ReceiptScreenError('Waiting for the phone screen');
  return focus;
}

async function waitForKPayScreen(serial, expected, shouldCapture) {
  for (let attempt = 0; attempt < 8 && shouldCapture(); attempt++) {
    const focus = await unlockedFocus(serial, true);
    if (focus?.startsWith(KPAY + '/') && expected.some(activity => focus.endsWith(activity))) return focus;
    await delay(180);
  }
}

async function assertKPayVisible(serial) {
  const focus = await unlockedFocus(serial);
  if (!focus.startsWith(KPAY + '/')) {
    throw new Error('Unlock the phone and keep KPay in the foreground.');
  }
  return focus;
}

function screenNodes(xml) {
  const nodes = [];
  const parents = new Map();
  const stack = [];
  const parser = new SaxesParser();
  parser.on('opentag', tag => {
    if (tag.name === 'node') {
      const node = tag.attributes;
      nodes.push(node);
      parents.set(node, stack.at(-1));
      stack.push(node);
    }
  });
  parser.on('closetag', tag => {
    if (tag.name === 'node') stack.pop();
  });
  parser.write(xml.trim()).close();
  if (!nodes.length || !nodes.some(node => node.package === KPAY)) {
    throw new Error('KPay screen content is unavailable.');
  }
  return { nodes: nodes.filter(node => node.package === KPAY), parents, allNodes: nodes };
}

function bounds(node) {
  const match = node.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  return match ? match.slice(1).map(Number) : null;
}

function nodeText(node) {
  return [node.text, node['content-desc']].filter(Boolean);
}

function hasHistoryHeading(nodes, height) {
  return nodes.some(
    node => bounds(node)?.[1] < height * 0.24 && nodeText(node).some(line => HISTORY.test(line.trim())),
  );
}

function inspectKPayScreen(xml) {
  const { nodes, parents, allNodes } = screenNodes(xml);
  const rects = nodes.map(bounds).filter(Boolean);
  const width = Math.max(0, ...rects.map(rect => rect[2]));
  const height = Math.max(0, ...rects.map(rect => rect[3]));
  if (
    !width ||
    !height ||
    !hasHistoryHeading(nodes, height) ||
    nodes.some(
      node =>
        node.password === 'true' ||
        [node.class, node['resource-id'], ...nodeText(node)].some(value => SENSITIVE.test(value ?? '')),
    )
  ) {
    throw new Error('Waiting for a clear KPay screen');
  }
  const interactive = allNodes.filter(
    node =>
      (node.package && node.package !== KPAY) ||
      ['clickable', 'long-clickable', 'checkable'].some(field => node[field] === 'true') ||
      /WebView|Button/i.test(node.class ?? ''),
  );
  const controls = interactive.map(node => bounds(node));
  if (controls.some(rect => !rect)) throw new Error('A KPay control could not be located.');
  return { width, height, controls, nodes, parents };
}

function blankPoint({ width, height, controls }) {
  const margin = 24;
  const header = Math.max(margin * 2, Math.round(height * 0.07));
  for (const y of [header, Math.round(height * 0.12), Math.round(height * 0.52), Math.round(height * 0.86)]) {
    for (const fraction of [0.5, 0.32, 0.68, 0.2, 0.8]) {
      const x = Math.round(width * fraction);
      if (
        x >= margin &&
        y >= margin &&
        x < width - margin &&
        y < height - margin &&
        !controls.some(
          ([left, top, right, bottom]) =>
            x >= left - margin && x <= right + margin && y >= top - margin && y <= bottom + margin,
        )
      )
        return { x, y };
    }
  }
}

async function hierarchy(serial) {
  const focus = await assertKPayVisible(serial);
  try {
    await onPhone(serial, 'shell', 'uiautomator', 'dump', DIRECTORY);
    const xml = await onPhone(serial, 'exec-out', 'cat', DIRECTORY);
    if ((await assertKPayVisible(serial)) !== focus) throw new Error('KPay changed screens.');
    return { xml, focus };
  } finally {
    await onPhone(serial, 'shell', 'rm', '-f', DIRECTORY).catch(() => {});
  }
}

async function screenshot(serial) {
  const png = await adb(['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.length < 1024) {
    throw new Error('The phone did not provide a screen image.');
  }
  return png;
}

async function recognizeHomeLabel(png, mode, regions = []) {
  const recognition = exec(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', path.join(__dirname, 'kpay-history-vision.js'), mode, ...regions],
    { timeout: 12_000 },
  );
  recognition.child.stdin.on('error', () => {});
  recognition.child.stdin.end(png);
  const { stdout } = await recognition;
  if (!stdout.trim()) return;
  const { x, y, amount } = JSON.parse(stdout);
  if (mode === 'wallet-fields') return amount;
  const point = Number.isFinite(x) && Number.isFinite(y)
    ? { x: Math.round(x * png.readUInt32BE(16)), y: Math.round(y * png.readUInt32BE(20)) }
    : undefined;
  return mode === 'wallet-home' ? { balance: kyatMinor(amount), transfer: point } : point;
}

function walletRegions(hierarchy, width, height) {
  const parents = [];
  const values = new Map();
  for (const line of hierarchy.split('\n')) {
    const view = /^( +)\S+\{\S+\s+(\S+)\s+\S+\s+(-?\d+),(-?\d+)-(-?\d+),(-?\d+)[\s}]/.exec(line);
    if (!view) continue;
    const [, whitespace, flags, left, top, right, bottom] = view;
    const level = whitespace.length;
    while (parents.length && parents.at(-1).level >= level) parents.pop();
    const parent = parents.at(-1);
    const id = /\bapp:id\/(\w+)/.exec(line)?.[1];
    const x = Number(left) + (parent?.x ?? 0);
    const y = Number(top) + (parent?.y ?? 0);
    const visible = flags.startsWith('V') && parent?.visible !== false;
    const wallet = id === 'con_balance' || parent?.wallet;
    parents.push({ level, x, y, visible, wallet });
    if (!wallet || !visible || (id !== 'ht_count' && id !== 'ht_count_decimal')) continue;

    const w = Number(right) - Number(left);
    const h = Number(bottom) - Number(top);
    if (x < 0 || y < 0 || x + w > width || y + h > height || y + h > height * 0.32 || w <= 0 || h <= 0) return [];
    if (values.has(id)) return [];
    values.set(id, [x / width, 1 - (y + h) / height, w / width, h / height].join(','));
  }
  return values.size === 2 ? [values.get('ht_count'), values.get('ht_count_decimal')] : [];
}

async function readWalletHome(serial) {
  const png = await screenshot(serial);
  const reading = await recognizeHomeLabel(png, 'wallet-home');
  if (!reading?.transfer || reading.balance != null) return reading;
  // Some versions render the integer and decimal as separate text fields.
  const layout = await onPhone(serial, 'shell', 'dumpsys', 'activity', 'top').catch(() => '');
  const regions = walletRegions(layout, png.readUInt32BE(16), png.readUInt32BE(20));
  if (regions.length === 2) reading.balance = kyatMinor(await recognizeHomeLabel(png, 'wallet-fields', regions));
  return reading;
}

async function verifyWalletHome(serial, home, amount, active) {
  const required = kyatMinor(amount);
  if (!required) throw new PayoutCheckError('The withdrawal amount is invalid.');
  let previous;
  let balanceVerified = false;
  for (let attempt = 0; attempt < 4 && active(); attempt++) {
    if ((await unlockedFocus(serial)) !== home || !active()) {
      throw new PayoutCheckError('The phone screen or USB connection changed.');
    }
    const reading = await readWalletHome(serial);
    if (reading?.balance != null && previous?.balance === reading.balance) {
      if (reading.balance < required) throw new PayoutCheckError('The KBZPay account has insufficient funds.');
      balanceVerified = true;
      const first = previous.transfer;
      const next = reading.transfer;
      if (first && next && Math.abs(first.x - next.x) <= 8 && Math.abs(first.y - next.y) <= 8) return next;
    }
    previous = reading;
  }
  if (balanceVerified) throw new PayoutCheckError('The KBZPay Transfer button could not be verified.');
  throw new PayoutCheckError(
    'Couldn’t verify the wallet balance. Make the e-wallet balance visible on KBZPay Home and retry.',
  );
}

function historyControl(xml) {
  const { nodes, parents } = screenNodes(xml);
  if (nodes.some(node => node.password === 'true' || /EditText|Dialog/i.test(node.class ?? ''))) return;
  const candidates = new Set();
  for (const node of nodes) {
    if (!nodeText(node).some(label => HISTORY.test(label.trim()))) continue;
    for (let control = node; control?.package === KPAY; control = parents.get(control)) {
      if (control.clickable !== 'true') continue;
      const rect = bounds(control);
      if (rect && control.enabled === 'true' && control.checkable !== 'true' && rect[2] > rect[0] && rect[3] > rect[1])
        candidates.add(control);
      break;
    }
  }
  if (candidates.size !== 1) return;
  const [left, top, right, bottom] = bounds([...candidates][0]);
  return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
}

async function findHistoryControl(serial, homeFocus) {
  if ((await assertKPayVisible(serial)) !== homeFocus) return;
  if (process.platform === 'darwin') {
    const imageTarget = await screenshot(serial)
      .then(png => recognizeHomeLabel(png, 'history'))
      .catch(() => undefined);
    if (imageTarget) return imageTarget;
  }
  const view = await hierarchy(serial);
  if (view.focus === homeFocus) return historyControl(view.xml);
}

async function openHistoryFromHome(serial, focus, shouldContinue) {
  const first = await findHistoryControl(serial, focus).catch(() => undefined);
  const current = first && shouldContinue() && (await findHistoryControl(serial, focus).catch(() => undefined));
  if (!current || Math.abs(first.x - current.x) > 8 || Math.abs(first.y - current.y) > 8) {
    throw new ReceiptScreenError('Waiting for a recognizable KPay History button');
  }
  if ((await unlockedFocus(serial)) !== focus || !shouldContinue()) return;
  await onPhone(serial, 'shell', 'input', 'tap', String(current.x), String(current.y));
  return waitForKPayScreen(serial, [HISTORY_ACTIVITY], shouldContinue);
}

const DEPOSIT_CHAT = `${KPAY}/com.huawei.kbz.chat.chat_room.ChatActivity`;

async function openReceiptScreen(serial, shouldCapture, historyOnly, claimChatBack, scan) {
  if (!shouldCapture()) return;
  let focus = await unlockedFocus(serial);
  if (historyOnly && (!focus.startsWith(KPAY + '/') || !focus.endsWith(HISTORY_ACTIVITY))) return;
  if (!focus.startsWith(KPAY + '/')) {
    if ((await unlockedFocus(serial)) !== focus || !shouldCapture()) return;
    await onPhone(
      serial,
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '-p',
      KPAY,
    );
    focus = await waitForKPayScreen(serial, [HOME_ACTIVITY, HISTORY_ACTIVITY, RECEIPT_ACTIVITY, DEPOSIT_CHAT], shouldCapture);
    if (!focus) throw new ReceiptScreenError('Waiting for a signed-in KPay screen');
  }
  if (focus === DEPOSIT_CHAT) {
    // A received-payment notification can open Chat over History. Check
    // focus twice without reading messages or taking a screenshot of Chat.
    if (!shouldCapture() || (await unlockedFocus(serial, true)) !== DEPOSIT_CHAT || !shouldCapture()) return;
    if (!claimChatBack?.()) throw new ReceiptScreenError('Waiting for KPay History after Chat');
    await onPhone(serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK');
    Object.assign(scan, { tried: [], page: undefined, direction: undefined, refreshedAt: undefined });
    focus = await waitForKPayScreen(serial, [HISTORY_ACTIVITY, HOME_ACTIVITY], shouldCapture);
    if (!focus || !shouldCapture()) return;
  }
  if (focus.endsWith(HOME_ACTIVITY)) {
    focus = await openHistoryFromHome(serial, focus, shouldCapture);
    if (!focus) return;
  }
  if (
    !focus.startsWith(KPAY + '/') ||
    ![HISTORY_ACTIVITY, RECEIPT_ACTIVITY].some(activity => focus.endsWith(activity))
  ) {
    throw new ReceiptScreenError('Receipt capture paused · KPay is on another screen');
  }
  if (shouldCapture()) return focus;
}

async function keepScreenAwake(serial, transportId, shouldTap) {
  const power = await onPhone(serial, 'shell', 'dumpsys', 'power');
  if (!shouldTap()) return;
  if (!screenAwake(power)) {
    await adb(['-t', transportId, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    return 'Wake signal sent';
  }

  let focus = await unlockedFocus(serial);
  if (!focus.startsWith(KPAY + '/') || ![HISTORY_ACTIVITY, HOME_ACTIVITY].some(activity => focus.endsWith(activity))) {
    return 'Waiting for KPay Home or History';
  }
  if (!shouldTap()) return;
  if (focus.endsWith(HOME_ACTIVITY)) {
    focus = await openHistoryFromHome(serial, focus, shouldTap);
    if (!focus) return 'Waiting for KPay History';
  }
  const view = await hierarchy(serial);
  if (view.focus !== focus || !shouldTap()) return 'Waiting for a clear KPay screen';
  const spot = blankPoint(inspectKPayScreen(view.xml));
  if (!spot || (await unlockedFocus(serial)) !== focus) return 'Waiting for a clear KPay screen';
  if (!shouldTap()) return;
  await adb(['-t', transportId, 'shell', 'input', 'tap', String(spot.x), String(spot.y)]);
  return 'Screen tapped';
}

class PayoutCheckError extends Error {}

function transferNode(nodes, id) {
  const matches = nodes.filter(node => node['resource-id'] === `${KPAY}:id/${id}` && node.enabled === 'true');
  if (matches.length === 1) return matches[0];
}

function digits(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[၀-၉]/g, digit => String(digit.charCodeAt(0) - 0x1040));
}

function phoneNumber(value) {
  return digits(value)
    .replace(/[ -]/g, '')
    .replace(/^\+?959/, '09');
}

function kyatMinor(value) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(digits(value).trim().replaceAll(',', ''));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

function normalizedName(value) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function sameRecipient(display, expectedName, expectedPhone) {
  const recipient = digits(display).match(/^(.+?)\s*\(([+\d*• -]+)\)\s*$/u);
  if (!recipient) return false;
  const displayed = recipient[2].replace(/[ -]/g, '');
  const masked = /^[*•]+(\d{4,})$/.exec(displayed);
  return (
    normalizedName(recipient[1]) === normalizedName(expectedName) &&
    (masked ? expectedPhone.endsWith(masked[1]) : phoneNumber(displayed) === expectedPhone)
  );
}

function checkoutKyat(text) {
  const value = /^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)\s+(?:Ks|MMK)$/i.exec(digits(text).trim());
  return value ? kyatMinor(value[1]) : null;
}

function verifiedCheckoutButton({ nodes, parents }, { amount, recipientName }) {
  const siblings = node => nodes.filter(sibling => node && parents.get(sibling) === parents.get(node));
  const labeled = (id, pattern, candidates = nodes) =>
    transferNode(
      candidates.filter(node => pattern.test(node.text?.trim() ?? '')),
      id,
    );
  const totalNode = transferNode(nodes, 'tv_amount');
  const heading = labeled('tv_title', /^transfer to\s+\S/iu, siblings(totalNode));
  if (
    !heading ||
    normalizedName(heading.text.trim().replace(/^transfer to\s+/iu, '')) !== normalizedName(recipientName)
  ) {
    throw new PayoutCheckError('The recipient on the KBZPay review does not match the withdrawal request.');
  }

  const rowAmount = label => checkoutKyat(transferNode(siblings(labeled('nameTextView', label)), 'timeTextView')?.text);
  const original = rowAmount(/^original amount$/i);
  const fee = rowAmount(/^service fee$/i);
  const currency = transferNode(siblings(totalNode), 'tv_amount_unit');
  const total = checkoutKyat(`${totalNode.text} ${currency?.text ?? ''}`);
  if (original == null || fee == null || original !== kyatMinor(amount) || total !== original + fee) {
    throw new PayoutCheckError('The amount or service fee on the KBZPay review could not be verified.');
  }

  const selected = transferNode(nodes, 'iv_selected');
  const method = siblings(selected);
  const availableText = /^\(Available Balance:\s*(.+)\)$/i.exec(
    transferNode(method, 'tv_subtitle')?.text?.trim() ?? '',
  );
  const available = checkoutKyat(availableText?.[1]);
  if (!labeled('tv_title', /^balance$/i, method) || available == null) {
    throw new PayoutCheckError('The available balance for the selected KBZPay payment method could not be verified.');
  }
  if (available < total)
    throw new PayoutCheckError('The KBZPay available balance is too low for the transfer amount and fee.');

  const confirm = transferNode(nodes, 'confirm');
  const rect = confirm && bounds(confirm);
  if (
    confirm?.text?.trim() !== 'Confirm Payment' ||
    !confirm.class?.endsWith('Button') ||
    confirm.clickable !== 'true' ||
    !rect ||
    rect[0] >= rect[2] ||
    rect[1] >= rect[3]
  ) {
    throw new PayoutCheckError('The KBZPay Confirm Payment button could not be verified.');
  }
  return confirm;
}

async function getEstimatedDigitOneCoords(serial) {
  const rawSize = await onPhone(serial, 'shell', 'wm', 'size');
  const m = /(\d+)\s*x\s*(\d+)/i.exec(String(rawSize ?? ''));
  if (!m) return null;

  const width = Number(m[1]);
  const height = Number(m[2]);

  // Typical top-left key ("1") in a 3-column keypad occupying the lower half of the screen
  return {
    x: Math.round(width * (1 / 6)),
    y: Math.round(height * 0.62),
    width,
    height,
  };
}

async function stagePayout(serial, transportId, request, active, authorizeDispatch) {
  if (typeof authorizeDispatch !== 'function') throw new PayoutCheckError('Payout authorization is unavailable.');
  const ledger = new Ledger(app.getPath('userData'));

  const { recipientName, phoneNumber: recipientPhone, amount } = request;
  const notes = (typeof request.notes === 'string' && request.notes.trim()) || 'Payment';
  if (
    !/^09\d{7,10}$/.test(recipientPhone) ||
    !kyatMinor(amount) ||
    typeof recipientName !== 'string' ||
    !recipientName.trim() ||
    !/^[A-Za-z0-9 .,\-_]{0,80}$/.test(notes)
  ) {
    throw new PayoutCheckError('The withdrawal details are incomplete or invalid.');
  }
  if (process.platform !== 'darwin') throw new PayoutCheckError('Payout preparation requires Bank Monitor on a Mac.');
  const input = (...args) => adb(['-t', transportId, 'shell', 'input', ...args]);
  async function checkedInput(expected, ...args) {
    if (!active() || (await unlockedFocus(serial)) !== expected || !active()) {
      throw new PayoutCheckError('The phone screen or USB connection changed.');
    }
    await input(...args);
  }
  async function readStage(expected) {
    console.log('KBZPay readStage account', request.accountLabel ?? 'Unknown account');
    const view = await hierarchy(serial);
    if (view.focus !== expected || !active()) throw new PayoutCheckError('KBZPay changed screens during the check.');
    const screen = screenNodes(view.xml);
    if (screen.nodes.some(node => node.password === 'true'))
      throw new PayoutCheckError('KBZPay is asking for operator authentication.');
    return { ...screen, accountLabel: request.accountLabel };
  }
  async function tapNode(expected, node, verifiedLabel = false) {
    const rect = bounds(node ?? {});
    if (!rect || (!verifiedLabel && node.clickable !== 'true'))
      throw new PayoutCheckError('A required KBZPay control could not be verified.');
    const [left, top, right, bottom] = rect;
    await checkedInput(expected, 'tap', String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2)));
  }

  let home = await assertKPayVisible(serial);
  for (
    let back = 0;
    back < 3 && [TRANSFER_FORM_ACTIVITY, TRANSFER_ACTIVITY].some(activity => home?.endsWith(activity));
    back++
  ) {
    const { nodes: fields } = await readStage(home);
    if (home.endsWith(TRANSFER_FORM_ACTIVITY)) {
      const recipient = transferNode(fields, 'tv_transfer_to');
      const draftAmount = kyatMinor(transferNode(fields, 'et_amount')?.text);
      if (
        !sameRecipient(recipient?.text ?? '', recipientName, recipientPhone) ||
        (draftAmount && draftAmount !== kyatMinor(amount))
      ) {
        throw new PayoutCheckError(
          'Another transfer is open on the phone. Return to KBZPay Home to prepare this payout.',
        );
      }
    } else {
      const draftPhone = phoneNumber(transferNode(fields, 'edit_phone_number')?.text);
      if (/^09\d{7,10}$/.test(draftPhone) && draftPhone !== recipientPhone) {
        throw new PayoutCheckError(
          'Another recipient is open on the phone. Return to KBZPay Home to prepare this payout.',
        );
      }
    }
    await checkedInput(home, 'keyevent', 'KEYCODE_BACK');
    home = await waitForKPayScreen(serial, [HOME_ACTIVITY, TRANSFER_ACTIVITY, TRANSFER_FORM_ACTIVITY], active);
  }
  if (home.endsWith(HISTORY_ACTIVITY)) {
    await checkedInput(home, 'keyevent', 'KEYCODE_BACK');
    home = await waitForKPayScreen(serial, [HOME_ACTIVITY], active);
  }
  if (!home?.endsWith(HOME_ACTIVITY)) throw new PayoutCheckError('The phone needs to be on KBZPay Home or History.');
  const transfer = await verifyWalletHome(serial, home, amount, active);
  await checkedInput(home, 'tap', String(transfer.x), String(transfer.y));

  const numberScreen = await waitForKPayScreen(serial, [TRANSFER_ACTIVITY], active);
  if (!numberScreen) throw new PayoutCheckError('KBZPay did not open the phone number form.');
  const { nodes: numberNodes } = await readStage(numberScreen);
  const numberField = transferNode(numberNodes, 'edit_phone_number');
  if (!numberField?.class?.endsWith('EditText') || /\d/.test(digits(numberField.text))) {
    throw new PayoutCheckError('The recipient phone number field was not empty.');
  }
  await tapNode(numberScreen, numberField);
  await checkedInput(numberScreen, 'text', recipientPhone);
  const { nodes: entered } = await readStage(numberScreen);
  const next = transferNode(entered, 'btn_submit');
  if (
    phoneNumber(transferNode(entered, 'edit_phone_number')?.text) !== recipientPhone ||
    !/^(?:next|ရှေ့ဆက်ရန်)$/iu.test(next?.text ?? '')
  ) {
    throw new PayoutCheckError('KBZPay could not verify the entered recipient phone number.');
  }
  await tapNode(numberScreen, next);

  const form = await waitForKPayScreen(serial, [TRANSFER_FORM_ACTIVITY], active);
  if (!form) throw new PayoutCheckError('KBZPay did not return a registered recipient.');
  const { nodes: fields } = await readStage(form);
  const recipient = transferNode(fields, 'tv_transfer_to');
  if (!sameRecipient(recipient?.text ?? '', recipientName, recipientPhone)) {
    throw new PayoutCheckError('The KBZPay recipient does not match the withdrawal request.');
  }
  const amountField = transferNode(fields, 'et_amount');
  if (!amountField?.class?.endsWith('EditText') || /\d/.test(digits(amountField.text))) {
    throw new PayoutCheckError('The KBZPay amount field was not empty.');
  }
  await tapNode(form, amountField);
  await checkedInput(form, 'text', amount.replace(/\.00$/, ''));
  const noteScreen = await readStage(form);
  if (notes === 'Payment') {
    const choices = noteScreen.nodes.filter(
      node =>
        node['resource-id'] === `${KPAY}:id/tv_item_reason` &&
        node.enabled === 'true' &&
        node.text?.trim() === 'Payment',
    );
    if (choices.length !== 1) throw new PayoutCheckError('The KBZPay Payment note option could not be verified.');
    await tapNode(form, choices[0], true);
  } else {
    const noteField = transferNode(noteScreen.nodes, 'et_transfer_reason');
    if (!noteField?.class?.endsWith('EditText'))
      throw new PayoutCheckError('The KBZPay note field could not be verified.');
    await tapNode(form, noteField);
    await checkedInput(form, 'text', notes.replaceAll(' ', '%s'));
  }
  const { nodes: prepared } = await readStage(form);
  if (
    !sameRecipient(transferNode(prepared, 'tv_transfer_to')?.text ?? '', recipientName, recipientPhone) ||
    kyatMinor(transferNode(prepared, 'et_amount')?.text) !== kyatMinor(amount) ||
    transferNode(prepared, 'et_transfer_reason')?.text !== notes
  ) {
    throw new PayoutCheckError('The recipient, amount, or note could not be rechecked on the final form.');
  }
  const transferButton = transferNode(prepared, 'btn_transfer');
  if (transferButton?.text?.trim() !== 'Transfer' || !transferButton.class?.endsWith('Button')) {
    throw new PayoutCheckError('KBZPay hasn’t enabled Transfer. Review the prepared form on the phone.');
  }
  await tapNode(form, transferButton);

  const checkout = await waitForKPayScreen(serial, [CHECKOUT_ACTIVITY], active);
  if (!checkout) throw new PayoutCheckError('KBZPay did not open the payment review.');
  verifiedCheckoutButton(await readStage(checkout), request);
  await authorizeDispatch();
  // Check the review again in case it changed during the server round trip.
  const confirm = verifiedCheckoutButton(await readStage(checkout), request);
  await tapNode(checkout, confirm);

  async function tapCoords(expected, point) {
    if (!point || typeof point.x !== 'number' || typeof point.y !== 'number') {
      throw new PayoutCheckError('The digit 1 coordinates could not be verified.');
    }
    await checkedInput(expected, 'tap', String(Math.round(point.x)), String(Math.round(point.y)));
  }

  const accountNotes = ledger.state.settings.accountNotes;
  const PIN = String(Object.values(accountNotes ?? {})[0] ?? '').trim();

  if (!/^\d+$/.test(PIN)) {
    throw new PayoutCheckError('The PIN could not be verified.');
  }

  const DIGIT_POSITIONS = {
    1: { x: 160, y: 1627 },
    2: { x: 530, y: 1627 },
    3: { x: 900, y: 1627 },
    4: { x: 165, y: 1785 },
    5: { x: 541, y: 1785 },
    6: { x: 900, y: 1785 },
    7: { x: 170, y: 1936 },
    8: { x: 530, y: 1936 },
    9: { x: 900, y: 1936 },
    0: { x: 546, y: 2116 },
  };

  const pinPrompt = await readPayoutPinPrompt(serial, checkout, active);
  if (!pinPrompt?.pinPromptVisible) {
    throw new PayoutCheckError('The PIN prompt could not be verified.');
  }

  const tappedCoords = [];
  for (const digit of PIN) {
    const pos = DIGIT_POSITIONS[digit];
    if (!pos) {
      throw new PayoutCheckError(`No coordinates configured for PIN digit ${digit}.`);
    }
    await tapCoords(checkout, pos);
    tappedCoords.push({ digit, ...pos });
  }

  const afterTap = await readPayoutPinPrompt(serial, checkout, active).catch(() => undefined);
  console.log('** pin tap check **', {
    tappedCount: tappedCoords.length,
    tappedCoords,
    beforeKeypad: pinPrompt.keypadDetails ?? null,
    afterKeypad: afterTap?.keypadDetails ?? null,
  });
}

function receiptFields(xml, payout) {
  const { nodes, parents } = screenNodes(xml);
  const height = Math.max(0, ...nodes.map(node => bounds(node)?.[3] ?? 0));
  if (
    hasHistoryHeading(nodes, height) ||
    nodes.some(node => node.password === 'true' || node.class?.endsWith('EditText'))
  )
    return;
  const lines = [...new Set(nodes.flatMap(nodeText))];
  if (payout) {
    const valueIdByLabelId = new Map([
      [`${KPAY}:id/tv_field_name`, `${KPAY}:id/tv_field_value`],
      [`${KPAY}:id/tv_info_text`, `${KPAY}:id/tv_info_values`],
    ]);
    const recipientLabel = nodes.find(
      node =>
        valueIdByLabelId.has(node['resource-id']) &&
        parents.get(node) &&
        /^(?:transfer to|recipient|receiver)$/i.test(node.text?.trim() ?? ''),
    );
    const recipient =
      recipientLabel &&
      nodes.find(
        node =>
          node['resource-id'] === valueIdByLabelId.get(recipientLabel['resource-id']) &&
          parents.get(node) === parents.get(recipientLabel),
      );
    if (!sameRecipient(recipient?.text ?? '', payout.recipientName, payout.phoneNumber)) return;
    const parsed = parseReceipt(['Transfer To', ...lines].join('\n'), 'sent');
    const readySecond = Math.floor((payout.startedAt ?? payout.readyAt) / 1000) * 1000;
    if (
      !parsed ||
      parsed.incoming ||
      parsed.multipleCodes ||
      !ready(parsed) ||
      (payout.expectedTxCode && parsed.txCode.toUpperCase() !== payout.expectedTxCode.toUpperCase()) ||
      !Number.isFinite(readySecond) ||
      kyatMinor(parsed.amount) !== kyatMinor(payout.amount) ||
      Date.parse(parsed.occurredAt) < readySecond ||
      Date.parse(parsed.occurredAt) > Date.now() + 60_000
    )
      return;
    return parsed;
  }
  const senderLabel = nodes.find(
    node =>
      node['resource-id'] === `${KPAY}:id/tv_field_name` &&
      /^(?:transfer from|sender name)$/i.test(node.text?.trim() ?? ''),
  );
  const sender =
    senderLabel &&
    nodes
      .find(
        node => node['resource-id'] === `${KPAY}:id/tv_field_value` && parents.get(node) === parents.get(senderLabel),
      )
      ?.text?.trim();
  if (sender) {
    const account = /\s*\((\+?[\d၀-၉*•xX -]{6,30})\)\s*$/.exec(sender);
    const name = account ? sender.slice(0, account.index).trim() : sender;
    if (name) lines.push(`Sender name: ${name}`);
    if (account) lines.push(`Sender account: ${account[1]}`);
  }
  const text = lines.join('\n');
  const parsed = parseReceipt(text);
  if (!parsed?.incoming || parsed.multipleCodes || !ready(parsed)) return;
  const { incoming, multipleCodes, ...fields } = parsed;
  return fields;
}

async function captureReceiptImage(serial, { xml, focus }, shouldCapture) {
  if (shouldCapture && !shouldCapture()) return;
  const png = await screenshot(serial);
  const current = await hierarchy(serial);
  if (current.focus !== focus || current.xml !== xml)
    throw new Error('The receipt screen changed during capture. Try again.');
  return png;
}

async function captureReceipt(serial) {
  const view = await hierarchy(serial);
  const fields = receiptFields(view.xml);
  if (!fields) {
    throw new Error(
      'Open one incoming payment receipt showing its full Txn ID, amount and bank time. You can enter the receipt values if the screen cannot be read.',
    );
  }
  const png = await captureReceiptImage(serial, view);
  return { fields, png };
}

function historyPayments({ nodes, parents, width, height }, direction) {
  const rows = new Map();
  let year;
  for (const node of nodes) {
    const name = node['resource-id']?.split('/').at(-1);
    if (name === 'tv_month_title') year = node.text?.match(/\b(20\d{2})\s*$/)?.[1];
    if (!HISTORY_FIELDS.has(name)) continue;
    for (let parent = node; parent?.package === KPAY; parent = parents.get(parent)) {
      if (parent.clickable !== 'true') continue;
      if (!rows.has(parent)) rows.set(parent, { year });
      rows.get(parent)[name] = node.text;
      break;
    }
  }
  const incoming = direction === 'received';
  return [...rows].flatMap(([node, fields]) => {
    const rect = bounds(node);
    const occurredAt = historyTime(fields.tv_trans_time, fields.year);
    const amount = fields.tv_money?.trim().match(incoming ? /^\+\s*([\d၀-၉,.]+)$/ : /^[-−]\s*([\d၀-၉,.]+)$/)?.[1];
    const type = incoming ? /^Transfer From\b/i : /^Transfer To\b/i;
    if (
      !rect ||
      !occurredAt ||
      !amount ||
      !type.test(fields.tv_trans_type ?? '') ||
      node.enabled === 'false' ||
      node.checkable === 'true'
    )
      return [];
    const [left, top, right, bottom] = rect;
    if (right - left < width / 2 || top < height * 0.06 || bottom > height || bottom - top < 24) return [];
    const payment = { amount: kyatMinor(amount) / 100, occurredAt };
    return payment?.amount && payment.occurredAt
      ? [{ x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2), payment }]
      : [];
  });
}

function depositHistoryAction(history, batch, scan) {
  const fields = history.nodes.filter(node => HISTORY_FIELDS.has(node['resource-id']?.split('/').at(-1)));
  const scrollable = fields
    .map(node => {
      for (let parent = history.parents.get(node); parent?.package === KPAY; parent = history.parents.get(parent)) {
        if (parent.scrollable === 'true') return parent;
      }
    })
    .find(Boolean);
  const region = node => {
    const rect = bounds(node ?? {});
    if (!rect) return;
    const [left, top, right, bottom] = rect;
    if (right <= history.width && right - left > history.width / 2 && bottom - top > 120 && bottom <= history.height)
      return rect;
  };
  const list = region(scrollable);
  const refresh = region(history.nodes.find(node => node['resource-id'] === `${KPAY}:id/refreshLayout`));
  const candidates = historyPayments(history, 'received');
  // Outgoing transfers also bound the time range on a mixed page. They
  // never become candidates for a deposit.
  const times = [...candidates, ...historyPayments(history, 'sent')].map(item => Date.parse(item.payment.occurredAt));
  const next = { ...scan };
  const { target, direction } = planDepositHistory(
    batch,
    {
      candidates,
      times,
      canScroll: !!list,
      canRefresh: !!refresh,
      signature: digest(fields.map(node => [node['resource-id'], node.text, node.bounds])),
    },
    next,
  );
  if (!direction) return { target, next };
  const [left, top, right, bottom] = direction === 'newer' ? (list ?? refresh) : list;
  const x = Math.floor((left + right) / 2);
  const upper = Math.floor(top + (bottom - top) * 0.2);
  const lower = Math.floor(top + (bottom - top) * 0.8);
  return { next, swipe: direction === 'newer' ? [x, upper, x, lower] : [x, lower, x, upper] };
}

function payoutHistoryTargets(history, payout, receiptWindow) {
  const readySecond = Math.floor(payout.readyAt / 1000) * 1000;
  return historyPayments(history, 'sent').filter(({ payment }) => {
    const time = Date.parse(payment.occurredAt);
    return (
      kyatMinor(payment.amount) === kyatMinor(payout.amount) &&
      time >= readySecond &&
      time <= readySecond + receiptWindow
    );
  });
}

function isPayoutPinPrompt(nodes) {
  const label = transferNode(nodes, 'tv_title_info');
  // KBZPay's custom keypad displays the PIN in a disabled native field.
  const field = nodes.some(node => node['resource-id'] === `${KPAY}:id/edit_pin` && node.class?.endsWith('EditText'));
  const keypad = transferNode(nodes, 'virtualKeyboardView');
  return Boolean(
    field && keypad && /\b(?:enter|input|verify)\b.{0,32}\b(?:pin|password|passcode)\b/i.test(label?.text ?? ''),
  );
}

function payoutKeypadDetails({ nodes, parents }) {
  const keypad = transferNode(nodes, 'virtualKeyboardView');
  const field = nodes.find(node => node['resource-id'] === `${KPAY}:id/edit_pin` && node.class?.endsWith('EditText'));
  if (!keypad || !field) return;

  const keys = new Map();
  for (const node of nodes) {
    const digit = nodeText(node)
      .map(text => digits(text).trim())
      .find(label => /^\d$/.test(label));
    if (digit === undefined) continue;
    let parent = parents.get(node);
    while (parent && parent !== keypad) parent = parents.get(parent);
    if (parent === keypad) keys.set(digit, node);
  }

  const control = node => ({
    resourceId: node['resource-id'].split('/').at(-1),
    class: node.class,
    enabled: node.enabled === 'true',
    clickable: node.clickable === 'true',
  });
  const digitNodes = [...keys.values()];
  return {
    keypad: control(keypad),
    pinField: control(field),
    digitLabels: [...keys.keys()].sort(),
    digitClasses: [...new Set(digitNodes.map(node => node.class))],
    enabledDigits: digitNodes.filter(node => node.enabled === 'true').length,
    clickableDigits: digitNodes.filter(node => node.clickable === 'true').length,
  };
}

// ***** start ******
function toCenter(bounds) {
  if (!bounds) return null;
  if (typeof bounds === 'object') {
    const l = bounds.left ?? bounds.x1;
    const t = bounds.top ?? bounds.y1;
    const r = bounds.right ?? bounds.x2;
    const b = bounds.bottom ?? bounds.y2;
    if ([l, t, r, b].every(v => typeof v === 'number' && !Number.isNaN(v))) {
      return { x: Math.round((l + r) / 2), y: Math.round((t + b) / 2) };
    }
  }
  const m = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(String(bounds));
  if (!m) return null;
  return {
    x: Math.round((Number(m[1]) + Number(m[3])) / 2),
    y: Math.round((Number(m[2]) + Number(m[4])) / 2),
  };
}

function findDigitOneFromXmlOrNodes(xml, screen, digit = '1') {
  const nodes = Array.isArray(screen?.nodes) ? screen.nodes : [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const matches = Object.values(n).some(v => typeof v === 'string' && v.trim() === digit);
    if (!matches) continue;

    const rawBounds =
      n.bounds || (typeof n.left === 'number' ? { left: n.left, top: n.top, right: n.right, bottom: n.bottom } : null);
    const center = toCenter(rawBounds);
    if (center) {
      const formattedBounds =
        typeof rawBounds === 'string'
          ? rawBounds
          : `[${rawBounds.left},${rawBounds.top}][${rawBounds.right},${rawBounds.bottom}]`;
      return {
        bounds: formattedBounds,
        center,
        source: 'screen.nodes',
        textViewCandidates: null,
      };
    }
  }

  const textViewCandidates = [];
  const nodeRegex = /<node\b[^>]*>/gi;
  let match;
  while ((match = nodeRegex.exec(xml)) !== null) {
    const tag = match[0];
    if (/class=["'][^"']*TextView["']/i.test(tag)) {
      textViewCandidates.push(tag);
    }

    const attrMatch = new RegExp(
      `\\b(?:text|content-desc|resource-id|hint)=["'][^"']*\\b${digit}\\b[^"']*["']`,
      'i',
    ).test(tag);
    if (!attrMatch) continue;

    const boundsAttr = /\bbounds=["'](\[\d+,\d+\]\[\d+,\d+\])["']/i.exec(tag)?.[1];
    const center = toCenter(boundsAttr);
    if (center) {
      return {
        bounds: boundsAttr,
        center,
        source: 'xml',
        textViewCandidates: null,
      };
    }
  }

  return {
    bounds: null,
    center: null,
    source: null,
    textViewCandidates,
  };
}

async function readPayoutPinPrompt(serial, checkout, active) {
  if (!active()) return;
  const output = await onPhone(serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty');
  if (!active() || (await unlockedFocus(serial, true)) !== checkout) return;
  const start = output.indexOf('<?xml');
  const end = output.indexOf('</hierarchy>');
  if (start < 0 || end < start) return;

  const xml = output.slice(start, end + '</hierarchy>'.length);
  const screen = screenNodes(xml);
  if (!isPayoutPinPrompt(screen.nodes) || !active()) return;

  return {
    pinPromptVisible: true,
    keypadDetails: payoutKeypadDetails(screen),
  };
}
// ** end ***

async function payoutResultXml(serial, focus, active) {
  const output = await onPhone(serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty');
  const start = output.indexOf('<?xml');
  const end = output.indexOf('</hierarchy>');
  if (start < 0 || end < start || !active() || (await unlockedFocus(serial, true)) !== focus) return;
  return output.slice(start, end + '</hierarchy>'.length);
}

async function capturePayoutReceipt(serial, payout, active, receiptWindow) {
  const focus = await unlockedFocus(serial, true);
  if (!focus?.startsWith(KPAY + '/') || !active()) return;
  if ([HOME_ACTIVITY, HISTORY_ACTIVITY].some(activity => focus.endsWith(activity))) return;
  const xml = await payoutResultXml(serial, focus, active);
  if (!xml || !active()) return;
  const screen = screenNodes(xml);
  if (isPayoutPinPrompt(screen.nodes)) return { pinPromptVisible: true };
  if (screen.nodes.some(node => node.password === 'true' || node.class?.endsWith('EditText'))) return;

  const labels = screen.nodes.flatMap(nodeText).map(text => text.trim());
  if (labels.some(text => /^(?:payment|transfer|transaction) (?:failed|unsuccessful|cancelled|canceled)[.!]?$/i.test(text))) {
    return { needsReview: true };
  }
  const success = labels.some(text => /^(?:payment|transfer|transaction) (?:success(?:ful(?:ly)?)?|completed)[.!]?$/i.test(text));
  if (!success && !focus.endsWith(RECEIPT_ACTIVITY) && !focus.endsWith(TRANSFER_FORM_ACTIVITY)) return;
  const fields = receiptFields(xml, payout);
  const cutoff = Math.floor(payout.readyAt / 1000) * 1000 + receiptWindow;
  if (!fields || (!payout.expectedTxCode && receiptWindow && Date.parse(fields.occurredAt) > cutoff)) {
    return success || focus.endsWith(RECEIPT_ACTIVITY) ? { needsReview: true } : undefined;
  }
  if (!active()) return;
  const png = await screenshot(serial);
  if (active() && await payoutResultXml(serial, focus, active) === xml && active()) {
    return { txCode: fields.txCode, amount: fields.amount, occurredAt: fields.occurredAt, png };
  }
}

async function dismissPayoutReceipt(serial, transportId, payout, active) {
  if (!active() || !payout.txCode) return;
  const focus = await unlockedFocus(serial, true);
  if (!focus?.startsWith(KPAY + '/') || !active()) return;
  if ([HOME_ACTIVITY, HISTORY_ACTIVITY].some(activity => focus.endsWith(activity))) return focus;
  if (!focus.endsWith(PAYOUT_RESULT_ACTIVITY)) return;
  const xml = await payoutResultXml(serial, focus, active);
  if (!xml || receiptFields(xml, payout)?.txCode?.toUpperCase() !== payout.txCode.toUpperCase()) return;

  const { nodes } = screenNodes(xml);
  const result = transferNode(nodes, 'tv_trans_status_desc');
  const ok = transferNode(nodes, 'btn_confirm');
  if (result?.text?.trim() !== 'Payment Successful' || ok?.text?.trim().toUpperCase() !== 'OK' ||
    !ok.class?.endsWith('Button') || ok.clickable !== 'true') return;
  const rect = bounds(ok);
  if (!rect) return;
  const [left, top, right, bottom] = rect;
  if (right <= left || bottom <= top || !active() || (await payoutResultXml(serial, focus, active)) !== xml || !active()) return;

  const x = String(Math.floor((left + right) / 2));
  const y = String(Math.floor((top + bottom) / 2));
  await adb(['-t', transportId, 'shell', 'input', 'tap', x, y]);
  return waitForKPayScreen(serial, [HOME_ACTIVITY], active);
}

// Only an incoming notification without a bank timestamp needs a mandatory
// refresh. Read the focused History activity alone, never another activity.
async function refreshNewDeposit(serial, focus, batch, scan, active) {
  if (!batch.quick || batch.rows[0]?.occurredAt || scan.refreshedAt != null || scan.returning) return;
  const [appId, activity, extra] = focus.split('/');
  if (appId !== KPAY || extra !== undefined || !/^[\w.]+$/.test(activity) || !activity?.endsWith(HISTORY_ACTIVITY))
    return;
  const layout = await adb(['-s', serial, 'shell', 'dumpsys', 'activity', focus], {
    timeout: 700,
    maxBuffer: 1024 * 1024,
  }).catch(() => '');
  const gesture = historyRefresh(layout, focus);
  if (!gesture || !active() || (await unlockedFocus(serial)) !== focus || !active()) return;
  await onPhone(serial, 'shell', 'input', 'swipe', ...gesture.map(String), '350');
  scan.refreshedAt = Date.now();
  scan.direction = 'newer';
  if (scan.depth) scan.depth--;
}

// Stream the deposit hierarchy directly over USB so we don't need a file,
// cat and rm on every read. Older Android builds can still use the file reader.
async function depositHierarchy(serial, focus, active, timing) {
  if (!active() || (await unlockedFocus(serial)) !== focus || !active()) return;
  timing.xml();
  const data = await adb(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeout: 5000 }).catch(
    () => '',
  );
  if (!active() || (await unlockedFocus(serial)) !== focus || !active()) return;
  const direct = depositXml(data);
  if (direct) return { focus, xml: direct };
  timing.xml(true);
  const view = await hierarchy(serial);
  if (view.focus !== focus || !active()) return;
  const xml = depositXml(view.xml);
  if (xml) return { focus, xml };
}

function depositXml(data) {
  const start = data.indexOf('<hierarchy');
  const end = data.indexOf('</hierarchy>');
  if (start >= 0 && end > start) return data.slice(start, end + '</hierarchy>'.length);
}

// Sample later in the Android read so the refresh/transition has time to
// settle. A reference that finishes after the XML is never trusted.
async function depositView(serial, focus, active, quick, timing) {
  if (!active()) return;
  if (!quick || !nativeImage) {
    const view = await depositHierarchy(serial, focus, active, timing);
    if (view) return { ...view, missing: 'not-recent' };
    return;
  }
  const controller = new AbortController();
  const { signal } = controller;
  const screen = depositHierarchy(serial, focus, active, timing).finally(() => controller.abort());
  const sample = delay(1050, undefined, { signal }).then(async () => {
    if (!active() || (await unlockedFocus(serial)) !== focus || signal.aborted || !active()) return;
    const frame = await screenshot(serial);
    if (!signal.aborted) return frame;
  });
  const [result, reference] = await Promise.allSettled([screen, sample]);
  if (result.status === 'rejected') throw result.reason;
  if (!result.value || !active()) return;
  const missing =
    reference.status === 'rejected' && reference.reason?.name !== 'AbortError' ? 'reference-error' : 'reference-late';
  return { ...result.value, frame: reference.value, missing };
}

// No tolerance for changed pixels in a relevant field. The fallback still
// requires the original XML and foreground activity to match exactly.
async function depositUnchanged(serial, view, frame, active, timing, region) {
  if (!active()) return false;
  const stage = view.focus.endsWith(HISTORY_ACTIVITY) ? 'history' : 'receipt';
  let reason = view.missing;
  if (
    view.frame &&
    stableRegion(nativeImage, view.frame, frame, region(), why => {
      reason = why;
    })
  ) {
    timing.check(stage, 'stable');
    return (await unlockedFocus(serial)) === view.focus && active();
  }
  timing.check(stage, reason);
  const current = await depositHierarchy(serial, view.focus, active, timing);
  const same = current?.xml === view.xml && active();
  timing.recheck(stage, same);
  return same;
}

async function capturePendingReceipt(serial, batch, shouldCapture, canNavigate, scan, claimChatBack, timing) {
  const { pending } = batch;
  const focus = await timing.measure('open', () =>
    openReceiptScreen(serial, canNavigate, batch.historyOnly, claimChatBack, scan),
  );
  if (!focus || !canNavigate()) return;
  if (focus.endsWith(HISTORY_ACTIVITY)) {
    await timing.measure('refresh', () => refreshNewDeposit(serial, focus, batch, scan, canNavigate));
    if (!canNavigate()) return;
    const current = await unlockedFocus(serial);
    if (current !== focus) {
      if (current === DEPOSIT_CHAT) scan.fastRetry = true;
      return;
    }
  }
  const onHistory = focus.endsWith(HISTORY_ACTIVITY);
  const initial = await timing.measure(onHistory ? 'historyRead' : 'receiptRead', () =>
    depositView(serial, focus, canNavigate, batch.quick && onHistory, timing),
  );
  if (!initial || !canNavigate()) return;
  let view = initial;
  let target;
  if (onHistory) {
    const history = inspectKPayScreen(initial.xml);
    const action = depositHistoryAction(history, batch, scan);
    if (action.swipe) {
      // The History hierarchy just verified focus and the scroll region.
      // Check the foreground again immediately before moving the list.
      if ((await unlockedFocus(serial)) !== initial.focus || !canNavigate()) return;
      await onPhone(serial, 'shell', 'input', 'swipe', ...action.swipe.map(String), '350');
      Object.assign(scan, action.next);
      return;
    }
    target = action.target;
    if (!target) {
      Object.assign(scan, action.next);
      return;
    }
    const latest =
      initial.frame && (await timing.measure('historyFrame', () => screenshot(serial).catch(() => undefined)));
    const unchanged = await timing.measure('historyVerify', () =>
      depositUnchanged(serial, initial, latest, canNavigate, timing, () => historyRegion(history, target, bounds)),
    );
    if (!unchanged || !canNavigate()) {
      scan.fastRetry = true;
      return;
    }
    const detail = await timing.measure('openDetail', async () => {
      await onPhone(serial, 'shell', 'input', 'tap', String(target.x), String(target.y));
      Object.assign(scan, action.next);
      return waitForKPayScreen(serial, [RECEIPT_ACTIVITY], shouldCapture);
    });
    if (!detail) return;
    view = await timing.measure('receiptRead', () => depositView(serial, detail, shouldCapture, batch.quick, timing));
    if (!view) return;
  }
  if (!view.focus.endsWith(RECEIPT_ACTIVITY)) return;
  if (!batch.rows.length) return;
  const fields = receiptFields(view.xml);
  let verifiedImage = false;
  try {
    if (!fields) return;
    const historyVerified = Boolean(
      target && target.payment.amount === fields.amount && target.payment.occurredAt === fields.occurredAt,
    );
    const matches = pending.filter(row => receiptMatches(row, fields));
    if (!matches.length && historyVerified) {
      const alert = pending.find(row => row.id === target.id && receiptMatches(row, fields, true));
      if (alert) matches.push(alert);
    }
    if (matches.length !== 1 || (target && matches[0].id !== target.id)) return;
    if (!shouldCapture()) return;
    const png = await timing.measure('screenshot', () => screenshot(serial));
    const checked = historyVerified ? view : { ...view, frame: undefined, missing: 'no-history-match' };
    const unchanged = await timing.measure('receiptVerify', () =>
      depositUnchanged(serial, checked, png, shouldCapture, timing, () =>
        receiptRegion(screenNodes(view.xml), fields, bounds),
      ),
    );
    if (unchanged) {
      verifiedImage = true;
      return { id: matches[0].id, fields, png, historyVerified };
    }
  } finally {
    if (fields && shouldCapture()) {
      // Recheck focus before Back. A rejected receipt still needs a full comparison.
      const endReturn = timing.start('return');
      const current = verifiedImage
        ? view
        : await depositHierarchy(serial, view.focus, shouldCapture, timing).catch(() => undefined);
      if (
        current?.xml === view.xml &&
        current.focus === view.focus &&
        (await unlockedFocus(serial).catch(() => undefined)) === view.focus &&
        shouldCapture()
      ) {
        await onPhone(serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK')
          .then(() => waitForKPayScreen(serial, [HISTORY_ACTIVITY, HOME_ACTIVITY], shouldCapture))
          .catch(() => {});
      }
      endReturn();
    }
  }
}

module.exports = {
  usbStatus,
  notifications,
  keepScreenAwake,
  captureReceipt,
  capturePendingReceipt,
  inspectKPayScreen,
  blankPoint,
  screenUnlocked,
  parseUsbPhones,
  ReceiptScreenError,
  PayoutCheckError,
  stagePayout,
  sameRecipient,
  kyatMinor,
  receiptFields,
  capturePayoutReceipt,
  dismissPayoutReceipt,
  walletRegions,
  verifyWalletHome,
  verifiedCheckoutButton,
  isPayoutPinPrompt,
  payoutKeypadDetails,
  payoutHistoryTargets,
};
