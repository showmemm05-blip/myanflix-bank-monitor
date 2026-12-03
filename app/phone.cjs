const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { SaxesParser } = require('saxes');
const { digest, parseReceipt, ready, receiptMatches, receiptTimeMatches, historyTime } = require('./payments.cjs');
const { KPAY, parseNotifications } = require('./notifications.cjs');

const exec = promisify(execFile);
const HISTORY = /^(?:transaction history|transactions|history|ငွေလွှဲမှတ်တမ်း|ငွေစာရင်းမှတ်တမ်း|မှတ်တမ်း)$/iu;
const SENSITIVE = /\b(?:otp|pin|password|passcode|confirm|verify|log\s*in|sign\s*in|unlock)\b|dialog|popup|edittext|permission|စကားဝှက်|အတည်ပြု/iu;
const DIRECTORY = '/data/local/tmp/myanflix-bank-screen.xml';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const HISTORY_FIELDS = new Set(['tv_trans_type', 'tv_trans_time', 'tv_money']);
const HOME_ACTIVITY = '.MainActivityNew';
const HISTORY_ACTIVITY = '.RecordActivity';
const RECEIPT_ACTIVITY = '.HistoryDetailActivity';

class ReceiptScreenError extends Error {}

function program() {
  const executable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    process.env.BANK_MONITOR_ADB,
    ...[process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Library/Android/sdk'),
      path.join(os.homedir(), '.local/share/myanflix-android'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk')]
      .filter(Boolean).map(dir => path.join(dir, 'platform-tools', executable)),
    '/opt/homebrew/bin/adb',
  ];
  return candidates.find(file => file && fs.existsSync(file)) ?? executable;
}

async function adb(args, options) {
  const { stdout } = await exec(program(), args, {
    timeout: 14_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true, ...options,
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
    const model = details.find(field => field.startsWith('model:'))?.slice(6).replaceAll('_', ' ');
    devices.set(serial, {
      serial, transportId, model, state,
      label: state === 'device' ? 'USB connected'
        : state === 'unauthorized' ? 'Allow USB debugging on the phone' : 'Phone is offline',
    });
  }
  return [...devices.values()];
}

async function usbStatus() {
  try {
    const phones = parseUsbPhones(await adb(['devices', '-l'], { timeout: 5_000 }));
    return { phones, available: true, label: 'Connect a Samsung phone by USB' };
  } catch (error) {
    return { phones: [], available: false, label: error.code === 'ENOENT' ? 'Android Platform Tools required' : 'Cannot check USB phones · retrying' };
  }
}

const onPhone = (serial, ...args) => adb(['-s', serial, ...args]);

async function notifications(serial) {
  const output = await adb(
    ['-s', serial, 'shell', 'dumpsys', 'notification', '--noredact', '--package', KPAY],
    { timeout: 5_000 },
  );
  return parseNotifications(output);
}

function screenUnlocked(power, trust, window) {
  const current = trust.split(/\r?\n/).find(line => /\(current\)/i.test(line));
  return screenAwake(power) &&
    /\bdeviceLocked\s*[:=]\s*(?:0|false)\b/i.test(current ?? '') &&
    !/\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard)\s*[:=]\s*true\b/i.test(window);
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
  parser.on('closetag', tag => { if (tag.name === 'node') stack.pop(); });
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
  return nodes.some(node => bounds(node)?.[1] < height * 0.24 &&
    nodeText(node).some(line => HISTORY.test(line.trim())));
}

function inspectKPayScreen(xml) {
  const { nodes, parents, allNodes } = screenNodes(xml);
  const rects = nodes.map(bounds).filter(Boolean);
  const width = Math.max(0, ...rects.map(rect => rect[2]));
  const height = Math.max(0, ...rects.map(rect => rect[3]));
  if (!width || !height || !hasHistoryHeading(nodes, height) ||
      nodes.some(node => node.password === 'true' ||
        [node.class, node['resource-id'], ...nodeText(node)].some(value => SENSITIVE.test(value ?? '')))) {
    throw new Error('Waiting for a clear KPay screen');
  }
  const interactive = allNodes.filter(node =>
    (node.package && node.package !== KPAY) ||
    ['clickable', 'long-clickable', 'checkable'].some(field => node[field] === 'true') ||
    /WebView|Button/i.test(node.class ?? '')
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
      if (x >= margin && y >= margin && x < width - margin && y < height - margin &&
          !controls.some(([left, top, right, bottom]) =>
            x >= left - margin && x <= right + margin && y >= top - margin && y <= bottom + margin)) return { x, y };
    }
  }
}

