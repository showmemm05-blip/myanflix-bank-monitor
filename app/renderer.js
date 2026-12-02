const $ = id => document.getElementById(id);
const api = (channel, value) => window.monitor[channel](value);
const PAGE_SIZE = 40;
const bankDate = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Yangon',
});
const bankDateTime = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23', timeZone: 'Asia/Yangon',
});
const money = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

let data = { rows: [], accounts: [], phones: [], pairings: [], monitoring: true };
let filter = 'all';
let page = 0;
let renderedRows;
let selectedPayment;
let receipt;
let preview;
let point;
let toastTimer;
let renderedPhones;
let renderedDashboardPhones;
let refreshingAccounts = false;
let lastAccountRefresh = 0;
let editingPhone;
const busyButtons = new Set();

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function stamp(date) {
  return date ? bankDate.format(new Date(date)) : '—';
}

function localInput(date) {
  if (!date) return '';
  const fields = Object.fromEntries(bankDateTime.formatToParts(new Date(date)).map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}`;
}

const labels = {
  unassigned: 'Pair receiving account',
  'needs-receipt': 'Needs receipt',
  queued: 'Queued',
  stored: 'Waiting for deposit',
  matched: 'Matched',
  ambiguous: 'Needs match review',
  rejected: 'Needs correction',
};

function statusOf(row) {
  if (row.status === 'matched' && row.matchStatus && row.matchStatus !== 'MATCHED') return 'Matched · review';
  return labels[row.status] ?? row.status;
}

function badge(row) {
  return element('span', statusOf(row), `badge ${row.status}`);
}

function isAttention(row) { return ['unassigned', 'needs-receipt', 'ambiguous', 'rejected'].includes(row.status); }
function isQueued(row) { return row.status === 'queued' || row.detailsPending || (row.screenshotWanted && row.hasEvidence && !row.evidenceUploaded); }

function phoneName(device) {
  return `${device.name || device.model || 'Samsung'} · ${device.serial}`;
}

function pairedPhoneOptions(connectedOnly = false) {
  return data.phones.filter(device => device.pairing && (!connectedOnly || device.state === 'device'))
    .map(device => [device.serial, `${device.pairing.accountLabel} · ${phoneName(device)}`]);
}

function fillOptions(control, options, placeholder, preferred) {
  const signature = JSON.stringify([options, placeholder]);
  const choice = preferred ?? control.value;
  if (control.dataset.options !== signature) {
    control.replaceChildren(new Option(placeholder, ''), ...options.map(([id, label]) => new Option(label, id)));
    control.dataset.options = signature;
  }
  if (choice !== control.value) control.value = options.some(([id]) => id === choice) ? choice : '';
}

function tapLabel(tap) {
  return tap?.nextAt ? `On · next in ${Math.max(0, Math.ceil((tap.nextAt - Date.now()) / 60_000))} min`
    : tap?.label ?? 'Off';
}

const phoneConnectionLabels = {
  device: 'Connected',
  disconnected: 'Disconnected',
  unauthorized: 'Allow USB debugging',
  unknown: 'Status unavailable',
};

function renderDashboardPhones() {
  const phones = data.phones.toSorted((left, right) => left.serial.localeCompare(right.serial));
  const signature = JSON.stringify(phones.map(device => [
    device.serial, device.name, device.model, device.state, device.pairing?.accountLabel,
  ]));
  if (signature === renderedDashboardPhones) return;
  renderedDashboardPhones = signature;

  const list = $('dashboard-phones');
  list.hidden = phones.length === 0;
  list.replaceChildren(...phones.map(device => {
    const item = element('li', undefined, 'dashboard-phone');
    const details = element('div', undefined, 'dashboard-phone-details');
    details.append(element('strong', device.name || phoneName(device)));
    details.append(element('span', device.pairing?.accountLabel ?? 'Awaiting pairing', 'secondary'));
    const status = element('span', phoneConnectionLabels[device.state] ?? 'Offline', 'usb-badge');
    status.dataset.state = device.state;
    item.append(details, status);
    return item;
  }));
}

function render() {
  $('monitor-toggle').textContent = data.monitoring ? 'Pause monitoring' : 'Resume monitoring';
  const connected = data.phones.filter(device => device.state === 'device');
  const paired = connected.filter(device => device.pairing);
  const connectedCount = connected.length;
  const usbLabel = connectedCount ? `${connectedCount} phone${connectedCount === 1 ? '' : 's'} connected`
    : data.phones.find(device => device.state === 'unauthorized')?.label ??
      data.phones.find(device => device.state === 'offline')?.label ?? data.usbStatus;
  $('phone-status').textContent = usbLabel;
  $('phone-status').classList.toggle('good', connectedCount > 0);
  const pairedCount = data.pairings.length;
  const accountLabel = pairedCount ? `${pairedCount} phone${pairedCount === 1 ? '' : 's'} paired` : 'No accounts paired';
  $('account-status').textContent = data.monitoring ? accountLabel : `${accountLabel} · Monitoring paused`;
  renderDashboardPhones();
  $('server-status').textContent = data.syncing ? 'Syncing payments' : data.serverStatus;
  $('server-status').classList.toggle('good', data.serverStatus === 'Connected');
  $('sync-now').disabled = data.syncing || !data.tokenSaved;
  const activeTaps = data.phones.filter(device => device.tap?.nextAt);
  $('tap-status').textContent = activeTaps.length > 1 ? `On for ${activeTaps.length} phones`
    : tapLabel(activeTaps[0]?.tap ?? data.phones.find(device => device.tap?.label.startsWith('Paused'))?.tap);
  $('tap-status').classList.toggle('good', activeTaps.length > 0);
  $('tap-settings').textContent = activeTaps.length ? 'Manage taps' : 'Set up tap';
  $('setup-card').hidden = Boolean(pairedCount && paired.length === connectedCount);
  if ($('settings-dialog').open) renderSettingsPhones();
  if ($('tap-dialog').open) renderTapControls();
  if ($('receipt-dialog').open) renderReceiptPhones();
  if ($('import-dialog').open) fillImportOptions();
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', button.dataset.filter === filter ? 'true' : 'false');
    button.classList.toggle('chosen', button.dataset.filter === filter);
  }

  const accountOptions = new Map();
  for (const row of data.rows) {
    if (row.paymentAccountId && row.accountLabel) accountOptions.set(row.paymentAccountId, row.accountLabel);
  }
  for (const pairing of data.pairings) accountOptions.set(pairing.paymentAccountId, pairing.accountLabel);
  const accountFilter = $('account-filter');
  fillOptions(accountFilter, [...accountOptions.entries()], 'All receiving accounts');
  const rows = accountFilter.value ? data.rows.filter(row => row.paymentAccountId === accountFilter.value) : data.rows;
  $('payment-count').textContent = `${rows.length.toLocaleString()} payment${rows.length === 1 ? '' : 's'} tracked`;
  $('count-all').textContent = rows.length;
  $('count-review').textContent = rows.filter(isAttention).length;
  $('count-queue').textContent = rows.filter(isQueued).length;
  $('count-matched').textContent = rows.filter(row => row.status === 'matched').length;

  const term = $('search').value.trim().toLowerCase();
  const tests = { review: isAttention, queue: isQueued, matched: row => row.status === 'matched' };
  const visible = rows.filter(row => {
    if (tests[filter] && !tests[filter](row)) return false;
    return !term || [row.txCode, row.counterparty, row.counterpartyAccount, row.text]
      .some(value => value?.toLowerCase().includes(term));
  }).sort((a, b) => (b.occurredAt || b.postedAt || b.capturedAt).localeCompare(a.occurredAt || a.postedAt || a.capturedAt));

  $('empty').hidden = visible.length > 0;
  $('empty-title').textContent = data.rows.length ? 'No payments found' : 'No payments yet';
  $('empty-copy').textContent = data.rows.length
    ? 'Try a different receiving account, search or payment status.'
    : 'KPay payment alerts will appear here when a phone is connected.';
  page = Math.min(page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1));
  const from = page * PAGE_SIZE;
  const slice = visible.slice(from, from + PAGE_SIZE);
  $('paging').hidden = visible.length <= PAGE_SIZE;
  $('page-label').textContent = `${from + 1}–${from + slice.length} of ${visible.length}`;
  $('previous').disabled = page === 0;
  $('next').disabled = from + PAGE_SIZE >= visible.length;
  const signature = JSON.stringify(slice);
  if (signature !== renderedRows) {
    $('payment-rows').replaceChildren(...slice.map(paymentRow));
    renderedRows = signature;
  }
}

function paymentRow(row) {
  const tr = document.createElement('tr');
  const when = element('td', stamp(row.occurredAt || row.postedAt || row.capturedAt));
  if (!row.occurredAt) when.append(element('span', 'Phone alert', 'row-sub'));
  const code = element('td');
  code.append(element('span', row.txCode ?? '—', 'mono'));
  if (row.txCode) code.append(element('span', `Last six · ${row.txCode.slice(-6)}`, 'row-sub mono'));
  const account = element('td', row.accountLabel || 'Awaiting pairing');
  const sender = element('td', row.counterparty || '—');
  if (row.counterpartyAccount) sender.append(element('span', row.counterpartyAccount, 'row-sub mono'));
  const amount = element('td', row.amount == null ? '—' : `${money.format(row.amount)} MMK`, 'money');
  const status = element('td');
  status.append(badge(row));
  const action = element('td');
  const view = element('button', 'View', 'text-button');
  view.setAttribute('aria-label', `View payment ${row.txCode || stamp(row.postedAt || row.capturedAt)}`);
  view.addEventListener('click', () => openPayment(row.id));
  action.append(view);
  tr.append(when, code, account, sender, amount, status, action);
  return tr;
}

function message(text, error = false) {
  clearTimeout(toastTimer);
  const toast = $('toast');
  toast.textContent = text;
  toast.classList.toggle('error', error);
  (document.querySelector('dialog[open]') ?? document.body).append(toast);
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 8400 : 4400);
}

async function action(button, work) {
  if (button) {
    if (busyButtons.has(button)) return;
    busyButtons.add(button);
    button.disabled = true;
  }
  try {
    await work();
    data = await api('snapshot');
    render();
  } catch (error) {
    message(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
  } finally {
    if (button) {
      busyButtons.delete(button);
      button.disabled = false;
    }
    render();
  }
}

function renderSettingsPhones(preferred) {
  const form = $('pair-form');
  const phoneOptions = data.phones.filter(device => device.state === 'device').map(device => [device.serial, phoneName(device)]);
  const phonePicker = form.elements.phoneSerial;
  const before = phonePicker.value;
  fillOptions(phonePicker, phoneOptions, 'Choose a connected phone', preferred ?? (before || (phoneOptions.length === 1 ? phoneOptions[0][0] : '')));
  if (before !== phonePicker.value) {
    const pairing = data.phones.find(device => device.serial === phonePicker.value)?.pairing;
    fillAccountOptions(pairing?.paymentAccountId ?? '');
  } else {
    fillAccountOptions();
  }
  const signature = JSON.stringify(data.phones.map(device => [
    device.serial, device.model, device.name, device.label, device.pairing?.accountLabel,
  ]));
  if (signature === renderedPhones) return;
  renderedPhones = signature;
  $('phone-list').replaceChildren(...data.phones.map(device => {
    const row = element('li');
    row.append(element('strong', phoneName(device)), element('span', device.label, 'secondary'));
    row.append(element('span', device.pairing?.accountLabel ?? 'Awaiting pairing', 'device-account'));
    const rename = element('button', 'Rename', 'text-button device-rename');
    rename.type = 'button';
    rename.setAttribute('aria-label', `Rename ${phoneName(device)}`);
    rename.addEventListener('click', () => openPhoneName(device));
    row.append(rename);
    return row;
  }));
}

function openPhoneName(device) {
  editingPhone = device.serial;
  const form = $('phone-name-form');
  form.elements.phoneName.value = device.name ?? '';
  $('phone-name-note').textContent = `Leave blank to use ${device.model || 'Samsung'} · ${device.serial}.`;
  form.hidden = false;
  form.elements.phoneName.focus();
}

function closePhoneName() {
  editingPhone = undefined;
  $('phone-name-form').hidden = true;
}

function fillAccountOptions(preferred) {
  const control = $('pair-form').elements.account;
  $('refresh-accounts').disabled = refreshingAccounts || !data.tokenSaved;
  const options = data.accounts.map(account => [
    account.id, [account.subname, account.accountName, account.accountNumber].filter(Boolean).join(' · ') || account.type,
  ]);
  const placeholder = data.accounts.length ? 'Select a receiving account'
    : data.tokenSaved ? 'No active KPay accounts found' : 'Connect MyanFlix to load accounts';
  fillOptions(control, options, placeholder, preferred);
}

async function refreshAccountOptions() {
  if (!data.tokenSaved || refreshingAccounts) return;
  const status = $('account-refresh-status');
  refreshingAccounts = true;
  lastAccountRefresh = Date.now();
  fillAccountOptions();
  try {
    data = await api('refresh-accounts');
    status.hidden = true;
  } catch (error) {
    status.textContent = error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    status.hidden = false;
  } finally {
    refreshingAccounts = false;
    render();
  }
}

function openSettings(serial) {
  const form = $('server-form');
  form.elements.baseUrl.value = data.baseUrl ?? 'http://localhost:3001/api';
  form.elements.token.value = '';
  form.elements.token.placeholder = data.tokenSaved ? 'Saved · enter a new token to replace it' : 'Enter Bank Monitor token';
  renderSettingsPhones(serial);
  $('settings-dialog').showModal();
  void refreshAccountOptions();
}

function openPayment(id) {
  const row = data.rows.find(payment => payment.id === id);
  if (!row) return;
  selectedPayment = row;
  const target = $('payment-detail');
  const list = element('dl', undefined, 'details');
  const fields = [
    ['Txn ID', row.txCode], ['Last six', row.txCode?.slice(-6)], ['Receiving account', row.accountLabel],
    ['Phone', row.phoneName ? `${row.phoneName} · ${row.phoneSerial}` : row.phoneSerial],
    ['Bank time', row.occurredAt && `${stamp(row.occurredAt)} Yangon`],
    ['Phone alert', row.postedAt && `${stamp(row.postedAt)} Yangon`],
    ['Amount', row.amount && `${money.format(row.amount)} MMK`], ['Sender', row.counterparty],
    ['Sender account', row.counterpartyAccount], ['Source', row.source],
    ['Receipt image', row.evidenceUploaded ? 'On file in MyanFlix' : row.hasEvidence ? 'Saved on this desktop' : '—'],
  ];
  for (const [label, value] of fields) list.append(element('dt', label), element('dd', value || '—'));
  const heading = element('div', undefined, 'detail-status');
  heading.append(badge(row));
  if (row.reason) heading.append(element('p', row.reason, 'secondary'));
  target.replaceChildren(heading, list);
  if (row.text) {
    const raw = element('details', undefined, 'alert-text');
    raw.append(element('summary', 'Original KPay alert'), element('pre', row.text));
    target.append(raw);
  }
  const actions = element('div', undefined, 'dialog-actions');
  if (row.status === 'unassigned') {
    const button = element('button', 'Pair receiving account', 'btn primary');
    button.addEventListener('click', () => {
      $('payment-dialog').close();
      openSettings(row.phoneSerial);
    });
    actions.append(button);
  }
  if (row.status === 'needs-receipt' || (row.status === 'rejected' && !row.transactionId)) {
    const button = element('button', row.status === 'rejected' ? 'Correct receipt' : 'Complete receipt', 'btn primary');
    button.addEventListener('click', () => {
      $('payment-dialog').close();
      openReceipt(row);
    });
    actions.append(button);
  }
  if (['stored', 'ambiguous'].includes(row.status)) {
    const button = element('button', 'Check match again', 'btn');
    button.addEventListener('click', () => action(button, async () => {
      await api('rematch', row.id);
      $('payment-dialog').close();
      message('Match check requested.');
    }));
    actions.append(button);
  }
  if (actions.childNodes.length) target.append(actions);
  $('detail-title').textContent = 'Payment details';
  $('payment-dialog').showModal();
}

function drawReceiptForm(values = {}, readOnly = false) {
  const form = element('form', undefined, 'receipt-form');
  form.id = 'receipt-form';
  const fields = [
    ['Full Txn ID', 'txCode', 'text', values.txCode, true],
    ['Amount in MMK', 'amount', 'number', values.amount, true],
    ['Bank date and time · Yangon', 'bankTime', 'datetime-local', localInput(values.occurredAt), true],
    ['Sender name', 'counterparty', 'text', values.counterparty, false],
    ['Sender account number', 'counterpartyAccount', 'tel', values.counterpartyAccount, false],
  ];
  for (const [title, name, type, value, required] of fields) {
    const label = element('label', title);
    const input = element('input');
    Object.assign(input, { type, name, value: value ?? '', required, readOnly });
    if (type === 'number') Object.assign(input, { min: '0.01', step: '0.01' });
    if (type === 'datetime-local') input.step = '1';
    label.append(input);
    form.append(label);
  }
  form.addEventListener('submit', event => event.preventDefault());
  $('receipt-fields').replaceChildren(form);
}

function openReceipt(row) {
  selectedPayment = row;
  receipt = undefined;
  $('receipt-image').hidden = true;
  $('receipt-image').removeAttribute('src');
  $('receipt-title').textContent = row ? 'Complete payment receipt' : 'Read phone receipt';
  $('receipt-note').textContent = row
    ? 'Open the matching KPay receipt to read it from the phone, or enter the receipt details below.'
    : 'Open one incoming KPay receipt on the phone, then choose Read receipt.';
  $('receipt-fields').replaceChildren();
  if (row) drawReceiptForm(row);
  $('save-receipt').disabled = !row;
  $('receipt-phone').value = '';
  renderReceiptPhones();
  $('receipt-dialog').showModal();
}

function renderReceiptPhones() {
  const picker = $('receipt-phone');
  const options = pairedPhoneOptions(true);
  fillOptions(picker, options, 'Choose the phone with the receipt', picker.value || (options.length === 1 ? options[0][0] : ''));
  $('receipt-phone-label').hidden = Boolean(selectedPayment);
  const serial = selectedPayment?.phoneSerial ?? picker.value;
  const device = data.phones.find(item => item.serial === serial);
  $('read-receipt').disabled = busyButtons.has($('read-receipt')) || device?.state !== 'device' ||
    !device.pairing || (Boolean(selectedPayment) && device.pairing.paymentAccountId !== selectedPayment.paymentAccountId);
}

function fillImportOptions() {
  const control = $('import-form').elements.phoneSerial;
  const options = pairedPhoneOptions();
  fillOptions(control, options, 'Choose the receiving account', control.value || (options.length === 1 ? options[0][0] : ''));
}

function resetTapPreview() {
  preview = undefined;
  point = undefined;
  $('tap-preview').hidden = true;
  $('tap-image').removeAttribute('src');
  $('tap-selection').textContent = '';
}

function renderTapControls() {
  const picker = $('tap-phone');
  const options = pairedPhoneOptions();
  const currentTap = data.phones.find(device => device.tap?.nextAt)?.serial;
  fillOptions(picker, options, 'Choose a paired phone', picker.value || currentTap || (options.length === 1 ? options[0][0] : ''));
  const device = data.phones.find(item => item.serial === picker.value);
  if (preview && preview.phoneSerial !== picker.value) resetTapPreview();
  $('tap-phone-status').textContent = device ? `${device.label} · ${tapLabel(device.tap)}` : '';
  const connected = device?.state === 'device';
  $('refresh-preview').disabled = !connected || busyButtons.has($('refresh-preview'));
  $('start-tap').disabled = !connected || !point || busyButtons.has($('start-tap'));
  $('stop-tap').disabled = !device?.tap?.nextAt || busyButtons.has($('stop-tap'));
}

for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => close.closest('dialog').close());
}
for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => { filter = button.dataset.filter; page = 0; render(); });
}
$('search').addEventListener('input', () => { page = 0; render(); });
$('account-filter').addEventListener('change', () => { page = 0; render(); });
$('previous').addEventListener('click', () => { page -= 1; render(); });
$('next').addEventListener('click', () => { page += 1; render(); });
$('settings').addEventListener('click', () => openSettings());
$('setup-button').addEventListener('click', () => openSettings());
$('manage-phones').addEventListener('click', () => openSettings());
$('settings-dialog').addEventListener('close', closePhoneName);
$('cancel-phone-name').addEventListener('click', closePhoneName);
$('phone-name-form').addEventListener('submit', event => {
  event.preventDefault();
  const phoneSerial = editingPhone;
  const name = event.currentTarget.elements.phoneName.value;
  void action(event.submitter, async () => {
    data = await api('name-phone', { phoneSerial, name });
    if (editingPhone === phoneSerial) closePhoneName();
    message('Phone name saved.');
  });
});
$('refresh-accounts').addEventListener('click', refreshAccountOptions);
$('monitor-toggle').addEventListener('click', () => action($('monitor-toggle'), () => api('set-monitoring', !data.monitoring)));
$('sync-now').addEventListener('click', () => action($('sync-now'), () => api('sync-now')));
$('server-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(event.submitter, async () => {
    data = await api('connect-server', Object.fromEntries(new FormData(form)));
    form.elements.token.value = '';
    fillAccountOptions();
    message('Connected to MyanFlix.');
  });
});
$('pair-form').elements.phoneSerial.addEventListener('change', event => {
  const pairing = data.phones.find(device => device.serial === event.target.value)?.pairing;
  fillAccountOptions(pairing?.paymentAccountId ?? '');
});
$('pair-form').addEventListener('submit', event => {
  event.preventDefault();
  const { phoneSerial, account } = Object.fromEntries(new FormData(event.currentTarget));
  void action(event.submitter, async () => {
    data = await api('pair', { phoneSerial, paymentAccountId: account });
    const next = data.phones.find(device => device.state === 'device' && !device.pairing);
    if (next) renderSettingsPhones(next.serial);
    else $('settings-dialog').close();
    message('Phone paired to the receiving account.');
  });
});
$('capture').addEventListener('click', () => openReceipt());
$('receipt-phone').addEventListener('change', () => {
  receipt = undefined;
  $('receipt-fields').replaceChildren();
  $('receipt-image').hidden = true;
  $('receipt-image').removeAttribute('src');
  $('save-receipt').disabled = true;
  renderReceiptPhones();
});
$('read-receipt').addEventListener('click', () => action($('read-receipt'), async () => {
  const id = selectedPayment?.id;
  const phoneSerial = selectedPayment?.phoneSerial ?? $('receipt-phone').value;
  const result = await api('capture-receipt', { id, phoneSerial });
  if (!$('receipt-dialog').open || id !== selectedPayment?.id ||
      phoneSerial !== (selectedPayment?.phoneSerial ?? $('receipt-phone').value)) return;
  receipt = result;
  $('receipt-image').src = receipt.image;
  $('receipt-image').hidden = false;
  drawReceiptForm(receipt.fields, true);
  $('save-receipt').disabled = false;
}));
$('save-receipt').addEventListener('click', () => {
  const form = $('receipt-form');
  if (!form?.reportValidity()) return;
  void action($('save-receipt'), async () => {
    await api('save-receipt', { id: selectedPayment?.id, captureId: receipt?.id, ...Object.fromEntries(new FormData(form)) });
    $('receipt-dialog').close();
    message('Receipt saved to the payment queue.');
  });
});
$('import').addEventListener('click', () => {
  fillImportOptions();
  $('import-dialog').showModal();
});
$('import-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(event.submitter, async () => {
    await api('add-receipts', { phoneSerial: form.elements.phoneSerial.value, text: form.elements.receipts.value });
    form.reset();
    $('import-dialog').close();
    message('Payments saved to the queue.');
  });
});
$('tap-settings').addEventListener('click', () => {
  resetTapPreview();
  renderTapControls();
  $('tap-dialog').showModal();
});
$('tap-phone').addEventListener('change', () => {
  resetTapPreview();
  renderTapControls();
});
$('refresh-preview').addEventListener('click', () => action($('refresh-preview'), async () => {
  const phoneSerial = $('tap-phone').value;
  const result = await api('preview-tap', phoneSerial);
  if (!$('tap-dialog').open || phoneSerial !== $('tap-phone').value) return;
  preview = { ...result, phoneSerial };
  point = undefined;
  $('tap-marker').hidden = true;
  $('start-tap').disabled = true;
  $('tap-image').src = preview.image;
  $('tap-preview').hidden = false;
  $('tap-image-button').disabled = false;
  $('tap-selection').textContent = 'Select a blank area in the phone preview.';
}));
$('tap-image-button').addEventListener('click', event => {
  if (!preview || !event.detail) return;
  const rect = $('tap-image').getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  point = { id: preview.id, phoneSerial: preview.phoneSerial, x: Math.round(x * preview.width), y: Math.round(y * preview.height) };
  const marker = $('tap-marker');
  marker.style.left = `${x * 100}%`;
  marker.style.top = `${y * 100}%`;
  marker.hidden = false;
  $('tap-selection').textContent = 'Spot selected. The monitor will check it before each tap.';
  $('start-tap').disabled = false;
});
$('start-tap').addEventListener('click', () => action($('start-tap'), async () => {
  if (!point) return;
  await api('start-taps', point);
  $('tap-dialog').close();
  message('Five-minute tap enabled.');
}));
$('stop-tap').addEventListener('click', () => action($('stop-tap'), async () => {
  await api('stop-taps', $('tap-phone').value);
  $('tap-dialog').close();
  message('Five-minute tap stopped.');
}));

async function refresh() {
  try {
    data = await api('snapshot');
    render();
    if ($('settings-dialog').open && Date.now() - lastAccountRefresh >= 15_000) {
      void refreshAccountOptions();
    }
  } finally {
    setTimeout(refresh, 1500);
  }
}
void refresh();
