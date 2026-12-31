import { scoreProfile } from '/model-score.mjs';

const input = document.querySelector('#profile');
const output = document.querySelector('#prediction');
const results = document.querySelector('#results');
const percent = value => (100 * value).toFixed(1) + '%';
function stage(id, state, label) {
  const node = document.querySelector('#model-' + id);
  node.dataset.state = state;
  node.querySelector('.flow-state').textContent = label;
  if (state === 'active') node.setAttribute('aria-current', 'step');
  else node.removeAttribute('aria-current');
}
const request = async path => {
  const response = await fetch(path, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('File unavailable');
  return response.json();
};

try {
  const [model, report] = await Promise.all([request('/model-weights.json'), request('/model-evaluation.json')]);
  stage('load', 'done', 'Weights loaded');
  stage('input', 'active', 'Choose a profile');
  const { precision, recall, f1, confusion_matrix: matrix } = report.held_out;
  results.textContent = report.selected_model + ' · ' + report.test_samples + ' test runs · ' +
    percent(precision) + ' precision · ' + percent(recall) + ' recall · ' + percent(f1) +
    ' F1 · ' + matrix[0][1] + ' false positive · ' + matrix[1][0] + ' false negatives';
  input.disabled = false;
  output.textContent = 'Ready for one profile.';
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    input.disabled = true;
    stage('input', 'active', 'Checking counts');
    stage('verdict', 'waiting', 'Waiting');
    try {
      if (file.size > 192 * 1024) throw new TypeError('The profile exceeds 192 KiB.');
      const value = scoreProfile(model, JSON.parse(await file.text()));
      stage('input', 'done', 'Counts verified');
      stage('verdict', 'done', 'Score calculated');
      output.textContent = (value >= model.threshold ? 'Ransomware-like' : 'Benign-like') +
        ' · model score ' + percent(value);
    } catch (error) {
      stage('input', 'attention', 'Profile refused');
      stage('verdict', 'waiting', 'Skipped');
      output.textContent = error instanceof TypeError ? error.message : 'Choose a valid JSON profile.';
    } finally {
      input.disabled = false;
    }
  });
} catch {
  stage('load', 'attention', 'Weights unavailable');
  results.textContent = 'Evaluation data unavailable.';
  output.textContent = 'Model unavailable.';
}
