import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { openRecoveryLab } from '../src/recovery.mjs';

function fixture(t) {
  const lab = openRecoveryLab();
  t.after(() => lab.close());
  const key = randomBytes(32);
  const initial = lab.inspect();
  const request = { resourceId: 'order', key, snapshot: lab.checkpoint(key) };
  assert.equal(lab.simulateDamage(), true);
  assert.equal(lab.inspect().order, 'LAB_DAMAGE_MARKER\n');
  return { lab, request, initial };
}

test('restores the order, preserves an unrelated edit and retains the damage digest', t => {
  const { lab, request, initial } = fixture(t);
  lab.editNote('Unrelated edit during hold');
  const evidenceDigest = createHash('sha256').update('LAB_DAMAGE_MARKER\n').digest('hex');
  assert.deepEqual(lab.restore(request), {
    status: 'verified', reason: 'restored', isolated: true, evidenceDigest,
  });
  assert.deepEqual(lab.inspect(), {
    order: initial.order, note: 'Unrelated edit during hold', isolated: true, evidenceDigest,
  });
});

test('wrong key, altered metadata and corrupted ciphertext are refused without writing the order', t => {
  const { lab, request } = fixture(t);
  const corrupted = Buffer.from(request.snapshot.ciphertext);
  corrupted[0] ^= 1;
  const damaged = lab.inspect();
  for (const input of [
    { ...request, key: randomBytes(32) },
    { ...request, snapshot: { ...request.snapshot, ciphertext: corrupted } },
    { ...request, snapshot: {
      ...request.snapshot, metadata: { ...request.snapshot.metadata, sourceVersion: 2 },
    } },
  ]) {
    assert.equal(lab.restore(input).status, 'refused');
    assert.equal(lab.simulateDamage(), false);
    assert.deepEqual(lab.inspect(), damaged);
  }
  assert.equal(lab.restore(request).status, 'verified');
});

for (const interruptAt of ['beforePromotion', 'afterPromotion']) {
  test('retry reconciles a simulated interruption ' + interruptAt, t => {
    const { lab, request, initial } = fixture(t);
    const interrupted = lab.restore({ ...request, interruptAt });
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.isolated, true);
    assert.equal(lab.inspect().order, interruptAt === 'beforePromotion' ? 'LAB_DAMAGE_MARKER\n' : initial.order);
    lab.editNote('Edit between attempts');
    const result = lab.restore(request);
    assert.equal(result.status, 'verified');
    assert.equal(result.reason, interruptAt === 'beforePromotion' ? 'restored' : 'already_restored');
    assert.equal(result.evidenceDigest, interrupted.evidenceDigest);
    assert.equal(lab.inspect().note, 'Edit between attempts');
    assert.equal(lab.inspect().order, initial.order);
  });
}

test('path-shaped resource IDs are rejected at the boundary', t => {
  const { lab, request } = fixture(t);
  const damaged = lab.inspect();
  for (const resourceId of ['../note.txt', '..\\order.json', 'C:\\order.json', '/tmp/order.json', 'note']) {
    assert.throws(() => lab.restore({ ...request, resourceId }), /Unknown recovery resource/);
  }
  assert.deepEqual(lab.inspect(), damaged);
});