async function hierarchy(serial) {
  const focus = await assertKPayVisible(serial);
  try {
    await onPhone(serial, 'shell', 'uiautomator', 'dump', DIRECTORY);
    const xml = await onPhone(serial, 'exec-out', 'cat', DIRECTORY);
    if (await assertKPayVisible(serial) !== focus) throw new Error('KPay changed screens.');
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

async function recognizeHistoryLabel(png) {
  const recognition = exec('/usr/bin/osascript', ['-l', 'JavaScript', path.join(__dirname, 'kpay-history-vision.js')],
    { timeout: 12_000 });
  recognition.child.stdin.on('error', () => {});
  recognition.child.stdin.end(png);
  const { stdout } = await recognition;
  if (!stdout.trim()) return;
  const { x, y } = JSON.parse(stdout);
  return { x: Math.round(x * png.readUInt32BE(16)), y: Math.round(y * png.readUInt32BE(20)) };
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
      if (rect && control.enabled === 'true' && control.checkable !== 'true' &&
          rect[2] > rect[0] && rect[3] > rect[1]) candidates.add(control);
      break;
    }
  }
  if (candidates.size !== 1) return;
  const [left, top, right, bottom] = bounds([...candidates][0]);
  return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
}

async function findHistoryControl(serial, homeFocus) {
  if (await assertKPayVisible(serial) !== homeFocus) return;
  if (process.platform === 'darwin') {
    const imageTarget = await screenshot(serial).then(recognizeHistoryLabel).catch(() => undefined);
    if (imageTarget) return imageTarget;
  }
  const view = await hierarchy(serial);
  if (view.focus === homeFocus) return historyControl(view.xml);
}

async function openHistoryFromHome(serial, focus, shouldContinue) {
  const first = await findHistoryControl(serial, focus).catch(() => undefined);
  const current = first && shouldContinue() && await findHistoryControl(serial, focus).catch(() => undefined);
  if (!current || Math.abs(first.x - current.x) > 8 || Math.abs(first.y - current.y) > 8) {
    throw new ReceiptScreenError('Waiting for a recognizable KPay History button');
  }
  if (await unlockedFocus(serial) !== focus || !shouldContinue()) return;
  await onPhone(serial, 'shell', 'input', 'tap', String(current.x), String(current.y));
  return waitForKPayScreen(serial, [HISTORY_ACTIVITY], shouldContinue);
}

async function openReceiptScreen(serial, shouldCapture) {
  if (!shouldCapture()) return;
  let focus = await unlockedFocus(serial);
  if (!focus.startsWith(KPAY + '/')) {
    if (await unlockedFocus(serial) !== focus || !shouldCapture()) return;
    await onPhone(serial, 'shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', KPAY);
    focus = await waitForKPayScreen(serial, [HOME_ACTIVITY, HISTORY_ACTIVITY, RECEIPT_ACTIVITY], shouldCapture);
    if (!focus) throw new ReceiptScreenError('Waiting for a signed-in KPay screen');
  }
  if (focus.endsWith(HOME_ACTIVITY)) {
    focus = await openHistoryFromHome(serial, focus, shouldCapture);
    if (!focus) return;
  }
  if (!focus.startsWith(KPAY + '/') || ![HISTORY_ACTIVITY, RECEIPT_ACTIVITY].some(activity => focus.endsWith(activity))) {
    throw new ReceiptScreenError('Receipt capture paused · KPay is on another screen');
  }
  const view = await hierarchy(serial);
  if (view.focus === focus && shouldCapture()) return view;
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
  if (!spot || await unlockedFocus(serial) !== focus) return 'Waiting for a clear KPay screen';
  if (!shouldTap()) return;
  await adb(['-t', transportId, 'shell', 'input', 'tap', String(spot.x), String(spot.y)]);
  return 'Screen tapped';
}

function receiptFields(xml) {
  const { nodes, parents } = screenNodes(xml);
  const height = Math.max(0, ...nodes.map(node => bounds(node)?.[3] ?? 0));
  if (hasHistoryHeading(nodes, height) || nodes.some(node => node.password === 'true' || node.class?.endsWith('EditText'))) return;
  const lines = [...new Set(nodes.flatMap(nodeText))];
  const senderLabel = nodes.find(node => node['resource-id'] === `${KPAY}:id/tv_field_name` &&
    /^(?:transfer from|sender name)$/i.test(node.text?.trim() ?? ''));
  const sender = senderLabel && nodes.find(node => node['resource-id'] === `${KPAY}:id/tv_field_value` &&
    parents.get(node) === parents.get(senderLabel))?.text?.trim();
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
  if (current.focus !== focus || current.xml !== xml) throw new Error('The receipt screen changed during capture. Try again.');
  return png;
}

async function captureReceipt(serial) {
  const view = await hierarchy(serial);
  const fields = receiptFields(view.xml);
  if (!fields) {
    throw new Error('Open one incoming payment receipt showing its full Txn ID, amount and bank time. You can enter the receipt values if the screen cannot be read.');
  }
  const png = await captureReceiptImage(serial, view);
  return { fields, png };
}

