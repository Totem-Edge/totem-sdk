/**
 * Phase 3 — experiment evidence and provenance.
 *
 * The bundle is composed from existing contracts: the SDK `ArtifactStore` for
 * content-addressed bytes, a Storage Journal, an Experience Episode commitment
 * and the canonical hash. This suite proves the composition verifies, that
 * tampering is detected, and that synthetic provenance cannot be relabelled.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  computeEpisodeId,
  sealEpisode,
  verifyEpisodeEntries,
} from '../../../packages/experience/dist/index.js';
import { RNG_ALGORITHM } from '../lib/rng.mjs';
import { PLAN } from '../queue/reference.mjs';
import { BUNDLE_SCHEMA, verifyBundle } from '../lib/evidence.mjs';
import { REPO_ROOT } from '../lib/evidence.mjs';
import {
  canonicalArtifactDigest,
  canonicalBytes,
  createEvidenceArtifactStore,
  verifyModelArtifacts,
} from '../lib/artifacts.mjs';
import { JOURNAL_ID, MODEL_FILES, SESSION_ID, buildReferenceEvidence } from '../lib/reference-experiment.mjs';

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
