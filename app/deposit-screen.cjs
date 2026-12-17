const { parseReceipt } = require('./payments.cjs');

// Only a visible KBZPay History list may be refreshed. Layout coordinates
// are relative to each parent, and must be recomputed on every notification.
function historyRefresh(layout, focus) {
  const lines = layout.split(/\r?\n/);
  const activities = lines.filter(line => /^\s*ACTIVITY /.test(line));
  if (activities.length !== 1 || activities[0].trim().split(/\s+/)[1] !== focus) return;
  const parents = [];
  const fields = new Set();
  let root, list;
  let inTree = false;
  for (const line of lines) {
    if (line.trim() === 'View Hierarchy:') {
      if (inTree) return;
      inTree = true;
      continue;
    }
    if (!inTree) continue;
    const view = /^( +)([\w.$]+)\{\S+\s+(\S+)\s+\S+\s+(-?\d+),(-?\d+)-(-?\d+),(-?\d+)[\s}]/.exec(line);
    if (!view) continue;
    const [, space, type, flags, left, top, right, bottom] = view;
    const depth = space.length;
    while (parents.length && parents.at(-1).depth >= depth) parents.pop();
    const parent = parents.at(-1);
    const id = /\bapp:id\/(\w+)/.exec(line)?.[1];
    const node = {
      depth,
      id,
      x: (parent?.x ?? 0) + Number(left),
      y: (parent?.y ?? 0) + Number(top),
      width: right - left,
      height: bottom - top,
      visible: flags.startsWith('V') && parent?.visible !== false,
      inList: Boolean(list && parent === list) || parent?.inList,
    };
    parents.push(node);
    if (!node.visible) continue;
    if (!parent) {
      if (root || !type.endsWith('DecorView') || node.x !== 0 || node.y !== 0) return;
      root = node;
    }
    if (/EditText|Dialog|WebView|Password/i.test(type)) return;
    if (id === 'list' && type.endsWith('RecyclerView') && parent?.id === 'refreshLayout') {
      if (list || flags[2] !== 'E') return;
      list = node;
    }
    if (node.inList && node.height > 0 && node.width > 0) fields.add(id);
  }
  if (!list || !root || !['tv_trans_type', 'tv_trans_time', 'tv_money'].every(field => fields.has(field))) return;
  const { x, y, width, height } = list;
  if (x < 0 || y < 0 || width <= root.width / 2 || height <= 120 || x + width > root.width || y + height > root.height)
    return;
  const center = Math.floor(x + width / 2);
  return [center, Math.floor(y + height * 0.2), center, Math.floor(y + height * 0.8)];
}

// Keep the tap anchored to the clickable row that supplied the payment.
// The list can have two transactions with the same amount on the same page.
function historyRegion({ nodes, parents, width, height }, target, bounds) {
  const fieldNames = new Set(['tv_trans_type', 'tv_trans_time', 'tv_money']);
  const seen = new Set();
  let row, month;
  const parts = [];
  for (const node of nodes) {
    const name = node['resource-id']?.split('/').at(-1);
    if (name === 'tv_month_title' && !row) month = node;
    if (!fieldNames.has(name)) continue;
    let parent = node;
    while (parent && parent.clickable !== 'true') parent = parents.get(parent);
    const rect = parent && bounds(parent);
    if (!rect) continue;
    const [x1, y1, x2, y2] = rect;
    if (Math.floor((x1 + x2) / 2) !== target.x || Math.floor((y1 + y2) / 2) !== target.y) continue;
    if (seen.has(name) || (row && row !== parent)) return;
    row = parent;
    const part = bounds(node);
    if (!part || part[0] < x1 || part[1] < y1 || part[2] > x2 || part[3] > y2 || !node.text?.trim()) return;
    parts.push(part);
    seen.add(name);
  }
  if (!row || seen.size !== fieldNames.size) return;
  if (month) parts.push(bounds(month));
  return { width, height, parts };
}

// A receipt may render the currency amount outside the name/value rows.
// Cover all transaction text and require that it reproduces the values
// already parsed from the entire receipt before allowing a visual check.
function receiptRegion({ nodes, parents }, fields, bounds) {
  const parts = [];
  const lines = new Set();
  let width = 0,
    height = 0,
    sender = false;
  for (const node of nodes) {
    const rect = bounds(node);
    if (rect) {
      width = Math.max(width, rect[2]);
      height = Math.max(height, rect[3]);
    }
    const field = /\/(?:tv_field_name|tv_field_value|tv_info_text|tv_info_values)$/.test(node['resource-id'] ?? '');
    const text = [node.text, node['content-desc']].filter(
      value =>
        value?.trim() &&
        (field || !/^(?:back|transaction details?|details?|share|download|save|ok|done)$/i.test(value.trim())),
    );
    if (!text.length) continue;
    if (!rect) return;
    parts.push(rect);
    for (const line of text) lines.add(line);
    if (/^(?:transfer from|sender name)$/i.test(node.text?.trim() ?? '')) {
      const label = parents.get(node);
      sender =
        !!label &&
        nodes.some(
          other =>
            parents.get(other) === label &&
            other['resource-id']?.endsWith('/tv_field_value') &&
            other.text?.trim() &&
            bounds(other),
        );
    }
  }
  if (!sender) return;
  const parsed = parseReceipt([...lines].join('\n'));
  if (
    !parsed?.incoming ||
    parsed.multipleCodes ||
    parsed.txCode !== fields.txCode ||
    parsed.amount !== fields.amount ||
    parsed.occurredAt !== fields.occurredAt
  )
    return;
  return { width, height, parts };
}

// Exact comparisons only. A missing, blank or out-of-bounds field sends
// verification back to Android's full screen hierarchy.
function stableRegion(nativeImage, before, after, region, fallback = () => {}) {
  const fail = reason => {
    fallback(reason);
    return false;
  };
  if (!before) return fail('no-reference');
  if (!after) return fail('no-frame');
  if (!region) return fail('unknown-layout');
  const { width, height, parts } = region;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !parts?.length ||
    parts.some(
      r =>
        !r ||
        r.length !== 4 ||
        !r.every(Number.isInteger) ||
        r[0] < 0 ||
        r[1] < 0 ||
        r[2] > width ||
        r[3] > height ||
        r[2] - r[0] < 8 ||
        r[3] - r[1] < 8,
    )
  )
    return fail('invalid-bounds');

  function pixels(png) {
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return;
    const size = image.getSize();
    if (size.width !== width || size.height !== height) return;
    const data = image.toBitmap();
    if (data.length === width * height * 4) return data;
  }
  let first, second;
  try {
    first = pixels(before);
    second = before.equals(after) ? first : pixels(after);
  } catch {
    return fail('image-error');
  }
  if (!first || !second) return fail('image-size');
  for (const [left, top, right, bottom] of parts) {
    let min = 765,
      max = 0;
    for (let y = top; y < bottom; y++) {
      const start = (y * width + left) * 4;
      const end = (y * width + right) * 4;
      if (first !== second && first.compare(second, start, end, start, end) !== 0) return fail('field-changed');
      if (max - min > 60) continue;
      for (let i = start; i < end; i += 12) {
        const value = first[i] + first[i + 1] + first[i + 2];
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
    if (max - min <= 60) return fail('blank-field');
  }
  return true;
}

module.exports = { historyRefresh, historyRegion, receiptRegion, stableRegion };
