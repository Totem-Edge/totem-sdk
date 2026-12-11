/**
 * The reference experiment, assembled once so the qualification test and the
 * CLI produce the same evidence rather than two near-copies.
 *
 * Model sources and the manifest are committed through `ArtifactStore`; the
 * bundle carries the refs plus the canonical manifest object.
 */

import { join } from 'node:path';

import { OUTCOME, createSettlementHarness } from './harness.mjs';
import { MANDATE_PROOF_ID } from './sdk-native.mjs';
import { MODEL, PLAN, MASTER_SEED, summarise } from '../queue/reference.mjs';
import { RNG_ALGORITHM } from './rng.mjs';
import { createEvidenceArtifactStore, putManifestArtifact, putModelArtifact } from './artifacts.mjs';
import {
  REPO_ROOT,
  buildBundle,
  buildManifest,
  sealExperimentEpisode,
} from './evidence.mjs';

export const RUN_ID = 'evidence-run-1';
export const SESSION_ID = 'evidence-session-1';
export const JOURNAL_ID = 'experiment:journal:1';

/** Sources whose exact bytes produced the reported numbers. */
export const MODEL_FILES = [
  'tests/experiment/lib/mmc.mjs',
  'tests/experiment/lib/erlang.mjs',
  'tests/experiment/lib/harness.mjs',
];

/** Run one real governed dispatch → hold → reconcile → settle. */
export async function runGroundedScenario({ chargeFraction = 0.4, masterSeed = MASTER_SEED } = {}) {
  const h = await createSettlementHarness({ runId: RUN_ID, masterSeed });
  const dispatched = await h.dispatch({ outcome: OUTCOME.FAILED, chargeFraction });
  if (!dispatched.ok) throw new Error(`dispatch failed: ${dispatched.errorCode} ${dispatched.error ?? ''}`);

  h.advance(5_000);
  const instruction = h.settlementFor(dispatched.reservationId, dispatched.operationId, {
    preparedCommandDigest: `prepared:${h.action}`,
    mandateIds: [MANDATE_PROOF_ID],
  });
  const receipt = await h.run.policy.settleActual(instruction);
  const ledger = await h.ledger(dispatched.reservationId);
  return { h, dispatched, receipt, ledger, instruction };
}

export async function buildReferenceEvidence({ chargeFraction = 0.4 } = {}) {
  const queue = summarise();
  const scenario = await runGroundedScenario({ chargeFraction });

  const activities = [
    { kind: 'decision-reference', at: 0, data: { note: 'scenario selected before execution' } },
    {
      kind: 'observation',
      at: 1,
      data: {
        event: 'dispatch',
        action: scenario.h.action,
        reservationId: scenario.dispatched.reservationId,
        dispatchState: scenario.dispatched.dispatchState,
        phase: scenario.dispatched.phase,
      },
    },
    {
      kind: 'action-state-transition',
      at: 2,
      data: { event: 'settle-actual', terminalOutcome: scenario.receipt.terminalOutcome },
    },
    {
      kind: 'observation',
      at: 3,
      data: {
        event: 'ledger',
        spentByToken: scenario.ledger.totals.spentByToken,
        committedSteps: scenario.ledger.totals.committedSteps,
        reservedSteps: scenario.ledger.totals.reservedSteps,
      },
    },
  ];

  const { store, dispose } = createEvidenceArtifactStore();
  try {
    const models = [];
    for (const id of MODEL_FILES) {
      const receipt = await putModelArtifact(store, join(REPO_ROOT, id));
      models.push({ id, ref: receipt.ref, size: receipt.size });
    }

    const { manifest, digest } = buildManifest({
      experimentId: 'simnia/phase-1-2/reference',
      models,
      worldModel: { law: 'M/M/c', ...MODEL },
      scenario: { id: 'a06-executed-failure-partial', seed: MASTER_SEED },
      randomness: {
        algorithm: RNG_ALGORITHM,
        masterSeed: MASTER_SEED,
        streams: ['arrivals', 'service', 'channel:latency'],
      },
      replicationPlan: PLAN,
      results: {
        queue: {
          analyticWq: queue.analytic.wq,
          simulatedWq: queue.meanWait.mean,
          ci95HalfWidth: queue.meanWait.halfWidth,
          relativeError: queue.relativeError,
          traceDigest: queue.traceDigest,
          measuredCustomers: queue.measuredCustomers,
        },
        settlement: {
          spentByToken: scenario.ledger.totals.spentByToken,
          settlementId: scenario.receipt.settlementId,
          terminalOutcome: scenario.receipt.terminalOutcome,
        },
      },
      validation: {
        analyticBenchmark: 'Erlang C (M/M/c)',
        acceptance: { relativeErrorOfMeanWait: 0.05 },
        passed: queue.relativeError <= 0.05,
      },
      limitations: [
        'The world model is M/M/c only; it is not a general simulation platform.',
        'The device is synthetic; the settlement path is real SDK code.',
        'Single-node execution; distribution and throughput are not tested.',
        'Per-mandate amount budgets are not exercised by AgentEdgeRuntime (see findings).',
      ],
      extra: {
        universe: {
          action: scenario.h.action,
          reservedSpend: '1000',
          chargeFraction,
        },
      },
    });

    const manifestReceipt = await putManifestArtifact(store, manifest);

    const sealed = await sealExperimentEpisode({
      journalId: JOURNAL_ID,
      sessionId: SESSION_ID,
      manifestRef: manifestReceipt.ref,
      activities,
      sealedAt: 4,
    });

    return {
      bundle: buildBundle({
        manifest,
        manifestDigest: digest,
        manifestArtifact: manifestReceipt.ref,
        entries: sealed.entries,
        episode: sealed.episode,
      }),
      queue,
      scenario,
      manifestRef: manifestReceipt.ref,
      modelRefs: models,
    };
  } finally {
    dispose();
  }
}
