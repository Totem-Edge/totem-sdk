/**
 * Phase 5 (first step) — experiment evidence as inert decision evidence.
 *
 * The chain this proves:
 *
 *   simulate candidate capacities  ->  decision over the results
 *     -> verified DecisionRef      ->  governed action receives it as evidence
 *
 * Two invariants are the point of the test:
 *   1. the experiment evidence is *bound* (different results yield a different
 *      decision state digest), and
 *   2. a verified decision grants nothing: without a mandate the same action is
 *      refused, and the decision never appears as an authority decision id.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createDecisionRuntime,
  toDecisionRef,
  toDecisionRefRecord,
} from '../../../packages/decision/dist/index.js';
import { createMockDecisionProvider } from '../../../packages/decision/dist/testing/mock-provider.js';

import { simulateMmc } from '../lib/mmc.mjs';
import { confidenceInterval95 } from '../lib/stats.mjs';
import { mmcStationary } from '../lib/erlang.mjs';
import { OUTCOME, createSettlementHarness } from '../lib/harness.mjs';
import { MANDATE_PROOF_ID, MemoryRunStateStore, createGovernedRuntime, openGovernedRun } from '../lib/sdk-native.mjs';
import { buildReferenceEvidence } from '../lib/reference-experiment.mjs';

const LAMBDA = 2.4;
const MU = 1;
const CANDIDATES = [3, 4, 5];
const DECISION_SEED = 'simnia/decision/v1';

/** Simulate each candidate capacity with its own replication set. */
function simulateCandidates() {
  return CANDIDATES.map((c) => {
    const means = [];
    for (let r = 0; r < 8; r += 1) {
      const run = simulateMmc({
        c,
        lambda: LAMBDA,
        mu: MU,
        horizon: 20_000,
        warmup: 2_000,
        masterSeed: DECISION_SEED,
        replication: r,
      });
      means.push(run.meanWait);
    }
    const ci = confidenceInterval95(means);
    const analytic = mmcStationary({ lambda: LAMBDA, mu: MU, c });
    return { c, criterion: `c${c}`, simulatedWq: ci.mean, ci95: [ci.low, ci.high], analyticWq: analytic.wq };
  });
}

/**
 * Objective: minimise queueing delay subject to a capacity budget of 4 servers
 * (a cost constraint, not a solver). Ties are resolved by the lower server count.
 */
function chooseCandidate(candidates, capacityBudget = 4) {
  const eligible = candidates.filter((x) => x.c <= capacityBudget);
  return eligible.reduce((best, x) => (x.simulatedWq < best.simulatedWq ? x : best));
}

function provider(selectedCriterion) {
  return createMockDecisionProvider({
    id: 'experiment-backed-provider',
    decide: (req) => ({
      ok: true,
      requestId: req.requestId,
      decision: {
        kind: 'questions',
        answers: [{ type: 'choice', questionId: 'capacity', selected: selectedCriterion }],
      },
    }),
  });
}

async function decide(selectedCriterion, state) {
  const runtime = createDecisionRuntime({ routes: [{ provider: provider(selectedCriterion) }] });
  const outcome = await runtime.decide({
    kind: 'questions',
    requestId: 'capacity-profile',
    state,
    questions: [{ type: 'choice', id: 'capacity', criteria: CANDIDATES.map((c) => ({ id: `c${c}` })) }],
    context: { runId: 'decision-run', metadata: { experiment: 'simnia/phase-1-2/reference' } },
  });
  assert.equal(outcome.ok, true, 'decision runtime must succeed');
  return outcome;
}

