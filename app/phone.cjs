const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { SaxesParser } = require('saxes');
const { digest, parseReceipt, ready, receiptMatches, receiptTimeMatches } = require('./payments.cjs');
const { KPAY, parseNotifications } = require('./notifications.cjs');

const exec = promisify(execFile);
const HISTORY = /^(?:transaction history|transactions|history|ငွေလွှဲမှတ်တမ်း|ငွေစာရင်းမှတ်တမ်း|မှတ်တမ်း)$/iu;
const SENSITIVE = /\b(?:otp|pin|password|passcode|confirm|verify|log\s*in|sign\s*in|unlock)\b|dialog|popup|edittext|permission|စကားဝှက်|အတည်ပြု/iu;
const DIRECTORY = '/data/local/tmp/myanflix-bank-screen.xml';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const HISTORY_FIELDS = new Set(['tv_trans_type', 'tv_trans_time', 'tv_money']);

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
  return /\bmWakefulness\s*[:=]\s*Awake\b/i.test(power) &&
    /\bdeviceLocked\s*[:=]\s*(?:0|false)\b/i.test(current ?? '') &&
    !/\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard)\s*[:=]\s*true\b/i.test(window);
}

async function assertKPayVisible(serial) {
  const [window, power, trust] = await Promise.all([
    onPhone(serial, 'shell', 'dumpsys', 'window'),
    onPhone(serial, 'shell', 'dumpsys', 'power'),
    onPhone(serial, 'shell', 'dumpsys', 'trust'),
  ]);
  const focus = window.match(/mCurrentFocus\s*=\s*Window\{[^\n]*?\bu\d+\s+([^}\s]+)/)?.[1];
  if (!focus?.startsWith(KPAY + '/') || !screenUnlocked(power, trust, window)) {
    throw new Error('Unlock the phone and keep KPay in the foreground.');
  }
  return focus;
}

