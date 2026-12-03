const KPAY = 'com.kbzbank.kpaycustomer';

function node({ id = '', text = '', bounds = '[0,0][1080,2200]', clickable = false, scrollable = false }, children = '') {
  return `<node package="${KPAY}" resource-id="${id ? `${KPAY}:id/${id}` : ''}" text="${text}" bounds="${bounds}" clickable="${clickable}" scrollable="${scrollable}" enabled="true">${children}</node>`;
}

function homeXML() {
  const label = node({ id: 'tv_home_func_name', text: 'History', bounds: '[889,1040][1000,1080]' });
  const shortcut = node({ clickable: true, bounds: '[860,910][1030,1090]' }, label);
  return `<hierarchy rotation="0">${node({}, node({ id: 'rv_home_function' }, shortcut))}</hierarchy>`;
}

function historyXML(receipts, scrollable = false) {
  const heading = node({ text: 'History', bounds: '[120,120][300,200]' });
  const year = receipts[0]?.date?.split('/').at(-1) ?? '2026';
  const month = node({ id: 'tv_month_title', text: `November - ${year}`, bounds: '[80,440][950,500]' });
  const rows = receipts.map((receipt, index) => {
    const top = 520 + index * 200;
    const fields = node({ id: 'tv_trans_type', text: 'Transfer From' }) +
      node({ id: 'tv_trans_time', text: receipt.today ? `Today ${receipt.time}` : `30/11 ${receipt.time}` }) +
      node({ id: 'tv_money', text: `+${receipt.amount}.00` });
    return node({ clickable: true, bounds: `[45,${top}][1035,${top + 200}]` }, node({}, fields));
  });
  const list = node({ id: 'history_list', bounds: '[25,410][1055,2100]', scrollable }, month + rows.join(''));
  return `<hierarchy rotation="0">${node({}, heading + list)}</hierarchy>`;
}

function receiptXML({ code, amount, time, date = '30/11/2026' }) {
  const details = [
    ['Transaction Time', `${date} ${time}`],
    ['Transaction No.', code],
    ['Transfer From', 'Sample Sender (******1234)'],
    ['Amount', `+${amount}.00 Ks`],
  ].map(([name, value]) => node({}, node({ id: 'tv_field_name', text: name }) +
    node({ id: 'tv_field_value', text: value })));
  return `<hierarchy rotation="0">${node({}, details.join(''))}</hierarchy>`;
}

module.exports = { homeXML, historyXML, receiptXML };
