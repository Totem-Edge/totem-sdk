/**
 * Phase 3 — experiment evidence and provenance.
 *
 * The bundle is composed from existing contracts: the SDK `ArtifactStore` for
 * content-addressed bytes, a Storage Journal, an Experience Episode commitment
 * and the canonical hash. This suite proves the composition verifies, that
 * tampering is detected, and that synthetic provenance cannot be relabelled.
 */

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  computeEpisodeId,
  sealEpisode,
  verifyEpisodeEntries,
} from '../../../packages/experience/dist/index.js';
import { RNG_ALGORITHM } from '../lib/rng.mjs';
import { ACCEPTANCE, PLAN, evaluateAcceptance } from '../queue/reference.mjs';
import {
  BUNDLE_SCHEMA,
  REPO_ROOT,
  VERIFICATION_STATUS,
  classifyVerification,
  packageBuildState,
  verifyBundle,
} from '../lib/evidence.mjs';
import {
  canonicalArtifactDigest,
  canonicalBytes,
  createEvidenceArtifactStore,
  verifyExecutedArtifacts,
  verifyModelArtifacts,
} from '../lib/artifacts.mjs';
import {
  BUILD_ENTRY_FILES,
  JOURNAL_ID,
  MODEL_FILES,
  SESSION_ID,
  buildReferenceEvidence,
  collectExecutedInputIds,
} from '../lib/reference-experiment.mjs';

test('a composed evidence bundle verifies', async () => {
  const { bundle } = await buildReferenceEvidence();
  const result = verifyBundle(bundle);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.valid, true);
  assert.equal(bundle.schema, BUNDLE_SCHEMA);
  assert.equal(bundle.episode.environment, 'simulated');
  assert.equal(bundle.episode.controlOrigin, 'simulation');
  assert.ok(bundle.manifest.sourceRevision);
  assert.ok(bundle.manifest.dependencies['@totemsdk/agent-policy']);
});

test('the manifest binds the execution it describes', async () => {
  const { bundle } = await buildReferenceEvidence();
  assert.equal(bundle.manifest.results.settlement.spentByToken['0x00'], '400');
  assert.equal(bundle.manifest.replicationPlan.replications, PLAN.replications);
  assert.equal(bundle.manifest.randomness.algorithm, RNG_ALGORITHM);
  assert.equal(bundle.manifest.models.length, MODEL_FILES.length);
  for (const model of bundle.manifest.models) {
    assert.equal(model.ref.algorithm, 'sha3-256');
    assert.equal(model.ref.digest.length, 64);
  }
  for (const entry of bundle.entries) {
    assert.equal(entry.record.environment, 'simulated');
    assert.equal(entry.record.controlOrigin, 'simulation');
    const bindsManifest = entry.record.refs.some((r) => r.digest === bundle.manifestArtifact.digest);
    assert.ok(bindsManifest, `entry ${entry.seq} must bind the manifest artifact`);
  }
});

test('the artifact digest is the SDK artifact-layer digest of the canonical bytes', async () => {
  const { bundle } = await buildReferenceEvidence();
  const { store, dispose } = createEvidenceArtifactStore();
  try {
    const receipt = await store.put('experiment:manifest', canonicalBytes(bundle.manifest));
    assert.equal(receipt.ref.digest, bundle.manifestArtifact.digest);
    assert.equal(receipt.ref.digest, canonicalArtifactDigest(bundle.manifest));
    const read = await store.get(receipt.ref);
    assert.equal(read.status, 'ok', 'the SDK backend re-hashes and accepts its own bytes');
  } finally {
    dispose();
  }
});

test('recorded model sources re-hash to their recorded artifact digests', async () => {
  const { bundle } = await buildReferenceEvidence();
  const result = await verifyModelArtifacts(REPO_ROOT, bundle.manifest.models);
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.unavailable, []);
});

