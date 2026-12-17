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
let toastTimer;
let renderedPhones;
let renderedDashboardPhones;
let renderedAccountNotes;
let refreshingAccounts = false;
let lastAccountRefresh = 0;
let editingPhone;
let editingPinAccount;
let editingNotesAccount;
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

const phoneConnectionLabels = {
  device: 'Connected',
  disconnected: 'Disconnected',
  unauthorized: 'Allow USB debugging',
  unknown: 'Status unavailable',
};

function alertStatus(device) {
  if (device.state !== 'device') return 'Inactive';
  if (!data.monitoring) return 'Paused';
  if (!device.pairing) return 'Not paired';
  if (device.listening === false) return 'Check alerts';
  return device.listening ? 'Monitoring' : 'Checking';
}

function walletPanel(name, state, details) {
  const panel = element('div', undefined, 'wallet-panel');
  panel.dataset.wallet = name;
  const icon = element('span', name[0], 'wallet-icon');
  icon.setAttribute('aria-hidden', 'true');
  const heading = element('div', undefined, 'wallet-heading');
  const status = element('span', state, 'wallet-status');
  if (state === 'Monitoring') status.classList.add('active');
  if (state === 'Check alerts') status.classList.add('warning');
  heading.append(element('strong', name), status);
  const body = element('div', undefined, 'wallet-body');
  body.append(heading);
  if (details) body.append(details);

  panel.append(icon, body);
  return panel;
}

function renderDashboardPhones() {
  const phones = data.phones.toSorted((left, right) => left.serial.localeCompare(right.serial));
  const signature = JSON.stringify(phones.map(device => [
    device.serial, device.name, device.model, device.state, device.pairing?.accountLabel,
    alertStatus(device), device.listening === false ? device.label : undefined,
    device.pairing?.paymentAccountId, device.pairing?.baseUrl, device.pinSaved,
    device.receiptStatus, device.tap?.label, device.payoutStatus, device.pairing?.notes,
  ]));
  if (signature === renderedDashboardPhones) return;
  renderedDashboardPhones = signature;

  const list = $('dashboard-phones');
  list.hidden = phones.length === 0;
  list.replaceChildren(...phones.map(device => {
    const item = element('li', undefined, 'dashboard-phone');
    const header = element('div', undefined, 'phone-heading');
    const info = element('div', undefined, 'phone-info');
    const status = element('span', phoneConnectionLabels[device.state] ?? 'Offline', 'usb-badge');
    status.dataset.state = device.state;
    info.append(element('strong', device.name || phoneName(device)), status);
    if (device.tap?.label) info.append(element('span', device.tap.label, 'secondary'));

    // Preview only until both banks can be opened on this phone.
    const open = element('button', 'Open banks', 'btn open-banks');
    open.type = 'button';
    open.disabled = true;
    open.title = 'Opening KBZPay and WavePay together is coming soon';
    open.setAttribute('aria-label', `Open banks on ${device.name || phoneName(device)}`);
    header.append(info, open);

    const details = element('div', undefined, 'dashboard-phone-details');
    if (device.pairing?.accountLabel) details.append(element('span', device.pairing.accountLabel, 'secondary'));
    if (device.state === 'device' && data.monitoring && device.listening === false && device.label) {
      details.append(element('span', device.label, 'wallet-warning'));
    }
    const note = device.pairing?.notes;
    if (note) details.append(element('span', note, 'secondary account-note-text'));
    if (device.pairing) {
      const pin = element('button', device.pinSaved ? 'PIN saved · Manage' : 'PIN not saved · Add', 'text-button');
      pin.type = 'button';
      pin.setAttribute('aria-label', `${pin.textContent} for ${device.name || phoneName(device)}`);
      pin.addEventListener('click', () => {
        openSettings(device.serial);
        openAccountPin(device);
      });
      details.append(pin);
    }
    if (device.receiptStatus) details.append(element('span', device.receiptStatus, 'secondary'));
    if (device.payoutStatus) details.append(element('span', device.payoutStatus, 'secondary'));
    item.append(header, walletPanel('KBZPay', alertStatus(device), details), walletPanel('WavePay', 'Coming soon'));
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
  const automaticTap = data.monitoring && paired.length > 0;
  $('tap-status').textContent = automaticTap ? `Automatic on ${paired.length} phone${paired.length === 1 ? '' : 's'}`
    : data.monitoring ? 'Waiting for a paired USB phone' : 'Monitoring paused';
  $('tap-status').classList.toggle('good', automaticTap);
  $('setup-card').hidden = Boolean(pairedCount && paired.length === connectedCount);
  if ($('settings-dialog').open) {
    renderSettingsPhones();
    renderAccountNotes();
  }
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
    device.pairing?.paymentAccountId, device.pinSaved,
  ]));
  if (signature === renderedPhones) return;
  renderedPhones = signature;
  $('phone-list').replaceChildren(...data.phones.map(device => {
    const row = element('li');
    row.append(element('strong', phoneName(device)), element('span', device.label, 'secondary'));
    row.append(element('span', device.pairing?.accountLabel ?? 'Awaiting pairing', 'device-account'));
    const actions = element('div', undefined, 'device-actions');
    const rename = element('button', 'Rename', 'text-button');
    rename.type = 'button';
    rename.setAttribute('aria-label', `Rename ${phoneName(device)}`);
    rename.addEventListener('click', () => openPhoneName(device));
    actions.append(rename);
    if (device.pairing) {
      const pin = element('button', device.pinSaved ? 'Manage PIN' : 'Add PIN', 'text-button');
      pin.type = 'button';
      pin.setAttribute('aria-label', `${device.pinSaved ? 'Manage' : 'Add'} PIN for ${device.pairing.accountLabel}`);
      pin.addEventListener('click', () => openAccountPin(device));
      actions.append(pin);
    }
    row.append(actions);
    return row;
  }));
}

