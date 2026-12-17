/**
 * The reference experiment, assembled once so the qualification test and the
 * CLI produce the same evidence rather than two near-copies.
 *
 * Model sources, the complete executed-artifact closure and the manifest are
 * committed through `ArtifactStore`; the portable bundle carries the refs,
 * embedded bytes and the canonical manifest object.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OUTCOME, createSettlementHarness } from './harness.mjs';
import { MANDATE_PROOF_ID } from './sdk-native.mjs';
import { ACCEPTANCE, MODEL, PLAN, MASTER_SEED, evaluateAcceptance, summarise } from '../queue/reference.mjs';
import { RNG_ALGORITHM } from './rng.mjs';
import {
  INPUT_ARTIFACT_NAMESPACE,
  MODEL_ARTIFACT_NAMESPACE,
  createMemoryEvidenceArtifactStore,
  encodeArtifactBytes,
  putManifestArtifact,
} from './artifacts.mjs';
import {
  REPO_ROOT,
  buildBundle,
  buildManifest,
  collectExecutionProvenance,
  collectTransitiveJsInputs,
  sealExperimentEpisode,
} from './evidence.mjs';

export const RUN_ID = 'evidence-run-1';
export const SESSION_ID = 'evidence-session-1';
export const JOURNAL_ID = 'experiment:journal:1';

/**
 * Model sources whose exact bytes produced the reported numbers. SIM-9:
 * expanded beyond the original three to include the RNG, statistics,
 * device environment, SDK wiring and experiment definition.
 */
export const MODEL_FILES = [
  'tests/experiment/lib/mmc.mjs',
  'tests/experiment/lib/erlang.mjs',
  'tests/experiment/lib/rng.mjs',
  'tests/experiment/lib/stats.mjs',
  'tests/experiment/lib/device.mjs',
  'tests/experiment/lib/harness.mjs',
  'tests/experiment/lib/sdk-native.mjs',
  'tests/experiment/queue/reference.mjs',
];

/** Evidence/verification implementation committed alongside the model. */
export const EVIDENCE_SOURCE_FILES = [
  'tests/experiment/lib/artifacts.mjs',
  'tests/experiment/lib/evidence.mjs',
  'tests/experiment/lib/reference-experiment.mjs',
  'tests/experiment/cli.mjs',
];

/** Built SDK entry modules actually imported by the experiment. */
export const BUILD_ENTRY_FILES = [
  'packages/agent-policy/dist/index.js',
  'packages/edge/dist/index.js',
  'packages/authority/dist/index.js',
  'packages/proof/dist/index.js',
  'packages/identity/dist/index.js',
  'packages/core/dist/index.js',
  'packages/experience/dist/index.js',
  'packages/storage/dist/index.js',
  'packages/storage/dist/artifacts/index.js',
  'packages/storage/dist/artifacts/backends/local-fs-backend.js',
  'packages/act-core/dist/index.js',
  'packages/decision/dist/index.js',
  'packages/decision/dist/testing/mock-provider.js',
];

/** WASM runtime loaded by the SDK wiring. */
export const WASM_RUNTIME_FILES = [
  'packages/core-wasm/pkg-web/totemsdk_core_wasm.js',
  'packages/core-wasm/pkg-web/totemsdk_core_wasm_bg.wasm',
];

/** Root dependency state and package metadata. */
export const DEPENDENCY_FILES = [
  'package.json',
  'pnpm-lock.yaml',
];

function kindFor(id) {
  if (MODEL_FILES.includes(id)) return 'model-source';
  if (EVIDENCE_SOURCE_FILES.includes(id)) return 'evidence-source';
  if (BUILD_ENTRY_FILES.includes(id) || id.startsWith('packages/') && id.includes('/dist/')) return 'package-build';
  if (WASM_RUNTIME_FILES.includes(id)) return 'runtime-wasm';
  if (DEPENDENCY_FILES.includes(id)) return 'dependency-state';
  return 'execution-input';
}

