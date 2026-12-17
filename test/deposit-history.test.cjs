const test = require('node:test');
const assert = require('node:assert/strict');
const { depositBatch, retryDelay, planDepositHistory, RECOVERY_INTERVAL } = require('../app/deposit-history.cjs');

const now = Date.parse('2026-11-30T09:18:02+06:30');
const at = secondsAgo => new Date(now - secondsAgo * 1000).toISOString();
const fresh = { id: 'latest', postedAt: at(0), occurredAt: at(2), amount: 13000 };
const old = { id: 'old', postedAt: at(22 * 3600) };

function page(...payments) {
  return {
    signature: JSON.stringify(payments),
    canRefresh: true,
    canScroll: true,
    times: payments.map(payment => Date.parse(payment.occurredAt)),
    candidates: payments.map(payment => ({ payment })),
  };
}

test('fresh deposits take priority, without deleting stale work or waiting for its cooldown', () => {
  const burst = [old, { ...old, id: 'known', amount: 7000 }, fresh];
  const batch = depositBatch(burst, now);
  assert.deepEqual(batch.rows, [fresh]);
  assert.equal(batch.pending.length, 3);
  assert.equal(retryDelay(batch, {}, false), 0);
  assert.equal(retryDelay(depositBatch(burst, now + 21_000), {}, false), 4000);
  assert.equal(retryDelay(depositBatch(burst, now + 121_000), {}, false), RECOVERY_INTERVAL);
  assert.equal(planDepositHistory(batch, page(fresh), {}, now).target.id, fresh.id);
});

test('start at the newest end, refresh promptly and avoid bouncing down the list', () => {
  const batch = depositBatch([old, { id: 'plain', postedAt: at(0) }], now);
  const scan = {};
  const latest = page({ amount: 12000, occurredAt: at(70) });
  const step = (view, ms) => planDepositHistory(batch, view, scan, now + ms);
  assert.equal(step(page({ amount: 8000, occurredAt: at(3600) }), 0).direction, 'newer');
  assert.equal(step(latest, 1000).direction, 'newer');
  assert.deepEqual(step(latest, 2200), {});
  assert.equal(step(latest, 3400).direction, 'newer');
  assert.equal(step(page(fresh), 4500).target.id, 'plain');
});

test('old alerts with no identifiers do not open History or request older pages', () => {
  const batch = depositBatch([old], now);
  const scan = {};
  assert.equal(batch.historyOnly, true);
  assert.equal(planDepositHistory(batch, page(fresh), scan, now).direction, 'newer');
  assert.deepEqual(planDepositHistory(batch, page(fresh), scan, now + 1500), {});
  assert.equal(retryDelay(batch, scan, false), RECOVERY_INTERVAL);
  const mixed = depositBatch([old, { ...old, postedAt: at(200), id: 'known', amount: 9000 }], now);
  assert.deepEqual(planDepositHistory(mixed, page({ ...fresh, occurredAt: at(300) }), {}, now), {});
});

test('only search older when dates justify it, bound recovery, then restore the top', () => {
  const batch = depositBatch([{ ...old, amount: 7000 }], now);
  const scan = {};
  const directions = [2, 60, 120, 180, 120, 60].map(
    age => planDepositHistory(batch, page({ ...fresh, occurredAt: at(age) }), scan, now).direction,
  );
  assert.deepEqual(directions, ['older', 'older', 'older', 'newer', 'newer', 'newer']);
  assert.equal(scan.depth, 0);
  assert.equal(retryDelay(batch, scan, false), RECOVERY_INTERVAL);
  const stuck = {};
  assert.equal(planDepositHistory(batch, page(fresh), stuck, now).direction, 'older');
  assert.equal(planDepositHistory(batch, page(fresh), stuck, now).direction, 'newer');
  assert.deepEqual(planDepositHistory(batch, page(fresh), stuck, now), {});
});

test('process visible payments newest first and give the next receipt a turn after a mismatch', () => {
  const second = { id: 'second', postedAt: at(9), occurredAt: at(11), amount: 18000 };
  const batch = depositBatch([second, fresh], now);
  const scan = {};
  const list = page(fresh, second);
  assert.equal(planDepositHistory(batch, list, scan, now).target.id, fresh.id);
  assert.equal(scan.fastRetry, true);
  assert.equal(planDepositHistory(batch, list, scan, now).target.id, second.id);
  assert.equal(planDepositHistory(batch, page(fresh), scan, now).target.id, fresh.id);
});

test('a plain alert with multiple possible receipts cannot trigger a guessed tap', () => {
  const batch = depositBatch([{ id: 'plain', postedAt: at(0) }], now);
  const list = page(fresh, { ...fresh, occurredAt: at(13) });
  const scan = {};
  assert.equal(planDepositHistory(batch, list, scan, now).direction, 'newer');
  assert.deepEqual(planDepositHistory(batch, list, scan, now + 1200), {});
});

test('a late notification cannot pull a fresh burst away from the top', () => {
  const late = { ...fresh, id: 'delayed', postedAt: at(0), occurredAt: at(180) };
  const batch = depositBatch([late, { ...fresh, postedAt: at(1) }], now);
  const list = page({ ...fresh, occurredAt: at(40) });
  const scan = {};
  assert.equal(planDepositHistory(batch, list, scan, now).direction, 'newer');
  assert.deepEqual(planDepositHistory(batch, list, scan, now + 1200), {});
});

test('return to the top even after the last pending receipt has been saved', () => {
  const batch = depositBatch([], now);
  const scan = { depth: 2, returning: true };
  assert.equal(batch.historyOnly, true);
  assert.equal(planDepositHistory(batch, page({ ...fresh, occurredAt: at(30) }), scan, now).direction, 'newer');
  assert.equal(retryDelay(batch, scan, false), 0);
  assert.equal(planDepositHistory(batch, page(fresh), scan, now).direction, 'newer');
  assert.equal(scan.depth, 0);
});
