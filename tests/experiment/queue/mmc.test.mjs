/**
 * Phase 1 — M/M/c reference experiment.
 *
 * Purpose: prove the experiment harness itself is trustworthy before it is
 * pointed at SDK behaviour. The benchmark is closed-form Erlang C, an
 * independent implementation path from the event simulation.
 *
 * ACCEPTANCE CRITERIA live in `reference.mjs` and are declared before any run.
 * They must not be relaxed after observing output.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { erlangC, mm1Stationary, mmcStationary } from '../lib/erlang.mjs';
import { confidenceInterval95, mean, quantile, relativeError } from '../lib/stats.mjs';
import {
  ACCEPTANCE,
  ANALYTIC,
  MASTER_SEED,
  MODEL,
  PLAN,
  digestWaits,
  evaluateAcceptance,
  runReplication,
  runReplications,
  summarise,
} from './reference.mjs';

test('Erlang C reduces to the closed-form M/M/1 result', () => {
  for (const rho of [0.2, 0.5, 0.8, 0.95]) {
    const lambda = rho;
    const mu = 1;
    const mm1 = mm1Stationary({ lambda, mu });
    assert.ok(Math.abs(erlangC(1, lambda / mu) - rho) < 1e-12, `P(wait) must equal rho for c=1, rho=${rho}`);
    assert.ok(Math.abs(mm1.wq - rho / (mu - lambda)) < 1e-12);
  }
});

test('Erlang C reproduces a published M/M/3 value at rho=0.8', () => {
  // Published table value: M/M/3, a=2.4 -> C ~= 0.6472 (standard Erlang C tables).
  assert.ok(Math.abs(erlangC(3, 2.4) - 0.6472) < 5e-4, `got ${erlangC(3, 2.4)}`);
});

test('unstable offered load has no stationary reference', () => {
  assert.equal(mmcStationary({ lambda: 3.6, mu: 1, c: 3 }), null, 'rho >= 1 must not yield stationary metrics');
  assert.throws(() => erlangC(3, 3.6), /unstable/);
});

test('simulation reproduces the analytic mean wait within the predeclared tolerance', () => {
  // SIM-10: one authoritative acceptance function covers relative error, CI
  // half-width and standardised deviation (also used by the CLI and manifest).
  const summary = summarise();
  const acceptance = evaluateAcceptance(summary);
  const { relativeErrorOfMeanWait, relativeHalfWidth, absZ } = acceptance.criteria;
  assert.equal(
    acceptance.passed,
    true,
    `acceptance failed: ${acceptance.failed.join(', ')}; `
      + `relErr=${relativeErrorOfMeanWait.value.toFixed(4)}, `
      + `relHalf=${relativeHalfWidth.value.toFixed(4)}, z=${absZ.value.toFixed(2)}`,
  );
  assert.deepEqual(acceptance.failed, []);
  assert.ok(relativeErrorOfMeanWait.value <= ACCEPTANCE.maxRelativeErrorOfMeanWait);
  assert.ok(relativeHalfWidth.value <= ACCEPTANCE.maxRelativeHalfWidth);
  assert.ok(absZ.value <= ACCEPTANCE.maxAbsZ);
});

test('acceptance rejects a summary that fails any declared criterion', () => {
  const base = summarise();
  const failingHalfWidth = {
    ...base,
    meanWait: { ...base.meanWait, halfWidth: base.analytic.wq },
  };
  const half = evaluateAcceptance(failingHalfWidth);
  assert.equal(half.passed, false);
  assert.ok(half.failed.includes('relativeHalfWidth'));

  const failingZ = {
    ...base,
    meanWait: { ...base.meanWait, mean: base.analytic.wq + 10 * base.meanWait.se },
    relativeError: 0,
  };
  const z = evaluateAcceptance(failingZ);
  assert.equal(z.passed, false);
  assert.ok(z.failed.includes('absZ'));

  const failingRel = {
    ...base,
    relativeError: 0.5,
  };
  const rel = evaluateAcceptance(failingRel);
  assert.equal(rel.passed, false);
  assert.deepEqual(rel.failed, ['relativeErrorOfMeanWait']);
});

test('every replication is individually close, not just the average', () => {
  const runs = runReplications();
  for (const run of runs) {
    assert.ok(run.kept > 1000, `replication produced only ${run.kept} measured customers`);
    const relErr = relativeError(run.meanWait, ANALYTIC.wq);
    // A single replication is allowed to be noisier than the pooled estimate,
    // but 25% would indicate a biased model rather than sampling noise.
    assert.ok(relErr < 0.25, `replication mean ${run.meanWait.toFixed(4)} vs ${ANALYTIC.wq.toFixed(4)}`);
  }
});

test('deterministic scenario reproduces an identical trace', () => {
  const a = runReplication(0);
  const b = runReplication(0);
  assert.equal(digestWaits(a.waits), digestWaits(b.waits));
});

test('a different master seed produces a different trace but the same law', () => {
  const base = runReplication(0);
  const other = runReplication(0, 'simnia/mmc/v1/other');
  assert.notEqual(digestWaits(base.waits), digestWaits(other.waits));
  assert.ok(
    relativeError(other.meanWait, ANALYTIC.wq) < 0.1,
    `other-seed mean ${other.meanWait.toFixed(4)} vs ${ANALYTIC.wq.toFixed(4)}`,
  );
});

test('replication seeds are independent streams, not one shared sequence', () => {
  const r0 = runReplication(0);
  const r1 = runReplication(1);
  assert.notEqual(digestWaits(r0.waits), digestWaits(r1.waits));
});

test('wait quantiles are ordered and the tail exceeds the mean', () => {
  const run = runReplication(0);
  const p50 = quantile(run.waits, 0.5);
  const p95 = quantile(run.waits, 0.95);
  const p99 = quantile(run.waits, 0.99);
  assert.ok(p50 <= p95 && p95 <= p99, 'quantiles must be monotone');
  assert.ok(p95 > mean(run.waits), 'the 95th percentile must exceed the mean for this model');
});

test('the declared model matches the declaration used by the CLI', () => {
  assert.deepEqual(MODEL, { c: 3, lambda: 2.4, mu: 1.0 });
  assert.deepEqual(PLAN, { replications: 30, horizon: 20_000, warmup: 2_000 });
  assert.equal(MASTER_SEED, 'simnia/mmc/v1');
});
