const { receiptTimeMatches } = require('./payments.cjs');

const RECENT_MS = 120_000;
const QUICK_MS = 20_000;
const RECOVERY_INTERVAL = 5 * 60_000;
const MAX_OLDER_PAGES = 3;
const PLAIN_SEARCH_MS = 15 * 60_000;

// Completing a partial alert replaces the ledger row. Use the original phone
// timestamp, never the completion time, for priority and retry decisions.
function alertTime(row) {
  return Date.parse(row.postedAt || row.occurredAt) || 0;
}

function depositBatch(rows, now = Date.now()) {
  const ordered = rows.toSorted((a, b) => alertTime(b) - alertTime(a));
  const recent = ordered.filter(row => Math.abs(now - alertTime(row)) < RECENT_MS);
  // Old "Received" messages without an identifier must not keep taking
  // over the phone. Keep them in the ledger for visible matches only.
  const searchable = recent.length
    ? recent
    : ordered.filter(row => row.amount || row.txCode || Math.abs(now - alertTime(row)) < PLAIN_SEARCH_MS);
  return {
    pending: rows,
    rows: recent.length ? recent : ordered,
    searchable,
    historyOnly: !searchable.length,
    recent: recent.length > 0,
    quick: recent.some(row => Math.abs(now - alertTime(row)) < QUICK_MS),
  };
}

function retryDelay(batch, scan, saved, interrupted = false) {
  if (interrupted && !batch.recent) return batch.historyOnly ? RECOVERY_INTERVAL : 10_000;
  if (scan.returning && !scan.depth) return batch.recent ? 4_000 : RECOVERY_INTERVAL;
  // The normal phone poll already spaces consecutive passes by about 1.2 s.
  if (saved || scan.fastRetry || batch.quick) return 0;
  if (batch.recent) return 4_000;
  return RECOVERY_INTERVAL;
}

// Plan all visible matches together. A returned receipt is still verified
// against the alert and the actual detail screen before it can be saved.
function visibleTargets(candidates, pending) {
  const targets = [];
  for (const row of pending) {
    const matches = candidates.filter(
      ({ payment }) => (!row.amount || row.amount === payment.amount) && receiptTimeMatches(row, payment),
    );
    if (matches.length === 1) targets.push({ id: row.id, ...matches[0] });
  }
  return targets;
}

// A gesture toward the top moves the list toward newer payments. The page
// signature excludes moving decorations, spinners and the notification bar.
function planDepositHistory(batch, page, scan, now = Date.now()) {
  const { rows, recent, historyOnly } = batch;
  const { signature, candidates, times, canRefresh, canScroll } = page;
  const changed = scan.page !== signature;
  const previous = scan.direction;
  const depth = scan.depth ?? 0;
  scan.fastRetry = false;
  scan.direction = undefined;
  scan.page = signature;
  if (changed) scan.tried = [];

  function move(direction) {
    scan.direction = direction;
    scan.fastRetry = true;
    return { direction };
  }

  // Returning to the list after a receipt may have changed every row.
  // Never reuse tap coordinates from a previous screen.
  const targets = visibleTargets(candidates, rows);
  const target = targets.find(item => !scan.tried?.includes(item.id));
  const newest = rows[0];
  const firstLook = scan.refreshedAt === undefined;
  const refreshDue = firstLook || now - scan.refreshedAt >= (batch.quick ? 2000 : 10_000);
  const towardTop = canRefresh || canScroll;

  // Always start a fresh notification at the newest end. When the exact
  // dated payment is already visible, avoid a needless network refresh.
  if (recent && firstLook && towardTop && (!newest.occurredAt || target?.id !== newest.id)) {
    scan.refreshedAt = now;
    if (depth) scan.depth = depth - 1;
    return move('newer');
  }

  if (!scan.returning && target) {
    scan.refreshedAt ??= now;
    scan.tried = [...(scan.tried ?? []), target.id];
    scan.fastRetry = targets.some(item => !scan.tried.includes(item.id));
    return { target };
  }
  scan.tried = [];
  const oldestVisible = Math.min(...times);
  const newestVisible = Math.max(...times);
  const wanted = row => Date.parse(row.occurredAt || row.postedAt);

  // If History was left in the middle, head back toward newer entries.
  // Never let an unidentified old alert start a search down the list.
  if (
    historyOnly &&
    !scan.returning &&
    towardTop &&
    (firstLook || (previous === 'newer' && changed)) &&
    (scan.topSteps ?? 0) < MAX_OLDER_PAGES + 1
  ) {
    scan.refreshedAt = now;
    scan.topSteps = (scan.topSteps ?? 0) + 1;
    return move('newer');
  }

  // Fresh work stays at the top unless the entire burst predates the
  // visible page. In an idle recovery pass, look for any older alert.
  const needsOlder = recent
    ? rows.every(row => wanted(row) < oldestVisible)
    : batch.searchable.some(row => wanted(row) < oldestVisible);
  if (
    !historyOnly &&
    !scan.returning &&
    canScroll &&
    times.length &&
    needsOlder &&
    depth < MAX_OLDER_PAGES &&
    !(previous === 'older' && !changed)
  ) {
    scan.depth = depth + 1;
    return move('older');
  }

  // Finish bounded recovery at the top, even when the last receipt was
  // captured on an older page. Stop when the page no longer moves.
  if (depth > 0 && towardTop) {
    if (previous === 'newer' && !changed) scan.depth = 0;
    else {
      scan.returning = true;
      scan.depth = depth - 1;
      return move('newer');
    }
  }
  if (scan.returning) return {};
  if (recent && towardTop && (refreshDue || (previous === 'newer' && changed && wanted(newest) > newestVisible))) {
    scan.refreshedAt = now;
    return move('newer');
  }
  return {};
}

module.exports = { depositBatch, retryDelay, planDepositHistory, RECOVERY_INTERVAL };
