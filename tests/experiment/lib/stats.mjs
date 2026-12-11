/**
 * Minimal statistics for experiment assurance. No dependencies.
 *
 * Deliberately conservative: replication means are treated as the independent
 * sample (the correct unit for a stochastic experiment), never individual
 * observations inside one replication, which are correlated.
 */

/** Two-sided 95% Student-t critical values, df 1..30. */
const T95 = [
  null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086,
  2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

/**
 * Two-sided 95% t critical value. df > 30 uses the df=30 value (2.042), which
 * is conservative relative to the normal limit 1.96 — it widens the interval
 * slightly rather than manufacturing precision.
 */
export function t95(df) {
  if (!Number.isInteger(df) || df < 1) throw new Error('t95: df must be a positive integer');
  return df <= 30 ? T95[df] : 2.042;
}

export function mean(values) {
  if (values.length === 0) throw new Error('mean: empty sample');
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function sampleVariance(values) {
  const n = values.length;
  if (n < 2) throw new Error('sampleVariance: need at least two observations');
  const m = mean(values);
  let acc = 0;
  for (const v of values) {
    const d = v - m;
    acc += d * d;
  }
  return acc / (n - 1);
}

/**
 * Mean and 95% confidence interval over independent replication means.
 * Returns `{ n, mean, sd, se, halfWidth, low, high }`.
 */
export function confidenceInterval95(values) {
  const n = values.length;
  if (n < 2) throw new Error('confidenceInterval95: need at least two replications');
  const m = mean(values);
  const sd = Math.sqrt(sampleVariance(values));
  const se = sd / Math.sqrt(n);
  const halfWidth = t95(n - 1) * se;
  return { n, mean: m, sd, se, halfWidth, low: m - halfWidth, high: m + halfWidth };
}

/** Relative error of an estimate against an analytic value. */
export function relativeError(estimate, reference) {
  if (reference === 0) throw new Error('relativeError: reference must be non-zero');
  return Math.abs(estimate - reference) / Math.abs(reference);
}

/** Linear-interpolated quantile of an already-sorted array (type 7). */
export function quantileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) throw new Error('quantileSorted: empty sample');
  if (p < 0 || p > 1) throw new Error('quantileSorted: p must be in [0,1]');
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

export function quantile(values, p) {
  return quantileSorted([...values].sort((a, b) => a - b), p);
}
