const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Ledger } = require('../app/ledger.cjs');
const { digest, historyTime, manualFields, parseReceipt, receiptMatches } = require('../app/payments.cjs');
const { baseUrlOf, ServerError } = require('../app/server.cjs');
const { flush, refreshStatuses } = require('../app/sync.cjs');
const { inspectKPayScreen, blankPoint, sameRecipient, kyatMinor, walletRegions, payoutHistoryTargets,
  verifiedCheckoutButton, isPayoutPinPrompt, payoutKeypadDetails, receiptFields } = require('../app/phone.cjs');
const { historyXML } = require('./android-receipt-fixture.cjs');
const { homeWalletAmount, transferLabel } = require('../app/kpay-history-vision.js');

const account = {
  phoneSerial: 'USB-SAMSUNG', paymentAccountId: '84c79ee2-026b-4218-8595-fc8c4aefcf06',
  baseUrl: 'https://example.test/api', accountLabel: 'Test account',
};
const time = Date.parse('2026-11-30T02:45:00Z');
const alert = (index, text = `You received 25,000 MMK\nTxn ID: KBZ${String(index).padStart(8, '0')}\n2026-11-30 09:15:00`) =>
  ({ text, postedAt: time, id: digest('phone-alert', index) });

test('KPay relative History dates use Yangon time and a plain alert needs verified History', () => {
  const now = Date.parse('2026-12-02T18:05:00Z');
  assert.equal(historyTime('Today 00:30:00', undefined, now), '2026-12-02T18:00:00.000Z');
  assert.equal(historyTime('Yesterday 23:59:59', undefined, now), '2026-12-02T17:29:59.000Z');
  assert.equal(historyTime('02/12 23:59:59', '2026', now), '2026-12-02T17:29:59.000Z');
  const receipt = { txCode: 'KBZ0000001', amount: 12_000, occurredAt: historyTime('Today 00:30:00', undefined, now) };
  const plainAlert = { postedAt: '2026-12-02T18:00:01.000Z' };
  assert.equal(receiptMatches(plainAlert, receipt), false);
  assert.equal(receiptMatches(plainAlert, receipt, true), true);
  assert.equal(receiptMatches({ postedAt: '2026-12-02T18:02:00.000Z' }, receipt, true), false);
});

function openLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-monitor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Ledger(dir);
}

test('a stored receipt picks up a later deposit match without resubmitting the payment', async t => {
  const ledger = openLedger(t);
  ledger.ingestAlerts(account, [alert(1)]);
  const row = ledger.state.rows[0];
  const transactionId = '24f21702-bc4a-4fa4-926d-69de2ac31b21';
  ledger.updateRows(new Map([[row.id, { status: 'stored', transactionId, evidenceUploaded: true }]]));
  const server = {
    baseUrl: account.baseUrl,
    async statuses(rows) {
      assert.equal(rows[0].transactionId, transactionId);
      return [{ transactionId, idempotencyKey: row.key, state: 'MATCHED', depositId: 'new-deposit',
        matchStatus: 'MATCHED', screenshotWanted: false }];
    },
  };
  await refreshStatuses(server, ledger, ledger.state.rows);
  const updated = ledger.state.rows[0];
  assert.equal(updated.status, 'matched');
  assert.equal(updated.depositId, 'new-deposit');
  assert.equal(updated.matchStatus, 'MATCHED');
  assert.equal(updated.evidenceUploaded, true);
});

test('initial notice and later receipt preserve Myanmar digits, timezone and leading zeros', () => {
  const fields = parseReceipt('You received ၂၅,၀၀၀ MMK\nTxn ID: ၀၀၄၁၂၃၄၅၆\n30 Nov 2026 9:15 AM\nSender name: Test User\nSender account no: 0912345678');
  assert.equal(fields.amount, 25000);
  assert.equal(fields.txCode, '004123456');
  assert.equal(fields.occurredAt, '2026-11-30T02:45:00.000Z');
  assert.equal(fields.counterpartyAccount, '0912345678');
  assert.equal(parseReceipt('You sent 1,000 MMK\nTxn ID: 101010'), null);
  assert.equal(parseReceipt('You received a verification code'), null);
  assert.throws(() => manualFields({ txCode: '00100203', amount: '9.01', bankTime: '2026-02-30T09:15' }));
  assert.throws(() => baseUrlOf('http://example.test/api'));
});

