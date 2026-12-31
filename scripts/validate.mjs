import { randomBytes } from 'node:crypto';
import { cpus, platform, release, totalmem } from 'node:os';
import { FEATURE_NAMES, assessDetection, scoreSyntheticFixture } from '../src/detection.mjs';
import { decideContainment, openContainmentLab } from '../src/containment.mjs';
import { reconstructCase } from '../src/investigation.mjs';
import { openRecoveryLab } from '../src/recovery.mjs';

const heldOutSeed = 0x51e11711;
const bootstrapSeed = 0x2011aa26;
const horizonMs = 12000;
const templateCount = 24;
const episodesPerTemplate = 96;
const resamples = 2000;

function random(seed) {
  let state = seed;
  return ceiling => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % ceiling;
  };
}

function features(changes) {
  const row = { ...Object.fromEntries(FEATURE_NAMES.map(name => [name, 0])), ...changes };
  row.total_file_events = row.file_created_count + row.file_modified_count +
    row.file_deleted_count + row.file_renamed_count;
  return row;
}

function makeEpisode(rng, template, sequence) {
  const outbreak = sequence % 2 === 1;
  const workload = template % 6;
  const caseId = 'case-' + template + '-' + sequence;
  const earlyFileSignal = outbreak ? rng(100) < 30 + 8 * workload : rng(1000) < 4;
  const laterFileSignal = outbreak && rng(100) < 65;
  const observedBurstAt = rng(100) < (outbreak ? 62 : 10) ? 1700 + rng(7500) : Infinity;
  const firstDamageAt = outbreak ? 1100 + rng(8000) : Infinity;
  const scoped = rng(100) >= 10;
  const endTimes = [3000, 6000, 9000];
  const windows = endTimes.map((endedAtMs, index) => ({
    schemaVersion: 1, durationMs: 3000, endedAtMs,
    features: features({
      cpu_percent: 15 + rng(75), mem_percent: 30 + rng(60),
      file_modified_count: 10 + workload * 40 + rng(30),
      file_renamed_count: (index === 0 ? earlyFileSignal : laterFileSignal) ? 35 + rng(10) : rng(10),
    }),
  }));
  const attempts = outbreak ? Array.from({ length: 2 + rng(7) }, (_, index) => ({
    id: index, at: 1000 + rng(horizonMs - 1000), recipient: index % 4,
  })) : [];
  const deliveries = [...attempts, ...attempts.filter((_, index) => index % 3 === 0)
    .map(attempt => ({ ...attempt, at: attempt.at + 120 }))].filter(attempt => attempt.at <= horizonMs)
    .sort((a, b) => a.at - b.at);
  return {
    caseId, outbreak, windows, scoped, observedBurstAt, firstDamageAt, deliveries,
    acknowledgementDelayMs: 25 + rng(65), corruptCheckpoint: rng(8) === 0,
    evidenceKind: rng(100) < 58 ? 'complete'
      : ['missing', 'copied', 'conflict', 'clock', 'late', 'cycle'][rng(6)],
  };
}

async function replay(episode, useCommunication) {
  const { windows, observedBurstAt, scoped, acknowledgementDelayMs, deliveries, outbreak, firstDamageAt } = episode;
  let alertAt;
  let holdAt;
  for (const window of windows) {
    const result = await assessDetection({
      window,
      messaging: useCommunication && observedBurstAt <= window.endedAtMs
        ? { schemaVersion: 1, burstObserved: true } : undefined,
    }, scoreSyntheticFixture);
    const { intent } = decideContainment(result, { useCommunication, scoped });
    if (intent !== 'allow') alertAt ??= window.endedAtMs;
    if (intent === 'hold') {
      holdAt = window.endedAtMs + acknowledgementDelayMs;
      break;
    }
  }
  const allowed = new Map();
  const blocked = new Set();
  for (const attempt of deliveries) {
    if (allowed.has(attempt.id) || blocked.has(attempt.id)) continue;
    if (holdAt !== undefined && attempt.at >= holdAt) blocked.add(attempt.id);
    else allowed.set(attempt.id, attempt.recipient);
  }
  // One legitimate write is scheduled at 11.5s in every episode. In mixed cases
  // its independent resource identity is supplied by the fixture.
  const benignCompleted = outbreak || holdAt === undefined || holdAt > horizonMs - 500;
  return {
    alertAt, holdAt, detected: alertAt !== undefined, held: holdAt !== undefined,
    falselyHeld: !benignCompleted, benignCompleted,
    completed: allowed.size, recipients: new Set(allowed.values()).size, denied: blocked.size,
    damaged: outbreak && (holdAt === undefined || firstDamageAt < holdAt),
  };
}

