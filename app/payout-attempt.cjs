const { PayoutCheckError } = require('./phone.cjs');

const interrupted = 'Bank Monitor stopped during preparation, before payment confirmation.';
const unconfirmed = 'Bank Monitor could not verify the result of payment confirmation. Check the bank receipt.';

async function prepareOrRecoverPayout({ ledger, serial, account, api, active, stage, needsSelection }) {
  const existing = ledger.payoutFor(serial);
  const { baseUrl, paymentAccountId } = account;
  if (existing && !existing.evidenceConflict && (existing.evidence ||
      (existing.protocolVersion === 2 && (existing.reportPending || !existing.receiptNeedsReview)))) return existing;

  const job = !existing && await api.claimPayout(paymentAccountId);
  if (!active()) return;
  if (!job) {
    let status;
    try {
      status = await api.payoutAttemptStatus(paymentAccountId);
    } catch (error) {
      // A persisted dispatch or an identified bank transfer can still capture
      // its receipt offline. Older unscoped attempts need the server to disambiguate.
      if (existing?.expectedTxCode || existing?.protocolVersion === 2) return existing;
      throw error;
    }
    if (!active()) return;
    if (existing && !existing.evidence && status.job?.id !== existing.id) {
      // An account-level listing omits settled withdrawals. Only the exact
      // attempt's status can release an empty checkpoint and restore the queue.
      const exact = await api.payoutAttemptStatus(paymentAccountId, existing.id);
      if (!active()) return;
      if (exact.job === null && exact.state === 'SETTLED') {
        ledger.setPayout(serial, undefined);
        return;
      }
    }
    if (existing?.reportPending && (status.needsSelection || (status.job && status.job.id !== existing.id))) {
      const reported = await reportPayoutCheckpoint(api, ledger, serial, existing);
      if (!reported || !active()) return;
    }
    if (status.needsSelection) {
      needsSelection?.();
      return;
    }
    const recovery = status.job;
    if (!recovery) return existing;
    if (existing && recovery.id !== existing.id && !recovery.expectedTxCode) return existing;
    const conflictNeedsNewProof = existing?.evidenceConflict && recovery.expectedTxCode &&
      existing.txCode?.toUpperCase() !== recovery.expectedTxCode.toUpperCase();
    if (existing?.id === recovery.id && existing.expectedTxCode === recovery.expectedTxCode && !conflictNeedsNewProof) {
      return existing;
    }
    return ledger.selectReceiptRecovery(serial, { ...recovery, baseUrl, paymentAccountId });
  }

  const now = Date.now();
  let pending = {
    ...job, baseUrl, paymentAccountId, startedAt: now, readyAt: now,
    protocolVersion: 2, reportPending: true, reason: interrupted,
  };
  function save(fields) {
    const next = { ...pending, ...fields };
    ledger.setPayout(serial, next);
    pending = next;
  }
  ledger.setPayout(serial, pending);
  try {
    await stage(job, async () => {
      if (pending.dispatchIntent || !active()) throw new Error('Payout authorization is unavailable.');
      const startedAt = Date.now();
      save({ dispatchIntent: true, startedAt, readyAt: startedAt, reason: unconfirmed });
      const result = await api.authorizePayout(job.id, paymentAccountId);
      if (result?.authorized !== true || !active()) throw new Error('Payout authorization was not confirmed.');
      save({ dispatchAcknowledged: true, reportPending: false, reason: undefined });
    });
    if (!pending.dispatchAcknowledged) throw new Error('Payment confirmation was not authorized.');
  } catch (error) {
    save({
      reportPending: true,
      reason: pending.dispatchIntent ? unconfirmed :
        error instanceof PayoutCheckError ? error.message : 'The KBZPay screen could not be verified.',
    });
  }
  return pending;
}

// A durable checkpoint, including one created by an older desktop, is only
// reported/reconciled after restart. Never send the bank action from this path.
async function reportPayoutCheckpoint(api, ledger, serial, pending) {
  if (!pending.reportPending) return pending;
  let state;
  try {
    ({ state } = await api.reportPayout(pending.id, pending.reason));
  } catch (error) {
    if (error.status !== 409) throw error;
    const status = await api.payoutAttemptStatus(pending.paymentAccountId, pending.id);
    state = status.job?.id === pending.id ? 'READY' : status.state;
  }
  if (['RECEIPT_SAVED', 'SETTLED', 'BLOCKED', 'CLOSED'].includes(state) && !pending.evidence) {
    ledger.setPayout(serial, undefined);
    return;
  }
  // Let the idempotent receipt endpoint confirm the exact transaction even if a
  // concurrent reporter already saved a receipt for this attempt.
  if (state !== 'READY' && !(['RECEIPT_SAVED', 'SETTLED'].includes(state) && pending.evidence)) {
    throw new Error('The payout outcome has not been confirmed.');
  }
  const next = {
    ...pending, reportPending: false, reason: undefined,
    receiptNeedsReview: Boolean(pending.reason || pending.receiptNeedsReview),
  };
  ledger.setPayout(serial, next);
  return next;
}

module.exports = { prepareOrRecoverPayout, reportPayoutCheckpoint };
