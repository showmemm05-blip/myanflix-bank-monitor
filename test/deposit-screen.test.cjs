const assert = require('node:assert/strict');
const test = require('node:test');
const { historyRefresh, historyRegion, receiptRegion, stableRegion } = require('../app/deposit-screen.cjs');
const focus = 'com.kbzbank.kpaycustomer/com.huawei.kbz.ui.RecordActivity';
const layout = `  ACTIVITY ${focus} test pid=123
    View Hierarchy:
      DecorView{a1 V.E...... ........ 0,0-1080,2340}
        LinearLayout{b2 V.E...... ........ 0,100-1080,2205}
          FrameLayout{c3 V.E...... ........ 0,158-1080,2105}
            SmartRefreshLayout{d4 V.E...... ........ 0,169-1080,1947 app:id/refreshLayout}
              RecyclerView{e5 VFED..... ........ 0,0-1080,1778 app:id/list}
                TextView{f6 V.ED..... ........ 162,44-735,97 app:id/tv_trans_type}
                TextView{f7 V.ED..... ........ 777,74-951,127 app:id/tv_money}
                TextView{f8 V.ED..... ........ 162,117-373,159 app:id/tv_trans_time}`;

test('refresh only the visible History list, using its current nested layout', () => {
  assert.deepEqual(historyRefresh(layout, focus), [540, 782, 540, 1849]);
  assert.deepEqual(historyRefresh(layout.replace('0,100-', '0,120-'), focus), [540, 802, 540, 1869]);
  for (const invalid of [
    layout.replace('RecordActivity', 'OtherActivity'),
    layout.replace('VFED', 'GFED'),
    layout.replace('VFED', 'VF.D'),
    layout.replace('tv_trans_time', 'unrecognized'),
    layout.replace('SmartRefreshLayout', 'EditText'),
    layout.replace('0,0-1080,1778', '0,0-1080,2200'),
    layout + '\n' + layout,
    '',
  ])
    assert.equal(historyRefresh(invalid, focus), undefined);
});

const image = {
  createFromBuffer(data) {
    const width = 120,
      height = 100;
    return {
      isEmpty: () => !data.length,
      getSize: () => ({ width, height }),
      toBitmap: () => data,
    };
  },
};
test('ignore unrelated header motion, reject even a one-pixel change in a transaction', () => {
  const area = { width: 120, height: 100, parts: [[0, 25, 120, 100]] };
  const first = Buffer.alloc(120 * 100 * 4);
  first.fill(255, 120 * 50 * 4);
  const changed = Buffer.from(first);
  changed[0] = 1;
  assert.ok(stableRegion(image, first, changed, area));
  changed[120 * 25 * 4] = 1;
  assert.equal(stableRegion(image, first, changed, area), false);
  assert.equal(stableRegion(image, first, first, { ...area, width: 119 }), false);
  assert.equal(stableRegion(image, first, first, { ...area, parts: [[0, -1, 120, 100]] }), false);
  assert.equal(stableRegion(image, first, first, undefined), false);
  assert.equal(
    stableRegion(
      {
        createFromBuffer() {
          throw Error('invalid image');
        },
      },
      first,
      first,
      area,
    ),
    false,
  );
  const blank = Buffer.alloc(first.length);
  assert.equal(stableRegion(image, blank, blank, area), false);
});

const cell = (id, text, rect) => ({ 'resource-id': 'test:id/' + id, text, rect });
const rectOf = node => node.rect;
function frame() {
  const data = Buffer.alloc(120 * 100 * 4);
  for (let i = 0; i < data.length; i += 4) data.fill(i % 256, i, i + 3);
  return data;
}
function changeAt(buffer, x, y) {
  const changed = Buffer.from(buffer);
  changed[(120 * y + x) * 4] ^= 1;
  return changed;
}
test('History checks the chosen row at its original position, not decorative elements or another row', () => {
  const row = { clickable: 'true', rect: [0, 10, 120, 50] };
  const second = { clickable: 'true', rect: [0, 50, 120, 90] };
  const nodes = [
    cell('tv_trans_type', 'Transfer From', [10, 10, 62, 28]),
    cell('tv_trans_time', 'Today 09:18:00', [10, 30, 62, 46]),
    cell('tv_money', '+500.00', [75, 18, 110, 38]),
    cell('tv_money', '+500.00', [75, 58, 110, 78]),
  ];
  const parents = new Map(nodes.map((n, i) => [n, i === 3 ? second : row]));
  const geometry = { nodes, parents, width: 120, height: 100 };
  const target = { x: 60, y: 30 };
  const region = historyRegion(geometry, target, rectOf);
  assert.equal(region.parts.length, 3);
  const first = frame();
  for (const [x, y] of [
    [5, 15],
    [90, 70],
    [100, 95],
  ])
    assert.ok(stableRegion(image, first, changeAt(first, x, y), region));
  for (const [x, y] of [
    [11, 12],
    [40, 40],
    [77, 22],
  ]) {
    const reasons = [];
    assert.equal(
      stableRegion(image, first, changeAt(first, x, y), region, reason => reasons.push(reason)),
      false,
    );
    assert.deepEqual(reasons, ['field-changed']);
  }
  assert.equal(historyRegion(geometry, { x: 60, y: 70 }, rectOf), undefined);
  row.rect = [0, 11, 120, 51];
  assert.equal(historyRegion(geometry, target, rectOf), undefined);
});

test('receipt covers time, ID, sender and amount, and fails closed on missing or conflicting data', () => {
  const nodes = [{ rect: [0, 0, 120, 100] }],
    parents = new Map();
  const fields = { txCode: 'KBZ1234567', amount: 500, occurredAt: '2026-11-30T02:48:00.000Z' };
  const labels = [
    ['Transaction Time', '30/11/2026 09:18:00'],
    ['Transaction No.', 'KBZ1234567'],
    ['Transfer From', 'Example Sender'],
    ['Amount', '+500.00 Ks'],
  ];
  labels.forEach(([label, value], index) => {
    const parent = {},
      y = index * 20 + 5;
    const a = cell('tv_field_name', label, [2, y, 50, y + 14]),
      b = cell('tv_field_value', value, [55, y, 115, y + 14]);
    parents.set(a, parent);
    parents.set(b, parent);
    nodes.push(a, b);
  });
  const screen = { nodes, parents };
  const region = receiptRegion(screen, fields, rectOf);
  assert.equal(region.parts.length, 8);
  const first = frame();
  assert.ok(stableRegion(image, first, changeAt(first, 70, 95), region));
  for (const y of [9, 29, 49, 69]) assert.equal(stableRegion(image, first, changeAt(first, 70, y), region), false);
  assert.equal(receiptRegion(screen, { ...fields, txCode: 'OTHER999' }, rectOf), undefined);
  assert.equal(receiptRegion(screen, { ...fields, amount: 1500 }, rectOf), undefined);
  assert.equal(receiptRegion(screen, { ...fields, occurredAt: 'different' }, rectOf), undefined);
  const covered = Buffer.from(first);
  for (let y = 45; y < 59; y++) covered.fill(0, (y * 120 + 55) * 4, (y * 120 + 115) * 4);
  assert.equal(stableRegion(image, covered, covered, region), false);
  parents.delete(nodes[6]);
  assert.equal(receiptRegion(screen, fields, rectOf), undefined);
});
