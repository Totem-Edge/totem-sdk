/**
 * Experiment evidence over existing Totem contracts.
 *
 * Nothing here is a new commitment system. The bundle composes:
 *   - `ArtifactStore` (`@totemsdk/storage/artifacts`) for content-addressed
 *     bytes — the manifest and the model sources;
 *   - the Storage Journal + Experience Episode (`@totemsdk/experience`) for
 *     ordered records and their provenance commitment;
 *   - `hashCanonicalStrict` (`@totemsdk/core`) for the semantic manifest digest.
 *
 * The manifest *shape* is experiment-local. It is not an SDK contract and is
 * not proposed as one.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashCanonicalStrict } from '../../../packages/core/dist/index.js';
import { createMemoryJournal, sealEpisode, verifyEpisodeEntries } from '../../../packages/experience/dist/index.js';

import { canonicalArtifactDigest, experienceRefFor } from './artifacts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..', '..', '..');

export const MANIFEST_SCHEMA = 'totem:experiment:manifest/v1';
export const BUNDLE_SCHEMA = 'totem:experiment:bundle/v1';
export const MANIFEST_DIGEST_DOMAIN = 'totem.experiment.manifest.v1';

/** Packages the experiment actually executes, so version drift is visible. */
const EXECUTED_PACKAGES = [
  'agent-policy',
  'edge',
  'authority',
  'proof',
  'identity',
  'core',
  'experience',
  'storage',
];

export function sourceRevision() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export function packageVersions() {
  const out = {};
  for (const short of EXECUTED_PACKAGES) {
    try {
      const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', short, 'package.json'), 'utf8'));
      out[manifest.name] = manifest.version;
    } catch {
      out[`@totemsdk/${short}`] = 'unavailable';
    }
  }
  return out;
}

export function executionEnvironment() {
  return {
    runtime: `node ${process.version}`,
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Assemble the manifest. Everything that could change a number is named here:
 * model, scenario, seeds, replication plan, environment and versions.
 *
 * `models` are `{ id, ref }` pairs whose `ref` came from `ArtifactStore.put`.
 */
export function buildManifest({
  experimentId,
  models,
  worldModel = {},
  scenario = {},
  randomness,
  replicationPlan,
  results,
  validation,
  limitations,
  extra = {},
}) {
  const manifest = {
    schema: MANIFEST_SCHEMA,
    experimentId,
    sourceRevision: sourceRevision(),
    executionEnvironment: executionEnvironment(),
    dependencies: packageVersions(),
    models,
    worldModel,
    scenario,
    randomness,
    replicationPlan,
    results,
    validation,
    limitations,
    ...extra,
  };
  return { manifest, digest: hashCanonicalStrict(MANIFEST_DIGEST_DOMAIN, manifest) };
}

/**
 * Record experiment activity into a real Storage Journal and seal an Episode.
 *
 * Every activity carries the manifest artifact reference, so the Episode's
 * interval digest commits to the exact manifest bytes as well as the records.
 * `environment` and `controlOrigin` are set explicitly; nothing is inferred.
 */
export async function sealExperimentEpisode({
  journalId,
  sessionId,
  manifestRef,
  activities,
  sealedAt,
  environment = 'simulated',
  controlOrigin = 'simulation',
}) {
  const journal = createMemoryJournal();
  const manifestExperienceRef = experienceRefFor(manifestRef);

  const recorded = [];
  for (const activity of activities) {
    recorded.push(
      await journal.append({
        kind: activity.kind,
        clock: { clockDomainId: 'experiment:virtual', at: activity.at },
        controlOrigin,
        environment,
        refs: [manifestExperienceRef, ...(activity.refs ?? [])],
        data: activity.data ?? {},
      }),
    );
  }

  const episode = await sealEpisode(journal, {
    journalId,
    sessionId,
    fromSeq: 1,
    toSeq: recorded.length,
    controlOrigin,
    environment,
    clockDomains: [{ id: 'experiment:virtual', kind: 'monotonic' }],
    sealedAt: sealedAt ?? 0,
  });

  const entries = await journal.read(1, recorded.length);
  return { journal, entries, episode, manifestExperienceRef };
}

/**
 * Verify the commitment layer. Byte-level model verification is separate
 * (`verifyModelArtifacts`) because it needs the sources.
 *
 * On top of the SDK's own checks this asserts the provenance invariant the SDK
 * does not: every activity's declared environment/control origin must agree
 * with the Episode that covers it, and every record must bind the manifest
 * artifact. Without the first, synthetic records can be re-sealed under a
 * `real` Episode and still verify.
 */
export function verifyBundle(bundle) {
  const reasons = [];

  if (bundle?.schema !== BUNDLE_SCHEMA) reasons.push('BUNDLE_SCHEMA_MISMATCH');
  if (bundle?.manifest?.schema !== MANIFEST_SCHEMA) reasons.push('MANIFEST_SCHEMA_MISMATCH');

  const recomputed = hashCanonicalStrict(MANIFEST_DIGEST_DOMAIN, bundle?.manifest ?? {});
  if (recomputed !== bundle?.manifestDigest) reasons.push('MANIFEST_DIGEST_MISMATCH');

  const manifestRef = bundle?.manifestArtifact;
  if (!manifestRef || manifestRef.algorithm !== 'sha3-256' || typeof manifestRef.digest !== 'string') {
    reasons.push('MANIFEST_ARTIFACT_MISSING');
  } else if (canonicalArtifactDigest(bundle.manifest) !== manifestRef.digest) {
    reasons.push('MANIFEST_ARTIFACT_DIGEST_MISMATCH');
  }

  const episode = bundle?.episode;
  const entries = bundle?.entries ?? [];
  if (!episode) {
    reasons.push('EPISODE_MISSING');
    return { valid: false, reasons };
  }

  const sdk = verifyEpisodeEntries(episode.journalId, entries, episode);
  reasons.push(...sdk.reasons);

  if (episode.environment !== 'simulated' && episode.environment !== 'hybrid') {
    reasons.push('EPISODE_NOT_SYNTHETIC');
  }
  if (episode.controlOrigin !== 'simulation' && episode.controlOrigin !== 'mixed') {
    reasons.push('EPISODE_CONTROL_ORIGIN_MISMATCH');
  }
  for (const entry of entries) {
    if (entry.record?.environment !== episode.environment) reasons.push(`ACTIVITY_ENVIRONMENT_MISMATCH@${entry.seq}`);
    if (entry.record?.controlOrigin !== episode.controlOrigin) reasons.push(`ACTIVITY_CONTROL_ORIGIN_MISMATCH@${entry.seq}`);

    const boundToManifest = (entry.record?.refs ?? []).some(
      (r) => r.namespace === manifestRef?.namespace && r.digest === manifestRef?.digest,
    );
    if (!boundToManifest) reasons.push(`ACTIVITY_NOT_BOUND_TO_MANIFEST@${entry.seq}`);
  }

  return { valid: reasons.length === 0, reasons };
}

export function buildBundle({ manifest, manifestDigest, manifestArtifact, entries, episode }) {
  return { schema: BUNDLE_SCHEMA, manifest, manifestDigest, manifestArtifact, entries, episode };
}