function findReceiptTarget({ nodes, parents, width, height }, pending) {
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
  const candidates = [...rows].flatMap(([node, fields]) => {
    const rect = bounds(node);
    const occurredAt = historyTime(fields.tv_trans_time, fields.year);
    const amount = fields.tv_money?.match(/^\+\s*([\d၀-၉,.]+)$/)?.[1];
    if (!rect || !occurredAt || !amount || !/^Transfer From\b/i.test(fields.tv_trans_type ?? '') ||
        node.enabled === 'false' || node.checkable === 'true') return [];
    const [left, top, right, bottom] = rect;
    if (right - left < width / 2 || top < height * 0.06 || bottom > height || bottom - top < 24) return [];
    const payment = parseReceipt(`Transfer From\n${amount} Ks\n${occurredAt}`);
    return payment?.amount && payment.occurredAt
      ? [{ x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2), payment }] : [];
  });
  // A plain "received" alert may only use the bank time after the History
  // entry and its opened detail screen agree. Try alerts with identifiers first.
  const preferred = pending.toSorted((a, b) => Number(Boolean(b.txCode || b.amount)) - Number(Boolean(a.txCode || a.amount)));
  for (const row of preferred) {
    const matches = candidates.filter(({ payment }) => (!row.amount || payment.amount === row.amount) &&
      receiptTimeMatches(row, payment));
    if (matches.length === 1) return { id: row.id, ...matches[0] };
  }
}

function historySwipe(history, pending, scan) {
  const now = Date.now();
  const recent = pending.some(row => {
    const age = now - Date.parse(row.postedAt);
    return age >= 0 && age < 120_000;
  });
  const refresh = (recent || scan.nextRefresh === undefined) && now >= (scan.nextRefresh ?? 0) && bounds(history.nodes.find(node =>
    node['resource-id'] === `${KPAY}:id/refreshLayout`) ?? {});
  if (refresh && refresh[3] - refresh[1] > 100) {
    scan.nextRefresh = now + 30_000;
    scan.fastRetry = true;
    const [left, top, right, bottom] = refresh;
    const x = Math.floor((left + right) / 2);
    return [x, Math.floor(top + (bottom - top) * 0.12), x, Math.floor(top + (bottom - top) * 0.48)];
  }

  const fields = history.nodes.filter(node => HISTORY_FIELDS.has(node['resource-id']?.split('/').at(-1)));
  const scrollable = fields.map(node => {
    for (let parent = history.parents.get(node); parent?.package === KPAY; parent = history.parents.get(parent)) {
      if (parent.scrollable === 'true') return parent;
    }
  }).find(Boolean);
  if (!scrollable) return;
  const [left, top, right, bottom] = bounds(scrollable) ?? [];
  if (!(right - left > history.width / 2 && bottom - top > 120 && bottom <= history.height)) return;
  const page = digest(fields.map(node => [node['resource-id'], node.text, node.bounds]));
  scan.fastRetry = scan.page !== page;
  if (!scan.fastRetry) scan.towardOlder = scan.towardOlder === false;
  scan.page = page;
  const x = Math.floor((left + right) / 2);
  const upper = Math.floor(top + (bottom - top) * 0.2);
  const lower = Math.floor(top + (bottom - top) * 0.8);
  return scan.towardOlder === false ? [x, upper, x, lower] : [x, lower, x, upper];
}

async function capturePendingReceipt(serial, pending, shouldCapture, canReturn = shouldCapture, scan = {}) {
  const initial = await openReceiptScreen(serial, shouldCapture);
  if (!initial) return;
  let view = initial;
  let target;
  if (initial.focus.endsWith(HISTORY_ACTIVITY)) {
    const history = inspectKPayScreen(initial.xml);
    target = findReceiptTarget(history, pending);
    const swipe = !target && historySwipe(history, pending, scan);
    if (!target && !swipe) return;
    const current = await hierarchy(serial);
    if (current.focus !== initial.focus || current.xml !== initial.xml || !shouldCapture()) return;
    if (swipe) {
      await onPhone(serial, 'shell', 'input', 'swipe', ...swipe.map(String), '450');
      return;
    }
    await onPhone(serial, 'shell', 'input', 'tap', String(target.x), String(target.y));
    if (!await waitForKPayScreen(serial, [RECEIPT_ACTIVITY], shouldCapture)) return;
    view = await hierarchy(serial);
  }
  if (!view.focus.endsWith(RECEIPT_ACTIVITY)) return;
  const fields = receiptFields(view.xml);
  try {
    if (!fields) return;
    const historyVerified = Boolean(target && target.payment.amount === fields.amount && target.payment.occurredAt === fields.occurredAt);
    const matches = pending.filter(row => receiptMatches(row, fields));
    if (!matches.length && historyVerified) {
      const alert = pending.find(row => row.id === target.id && receiptMatches(row, fields, true));
      if (alert) matches.push(alert);
    }
    if (matches.length !== 1 || (target && matches[0].id !== target.id)) return;
    const png = await captureReceiptImage(serial, view, shouldCapture);
    if (png) return { id: matches[0].id, fields, png, historyVerified };
  } finally {
    if (fields && canReturn()) {
      // Return only from the same readable receipt; the operator may have navigated elsewhere.
      const current = await hierarchy(serial).catch(() => undefined);
      if (current?.focus === view.focus && current.xml === view.xml && canReturn()) {
        await onPhone(serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK').catch(() => {});
      }
    }
  }
}

module.exports = {
  usbStatus, notifications, keepScreenAwake, captureReceipt, capturePendingReceipt,
  inspectKPayScreen, blankPoint, screenUnlocked, parseUsbPhones, ReceiptScreenError,
};
