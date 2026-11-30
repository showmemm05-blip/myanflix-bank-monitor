const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { _electron } = require('playwright');
const { notificationDump } = require('./android-notification-fixture.cjs');

test('Electron monitors two USB phones and routes payments to their own receiving accounts', { timeout: 60_000 }, async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-bank-electron-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const alerts = Array.from({ length: 4 }, (_, index) => ({
    id: index + 1,
    text: index === 3 ? 'You received 12,000 MMK' : 'Payment received',
    bigText: index === 3 ? undefined
      : `You received 12,000 MMK\nTxn ID: KBZ000000${index}\n2026-11-30 09:15:00\nSender name: Test Sender\nSender phone: 09000000000`,
  }));
  const secondAlerts = [
    { id: 1, text: 'You received 24,000 MMK\nTxn ID: KBZ0000000\n2026-11-30 09:16:00' },
    { id: 2, text: 'You received 24,000 MMK\nTxn ID: KBZ0000004\n2026-11-30 09:16:00' },
  ];
  const deviceData = path.join(temporary, 'phones.json');
  const phoneA = { serial: 'TEST-SAMSUNG-A', transport: 101, dump: notificationDump(...alerts) };
  const phoneB = { serial: 'TEST-SAMSUNG-B', transport: 102, dump: notificationDump(...secondAlerts) };
  const savePhones = (...phones) => fs.writeFileSync(deviceData, JSON.stringify(phones));
  savePhones(phoneA, phoneB);
  const executable = path.join(temporary, 'adb');
  fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const phones = JSON.parse(fs.readFileSync(process.env.FAKE_ADB_PHONES, 'utf8'));
if (args[0] === 'devices' && args[1] === '-l') {
  console.log('List of devices attached');
  for (const phone of phones) {
    console.log(phone.serial + ' device usb:3466854' + phone.transport + 'X model:Galaxy_A transport_id:' + phone.transport);
  }
} else if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'dumpsys' &&
    args[4] === 'notification' && args.includes('--package') && args.includes('com.kbzbank.kpaycustomer')) {
  const phone = phones.find(phone => phone.serial === args[1]);
  if (!phone) process.exit(1);
  console.log(phone.dump);
} else process.exit(1);
`, { mode: 0o700 });

  const seen = [];
  const firstAccount = {
    id: '84c79ee2-026b-4218-8595-fc8c4aefcf06', type: 'KBZPay', accountName: 'Test receiving account',
  };
  const newAccount = {
    id: '4f5d1828-22ec-496b-ab4b-0c7774864d0a', type: 'KBZPay', accountName: 'New receiving account',
  };
  let availableAccounts = [firstAccount];
  const server = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.headers.authorization !== 'Bearer ' + 'test-token'.repeat(4)) {
      response.writeHead(401).end('{}');
    } else if (request.url.endsWith('/accounts')) {
      response.end(JSON.stringify({ success: true, data: availableAccounts }));
    } else if (request.url.endsWith('/match')) {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      const { events } = JSON.parse(Buffer.concat(buffers));
      seen.push(...events);
      const results = events.map(event => ({
        idempotencyKey: event.idempotencyKey, transactionId: event.idempotencyKey.slice(0, 32),
        outcome: 'matched', state: 'MATCHED', matchStatus: 'MATCHED', screenshotWanted: false,
      }));
      response.end(JSON.stringify({ success: true, data: { results } }));
    } else {
      response.writeHead(404).end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const app = await _electron.launch({
    args: [path.join(__dirname, '..'), '--user-data-dir=' + path.join(temporary, 'profile')],
    env: {
      ...process.env,
      FAKE_ADB_PHONES: deviceData,
      BANK_MONITOR_ADB: executable,
      BANK_MONITOR_TOKEN: 'test-token'.repeat(4),
      BANK_MONITOR_API_URL: `http://127.0.0.1:${server.address().port}/api`,
    },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.getByText('2 phones connected', { exact: true }).waitFor();
    await page.getByText('6 payments tracked').waitFor();
    assert.equal(seen.length, 0);
    assert.equal(await page.getByText('Pair receiving account', { exact: true }).count(), 6);
    await page.getByText('Connected', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open setup' }).click();
    await page.getByText('Reading KPay alerts over USB', { exact: true }).first().waitFor();
    const nameField = page.getByLabel('Phone name (optional)');
    await page.getByRole('button', { name: new RegExp(`Rename.*${phoneA.serial}`) }).click();
    await nameField.fill('Front desk');
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('button', { name: /Rename Front desk/ }).waitFor();
    await page.getByRole('button', { name: new RegExp(`Rename.*${phoneB.serial}`) }).click();
    await nameField.fill('Backup phone');
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('button', { name: /Rename Backup phone/ }).waitFor();
    await page.getByRole('button', { name: /Rename Backup phone/ }).click();
    await nameField.fill('');
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('button', { name: /Rename Galaxy A · TEST-SAMSUNG-B/ }).waitFor();
    const accountPicker = page.getByLabel('KPay receiving account');
    const phonePicker = page.getByRole('combobox', { name: /^USB phone/ });
    assert.equal(await phonePicker.locator('option', { hasText: 'Front desk' }).getAttribute('value'), phoneA.serial);
    await phonePicker.selectOption(phoneA.serial);
    await accountPicker.selectOption(firstAccount.id);
    availableAccounts = [firstAccount, newAccount];
    await page.getByRole('button', { name: 'Refresh accounts' }).click();
    await accountPicker.locator('option', { hasText: newAccount.accountName }).waitFor({ state: 'attached' });
    assert.equal(await accountPicker.inputValue(), firstAccount.id);
    await page.getByRole('button', { name: 'Pair connected phone' }).click();

    await page.locator('#phone-list li').filter({ hasText: phoneA.serial })
      .getByText(firstAccount.accountName, { exact: true }).waitFor();
    await phonePicker.selectOption(phoneB.serial);
    await accountPicker.selectOption(newAccount.id);
    await page.getByRole('button', { name: 'Pair connected phone' }).click();
    await page.getByText('2 phones paired').waitFor();
    await page.getByRole('button', { name: 'Matched 5' }).waitFor();
    assert.equal(seen.length, 5);
    assert.equal(seen.find(event => event.deviceSerial === phoneA.serial).counterpartyAccount, '09000000000');
    assert.ok(seen.every(event =>
      event.deviceSerial === phoneA.serial ? event.paymentAccountId === firstAccount.id
        : event.deviceSerial === phoneB.serial && event.paymentAccountId === newAccount.id));
    assert.equal(new Set(seen.map(event => event.idempotencyKey)).size, 5);

    await page.getByLabel('Filter payments by receiving account').selectOption(newAccount.id);
    assert.equal(await page.locator('tbody tr').count(), 2);
    await page.getByLabel('Filter payments by receiving account').selectOption(firstAccount.id);
    assert.equal(await page.locator('tbody tr').count(), 4);
    await page.getByRole('button', { name: 'Needs attention 1' }).click();
    assert.equal(await page.locator('tbody tr').count(), 1);
    await page.getByRole('button', { name: /^View payment/ }).click();
    await page.getByRole('button', { name: 'Complete receipt' }).click();
    assert.equal(await page.getByLabel('Amount in MMK').inputValue(), '12000');
    await page.getByRole('button', { name: 'Close receipt' }).click();
    await page.getByLabel('Filter payments by receiving account').selectOption('');
    await page.getByRole('button', { name: 'All 6' }).click();

    phoneB.dump = notificationDump(...secondAlerts, {
      id: 3, text: 'You received 24,000 MMK\nTxn ID: KBZ0000005\n2026-11-30 09:17:00',
    });
    savePhones(phoneB);
    await page.getByText('1 phone connected', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Matched 6' }).waitFor();
    assert.equal(seen.at(-1).paymentAccountId, newAccount.id);
    savePhones({ ...phoneA, transport: 103 }, phoneB);
    await page.getByText('2 phones connected', { exact: true }).waitFor();
    await page.getByText('7 payments tracked').waitFor();
    assert.equal(seen.length, 6);
    if (process.env.BANK_MONITOR_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.BANK_MONITOR_TEST_SCREENSHOT });
    }
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
