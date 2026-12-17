/**
 * Artifact plumbing for experiment evidence.
 *
 * Uses the SDK artifact layer directly — `ArtifactStore` over a backend that
 * hashes bytes with the SDK's sha3-256 and rejects non-content-addressed refs.
 * There is deliberately no `createHash` here: the experiment must not own a
 * second way to digest evidence.
 *
 * Note the two distinct commitments, matching the SDK's own pattern:
 *   - the **artifact ref** commits to exact canonical bytes (content address);
 *   - the **manifest digest** commits to the semantic structure
 *     (`hashCanonicalStrict`), independent of formatting.
 */

import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { canonicalJsonStrict, hashCanonicalStrict } from '../../../packages/core/dist/index.js';
import { ArtifactStore, artifactRefId } from '../../../packages/storage/dist/artifacts/index.js';
import { LocalFileBackend } from '../../../packages/storage/dist/artifacts/backends/local-fs-backend.js';

export const MANIFEST_ARTIFACT_NAMESPACE = 'experiment:manifest';
export const MODEL_ARTIFACT_NAMESPACE = 'experiment:model';
export const INPUT_ARTIFACT_NAMESPACE = 'experiment:input';

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export { artifactRefId };

/** A throwaway artifact store rooted in the OS temp directory. */
export function createEvidenceArtifactStore(root) {
  const dir = root ?? mkdtempSync(join(tmpdir(), 'totem-experiment-artifacts-'));
  const store = new ArtifactStore(new LocalFileBackend(dir));
  return { store, root: dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Fast in-memory backend for content-addressed evidence verification. */
function createMemoryBackend() {
  const bytesByKey = new Map();
  return {
    capabilities: {
      writable: true,
      deletable: true,
      acknowledge: 'volatile',
      atomic: true,
      retention: 'none',
      offlineReadable: true,
    },
    async put(ref, bytes) {
      bytesByKey.set(artifactRefId(ref), new Uint8Array(bytes));
      return { ref, size: bytes.byteLength, acknowledge: 'volatile' };
    },
    async get(ref) {
      const found = bytesByKey.get(artifactRefId(ref));
      return found ? { status: 'ok', bytes: found } : { status: 'not-found' };
    },
    async delete(ref) {
      bytesByKey.delete(artifactRefId(ref));
    },
  };
}

/** ArtifactStore over an in-memory backend (no fsync overhead for hashing). */
export function createMemoryEvidenceArtifactStore() {
  return new ArtifactStore(createMemoryBackend());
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

export async function putExecutionArtifact(store, absolutePath, namespace = INPUT_ARTIFACT_NAMESPACE) {
  return store.put(namespace, readFileSync(absolutePath), {
    metadata: { owner: 'totem', kind: 'experiment-execution-input' },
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

/** Base64-encode artifact bytes for a portable bundle. */
export function encodeArtifactBytes(bytes) {
  return Buffer.from(bytes).toString('base64');
}

/** Validate an artifact id as a clean repository-relative path. */
export function isSafeArtifactId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.includes('\0')) return false;
  if (isAbsolute(id) || id.startsWith('/') || id.startsWith('\\')) return false;
  const parts = id.split(/[\\/]/);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  return true;
}

export function isValidArtifactRef(ref) {
  return Boolean(
    ref
    && typeof ref.namespace === 'string'
    && ref.namespace.length > 0
    && ref.algorithm === 'sha3-256'
    && typeof ref.digest === 'string'
    && DIGEST_PATTERN.test(ref.digest),
  );
}

/**
 * Resolve an artifact path inside a repository root, rejecting traversal and
 * symbolic links (SIM-8). Returns `{ ok, path }` or `{ ok:false, reason }`.
 */
export function resolveContainedArtifactPath(repoRoot, id) {
  if (!isSafeArtifactId(id)) return { ok: false, reason: 'invalid-path' };
  let root;
  try {
    root = realpathSync(repoRoot);
  } catch {
    return { ok: false, reason: 'root-unavailable' };
  }
  const candidate = resolve(root, id);
  const rel = relative(root, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: 'path-escape' };
  }
  // Reject symlinks anywhere along the path, even if the target stays inside.
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  }
  let real;
  try {
    real = realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  const realRel = relative(root, real);
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    return { ok: false, reason: 'symlink-escape' };
  }
  try {
    if (!lstatSync(real).isFile()) return { ok: false, reason: 'not-a-file' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true, path: real };
}

function embeddedMapFor(embedded) {
  const map = new Map();
  if (!Array.isArray(embedded)) return map;
  for (const art of embedded) {
    if (art && typeof art.id === 'string') {
      const key = `${art.id}\0${art.ref?.digest ?? ''}`;
      map.set(key, art);
    }
  }
  return map;
}

/**
 * Re-hash artifact contents through the SDK artifact layer.
 *
 * Content comes from `embedded` (portable bundle entries) when supplied;
 * otherwise from files inside `repoRoot` with traversal/symlink containment.
 * Returns mismatches (digest changed), unavailable (content missing) and
 * rejected (malformed ref/path or containment violation). Rejected ids are
 * also listed in `unavailable` because they cannot be verified.
 */
export async function verifyArtifactEntries(entries, {
  repoRoot,
  embedded = undefined,
  namespace = MODEL_ARTIFACT_NAMESPACE,
} = {}) {
  const store = createMemoryEvidenceArtifactStore();
  const mismatches = [];
  const unavailable = [];
  const rejected = [];
  const verified = [];
  const byId = embeddedMapFor(embedded);
  const useEmbedded = Array.isArray(embedded);

  const rejectEntry = (id, reason) => {
    rejected.push({ id: typeof id === 'string' ? id : String(id ?? ''), reason });
    if (typeof id === 'string') unavailable.push(id);
  };

  if (!Array.isArray(entries)) {
    return { mismatches, unavailable, rejected: [{ id: '<entries>', reason: 'not-an-array' }], verified };
  }

  for (const entry of entries) {
    const id = entry?.id;
    if (!entry || typeof entry !== 'object' || typeof id !== 'string' || id.length === 0) {
      rejectEntry(id, 'invalid-entry');
      continue;
    }
    if (!isSafeArtifactId(id)) {
      rejectEntry(id, 'invalid-path');
      continue;
    }
    if (!isValidArtifactRef(entry.ref)) {
      rejectEntry(id, 'invalid-ref');
      continue;
    }

    let bytes;
    let source;
    if (useEmbedded) {
      const art = byId.get(`${id}\0${entry.ref.digest}`);
      if (!art) {
        unavailable.push(id);
        continue;
      }
      if (typeof art.bytes !== 'string' || art.bytes.length === 0 || !BASE64_PATTERN.test(art.bytes)) {
        rejectEntry(id, 'invalid-embedded-bytes');
        continue;
      }
      if (art.ref?.namespace !== entry.ref.namespace || art.ref?.algorithm !== 'sha3-256') {
        rejectEntry(id, 'attached-ref-mismatch');
        continue;
      }
      bytes = Buffer.from(art.bytes, 'base64');
      source = 'embedded';
    } else {
      const contained = resolveContainedArtifactPath(repoRoot, id);
      if (!contained.ok) {
        if (contained.reason === 'unavailable') {
          unavailable.push(id);
        } else {
          rejectEntry(id, contained.reason);
        }
        continue;
      }
      try {
        bytes = readFileSync(contained.path);
      } catch {
        unavailable.push(id);
        continue;
      }
      source = 'repository';
    }

    const receipt = await store.put(entry.ref.namespace || namespace, bytes);
    if (receipt.ref.digest !== entry.ref.digest) {
      mismatches.push({ id, recorded: entry.ref.digest, actual: receipt.ref.digest, source });
    } else {
      verified.push({ id, digest: receipt.ref.digest, source });
    }
  }
  return { mismatches, unavailable, rejected, verified };
}

/** Re-hash recorded model sources (repository fallback or embedded bytes). */
export async function verifyModelArtifacts(repoRoot, models, embedded = undefined) {
  return verifyArtifactEntries(models, {
    repoRoot,
    embedded,
    namespace: MODEL_ARTIFACT_NAMESPACE,
  });
}

/** Re-hash complete executed-artifact provenance entries. */
export async function verifyExecutedArtifacts(repoRoot, executedArtifacts, embedded = undefined) {
  return verifyArtifactEntries(executedArtifacts ?? [], {
    repoRoot,
    embedded,
    namespace: INPUT_ARTIFACT_NAMESPACE,
  });
}
