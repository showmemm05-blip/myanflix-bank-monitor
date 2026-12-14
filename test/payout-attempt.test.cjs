const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Ledger } = require('../app/ledger.cjs');
const { prepareOrRecoverPayout, reportPayoutCheckpoint } = require('../app/payout-attempt.cjs');
const { Server } = require('../app/server.cjs');

const serial = 'test-usb';
const account = { phoneSerial: serial, baseUrl: 'https://example.test/api', paymentAccountId: 'account-a' };
const job = { id: 'attempt-a', withdrawalId: 'withdrawal-a', amount: '500.00' };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'test-kpay-payout-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledger = new Ledger(directory);
  const runs = { claims: 0, authorizations: 0, sends: 0 };
  const api = {
    async claimPayout() { runs.claims++; return job; },
    async authorizePayout(id, paymentAccountId) {
      assert.equal(id, job.id);
      assert.equal(paymentAccountId, account.paymentAccountId);
      assert.equal(new Ledger(directory).payoutFor(serial).dispatchIntent, true);
      runs.authorizations++;
      return { authorized: true };
    },
    async reportPayout() { return { recorded: true, state: 'READY' }; },
  };
  return {
    ledger, serial, account, api, active: () => true, runs,
    async stage(_, authorize) {
      await authorize();
      assert.equal(new Ledger(directory).payoutFor(serial).dispatchAcknowledged, true);
      runs.sends++;
    },
  };
}

test('the v2 client claims, authorizes and checks the exact attempt with the paired account', async t => {
  const f = fixture(t);
  const calls = [];
  const responses = [{ job }, { authorized: true }, { job }];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([options.method, url, JSON.parse(options.body)]);
    return Response.json({ success: true, data: responses.shift() });
  });
  f.api = new Server(account.baseUrl, serial, 'mock-token');
  const started = await prepareOrRecoverPayout(f);
  assert.equal(started.dispatchAcknowledged, true);
  assert.equal(f.runs.sends, 1);
  f.ledger = new Ledger(f.ledger.directory);
  await prepareOrRecoverPayout(f);
  assert.equal(f.runs.sends, 1);
  const { paymentAccountId } = account;
  await f.api.payoutAttemptStatus(paymentAccountId, started.id);
  const url = account.baseUrl + '/bank-events/payout-preparations';
  assert.deepEqual(calls, [
    ['POST', url + '/claim', { paymentAccountId, protocolVersion: 2 }],
    ['POST', url + '/' + job.id + '/dispatch', { paymentAccountId }],
    ['POST', url + '/waiting-for-receipt', { paymentAccountId, attemptId: job.id }],
  ]);
});

test('payout uploads keep the observed amount and phone through a restart, separate from the monitor', async t => {
  const { ledger } = fixture(t);
  const evidence = 'a'.repeat(64);
  ledger.saveEvidence(evidence, Buffer.from('89504e470d0a1a0a', 'hex'));
  ledger.setPayout(serial, { ...job, evidence, txCode: 'KBZ123456', receiptAmount: 500.25,
    receiptDevice: serial, occurredAt: '2026-12-14T01:20:30.000Z' });
  const saved = new Ledger(ledger.directory).payoutFor(serial);
  const server = new Server(account.baseUrl, 'monitor', 'mock-token');
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    uploads.push({ url, ...options });
    return Response.json({ recorded: true });
  });
  const args = [saved.id, saved.txCode, ledger.evidenceFile(saved.evidence), saved.occurredAt];
  await server.savePayoutReceipt(...args, saved.receiptAmount, saved.receiptDevice);
  await server.savePayoutReceipt(...args);
  assert.equal(uploads[0].headers['X-Device-Serial'], 'monitor');
  assert.equal(uploads[0].body.get('deviceSerial'), serial);
  assert.equal(uploads[0].body.get('receiptAmount'), '500.25');
  assert.equal(uploads[0].body.get('txCode'), saved.txCode);
  assert.equal(uploads[0].body.get('occurredAt'), saved.occurredAt);
  assert.equal(uploads[0].body.get('file').size, 8);
  assert.equal(uploads[1].body.has('receiptAmount'), false);
  assert.equal(uploads[1].body.has('deviceSerial'), false);
});

test('restart after bank acceptance resumes the attempt without another claim or bank action', async t => {
  const f = fixture(t);
  const send = f.stage.bind(f);
  f.stage = async (...args) => { await send(...args); throw new Error('USB lost after confirmation'); };
  const first = await prepareOrRecoverPayout(f);
  assert.equal(first.reportPending, true);
  f.ledger = new Ledger(f.ledger.directory);
  const again = await prepareOrRecoverPayout(f);
  const recovered = await reportPayoutCheckpoint(f.api, f.ledger, serial, again);
  assert.equal(recovered.receiptNeedsReview, true);
  assert.equal(recovered.reason, undefined);
  assert.deepEqual(f.runs, { claims: 1, authorizations: 1, sends: 1 });
  assert.deepEqual(await prepareOrRecoverPayout(f), recovered);
});

