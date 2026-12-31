export const FEATURE_NAMES = Object.freeze([
  'cpu_percent', 'mem_percent', 'disk_read_rate', 'disk_write_rate',
  'file_created_count', 'file_modified_count', 'file_deleted_count', 'file_renamed_count',
  'total_file_events', 'process_count', 'high_cpu_processes', 'total_open_files',
  'suspicious_processes', 'write_to_read_ratio',
]);

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toFeatureVector(window) {
  if (!record(window) || window.schemaVersion !== 1 ||
      !Number.isSafeInteger(window.durationMs) || window.durationMs <= 0 ||
      !Number.isSafeInteger(window.endedAtMs) || window.endedAtMs < window.durationMs ||
      !record(window.features) || Object.keys(window.features).length !== FEATURE_NAMES.length) {
    throw new TypeError('Invalid behavioural window');
  }

  const vector = FEATURE_NAMES.map((name, index) => {
    const value = window.features[name];
    if (!Object.hasOwn(window.features, name) || !Number.isFinite(value) || value < 0 ||
        (index < 2 && value > 100) || (index >= 4 && index <= 12 && !Number.isSafeInteger(value)) ||
        (index === 13 && value > 1000)) {
      throw new TypeError('Invalid feature: ' + name);
    }
    return value;
  });
  const total = vector.slice(4, 8).reduce((sum, count) => sum + count, 0);
  if (vector[8] !== total) throw new TypeError('Inconsistent total_file_events');
  return vector;
}

// Deterministic scores for fixtures. These values are neither fitted nor calibrated.
export function scoreSyntheticFixture(vector) {
  const [, , , , , , deleted, renamed, total] = vector;
  const suspicious = total >= 30 && deleted + renamed >= 20;
  return { score: suspicious ? 0.9 : 0.1, detectorVersion: 'synthetic-fixture/1' };
}

async function assessFile(window, scorer) {
  let vector;
  try {
    vector = toFeatureVector(window);
  } catch {
    return { status: 'unavailable', reason: 'invalid_window' };
  }
  if (typeof scorer !== 'function') return { status: 'unavailable', reason: 'missing_model' };

  try {
    const result = await scorer(vector, { durationMs: window.durationMs, endedAtMs: window.endedAtMs });
    if (!record(result) || !Number.isFinite(result.score) || result.score < 0 || result.score > 1 ||
        typeof result.detectorVersion !== 'string' || !result.detectorVersion.trim()) {
      return { status: 'unavailable', reason: 'invalid_score' };
    }
    return { status: 'scored', score: result.score, detectorVersion: result.detectorVersion };
  } catch {
    return { status: 'unavailable', reason: 'scorer_error' };
  }
}

function assessMessaging(observation) {
  if (!record(observation) || observation.schemaVersion !== 1 ||
      typeof observation.burstObserved !== 'boolean') {
    return { status: 'unavailable' };
  }
  return { status: 'observed', burst: observation.burstObserved };
}

// Produces independent observations for a later response policy.
export async function assessDetection({ window, messaging }, scorer) {
  const communication = assessMessaging(messaging);
  return { file: await assessFile(window, scorer), communication };
}