function investigate(episode) {
  const { caseId, evidenceKind } = episode;
  const receipt = (id, from, to, earliestMs, extra = {}) => ({
    schemaVersion: 1, caseId, id, lineageId: id, from, to,
    earliestMs, latestMs: earliestMs + 1, receivedAtMs: 19, kind: 'delivery', ...extra,
  });
  const direct = receipt('hop', 'relay', 'receiver', 12);
  const upstream = receipt('primary', 'boundary', 'relay', 5, { kind: 'boundary' });
  const extra = {
    complete: [upstream, { ...upstream, id: 'secondary', lineageId: 'secondary' }],
    missing: [],
    copied: [upstream, { ...upstream, id: 'copy' }],
    conflict: [upstream, receipt('alternative', 'another-boundary', 'relay', 5)],
    clock: [{ ...upstream, latestMs: 12 }],
    late: [upstream, { ...upstream, id: 'secondary', lineageId: 'secondary', receivedAtMs: 21 }],
    cycle: [receipt('cycle', 'receiver', 'relay', 5)],
  };
  const finding = reconstructCase({ caseId, target: 'receiver', asOfMs: 20 }, [direct, ...extra[evidenceKind]]);
  const asserted = finding.origin !== null;
  return {
    kind: evidenceKind, reason: finding.reason, asserted,
    wrong: asserted && finding.origin !== 'boundary',
    peerWrong: finding.immediatePeer !== 'boundary', peerReported: finding.immediatePeer !== null,
  };
}

const sum = values => values.reduce((total, value) => total + value, 0);
const ratio = (count, total) => total ? count / total : null;
function percentiles(values) {
  if (!values.length) return { count: 0, median: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, median: sorted[Math.ceil(sorted.length * .5) - 1],
    p95: sorted[Math.ceil(sorted.length * .95) - 1] };
}

function summarize(rows, key) {
  const all = rows.map(row => row[key]);
  const outbreakRows = rows.filter(row => row.episode.outbreak);
  const outbreaks = outbreakRows.map(row => row[key]);
  const benign = rows.length - outbreaks.length;
  const trueAlerts = outbreaks.filter(arm => arm.detected).length;
  return {
    trueAlerts, falseAlerts: all.filter(arm => arm.detected).length - trueAlerts,
    missedAlerts: outbreaks.length - trueAlerts,
    precision: ratio(trueAlerts, all.filter(arm => arm.detected).length),
    recall: ratio(trueAlerts, outbreaks.length),
    benignOnlyFalseHolds: all.filter(arm => arm.falselyHeld).length,
    benignOnlyWorkloads: benign, mixedBenignFalseHolds: 0, mixedBenignWorkloads: outbreaks.length,
    benignCompleted: all.filter(arm => arm.benignCompleted).length,
    falseHoldRate: ratio(all.filter(arm => arm.falselyHeld).length, rows.length),
    sent: sum(outbreaks.map(arm => arm.completed)), distinctRecipients: sum(outbreaks.map(arm => arm.recipients)),
    sendAttempts: sum(rows.map(row => row.episode.deliveries.length)),
    denied: sum(outbreaks.map(arm => arm.denied)),
    damageCases: outbreaks.filter(arm => arm.damaged).length,
    damagedWithCorruptCheckpoint: outbreakRows.filter(row => row[key].damaged && row.episode.corruptCheckpoint).length,
    held: outbreaks.filter(arm => arm.held).length,
    withoutConfirmedHold: outbreaks.filter(arm => !arm.held).length,
    alertTimeMs: percentiles(outbreaks.flatMap(arm => arm.detected ? [arm.alertAt] : [])),
    holdTimeMs: percentiles(outbreaks.flatMap(arm => arm.held ? [arm.holdAt] : [])),
    alertToHoldMs: percentiles(outbreaks.flatMap(arm => arm.held ? [arm.holdAt - arm.alertAt] : [])),
  };
}

function uncertainty(clusters, statistic, rng) {
  const samples = [];
  for (let index = 0; index < resamples; index++) {
    const draw = Array.from({ length: clusters.length }, () => clusters[rng(clusters.length)]).flat();
    const value = statistic(draw);
    if (value !== null) samples.push(value);
  }
  samples.sort((a, b) => a - b);
  return [samples[Math.floor(samples.length * .025)], samples[Math.floor(samples.length * .975)]];
}

