const { ServerError } = require('./server.cjs');

const BATCH_SIZE = 100;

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
    const status = result.state === 'MATCHED' || result.outcome === 'matched' ? 'matched'
      : result.state === 'AMBIGUOUS' || result.outcome === 'ambiguous' ? 'ambiguous' : 'stored';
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

async function submit(server, ledger, rows) {
  let updates;
  try {
    const results = await server.match(rows);
    const byKey = new Map(results.map(result => [result.idempotencyKey, result]));
    const current = new Map(ledger.state.rows.map(row => [row.id, row]));
    updates = rows.map(row => {
      const patch = resultPatch(row, byKey.get(row.key));
      if (patch.transactionId && current.get(row.id)?.counterpartyAccount !== row.counterpartyAccount) {
        patch.detailsPending = true;
      }
      return [row.id, patch];
    });
  } catch (error) {
    if (error.status === 400 && rows.length > 1) {
      const midpoint = Math.floor(rows.length / 2);
      await submit(server, ledger, rows.slice(0, midpoint));
      await submit(server, ledger, rows.slice(midpoint));
      return;
    }
    updates = rows.map(row => [row.id, error.status === 400
      ? { status: 'rejected', reason: error.message, detailsPending: false }
      : retryFields(row, error.message)]);
    ledger.updateRows(new Map(updates));
    if (error.status !== 400) throw error;
    return;
  }
  ledger.updateRows(new Map(updates));
}

async function flush(server, ledger, onChanged = () => {}) {
  const now = Date.now();
  const local = row => row.baseUrl === server.baseUrl && row.nextAttempt <= now;
  const rows = ledger.state.rows.filter(row => local(row) && (row.status === 'queued' || row.detailsPending));
  for (let cursor = 0; cursor < rows.length; cursor += BATCH_SIZE) {
    await submit(server, ledger, rows.slice(cursor, cursor + BATCH_SIZE));
    onChanged();
  }
  const uploads = ledger.state.rows.filter(row =>
    local(row) && row.evidence && row.screenshotWanted && !row.evidenceUploaded && row.transactionId
  );
  // Leave room below the API's screenshot limit if the queue reconnects after a long outage.
  if (uploads.length) {
    const row = uploads[0];
    let patch;
    try {
      await server.upload(row, ledger.evidenceFile(row.evidence));
      patch = { evidenceUploaded: true, screenshotWanted: false, reason: undefined, attempts: 0, nextAttempt: 0 };
    } catch (error) {
      patch = retryFields(row, error instanceof ServerError ? error.message : 'Receipt image upload needs attention.');
    }
    ledger.updateRows(new Map([[row.id, patch]]));
    onChanged();
  }
}

module.exports = { flush, resultPatch };