function screenNodes(xml) {
  const nodes = [];
  const parents = new Map();
  const stack = [];
  let rotation;
  const parser = new SaxesParser();
  parser.on('opentag', tag => {
    if (tag.name === 'hierarchy') rotation = tag.attributes.rotation;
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
  return { nodes: nodes.filter(node => node.package === KPAY), parents, rotation };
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

function inspectHistory(xml, focus) {
  const { nodes, parents, rotation } = screenNodes(xml);
  const rects = nodes.map(bounds).filter(Boolean);
  const width = Math.max(0, ...rects.map(rect => rect[2]));
  const height = Math.max(0, ...rects.map(rect => rect[3]));
  if (!width || !height || !hasHistoryHeading(nodes, height) ||
      nodes.some(node => node.password === 'true' ||
        [node.class, node['resource-id'], ...nodeText(node)].some(value => SENSITIVE.test(value ?? '')))) {
    throw new Error('Open the KPay transaction history without a popup before resuming taps.');
  }
  const interactive = nodes.filter(node =>
    ['clickable', 'long-clickable', 'checkable'].some(field => node[field] === 'true')
  );
  const controls = interactive.map(node => bounds(node));
  if (controls.some(rect => !rect)) throw new Error('A KPay control could not be located.');
  const signature = digest(focus, rotation, width, height,
    interactive.map(node => [node.class, node['resource-id'], node.bounds]).sort());
  return { width, height, controls, signature, nodes, parents };
}

function checkPoint(screen, x, y) {
  const margin = 24;
  if (!Number.isInteger(x) || !Number.isInteger(y) ||
      x < margin || y < margin || x >= screen.width - margin || y >= screen.height - margin ||
      screen.controls.some(([left, top, right, bottom]) =>
        x >= left - margin && x <= right + margin && y >= top - margin && y <= bottom + margin)) {
    throw new Error('Choose a blank spot farther from KPay controls and the screen edges.');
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

async function previewHistory(serial) {
  const { xml, focus } = await hierarchy(serial);
  const { nodes, parents, ...info } = inspectHistory(xml, focus);
  const png = await screenshot(serial);
  if (await assertKPayVisible(serial) !== focus) throw new Error('KPay changed screens.');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== info.width || height < info.height || info.height < height * 0.80) {
    throw new Error('KPay screen bounds do not line up with the screen image.');
  }
  return { ...info, image: `data:image/png;base64,${png.toString('base64')}`, width, imageHeight: height };
}

async function tapHistory(serial, target, shouldTap) {
  const { xml, focus } = await hierarchy(serial);
  const info = inspectHistory(xml, focus);
  if (info.signature !== target.signature) throw new Error('KPay’s layout changed. Choose the blank spot again.');
  checkPoint(info, target.x, target.y);
  if (!shouldTap()) return;
  if (await assertKPayVisible(serial) !== focus) throw new Error('KPay changed screens.');
  if (!shouldTap()) return;
  await onPhone(serial, 'shell', 'input', 'tap', String(target.x), String(target.y));
}

function receiptFields(xml) {
  const { nodes } = screenNodes(xml);
  const height = Math.max(0, ...nodes.map(node => bounds(node)?.[3] ?? 0));
  if (hasHistoryHeading(nodes, height) || nodes.some(node => node.password === 'true' || node.class?.endsWith('EditText'))) return;
  const text = [...new Set(nodes.flatMap(nodeText))].join('\n');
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
    const time = fields.tv_trans_time?.match(/^(\d{2}\/\d{2})\s+(\d{2}:\d{2}:\d{2})$/);
    const amount = fields.tv_money?.match(/^\+\s*([\d,.]+)$/)?.[1];
    if (!rect || !fields.year || !time || !amount || !/^Transfer From\b/i.test(fields.tv_trans_type ?? '') ||
        node.enabled === 'false' || node.checkable === 'true') return [];
    const [left, top, right, bottom] = rect;
    if (right - left < width / 2 || top < height * 0.06 || bottom > height || bottom - top < 24) return [];
    const payment = parseReceipt(`Transfer From\n${amount} Ks\n${time[1]}/${fields.year} ${time[2]}`);
    return payment?.amount && payment.occurredAt
      ? [{ x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2), payment }] : [];
  });
  for (const row of pending) {
    const matches = candidates.filter(({ payment }) => (!row.amount || payment.amount === row.amount) &&
      receiptTimeMatches(row, payment));
    if (matches.length === 1) return { id: row.id, x: matches[0].x, y: matches[0].y };
  }
}

async function capturePendingReceipt(serial, pending, shouldCapture, canReturn = shouldCapture) {
  const initial = await hierarchy(serial);
  let view = initial;
  let fields = receiptFields(view.xml);
  let target;
  if (!fields) {
    if (!initial.focus.endsWith('.RecordActivity') || !shouldCapture()) return;
    const history = inspectHistory(initial.xml, initial.focus);
    target = findReceiptTarget(history, pending);
    const recent = pending.some(row => {
      const age = Date.now() - Date.parse(row.postedAt);
      return age >= 0 && age < 120_000;
    });
    const refresh = !target && recent && bounds(history.nodes.find(node =>
      node['resource-id'] === `${KPAY}:id/refreshLayout`) ?? {});
    if (!target && !refresh) return;
    const current = await hierarchy(serial);
    if (current.focus !== initial.focus || current.xml !== initial.xml || !shouldCapture()) return;
    if (refresh) {
      const [left, top, right, bottom] = refresh;
      const x = String(Math.floor((left + right) / 2));
      const start = String(Math.floor(top + (bottom - top) * 0.12));
      const end = String(Math.floor(top + (bottom - top) * 0.48));
      await onPhone(serial, 'shell', 'input', 'swipe', x, start, x, end, '450');
      return;
    }
    await onPhone(serial, 'shell', 'input', 'tap', String(target.x), String(target.y));
    view = await hierarchy(serial);
    if (!view.focus.endsWith('.HistoryDetailActivity')) return;
    fields = receiptFields(view.xml);
    if (!fields) return;
  }
  if (!view.focus.endsWith('.HistoryDetailActivity')) return;
  try {
    const matches = pending.filter(row => receiptMatches(row, fields));
    if (matches.length !== 1 || (target && matches[0].id !== target.id)) return;
    const png = await captureReceiptImage(serial, view, shouldCapture);
    if (png) return { id: matches[0].id, fields, png };
  } finally {
    if (target && canReturn()) {
      // Return only from the same readable receipt; the operator may have navigated elsewhere.
      const current = await hierarchy(serial).catch(() => undefined);
      if (current?.focus === view.focus && current.xml === view.xml && canReturn()) {
        await onPhone(serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK').catch(() => {});
      }
    }
  }
}

module.exports = {
  usbStatus, notifications, previewHistory, tapHistory, captureReceipt, capturePendingReceipt,
  inspectHistory, checkPoint, screenUnlocked, parseUsbPhones,
};