test('a restart and replay keep all 235 burst payments once, sending 100 at a time', async t => {
  let ledger = openLedger(t);
  const alerts = Array.from({ length: 235 }, (_, i) => alert(i));
  for (let i = 0; i < alerts.length; i += 100) {
    const batch = alerts.slice(i, i + 100);
    assert.equal(ledger.ingestAlerts(account, batch), batch.length);
  }
  ledger = new Ledger(ledger.directory);
  ledger.ingestAlerts(account, [...alerts.slice(0, 30), { ...alerts[59], id: digest('new notification for same txn') }]);
  assert.equal(ledger.state.rows.length, 235);
  const calls = [];
  const fake = {
    baseUrl: account.baseUrl,
    async match(rows) {
      calls.push(rows.length);
      // API does not have to return results in request order.
      return rows.toReversed().map(row => ({
        idempotencyKey: row.key, outcome: 'matched', state: 'MATCHED',
        transactionId: `test-${row.txCode}`,
      }));
    },
  };
  await flush(fake, ledger);
  assert.deepEqual(calls, [100, 100, 35]);
  assert.equal(ledger.state.rows.filter(row => row.status === 'matched').length, 235);
  assert.ok(ledger.state.rows.every(row => row.transactionId === `test-${row.txCode}`));
});

test('partial, ambiguous, rejected and retryable payments survive together', async t => {
  const ledger = openLedger(t);
  ledger.ingestAlerts(account, [alert(1), alert(2), alert(3), alert(4), alert(5, 'You received 25,000 MMK')]);
  const ids = new Map(ledger.state.rows.map(row => [row.txCode, row.id]));
  const fake = {
    baseUrl: account.baseUrl,
    async match(rows) {
      return rows.map(row => {
        const suffix = row.txCode.at(-1);
        const outcome = { 1: 'matched', 2: 'ambiguous', 3: 'rejected', 4: 'error' }[suffix];
        return { idempotencyKey: row.key, outcome, transactionId: /^[12]$/.test(suffix) ? suffix : undefined };
      });
    },
  };
  await flush(fake, ledger);
  assert.deepEqual(ledger.state.rows.map(row => row.status), ['matched', 'ambiguous', 'rejected', 'queued', 'needs-receipt']);
  const waiting = ledger.state.rows[4];
  assert.ok(ledger.state.rows[3].nextAttempt > Date.now());
  assert.throws(() => ledger.complete(waiting.id, { amount: 1, txCode: 'KBZ00000005' }), /amount differs/);
  const existing = ledger.complete(waiting.id, {
    txCode: 'KBZ00000001', amount: 25000, occurredAt: new Date(time).toISOString(), counterpartyAccount: '0912345678',
  });
  assert.equal(existing, ids.get('KBZ00000001'));
  assert.equal(ledger.state.rows.length, 4);
  assert.equal(ledger.state.rows[0].detailsPending, true);
  assert.equal(ledger.state.rows[0].counterpartyAccount, '0912345678');
});

test('one bad event in a rejected batch does not block the other payments', async t => {
  const ledger = openLedger(t);
  ledger.ingestAlerts(account, [alert(1), alert(2), alert(3)]);
  await flush({
    baseUrl: account.baseUrl,
    async match(rows) {
      if (rows.some(row => row.txCode.endsWith('2'))) throw new ServerError('Invalid receipt', 400);
      return rows.map(row => ({ idempotencyKey: row.key, transactionId: row.id, outcome: 'stored_unmatched' }));
    },
  }, ledger);
  assert.deepEqual(ledger.state.rows.map(row => row.status), ['stored', 'rejected', 'stored']);
});

