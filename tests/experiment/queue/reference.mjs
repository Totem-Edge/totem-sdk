/**
 * Shared definition of the M/M/c reference experiment.
 *
 * Both the qualification test and the CLI read the model, the replication plan
 * and the acceptance thresholds from here. Declaring them in one place is what
 * makes "we did not tune the threshold after seeing the result" checkable.
 */

import { hashCanonicalStrict } from '../../../packages/core/dist/index.js';

import { mmcStationary } from '../lib/erlang.mjs';
import { simulateMmc } from '../lib/mmc.mjs';
import { confidenceInterval95, quantile, relativeError } from '../lib/stats.mjs';

export const MODEL = { c: 3, lambda: 2.4, mu: 1.0 }; // offered load 2.4 erlang, rho = 0.8
export const PLAN = { replications: 30, horizon: 20_000, warmup: 2_000 };
export const MASTER_SEED = 'simnia/mmc/v1';

export const ACCEPTANCE = {
  /** |mean_sim - Wq_analytic| / Wq_analytic */
  maxRelativeErrorOfMeanWait: 0.05,
  /** CI half-width as a fraction of the analytic value. */
  maxRelativeHalfWidth: 0.1,
  /** Standardised deviation (mean - analytic) / se. */
  maxAbsZ: 4,
};

export const ANALYTIC = mmcStationary(MODEL);

/**
 * Diagnostic fingerprint of one replication's measured wait trace. Uses the
 * SDK canonical hash rather than a bespoke digest: even a test artefact should
 * not introduce a second way to hash.
 */
export function digestWaits(waits) {
  return hashCanonicalStrict('totem.experiment.mmc-trace.v1', waits);
}

export function runReplication(index, masterSeed = MASTER_SEED) {
  return simulateMmc({ ...MODEL, ...PLAN, masterSeed, replication: index });
}

export function runReplications(masterSeed = MASTER_SEED) {
  const runs = [];
  for (let r = 0; r < PLAN.replications; r += 1) runs.push(runReplication(r, masterSeed));
  return runs;
}

export function summarise(masterSeed = MASTER_SEED) {
  const runs = runReplications(masterSeed);
  const ci = confidenceInterval95(runs.map((r) => r.meanWait));
  const first = runs[0];
  return {
    model: MODEL,
    plan: PLAN,
    masterSeed,
    analytic: ANALYTIC,
    meanWait: ci,
    relativeError: relativeError(ci.mean, ANALYTIC.wq),
    replicas: runs.map((r, i) => ({ replication: i, meanWait: r.meanWait, measured: r.kept })),
    quantiles: {
      p50: quantile(first.waits, 0.5),
      p95: quantile(first.waits, 0.95),
      p99: quantile(first.waits, 0.99),
    },
    traceDigest: digestWaits(first.waits),
    measuredCustomers: runs.reduce((acc, r) => acc + r.kept, 0),
  };
}

/**
 * SIM-10: single authoritative statistical acceptance calculation, used by the
 * reference tests, CLI output and evidence manifest. Declared thresholds cover:
 *   - relative error of the simulated mean wait vs Erlang C;
 *   - 95% CI half-width as a fraction of the analytic value;
 *   - standardised deviation |z| of the estimate from the analytic value.
 */
export function evaluateAcceptance(summary, acceptance = ACCEPTANCE) {
  const ci = summary?.meanWait;
  const analyticWq = summary?.analytic?.wq;
  if (!ci || typeof analyticWq !== 'number' || analyticWq === 0) {
    throw new Error('evaluateAcceptance: summary must include meanWait CI and non-zero analytic.wq');
  }
  const relErr = summary.relativeError ?? relativeError(ci.mean, analyticWq);
  const relHalfWidth = ci.halfWidth / Math.abs(analyticWq);
  const z = ci.se > 0
    ? Math.abs((ci.mean - analyticWq) / ci.se)
    : (ci.mean === analyticWq ? 0 : Number.POSITIVE_INFINITY);

  const criteria = {
    relativeErrorOfMeanWait: {
      value: relErr,
      threshold: acceptance.maxRelativeErrorOfMeanWait,
      passed: relErr <= acceptance.maxRelativeErrorOfMeanWait,
    },
    relativeHalfWidth: {
      value: relHalfWidth,
      threshold: acceptance.maxRelativeHalfWidth,
      passed: relHalfWidth <= acceptance.maxRelativeHalfWidth,
    },
    absZ: {
      value: z,
      threshold: acceptance.maxAbsZ,
      passed: z <= acceptance.maxAbsZ,
    },
  };
  const failed = Object.entries(criteria)
    .filter(([, c]) => !c.passed)
    .map(([name]) => name);
  return { passed: failed.length === 0, failed, criteria };
}
