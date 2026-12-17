const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { _electron } = require('playwright');
const { notificationDump } = require('./android-notification-fixture.cjs');

test('Electron enters 1 in an isolated dummy input', { timeout: 15_000 }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-bank-input-test-'));
  const entry = path.join(temporary, 'main.cjs');
  fs.writeFileSync(entry, `
const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: false });
  return window.loadURL('about:blank');
});
`);

  let app;
  try {
    app = await _electron.launch({ args: [entry, '--user-data-dir=' + path.join(temporary, 'profile')] });
    const testPage = await app.firstWindow();
    await testPage.setContent('<label>Test input <input inputmode="numeric"></label>');
    const input = testPage.getByRole('textbox', { name: 'Test input' });
    assert.equal(await input.inputValue(), '');
    await input.fill('1');
    assert.equal(await input.inputValue(), '1');
  } finally {
    await app?.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('Electron opens KPay History and uploads a burst of receipts across two USB phones', { timeout: 75_000 }, async t => {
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
  const phoneA = { serial: 'TEST-SAMSUNG-A', transport: 101, receipts: [], dump: notificationDump(...alerts) };
  const phoneB = { serial: 'TEST-SAMSUNG-B', transport: 102, receipts: [], asleep: true, dump: notificationDump(...secondAlerts) };
  const savePhones = (...phones) => fs.writeFileSync(deviceData, JSON.stringify(phones));
  savePhones(phoneA, phoneB);
  const executable = path.join(temporary, 'adb');
  fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { homeXML, historyXML, receiptXML } = require(${JSON.stringify(require.resolve('./android-receipt-fixture.cjs'))});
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
} else if (args[0] === '-t') {
  const phone = phones?.find(item => String(item.transport) === args[1]);
  if (!phone) process.exit(1);
  const command = args.slice(2).join(' ');
  const wakeFile = path.join(path.dirname(process.env.FAKE_ADB_PHONES), phone.serial + '.woken');
  if (command === 'shell input keyevent KEYCODE_WAKEUP' && phone.asleep) fs.writeFileSync(wakeFile, 'yes');
  else if (!phone.locked && command === 'shell input tap 540 154') fs.writeFileSync(wakeFile + '.tap', 'yes');
  else process.exit(1);
} else {
  const phone = phones?.find(item => item.serial === args[1]);
  if (!phone?.receipts) process.exit(1);
  const state = path.join(path.dirname(process.env.FAKE_ADB_PHONES), phone.serial + '.view');
  const selected = fs.existsSync(state) ? phone.receipts[Number(fs.readFileSync(state, 'utf8'))] : undefined;
  const history = !phone.startOnHome || fs.existsSync(state + '.history');
  const outside = phone.startOutside && !fs.existsSync(state + '.launched');
  const chat = phone.chatOver && !outside && !fs.existsSync(state + '.leftChat');
  const olderPage = phone.pageHistory && fs.existsSync(state + '.older');
  const visibleReceipts = phone.pageHistory ? [phone.receipts[olderPage ? 1 : 0]] : phone.receipts;
  const command = args.slice(2).join(' ');
  if (command === 'shell dumpsys window') {
    if (fs.existsSync(state + '.transition')) {
      fs.unlinkSync(state + '.transition');
      console.log('mCurrentFocus=null');
    } else {
      const activity = selected ? 'HistoryDetailActivity' : history ? 'RecordActivity' : 'MainActivityNew';
      const component = outside ? 'com.example.launcher/.Home'
        : chat ? 'com.kbzbank.kpaycustomer/com.huawei.kbz.chat.chat_room.ChatActivity'
        : 'com.kbzbank.kpaycustomer/com.huawei.kbz.ui.' + activity;
      console.log('mCurrentFocus=Window{fake u0 ' + component + '}');
    }
  } else if (command === 'shell dumpsys power') {
    const wakeFile = path.join(path.dirname(process.env.FAKE_ADB_PHONES), phone.serial + '.woken');
    console.log('mWakefulness=' + (phone.asleep && !fs.existsSync(wakeFile) ? 'Asleep' : 'Awake'));
  }
  else if (command === 'shell dumpsys trust') console.log('User 0 (current) deviceLocked=' + Boolean(phone.locked));
  else if (command.startsWith('shell am start ') && outside && !phone.locked && command.endsWith('-p com.kbzbank.kpaycustomer')) {
    fs.writeFileSync(state + '.launched', 'yes');
  }
  else if (chat && !phone.locked && command === 'shell input keyevent KEYCODE_BACK') {
    fs.writeFileSync(state + '.leftChat', phone.chatOver);
    if (phone.chatOver === 'history') fs.writeFileSync(state + '.history', 'yes');
    fs.writeFileSync(state + '.transition', 'yes');
  }
  else if (chat) {
    fs.writeFileSync(state + '.unexpectedChatAction', 'yes');
    process.exit(1);
  }
  else if (command.startsWith('exec-out cat ')) console.log(selected ? receiptXML(selected) : history ? historyXML(visibleReceipts, phone.pageHistory) : homeXML());
  else if (command === 'exec-out screencap -p' && selected) process.stdout.write(fs.readFileSync(process.env.FAKE_ADB_PNG));
  else if (command === 'shell input tap 945 1000' && !history && !outside && !phone.locked) {
    fs.writeFileSync(state + '.history', 'yes');
    fs.writeFileSync(state + '.transition', 'yes');
  }
  else if (command.startsWith('shell input swipe ') && history && !selected && phone.pageHistory && !phone.locked) {
    if (Number(args[6]) > Number(args[8])) fs.writeFileSync(state + '.older', 'yes');
    else fs.rmSync(state + '.older', { force: true });
  }
  else if (command.startsWith('shell input tap ') && !selected) {
    if (outside || !history || phone.locked) process.exit(1);
    const index = Math.floor((Number(args[6]) - 520) / 200);
    if (!visibleReceipts[index]) process.exit(1);
    fs.writeFileSync(state, String(index + Number(!!olderPage)));
    fs.writeFileSync(state + '.transition', 'yes');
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
  const today = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Yangon', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format();
  const receiptA2 = { code: 'KBZ0000010', amount: 13000, time: '09:18:01', date: today, today: true };
  const receiptB = { code: 'KBZ0000007', amount: 25000, time: '09:19:00' };
  const wrongReceipt = { code: 'KBZ0000008', amount: 26000, time: '09:20:00' };
  const screenshotCodes = new Set([receiptA.code, receiptA2.code, receiptB.code, 'KBZ0000009']);
  const screenshotFile = path.join(temporary, 'receipt.png');
  const storedEvents = new Map();
  let delayedDepositSubmitted = false;
  const firstAccount = {
    id: '84c79ee2-026b-4218-8595-fc8c4aefcf06', type: 'KBZPay', accountName: 'Test receiving account',
  };
  const newAccount = {
    id: '4f5d1828-22ec-496b-ab4b-0c7774864d0a', type: 'KBZPay', accountName: 'New receiving account',
  };
  let availableAccounts = [firstAccount];
  let queuedPayout;
  const payoutReports = [];
  let dispatchRequests = 0;
  const server = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.headers.authorization !== 'Bearer ' + 'test-token'.repeat(4)) {
      response.writeHead(401).end('{}');
    } else if (request.url.endsWith('/accounts')) {
      response.end(JSON.stringify({ success: true, data: availableAccounts }));
    } else if (request.url.endsWith('/payout-preparations/claim')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { paymentAccountId, protocolVersion } = JSON.parse(Buffer.concat(chunks));
      const job = protocolVersion === 2 && paymentAccountId === firstAccount.id ? queuedPayout : null;
      if (job) queuedPayout = undefined;
      response.end(JSON.stringify({ success: true, data: { job: job ?? null } }));
    } else if (request.url.endsWith('/payout-preparations/waiting-for-receipt')) {
      response.end(JSON.stringify({ success: true, data: { job: null } }));
    } else if (request.url.endsWith('/dispatch')) {
      dispatchRequests++;
      response.writeHead(409).end('{}');
    } else if (request.url.endsWith('/payout-preparations/test-withdrawal/result')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      payoutReports.push(JSON.parse(Buffer.concat(chunks)));
      response.end(JSON.stringify({ success: true, data: { recorded: true, state: 'BLOCKED' } }));
    } else if (request.url.endsWith('/match')) {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      const { events } = JSON.parse(Buffer.concat(buffers));
      seen.push(...events);
      const results = events.map(event => {
        const transactionId = event.idempotencyKey.slice(0, 32).replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-');
        const waiting = event.txCode === receiptA2.code;
        const result = { idempotencyKey: event.idempotencyKey, transactionId,
          outcome: waiting ? 'stored_unmatched' : 'matched', state: waiting ? 'UNMATCHED' : 'MATCHED',
          matchStatus: waiting ? null : 'MATCHED', screenshotWanted: screenshotCodes.has(event.txCode) };
        storedEvents.set(transactionId, { result, waiting });
        return result;
      });
      response.end(JSON.stringify({ success: true, data: { results } }));
    } else if (request.url.endsWith('/status')) {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      const { transactions } = JSON.parse(Buffer.concat(buffers));
      const results = transactions.flatMap(({ transactionId, idempotencyKey }) => {
        const stored = storedEvents.get(transactionId);
        if (!stored || stored.result.idempotencyKey !== idempotencyKey) return [];
        const result = { ...stored.result, screenshotWanted: stored.result.screenshotWanted &&
          !uploads.some(upload => upload.key === idempotencyKey) };
        return [stored.waiting && delayedDepositSubmitted ? {
          ...result, state: 'MATCHED', matchStatus: 'MATCHED', depositId: 'submitted-later',
        } : result];
      });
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
    await page.getByText('Automatic on 2 phones').waitFor();
    await phoneCards.filter({ hasText: 'Front desk' }).getByText('Screen tapped', { exact: true }).waitFor();
    await phoneCards.filter({ hasText: phoneB.serial }).getByText('Wake signal sent', { exact: true }).waitFor();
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
    assert.equal(await page.locator('#tap-status').textContent(), 'Monitoring paused');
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
    const burstA = {
      ...phoneA, transport: 103, chatOver: 'home', startOnHome: true, pageHistory: true, receipts: [receiptA, receiptA2],
      dump: notificationDump(...alerts, fixtureAlert(5, receiptA), {
        id: 6, text: 'Received', title: 'Transaction Message',
        time: Date.parse(`${today.split('/').reverse().join('-')}T09:18:02+06:30`),
      }),
    };
    const burstB = {
      ...phoneB, chatOver: 'history', startOnHome: true, startOutside: true, receipts: [receiptB, wrongReceipt], dump: notificationDump(...secondAlerts, {
        id: 4, text: `You received ${receiptB.amount} MMK`, time: Date.parse('2026-11-30T09:19:14+06:30'),
      },
      fixtureAlert(5, wrongReceipt, 'KBZ0000009')),
    };
    savePhones(burstA, { ...burstB, locked: true });
    await page.getByRole('button', { name: 'Resume monitoring' }).click();
    await backup.getByText('Receipt capture paused · phone locked or asleep').waitFor();
    const firstDeadline = Date.now() + 14_000;
    while (uploads.length < 2 && Date.now() < firstDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(uploads.length, 2, 'Both receipts on the unlocked phone uploaded.');
    assert.ok(uploads.every(upload => upload.serial === phoneA.serial));
    assert.equal(fs.existsSync(path.join(temporary, phoneB.serial + '.view.launched')), false);
    savePhones(burstA, burstB);
    await page.getByRole('button', { name: 'Matched 9' }).waitFor({ timeout: 20_000 });
    const deadline = Date.now() + 18_000;
    const reviewed = path.join(temporary, phoneB.serial + '.view.reviewed');
    const openedWrongReceipt = () => fs.existsSync(reviewed) && fs.readFileSync(reviewed, 'utf8').includes(wrongReceipt.code);
    while ((uploads.length < 3 || !openedWrongReceipt()) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(openedWrongReceipt(), 'The mismatched history receipt was inspected and closed.');
    const expected = [receiptA, receiptA2, receiptB].map(receipt => {
      const event = seen.find(entry => entry.txCode === receipt.code);
      return { key: event.idempotencyKey, serial: event.deviceSerial, size: Buffer.from(png, 'base64').length };
    });
    for (const phone of [burstA, burstB]) {
      const view = path.join(temporary, phone.serial + '.view');
      assert.equal(fs.readFileSync(view + '.leftChat', 'utf8'), phone.chatOver);
      assert.equal(fs.existsSync(view + '.unexpectedChatAction'), false, 'Chat only receives Back.');
    }
    const fromPlainAlert = seen.find(event => event.txCode === receiptA2.code);
    assert.equal(fromPlainAlert.amount, receiptA2.amount);
    assert.equal(fromPlainAlert.counterparty, 'Sample Sender');
    assert.equal(fromPlainAlert.counterpartyAccount, undefined);
    const byKey = (left, right) => left.key.localeCompare(right.key);
    assert.deepEqual(uploads.toSorted(byKey), expected.toSorted(byKey));
    assert.equal(fs.existsSync(path.join(temporary, phoneA.serial + '.view')), false);
    assert.ok(await page.getByText('Waiting for deposit', { exact: true }).isVisible());
    const submissions = seen.filter(event => event.txCode === receiptA2.code).length;
    delayedDepositSubmitted = true;
    await page.getByRole('button', { name: 'Matched 10' }).waitFor({ timeout: 18_000 });
    assert.equal(seen.filter(event => event.txCode === receiptA2.code).length, submissions);
    const performanceLog = fs.readFileSync(path.join(temporary, 'profile', 'deposit-performance.jsonl'), 'utf8');
    for (const sensitive of [phoneA.serial, phoneB.serial, receiptA.code, receiptA2.code, receiptB.code, 'Sample Sender', 'test-token']) {
      assert.ok(!performanceLog.includes(sensitive), 'Timing records must not include any transaction or device data.');
    }
    const timings = performanceLog.trim().split('\n').map(line => JSON.parse(line));
    const saved = timings.filter(entry => entry.result === 'saved');
    assert.equal(saved.length, 3);
    assert.ok(timings.some(entry => entry.result === 'detected' && entry.ms.notificationRead >= 0));
    for (const entry of saved) {
      assert.ok(entry.ms.screenshot >= 0 && entry.ms.receiptVerify >= 0 && entry.ms.save >= 0);
      assert.ok(entry.xmlReads >= 2 && entry.fileFallbacks > 0);
      assert.ok(timings.some(item => item.attempt === entry.attempt && item.result === 'uploaded'));
    }
    // A deliberately incomplete withdrawal must reach the paired phone card
    // and stop at local validation before any payment is authorized.
    queuedPayout = { id: 'test-withdrawal', phoneNumber: '', amount: '50.00' };
    const reason = 'The withdrawal details are incomplete or invalid.';
    await frontDesk.getByText(reason, { exact: true }).waitFor({ timeout: 12_000 });
    assert.equal(await backup.getByText(reason, { exact: true }).count(), 0);
    assert.deepEqual(payoutReports, [{ reason }]);
    assert.equal(dispatchRequests, 0);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
