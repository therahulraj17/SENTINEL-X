import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEATURE_NAMES, assessDetection, scoreSyntheticFixture, toFeatureVector,
} from '../src/detection.mjs';

function fixture(edits = {}) {
  return {
    schemaVersion: 1, durationMs: 3000, endedAtMs: 6000,
    features: {
      ...Object.fromEntries(FEATURE_NAMES.map(key => [key, 0])),
      cpu_percent: 20, mem_percent: 35, process_count: 80, ...edits,
    },
  };
}

const messaging = burstObserved => ({ schemaVersion: 1, burstObserved });

test('routine and bulk editing score low despite high bulk event counts', async () => {
  for (const window of [fixture(), fixture({ file_modified_count: 200, total_file_events: 200 })]) {
    const result = await assessDetection({ window, messaging: messaging(false) }, scoreSyntheticFixture);
    assert.deepEqual(result.file, { status: 'scored', score: 0.1, detectorVersion: 'synthetic-fixture/1' });
    assert.deepEqual(result.communication, { status: 'observed', burst: false });
  }
});

test('unusual rename and delete activity scores high without messaging evidence', async () => {
  const window = fixture({ file_deleted_count: 20, file_renamed_count: 14, total_file_events: 34 });
  const result = await assessDetection({ window }, scoreSyntheticFixture);
  assert.equal(result.file.score, 0.9);
  assert.equal(result.communication.status, 'unavailable');
});

test('messaging burst is preserved alongside low file risk or missing model', async () => {
  const input = { window: fixture(), messaging: messaging(true) };
  const result = await assessDetection(input, scoreSyntheticFixture);
  assert.equal(result.file.score, 0.1);
  assert.deepEqual(result.communication, { status: 'observed', burst: true });
  assert.deepEqual(await assessDetection(input), {
    file: { status: 'unavailable', reason: 'missing_model' },
    communication: result.communication,
  });
});

test('malformed windows never reach the scorer', async () => {
  let calls = 0;
  for (const window of [
    undefined, fixture({ cpu_percent: 101 }), fixture({ process_count: '80' }),
    fixture({ file_renamed_count: 0.5 }), fixture({ total_file_events: 1 }),
    fixture({ disk_read_rate: Infinity }), { ...fixture(), durationMs: 0 },
  ]) {
    const result = await assessDetection({ window, messaging: messaging(true) }, () => { calls += 1; });
    assert.equal(result.file.reason, 'invalid_window');
    assert.equal(result.communication.burst, true);
  }
  assert.equal(calls, 0);
});

test('adapter receives legacy order irrespective of object key ordering', async () => {
  const window = fixture({ disk_read_rate: 4, disk_write_rate: 5 });
  window.features = Object.fromEntries(Object.entries(window.features).reverse());
  const expected = [20,35,4,5,0,0,0,0,0,80,0,0,0,0];
  assert.deepEqual(toFeatureVector(window), expected);
  const result = await assessDetection({ window }, async (vector, time) => {
    assert.deepEqual(vector, expected);
    assert.deepEqual(time, { durationMs: 3000, endedAtMs: 6000 });
    return { score: 0.5, detectorVersion: 'adapter-test/1' };
  });
  assert.equal(result.file.detectorVersion, 'adapter-test/1');
});

test('scorer faults and invalid outputs are surfaced without private error text', async () => {
  const input = { window: fixture(), messaging: { schemaVersion: 1, burstObserved: 'true' } };
  const failure = await assessDetection(input, () => { throw new Error('private detail'); });
  assert.deepEqual(failure, {
    file: { status: 'unavailable', reason: 'scorer_error' },
    communication: { status: 'unavailable' },
  });
  assert.equal((await assessDetection(input, () => ({ score: NaN }))).file.reason, 'invalid_score');
});