test('conflicting details for the same full code stay visible without a second submission', t => {
  const ledger = openLedger(t);
  ledger.ingestAlerts(account, [
    alert(1), alert(2, 'You received 40,000 MMK\nTxn ID: KBZ00000001\n2026-11-30 09:15:00'),
    alert(3, 'You received 40,000 MMK\nTxn ID: KBZ00000001\n2026-11-30 09:15:00'),
  ]);
  assert.deepEqual(ledger.state.rows.map(row => row.status), ['queued', 'needs-receipt']);
  assert.ok(!ledger.state.rows[1].key);
});

test('automatic taps pick a blank spot and skip screens covered by controls or overlays', () => {
  const node = attrs => `<node package="com.kbzbank.kpaycustomer" ${attrs}/>`;
  const xml = `<hierarchy rotation="0">${node('bounds="[0,0][1080,2200]"')}
    ${node('bounds="[70,80][600,150]" text="Transaction History"')}
    ${node('bounds="[500,70][630,190]" clickable="true" text="Receipt"')}</hierarchy>`;
  assert.deepEqual(blankPoint(inspectKPayScreen(xml)), { x: 346, y: 154 });
  assert.throws(() => inspectKPayScreen(xml.replace('Transaction History', 'Home')), /clear KPay screen/);
  assert.throws(() => inspectKPayScreen(xml.replace('Receipt', 'Confirm')), /clear KPay screen/);
  const overlay = '<node package="com.android.systemui" bounds="[0,0][1080,2200]" />';
  assert.equal(blankPoint(inspectKPayScreen(xml.replace('</hierarchy>', `${overlay}</hierarchy>`))), undefined);
});

test('payout checks require both the recipient name and the verified number or masked suffix', () => {
  assert.equal(sameRecipient('Sample Recipient(*******1234)', 'sample  recipient', '09123451234'), true);
  assert.equal(sameRecipient('Sample Recipient (+95 9123451234)', 'Sample Recipient', '09123451234'), true);
  assert.equal(sameRecipient('Other Person(*******1234)', 'Sample Recipient', '09123451234'), false);
  assert.equal(sameRecipient('Sample Recipient(*******5678)', 'Sample Recipient', '09123451234'), false);
  assert.equal(sameRecipient('Sample Recipient', 'Sample Recipient', '09123451234'), false);
  assert.equal(kyatMinor('၁,၀၀၀.၂၀'), 100020);
  assert.equal(kyatMinor('1,000.02'), 100002);
  assert.equal(kyatMinor('****'), null);
});

test('KBZPay checkout requires the requested amount and a selected balance covering the total with fees', () => {
  const node = (id, text = '') => ({ 'resource-id': `com.kbzbank.kpaycustomer:id/${id}`, text, enabled: 'true' });
  const title = node('tv_title', 'Transfer To Sample Recipient');
  const original = node('timeTextView', '1,000.00 Ks');
  const fee = node('timeTextView', '25.00 Ks');
  const total = node('tv_amount', '1,025.00');
  const unit = node('tv_amount_unit', 'Ks');
  const selected = node('iv_selected');
  const balance = node('tv_subtitle', '(Available Balance: ၁,၀၂၅.၀၀ Ks)');
  const confirm = { ...node('confirm', 'Confirm Payment'), class: 'android.widget.Button', clickable: 'true', bounds: '[10,120][90,160]' };
  const rows = [
    [title, total, unit],
    [node('nameTextView', 'Original Amount'), original],
    [node('nameTextView', 'Service Fee'), fee],
    [selected, node('tv_title', 'Balance'), balance],
    [confirm],
  ];
  const screen = { nodes: rows.flat(), parents: new Map(rows.flatMap(row => row.map(child => [child, row]))) };
  const check = () => verifiedCheckoutButton(screen, { amount: '1000.00', recipientName: 'Sample Recipient' });
  assert.equal(check(), confirm);
  for (const [target, patch, message] of [
    [title, { text: 'Transfer To Other Person' }, /recipient/],
    [original, { text: '1,001.00 Ks' }, /amount or service fee/],
    [fee, { text: '?' }, /amount or service fee/],
    [total, { text: '1,000.00' }, /amount or service fee/],
    [unit, { text: 'USD' }, /amount or service fee/],
    [balance, { text: '(Available Balance: 1,024.99 Ks)' }, /too low/],
    [balance, { text: '(Available Balance: ******)' }, /could not be verified/],
    [selected, { enabled: 'false' }, /payment method/],
    [confirm, { clickable: 'false' }, /Confirm Payment button/],
  ]) {
    const saved = { ...target };
    Object.assign(target, patch);
    assert.throws(check, message);
    Object.assign(target, saved);
  }
});

