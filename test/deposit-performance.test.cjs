const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createDepositMonitor } = require('../app/deposit-performance.cjs');
const { flush } = require('../app/sync.cjs');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-perf-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'deposit-performance.jsonl') };
}

test('deposit timings never include identifiers, receipt data or exception text', async t => {
  const { dir, file } = sandbox(t);
  const secret = 'PRIVATE-SAMPLE-000000';
  const lines = [];
  const monitor = createDepositMonitor(dir, line => lines.push(line));
  const timing = monitor.begin();
  timing.queued();
  timing.xml();
  timing.xml(true);
  timing.check('history', 'field-changed');
  timing.recheck('history', true);
  timing.check('receipt', secret);
  timing.check(secret, secret);
  const result = await timing.measure('historyRead', async () => ({ identifier: secret }));
  assert.equal(result.identifier, secret);
  await assert.rejects(
    timing.measure('receiptVerify', async () => {
      throw new Error(secret);
    }),
  );
  timing.start(secret)();
  timing.finish('saved', '2026-11-30T02:48:00.321Z', '2026-11-30T02:48:00.000Z', secret);
  monitor.network('upload', secret)(false);
  monitor.network('upload', secret)(true);
  monitor.begin().finish(secret);
  await monitor.drain();
  const disk = fs.readFileSync(file, 'utf8');
  assert.equal(disk.trim(), lines.join('\n'));
  assert.ok(!disk.includes(secret));
  const [saved, failed, uploaded, rejected] = lines.map(line => JSON.parse(line));
  assert.equal(saved.estimatedNotificationLagMs, 321);
  assert.equal(saved.xmlReads, 2);
  assert.equal(saved.fileFallbacks, 1);
  assert.equal(saved.checks.historyXml, 'same');
  assert.equal(saved.checks.receipt, 'unknown');
  assert.ok(saved.ms.historyRead >= 0 && saved.ms.receiptVerify >= 0);
  assert.equal(failed.result, 'retry');
  assert.equal(uploaded.attempt, saved.attempt);
  assert.equal(uploaded.result, 'uploaded');
  assert.equal(rejected.result, 'unknown');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('monitoring follows the actual uploaded evidence when two phones finish out of order', async t => {
  const { dir } = sandbox(t);
  const lines = [];
  const monitor = createDepositMonitor(dir, line => lines.push(JSON.parse(line)));
  for (const key of ['first', 'second']) monitor.begin().finish('saved', undefined, undefined, key);
  const rows = ['second', 'first'].map(evidence => ({
    id: evidence,
    evidence,
    transactionId: 'test',
    baseUrl: 'test',
    status: 'stored',
    screenshotWanted: true,
    nextAttempt: 0,
  }));
  const ledger = {
    state: { rows },
    evidenceFile: key => key,
    updateRows: changes => {
      for (const [id, patch] of changes)
        Object.assign(
          rows.find(row => row.id === id),
          patch,
        );
    },
  };
  const server = { baseUrl: 'test', upload: async () => {} };
  await flush(server, ledger, undefined, monitor);
  await flush(server, ledger, undefined, monitor);
  await monitor.drain();
  assert.deepEqual(
    lines.filter(item => item.result === 'uploaded').map(item => item.attempt),
    [2, 1],
  );
  assert.ok(rows.every(row => row.evidenceUploaded));
});

test('rotate local measurements and tolerate a closed terminal or unavailable directory', async t => {
  const { dir, file } = sandbox(t);
  fs.writeFileSync(file, Buffer.alloc(256 * 1024), { mode: 0o600 });
  const monitor = createDepositMonitor(dir, () => {
    throw Error('closed');
  });
  monitor.begin().finish('waiting');
  await monitor.drain();
  assert.ok(fs.existsSync(file + '.1'));
  assert.ok(fs.statSync(file).size < 1024);
  const blocked = createDepositMonitor(file, () => {});
  blocked.begin().finish('error');
  await blocked.drain();
});

test('a rejected batch reports the split and distinguishes the individual submissions', async t => {
  const { dir } = sandbox(t);
  const lines = [];
  const monitor = createDepositMonitor(dir, line => lines.push(JSON.parse(line)));
  const rows = ['a', 'b'].map(key => ({ id: key, key, baseUrl: 'test', status: 'queued', nextAttempt: 0 }));
  const ledger = {
    state: { rows },
    updateRows: changes => {
      for (const [id, patch] of changes)
        Object.assign(
          rows.find(row => row.id === id),
          patch,
        );
    },
  };
  const server = {
    baseUrl: 'test',
    match: async batch => {
      if (batch.some(row => row.key === 'a')) throw Object.assign(new Error('PRIVATE SAMPLE'), { status: 400 });
      return [{ idempotencyKey: 'b', transactionId: 'test', outcome: 'matched' }];
    },
  };
  await flush(server, ledger, undefined, monitor);
  await monitor.drain();
  assert.deepEqual(
    lines.map(item => item.result),
    ['split', 'rejected', 'submitted'],
  );
  assert.deepEqual(
    rows.map(row => row.status),
    ['rejected', 'matched'],
  );
  assert.ok(!JSON.stringify(lines).includes('PRIVATE SAMPLE'));
});
