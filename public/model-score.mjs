export function scoreProfile(model, counts) {
  if (!Array.isArray(counts) || counts.length !== model.features ||
      counts.some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError('The profile must contain exactly ' + model.features + ' nonnegative integer counts.');
  }
  const logit = counts.reduce((sum, count, index) =>
    sum + model.weights[index] * Math.log1p(count), model.bias);
  return logit >= 0 ? 1 / (1 + Math.exp(-logit)) : Math.exp(logit) / (1 + Math.exp(logit));
}