test('a changed model source is detected by re-hashing through the artifact layer', async () => {
  const { bundle } = await buildReferenceEvidence();
  const dir = mkdtempSync(join(tmpdir(), 'totem-model-tamper-'));
  try {
    const original = readFileSync(join(REPO_ROOT, MODEL_FILES[0]), 'utf8');
    writeFileSync(join(dir, 'mmc.mjs'), original + '\n// tampered\n');
    const result = await verifyModelArtifacts(dir, [{ id: 'mmc.mjs', ref: bundle.manifest.models[0].ref }]);
    assert.equal(result.mismatches.length, 1);
    assert.equal(result.mismatches[0].id, 'mmc.mjs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identical inputs produce an identical manifest digest', async () => {
  const a = await buildReferenceEvidence();
  const b = await buildReferenceEvidence();
  assert.equal(a.bundle.manifestDigest, b.bundle.manifestDigest);
  assert.equal(a.bundle.manifestArtifact.digest, b.bundle.manifestArtifact.digest);
});

test('altering a reported result is detected', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  tampered.manifest.results.settlement.spentByToken['0x00'] = '0';
  const result = verifyBundle(tampered);
  assert.equal(result.valid, false);
  assert.ok(result.reasons.includes('MANIFEST_DIGEST_MISMATCH'));
  assert.ok(result.reasons.includes('MANIFEST_ARTIFACT_DIGEST_MISMATCH'));
});

test('pointing the artifact reference at different bytes is detected', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  tampered.manifestArtifact.digest = 'a'.repeat(64);
  const result = verifyBundle(tampered);
  assert.equal(result.valid, false);
  assert.ok(result.reasons.includes('MANIFEST_ARTIFACT_DIGEST_MISMATCH'));
  assert.ok(result.reasons.some((r) => r.startsWith('ACTIVITY_NOT_BOUND_TO_MANIFEST')));
});

test('altering a journal record is detected', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  tampered.entries[1].record.data.spentByToken = { '0x00': '0' };
  const result = verifyBundle(tampered);
  assert.equal(result.valid, false);
  assert.ok(result.reasons.includes('INTERVAL_DIGEST_MISMATCH'));
});

test('dropping a record is detected', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  tampered.entries.pop();
  const result = verifyBundle(tampered);
  assert.equal(result.valid, false);
  assert.ok(result.reasons.some((r) => r.startsWith('RECORD_COUNT') || r.startsWith('INTERVAL_DIGEST')));
});

/**
 * RFC-047 Amendment A: the Episode summary must agree with the activities it
 * covers. Sealing simulated records as `real` is refused at seal time, and a
 * forged summary (with a recomputed episode id) fails the verifier.
 */
test('synthetic records cannot be re-sealed as real', async () => {
  const { bundle: original } = await buildReferenceEvidence();

  const { createMemoryJournal } = await import('../../../packages/experience/dist/index.js');
  const journal = createMemoryJournal();
  for (const entry of original.entries) await journal.append(entry.record);
  const entryCount = original.entries.length;

  await assert.rejects(
    sealEpisode(journal, {
      journalId: JOURNAL_ID,
      sessionId: SESSION_ID,
      fromSeq: 1,
      toSeq: entryCount,
      controlOrigin: 'autonomous',
      environment: 'real',
      clockDomains: [{ id: 'experiment:virtual', kind: 'monotonic' }],
      sealedAt: 4,
    }),
    /contradicts its records/,
    'sealEpisode must refuse a real summary over synthetic records',
  );

  const genuine = await sealEpisode(journal, {
    journalId: JOURNAL_ID,
    sessionId: SESSION_ID,
    fromSeq: 1,
    toSeq: entryCount,
    controlOrigin: 'simulation',
    environment: 'simulated',
    clockDomains: [{ id: 'experiment:virtual', kind: 'monotonic' }],
    sealedAt: 4,
  });
  const forged = {
    ...genuine,
    environment: 'real',
    controlOrigin: 'autonomous',
  };
  forged.episodeId = computeEpisodeId(
    forged.sessionId,
    forged.journalId,
    forged.intervalDigest,
    forged.controlOrigin,
    forged.environment,
    forged.actorDisclosure,
  );
  const rebuiltEntries = await journal.read(1, entryCount);

  const sdkResult = verifyEpisodeEntries(JOURNAL_ID, rebuiltEntries, forged);
  assert.equal(sdkResult.valid, false);
  assert.ok(sdkResult.reasons.includes('ENVIRONMENT_CLASSIFICATION_MISMATCH'));
  assert.ok(sdkResult.reasons.includes('CONTROL_ORIGIN_CLASSIFICATION_MISMATCH'));

  const result = verifyBundle({
    ...original,
    entries: rebuiltEntries,
    episode: forged,
  });
  assert.equal(result.valid, false);
  assert.ok(result.reasons.includes('EPISODE_NOT_SYNTHETIC'));
  assert.ok(result.reasons.some((r) => r.startsWith('ACTIVITY_ENVIRONMENT_MISMATCH')));
});