test('outgoing receipt parsing is distinct from the incoming receipt queue', () => {
  const sent = 'Transfer To\nSample Recipient\nTxn ID: KBZ123456\n1000.00 Ks\n03/12/2026 10:00:00';
  assert.equal(parseReceipt(sent), null);
  assert.equal(parseReceipt(sent, 'sent').txCode, 'KBZ123456');
  assert.equal(parseReceipt(sent.replace('Transfer To', 'Transfer From'), 'sent'), null);
  assert.equal(parseReceipt(sent + '\nEnter PIN', 'sent'), null);
});

test('payout verification accepts the live KBZPay result screen’s info rows', () => {
  const pkg = 'com.kbzbank.kpaycustomer';
  const row = (label, value) => `<node package="${pkg}">
    <node package="${pkg}" resource-id="${pkg}:id/tv_info_text" text="${label}" />
    <node package="${pkg}" resource-id="${pkg}:id/tv_info_values" text="${value}" />
  </node>`;
  const xml = `<hierarchy>${row('Transaction Time', '01/01/2020 12:00:01')}${row('Transaction No', 'KBZ123456')}
    ${row('Transfer To', 'Sample Recipient (******1234)')}${row('Amount', '-1,500.00 Ks')}</hierarchy>`;
  const payout = { recipientName: 'Sample Recipient', phoneNumber: '09123451234', amount: '1500.00',
    readyAt: Date.parse('2020-01-01T12:00:00+06:30') };
  assert.equal(receiptFields(xml, payout)?.txCode, 'KBZ123456');
  assert.equal(receiptFields(xml, { ...payout, expectedTxCode: 'kbz123456' })?.txCode, 'KBZ123456');
  assert.equal(receiptFields(xml, { ...payout, expectedTxCode: 'OTHER123456' }), undefined);
  assert.equal(receiptFields(xml, { ...payout, readyAt: undefined }), undefined);
  assert.equal(receiptFields(xml.replace('******1234', '******9876'), payout), undefined);
  assert.equal(receiptFields(xml.replace('1,500.00', '1,500.01'), payout), undefined);
});

test('payout PIN detection requires the checkout prompt, PIN field, and keypad', () => {
  const node = (id, attributes = {}) => ({ 'resource-id': `com.kbzbank.kpaycustomer:id/${id}`, enabled: 'true', ...attributes });
  const title = node('tv_title_info', { text: 'Please enter your payment PIN' });
  const input = node('edit_pin', { class: 'android.widget.EditText', enabled: 'false', password: 'false' });
  const keypad = node('virtualKeyboardView');
  assert.equal(isPayoutPinPrompt([title, input, keypad]), true);
  assert.equal(isPayoutPinPrompt([title, input]), false);
  assert.equal(isPayoutPinPrompt([title, keypad]), false);
  assert.equal(isPayoutPinPrompt([{ ...title, text: 'Confirm Payment' }, input, keypad]), false);
  assert.equal(isPayoutPinPrompt([node('login_password', { password: 'true' })]), false);
});

