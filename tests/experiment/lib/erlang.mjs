/**
 * M/M/c analytic reference (Erlang C).
 *
 * This is the *independent* benchmark for the simulator: it is closed-form
 * queueing theory, computed from a different code path than the event
 * simulation, so agreement is evidence rather than tautology.
 *
 * Stability requirement: offered load a = lambda/mu must satisfy a < c.
 * A "stationary" metric for a >= c is meaningless (the queue has no stationary
 * distribution) and must never be reported as a prediction.
 */

function factorial(n) {
  let f = 1;
  for (let i = 2; i <= n; i += 1) f *= i;
  return f;
}

/**
 * Erlang C: probability an arriving customer waits (P(W > 0)).
 * @param {number} c servers (positive integer)
 * @param {number} a offered load in erlangs (lambda / mu)
 */
export function erlangC(c, a) {
  if (!Number.isInteger(c) || c < 1) throw new Error('erlangC: c must be a positive integer');
  if (!(a >= 0)) throw new Error('erlangC: offered load must be non-negative');
  const rho = a / c;
  if (rho >= 1) throw new Error(`erlangC: system unstable (rho=${rho}) — no stationary distribution`);

  let partial = 0; // sum_{k=0}^{c-1} a^k / k!
  let term = 1;
  for (let k = 1; k < c; k += 1) {
    term *= a / k;
    partial += term;
  }
  partial += 1; // k = 0
  const top = (Math.pow(a, c) / factorial(c)) * (1 / (1 - rho));
  return top / (partial + top);
}

/**
 * Stationary M/M/c measures. Returns null when the system is unstable.
 * Units are whatever lambda and mu use (they must be consistent).
 */
export function mmcStationary({ lambda, mu, c }) {
  if (!(lambda > 0) || !(mu > 0)) throw new Error('mmcStationary: lambda and mu must be positive');
  if (!Number.isInteger(c) || c < 1) throw new Error('mmcStationary: c must be a positive integer');

  const a = lambda / mu;
  const rho = a / c;
  if (rho >= 1) return null;

  const pWait = erlangC(c, a);
  const wq = pWait / (c * mu - lambda);
  const w = wq + 1 / mu;
  const lq = lambda * wq;
  const l = lambda * w;
  return { a, rho, pWait, wq, w, lq, l, utilisation: rho };
}

/** Closed-form M/M/1, used to cross-check the Erlang C implementation. */
export function mm1Stationary({ lambda, mu }) {
  if (!(lambda > 0) || !(mu > 0)) throw new Error('mm1Stationary: lambda and mu must be positive');
  const rho = lambda / mu;
  if (rho >= 1) return null;
  return { rho, wq: rho / (mu - lambda), w: 1 / (mu - lambda), lq: (rho * rho) / (1 - rho), l: rho / (1 - rho) };
}
