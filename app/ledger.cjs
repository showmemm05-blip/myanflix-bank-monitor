const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { digest, parseReceipt, ready, keyFor } = require('./payments.cjs');

function writeAtomic(file, data, syncDirectory = false) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    if (syncDirectory && process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try {
        fs.fsyncSync(directory);
      } finally {
        fs.closeSync(directory);
      }
    }
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

class Ledger {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'monitor.json');
    if (fs.existsSync(this.file)) {
      this.state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (this.state.version !== 1) throw new Error('Unsupported bank monitor data file.');
      if (!this.state.settings.pairings) {
        const { account, ...settings } = this.state.settings;
        this.save({ ...this.state, settings: { ...settings, pairings: account ? [account] : [] } });
      }
    } else {
      this.state = {
        version: 1,
        settings: { baseUrl: 'http://localhost:3001/api', monitorSerial: `monitor-${randomUUID()}`, pairings: [] },
        rows: [],
        captures: {},
      };
      this.save(this.state);
    }
  }

  save(state, syncDirectory = false) {
    writeAtomic(this.file, JSON.stringify(state), syncDirectory);
    this.state = state;
  }

  change(work, syncDirectory = false) {
    const next = structuredClone(this.state);
    const result = work(next);
    this.save(next, syncDirectory);
    return result;
  }

  updateSettings(fields) {
    this.change(state => Object.assign(state.settings, fields));
  }

  pairingFor(serial) {
    return this.state.settings.pairings.find(account => account.phoneSerial === serial);
  }

  encryptedAccountPin(account) {
    const key = digest('kbzpay-pin', account.baseUrl, account.paymentAccountId);
    return this.state.settings.accountPins?.[key];
  }

  setEncryptedAccountPin(account, encrypted) {
    const key = digest('kbzpay-pin', account.baseUrl, account.paymentAccountId);
    this.change(state => {
      state.settings.accountPins ??= {};
      if (encrypted) state.settings.accountPins[key] = encrypted;
      else delete state.settings.accountPins[key];
    });
  }

  accountNote({ baseUrl, paymentAccountId }) {
    const key = digest('account-note', baseUrl, paymentAccountId);
    return this.state.settings.accountNotes?.[key] ?? '';
  }

  setAccountNote(account, value) {
    if (typeof value !== 'string' || value.length > 1000) {
      throw new Error('Use up to 1,000 characters for account notes.');
    }
    const note = value.trim();
    if (note === this.accountNote(account)) return;
    const key = digest('account-note', account.baseUrl, account.paymentAccountId);
    this.change(state => {
      state.settings.accountNotes ??= {};
      if (note) state.settings.accountNotes[key] = note;
      else delete state.settings.accountNotes[key];
    });
  }

  payoutFor(serial) {
    return this.state.payouts?.[serial];
  }

  setPayout(serial, payout) {
    this.change(state => {
      state.payouts ??= {};
      if (payout) {
        state.payouts[serial] = payout;
      } else {
        const waiting = state.parkedPayouts?.[serial];
        if (waiting?.length) state.payouts[serial] = waiting.shift();
        else delete state.payouts[serial];
        if (waiting && !waiting.length) delete state.parkedPayouts[serial];
      }
    }, true);
  }

  selectReceiptRecovery(serial, job) {
    return this.change(state => {
      state.payouts ??= {};
      const current = state.payouts[serial];
      let prior = current;
      if (current && current.id !== job.id) {
        if (current.reportPending || (current.evidence && !current.evidenceConflict) ||
            current.paymentAccountId !== job.paymentAccountId ||
            current.baseUrl !== job.baseUrl || !job.expectedTxCode) {
          throw new Error('Resolve the current payout before switching receipts.');
        }
        state.parkedPayouts ??= {};
        const waiting = state.parkedPayouts[serial] ??= [];
        prior = waiting.find(item => item.id === job.id);
        state.parkedPayouts[serial] = [...waiting.filter(item => item.id !== job.id), current];
      }
      const selected = { ...prior, ...job, expectedTxCode: job.expectedTxCode };
      if (prior?.evidenceConflict && job.expectedTxCode) {
        if (prior.txCode.toUpperCase() !== job.expectedTxCode.toUpperCase()) {
          // Keep the original proof locally for staff investigation. A conflicting
          // receipt can never settle the newly selected full bank transaction.
          state.conflictingPayoutReceipts ??= {};
          state.conflictingPayoutReceipts[prior.evidence] = {
            id: prior.id, withdrawalId: prior.withdrawalId, baseUrl: prior.baseUrl,
            paymentAccountId: prior.paymentAccountId, phoneSerial: serial,
            txCode: prior.txCode, occurredAt: prior.occurredAt,
          };
          delete selected.evidence;
          delete selected.txCode;
          delete selected.occurredAt;
          delete selected.screenReleased;
        }
        delete selected.evidenceConflict;
      }
      state.payouts[serial] = selected;
      return selected;
    }, true);
  }

  phoneNameFor(serial) {
    const names = this.state.settings.phoneNames;
    return names && Object.hasOwn(names, serial) ? names[serial] : undefined;
  }

  setPhoneName(serial, value) {
    if (typeof value !== 'string') throw new Error('Enter a phone name or leave it blank.');
    const name = value.trim();
    if (name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Use up to 60 characters for the phone name.');
    if ((this.phoneNameFor(serial) ?? '') === name) return;
    this.change(state => {
      const names = { ...state.settings.phoneNames };
      if (name) state.settings.phoneNames = { ...names, [serial]: name };
      else {
        delete names[serial];
        state.settings.phoneNames = names;
      }
    });
  }

  ingestAlerts(account, alerts) {
    const keys = alert => [alert.id, ...(alert.aliases ?? [])].map(id => {
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('The phone returned an invalid alert.');
      return `${account.phoneSerial}:${id}`;
    });
    const fresh = alerts.map(alert => ({ alert, keys: keys(alert) })).filter(capture =>
      capture.keys.some(key => !Object.hasOwn(this.state.captures, key)));
    if (!fresh.length) return 0;
    return this.change(state => {
      let added = 0;
      for (const capture of fresh) {
        const { alert } = capture;
        if (typeof alert.text !== 'string' || !Number.isInteger(alert.postedAt) ||
            !new Date(alert.postedAt).toJSON()) {
          throw new Error('The phone returned an invalid alert.');
        }
        let rowId = capture.keys.map(key => state.captures[key]).find(Boolean);
        if (!rowId) {
          const parsed = parseReceipt(alert.text);
          const fields = parsed?.incoming && !parsed.multipleCodes ? parsed : {};
          const { incoming, multipleCodes, ...details } = fields;
          const row = this.add(state, account, details, {
            text: alert.text.slice(0, 8000),
            postedAt: new Date(alert.postedAt).toISOString(),
            source: 'Phone alert',
          });
          rowId = row.id;
          added += 1;
        }
        for (const key of capture.keys) state.captures[key] ??= rowId;
      }
      return added;
    });
  }

  pairAccount(account) {
    this.change(state => {
      const pairings = state.settings.pairings;
      const index = pairings.findIndex(pairing => pairing.phoneSerial === account.phoneSerial);
      if (index === -1) pairings.push(account);
      else pairings[index] = account;
      const waiting = state.rows.filter(row => row.status === 'unassigned' && row.phoneSerial === account.phoneSerial);
      if (!waiting.length) return;
      const assigned = new Map();
      const waitingIds = new Set(waiting.map(row => row.id));
      state.rows = state.rows.filter(row => !waitingIds.has(row.id));
      for (const row of waiting) {
        const fields = {
          txCode: row.txCode, amount: row.amount, occurredAt: row.occurredAt,
          counterparty: row.counterparty, counterpartyAccount: row.counterpartyAccount,
        };
        assigned.set(row.id, this.add(state, account, fields, pickCapture(row)).id);
      }
      for (const [key, id] of Object.entries(state.captures)) {
        if (assigned.has(id)) state.captures[key] = assigned.get(id);
      }
    });
  }

  add(state, account, fields, details) {
    const key = fields.txCode && account.paymentAccountId && keyFor(account.paymentAccountId, fields.txCode);
    const existing = key && state.rows.find(row =>
      row.baseUrl === account.baseUrl && row.key === key
    );
    if (existing) {
      if (ready(existing) && ready(fields) &&
          (existing.amount !== fields.amount || existing.occurredAt !== fields.occurredAt)) {
        const sameConflict = state.rows.find(row => row.conflictingKey === key &&
          row.baseUrl === account.baseUrl && row.amount === fields.amount && row.occurredAt === fields.occurredAt);
        if (sameConflict) return sameConflict;
        const row = this.makeRow(account, fields, details);
        row.key = undefined;
        row.conflictingKey = key;
        row.status = 'needs-receipt';
        row.reason = 'Another payment with this Txn ID has different receipt details.';
        state.rows.push(row);
        return row;
      }
      const enrich = (fields.counterparty && !existing.counterparty) ||
        (fields.counterpartyAccount && !existing.counterpartyAccount);
      existing.counterparty ||= fields.counterparty;
      existing.counterpartyAccount ||= fields.counterpartyAccount;
      if (existing.status === 'needs-receipt' && ready(fields)) {
        Object.assign(existing, fields, { status: 'queued', reason: undefined });
      }
      if (details.evidence && !existing.evidence && !existing.evidenceUploaded && existing.screenshotWanted !== false) {
        existing.evidence = details.evidence;
        existing.reason = undefined;
        existing.nextAttempt = 0;
      }
      if (enrich && existing.transactionId) {
        existing.detailsPending = true;
        existing.nextAttempt = 0;
      }
      return existing;
    }
    const row = this.makeRow(account, fields, details);
    state.rows.push(row);
    return row;
  }

  makeRow(account, fields, details) {
    return {
      id: randomUUID(), ...account, ...fields, ...details,
      key: fields.txCode && account.paymentAccountId ? keyFor(account.paymentAccountId, fields.txCode) : undefined,
      status: account.paymentAccountId ? (ready(fields) ? 'queued' : 'needs-receipt') : 'unassigned',
      capturedAt: new Date().toISOString(),
      attempts: 0,
      nextAttempt: 0,
    };
  }

  addReceipts(account, entries) {
    return this.change(state => entries.map(entry => {
      const { fields, ...details } = entry;
      return this.add(state, account, fields, details).id;
    }));
  }

  complete(id, fields, evidence) {
    return this.change(state => {
      const index = state.rows.findIndex(row => row.id === id);
      const row = state.rows[index];
      const correcting = row?.status === 'rejected' && !row.transactionId;
      if (!row || (row.status !== 'needs-receipt' && !correcting)) {
        throw new Error('This payment is no longer awaiting a receipt.');
      }
      if (row.txCode && row.txCode.toUpperCase() !== fields.txCode.toUpperCase() && !row.conflictingKey && !correcting) {
        throw new Error('The receipt Txn ID differs from the phone alert.');
      }
      if (row.amount && row.amount !== fields.amount && !row.conflictingKey && !correcting) {
        throw new Error('The receipt amount differs from the phone alert.');
      }
      state.rows.splice(index, 1);
      const merged = this.add(state, {
        paymentAccountId: row.paymentAccountId, phoneSerial: row.phoneSerial,
        baseUrl: row.baseUrl, accountLabel: row.accountLabel,
      }, fields, { ...pickCapture(row), evidence });
      if (merged.conflictingKey) {
        throw new Error('That Txn ID already exists with different receipt details.');
      }
      for (const [key, target] of Object.entries(state.captures)) {
        if (target === id) state.captures[key] = merged.id;
      }
      return merged.id;
    });
  }

  updateRows(updates) {
    this.change(state => {
      for (const row of state.rows) {
        if (updates.has(row.id)) Object.assign(row, updates.get(row.id));
      }
    });
  }

  evidenceFile(token) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid evidence file.');
    return path.join(this.directory, `${token}.png`);
  }

  saveEvidence(token, data) {
    writeAtomic(this.evidenceFile(token), data);
  }
}

function pickCapture(row) {
  return { source: row.source, text: row.text, postedAt: row.postedAt, capturedAt: row.capturedAt };
}

module.exports = { Ledger };
