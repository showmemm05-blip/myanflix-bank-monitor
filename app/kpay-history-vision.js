ObjC.import('Foundation');
ObjC.import('Vision');
ObjC.import('CoreGraphics');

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

// Runs through macOS osascript and returns one identified control or balance.
function run(args) {
  const mode = args[0] ?? 'history';
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  if (mode === 'wallet-fields') return walletAmount(data, args.slice(1));
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = mode === 'balance' ? 1 : 0;
  request.usesLanguageCorrection = mode === 'balance';
  const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
  if (!handler.performRequestsError($([request]), Ref())) return '';

  const labels = [];
  for (let index = 0; index < request.results.count; index++) {
    const item = request.results.objectAtIndex(index);
    const candidate = item.topCandidates(1).firstObject;
    if (mode !== 'balance' && candidate.confidence < 0.82) continue;
    const label = ObjC.unwrap(candidate.string).trim().toLowerCase();
    if (!/^(history|transaction history|receive|popular|scan|transfer|(?:e[- ]?wallet |total )?balance(?:\s*[:(].*)?|(?:mmk|ks|k)?\s*\d[\d,.]*(?:\s*(?:mmk|ks))?)$/.test(label)) continue;
    const rect = item.boundingBox;
    labels.push({ label, confidence: candidate.confidence, x: rect.origin.x + rect.size.width / 2, y: 1 - rect.origin.y - rect.size.height / 2 });
  }

  if (mode === 'transfer') {
    const matches = labels.filter(({ label, x, y }) => label === 'transfer' && y > 0.25 && y < 0.4 &&
      labels.some(other => other.label === 'scan' && other.x > x && Math.abs(other.y - y) < 0.02));
    return matches.length === 1 ? JSON.stringify(matches[0]) : '';
  }

  if (mode === 'balance') {
    const amounts = [];
    const totalIsZero = labels.some(item => item.y < 0.24 && /^total balance \(ks\):\s*0\.00$/.test(item.label));
    for (const label of labels.filter(item => item.y < 0.24 && /^(?:e[- ]?wallet )?balance\b/.test(item.label))) {
      const inline = label.label.match(/:\s*(?:mmk|ks|k)?\s*(\d[\d,.]*)\s*(?:mmk|ks)?$/);
      if (inline && label.confidence >= 0.82) amounts.push(inline[1]);
      for (const other of labels.filter(item => item.x > label.x && Math.abs(item.y - label.y) < 0.014)) {
        const match = other.label.match(/^(?:mmk|ks|k)\s*(\d[\d,.]*)$|^(\d[\d,.]*)\s*(?:mmk|ks)$/);
        if (match && other.confidence >= 0.82) amounts.push(match[1] ?? match[2]);
      }
      if (/^e[- ]?wallet balance \(ks\)/.test(label.label)) {
        for (const other of labels.filter(item => Math.abs(item.x - label.x) < 0.07 && item.y - label.y > 0.02 && item.y - label.y < 0.05)) {
          if (/^\d[\d,]*\.\d{2}$/.test(other.label) &&
              (other.confidence >= 0.82 || (other.label === '0.00' && totalIsZero))) amounts.push(other.label);
        }
      }
    }
    const distinct = [...new Set(amounts)];
    return distinct.length === 1 ? JSON.stringify({ amount: distinct[0] }) : '';
  }

  const matches = labels.filter(({ label, x, y }) =>
    /^(?:transaction )?history$/.test(label) && x > 0.1 && x < 0.95 && y > 0.25 && y < 0.7 &&
    labels.some(other => other.label === 'receive' && other.x < x && Math.abs(other.y - y) < 0.027) &&
    labels.some(other => ['popular', 'scan', 'transfer'].includes(other.label) && other.y < y));
  if (matches.length !== 1) return '';
  return JSON.stringify({ x: matches[0].x, y: matches[0].y });
}
