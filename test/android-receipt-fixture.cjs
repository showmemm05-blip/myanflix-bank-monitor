const KPAY = 'com.kbzbank.kpaycustomer';

function node({ id = '', text = '', bounds = '[0,0][1080,2200]', clickable = false }, children = '') {
  return `<node package="${KPAY}" resource-id="${id ? `${KPAY}:id/${id}` : ''}" text="${text}" bounds="${bounds}" clickable="${clickable}" enabled="true">${children}</node>`;
}

function historyXML(receipts) {
  const heading = node({ text: 'History', bounds: '[120,120][300,200]' });
  const month = node({ id: 'tv_month_title', text: 'November - 2026', bounds: '[80,440][950,500]' });
  const rows = receipts.map((receipt, index) => {
    const top = 520 + index * 200;
    const fields = node({ id: 'tv_trans_type', text: 'Transfer From' }) +
      node({ id: 'tv_trans_time', text: `30/11 ${receipt.time}` }) +
      node({ id: 'tv_money', text: `+${receipt.amount}.00` });
    return node({ clickable: true, bounds: `[45,${top}][1035,${top + 200}]` }, node({}, fields));
  });
  return `<hierarchy rotation="0">${node({}, heading + month + rows.join(''))}</hierarchy>`;
}

function receiptXML({ code, amount, time }) {
  const details = [
    ['Transaction Time', `30/11/2026 ${time}`],
    ['Transaction No.', code],
    ['Transfer From', 'Sample Sender'],
    ['Amount', `+${amount}.00 Ks`],
  ].map(([name, value]) => node({}, node({ id: 'tv_field_name', text: name }) +
    node({ id: 'tv_field_value', text: value })));
  return `<hierarchy rotation="0">${node({}, details.join(''))}</hierarchy>`;
}

module.exports = { historyXML, receiptXML };