test('payout keypad diagnostics include only control metadata and digit labels', () => {
  const keypad = { 'resource-id': 'com.kbzbank.kpaycustomer:id/virtualKeyboardView', class: 'android.widget.RelativeLayout',
    enabled: 'true', clickable: 'false' };
  const field = { 'resource-id': 'com.kbzbank.kpaycustomer:id/edit_pin', class: 'android.widget.EditText',
    enabled: 'false', clickable: 'true', text: 'sample PIN field value' };
  const one = { text: '1', class: 'android.widget.TextView', enabled: 'true', clickable: 'true', bounds: '[10,10][20,20]' };
  const two = { 'content-desc': '၂', class: 'android.widget.TextView', enabled: 'true', clickable: 'false' };
  const outside = { ...one, text: '3' };
  const parents = new Map([[one, keypad], [two, keypad]]);
  assert.deepEqual(payoutKeypadDetails({ nodes: [keypad, field, one, two, outside], parents }), {
    keypad: { resourceId: 'virtualKeyboardView', class: 'android.widget.RelativeLayout', enabled: true, clickable: false },
    pinField: { resourceId: 'edit_pin', class: 'android.widget.EditText', enabled: false, clickable: true },
    digitLabels: ['1', '2'], digitClasses: ['android.widget.TextView'], enabledDigits: 2, clickableDigits: 1,
  });
});

test('Home reads only the amount under E-Wallet Balance and preserves cents', () => {
  const heading = { label: 'e-wallet balance (ks)', x: 0.462, y: 0.133 };
  const value = { label: '1,234.56', x: 0.517, y: 0.177 };
  const total = { label: 'total balance (ks): 9,999.00', x: 0.5, y: 0.206 };
  assert.equal(kyatMinor(homeWalletAmount([heading, value, total])), 123456);
  assert.equal(homeWalletAmount([total, value]), undefined);
  assert.equal(homeWalletAmount([heading, { ...value, y: 0.21 }]), undefined);
  for (const label of ['****', '1,234', '1,23.00', '1,234.5']) {
    assert.equal(homeWalletAmount([heading, { ...value, label }, total]), undefined);
  }
  assert.equal(homeWalletAmount([heading, value, { ...value, label: '7,234.56' }]), null);
  assert.equal(homeWalletAmount([{ ...heading, label: 'balance: 0.00 ks' }]), '0.00');
});

test('Home verifies a unique Transfer beside Scan or a matching pair of cash shortcuts', () => {
  const transfer = { label: 'transfer', x: 0.624, y: 0.291 };
  const cashIn = { label: 'cash in', x: 0.124, y: 0.291 };
  const cashOut = { label: 'cash out', x: 0.376, y: 0.291 };
  const scan = { label: 'scan', x: 0.876, y: 0.291 };
  assert.equal(transferLabel([transfer, scan]), transfer);
  assert.equal(transferLabel([cashIn, cashOut, transfer]), transfer);
  assert.equal(transferLabel([cashOut, transfer]), undefined);
  assert.equal(transferLabel([cashIn, { ...cashOut, y: 0.4 }, transfer]), undefined);
  assert.equal(transferLabel([cashIn, { ...cashOut, x: 0.2 }, transfer]), undefined);
  assert.equal(transferLabel([transfer, transfer, scan]), undefined);
});

test('wallet recognition locates the separate amount and decimal inside the visible wallet card', () => {
  const hierarchy = [
    '  Content{1 V.E...... ........ 0,0-1000,2000}',
    '    Scroll{2 V.E...... ........ 0,240-1000,1500}',
    '      Card{3 V.E...... ........ 10,20-990,250 app:id/con_balance}',
    '        Text{4 V.ED..... ........ 350,50-560,160 app:id/ht_count}',
    '        Text{5 V.ED..... ........ 580,60-630,115 app:id/ht_count_decimal}',
    '        Text{6 V.ED..... ........ 720,140-900,175 app:id/tvTotalBalanceValue}',
  ].join('\n');
  const result = walletRegions(hierarchy, 1000, 2000).map(region => region.split(',').map(Number));
  assert.deepEqual(result, [[.36, 1 - 420 / 2000, .21, .055], [.59, 1 - 375 / 2000, .05, .0275]]);
  assert.deepEqual(walletRegions(hierarchy.replace('Text{5 V.', 'Text{5 I.'), 1000, 2000), []);
});