// ── SIM-8 / SIM-9: portable evidence, containment, provenance ──────────────

test('SIM-9 the manifest commits to the complete executed implementation', async () => {
  const { bundle } = await buildReferenceEvidence();
  const ids = bundle.manifest.executedArtifacts.map((entry) => entry.id);
  for (const required of [
    'tests/experiment/lib/mmc.mjs',
    'tests/experiment/lib/erlang.mjs',
    'tests/experiment/lib/rng.mjs',
    'tests/experiment/lib/stats.mjs',
    'tests/experiment/lib/device.mjs',
    'tests/experiment/lib/harness.mjs',
    'tests/experiment/lib/sdk-native.mjs',
    'tests/experiment/queue/reference.mjs',
    ...BUILD_ENTRY_FILES,
    'packages/core-wasm/pkg-web/totemsdk_core_wasm.js',
    'packages/core-wasm/pkg-web/totemsdk_core_wasm_bg.wasm',
    'pnpm-lock.yaml',
  ]) {
    assert.ok(ids.includes(required), `executedArtifacts must include ${required}`);
  }
  for (const id of MODEL_FILES) {
    assert.ok(bundle.manifest.models.some((m) => m.id === id), `models must include ${id}`);
  }
  // The runnable transitive dependency closure is larger than the entry list.
  assert.ok(ids.length > BUILD_ENTRY_FILES.length);
  assert.ok(collectExecutedInputIds().length >= ids.length - MODEL_FILES.length);
  assert.equal(bundle.manifest.provenance.sourceRevision, bundle.manifest.sourceRevision);
  assert.ok(bundle.manifest.provenance.sourceRevision.length >= 7);
  assert.equal(typeof bundle.manifest.provenance.workingTreeDirty, 'boolean');
  assert.ok(Array.isArray(bundle.manifest.provenance.dirtyExecutedInputs));
  assert.ok(Array.isArray(bundle.manifest.provenance.staleDist));
  assert.equal(typeof bundle.manifest.dependencies['@totemsdk/act-core'], 'string');
  assert.equal(typeof bundle.manifest.dependencies['@totemsdk/decision'], 'string');
});

test('SIM-8 portable bundle verifies embedded bytes away from the repository', async () => {
  const { bundle } = await buildReferenceEvidence();
  assert.ok(Array.isArray(bundle.artifacts));
  assert.equal(bundle.artifacts.length, bundle.manifest.executedArtifacts.length);

  const missingRoot = join(tmpdir(), `totem-no-such-repo-${Date.now()}`);
  const models = await verifyModelArtifacts(missingRoot, bundle.manifest.models, bundle.artifacts);
  assert.deepEqual(models.mismatches, []);
  assert.deepEqual(models.unavailable, []);
  assert.deepEqual(models.rejected, []);

  const executed = await verifyExecutedArtifacts(missingRoot, bundle.manifest.executedArtifacts, bundle.artifacts);
  assert.deepEqual(executed.mismatches, []);
  assert.deepEqual(executed.unavailable, []);
  assert.deepEqual(executed.rejected, []);

  const assessment = classifyVerification({
    structural: verifyBundle(bundle),
    models,
    executed,
    manifest: bundle.manifest,
  });
  assert.equal(assessment.status, VERIFICATION_STATUS.VALID_COMPLETE);
  assert.equal(assessment.valid, true);
  assert.equal(assessment.complete, true);
});

test('SIM-8 missing embedded artifact content is incomplete, never valid', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  const index = tampered.artifacts.findIndex((a) => a.id === 'tests/experiment/lib/rng.mjs');
  assert.ok(index >= 0);
  tampered.artifacts.splice(index, 1);

  const structural = verifyBundle(tampered);
  assert.equal(structural.valid, true, 'structural commitment remains internally consistent');
  const models = await verifyModelArtifacts('/nonexistent', tampered.manifest.models, tampered.artifacts);
  const executed = await verifyExecutedArtifacts('/nonexistent', tampered.manifest.executedArtifacts, tampered.artifacts);
  assert.ok(models.unavailable.includes('tests/experiment/lib/rng.mjs'));
  assert.ok(executed.unavailable.includes('tests/experiment/lib/rng.mjs'));
  const assessment = classifyVerification({ structural, models, executed, manifest: tampered.manifest });
  assert.equal(assessment.status, VERIFICATION_STATUS.INCOMPLETE);
  assert.equal(assessment.valid, false);
  assert.equal(assessment.complete, false);
});

