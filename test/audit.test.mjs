import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuditJournal, expireAudit, reviewAudit } from '../src/audit-journal.mjs';

const privateValue = 'synthetic-origin-9-secret';
const evidence = { origin: privateValue, path: ['fixture-relay'], confidence: 'corroborated' };
const admin = fileURLToPath(new URL('../src/audit-admin.mjs', import.meta.url));
const health = fileURLToPath(new URL('../server.mjs', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-audit-'));
  const witness = mkdtempSync(join(tmpdir(), 'sentinel-witness-'));
  const receiptFile = join(witness, 'latest.txt');
  const key = randomBytes(32);
  const createdAtMs = Date.now();
  const journal = createAuditJournal(directory, key, createdAtMs);
  const first = journal.initialReceipt;
  const latest = journal.append({
    kind: 'assessment', caseId: 'case-09', evidence,
  }, createdAtMs);
  journal.close();
  writeFileSync(receiptFile, latest);
  const path = join(directory, latest.split('.')[0] + '.db');

  t.after(() => {
    if (existsSync(path)) unlinkSync(path);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (existsSync(path + suffix)) unlinkSync(path + suffix);
    }
    unlinkSync(receiptFile);
    rmdirSync(witness);
    rmdirSync(directory);
  });
  return { directory, key, first, latest, path, receiptFile, createdAtMs };
}

test('audit is encrypted at rest and restricted CLI denies absent or wrong key', t => {
  const sample = fixture(t);
  assert.equal(readFileSync(sample.path).includes(Buffer.from(privateValue)), false);
  const run = input => spawnSync(process.execPath,
    [admin, 'review', sample.directory, sample.receiptFile], { input, encoding: 'utf8', timeout: 5000, windowsHide: true });
  for (const input of ['', randomBytes(32).toString('hex')]) {
    const result = run(input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'Audit operation denied.');
  }
  const result = run(sample.key.toString('hex'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout)[0].evidence, evidence);
  assert.throws(() => reviewAudit(sample.directory, sample.key), /receipt required/);
});

test('stale receipts and truncated journals are rejected', t => {
  const { directory, key, first, latest, path } = fixture(t);
  assert.throws(() => reviewAudit(directory, key, first), /sequence mismatch/);
  const db = new DatabaseSync(path);
  try { db.exec('DELETE FROM records WHERE seq = 2'); } finally { db.close(); }
  assert.throws(() => reviewAudit(directory, key, latest), /receipt mismatch/);
});

test('changed encrypted rows fail authentication or chain verification', t => {
  const { directory, key, latest, path } = fixture(t);
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare('SELECT payload FROM records WHERE seq = 2').get();
    const modified = Buffer.from(row.payload);
    modified[15] ^= 1;
    db.prepare('UPDATE records SET payload = ? WHERE seq = 2').run(modified);
  } finally {
    db.close();
  }
  assert.throws(() => reviewAudit(directory, key, latest));
});

test('retention rejects review at expiry and deletes only the selected authorized journal', t => {
  const { directory, key, latest, path, createdAtMs, receiptFile } = fixture(t);
  const expiry = createdAtMs + 30 * 86_400_000;
  assert.equal(expireAudit(directory, key, latest, expiry - 1), false);
  assert.equal(reviewAudit(directory, key, latest, expiry - 1).length, 1);
  assert.throws(() => reviewAudit(directory, key, latest, expiry), /review expired/);
  assert.throws(() => expireAudit(directory, randomBytes(32), latest, expiry));
  assert.equal(existsSync(path), true);
  assert.equal(expireAudit(directory, key, latest, expiry), true);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(receiptFile, 'utf8'), latest);
});

test('public service exposes health and no audit data or routes', { timeout: 10000 }, async t => {
  const { receiptFile } = fixture(t);
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-audit-health-'));
  const config = join(directory, 'config.local.json');
  writeFileSync(config, '{"host":"127.0.0.1","port":0}');
  const child = spawn(process.execPath, [health], { cwd: directory, windowsHide: true });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    unlinkSync(config);
    rmdirSync(directory);
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line');
  const address = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
  assert.ok(address);
  const response = await fetch(address + '/api/health', { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  const denied = await fetch(address + '/api/audit', { signal: AbortSignal.timeout(2000) });
  assert.equal(denied.status, 404);
  assert.equal(await denied.text(), '');
  assert.equal(line.includes(privateValue), false);
  assert.equal(line.includes(receiptFile), false);
  child.stdin.end('stop\n');
  assert.deepEqual(await closed, [0, null]);
});