function openPhoneName(device) {
  closeAccountPin();
  editingPhone = device.serial;
  const form = $('phone-name-form');
  form.elements.phoneName.value = device.name ?? '';
  $('phone-name-note').textContent = `Leave blank to use ${device.model || 'Samsung'} · ${device.serial}.`;
  form.hidden = false;
  form.elements.phoneName.focus();
}

function openAccountPin(device) {
  closePhoneName();
  const form = $('account-pin-form');
  const { baseUrl, paymentAccountId, accountLabel } = device.pairing;
  editingPinAccount = { phoneSerial: device.serial, baseUrl, paymentAccountId };
  form.reset();
  $('account-pin-title').textContent = `${device.name || phoneName(device)} · ${accountLabel}`;
  $('account-pin-note').textContent = device.pinSaved
    ? 'PIN saved on this computer. Enter a new PIN to replace it.'
    : 'The PIN is saved locally using your computer’s credential protection.';
  $('save-account-pin').textContent = device.pinSaved ? 'Replace PIN' : 'Save PIN';
  $('remove-account-pin').hidden = !device.pinSaved;
  form.hidden = false;
  form.elements.pin.focus();
}

function closeAccountPin() {
  editingPinAccount = undefined;
  const form = $('account-pin-form');
  form.reset();
  form.hidden = true;
}

function changeAccountPin(button, pin) {
  const account = editingPinAccount;
  if (!account) return;
  const form = $('account-pin-form');
  const controls = [...form.querySelectorAll('button, input')];
  controls.forEach(control => { control.disabled = true; });
  form.reset();
  void action(button, async () => {
    try {
      data = await api('save-account-pin', { ...account, pin });
      if (editingPinAccount === account) closeAccountPin();
      message(pin === null ? 'Saved PIN removed.' : 'PIN saved on this computer.');
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  });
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

function renderAccountNotes() {
  const accounts = data.noteAccounts ?? [];
  const signature = JSON.stringify([data.baseUrl, accounts]);
  if (signature === renderedAccountNotes) return;
  renderedAccountNotes = signature;
  $('bank-account-notes-empty').hidden = accounts.length > 0;
  $('bank-account-notes').replaceChildren(...accounts.map(account => {
    const row = element('li');
    const edit = element('button', 'Edit notes', 'text-button');
    edit.type = 'button';
    edit.setAttribute('aria-label', `Edit notes for ${account.label}`);
    edit.addEventListener('click', () => openAccountNotes(account));
    row.append(element('strong', account.label), edit, element('p', account.notes || 'No notes saved.', 'account-note-text'));
    return row;
  }));
}

function openAccountNotes(account) {
  editingNotesAccount = { paymentAccountId: account.paymentAccountId, baseUrl: data.baseUrl };
  $('account-notes-title').textContent = `Notes for ${account.label}`;
  const notes = $('account-notes-form').elements.notes;
  notes.value = account.notes;
  $('account-notes-dialog').showModal();
  notes.focus();
}

function openSettings(serial) {
  const form = $('server-form');
  form.elements.baseUrl.value = data.baseUrl ?? 'http://localhost:3001/api';
  form.elements.token.value = '';
  form.elements.token.placeholder = data.tokenSaved ? 'Saved · enter a new token to replace it' : 'Enter Bank Monitor token';
  renderSettingsPhones(serial);
  renderAccountNotes();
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
$('settings-dialog').addEventListener('close', closeAccountPin);
$('account-notes-dialog').addEventListener('close', () => {
  editingNotesAccount = undefined;
  $('account-notes-form').reset();
});
$('account-notes-form').addEventListener('submit', event => {
  event.preventDefault();
  const account = editingNotesAccount;
  if (!account) return;
  const field = event.currentTarget.elements.notes;
  const notes = field.value;
  void action(event.submitter, async () => {
    data = await api('save-account-note', { ...account, notes });
    if (editingNotesAccount === account && field.value === notes) {
      $('account-notes-dialog').close();
    }
    message('Account notes saved.');
  });
});
$('cancel-phone-name').addEventListener('click', closePhoneName);
$('cancel-account-pin').addEventListener('click', closeAccountPin);
$('account-pin-form').addEventListener('submit', event => {
  event.preventDefault();
  changeAccountPin(event.submitter, event.currentTarget.elements.pin.value);
});
$('remove-account-pin').addEventListener('click', event => changeAccountPin(event.currentTarget, null));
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