test('payout History finds only transfers to recipients for the right amount and time', () => {
  const xml = historyXML([
    { amount: 1_000, time: '09:05:00' },
    { amount: 1_000, time: '09:12:00' },
    { amount: 1_000, time: '09:20:00' },
    { amount: 2_000, time: '09:15:00' },
  ]).replaceAll('Transfer From', 'Transfer To')
    .replaceAll('+1000.00', '-1,000.00').replace('+2000.00', '-2,000.00');
  const window = 15 * 60_000;
  const job = { amount: '1000.00', readyAt: Date.parse('2026-11-30T02:40:00Z') };
  const both = payoutHistoryTargets(inspectKPayScreen(xml), job, window);
  assert.equal(both.length, 2);
  const withIncoming = xml.replace('Transfer To', 'Transfer From').replace('-1,000.00', '+1,000.00');
  const strict = payoutHistoryTargets(inspectKPayScreen(withIncoming), job, 9 * 60_000);
  assert.equal(strict.length, 1);
  assert.equal(strict[0].payment.occurredAt, '2026-11-30T02:42:00.000Z');
});

test('desktop notification capture keeps an entire burst and ignores unrelated notifications', t => {
  const { notificationDump } = require('./android-notification-fixture.cjs');
  const { parseNotifications } = require('../app/notifications.cjs');
  const ledger = openLedger(t);
  const complete = Array.from({ length: 120 }, (_, index) => ({
    id: index,
    text: 'Payment received',
    bigText: alert(index).text,
    time,
  }));
  const dump = notificationDump(...complete,
    { id: 301, text: 'You received 8,000 MMK', time },
    { id: 302, text: 'You received 9,000 MMK', packageName: 'com.example.other' },
    { id: 303, text: 'You received a verification code' },
    { id: 304, text: 'You sent 10,000 MMK' },
    { id: 305, text: 'Hidden', redacted: true },
  );
  const captured = parseNotifications(dump, time);
  assert.equal(captured.events.length, 121);
  assert.equal(captured.hidden, 1);
  assert.equal(ledger.ingestAlerts({ phoneSerial: account.phoneSerial }, captured.events), 121);
  assert.equal(ledger.state.rows.filter(row => row.status === 'unassigned').length, 121);
  assert.equal(ledger.ingestAlerts({ phoneSerial: account.phoneSerial }, parseNotifications(dump, time + 1000).events), 0);

  ledger.pairAccount(account);
  assert.equal(ledger.state.rows.filter(row => row.status === 'queued').length, 120);
  assert.equal(ledger.state.rows.filter(row => row.status === 'needs-receipt').length, 1);
  assert.equal(ledger.ingestAlerts(account, captured.events), 0);
  assert.ok(ledger.state.rows.every(row => row.paymentAccountId === account.paymentAccountId));
  assert.throws(() => parseNotifications('Permission Denial: cannot dump notification'));
});

test('grouped KPay notifications keep multiple equal amounts without readding a child', t => {
  const { notificationDump } = require('./android-notification-fixture.cjs');
  const { parseNotifications } = require('../app/notifications.cjs');
  const text = 'You received 5,000 MMK';
  const summary = { id: 2, flags: 'GROUP_SUMMARY', textLines: [text, text] };
  const ledger = openLedger(t);
  ledger.ingestAlerts(account, parseNotifications(notificationDump({
    id: 1, text, time,
  }, summary)).events);
  assert.equal(ledger.state.rows.length, 2);
  ledger.ingestAlerts(account, parseNotifications(notificationDump({
    ...summary, time: time + 1000,
  })).events);
  assert.equal(ledger.state.rows.length, 2);
  assert.ok(ledger.state.rows.every(row => row.status === 'needs-receipt'));
});