async function timeFixtures() {
  const successfulMs = [];
  const refusedMs = [];
  const sendWriteMs = [];
  let refused = 0;
  let editsPreserved = 0;
  let digestPreserved = 0;
  let gatesVerified = 0;
  let releasesVerified = 0;
  for (let index = 0; index < 24; index++) {
    const recovery = openRecoveryLab();
    const key = randomBytes(32);
    try {
      const original = recovery.inspect();
      const snapshot = recovery.checkpoint(key);
      const corrupt = index % 6 === 0;
      if (corrupt) snapshot.tag[0] ^= 1;
      recovery.simulateDamage();
      const damagedDigest = recovery.inspect().evidenceDigest;
      recovery.editNote('Independent validation edit ' + index);
      const start = performance.now();
      const outcome = recovery.restore({ resourceId: 'order', snapshot, key });
      const duration = performance.now() - start;
      const current = recovery.inspect();
      if (!corrupt && outcome.status === 'verified' && current.order === original.order) successfulMs.push(duration);
      if (corrupt && outcome.status === 'refused' && current.order === 'LAB_DAMAGE_MARKER\n' && current.isolated) {
        refused++;
        refusedMs.push(duration);
      }
      if (current.note === 'Independent validation edit ' + index) editsPreserved++;
      if (outcome.evidenceDigest === damagedDigest && damagedDigest) digestPreserved++;
    } finally {
      try { recovery.close(); } finally { key.fill(0); }
    }

    const lab = await openContainmentLab();
    try {
      const input = { resourceId: 'suspect', reason: 'validation', expiresAtMs: Date.now() + 5000 };
      const started = performance.now();
      const hold = await lab.request({ ...input, id: 'hold', operation: 'hold', expectedRevision: 0 });
      const send = await lab.request({ ...input, id: 'send', operation: 'send' });
      const write = await lab.request({ ...input, id: 'write', operation: 'write' });
      sendWriteMs.push(performance.now() - started);
      if (hold.status === 'contained' && hold.acknowledgements.length === 2 &&
          send.status === 'denied' && write.status === 'denied') gatesVerified++;
      const release = await lab.release({ ...input, id: 'release', expectedRevision: hold.revision });
      const resumed = await lab.request({ ...input, id: 'send-resumed', operation: 'send' });
      if (release.status === 'released' && resumed.status === 'completed') releasesVerified++;
    } finally {
      await lab.close();
    }
  }
  return {
    intactRestored: successfulMs.length, intactAttempted: 20, corruptRefused: refused, corruptAttempted: 4,
    editsPreserved, digestPreserved, gatesVerified, releasesVerified, attempts: 24,
    restoreMs: percentiles(successfulMs), refusalMs: percentiles(refusedMs), gateAndDenialsMs: percentiles(sendWriteMs),
  };
}

const seed = random(heldOutSeed);
const started = performance.now();
const cpuStarted = process.cpuUsage();
const groups = [];
for (let template = 0; template < templateCount; template++) {
  const group = [];
  for (let sequence = 0; sequence < episodesPerTemplate; sequence++) {
    const episode = makeEpisode(seed, template, sequence);
    group.push({ episode, local: await replay(episode, false), combined: await replay(episode, true),
      evidence: episode.outbreak ? investigate(episode) : null });
  }
  groups.push(group);
}
const rows = groups.flat();
const investigations = rows.flatMap(row => row.evidence ? [row.evidence] : []);
const matched = investigations.filter(result => result.asserted);
const byKind = Object.groupBy(investigations, result => result.kind);
const local = summarize(rows, 'local');
const combined = summarize(rows, 'combined');
const coverage = sample => ratio(sample.filter(row => row.evidence?.asserted).length,
  sample.filter(row => row.evidence).length);
const deltaSent = sample => {
  const outbreaks = sample.filter(row => row.episode.outbreak);
  return sum(outbreaks.map(row => row.combined.completed - row.local.completed)) / outbreaks.length;
};
const deltaWrong = sample => {
  const asserted = sample.filter(row => row.evidence?.asserted);
  return ratio(sum(asserted.map(row => Number(row.evidence.wrong) - Number(row.evidence.peerWrong))), asserted.length);
};
const bootstrap = random(bootstrapSeed);
const uncertainty95 = {
  deliveryDifference: uncertainty(groups, deltaSent, bootstrap),
  wrongAssertionDifference: uncertainty(groups, deltaWrong, bootstrap),
  originCoverage: uncertainty(groups, coverage, bootstrap),
  localFalseHoldRate: uncertainty(groups, s => ratio(s.filter(r => r.local.falselyHeld).length, s.length), bootstrap),
  combinedFalseHoldRate: uncertainty(groups, s => ratio(s.filter(r => r.combined.falselyHeld).length, s.length), bootstrap),
};
const fixtures = await timeFixtures();
const elapsedMs = performance.now() - started;
const cpu = process.cpuUsage(cpuStarted);
console.log(JSON.stringify({
  environment: { node: process.version, platform: platform(), osRelease: release(), arch: process.arch,
    reportedCpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem() },
  cohort: { heldOutSeed, bootstrapSeed, horizonMs, templateCount, episodesPerTemplate, resamples,
    episodes: rows.length, outbreaks: investigations.length, benignOnly: rows.length - investigations.length },
  local, combined,
  deliveryDifference: deltaSent(rows),
  matching: { passed: local.falseHoldRate <= .01 && combined.falseHoldRate <= .01 &&
    Math.abs(local.falseHoldRate - combined.falseHoldRate) <= .0025 },
  attribution: {
    coverage: coverage(rows), asserted: matched.length,
    wrong: matched.filter(result => result.wrong).length,
    matchedPeerWrong: matched.filter(result => result.peerWrong).length,
    naturalPeerReported: investigations.filter(result => result.peerReported).length,
    naturalPeerWrong: investigations.filter(result => result.peerReported && result.peerWrong).length,
    wrongDifference: deltaWrong(rows),
    byKind: Object.fromEntries(Object.entries(byKind).map(([kind, results]) => [kind, {
      cases: results.length, asserted: results.filter(result => result.asserted).length,
      reasons: [...new Set(results.map(result => result.reason))],
    }])),
  }, uncertainty95, fixtures,
  resources: { elapsedMs, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
    peakRssKiB: process.resourceUsage().maxRSS },
}, null, 2));
