const { createHash } = require('node:crypto');

const INCOMING = /\breceived\b|\bincoming\b|\bmoney in\b|\bpayment credited\b|\btransfer from\b|လက်ခံ|လွှဲပေး|ဝင်ရောက်|လွှဲပို့ပေး|ငွေဝင်/iu;
const OUTGOING = /\byou sent\b|\bsent to\b|\btransfer to\b|\bpaid to\b|ငွေပေးချေ/iu;
const CODE = /\b(?:txn|transaction|transfer)\s*(?:id|no\.?|number|code)\s*[:：#]?\s*\n?\s*([a-z0-9]+(?:-[a-z0-9]+)*)\b/giu;
const ACCOUNT = /(?:^|\n)\s*(?:sender(?:'s)?|from)\s+(?:account(?:\s+(?:no\.?|number))?|phone(?:\s+number)?|mobile(?:\s+number)?)\s*[:：]?\s*(\+?\d[\d -]{5,29})(?=\s*(?:\n|$))/giu;
const NAME = /(?:^|\n)\s*(?:sender(?:'s)?(?:\s+(?:account\s+)?name)?|from(?:\s+name)?)\s*[:：]\s*([^\n]+)/giu;
const MONEY = /\b(?:amount(?: received)?|you received|received)\s*[:：]?\s*(?:(?:MMK|Ks\.?|K\.)\s*)?(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?=\s*(?:MMK|Ks\b|kyats?\b|ကျပ်|$|\n))/giu;
const CURRENCY_MONEY = /\b(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:MMK\b|Ks\b|kyats?\b|ကျပ်)/giu;
const ISO = /\b(\d{4})-(\d{2})-(\d{2})[ T]+(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?\b/giu;
const SLASH_DATE = /\b(\d{2})\/(\d{2})\/(\d{4})[ \t]+(\d{2}):(\d{2}):(\d{2})\b/gu;
const MONTH_NAME = /\b(\d{1,2})[ -]+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[ ,\n-]+(\d{4})[ ,\n]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[ \t]*(AM|PM))?\b/giu;
const MONTH_FIRST = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[ -]+(\d{1,2})[ ,\n-]+(\d{4})[ ,\n]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[ \t]*(AM|PM))?\b/giu;
const SECRET = /\b(?:otp|pin|passcode|password|verification code)\b/iu;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MAX_AMOUNT = 9_999_999_999.99;

function digest(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function unique(values) {
  const distinct = new Set(values.filter(value => value != null && value !== ''));
  return distinct.size === 1 ? distinct.values().next().value : undefined;
}

function toUtc(year, month, day, hour, minute, second = '00', offset = '+06:30', meridiem) {
  const h = Number(hour);
  if (meridiem && (h < 1 || h > 12)) return;
  const time = meridiem ? h % 12 + (meridiem.toUpperCase() === 'PM' ? 12 : 0) : h;
  if (time > 23 || Number(minute) > 59 || Number(second) > 59) return;
  const date = [year, month, day].map((value, index) => String(value).padStart(index ? 2 : 4, '0')).join('-');
  if (new Date(date + 'T00:00:00Z').toJSON()?.slice(0, 10) !== date) return;
  const zone = offset.length === 5 ? offset.slice(0, 3) + ':' + offset.slice(3) : offset.toUpperCase();
  return new Date(`${date}T${String(time).padStart(2, '0')}:${minute}:${second}${zone}`).toJSON() ?? undefined;
}

function codeOf(value) {
  if (typeof value !== 'string') return;
  const code = value.trim().replaceAll('-', '');
  if (/^[a-z0-9]{6,64}$/i.test(code) && /\d/.test(code)) return code;
}

function amountOf(value) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(String(value))) return;
  const amount = Number(value);
  if (amount > 0 && amount <= MAX_AMOUNT) return amount;
}

function accountOf(value) {
  if (typeof value !== 'string' || !/^\+?[\d -]+$/.test(value.trim())) return;
  const account = value.trim().replace(/[ -]/g, '');
  if (/^\+?\d{6,25}$/.test(account)) return account;
}

function parseReceipt(raw, direction = 'received') {
  const text = String(raw).normalize('NFKC').replace(/[၀-၉]/g, digit => String(digit.charCodeAt(0) - 0x1040));
  if (SECRET.test(text) || OUTGOING.test(text) !== (direction === 'sent')) return null;
  const incoming = INCOMING.test(text);
  const codes = [...text.matchAll(CODE)].map(match => codeOf(match[1])).filter(Boolean);
  const txCode = unique(codes);
  const amounts = [...text.matchAll(MONEY), ...text.matchAll(CURRENCY_MONEY)]
    .map(match => amountOf(match[1].replaceAll(',', '')));
  const dateOptions = [
    ...[...text.matchAll(ISO)].map(([, y, m, d, h, min, sec, offset]) => toUtc(y, m, d, h, min, sec, offset)),
    ...[...text.matchAll(SLASH_DATE)].map(([, d, m, y, h, min, sec]) => toUtc(y, m, d, h, min, sec)),
    ...[...text.matchAll(MONTH_NAME), ...[...text.matchAll(MONTH_FIRST)].map(([full, m, d, ...rest]) => [full, d, m, ...rest])]
      .map(([, d, m, y, h, min, sec, meridiem]) => toUtc(y, MONTHS.indexOf(m.slice(0, 3).toLowerCase()) + 1, d, h, min, sec, undefined, meridiem)),
  ];
  const names = [...text.matchAll(NAME)].map(match => match[1].trim()).filter(name => /\p{L}/u.test(name));
  const accounts = [...text.matchAll(ACCOUNT)].map(match => accountOf(match[1]));
  if (!incoming && !txCode) return null;
  return {
    incoming,
    txCode,
    multipleCodes: new Set(codes).size > 1,
    amount: unique(amounts),
    occurredAt: unique(dateOptions),
    counterparty: unique(names)?.slice(0, 200),
    counterpartyAccount: unique(accounts),
  };
}

function manualFields(input) {
  const date = String(input.bankTime ?? '');
  const [, y, m, d, h, min, sec] = date.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/) ?? [];
  const record = {
    txCode: codeOf(input.txCode),
    amount: amountOf(input.amount),
    occurredAt: y && toUtc(y, m, d, h, min, sec),
    counterparty: String(input.counterparty ?? '').trim().slice(0, 200) || undefined,
    counterpartyAccount: accountOf(input.counterpartyAccount),
  };
  if (!ready(record)) throw new Error('Enter the full Txn ID, amount and bank time from the KPay receipt.');
  if (input.counterpartyAccount && !record.counterpartyAccount) {
    throw new Error('Enter the full sender account number or leave it blank.');
  }
  return record;
}

function ready(fields) {
  return Boolean(fields.txCode && fields.amount && fields.occurredAt);
}

function receiptMatches(row, fields, allowTimeOnly = false) {
  if (row.amount && row.amount !== fields.amount) return false;
  return row.txCode ? row.txCode.toUpperCase() === fields.txCode?.toUpperCase() &&
    (!row.occurredAt || row.occurredAt === fields.occurredAt) :
    Boolean((row.amount || (allowTimeOnly && row.postedAt)) && receiptTimeMatches(row, fields));
}

function receiptTimeMatches(row, fields) {
  if (row.occurredAt) return row.occurredAt === fields.occurredAt;
  const notificationDelay = Date.parse(row.postedAt) - Date.parse(fields.occurredAt);
  return notificationDelay >= 0 && notificationDelay <= 60_000;
}

function historyTime(text, year, now = Date.now()) {
  const value = String(text ?? '').trim().replace(/[၀-၉]/g, digit => String(digit.charCodeAt(0) - 0x1040));
  const relative = /^(today|yesterday|ယနေ့|ဒီနေ့|မနေ့က)\s+(\d{2}:\d{2}:\d{2})$/iu.exec(value);
  if (relative) {
    const yesterday = /^(?:yesterday|မနေ့က)$/iu.test(relative[1]);
    const date = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Yangon', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now - (yesterday ? 86_400_000 : 0));
    return parseReceipt(`Transfer From\n${date} ${relative[2]}`)?.occurredAt;
  }
  const day = /^(\d{2}\/\d{2})\s+(\d{2}:\d{2}:\d{2})$/.exec(value);
  if (year && day) return parseReceipt(`Transfer From\n${day[1]}/${year} ${day[2]}`)?.occurredAt;
  return parseReceipt(`Transfer From\n${value}`)?.occurredAt;
}

function keyFor(paymentAccountId, txCode) {
  return digest('myanflix-kbzpay-received', paymentAccountId, txCode.toUpperCase());
}

module.exports = { digest, parseReceipt, manualFields, ready, receiptMatches, receiptTimeMatches, historyTime, keyFor };
