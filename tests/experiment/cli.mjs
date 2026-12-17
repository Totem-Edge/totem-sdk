#!/usr/bin/env node
/**
 * Experiment CLI — Phase 4 developer surface.
 *
 *   node tests/experiment/cli.mjs queue
 *   node tests/experiment/cli.mjs settlement [--charge 0.4] [--seed <seed>]
 *   node tests/experiment/cli.mjs evidence [--out <path>]
 *   node tests/experiment/cli.mjs verify <path>
 *
 * No server, no registry, no dashboard. It prints JSON so results can be
 * diffed and archived.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { ACCEPTANCE, MODEL, PLAN, evaluateAcceptance, summarise } from './queue/reference.mjs';
import { OUTCOME, createSettlementHarness } from './lib/harness.mjs';
import { MANDATE_PROOF_ID } from './lib/sdk-native.mjs';
import { buildReferenceEvidence } from './lib/reference-experiment.mjs';
import {
  REPO_ROOT,
  VERIFICATION_STATUS,
  classifyVerification,
  verifyBundle,
} from './lib/evidence.mjs';
import { verifyExecutedArtifacts, verifyModelArtifacts } from './lib/artifacts.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function cmdQueue() {
  const summary = summarise(arg('seed', undefined));
  const verdict = evaluateAcceptance(summary);
  print({
    experiment: 'mmc-erlang-reference',
    model: summary.model,
    plan: summary.plan,
    acceptance: ACCEPTANCE,
    acceptanceVerdict: verdict,
    analytic: summary.analytic,
    simulated: {
      meanWait: summary.meanWait.mean,
      ci95: [summary.meanWait.low, summary.meanWait.high],
      relativeError: summary.relativeError,
      traceDigest: summary.traceDigest,
      measuredCustomers: summary.measuredCustomers,
    },
    quantiles: summary.quantiles,
    passed: verdict.passed,
  });
  return verdict.passed ? 0 : 1;
}

async function cmdSettlement() {
  const charge = Number(arg('charge', '0.4'));
  const masterSeed = arg('seed', 'simnia/settlement/v1');
  const h = await createSettlementHarness({ masterSeed });

  const dispatched = await h.dispatch({ outcome: OUTCOME.FAILED, chargeFraction: charge });
  if (!dispatched.ok) {
    print({ ok: false, errorCode: dispatched.errorCode, error: dispatched.error });
    return 1;
  }
  h.advance(5_000);
  const instruction = h.settlementFor(dispatched.reservationId, dispatched.operationId, {
    preparedCommandDigest: `prepared:${h.action}`,
    mandateIds: [MANDATE_PROOF_ID],
  });
  const receipt = await h.run.policy.settleActual(instruction);
  const ledger = await h.ledger(dispatched.reservationId);

  print({
    experiment: 'governed-settlement/adverse',
    scenario: 'executed-failure-partial',
    seed: masterSeed,
    dispatch: {
      dispatchState: dispatched.dispatchState,
      phase: dispatched.phase,
      reservationId: dispatched.reservationId,
    },
    provider: h.channel.poll(dispatched.operationId),
    receipt: {
      settlementId: receipt.settlementId,
      terminalOutcome: receipt.terminalOutcome,
      reservedUsage: receipt.reservedUsage,
      releasedUsage: receipt.releasedUsage,
      effects: receipt.effects,
    },
    ledger: {
      reservationStatus: ledger.reservation.status,
      totals: ledger.totals,
      mandateUsage: ledger.usage,
    },
  });
  return 0;
}

async function cmdEvidence() {
  const { bundle } = await buildReferenceEvidence();
  const out = arg('out', undefined);
  if (out) {
    writeFileSync(out, JSON.stringify(bundle, null, 2) + '\n');
    print({ written: out, manifestDigest: bundle.manifestDigest, episodeId: bundle.episode.episodeId });
  } else {
    print(bundle);
  }
  return 0;
}

async function cmdVerify() {
  const path = process.argv[3];
  if (!path) {
    print({ error: 'usage: verify <path-to-bundle.json>' });
    return 2;
  }
  const bundle = JSON.parse(readFileSync(path, 'utf8'));
  const structural = verifyBundle(bundle);
  const embedded = Array.isArray(bundle?.artifacts) ? bundle.artifacts : undefined;
  const models = await verifyModelArtifacts(REPO_ROOT, bundle?.manifest?.models ?? [], embedded);
  const executed = await verifyExecutedArtifacts(REPO_ROOT, bundle?.manifest?.executedArtifacts ?? [], embedded);
  const assessment = classifyVerification({
    structural,
    models,
    executed,
    manifest: bundle?.manifest,
  });
  const modelTotal = bundle?.manifest?.models?.length ?? 0;
  const modelUnavailable = new Set(models.unavailable ?? []);
  const modelMismatches = new Set((models.mismatches ?? []).map((m) => m.id));
  const modelRejected = new Set((models.rejected ?? []).map((m) => m.id));
  print({
    path,
    valid: assessment.valid,
    status: assessment.status,
    complete: assessment.complete,
    authenticated: assessment.authenticated,
    structuralValid: assessment.structuralValid,
    reasons: structural.reasons,
    verification: {
      status: assessment.status,
      mismatches: assessment.mismatches,
      rejected: assessment.rejected,
      unavailable: assessment.unavailable,
    },
    models: {
      total: modelTotal,
      verified: modelTotal - modelUnavailable.size - modelMismatches.size - modelRejected.size,
      mismatches: models.mismatches,
      unavailable: models.unavailable,
      rejected: models.rejected ?? [],
    },
    executedArtifacts: {
      total: bundle?.manifest?.executedArtifacts?.length ?? 0,
      verified: executed.verified?.length ?? 0,
      mismatches: executed.mismatches,
      unavailable: executed.unavailable,
      rejected: executed.rejected ?? [],
    },
    artifactSource: embedded ? 'embedded' : 'repository',
  });
  return assessment.status === VERIFICATION_STATUS.VALID_COMPLETE ? 0 : 1;
}

const command = process.argv[2];
const commands = { queue: cmdQueue, settlement: cmdSettlement, evidence: cmdEvidence, verify: cmdVerify };

if (!commands[command]) {
  print({
    usage: [
      'node tests/experiment/cli.mjs queue [--seed <seed>]',
      'node tests/experiment/cli.mjs settlement [--charge <fraction>] [--seed <seed>]',
      'node tests/experiment/cli.mjs evidence [--out <path>]',
      'node tests/experiment/cli.mjs verify <path>',
    ],
  });
  process.exit(2);
}

process.exit(await commands[command]());
