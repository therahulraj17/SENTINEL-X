import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { FEATURE_NAMES, assessDetection, scoreSyntheticFixture } from '../src/detection.mjs';
import { decideContainment, openContainmentLab } from '../src/containment.mjs';

const action = (id, resourceId, operation) => ({ id, resourceId, operation, reason: 'fixture' });
const transition = (id, operation, expectedRevision = 0) => ({
  ...action(id, 'suspect', operation), expectedRevision, expiresAtMs: Date.now() + 30000,
});

test('synthetic detection supports review and both policy arms', async () => {
  const features = Object.fromEntries(FEATURE_NAMES.map(name => [name, 0]));
  const window = { schemaVersion: 1, durationMs: 3000, endedAtMs: 6000, features };
  const messaging = { schemaVersion: 1, burstObserved: true };
  const observations = await assessDetection({ window, messaging }, scoreSyntheticFixture);
  assert.equal(decideContainment(observations, { scoped: true }).intent, 'allow');
  assert.equal(decideContainment(observations, { scoped: true, useCommunication: true }).intent, 'review');
  const moderate = await assessDetection({ window, messaging },
    () => ({ score: 0.6, detectorVersion: 'phase-06-fixture' }));
  assert.equal(decideContainment(moderate, { scoped: true }).intent, 'review');
  assert.equal(decideContainment(moderate, { scoped: true, useCommunication: true }).intent, 'hold');
  assert.equal(decideContainment(moderate, { useCommunication: true }).intent, 'review');
});

test('a repeat send and write are held, benign work continues and release reopens both gates', async t => {
  const lab = await openContainmentLab();
  t.after(() => lab.close());
  for (const operation of ['send', 'write']) {
    assert.equal((await lab.request(action(operation + '-1', 'suspect', operation))).status, 'completed');
  }
  assert.equal((await lab.request(transition('review', 'review'))).status, 'review');
  const features = Object.fromEntries(FEATURE_NAMES.map(name => [name, 0]));
  Object.assign(features, { file_renamed_count: 35, total_file_events: 35 });
  const observations = await assessDetection({
    window: { schemaVersion: 1, durationMs: 3000, endedAtMs: 6000, features },
  }, scoreSyntheticFixture);
  const { intent, reason } = decideContainment(observations, { scoped: true });
  const hold = await lab.request({ ...transition('hold', intent), reason });
  assert.equal(hold.status, 'contained');
  assert.deepEqual(hold.acknowledgements.map(({ gate, state }) => [gate, state]),
    [['send', 'closed'], ['write', 'closed']]);
  for (const operation of ['send', 'write']) {
    assert.equal((await lab.request(action(operation + '-2', 'suspect', operation))).status, 'denied');
    assert.equal((await lab.request(action(operation + '-benign', 'benign', operation))).status, 'completed');
  }
  const snapshot = lab.snapshot();
  assert.deepEqual(snapshot.delivered, ['send-1', 'send-benign']);
  assert.equal(await readFile(snapshot.files.suspect, 'utf8'), 'write-1\n');
  assert.equal(await readFile(snapshot.files.benign, 'utf8'), 'write-benign\n');

  await assert.rejects(lab.request(transition('unauthorized', 'release', 1)), /Invalid lab request/);
  assert.equal((await lab.release(transition('stale', 'release'))).status, 'stale');
  assert.equal((await lab.release(transition('release', 'release', 1))).status, 'released');
  assert.equal((await lab.request(action('write-after-release', 'suspect', 'write'))).status, 'completed');
  assert.equal((await lab.request(action('send-after-release', 'suspect', 'send'))).status, 'completed');
});

test('concurrent retries reuse one result and mismatched reuse is rejected', async t => {
  const lab = await openContainmentLab();
  t.after(() => lab.close());
  for (const operation of ['send', 'write']) {
    const request = action(operation, 'suspect', operation);
    const results = await Promise.all([lab.request(request), lab.request(request)]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0].status, 'completed');
    await assert.rejects(lab.request({ ...request, resourceId: 'benign' }), /Request ID conflict/);
  }
  const request = transition('hold', 'hold');
  const results = await Promise.all([lab.request(request), lab.request(request)]);
  assert.deepEqual(results.map(result => result.revision), [1, 1]);
  const snapshot = lab.snapshot();
  assert.deepEqual(snapshot.delivered, ['send']);
  assert.equal(await readFile(snapshot.files.suspect, 'utf8'), 'write\n');
  assert.equal(snapshot.records.filter(entry => entry.operation === 'hold').length, 2);
});

test('expired intent never closes the gates', async t => {
  const lab = await openContainmentLab();
  t.after(() => lab.close());
  const result = await lab.request({ ...transition('old', 'hold'), expiresAtMs: Date.now() - 1 });
  assert.equal(result.status, 'expired');
  assert.equal((await lab.request(action('after-expiry', 'suspect', 'send'))).status, 'completed');
});
