/**
 * Artifact plumbing for experiment evidence.
 *
 * Uses the SDK artifact layer directly — `ArtifactStore` over
 * `LocalFileBackend`, which hashes bytes with the SDK's sha3-256 and rejects
 * non-content-addressed refs. There is deliberately no `createHash` here: the
 * experiment must not own a second way to digest evidence.
 *
 * Note the two distinct commitments, matching the SDK's own pattern:
 *   - the **artifact ref** commits to exact canonical bytes (content address);
 *   - the **manifest digest** commits to the semantic structure
 *     (`hashCanonicalStrict`), independent of formatting.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalJsonStrict, hashCanonicalStrict } from '../../../packages/core/dist/index.js';
import { ArtifactStore, artifactRefId } from '../../../packages/storage/dist/artifacts/index.js';
import { LocalFileBackend } from '../../../packages/storage/dist/artifacts/backends/local-fs-backend.js';

export const MANIFEST_ARTIFACT_NAMESPACE = 'experiment:manifest';
export const MODEL_ARTIFACT_NAMESPACE = 'experiment:model';

export { artifactRefId };

/** A throwaway artifact store rooted in the OS temp directory. */
export function createEvidenceArtifactStore(root) {
  const dir = root ?? mkdtempSync(join(tmpdir(), 'totem-experiment-artifacts-'));
  const store = new ArtifactStore(new LocalFileBackend(dir));
  return { store, root: dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Canonical bytes for an object, using the SDK canonicaliser. */
export function canonicalBytes(value) {
  return new TextEncoder().encode(canonicalJsonStrict(value));
}

/**
 * The digest `ArtifactStore` assigns to `canonicalBytes(value)`.
 * `ArtifactStore` computes `sha3-256(bytes)`; `hashCanonicalStrict('', v)` is
 * the same construction with an empty domain prefix. The evidence suite pins
 * this equivalence against a real `ArtifactStore` put.
 */
export function canonicalArtifactDigest(value) {
  return hashCanonicalStrict('', value);
}

export async function putManifestArtifact(store, manifest) {
  return store.put(MANIFEST_ARTIFACT_NAMESPACE, canonicalBytes(manifest), {
    metadata: { owner: 'totem', kind: 'experiment-manifest' },
  });
}

export async function putModelArtifact(store, absolutePath) {
  return store.put(MODEL_ARTIFACT_NAMESPACE, readFileSync(absolutePath), {
    metadata: { owner: 'totem', kind: 'experiment-model' },
  });
}

/** Adapt an `ArtifactRef` to the Experience reference shape. */
export function experienceRefFor(ref) {
  return {
    owner: 'totem',
    namespace: ref.namespace,
    id: artifactRefId(ref),
    digest: ref.digest,
  };
}

/**
 * Re-hash the recorded model sources through the SDK artifact layer.
 * Returns mismatches and sources that are no longer present.
 */
export async function verifyModelArtifacts(repoRoot, models) {
  const { store, dispose } = createEvidenceArtifactStore();
  const mismatches = [];
  const unavailable = [];
  try {
    for (const model of models ?? []) {
      let bytes;
      try {
        bytes = readFileSync(join(repoRoot, model.id));
      } catch {
        unavailable.push(model.id);
        continue;
      }
      const receipt = await store.put(MODEL_ARTIFACT_NAMESPACE, bytes);
      if (receipt.ref.digest !== model.ref?.digest) {
        mismatches.push({ id: model.id, recorded: model.ref?.digest, actual: receipt.ref.digest });
      }
    }
  } finally {
    dispose();
  }
  return { mismatches, unavailable };
}
