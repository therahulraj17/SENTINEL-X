import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));

async function launch(t, config) {
  const dir = await mkdtemp(join(tmpdir(), 'sentinel-x-foundation-'));
  if (config !== undefined) {
    await writeFile(join(dir, 'config.local.json'), JSON.stringify(config));
  }

  const child = spawn(process.execPath, [entry], { cwd: dir, windowsHide: true });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const deadline = setTimeout(() => child.kill(), 8000);
  closed.then(() => clearTimeout(deadline));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  return { child, closed, lines: output[Symbol.asyncIterator](), errors: () => errors };
}

test('configured service lifecycle', async t => {
  const app = await launch(t, { host: '127.0.0.1', port: 0 });
  let port;

  await t.test('startup binds the configured loopback address', async () => {
    const line = await app.lines.next();
    const match = /^Listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(line.value);
    assert.ok(match, app.errors() || 'Expected a listening address');
    port = Number(match[1]);
    assert.ok(port > 0);
  });

  await t.test('GET /api/health returns exact JSON', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(await response.text(), '{"status":"ok"}');
  });

  await t.test('stop exits cleanly and releases the port', async () => {
    app.child.stdin.end('stop\n');
    assert.deepEqual(await app.closed, [0, null]);
    const probe = createServer();
    const ready = once(probe, 'listening');
    probe.listen(port, '127.0.0.1');
    await ready;
    await new Promise(resolve => probe.close(resolve));
  });
});

for (const [name, config, expected] of [
  ['missing config file', undefined, /config\.local\.json/],
  ['missing host', { port: 0 }, /Configure host/],
  ['missing port', { host: '127.0.0.1' }, /Configure port/],
  ['invalid port', { host: '127.0.0.1', port: -1 }, /Configure port/],
  ['external bind address', { host: '0.0.0.0', port: 0 }, /Configure host/],
]) {
  test(`rejects ${name} before listening`, async t => {
    const app = await launch(t, config);
    assert.deepEqual(await app.closed, [1, null]);
    assert.equal((await app.lines.next()).done, true);
    assert.match(app.errors(), expected);
  });
}
