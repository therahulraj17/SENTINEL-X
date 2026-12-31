import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createAuditSink, runExercise, SCENARIOS } from './operator-lab.mjs';

const pages = Object.freeze({
  '/': ['operator.html', 'text/html; charset=utf-8'],
  '/operator.css': ['operator.css', 'text/css; charset=utf-8'],
  '/operator.js': ['operator.js', 'text/javascript; charset=utf-8'],
  '/model': ['model.html', 'text/html; charset=utf-8'],
  '/model.js': ['model.js', 'text/javascript; charset=utf-8'],
  '/model-score.mjs': ['model-score.mjs', 'text/javascript; charset=utf-8'],
  '/model-evaluation.png': ['model-evaluation.png', 'image/png'],
  '/model-evaluation.json': ['model-evaluation.json', 'application/json'],
  '/model-weights.json': ['model-weights.json', 'application/json'],
});

const milestones = Object.freeze({
  signal: ['signals', 'Signals assessed', 'The fixture scorer checked file activity and the supplied messaging signal.', 'done'],
  review: ['policy', 'Review requested', 'The messaging signal triggered review. The send and write gates stayed open.', 'attention'],
  allowed: ['policy', 'Routine activity allowed', 'The lab confirmed that the fixture could send and write.', 'done'],
  held: ['policy', 'Containment confirmed', 'The lab denied the suspect send and write while the benign workload continued.', 'done'],
  restoring: ['recovery', 'Checking checkpoint', 'The recovery lab is about to authenticate the checkpoint and verify the file.', 'active'],
  verified: ['recovery', 'Restore verified', 'Readback matched the restored order and the unrelated edit survived.', 'done'],
  refused: ['recovery', 'Checkpoint refused', 'Verification failed and the damaged fixture stayed isolated.', 'attention'],
  failed: ['outcome', 'Exercise interrupted', 'The lab could not verify the full exercise. Check the local setup and retry.', 'attention'],
});

// Static public projection. Evidence and exception messages never enter this table.
const states = Object.freeze({
  idle: ['Ready', 'Open', 'Idle', 'Unchecked', 'Choose a scenario to run.', 'Run a scenario'],
  running: ['Checking', 'Pending', 'Idle', 'Unchecked', 'The lab is evaluating this scenario.', 'Wait for the result'],
  normal: ['Normal', 'Open', 'Idle', 'Unchecked', 'The simulated workload completed.', 'Run another scenario'],
  review: ['Review', 'Open', 'Idle', 'Unchecked', 'A messaging signal needs review.', 'Review before taking action'],
  holding: ['Checking', 'Held', 'Idle', 'Unchecked', 'The lab denied a send and write.', 'Wait for the result'],
  contained: ['Contained', 'Held', 'Idle', 'Unchecked', 'The lab denied a send and write. Benign work continued.', 'Keep the workload held'],
  recovering: ['Contained', 'Held', 'Restoring', 'Checking', 'The lab is checking a recovery checkpoint.', 'Wait for verification'],
  recovered: ['Contained', 'Held', 'Restored', 'Verified', 'The order was restored and an unrelated edit survived.', 'Review the restored order'],
  recoveryFailed: ['Contained', 'Held', 'Refused', 'Unverified', 'The checkpoint failed verification. The hold remains in place.', 'Review the checkpoint'],
  failed: ['Unavailable', 'Unknown', 'Unknown', 'Unverified', 'The exercise stopped before verification completed.', 'Check the local setup and retry'],
});

export function createOperatorHandler(auditConfig, root) {
  let auditSink;
  try {
    auditSink = createAuditSink(auditConfig, root);
  } catch {
    throw new Error('Invalid offline audit configuration.');
  }
  const assets = new Map(Object.entries(pages).map(([path, [file, type]]) =>
    [path, { type, body: readFileSync(new URL('../public/' + file, import.meta.url)) }]));
  let state = 'idle';
  let active = null;
  let stopping = false;
  let runNumber = 0;
  let activity = [];
  const record = name => {
    const [stage, title, detail, tone] = milestones[name];
    activity.push({ stage, title, detail, tone });
  };
  const status = () => {
    const [protection, containment, recovery, integrity, notification, nextAction] = states[state];
    return { protection, containment, recovery, integrity, notification, nextAction };
  };
  const respond = (res, code, body) => res.writeHead(code, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(body));
  const reject = (res, code, error) => respond(res, code, { error });

  async function handle(req, res) {
    const host = '127.0.0.1:' + req.socket.localPort;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.headers.host !== host) return reject(res, 403, 'Request refused.');
    if (req.method === 'GET' && assets.has(req.url)) {
      const { type, body } = assets.get(req.url);
      return res.writeHead(200, { 'Content-Type': type }).end(body);
    }
    if (req.method === 'GET' && req.url === '/api/status') return respond(res, 200, status());
    if (req.method === 'GET' && req.url === '/api/activity') {
      return respond(res, 200, { run: runNumber, active: active !== null, activity });
    }
    if (req.method !== 'POST' || req.url !== '/api/exercise') return res.writeHead(404).end();
    if (stopping || active) return reject(res, 409, 'An exercise is unavailable or already running.');
    if (req.headers.origin !== 'http://' + host || req.headers['x-sentinel-lab'] !== 'exercise' ||
        req.headers['content-type'] !== 'application/json') return reject(res, 403, 'Request refused.');
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 1 || length > 128) {
      res.setHeader('Connection', 'close');
      return reject(res, 413, 'Exercise request exceeds the accepted size.');
    }
    req.setTimeout(3000, () => req.destroy());
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    let input;
    try { input = JSON.parse(body); } catch { return reject(res, 400, 'Invalid scenario.'); }
    if (!input || Object.keys(input).length !== 1 || !SCENARIOS.includes(input.scenario)) {
      return reject(res, 400, 'Invalid scenario.');
    }
    if (stopping || active) return reject(res, 409, 'An exercise is unavailable or already running.');
    state = 'running';
    runNumber += 1;
    activity = [];
    active = runExercise(input.scenario, auditSink, next => { state = next; }, async milestone => {
      record(milestone);
      // Pace the synthetic exercise so individual checks are visible during review.
      await delay(320);
    })
      .then(result => { state = result; })
      .catch(() => { record('failed'); state = 'failed'; })
      .finally(() => { active = null; });
    return respond(res, 202, status());
  }

  return {
    handle,
    stop() {
      stopping = true;
      return active;
    },
  };
}