test('lost dispatch reply can only reconcile, including when a late grant reached the server', async t => {
  const f = fixture(t);
  const authorize = f.api.authorizePayout.bind(f.api);
  f.api.authorizePayout = async (...args) => { await authorize(...args); throw new Error('response lost'); };
  const first = await prepareOrRecoverPayout(f);
  assert.equal(first.dispatchIntent, true);
  assert.equal(first.dispatchAcknowledged, undefined);
  f.ledger = new Ledger(f.ledger.directory);
  const restored = await prepareOrRecoverPayout(f);
  await reportPayoutCheckpoint(f.api, f.ledger, serial, restored);
  assert.deepEqual(f.runs, { claims: 1, authorizations: 1, sends: 0 });
  assert.equal(f.ledger.payoutFor(serial).receiptNeedsReview, true);
});

test('failed local dispatch checkpoint prevents the backend grant and the bank action', async t => {
  const f = fixture(t);
  const save = f.ledger.setPayout.bind(f.ledger);
  f.ledger.setPayout = (phone, next) => {
    if (next?.dispatchIntent) throw new Error('disk full');
    save(phone, next);
  };
  const result = await prepareOrRecoverPayout(f);
  assert.ok(result.reason);
  assert.equal(result.dispatchIntent, undefined);
  assert.deepEqual(f.runs, { claims: 1, authorizations: 0, sends: 0 });
  f.api.reportPayout = async () => ({ recorded: true, state: 'BLOCKED' });
  assert.equal(await reportPayoutCheckpoint(f.api, f.ledger, serial, result), undefined);
  assert.equal(f.ledger.payoutFor(serial), undefined);
});

test('unrecognized grant response and repeated authorize calls never forward another payment', async t => {
  const f = fixture(t);
  f.api.authorizePayout = async () => ({ success: true });
  const pending = await prepareOrRecoverPayout(f);
  assert.equal(pending.dispatchAcknowledged, undefined);
  assert.equal(f.runs.sends, 0);
  f.ledger.setPayout(serial, undefined);
  f.api.authorizePayout = async () => { f.runs.authorizations++; return { authorized: true }; };
  f.stage = async (_, authorize) => {
    await authorize();
    f.runs.sends++;
    await authorize();
    f.runs.sends++;
  };
  await prepareOrRecoverPayout(f);
  assert.equal(f.runs.authorizations, 1);
  assert.equal(f.runs.sends, 1);
});

test('old checkpoints with a receipt stay in the queue on conflict and an ambiguous status', async t => {
  const f = fixture(t);
  const prior = { ...job, baseUrl: account.baseUrl, paymentAccountId: account.paymentAccountId,
    reportPending: true, evidence: 'saved-image' };
  f.ledger.setPayout(serial, prior);
  f.api.reportPayout = async () => { throw Object.assign(new Error('out of date'), { status: 409 }); };
  f.api.payoutAttemptStatus = async (id, attempt) => {
    assert.equal(id, account.paymentAccountId); assert.equal(attempt, job.id);
    return { job: null };
  };
  assert.equal((await prepareOrRecoverPayout(f)).evidence, 'saved-image');
  await assert.rejects(reportPayoutCheckpoint(f.api, f.ledger, serial, prior));
  assert.equal(f.ledger.payoutFor(serial).evidence, 'saved-image');
  assert.deepEqual(f.runs, { claims: 0, authorizations: 0, sends: 0 });
});

test('only exact settlement releases an empty legacy checkpoint and permits a later new claim', async t => {
  const f = fixture(t);
  f.ledger.setPayout(serial, { ...job, ...account, reportPending: true });
  let settled = false;
  f.api.payoutAttemptStatus = async (accountId, attemptId) => {
    assert.equal(accountId, account.paymentAccountId);
    if (attemptId === undefined) return { job: null };
    assert.equal(attemptId, job.id);
    return { job: null, state: settled ? 'SETTLED' : 'NEEDS_REVIEW' };
  };
  assert.equal((await prepareOrRecoverPayout(f)).id, job.id);
  settled = true;
  assert.equal(await prepareOrRecoverPayout(f), undefined);
  assert.equal(new Ledger(f.ledger.directory).payoutFor(serial), undefined);
  assert.deepEqual(f.runs, { claims: 0, authorizations: 0, sends: 0 });
  f.api.claimPayout = async () => { f.runs.claims++; return null; };
  await prepareOrRecoverPayout(f);
  assert.deepEqual(f.runs, { claims: 1, authorizations: 0, sends: 0 });
});

