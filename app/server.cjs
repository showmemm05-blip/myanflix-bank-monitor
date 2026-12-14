const fs = require('node:fs');

class ServerError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function baseUrlOf(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new Error('Enter the MyanFlix API address.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS API address or localhost for development.');
  }
  return url.href.replace(/\/+$/, '');
}

class Server {
  constructor(baseUrl, serial, token) {
    if (!token) throw new Error('Add the Bank Monitor token in Settings to sync payments.');
    this.baseUrl = baseUrl;
    this.headers = { Authorization: `Bearer ${token}`, 'X-Device-Serial': serial };
  }

  async request(path, options = {}, timeout = 25_000) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/bank-events${path}`, {
        ...options, headers: { ...this.headers, ...options.headers },
        redirect: 'error', signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new ServerError('MyanFlix is unreachable. Payments are saved for retry.');
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.success === false) {
      const message = {
        401: body?.message === 'DEVICE_SERIAL_REJECTED'
          ? 'MyanFlix is paired to another monitor. A super admin can reset the pairing.'
          : 'MyanFlix refused the monitor token or pairing.',
        403: 'MyanFlix refused this monitor’s access.',
        404: 'Check the MyanFlix API address.',
        429: 'MyanFlix is busy. The queue will retry.',
      }[response.status] || (response.status >= 500
        ? 'Bank Match is unavailable. Payments are saved for retry.'
        : 'MyanFlix rejected the submission. Check the receipt details.');
      throw new ServerError(message, response.status);
    }
    return body?.data ?? body;
  }

  async accounts() {
    const accounts = await this.request('/accounts');
    if (!Array.isArray(accounts)) throw new Error('MyanFlix did not return a receiving account list.');
    return accounts.filter(account => /^(?:kbz\s*pay|k\s*pay)$/i.test(account.type ?? ''));
  }

  async match(rows) {
    const events = rows.map(row => ({
      idempotencyKey: row.key,
      deviceSerial: row.phoneSerial,
      paymentAccountId: row.paymentAccountId,
      direction: 'received',
      amount: row.amount,
      currency: 'MMK',
      txCode: row.txCode,
      txCodeLast6: row.txCode.slice(-6),
      occurredAt: row.occurredAt,
      postedAt: row.postedAt,
      counterparty: row.counterparty,
      counterpartyAccount: row.counterpartyAccount,
      detailStatus: row.evidence ? 'ok' : 'not_needed',
    }));
    const body = await this.request('/match', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    }, 50_000);
    if (!Array.isArray(body?.results)) throw new Error('No payment results returned. The queue will retry.');
    return body.results;
  }

  async statuses(rows) {
    const transactions = rows.map(row => ({ transactionId: row.transactionId, idempotencyKey: row.key }));
    let body;
    try {
      body = await this.request('/status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactions }),
      }, 8_000);
    } catch (error) {
      // Older MyanFlix servers can still accept payments and screenshots.
      if (error instanceof ServerError && error.status === 404) return [];
      throw error;
    }
    if (!Array.isArray(body?.results)) throw new Error('Could not refresh deposit match statuses.');
    return body.results;
  }

  async claimPayout(paymentAccountId) {
    const result = await this.request('/payout-preparations/claim', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentAccountId, protocolVersion: 2 }),
    }, 6_000);
    return result.job;
  }

  async authorizePayout(id, paymentAccountId) {
    return this.request(`/payout-preparations/${id}/dispatch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paymentAccountId }),
    }, 8_000);
  }

  async reportPayout(id, reason) {
    return this.request(`/payout-preparations/${id}/result`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }),
    }, 8_000);
  }

  async payoutAttemptStatus(paymentAccountId, attemptId) {
    return this.request('/payout-preparations/waiting-for-receipt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentAccountId, attemptId }),
    }, 6_000);
  }

  async savePayoutReceipt(id, txCode, file, occurredAt, receiptAmount, deviceSerial) {
    const payload = new FormData();
    payload.set('txCode', txCode);
    if (occurredAt) payload.set('occurredAt', occurredAt);
    // Old queued screenshots have no parsed amount. Never substitute the requested amount.
    if (receiptAmount != null) payload.set('receiptAmount', String(receiptAmount));
    if (deviceSerial) payload.set('deviceSerial', deviceSerial);
    payload.set('file', new Blob([fs.readFileSync(file)], { type: 'image/png' }), 'receipt.png');
    return this.request(`/payout-preparations/${id}/receipt`, { method: 'POST', body: payload });
  }

  async flagPayoutReceiptForReview(id) {
    return this.request(`/payout-preparations/${id}/receipt-review`, { method: 'POST' }, 8_000);
  }

  async upload(row, file) {
    if (!/^[a-f0-9-]{36}$/i.test(row.transactionId)) throw new Error('Invalid evidence destination.');
    const payload = new FormData();
    payload.set('idempotencyKey', row.key);
    payload.set('deviceSerial', row.phoneSerial);
    payload.set('file', new Blob([fs.readFileSync(file)], { type: 'image/png' }), 'receipt.png');
    await this.request(`/transactions/${row.transactionId}/screenshot`, { method: 'POST', body: payload });
  }
}

module.exports = { Server, ServerError, baseUrlOf };
