function walletAmount(data, walletRegions) {
  if (walletRegions.length !== 2) return '';
  const patterns = [/^(?:\d{1,10}|\d{1,3}(?:,\d{3})+)$/, /^\.\d{2}$/];
  const pieces = walletRegions.map((region, index) => {
    const coordinates = region.split(',').map(Number);
    if (coordinates.length !== 4 || coordinates.some(value => !Number.isFinite(value) || value < 0 || value > 1)) return;
    const request = $.VNRecognizeTextRequest.alloc.init;
    request.recognitionLevel = 1;
    request.usesLanguageCorrection = false;
    request.regionOfInterest = $.CGRectMake(...coordinates);
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
    if (!handler.performRequestsError($([request]), Ref()) || Number(request.results.count) !== 1) return;
    const candidate = request.results.objectAtIndex(0).topCandidates(1).firstObject;
    const piece = ObjC.unwrap(candidate.string).trim().replace(/[၀-၉]/g, digit => String(digit.charCodeAt(0) - 0x1040));
    return candidate.confidence >= 0.45 && patterns[index].test(piece) ? piece : undefined;
  });
  return pieces.every(Boolean) ? JSON.stringify({ amount: pieces.join('') }) : '';
}

// The Scan shortcut can be covered by a floating overlay. On that layout,
// verify the two equally spaced shortcuts to the left of Transfer instead.
function transferLabel(labels) {
  const matches = labels.filter(item => item.label === 'transfer' && item.y > 0.25 && item.y < 0.4);
  if (matches.length !== 1) return;
  const transfer = matches[0];
  const row = labels.filter(item => Math.abs(item.y - transfer.y) < 0.02);
  if (row.some(item => item.label === 'scan' && item.x > transfer.x)) return transfer;
  const cashIn = row.filter(item => item.label === 'cash in');
  const cashOut = row.filter(item => item.label === 'cash out');
  if (cashIn.length !== 1 || cashOut.length !== 1) return;
  const spacing = cashOut[0].x - cashIn[0].x;
  if (spacing > 0.2 && spacing < 0.3 && Math.abs(transfer.x - cashOut[0].x - spacing) < 0.025) return transfer;
}

function homeWalletAmount(labels) {
  const amounts = new Set();
  const number = /^(?:\d{1,10}|\d{1,3}(?:,\d{3}){1,3})\.\d{2}$/;
  for (const label of labels) {
    if (label.y >= 0.24 || !/^(?:e[- ]?wallet )?balance\b/.test(label.label)) continue;
    const inline = label.label.match(/:\s*(?:mmk|ks|k)?\s*(\d[\d,.]*)\s*(?:mmk|ks)?$/);
    if (inline && number.test(inline[1])) amounts.add(inline[1]);
    for (const other of labels) {
      if (other.x > label.x && Math.abs(other.y - label.y) < 0.014) {
        const match = other.label.match(/^(?:mmk|ks|k)\s*(\d[\d,.]*)$|^(\d[\d,.]*)\s*(?:mmk|ks)$/);
        if (match && number.test(match[1] ?? match[2])) amounts.add(match[1] ?? match[2]);
      }
      const below = other.y - label.y;
      if (/^e[- ]?wallet balance \(ks\)$/.test(label.label) && Math.abs(other.x - label.x) < 0.07 &&
          below > 0.02 && below < 0.05 && number.test(other.label)) amounts.add(other.label);
    }
  }
  // A conflict is different from missing text. Never override it with a crop.
  if (amounts.size > 1) return null;
  return [...amounts][0];
}

// Runs through macOS osascript. Keep the label rules testable without Vision.
function run(args) {
  ObjC.import('Foundation');
  ObjC.import('Vision');
  ObjC.import('CoreGraphics');
  const mode = args[0] ?? 'history';
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  if (mode === 'wallet-fields') return walletAmount(data, args.slice(1));
  const request = $.VNRecognizeTextRequest.alloc.init;
  // Accurate mode keeps the small decimal digits with the main wallet value.
  request.recognitionLevel = 0;
  request.usesLanguageCorrection = false;
  const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
  if (!handler.performRequestsError($([request]), Ref())) return '';

  const labels = [];
  for (let index = 0; index < request.results.count; index++) {
    const item = request.results.objectAtIndex(index);
    const candidate = item.topCandidates(1).firstObject;
    if (candidate.confidence < 0.82) continue;
    const label = ObjC.unwrap(candidate.string).trim().toLowerCase()
      .replace(/[၀-၉]/g, digit => String(digit.charCodeAt(0) - 0x1040));
    if (!/^(history|transaction history|receive|popular|scan|transfer|cash in|cash out|(?:e[- ]?wallet )?balance(?:\s*[:(].*)?|(?:mmk|ks|k)?\s*\d[\d,.]*(?:\s*(?:mmk|ks))?)$/.test(label)) continue;
    const rect = item.boundingBox;
    labels.push({ label, confidence: candidate.confidence, x: rect.origin.x + rect.size.width / 2, y: 1 - rect.origin.y - rect.size.height / 2 });
  }

  if (mode === 'balance') return JSON.stringify({ amount: homeWalletAmount(labels) });
  if (mode === 'transfer') return JSON.stringify(transferLabel(labels)) || '';
  if (mode === 'wallet-home') {
    const control = transferLabel(labels);
    const amount = homeWalletAmount(labels);
    if (amount === null) return '';
    return JSON.stringify({ amount, x: control?.x, y: control?.y });
  }

  if (mode !== 'history') return '';
  const matches = labels.filter(({ label, x, y }) =>
    /^(?:transaction )?history$/.test(label) && x > 0.1 && x < 0.95 && y > 0.25 && y < 0.7 &&
    labels.some(other => other.label === 'receive' && other.x < x && Math.abs(other.y - y) < 0.027) &&
    labels.some(other => ['popular', 'scan', 'transfer'].includes(other.label) && other.y < y));
  if (matches.length !== 1) return '';
  return JSON.stringify({ x: matches[0].x, y: matches[0].y });
}

if (typeof module !== 'undefined') module.exports = { homeWalletAmount, transferLabel };
