const { digest, parseReceipt } = require('./payments.cjs');

const KPAY = 'com.kbzbank.kpaycustomer';
const RECORD = /^\s*NotificationRecord\(([^:]+):\s+pkg=([^\s)]+)[^\n]*$/gm;
const EXTRAS = /^([ \t]*)android\.(title|text|bigText|textLines)\s*=\s*(?:[\w.$\[\]]+ \(([\s\S]*?)\)(?=\r?\n[ \t]*(?:android\.|\}|\[\d+\])|$)|null)/gm;
const ARRAY_ENTRY = /^[ \t]+\[(\d+)\]\s+([^\r\n]+)/gm;
const SECRET = /\b(?:otp|pin|passcode|password|verification code|one[- ]time code)\b|အတည်ပြုကုဒ်/iu;
const OUTGOING = /\b(?:you (?:have )?sent|sent to|transfer to|paid to|you paid)\b/iu;
const TRANSACTION = /\b(?:txn id|transaction id|cash[ -]in|fund transfer)\b|ငွေလွှဲ/iu;
const AMOUNT = /[0-9၀-၉][0-9၀-၉,.]*\s*(?:MMK|Ks\b|kyats?\b|ကျပ်)/iu;

function paymentAlert(text) {
  return !SECRET.test(text) && !OUTGOING.test(text) &&
    (parseReceipt(text)?.incoming || (TRANSACTION.test(text) && AMOUNT.test(text)));
}

function getExtras(record) {
  const fields = {};
  const original = record.split(/^\s*publicNotification=/m, 1)[0];
  const extrasStart = original.match(/^([ \t]*)extras=\{/m);
  if (!extrasStart) return fields;
  const content = original.slice(extrasStart.index + extrasStart[0].length);
  const ending = content.split('\n' + extrasStart[1] + '}', 1)[0].trimEnd();
  const lines = [...ending.matchAll(EXTRAS)];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index];
    if (match[2] === 'textLines') {
      const end = lines[index + 1]?.index ?? ending.length;
      const values = ending.slice(match.index + match[0].length, end);
      fields.textLines = [...values.matchAll(ARRAY_ENTRY)].map(line => line[2].trim());
    } else {
      fields[match[2]] = match[3]?.trim();
    }
  }
  return fields;
}

function paymentBlocks(fields, summary) {
  const items = (fields.textLines ?? []).filter(paymentAlert);
  if (summary) return items;
  if (items.length > 1 || (items.length === 1 && !fields.text && !fields.bigText)) return items;
  const texts = [...new Set([fields.title, fields.bigText, fields.text, ...items].filter(Boolean))];
  const combined = texts.filter(text => !texts.some(other => other !== text && other.includes(text))).join('\n');
  if (paymentAlert(combined)) return [combined];
  // A shortened summary can have phrasing that differs from the full alert.
  return items;
}

function parseNotifications(output, now = Date.now()) {
  if (!/^\s*(?:Current Notification Manager state\b|Notification List:)/im.test(output) &&
      !/^\s*NotificationRecord\(/m.test(output)) {
    throw new Error('Android did not provide its active notification list.');
  }
  const records = [...output.matchAll(RECORD)];
  const alerts = new Map();
  let hidden = 0;
  const summaryAlerts = [];
  for (let index = 0; index < records.length; index += 1) {
    const match = records[index];
    if (match[2] !== KPAY) continue;
    const record = output.slice(match.index + match[0].length, records[index + 1]?.index);
    const key = record.match(/^\s*key=(\S+)/m)?.[1] ?? match[1];
    const postTime = Number(record.match(/^\s*(?:mUpdateTimeMs|postTime)=(\d{13})\b/m)?.[1]) ||
      Number(record.match(/^\s*when=(\d{13})\b/m)?.[1]);
    const postedAt = postTime || now;
    const flags = record.match(/^\s*flags=(.*)$/m)?.[1] ?? '';
    const groupSummary = /GROUP_SUMMARY/i.test(flags) ||
      (/^0x[0-9a-f]+$/i.test(flags.trim()) && Boolean(Number(flags.trim()) & 0x200));
    const blocks = paymentBlocks(getExtras(record), groupSummary);
    if (!blocks.length && /android\.(?:bigText|text)=\S+ \[length=\d+\]/.test(record)) hidden += 1;
    const copies = new Map();
    for (const block of blocks) {
      const text = block.slice(0, 8000);
      const repeat = copies.get(text) ?? 0;
      copies.set(text, repeat + 1);
      if (groupSummary) {
        // Summary lists are often reposted with old lines. Use the line and its
        // occurrence count, then prefer the equivalent individual alert.
        summaryAlerts.push({ text, postedAt, id: digest('usb-summary', key, text, repeat) });
      } else {
        const id = digest('usb-alert', key, postTime || match[1], text, repeat);
        alerts.set(id, { id, postedAt, text });
      }
    }
  }
  const active = [...alerts.values()];
  const linked = new Set();
  const normalize = text => text.replace(/^KBZ\s*Pay\s*\r?\n/i, '').replace(/\s+/g, ' ').trim();
  for (const alert of summaryAlerts) {
    const match = active.find(candidate =>
      !linked.has(candidate.id) && normalize(candidate.text) === normalize(alert.text));
    if (match) {
      linked.add(match.id);
      match.aliases = [alert.id];
      continue;
    }
    alerts.set(alert.id, alert);
  }
  return { events: [...alerts.values()].sort((a, b) => a.postedAt - b.postedAt), hidden };
}

module.exports = { KPAY, parseNotifications };
