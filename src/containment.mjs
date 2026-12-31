import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function decideContainment({ file, communication }, { useCommunication, scoped } = {}) {
  const burst = useCommunication === true && communication?.status === 'observed' &&
    communication.burst === true;
  const score = file?.status === 'scored' && Number.isFinite(file.score) &&
    file.score >= 0 && file.score <= 1 ? file.score : null;
  if (scoped === true && score !== null && score >= 0.8) {
    return { intent: 'hold', reason: 'high_file_risk' };
  }
  if (scoped === true && burst && score !== null && score >= 0.5) {
    return { intent: 'hold', reason: 'corroborated_burst' };
  }
  if (burst || score === null || score >= 0.5) {
    return { intent: 'review', reason: burst ? 'messaging_burst' : 'file_evidence_review' };
  }
  return { intent: 'allow', reason: 'low_file_risk' };
}

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
const operations = ['write', 'send', 'allow', 'review', 'hold'];

export async function openContainmentLab() {
  const root = await mkdtemp(join(tmpdir(), 'sentinel-containment-'));
  const resources = new Map(['suspect', 'benign'].map(id => [id, {
    path: join(root, id + '.txt'), revision: 0, held: false,
  }]));
  const delivered = [];
  const route = '/' + randomUUID();
  const receiver = createServer((request, response) => {
    if (request.method === 'POST' && request.url === route) {
      delivered.push(request.headers['x-fixture-id']);
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end();
    }
  });
  receiver.listen(0, '127.0.0.1');
  try {
    await once(receiver, 'listening');
  } catch (error) {
    await rmdir(root);
    throw error;
  }
  const url = 'http://127.0.0.1:' + receiver.address().port + route;

  const requests = new Map();
  const records = [];
  let queue = Promise.resolve();
  let closing;

  function execute(input, permitted) {
    const { id, resourceId, operation, reason, expectedRevision, expiresAtMs } = input;
    if (closing || !validId(id) || !validId(reason) ||
        !resources.has(resourceId) || !permitted.includes(operation) ||
        (!['write', 'send'].includes(operation) &&
          (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
           !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0))) {
      throw new TypeError('Invalid lab request or closed lab');
    }

    const fingerprint = JSON.stringify([resourceId, operation, reason, expectedRevision, expiresAtMs]);
    const previous = requests.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Request ID conflict');
      return previous.result;
    }

    const result = queue.then(async () => {
      const resource = resources.get(resourceId);
      const entry = { id, resourceId, operation, reason, requestedAtMs: Date.now() };
      records.push({ ...entry, status: 'pending' });
      let status;
      let acknowledgements;
      if (operation === 'write' || operation === 'send') {
        if (resource.held) {
          status = 'denied';
        } else {
          try {
            if (operation === 'write') {
              await appendFile(resource.path, id + '\n');
            } else {
              const response = await fetch(url, {
                method: 'POST', headers: { 'x-fixture-id': id }, redirect: 'error',
                signal: AbortSignal.timeout(2000),
              });
              if (response.status !== 204) throw new Error('Unexpected fixture response');
            }
            status = 'completed';
          } catch {
            status = 'unconfirmed';
          }
        }
      } else if (Date.now() > expiresAtMs) {
        status = 'expired';
      } else if (expectedRevision !== resource.revision) {
        status = 'stale';
      } else if (operation === 'hold' || operation === 'release') {
        resource.held = operation === 'hold';
        resource.revision += 1;
        const state = resource.held ? 'closed' : 'open';
        acknowledgements = ['send', 'write'].map(gate => ({
          gate, state, atMs: Date.now(),
        }));
        status = resource.held ? 'contained' : 'released';
      } else {
        status = operation === 'review' ? 'review' : 'allowed';
      }

      const outcome = {
        ...entry, status, revision: resource.revision, atMs: Date.now(),
        ...(acknowledgements ? { acknowledgements } : {}),
      };
      records.push(outcome);
      return outcome;
    });
    requests.set(id, { fingerprint, result });
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  return {
    request: async input => structuredClone(await execute(input, operations)),
    release: async input => structuredClone(await execute({ ...input, operation: 'release' }, ['release'])),
    snapshot: () => ({
      records: structuredClone(records), delivered: [...delivered],
      files: Object.fromEntries([...resources].map(([id, entry]) => [id, entry.path])),
    }),
    close() {
      closing ??= queue.then(async () => {
        await new Promise((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()));
        for (const { path } of resources.values()) {
          await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        await rmdir(root);
      });
      return closing;
    },
  };
}