test('SIM-8 tampered embedded artifact bytes are detected', async () => {
  const { bundle } = await buildReferenceEvidence();
  const tampered = structuredClone(bundle);
  const art = tampered.artifacts.find((a) => a.id === 'tests/experiment/lib/rng.mjs');
  const replacement = art.bytes[0] === 'A' ? 'B' : 'A';
  art.bytes = replacement + art.bytes.slice(1);
  const structural = verifyBundle(tampered);
  assert.equal(structural.valid, false);
  assert.ok(structural.reasons.includes('ARTIFACT_DIGEST_MISMATCH@tests/experiment/lib/rng.mjs'));
});

test('SIM-8 a bundle without executed provenance is classified unauthenticated', () => {
  const assessment = classifyVerification({
    structural: { valid: true, reasons: [] },
    models: { mismatches: [], unavailable: [], rejected: [], verified: [] },
    executed: { mismatches: [], unavailable: [], rejected: [], verified: [] },
    manifest: { validation: { passed: true } },
  });
  assert.equal(assessment.status, VERIFICATION_STATUS.UNAUTHENTICATED);
  assert.equal(assessment.valid, false);
  assert.equal(assessment.authenticated, false);
});

test('SIM-8 artifact paths cannot escape the repository via traversal or symlinks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'totem-artifact-root-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'totem-artifact-outside-'));
  try {
    const outside = join(outsideDir, 'secret.txt');
    writeFileSync(outside, 'outside bytes\n');
    const { store, dispose } = createEvidenceArtifactStore();
    let ref;
    try {
      const receipt = await store.put('experiment:model', readFileSync(outside));
      ref = receipt.ref;
    } finally {
      dispose();
    }

    const traversal = await verifyModelArtifacts(root, [{ id: '../outside/secret.txt', ref }]);
    assert.equal(traversal.mismatches.length, 0);
    assert.ok(traversal.rejected.some((r) => r.reason === 'invalid-path'));
    assert.ok(traversal.unavailable.includes('../outside/secret.txt'));

    symlinkSync(outside, join(root, 'leak.txt'));
    const linked = await verifyModelArtifacts(root, [{ id: 'leak.txt', ref }]);
    assert.equal(linked.mismatches.length, 0);
    assert.ok(linked.rejected.some((r) => r.reason === 'symlink'));
    assert.ok(linked.unavailable.includes('leak.txt'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('SIM-10 manifest validation uses the same authoritative acceptance verdict', async () => {
  const { bundle, queue, acceptance } = await buildReferenceEvidence();
  assert.deepEqual(bundle.manifest.validation.acceptance, ACCEPTANCE);
  assert.deepEqual(bundle.manifest.validation.acceptanceVerdict, evaluateAcceptance(queue));
  assert.deepEqual(bundle.manifest.validation.acceptanceVerdict, acceptance);
  assert.equal(bundle.manifest.validation.passed, acceptance.passed);
  assert.deepEqual(
    Object.keys(acceptance.criteria).sort(),
    ['absZ', 'relativeErrorOfMeanWait', 'relativeHalfWidth'],
  );
});

test('SIM-9 packageBuildState detects stale dist output', () => {
  const root = mkdtempSync(join(tmpdir(), 'totem-build-state-'));
  try {
    const srcDir = join(root, 'packages', 'agent-policy', 'src');
    const distDir = join(root, 'packages', 'agent-policy', 'dist');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    const src = join(srcDir, 'index.ts');
    const dist = join(distDir, 'index.js');
    writeFileSync(src, 'export {};\n');
    writeFileSync(dist, 'export {};\n');
    const old = new Date(Date.now() - 60_000);
    const recent = new Date();
    utimesSync(src, old, old);
    utimesSync(dist, recent, recent);
    assert.deepEqual(packageBuildState(root, ['agent-policy']).staleDist, []);
    utimesSync(src, recent, recent);
    utimesSync(dist, old, old);
    assert.deepEqual(packageBuildState(root, ['agent-policy']).staleDist, ['agent-policy']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
