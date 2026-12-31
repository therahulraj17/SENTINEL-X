import assert from 'node:assert/strict';
import test from 'node:test';
import { reconstructCase } from '../src/investigation.mjs';

const request = { caseId: 'case-a', target: 'receiver', asOfMs: 100 };
function receipt(id, from, to, earliestMs, overrides = {}) {
  return {
    schemaVersion: 1, caseId: request.caseId, id, lineageId: id, from, to,
    kind: 'delivery', earliestMs, latestMs: earliestMs + 1, receivedAtMs: 90, ...overrides,
  };
}

const lastHop = receipt('last-hop', 'relay', 'receiver', 50);
const first = receipt('source-a', 'boundary', 'relay', 10, { kind: 'boundary' });
const second = { ...first, id: 'source-b', lineageId: 'source-b' };

test('joins supported receipts from one offline case and labels the immediate peer independently', () => {
  const late = receipt('later', 'competing', 'relay', 15, { receivedAtMs: 101 });
  const unrelated = receipt('unrelated', 'other', 'receiver', 30, { caseId: 'case-b' });
  const result = reconstructCase(request, [second, late, lastHop, unrelated, first]);
  assert.equal(result.status, 'supported');
  assert.equal(result.immediatePeer, 'relay');
  assert.equal(result.origin, 'boundary');
  assert.equal(result.confidence, 'corroborated');
  assert.deepEqual(result.path.map(edge => edge.kind), ['observed_peer', 'relay_hypothesis']);
});

test('abstains on a missing link or missing explicit boundary', () => {
  assert.equal(reconstructCase(request, []).reason, 'missing_direct_receipt');
  const result = reconstructCase(request, [lastHop, { ...first, kind: 'delivery' }]);
  assert.equal(result.immediatePeer, 'relay');
  assert.equal(result.origin, null);
  assert.equal(result.reason, 'missing_boundary_evidence');
});

test('retains competing candidates and abstains on conflicts', () => {
  const competing = receipt('alternate', 'alternate', 'relay', 20);
  const result = reconstructCase(request, [lastHop, first, second, competing]);
  assert.deepEqual(result.competingCandidates, ['alternate', 'boundary']);
  assert.equal(result.origin, null);
  assert.equal(result.immediatePeer, 'relay');
  const upstream = receipt('earlier', 'earlier', 'boundary', 1);
  assert.equal(reconstructCase(request, [lastHop, first, second, upstream]).reason,
    'conflicting_boundary');
  assert.equal(reconstructCase(request, [lastHop, { ...lastHop, from: 'other' }]).reason,
    'receipt_id_conflict');
});

test('duplicate records and copies of one lineage do not count as independent', () => {
  const copy = { ...first, id: 'forwarded-copy' };
  const result = reconstructCase(request, [lastHop, first, first, copy]);
  assert.equal(result.origin, null);
  assert.equal(result.reason, 'insufficient_independent_boundary_evidence');
  assert.deepEqual(result.path[1].evidenceLineages, ['source-a']);
  assert.equal(reconstructCase(request, [lastHop, first, copy, second]).origin, 'boundary');
});

test('rejects cyclic chains and boundary claims with upstream receipts', () => {
  const reverse = receipt('reverse', 'receiver', 'relay', 20);
  assert.equal(reconstructCase(request, [lastHop, reverse]).reason, 'cycle');
  const earlier = receipt('earlier', 'relay', 'boundary', 1);
  assert.equal(reconstructCase(request, [lastHop, first, second, earlier]).reason,
    'conflicting_boundary');
});

test('keeps the observed peer and abstains when clocks leave event order ambiguous', () => {
  for (const latestMs of [50, 56]) {
    const result = reconstructCase(request, [lastHop, { ...first, latestMs }, { ...second, latestMs }]);
    assert.equal(result.immediatePeer, 'relay');
    assert.equal(result.origin, null);
    assert.equal(result.reason, 'uncertain_causal_order');
  }
});
