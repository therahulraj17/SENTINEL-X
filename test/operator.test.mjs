import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewAudit } from '../src/audit-journal.mjs';

const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));
const statusFields = ['containment', 'integrity', 'nextAction', 'notification', 'protection', 'recovery'];

async function start(t, { failAudit = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sentinel-dashboard-'));
  const journalDirectory = join(root, 'journal');
  const receiptDirectory = join(root, 'receipts');
  mkdirSync(journalDirectory);
  mkdirSync(receiptDirectory);
  const config = join(root, 'config.local.json');
  const key = randomBytes(32);
  writeFileSync(config, JSON.stringify({ host: '127.0.0.1', port: 0,
    audit: { journalDirectory, receiptDirectory },
  }));
  const child = spawn(process.execPath, [entry], {
    cwd: root, windowsHide: true,
    env: { ...process.env, SENTINEL_LAB_AUDIT_KEY: failAudit ? '' : key.toString('hex') },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    for (const directory of [journalDirectory, receiptDirectory]) {
      for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
      rmdirSync(directory);
    }
    unlinkSync(config);
    rmdirSync(root);
  });
  const line = await Promise.race([once(lines, 'line').then(([value]) => value),
    closed.then(() => { throw new Error('Service exited before listening'); })]);
  const base = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
  assert.ok(base);
  const fetchPath = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(3000), ...options });
  const post = (body, extraHeaders = {}) => fetchPath('/api/exercise', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Sentinel-Lab': 'exercise', ...extraHeaders },
    body,
  });
  const exercise = scenario => post(JSON.stringify({ scenario }));
  const status = async () => {
    const result = await fetchPath('/api/status');
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.deepEqual(Object.keys(body).sort(), statusFields);
    assert.ok(Object.values(body).every(value => typeof value === 'string'));
    return body;
  };
  async function until(predicate) {
    for (let count = 0; count < 100; count++) {
      const current = await status();
      if (predicate(current)) return current;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('The expected exercise status did not arrive');
  }
  return {
    fetchPath, post, exercise, status, until, key, journalDirectory, receiptDirectory,
    async stop() {
      child.stdin.end('stop\n');
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

test('dashboard wires routine, review, containment and recovery exercises to safe status', { timeout: 20000 }, async t => {
  const app = await start(t);
  assert.equal((await app.status()).protection, 'Ready');
  for (const [scenario, field, expected] of [
    ['routine', 'protection', 'Normal'], ['review', 'protection', 'Review'],
    ['containment', 'protection', 'Contained'], ['recovery', 'recovery', 'Restored'],
    ['failure', 'recovery', 'Refused'],
  ]) {
    const accepted = await app.exercise(scenario);
    assert.equal(accepted.status, 202);
    assert.deepEqual(Object.keys(await accepted.json()).sort(), statusFields);
    const result = await app.until(status => status[field] === expected);
    if (scenario === 'failure') assert.equal(result.containment, 'Held');
    if (scenario === 'recovery') assert.equal(result.integrity, 'Verified');
  }

  const receipts = readdirSync(app.receiptDirectory);
  assert.equal(receipts.length, 3);
  for (const filename of receipts) {
    const receipt = readFileSync(join(app.receiptDirectory, filename), 'utf8');
    const [record] = reviewAudit(app.journalDirectory, app.key, receipt);
    assert.equal(record.evidence.investigation.origin, 'mock-boundary');
    assert.equal(record.evidence.investigation.immediatePeer, 'mock-relay');
  }
  const activity = await app.fetchPath('/api/activity').then(response => response.json());
  assert.deepEqual(Object.keys(activity).sort(), ['active', 'activity', 'run']);
  assert.equal(activity.active, false);
  assert.deepEqual(activity.activity.map(step => step.stage), ['signals', 'policy', 'recovery', 'recovery']);
  assert.equal(activity.activity.at(-1).title, 'Checkpoint refused');
  assert.ok(activity.activity.every(step =>
    Object.keys(step).sort().join(',') === 'detail,stage,title,tone'));
  for (const path of ['/', '/operator.js', '/operator.css', '/api/status', '/api/activity', '/api/audit']) {
    const response = await app.fetchPath(path);
    const content = await response.text();
    assert.doesNotMatch(content, /mock-boundary|mock-relay|localStorage|sessionStorage|indexedDB|confidence|evidenceDigest/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (path === '/') assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    if (path === '/api/audit') assert.equal(response.status, 404);
  }
});

test('rejects cross-origin, oversized and unknown requests and avoids concurrent runs', { timeout: 20000 }, async t => {
  const app = await start(t);
  assert.equal((await app.post('{"scenario":"routine"}', { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await app.post('x'.repeat(129))).status, 413);
  assert.equal((await app.post('{"scenario":"unknown"}')).status, 400);
  const parallel = await Promise.all(Array.from({ length: 6 }, () => app.exercise('containment')));
  assert.ok(parallel.some(response => response.status === 202));
  assert.ok(parallel.some(response => response.status === 409));
  for (const response of parallel) assert.doesNotMatch(await response.text(), /mock-boundary|mock-relay/);
  await app.until(status => status.protection === 'Contained');
});

test('audit failure shows a safe error and a fresh service starts ready', { timeout: 20000 }, async t => {
  const app = await start(t, { failAudit: true });
  assert.equal((await app.exercise('containment')).status, 202);
  const failed = await app.until(status => status.protection === 'Unavailable');
  assert.doesNotMatch(JSON.stringify(failed), /key|mock-boundary|sqlite|mock-relay/i);
  assert.deepEqual(readdirSync(app.receiptDirectory), []);
  await app.stop();
  const restarted = await start(t);
  assert.deepEqual(await restarted.status(), {
    protection: 'Ready', containment: 'Open', recovery: 'Idle', integrity: 'Unchecked',
    notification: 'Choose a scenario to run.', nextAction: 'Run a scenario',
  });
});