/** Collect complete transitive execution inputs as deterministic sorted ids. */
export function collectExecutedInputIds() {
  const transitiveJs = collectTransitiveJsInputs(REPO_ROOT, [
    ...BUILD_ENTRY_FILES,
    ...WASM_RUNTIME_FILES.filter((id) => id.endsWith('.js')),
  ]);
  return [...new Set([
    ...MODEL_FILES,
    ...EVIDENCE_SOURCE_FILES,
    ...transitiveJs,
    ...WASM_RUNTIME_FILES,
    ...DEPENDENCY_FILES,
  ])].sort();
}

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
  const acceptance = evaluateAcceptance(queue);
  const scenario = await runGroundedScenario({ chargeFraction });
  const artifactStore = createMemoryEvidenceArtifactStore();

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

  const models = [];
  const executedArtifacts = [];
  const artifacts = [];
  const seenArtifactKeys = new Set();

  const emitArtifact = (id, ref, bytes) => {
    const key = `${id}\0${ref.digest}`;
    if (seenArtifactKeys.has(key)) return;
    seenArtifactKeys.add(key);
    artifacts.push({
      id,
      ref,
      encoding: 'base64',
      size: bytes.byteLength,
      bytes: encodeArtifactBytes(bytes),
    });
  };

  for (const id of MODEL_FILES) {
    const bytes = readFileSync(join(REPO_ROOT, id));
    const receipt = await artifactStore.put(MODEL_ARTIFACT_NAMESPACE, bytes, {
      metadata: { owner: 'totem', kind: 'experiment-model' },
    });
    const entry = { id, ref: receipt.ref, size: receipt.size };
    models.push(entry);
    executedArtifacts.push({ ...entry, kind: kindFor(id) });
    emitArtifact(id, receipt.ref, bytes);
  }

  for (const id of collectExecutedInputIds()) {
    if (MODEL_FILES.includes(id)) continue;
    const bytes = readFileSync(join(REPO_ROOT, id));
    const receipt = await artifactStore.put(INPUT_ARTIFACT_NAMESPACE, bytes, {
      metadata: { owner: 'totem', kind: kindFor(id) },
    });
    const entry = { id, ref: receipt.ref, size: receipt.size, kind: kindFor(id) };
    executedArtifacts.push(entry);
    emitArtifact(id, receipt.ref, bytes);
  }

  executedArtifacts.sort((a, b) => a.id.localeCompare(b.id));
  artifacts.sort((a, b) => a.id.localeCompare(b.id));

  const provenance = collectExecutionProvenance({
    repoRoot: REPO_ROOT,
    executedIds: executedArtifacts.map((entry) => entry.id),
  });

  const { manifest, digest } = buildManifest({
    experimentId: 'simnia/phase-1-2/reference',
    models,
    executedArtifacts,
    provenance,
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
        replicas: queue.replicas,
      },
      settlement: {
        spentByToken: scenario.ledger.totals.spentByToken,
        settlementId: scenario.receipt.settlementId,
        terminalOutcome: scenario.receipt.terminalOutcome,
      },
    },
    validation: {
      analyticBenchmark: 'Erlang C (M/M/c)',
      acceptance: ACCEPTANCE,
      acceptanceVerdict: acceptance,
      passed: acceptance.passed,
    },
    limitations: [
      'The world model is M/M/c only; it is not a general simulation platform.',
      'The device is synthetic; the settlement path is real SDK code.',
      'Single-node execution; distribution and throughput are not tested.',
      'Per-mandate amount budgets are not exercised by AgentEdgeRuntime (see findings).',
      'Exact cross-platform/cross-Node reproducibility is not claimed; the bundle commits to the executed artifacts and records the runtime.',
    ],
    extra: {
      universe: {
        action: scenario.h.action,
        reservedSpend: '1000',
        chargeFraction,
      },
    },
  });

  const manifestReceipt = await putManifestArtifact(artifactStore, manifest);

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
      artifacts,
    }),
    queue,
    acceptance,
    scenario,
    manifestRef: manifestReceipt.ref,
    modelRefs: models,
    executionArtifacts: executedArtifacts,
  };
}
