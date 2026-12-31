import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createAuditJournal } from '../src/audit-journal.mjs';
import { reconstructCase } from '../src/investigation.mjs';

const root = await mkdtemp(join(tmpdir(), 'sentinel-release-demo-'));
const journalDirectory = join(root, 'journal');
const receiptDirectory = join(root, 'receipts');
const config = join(root, 'config.local.json');
const key = randomBytes(32);
let child;
let closed;
let timeout;

async function removeLocalFolder(directory) {
  for (const name of await readdir(directory)) await unlink(join(directory, name));
  await rmdir(directory);
}

try {
  await mkdir(journalDirectory);
  await mkdir(receiptDirectory);
  await writeFile(config, JSON.stringify({
    host: '127.0.0.1', port: 0, audit: { journalDirectory, receiptDirectory },
  }));
  child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    cwd: root, windowsHide: true,
    env: { ...process.env, SENTINEL_LAB_AUDIT_KEY: key.toString('hex') },
  });
  closed = once(child, 'close');
  timeout = setTimeout(() => child.kill(), 30000);
  const output = createInterface({ input: child.stdout });
  const { value: line } = await output[Symbol.asyncIterator]().next();
  const base = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
  assert.ok(base, 'Expected loopback service startup');
  const get = path => fetch(base + path, { signal: AbortSignal.timeout(2500) });
  assert.deepEqual(await (await get('/api/health')).json(), { status: 'ok' });
  const landing = await (await get('/')).text();
  assert.match(landing, /<h1>Response Lab<\/h1>/);
  assert.match(landing, /Security awareness/);
  assert.equal((await get('/api/audit')).status, 404);

  for (const [scenario, field, expected] of [
    ['routine', 'protection', 'Normal'], ['review', 'protection', 'Review'],
    ['containment', 'protection', 'Contained'], ['recovery', 'recovery', 'Restored'],
    ['failure', 'recovery', 'Refused'],
  ]) {
    const response = await fetch(base + '/api/exercise', {
      method: 'POST', headers: {
        Origin: base, 'Content-Type': 'application/json', 'X-Sentinel-Lab': 'exercise',
      },
      body: JSON.stringify({ scenario }), signal: AbortSignal.timeout(2500),
    });
    assert.equal(response.status, 202);
    await response.json();
    let status;
    for (let count = 0; count < 100; count += 1) {
      status = await (await get('/api/status')).json();
      if (status[field] === expected) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(status[field], expected);
    assert.equal(Object.keys(status).length, 6);
    console.log('Operator', scenario, expected);
  }
  child.stdin.end('stop\n');
  assert.deepEqual(await closed, [0, null]);

  const supported = await readdir(receiptDirectory);
  assert.equal(supported.length, 3);
  const runAdmin = (receipt, input) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../src/audit-admin.mjs', import.meta.url)),
    'review', journalDirectory, receipt,
  ], { input, encoding: 'utf8', timeout: 5000, windowsHide: true });
  const review = receipt => {
    const result = runAdmin(receipt, key.toString('hex'));
    assert.equal(result.status, 0, 'Offline review failed');
    return JSON.parse(result.stdout)[0].evidence.investigation;
  };
  const firstReceipt = join(receiptDirectory, supported[0]);
  const denied = runAdmin(firstReceipt, '');
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.equal(review(firstReceipt).status, 'supported');

  // A separate synthetic receipt set contains a delivery hop with no corroborated origin.
  const caseId = 'demo-unresolved';
  const unresolved = reconstructCase({ caseId, target: 'receiver', asOfMs: 10 }, [{
    schemaVersion: 1, caseId, id: 'hop', lineageId: 'observer', kind: 'delivery',
    from: 'fixture-peer', to: 'receiver', earliestMs: 1, latestMs: 2, receivedAtMs: 5,
  }]);
  const journal = createAuditJournal(journalDirectory, key);
  let receipt;
  try {
    receipt = journal.append({ kind: 'assessment', caseId, evidence: { investigation: unresolved } });
  } finally {
    journal.close();
  }
  const unresolvedReceipt = join(receiptDirectory, receipt.split('.')[0] + '.receipt');
  await writeFile(unresolvedReceipt, receipt, { flag: 'wx' });
  assert.equal(review(unresolvedReceipt).status, 'unresolved');
  console.log('Offline review passed for supported and unresolved synthetic evidence. Missing-key access denied.');
} finally {
  clearTimeout(timeout);
  if (child?.exitCode === null && child.signalCode === null) child.kill();
  if (closed) await closed.catch(() => {});
  key.fill(0);
  await removeLocalFolder(journalDirectory);
  await removeLocalFolder(receiptDirectory);
  await unlink(config);
  await rmdir(root);
}
