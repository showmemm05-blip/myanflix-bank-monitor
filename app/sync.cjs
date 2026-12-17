const { ServerError } = require('./server.cjs');

const BATCH_SIZE = 100;

function paymentStatus(state) {
  if (state === 'MATCHED') return 'matched';
  if (state === 'AMBIGUOUS') return 'ambiguous';
  return 'stored';
}

function retryFields(row, message) {
  const attempts = row.attempts + 1;
  return {
    attempts,
    nextAttempt: Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(attempts - 1, 6)),
    reason: message,
  };
}

function resultPatch(row, result) {
  if (result?.transactionId && ['matched', 'already_stored', 'stored_unmatched', 'ambiguous'].includes(result.outcome)) {
    const status = paymentStatus(result.state ?? result.outcome.toUpperCase());
    return {
      status,
      reason: undefined,
      transactionId: result.transactionId,
      depositId: result.depositId,
      matchStatus: result.matchStatus,
      screenshotWanted: result.screenshotWanted,
      evidenceUploaded: row.evidenceUploaded || result.screenshotWanted === false,
      syncedAt: new Date().toISOString(),
      detailsPending: false,
      attempts: 0,
      nextAttempt: 0,
    };
  }
  if (result?.outcome === 'rejected') {
    return { status: 'rejected', reason: result.reason || 'MyanFlix rejected this payment.', detailsPending: false };
  }
  return retryFields(row, 'No saved result for this payment. Retrying automatically.');
}

async function refreshStatuses(server, ledger, rows) {
  const replies = await server.statuses(rows);
  const byId = new Map(replies.map(result => [result.transactionId, result]));
  const requested = new Set(rows.map(row => row.id));
  const updates = new Map();
  for (const row of ledger.state.rows) {
    if (!requested.has(row.id) || row.baseUrl !== server.baseUrl ||
        !['stored', 'ambiguous', 'matched'].includes(row.status)) continue;
    const result = byId.get(row.transactionId);
    if (!result || result.idempotencyKey !== row.key ||
        !['UNMATCHED', 'AMBIGUOUS', 'MATCHED'].includes(result.state) ||
        typeof result.screenshotWanted !== 'boolean') continue;
    const patch = {
      status: paymentStatus(result.state),
      depositId: result.depositId ?? undefined,
      matchStatus: result.matchStatus ?? undefined,
      screenshotWanted: result.screenshotWanted,
      evidenceUploaded: !result.screenshotWanted,
    };
    if (Object.entries(patch).some(([key, value]) => row[key] !== value)) {
      updates.set(row.id, { ...patch, syncedAt: new Date().toISOString() });
    }
  }
  if (updates.size) ledger.updateRows(updates);
}

async function submit(server, ledger, rows, depositMonitor) {
  const endSubmit = depositMonitor?.network('submit', rows.length === 1 ? rows[0].evidence : undefined);
  let updates;
  try {
    const results = await server.match(rows);
    const byKey = new Map(results.map(result => [result.idempotencyKey, result]));
    const current = new Map(ledger.state.rows.map(row => [row.id, row]));
    updates = rows.map(row => {
      const patch = resultPatch(row, byKey.get(row.key));
      const live = current.get(row.id);
      if (patch.transactionId && live && (live.counterpartyAccount !== row.counterpartyAccount ||
          live.counterparty !== row.counterparty)) {
        patch.detailsPending = true;
      }
      return [row.id, patch];
    });
  } catch (error) {
    endSubmit?.(false, error.status === 400 ? (rows.length > 1 ? 'split' : 'rejected') : 'retry');
    if (error.status === 400 && rows.length > 1) {
      const midpoint = Math.floor(rows.length / 2);
      await submit(server, ledger, rows.slice(0, midpoint), depositMonitor);
      await submit(server, ledger, rows.slice(midpoint), depositMonitor);
      return;
    }
    updates = rows.map(row => [row.id, error.status === 400
      ? { status: 'rejected', reason: error.message, detailsPending: false }
      : retryFields(row, error.message)]);
    ledger.updateRows(new Map(updates));
    if (error.status !== 400) throw error;
    return;
  }
  endSubmit?.(true);
  ledger.updateRows(new Map(updates));
}

async function flush(server, ledger, onChanged = () => {}, depositMonitor) {
  const now = Date.now();
  const local = row => row.baseUrl === server.baseUrl && row.nextAttempt <= now;
  const rows = ledger.state.rows.filter(row => local(row) && (row.status === 'queued' || row.detailsPending));
  for (let cursor = 0; cursor < rows.length; cursor += BATCH_SIZE) {
    await submit(server, ledger, rows.slice(cursor, cursor + BATCH_SIZE), depositMonitor);
    onChanged();
  }
  const uploads = ledger.state.rows.filter(row =>
    local(row) && row.evidence && row.screenshotWanted && !row.evidenceUploaded && row.transactionId
  );
  // Leave room below the API's screenshot limit if the queue reconnects after a long outage.
  if (uploads.length) {
    const row = uploads[0];
    let patch;
    const endUpload = depositMonitor?.network('upload', row.evidence);
    try {
      await server.upload(row, ledger.evidenceFile(row.evidence));
      patch = { evidenceUploaded: true, screenshotWanted: false, reason: undefined, attempts: 0, nextAttempt: 0 };
    } catch (error) {
      patch = retryFields(row, error instanceof ServerError ? error.message : 'Receipt image upload needs attention.');
    }
    endUpload?.(patch.evidenceUploaded === true);
    ledger.updateRows(new Map([[row.id, patch]]));
    onChanged();
  }
}

module.exports = { BATCH_SIZE, flush, refreshStatuses, resultPatch };
