import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DAY_MS = 86_400_000;
const RETENTION_MS = 30 * DAY_MS;
const MAX_RECORDS = 1024;
const MAX_BYTES = 16384;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function requireKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Audit access denied');
}

function label(session, sequence, priorDigest) {
  return Buffer.from(JSON.stringify([1, session, sequence, priorDigest]));
}

function seal(key, associatedData, record) {
  const clear = Buffer.from(JSON.stringify(record));
  if (clear.length > MAX_BYTES) throw new Error('Audit record too large');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(associatedData);
  return Buffer.concat([nonce, cipher.update(clear), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key, associatedData, payload) {
  const blob = Buffer.from(payload);
  if (blob.length <= 28 || blob.length > MAX_BYTES + 28) throw new Error('Invalid audit record');
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(associatedData);
  decipher.setAuthTag(blob.subarray(-16));
  const clear = Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
  return JSON.parse(clear.toString('utf8'));
}

export function createAuditJournal(directory, key, now = Date.now()) {
  requireKey(key);
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + RETENTION_MS)) {
    throw new TypeError('Invalid audit time');
  }
  const secret = Buffer.from(key);
  const session = randomBytes(16).toString('hex');
  const path = join(directory, session + '.db');
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE records (seq INTEGER PRIMARY KEY, payload BLOB NOT NULL)');
  const insert = db.prepare('INSERT INTO records (seq, payload) VALUES (?, ?)');
  let count = 0;
  let head = 'start';
  let closed = false;
  const expiresAtMs = now + RETENTION_MS;

  function appendRecord(record) {
    const next = count + 1;
    const bytes = seal(secret, label(session, next, head), record);
    insert.run(next, bytes);
    count = next;
    head = hash(bytes);
    return [session, count, head].join('.');
  }

  const initialReceipt = appendRecord({ version: 1, createdAtMs: now, expiresAtMs });
  return {
    initialReceipt,
    append(record, atMs = Date.now()) {
      if (closed || count >= MAX_RECORDS) throw new Error('Audit journal unavailable');
      if (!Number.isSafeInteger(atMs) || atMs < now || atMs >= expiresAtMs) {
        throw new Error('Audit journal outside retention window');
      }
      if (!record || typeof record !== 'object' || Array.isArray(record) ||
          typeof record.kind !== 'string' || !record.kind || typeof record.caseId !== 'string' ||
          !record.caseId || !Object.hasOwn(record, 'evidence')) {
        throw new TypeError('Invalid audit record');
      }
      return appendRecord({ ...record, version: 1, atMs });
    },
    close() {
      if (closed) return;
      db.close();
      secret.fill(0);
      closed = true;
    },
  };
}

function verifiedJournal(directory, key, latestReceipt) {
  requireKey(key);
  if (typeof latestReceipt !== 'string' || !/^[a-f0-9]{32}\.[1-9]\d{0,3}\.[a-f0-9]{64}$/.test(latestReceipt)) {
    throw new Error('Latest audit receipt required');
  }
  const [session, size, expected] = latestReceipt.split('.');
  const count = Number(size);
  if (count > MAX_RECORDS) throw new Error('Invalid audit receipt');
  const path = join(directory, session + '.db');
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new Error('Invalid audit storage');
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    let head = 'start';
    const decoded = [];
    const rows = db.prepare('SELECT seq, payload FROM records ORDER BY seq LIMIT ?');
    for (const { seq, payload } of rows.iterate(count + 1)) {
      if (seq !== decoded.length + 1 || seq > count) throw new Error('Audit sequence mismatch');
      decoded.push(unseal(key, label(session, seq, head), payload));
      head = hash(payload);
    }
    if (decoded.length !== count || head !== expected) throw new Error('Audit receipt mismatch');
    const [header, ...records] = decoded;
    if (header?.version !== 1 || !Number.isSafeInteger(header.createdAtMs) ||
        header.expiresAtMs - header.createdAtMs !== RETENTION_MS) {
      throw new Error('Invalid audit retention header');
    }
    return { path, expiresAtMs: header.expiresAtMs, records };
  } finally {
    db.close();
  }
}

export function reviewAudit(directory, key, latestReceipt, now = Date.now()) {
  const journal = verifiedJournal(directory, key, latestReceipt);
  if (!Number.isSafeInteger(now) || now >= journal.expiresAtMs) throw new Error('Audit review expired');
  return journal.records;
}

export function expireAudit(directory, key, latestReceipt, now = Date.now()) {
  const journal = verifiedJournal(directory, key, latestReceipt);
  if (!Number.isSafeInteger(now) || now < journal.expiresAtMs) return false;
  // The custodian closes the writer before expiring this specific session.
  unlinkSync(journal.path);
  return true;
}
