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
const path = require('node:path');
const { historyXML, receiptXML } = require(${JSON.stringify(require.resolve('./android-receipt-fixture.cjs'))});
const args = process.argv.slice(2);
const phones = JSON.parse(fs.readFileSync(process.env.FAKE_ADB_PHONES, 'utf8'));
if (args[0] === 'devices' && args[1] === '-l') {
  if (phones === null) process.exit(1);
  console.log('List of devices attached');
  for (const phone of phones) {
    console.log(phone.serial + ' ' + (phone.state ?? 'device') + ' usb:3466854' + phone.transport + 'X model:Galaxy_A transport_id:' + phone.transport);
  }
} else if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'dumpsys' &&
    args[4] === 'notification' && args.includes('--package') && args.includes('com.kbzbank.kpaycustomer')) {
  const phone = phones.find(phone => phone.serial === args[1]);
  if (!phone) process.exit(1);
  console.log(phone.dump);
} else {
  const phone = phones?.find(item => item.serial === args[1]);
  if (!phone?.receipts) process.exit(1);
  const state = path.join(path.dirname(process.env.FAKE_ADB_PHONES), phone.serial + '.view');
  const selected = fs.existsSync(state) ? phone.receipts[Number(fs.readFileSync(state, 'utf8'))] : undefined;
  const command = args.slice(2).join(' ');
  if (command === 'shell dumpsys window') {
    const activity = selected ? 'HistoryDetailActivity' : 'RecordActivity';
    console.log('mCurrentFocus=Window{fake u0 com.kbzbank.kpaycustomer/com.huawei.kbz.ui.' + activity + '}');
  } else if (command === 'shell dumpsys power') console.log('mWakefulness=Awake');
  else if (command === 'shell dumpsys trust') console.log('User 0 (current) deviceLocked=false');
  else if (command.startsWith('exec-out cat ')) console.log(selected ? receiptXML(selected) : historyXML(phone.receipts));
  else if (command === 'exec-out screencap -p' && selected) process.stdout.write(fs.readFileSync(process.env.FAKE_ADB_PNG));
  else if (command.startsWith('shell input tap ') && !selected) {
    const index = Math.floor((Number(args[6]) - 520) / 200);
    if (!phone.receipts[index]) process.exit(1);
    fs.writeFileSync(state, String(index));
  } else if (command === 'shell input keyevent KEYCODE_BACK') {
    fs.unlinkSync(state);
    fs.appendFileSync(state + '.reviewed', selected.code + '\\n');
  }
  else if (!command.startsWith('shell uiautomator dump ') && !command.startsWith('shell rm -f ')) process.exit(1);
}
`, { mode: 0o700 });

  const seen = [];
  const uploads = [];
  const receiptA = { code: 'KBZ0000006', amount: 13000, time: '09:18:00' };
  const receiptB = { code: 'KBZ0000007', amount: 25000, time: '09:19:00' };
  const wrongReceipt = { code: 'KBZ0000008', amount: 26000, time: '09:20:00' };
  const screenshotCodes = new Set([receiptA.code, receiptB.code, 'KBZ0000009']);
  const screenshotFile = path.join(temporary, 'receipt.png');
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
        idempotencyKey: event.idempotencyKey,
        transactionId: event.idempotencyKey.slice(0, 32).replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-'),
        outcome: 'matched', state: 'MATCHED', matchStatus: 'MATCHED', screenshotWanted: screenshotCodes.has(event.txCode),
      }));
      response.end(JSON.stringify({ success: true, data: { results } }));
    } else if (request.url.endsWith('/screenshot')) {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      const headers = { 'Content-Type': request.headers['content-type'] };
      const form = await new Response(Buffer.concat(buffers), { headers }).formData();
      uploads.push({ key: form.get('idempotencyKey'), serial: form.get('deviceSerial'), size: form.get('file').size });
      response.end(JSON.stringify({ success: true, data: {} }));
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
      FAKE_ADB_PNG: screenshotFile,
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
    const phoneCards = page.getByRole('list', { name: 'Phone connections' }).locator('li');
    await page.getByText('2 phones connected', { exact: true }).waitFor();
    await phoneCards.filter({ hasText: phoneA.serial }).getByText('Connected', { exact: true }).waitFor();
    await phoneCards.filter({ hasText: phoneB.serial }).getByText('Connected', { exact: true }).waitFor();
    await page.getByText('6 payments tracked').waitFor();
    assert.equal(seen.length, 0);
    assert.equal(await page.getByText('Pair receiving account', { exact: true }).count(), 6);
    await page.locator('#server-status').filter({ hasText: /^Connected$/ }).waitFor();
    savePhones(phoneA);
    await phoneCards.filter({ hasText: phoneB.serial }).getByText('Disconnected', { exact: true }).waitFor();
    savePhones(phoneA, phoneB);
    await phoneCards.filter({ hasText: phoneB.serial }).getByText('Connected', { exact: true }).waitFor();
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
    const frontDesk = phoneCards.filter({ hasText: 'Front desk' });
    const backup = phoneCards.filter({ hasText: phoneB.serial });
    await frontDesk.getByText('Disconnected', { exact: true }).waitFor();
    await frontDesk.getByText(firstAccount.accountName, { exact: true }).waitFor();
    await backup.getByText('Connected', { exact: true }).waitFor();
    assert.equal(await page.locator('#settings-dialog').evaluate(dialog => dialog.open), false);
    await page.getByRole('button', { name: 'Matched 6' }).waitFor();
    assert.equal(seen.at(-1).paymentAccountId, newAccount.id);
    savePhones({ ...phoneA, transport: 103 }, phoneB);
    await page.getByText('2 phones connected', { exact: true }).waitFor();
    await frontDesk.getByText('Connected', { exact: true }).waitFor();
    await page.getByText('7 payments tracked').waitFor();
    assert.equal(seen.length, 6);
    await page.getByRole('button', { name: 'Pause monitoring' }).click();
    await page.getByText('2 phones paired · Monitoring paused').waitFor();
    savePhones({ ...phoneA, state: 'unauthorized' }, { ...phoneB, state: 'offline' });
    await frontDesk.getByText('Allow USB debugging', { exact: true }).waitFor();
    await backup.getByText('Offline', { exact: true }).waitFor();
    fs.writeFileSync(deviceData, 'null');
    await frontDesk.getByText('Status unavailable', { exact: true }).waitFor();
    await backup.getByText('Status unavailable', { exact: true }).waitFor();
    savePhones({ ...phoneA, transport: 103 }, phoneB);
    await frontDesk.getByText('Connected', { exact: true }).waitFor();
    await backup.getByText('Connected', { exact: true }).waitFor();
    if (process.env.BANK_MONITOR_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.BANK_MONITOR_TEST_SCREENSHOT });
    }
    const png = await app.evaluate(({ nativeImage }) => {
      const data = Buffer.alloc(200 * 200 * 4);
      for (let pixel = 0; pixel < 200 * 200; pixel += 1) {
        data.fill((pixel ^ (pixel >> 4)) % 256, pixel * 4, pixel * 4 + 3);
        data[pixel * 4 + 3] = 255;
      }
      return nativeImage.createFromBitmap(data, { width: 200, height: 200 }).toPNG().toString('base64');
    });
    fs.writeFileSync(screenshotFile, Buffer.from(png, 'base64'));
    const fixtureAlert = (id, receipt, code = receipt.code) => ({
      id, text: `You received ${receipt.amount} MMK\nTxn ID: ${code}\n2026-11-30 ${receipt.time}`,
      time: Date.parse(`2026-11-30T${receipt.time}+06:30`),
    });
    savePhones(
      { ...phoneA, transport: 103, receipts: [receiptA], dump: notificationDump(...alerts, fixtureAlert(5, receiptA)) },
      { ...phoneB, receipts: [receiptB, wrongReceipt], dump: notificationDump(...secondAlerts, {
        id: 4, text: `You received ${receiptB.amount} MMK`, time: Date.parse('2026-11-30T09:19:14+06:30'),
      },
        fixtureAlert(5, wrongReceipt, 'KBZ0000009')) },
    );
    await page.getByRole('button', { name: 'Resume monitoring' }).click();
    await page.getByRole('button', { name: 'Matched 9' }).waitFor({ timeout: 20_000 });
    const deadline = Date.now() + 20_000;
    const reviewed = path.join(temporary, phoneB.serial + '.view.reviewed');
    const openedWrongReceipt = () => fs.existsSync(reviewed) && fs.readFileSync(reviewed, 'utf8').includes(wrongReceipt.code);
    while ((uploads.length < 2 || !openedWrongReceipt()) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(openedWrongReceipt(), 'The mismatched history receipt was inspected and closed.');
    const expected = [receiptA, receiptB].map(receipt => {
      const event = seen.find(entry => entry.txCode === receipt.code);
      return { key: event.idempotencyKey, serial: event.deviceSerial, size: Buffer.from(png, 'base64').length };
    });
    assert.deepEqual(uploads.toSorted((left, right) => left.serial.localeCompare(right.serial)), expected);
    assert.equal(fs.existsSync(path.join(temporary, phoneA.serial + '.view')), false);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
