import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const damageMarker = Buffer.from('LAB_DAMAGE_MARKER\n');
const initialOrder = JSON.stringify({ id: 'lab-order', units: 18 });
const validOrder = bytes => bytes.toString('utf8') === initialOrder;

function readOwnedFile(path) {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new Error('Unexpected lab file type');
  }
  return readFileSync(path);
}

export function openRecoveryLab() {
  const root = mkdtempSync(join(tmpdir(), 'sentinel-recovery-'));
  const order = join(root, 'order.json');
  const note = join(root, 'note.txt');
  const stage = join(root, 'order.stage');
  const checkpointId = randomUUID();
  writeFileSync(order, initialOrder, { flag: 'wx' });
  writeFileSync(note, 'Original note', { flag: 'wx' });

  const metadata = Object.freeze({
    schemaVersion: 1, checkpointId, resourceId: 'order', sourceVersion: 1,
    createdAtMs: Date.now(), digest: digest(Buffer.from(initialOrder)),
  });
  const associatedData = Buffer.from(JSON.stringify(metadata));
  let closed = false;
  let isolated = false;
  let evidenceDigest = null;

  function ensureOpen() {
    if (closed) throw new Error('Recovery lab is closed');
  }

  function clearStage() {
    try { unlinkSync(stage); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  return {
    checkpoint(key) {
      ensureOpen();
      const content = readOwnedFile(order);
      if (!validOrder(content)) throw new Error('Checkpoint requires the known-good order');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(associatedData);
      return {
        metadata, nonce,
        ciphertext: Buffer.concat([cipher.update(content), cipher.final()]),
        tag: cipher.getAuthTag(),
      };
    },

    simulateDamage() {
      ensureOpen();
      if (isolated) return false;
      if (!validOrder(readOwnedFile(order))) throw new Error('Unexpected order version');
      writeFileSync(order, damageMarker);
      evidenceDigest = digest(readOwnedFile(order));
      isolated = true;
      return true;
    },

    editNote(text) {
      ensureOpen();
      readOwnedFile(note);
      writeFileSync(note, text);
    },

    restore({ resourceId, snapshot, key, interruptAt } = {}) {
      ensureOpen();
      if (resourceId !== 'order') throw new TypeError('Unknown recovery resource');
      if (interruptAt !== undefined && interruptAt !== 'beforePromotion' && interruptAt !== 'afterPromotion') {
        throw new TypeError('Unknown test interruption');
      }
      isolated = true;
      const outcome = (status, reason) => ({ status, reason, isolated, evidenceDigest });
      let clear;
      try {
        if (JSON.stringify(snapshot.metadata) !== associatedData.toString() ||
            snapshot.nonce.length !== 12 || snapshot.tag.length !== 16 ||
            snapshot.ciphertext.length !== Buffer.byteLength(initialOrder)) {
          return outcome('refused', 'checkpoint_metadata');
        }
        const decipher = createDecipheriv('aes-256-gcm', key, snapshot.nonce, { authTagLength: 16 });
        decipher.setAAD(associatedData);
        decipher.setAuthTag(snapshot.tag);
        clear = Buffer.concat([decipher.update(snapshot.ciphertext), decipher.final()]);
      } catch {
        return outcome('refused', 'checkpoint_authentication');
      }
      if (digest(clear) !== metadata.digest || !validOrder(clear)) {
        return outcome('refused', 'checkpoint_integrity');
      }

      try {
        const current = readOwnedFile(order);
        if (digest(current) === metadata.digest && validOrder(current)) {
          clearStage();
          return outcome('verified', 'already_restored');
        }
        if (evidenceDigest === null || digest(current) !== evidenceDigest) {
          return outcome('refused', 'order_version_changed');
        }

        // Each retry reconstructs staging from the authenticated checkpoint.
        clearStage();
        writeFileSync(stage, clear, { flag: 'wx' });
        const staged = readOwnedFile(stage);
        if (digest(staged) !== metadata.digest || !validOrder(staged)) {
          return outcome('refused', 'staging_integrity');
        }
        if (interruptAt === 'beforePromotion') return outcome('interrupted', 'before_promotion');
        if (digest(readOwnedFile(order)) !== evidenceDigest) {
          return outcome('refused', 'order_version_changed');
        }
        renameSync(stage, order);
        if (interruptAt === 'afterPromotion') return outcome('interrupted', 'after_promotion');
        const restored = readOwnedFile(order);
        if (digest(restored) !== metadata.digest || !validOrder(restored)) {
          return outcome('refused', 'readback_integrity');
        }
        return outcome('verified', 'restored');
      } catch {
        return outcome('refused', 'lab_storage_error');
      }
    },

    inspect() {
      ensureOpen();
      return { order: readOwnedFile(order).toString(), note: readOwnedFile(note).toString(),
        isolated, evidenceDigest };
    },

    close() {
      if (closed) return;
      clearStage();
      for (const path of [order, note]) {
        try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      rmdirSync(root);
      closed = true;
    },
  };
}
