import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { createAuditJournal } from './audit-journal.mjs';
import { FEATURE_NAMES, assessDetection, scoreSyntheticFixture } from './detection.mjs';
import { decideContainment, openContainmentLab } from './containment.mjs';
import { openRecoveryLab } from './recovery.mjs';
import { reconstructCase } from './investigation.mjs';

export const SCENARIOS = Object.freeze(['routine', 'review', 'containment', 'recovery', 'failure']);

function contains(root, candidate) {
  const distance = relative(root, candidate);
  return !distance || (!isAbsolute(distance) && !distance.split(/[\\/]/).includes('..'));
}

export function createAuditSink(config, projectRoot) {
  if (config === undefined) return undefined;
  const paths = [config?.journalDirectory, config?.receiptDirectory];
  if (!paths.every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Invalid offline audit configuration.');
  }
  const [journalDirectory, receiptDirectory] = paths.map(path => realpathSync(path));
  const root = realpathSync(projectRoot);
  if (![journalDirectory, receiptDirectory].every(path => lstatSync(path).isDirectory()) ||
      [journalDirectory, receiptDirectory].some(path => contains(root, path) || contains(path, root)) ||
      contains(journalDirectory, receiptDirectory) || contains(receiptDirectory, journalDirectory)) {
    throw new Error('Audit folders must be separate, private folders outside the project.');
  }

  return record => {
    // Read once per exercise. The administrator provisions and retains the key outside the repository.
    const keyText = process.env.SENTINEL_LAB_AUDIT_KEY;
    if (!/^[a-f0-9]{64}$/i.test(keyText ?? '')) throw new Error('Offline audit key unavailable.');
    const key = Buffer.from(keyText, 'hex');
    let journal;
    try {
      journal = createAuditJournal(journalDirectory, key);
      const receipt = journal.append(record);
      writeFileSync(join(receiptDirectory, receipt.split('.')[0] + '.receipt'), receipt, {
        flag: 'wx', mode: 0o600,
      });
    } finally {
      try { journal?.close(); } finally { key.fill(0); }
    }
  };
}

function syntheticAssessment() {
  const caseId = randomUUID();
  const receipts = [
    ['delivery', 'mock-relay', 'mock-recipient', 'downstream', 5],
    ['boundary', 'mock-boundary', 'mock-relay', 'primary', 1],
    ['boundary', 'mock-boundary', 'mock-relay', 'secondary', 1],
  ].map(([kind, from, to, lineageId, earliestMs]) => ({
    schemaVersion: 1, caseId, id: lineageId, lineageId, from, to, kind,
    earliestMs, latestMs: earliestMs + 1, receivedAtMs: 10,
  }));
  return reconstructCase({ caseId, target: 'mock-recipient', asOfMs: 10 }, receipts);
}

export async function runExercise(scenario, auditSink, publish, observe) {
  const requiresHold = ['containment', 'recovery', 'failure'].includes(scenario);
  const features = Object.fromEntries(FEATURE_NAMES.map(name => [name, 0]));
  if (requiresHold) Object.assign(features, { file_renamed_count: 35, total_file_events: 35 });
  const assessment = await assessDetection({
    window: { schemaVersion: 1, durationMs: 3000, endedAtMs: 6000, features },
    messaging: { schemaVersion: 1, burstObserved: scenario === 'review' },
  }, scoreSyntheticFixture);
  await observe('signal');
  const { intent, reason } = decideContainment(assessment, { scoped: true, useCommunication: true });
  const lab = await openContainmentLab();
  try {
    const position = await lab.request({
      id: 'assessment', resourceId: 'suspect', operation: intent, reason,
      expectedRevision: 0, expiresAtMs: Date.now() + 5000,
    });
    if (position.status === 'review') {
      await observe('review');
      return 'review';
    }
    const contained = position.status === 'contained';
    if (position.status !== 'allowed' && !contained) throw new Error('Exercise action did not complete.');
    for (const operation of ['send', 'write']) {
      const suspect = await lab.request({ id: operation, resourceId: 'suspect', operation, reason: 'fixture' });
      const benign = await lab.request({ id: operation + '-benign', resourceId: 'benign', operation, reason: 'fixture' });
      if (suspect.status !== (contained ? 'denied' : 'completed') || benign.status !== 'completed') {
        throw new Error('Exercise gate check failed.');
      }
    }
    if (!contained) {
      await observe('allowed');
      return 'normal';
    }

    publish('holding');
    await observe('held');
    let recoveryResult;
    if (scenario === 'recovery' || scenario === 'failure') {
      const recovery = openRecoveryLab();
      const key = randomBytes(32);
      try {
        const snapshot = recovery.checkpoint(key);
        recovery.simulateDamage();
        recovery.editNote('Independent lab edit');
        if (scenario === 'failure') snapshot.ciphertext[0] ^= 1;
        publish('recovering');
        await observe('restoring');
        recoveryResult = recovery.restore({ resourceId: 'order', snapshot, key });
        const expectedStatus = scenario === 'failure' ? 'refused' : 'verified';
        if (recoveryResult.status !== expectedStatus || recovery.inspect().note !== 'Independent lab edit') {
          throw new Error('Exercise recovery check failed.');
        }
      } finally {
        try { recovery.close(); } finally { key.fill(0); }
      }
    }

    const investigation = syntheticAssessment();
    auditSink?.({
      kind: 'exercise', caseId: investigation.caseId,
      evidence: { investigation, recovery: recoveryResult },
    });
    if (recoveryResult) await observe(recoveryResult.status === 'verified' ? 'verified' : 'refused');
    if (!recoveryResult) return 'contained';
    return recoveryResult.status === 'verified' ? 'recovered' : 'recoveryFailed';
  } finally {
    await lab.close();
  }
}
