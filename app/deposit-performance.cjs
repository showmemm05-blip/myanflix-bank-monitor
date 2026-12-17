const fs = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const STAGES = new Set([
  'queue',
  'open',
  'refresh',
  'historyRead',
  'historyFrame',
  'historyVerify',
  'openDetail',
  'receiptRead',
  'screenshot',
  'receiptVerify',
  'return',
  'save',
  'submit',
  'upload',
]);
const CHECKS = new Set([
  'stable',
  'field-changed',
  'blank-field',
  'invalid-bounds',
  'unknown-layout',
  'image-error',
  'image-size',
  'no-reference',
  'no-frame',
  'reference-late',
  'reference-error',
  'not-recent',
  'no-history-match',
]);
const RESULTS = new Set(['saved', 'waiting', 'interrupted', 'error', 'submitted', 'uploaded', 'retry']);
const LIMIT = 256 * 1024;

// Only static event names, local sequence numbers and durations leave this
// module. Never serialize phone objects, bank identifiers, images or errors.
function createDepositMonitor(directory, print = line => console.info('[deposit-perf]', line)) {
  const filename = path.join(directory, 'deposit-performance.jsonl');
  const uploads = new Map();
  let sequence = 0,
    writes = Promise.resolve(),
    pending = 0;
  function emit(record) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...record });
    try {
      print(line);
    } catch {
      /* The terminal may already be closed. */
    }
    if (pending >= 64) return;
    pending++;
    writes = writes
      .then(async () => {
        const size = await fs.stat(filename).then(
          stat => stat.size,
          err => {
            if (err.code !== 'ENOENT') throw err;
            return 0;
          },
        );
        if (size + line.length >= LIMIT) await fs.rename(filename, filename + '.1');
        await fs.appendFile(filename, line + '\n', { mode: 0o600 });
      })
      .catch(() => {
        /* A full disk must not block receipt processing. */
      })
      .finally(() => {
        pending--;
      });
  }

  function begin() {
    const attempt = ++sequence;
    const started = performance.now();
    const ms = {};
    const checks = {};
    let xmlReads = 0,
      fileFallbacks = 0;
    function mark(stage, start) {
      if (STAGES.has(stage)) ms[stage] = Math.round(performance.now() - start);
    }
    return {
      start(stage) {
        const time = performance.now();
        return () => mark(stage, time);
      },
      queued() {
        mark('queue', started);
      },
      async measure(stage, work) {
        const start = performance.now();
        try {
          return await work();
        } finally {
          mark(stage, start);
        }
      },
      xml(fileFallback = false) {
        xmlReads++;
        if (fileFallback) fileFallbacks++;
      },
      check(screen, code) {
        if (screen === 'history' || screen === 'receipt') checks[screen] = CHECKS.has(code) ? code : 'unknown';
      },
      recheck(screen, ok) {
        if (screen === 'history' || screen === 'receipt') checks[screen + 'Xml'] = ok ? 'same' : 'changed';
      },
      finish(result, detectedAt, postedAt, evidence) {
        const elapsedMs = Math.round(performance.now() - started);
        const detected = Date.parse(detectedAt);
        const estimatedLag = detected - Date.parse(postedAt);
        if (result === 'saved' && evidence) {
          // The in-memory association lets delayed uploads reference the
          // capture attempt even when a partial ledger row was replaced.
          if (uploads.size >= 256) uploads.delete(uploads.keys().next().value);
          uploads.set(evidence, { attempt, saved: performance.now() });
        }
        emit({
          attempt,
          result: RESULTS.has(result) ? result : 'unknown',
          elapsedMs,
          ms,
          checks,
          xmlReads,
          fileFallbacks,
          ...(result === 'saved' &&
            Number.isFinite(detected) && { detectedToSaveMs: Math.max(0, Date.now() - detected) }),
          ...(result === 'saved' && Math.abs(estimatedLag) < 120000 && { estimatedNotificationLagMs: estimatedLag }),
        });
      },
    };
  }

  function network(stage, evidence) {
    const start = performance.now();
    const trace = uploads.get(evidence);
    return (ok, reason) => {
      if (stage !== 'upload' && stage !== 'submit') return;
      const now = performance.now();
      const failed = reason === 'rejected' || reason === 'split' ? reason : 'retry';
      emit({
        attempt: trace?.attempt,
        result: ok ? (stage === 'upload' ? 'uploaded' : 'submitted') : failed,
        ms: { [stage]: Math.round(now - start) },
        ...(trace && stage === 'upload' && { sinceSaveMs: Math.round(now - trace.saved) }),
      });
      if (ok && stage === 'upload') uploads.delete(evidence);
    };
  }
  function notificationPoll() {
    const start = performance.now();
    return () => emit({ result: 'detected', ms: { notificationRead: Math.round(performance.now() - start) } });
  }
  return { begin, network, notificationPoll, drain: () => writes };
}
module.exports = { createDepositMonitor };