test('confirmed settlement keeps a captured receipt queued for idempotent upload', async t => {
  const f = fixture(t);
  const prior = { ...job, ...account, reportPending: true, evidence: 'receipt-image' };
  f.ledger.setPayout(serial, prior);
  f.api.reportPayout = async () => { throw Object.assign(new Error('already settled'), { status: 409 }); };
  f.api.payoutAttemptStatus = async (accountId, attemptId) => {
    assert.equal(accountId, account.paymentAccountId);
    assert.equal(attemptId, job.id);
    return { job: null, state: 'SETTLED' };
  };
  const saved = await reportPayoutCheckpoint(f.api, f.ledger, serial, await prepareOrRecoverPayout(f));
  assert.equal(saved.evidence, prior.evidence);
  assert.equal(saved.reportPending, false);
  assert.equal(new Ledger(f.ledger.directory).payoutFor(serial).evidence, prior.evidence);
  assert.deepEqual(f.runs, { claims: 0, authorizations: 0, sends: 0 });
});

test('multiple orphaned payouts require explicit selection and never call the phone payment flow', async t => {
  const f = fixture(t);
  f.api.claimPayout = async () => null;
  f.api.payoutAttemptStatus = async () => ({ job: null, needsSelection: true });
  let selectionRequested = 0;
  f.needsSelection = () => { selectionRequested++; };
  assert.equal(await prepareOrRecoverPayout(f), undefined);
  assert.equal(selectionRequested, 1);
  assert.equal(f.ledger.payoutFor(serial), undefined);
  const old = { ...job, baseUrl: account.baseUrl, paymentAccountId: account.paymentAccountId, readyAt: 10 };
  f.ledger.setPayout(serial, old);
  assert.equal(await prepareOrRecoverPayout(f), undefined);
  assert.equal(selectionRequested, 2);
  assert.deepEqual(f.ledger.payoutFor(serial), old);
  assert.equal(f.runs.sends, 0);
});

test('selected paid receipt can recover on the same phone as a different unresolved legacy attempt', async t => {
  const f = fixture(t);
  const old = { ...job, baseUrl: account.baseUrl, paymentAccountId: account.paymentAccountId,
    readyAt: 120, startedAt: 100, receiptNeedsReview: true };
  const selected = { ...job, id: 'attempt-b', withdrawalId: 'withdrawal-b', expectedTxCode: 'BANK000123456',
    readyAt: 500, startedAt: 300 };
  f.ledger.setPayout(serial, old);
  f.api.claimPayout = () => assert.fail('Existing money must never be sent again');
  f.api.payoutAttemptStatus = async () => ({ job: selected });
  const recovery = await prepareOrRecoverPayout(f);
  assert.equal(recovery.id, selected.id);
  assert.equal(recovery.expectedTxCode, selected.expectedTxCode);
  assert.equal(recovery.startedAt, 300);
  f.ledger = new Ledger(f.ledger.directory);
  assert.equal((await prepareOrRecoverPayout(f)).id, selected.id);
  f.ledger.setPayout(serial, undefined);
  assert.deepEqual(f.ledger.payoutFor(serial), old);
  assert.equal(f.runs.sends, 0);
});

test('loss of device session or disk failure after receiving a server grant prevents the send', async t => {
  for (const cause of ['session', 'disk']) {
    const f = fixture(t);
    let current = true;
    f.active = () => current;
    f.api.authorizePayout = async () => {
      if (cause === 'session') current = false;
      else {
        const write = f.ledger.setPayout.bind(f.ledger);
        f.ledger.setPayout = (phone, next) => {
          if (next.dispatchAcknowledged) throw new Error('Disk sync failed');
          write(phone, next);
        };
      }
      return { authorized: true };
    };
    const saved = await prepareOrRecoverPayout(f);
    assert.equal(f.runs.sends, 0);
    assert.equal(saved.dispatchIntent, true);
    assert.equal(saved.dispatchAcknowledged, undefined);
    assert.equal(new Ledger(f.ledger.directory).payoutFor(serial).reportPending, true);
  }
});

test('a conflicting legacy screenshot stays on disk while the selected full bank receipt is recovered', async t => {
  const f = fixture(t);
  const evidence = 'a'.repeat(64);
  f.ledger.saveEvidence(evidence, Buffer.from('synthetic'));
  f.ledger.setPayout(serial, { ...job, ...account, readyAt: 100, evidence, txCode: 'OLD123456',
    occurredAt: '2026-12-14T03:00:00Z', evidenceConflict: true });
  f.api.payoutAttemptStatus = async () => ({ job: { ...job, startedAt: 10, readyAt: 100, expectedTxCode: 'NEW123456' } });
  const selected = await prepareOrRecoverPayout(f);
  assert.equal(selected.evidence, undefined);
  assert.equal(selected.expectedTxCode, 'NEW123456');
  assert.equal(f.ledger.state.conflictingPayoutReceipts[evidence].txCode, 'OLD123456');
  assert.equal(fs.readFileSync(f.ledger.evidenceFile(evidence), 'utf8'), 'synthetic');
  assert.equal(f.runs.sends, 0);
});
