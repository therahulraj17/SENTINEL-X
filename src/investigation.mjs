const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
const time = value => Number.isSafeInteger(value) && value >= 0;

function fields(receipt) {
  const { schemaVersion, id, lineageId, from, to, kind, earliestMs, latestMs, receivedAtMs } = receipt;
  if (schemaVersion !== 1 || ![id, lineageId, from, to].every(validId) ||
      !['delivery', 'boundary'].includes(kind) ||
      ![earliestMs, latestMs, receivedAtMs].every(time) ||
      earliestMs > latestMs || latestMs > receivedAtMs) {
    throw new TypeError('Invalid case receipt');
  }
  return [lineageId, from, to, kind, earliestMs, latestMs, receivedAtMs];
}

function indexReceipts(caseId, receipts, asOfMs) {
  const byId = new Map();
  const incoming = new Map();
  for (const receipt of receipts) {
    if (receipt?.caseId !== caseId) continue;
    const signature = JSON.stringify(fields(receipt));
    if (receipt.receivedAtMs > asOfMs) continue;
    if (byId.has(receipt.id)) {
      if (byId.get(receipt.id) !== signature) return null;
      continue;
    }
    byId.set(receipt.id, signature);

    const { from, to } = receipt;
    if (!incoming.has(to)) incoming.set(to, new Map());
    const sources = incoming.get(to);
    if (!sources.has(from)) {
      sources.set(from, {
        from, to, earliestMs: receipt.earliestMs, latestMs: receipt.latestMs,
        lineages: new Set(), boundaries: new Set(),
      });
    }
    const edge = sources.get(from);
    edge.earliestMs = Math.min(edge.earliestMs, receipt.earliestMs);
    edge.latestMs = Math.max(edge.latestMs, receipt.latestMs);
    edge.lineages.add(receipt.lineageId);
    if (receipt.kind === 'boundary') edge.boundaries.add(receipt.lineageId);
  }
  return incoming;
}

// Receipts come from a trusted fixture intake. IDs are opaque lab identifiers.
export function reconstructCase({ caseId, target, asOfMs, revision = 1 }, receipts) {
  if (!validId(caseId) || !validId(target) || !time(asOfMs) ||
      !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(receipts)) {
    throw new TypeError('Invalid investigation request');
  }
  const path = [];
  const outcome = (reason, origin = null, competingCandidates = []) => ({
    caseId, revision, asOfMs, status: origin === null ? 'unresolved' : 'supported',
    immediatePeer: path[0]?.from ?? null,
    origin, confidence: origin === null ? 'insufficient' : 'corroborated',
    reason, competingCandidates, path,
  });

  const incoming = indexReceipts(caseId, receipts, asOfMs);
  if (!incoming) return outcome('receipt_id_conflict');

  const visited = new Set([target]);
  let current = target;
  let downstreamStart = Infinity;
  while (incoming.has(current)) {
    const sources = incoming.get(current);
    if (sources.size !== 1) return outcome('competing_links', null, [...sources.keys()].sort());

    const [edge] = sources.values();
    if (visited.has(edge.from)) return outcome('cycle');
    if (edge.latestMs >= downstreamStart) return outcome('uncertain_causal_order');

    path.push({
      from: edge.from, to: edge.to, earliestMs: edge.earliestMs, latestMs: edge.latestMs,
      kind: path.length === 0 ? 'observed_peer' : 'relay_hypothesis',
      evidenceLineages: [...edge.lineages].sort(),
    });
    if (edge.boundaries.size > 0) {
      if (incoming.has(edge.from)) return outcome('conflicting_boundary');
      if (edge.boundaries.size < 2) return outcome('insufficient_independent_boundary_evidence');
      return outcome('corroborated_boundary', edge.from);
    }
    visited.add(edge.from);
    current = edge.from;
    downstreamStart = edge.earliestMs;
  }
  return outcome(path.length === 0 ? 'missing_direct_receipt' : 'missing_boundary_evidence');
}
