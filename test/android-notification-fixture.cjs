const { KPAY } = require('../app/notifications.cjs');
const timestamp = Date.parse('2026-11-30T02:45:00Z');

function notificationRecord({
  id, text, title = 'KBZPay', bigText, textLines, packageName = KPAY, flags = 'AUTO_CANCEL', time = timestamp,
  publicText, redacted = false,
}) {
  const key = `0|${packageName}|${id}|null|10244`;
  const extra = [
    `            android.title=String (${title})`,
    text && (redacted ? '            android.text=String [length=48]' : `            android.text=String (${text})`),
    bigText && `            android.bigText=String (${bigText})`,
    textLines && `            android.textLines=CharSequence[] (${textLines.length})\n${textLines.map((line, index) => `              [${index}] ${line}`).join('\n')}`,
  ].filter(Boolean).join('\n');
  const publicContent = publicText
    ? `\n        extras={\n            android.text=String (${publicText})\n        }`
    : '\n        None';
  return `    NotificationRecord(0xabc${id}: pkg=${packageName} user=UserHandle{0} id=${id} tag=null importance=3 key=${key}: Notification(channel=payments))\n`
    + `      key=${key}\n      flags=${flags}\n      notification=\n        when=${time}/${time}\n        extras={\n${extra}\n        }\n      publicNotification=${publicContent}\n      mUpdateTimeMs=${time}\n`;
}

function notificationDump(...records) {
  return 'Current Notification Manager state (filtered to com.kbzbank.kpaycustomer):\n  Notification List:\n' +
    records.map(notificationRecord).join('') + '\n  Ranking Config:\n';
}

module.exports = { notificationDump };
