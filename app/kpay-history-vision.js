ObjC.import('Foundation');
ObjC.import('Vision');

// Runs through macOS osascript. Only the location of a recognized KPay
// navigation label leaves this process.
function run() {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;
  request.usesLanguageCorrection = false;
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
  if (!handler.performRequestsError($([request]), Ref())) return '';

  const labels = [];
  for (let index = 0; index < request.results.count; index++) {
    const item = request.results.objectAtIndex(index);
    const candidate = item.topCandidates(1).firstObject;
    if (candidate.confidence < 0.82) continue;
    const label = ObjC.unwrap(candidate.string).trim().toLowerCase();
    if (!/^(history|transaction history|receive|popular|scan|transfer)$/.test(label)) continue;
    const rect = item.boundingBox;
    labels.push({ label, x: rect.origin.x + rect.size.width / 2, y: 1 - rect.origin.y - rect.size.height / 2 });
  }

  const matches = labels.filter(({ label, x, y }) =>
    /^(?:transaction )?history$/.test(label) && x > 0.1 && x < 0.95 && y > 0.25 && y < 0.7 &&
    labels.some(other => other.label === 'receive' && other.x < x && Math.abs(other.y - y) < 0.027) &&
    labels.some(other => ['popular', 'scan', 'transfer'].includes(other.label) && other.y < y));
  if (matches.length !== 1) return '';
  return JSON.stringify({ x: matches[0].x, y: matches[0].y });
}