test('candidate capacities are compared by simulation and the decision binds the evidence', async () => {
  const evidence = await buildReferenceEvidence();
  const candidates = simulateCandidates();
  const chosen = chooseCandidate(candidates);
  assert.equal(chosen.c, 4, 'with a 4-server budget the simulation should prefer 4');

  const state = {
    experiment: {
      manifestDigest: evidence.bundle.manifestDigest,
      episodeId: evidence.bundle.episode.episodeId,
    },
    candidates,
  };

  const outcome = await decide(chosen.criterion, state);
  const ref = toDecisionRefRecord(toDecisionRef(outcome), outcome.receipt);

  assert.equal(ref.verification, 'verified');
  assert.equal(ref.decisionKind, 'questions');
  assert.match(ref.candidateSetDigest, /^[0-9a-f]{64}$/);
  assert.match(ref.stateDigest, /^[0-9a-f]{64}$/);

  // The same decision over different evidence must not share a state digest.
  const altered = await decide(chosen.criterion, {
    ...state,
    experiment: { ...state.experiment, manifestDigest: 'f'.repeat(64) },
  });
  const alteredRef = toDecisionRefRecord(toDecisionRef(altered), altered.receipt);
  assert.notEqual(alteredRef.stateDigest, ref.stateDigest, 'experiment evidence must be inside the commitment');

  // And the same evidence must reproduce the same bindings.
  const repeated = await decide(chosen.criterion, state);
  const repeatedRef = toDecisionRefRecord(toDecisionRef(repeated), repeated.receipt);
  assert.equal(repeatedRef.stateDigest, ref.stateDigest);
  assert.equal(repeatedRef.candidateSetDigest, ref.candidateSetDigest);
});

test('a verified decision travels into the governed run receipt as inert evidence', async () => {
  const evidence = await buildReferenceEvidence();
  const candidates = simulateCandidates();
  const chosen = chooseCandidate(candidates);

  const outcome = await decide(chosen.criterion, {
    experiment: { manifestDigest: evidence.bundle.manifestDigest },
    candidates,
  });
  const decisionRef = toDecisionRefRecord(toDecisionRef(outcome), outcome.receipt);

  const h = await createSettlementHarness({ runId: 'decision-run' });
  const dispatched = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { decisionRef });
  assert.equal(dispatched.ok, true, `${dispatched.errorCode ?? ''} ${dispatched.error ?? ''}`);

  h.advance(5_000);
  const instruction = h.settlementFor(dispatched.reservationId, dispatched.operationId, {
    preparedCommandDigest: `prepared:${h.action}`,
    mandateIds: [MANDATE_PROOF_ID],
  });
  const receipt = await h.run.policy.settleActual(instruction);

  assert.deepEqual(receipt.evidence?.decisionRef, decisionRef);
  assert.equal(receipt.evidence?.decisionRef?.receiptId, outcome.receipt.receiptId);

  // Semantic decisions and authority decisions stay in separate namespaces.
  assert.ok(!receipt.mandateIds.includes(outcome.receipt.receiptId));
  assert.ok(!receipt.decisionIds.includes(outcome.receipt.receiptId));

  // The experiment evidence is reachable from the ledger entry, transitively.
  assert.equal(
    receipt.evidence?.decisionRef?.stateDigest,
    decisionRef.stateDigest,
  );
});

test('a verified decision does not authorise: no mandate means no reservation', async () => {
  const evidence = await buildReferenceEvidence();
  const candidates = simulateCandidates();
  const chosen = chooseCandidate(candidates);
  const outcome = await decide(chosen.criterion, {
    experiment: { manifestDigest: evidence.bundle.manifestDigest },
    candidates,
  });
  const decisionRef = toDecisionRefRecord(toDecisionRef(outcome), outcome.receipt);

  const clock = { t: 1_000_000 };
  const run = await openGovernedRun({
    stateStore: new MemoryRunStateStore({ now: () => clock.t }),
    now: () => clock.t,
    runId: 'no-mandate',
    // A mandate resolver that resolves nothing: the run has no authority.
    mandateResolver: async () => undefined,
  });

  const { runtime } = createGovernedRuntime({
    policy: run.policy,
    runId: 'no-mandate',
    principal: run.document.id,
    now: () => clock.t,
    action: 'device:actuate',
    execute: async () => ({ ok: true, dispatchState: 'dispatched', phase: 'accepted' }),
  });

  const result = await runtime.executeAction({
    action: 'device:actuate',
    subject: 'machine-1',
    decisionRef,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'REQUIRES_HUMAN');
  assert.equal(result.reservationId, undefined);

  const snapshot = await run.policy.getRun('no-mandate');
  assert.equal(snapshot.totals.reservedSteps, 0, 'a decision must not create capacity');
  assert.equal(snapshot.totals.committedSteps, 0);
});