test('helper-free tap guard only accepts an awake, unlocked current Android user', () => {
  const { screenUnlocked } = require('../app/phone.cjs');
  assert.equal(screenUnlocked('mWakefulness=Awake', ' User "Owner" (id=0, flags=0x1) (current): deviceLocked=0', ''), true);
  assert.equal(screenUnlocked('mWakefulness=Awake', ' User "Owner" (current): deviceLocked=1\n User "Work": deviceLocked=0', ''), false);
  assert.equal(screenUnlocked('mWakefulness=Asleep', ' User "Owner" (current): deviceLocked=0', ''), false);
  assert.equal(screenUnlocked('mWakefulness=Awake', ' User "Owner" (current): deviceLocked=0', 'isStatusBarKeyguard=true'), false);
});

test('USB discovery returns separate phones and ignores network devices and emulators', () => {
  const { parseUsbPhones } = require('../app/phone.cjs');
  const output = [
    'List of devices attached',
    'SAMSUNG-A device usb:34668544X model:SM_A175F transport_id:2',
    'SAMSUNG-B unauthorized usb:34668560X transport_id:3',
    'SAMSUNG-C offline usb:34668562X transport_id:4',
    'emulator-5554 device model:Android_SDK transport_id:5',
    '192.168.0.7:5555 device model:SM_A175F transport_id:6',
  ].join('\n');
  assert.deepEqual(parseUsbPhones(output).map(device => [device.serial, device.state, device.transportId]), [
    ['SAMSUNG-A', 'device', '2'],
    ['SAMSUNG-B', 'unauthorized', '3'],
    ['SAMSUNG-C', 'offline', '4'],
  ]);
});

test('an existing desktop pairing migrates and adding a second keeps both accounts separate', t => {
  const original = openLedger(t);
  const legacy = structuredClone(original.state);
  delete legacy.settings.pairings;
  legacy.settings.account = account;
  fs.writeFileSync(original.file, JSON.stringify(legacy));
  const ledger = new Ledger(original.directory);
  assert.deepEqual(ledger.pairingFor(account.phoneSerial), account);

  const second = { ...account, phoneSerial: 'OTHER-SAMSUNG', paymentAccountId: 'f86e2fbf-f456-4bc7-8aa2-bbe295c1713b' };
  ledger.setPhoneName(account.phoneSerial, '  Front desk  ');
  ledger.setPhoneName(second.phoneSerial, 'Backup phone');
  ledger.setPhoneName(second.phoneSerial, '');
  ledger.ingestAlerts({ phoneSerial: second.phoneSerial }, [alert(1)]);
  ledger.ingestAlerts(account, [alert(1)]);
  ledger.pairAccount(second);
  const restored = new Ledger(original.directory);
  assert.deepEqual(restored.state.settings.pairings, [account, second]);
  assert.equal(restored.phoneNameFor(account.phoneSerial), 'Front desk');
  assert.equal(restored.phoneNameFor(second.phoneSerial), undefined);
  assert.equal(restored.state.rows.length, 2);
  assert.notEqual(restored.state.rows[0].key, restored.state.rows[1].key);
  assert.deepEqual(new Set(restored.state.rows.map(row => row.paymentAccountId)), new Set([account.paymentAccountId, second.paymentAccountId]));
});

test('account notes persist by bank account and server across phone re-pairing', t => {
  const ledger = openLedger(t);
  const otherServer = { ...account, baseUrl: 'https://other.example.test/api' };
  const replacementPhone = { ...account, phoneSerial: 'REPLACEMENT-SAMSUNG' };
  assert.equal(ledger.accountNote(account), '');

  ledger.setAccountNote(account, '  Evening shift\nDeposits  ');
  ledger.setAccountNote(otherServer, 'Other server');
  ledger.pairAccount(replacementPhone);
  assert.throws(() => ledger.setAccountNote(account, 'a'.repeat(1001)), /1,000 characters/);

  const restored = new Ledger(ledger.directory);
  assert.equal(restored.accountNote(replacementPhone), 'Evening shift\nDeposits');
  assert.equal(restored.accountNote(otherServer), 'Other server');
  restored.setAccountNote(replacementPhone, '   ');
  const cleared = new Ledger(ledger.directory);
  assert.equal(cleared.accountNote(account), '');
  assert.equal(cleared.accountNote(otherServer), 'Other server');
});
