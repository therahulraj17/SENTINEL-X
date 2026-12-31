const byId = id => document.getElementById(id);
const form = byId('exercise');
const scenario = byId('scenario');
const run = byId('run');
const hints = {
  routine: 'Verify that a routine workload can send and write.',
  review: 'Inspect a messaging signal that calls for review with gates open.',
  containment: 'Verify that suspect activity is held while benign work continues.',
  recovery: 'Restore the disposable order and verify the result.',
  failure: 'Observe how the lab handles a corrupted checkpoint.',
};
const fields = {
  protection: 'protection', containment: 'containment', recovery: 'recovery', integrity: 'integrity',
  notification: 'notification', nextAction: 'next-action',
};
let pending = false;
let submitting = false;
let queued = false;
let online = false;
let active = false;
let activityKey = '';

function set(id, text) {
  const node = byId(id);
  if (node.textContent !== text) node.textContent = text;
}

function display(status) {
  for (const [field, id] of Object.entries(fields)) set(id, status[field]);
  const protection = status.protection;
  byId('overview').dataset.state = ['Stale', 'Unavailable'].includes(protection) ? 'offline'
    : protection === 'Checking' || status.recovery === 'Restoring' ? 'working'
    : ['Review', 'Contained'].includes(protection) ? 'attention' : 'ready';
}

function displayActivity(trace) {
  set('run-id', trace.run ? 'Run ' + String(trace.run).padStart(2, '0') : 'No run yet');
  set('check-count', trace.activity.length + (trace.activity.length === 1 ? ' check' : ' checks'));
  const key = JSON.stringify(trace.activity);
  if (key === activityKey) return;
  activityKey = key;
  byId('activity').replaceChildren(...trace.activity.map(step => {
    const entry = document.createElement('li');
    entry.className = 'entry';
    entry.dataset.tone = step.tone;
    const symbol = document.createElement('span');
    symbol.className = 'symbol';
    symbol.setAttribute('aria-hidden', 'true');
    symbol.textContent = step.tone === 'done' ? '✓' : step.tone === 'active' ? '·' : '!';
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = step.title;
    const detail = document.createElement('p');
    detail.textContent = step.detail;
    const stage = document.createElement('small');
    stage.textContent = step.stage;
    content.append(title, detail);
    entry.append(symbol, content, stage);
    return entry;
  }));
  byId('empty-activity').hidden = trace.activity.length > 0;
}

function flow(stage, state, label) {
  const item = byId('flow-' + stage);
  item.dataset.state = state;
  const text = item.querySelector('.flow-state');
  if (text.textContent !== label) text.textContent = label;
  if (state === 'active') item.setAttribute('aria-current', 'step');
  else item.removeAttribute('aria-current');
}

function displayWorkflow(status, trace) {
  if (!trace || !trace.run) {
    const stale = !trace;
    for (const stage of ['signals', 'policy', 'recovery', 'result']) {
      flow(stage, 'waiting', stale ? 'Unknown' : 'Waiting');
    }
    set('workflow-now', stale ? 'The service stopped responding. Stage status is unavailable.' : 'Choose an exercise to start.');
    return;
  }
  const signals = trace.activity.find(step => step.stage === 'signals');
  const policy = trace.activity.find(step => step.stage === 'policy');
  const recovery = trace.activity.findLast(step => step.stage === 'recovery');
  const failure = trace.activity.find(step => step.stage === 'outcome');
  const waiting = trace.active ? ['waiting', 'Waiting'] : ['waiting', 'Skipped'];
  flow('signals', ...(signals ? ['done', 'Assessed'] : trace.active ? ['active', 'Assessing'] : waiting));
  flow('policy', ...(policy ? [policy.tone, policy.title]
    : trace.active && signals ? ['active', 'Checking'] : waiting));
  flow('recovery', ...(recovery ? [recovery.tone, recovery.title] : waiting));
  flow('result', ...(trace.active ? ['waiting', 'In progress']
    : failure ? ['attention', 'Interrupted']
    : [status.protection === 'Review' || recovery?.tone === 'attention' ? 'attention' : 'done',
      recovery?.title ?? status.protection]));
  set('workflow-now', failure?.detail ?? trace.activity.at(-1)?.detail ?? 'The lab is assessing the exercise.');
}

async function request(path, options) {
  const response = await fetch(path, { signal: AbortSignal.timeout(2500), ...options });
  if (!response.ok) throw new Error('Request failed');
  return response.json();
}
function refreshControl() {
  run.setAttribute('aria-disabled', String(submitting || queued || active || !online));
  set('connection', online ? 'Local service connected' : 'Service unavailable');
  byId('connection').dataset.state = online ? 'online' : 'offline';
}
async function refresh(start = false) {
  if (pending) return;
  pending = true;
  submitting = start;
  refreshControl();
  try {
    if (start) {
      const response = await fetch('/api/exercise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sentinel-Lab': 'exercise' },
        body: JSON.stringify({ scenario: scenario.value }),
        signal: AbortSignal.timeout(2500),
      });
      if (response.status === 202) {
        active = true;
        display(await response.json());
      } else if (response.status !== 409) {
        set('notification', 'The service refused this exercise. Try again.');
        return;
      }
    }
    const [status, trace] = await Promise.all([request('/api/status'), request('/api/activity')]);
    active = trace.active;
    online = true;
    display(status);
    displayActivity(trace);
    displayWorkflow(status, trace);
  } catch {
    online = false;
    display({
      protection: 'Stale', containment: 'Unknown', recovery: 'Unknown', integrity: 'Unverified',
      notification: 'The local service stopped responding.', nextAction: 'Restart or reconnect to the service',
    });
    displayWorkflow(null, null);
  } finally {
    pending = false;
    submitting = false;
    const next = queued && online && !active;
    queued = false;
    refreshControl();
    if (next) void refresh(true);
  }
}
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!online || active || submitting) return;
  if (pending) {
    queued = true;
    refreshControl();
  } else {
    void refresh(true);
  }
});
scenario.addEventListener('change', () => set('scenario-hint', hints[scenario.value]));
set('scenario-hint', hints[scenario.value]);
void refresh();
setInterval(() => { void refresh(); }, 250);
