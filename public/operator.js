const form = document.querySelector('#exercise');
const select = document.querySelector('#scenario');
const run = document.querySelector('#run');
const refresh = document.querySelector('#refresh');
const hint = document.querySelector('#scenario-hint');
const overview = document.querySelector('#overview');

const hints = {
  routine: 'Check that routine lab work can continue.',
  review: 'Send a synthetic messaging signal for operator review.',
  containment: 'Check that the lab holds the suspect workload.',
  recovery: 'Restore a damaged lab order from a valid checkpoint.',
  failure: 'Check that the lab refuses a corrupted checkpoint.',
};
const fields = {
  protection: '#protection', containment: '#containment', recovery: '#recovery',
  integrity: '#integrity', notification: '#notification', nextAction: '#next-action',
};
let updating = false;
let lastNotification;

function display(status) {
  for (const [name, selector] of Object.entries(fields)) {
    const element = document.querySelector(selector);
    if (element.textContent !== status[name]) element.textContent = status[name];
  }
  overview.dataset.state = ['Stale', 'Unavailable'].includes(status.protection) ? 'offline'
    : ['Review', 'Contained'].includes(status.protection) ? 'attention' : 'ready';
  run.disabled = ['Checking', 'Stale'].includes(status.protection) || status.recovery === 'Restoring';
  if (status.protection !== 'Ready' && status.notification !== lastNotification) {
    const activity = document.querySelector('#activity');
    const item = document.createElement('li');
    item.textContent = status.notification;
    activity.prepend(item);
    if (activity.children.length > 4) activity.lastElementChild.remove();
    document.querySelector('#empty-activity').hidden = true;
  }
  lastNotification = status.notification;
}

async function update(start = false) {
  if (updating) return;
  updating = true;
  if (start) run.disabled = true;
  try {
    if (start) {
      const result = await fetch('/api/exercise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sentinel-Lab': 'exercise' },
        body: JSON.stringify({ scenario: select.value }),
        signal: AbortSignal.timeout(2500),
      });
      if (!result.ok && result.status !== 409) throw new Error('Request failed');
      if (result.ok) {
        display(await result.json());
        return;
      }
    }
    const result = await fetch('/api/status', { signal: AbortSignal.timeout(2500) });
    if (!result.ok) throw new Error('Status unavailable');
    const status = await result.json();
    if (!Object.keys(fields).every(name => typeof status[name] === 'string')) throw new Error('Invalid status');
    display(status);
  } catch {
    display({
      protection: 'Stale', containment: 'Unknown', recovery: 'Unknown', integrity: 'Unverified',
      notification: 'The local service is unavailable.', nextAction: 'Reconnect and refresh status',
    });
  } finally {
    updating = false;
  }
}

select.addEventListener('change', () => { hint.textContent = hints[select.value]; });
hint.textContent = hints[select.value];
form.addEventListener('submit', event => { event.preventDefault(); void update(true); });
refresh.addEventListener('click', () => { void update(); });
void update();
setInterval(() => { void update(); }, 1200);
