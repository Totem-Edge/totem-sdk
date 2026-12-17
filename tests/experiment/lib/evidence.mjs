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
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashCanonicalStrict, sha3_256, toHex } from '../../../packages/core/dist/index.js';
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
  'act-core',
  'decision',
  'core-wasm',
];

/** Packages whose TypeScript `src` builds a `dist` entry used by the experiment. */
const BUILT_PACKAGES = [
  'agent-policy',
  'edge',
  'authority',
  'proof',
  'identity',
  'core',
  'experience',
  'storage',
  'act-core',
  'decision',
];

export const VERIFICATION_STATUS = {
  VALID_COMPLETE: 'valid-and-complete',
  INCOMPLETE: 'valid-but-incomplete',
  UNAUTHENTICATED: 'unauthenticated',
  INVALID: 'invalid',
};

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

function gitOutput(args, cwd = REPO_ROOT) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

function porcelainPaths(output) {
  if (!output) return [];
  const out = [];
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) continue;
    // Porcelain v1: XY<space>path (paths with spaces retained after the 3rd char).
    const path = line.slice(3).trim();
    if (path.length > 0) out.push(path);
  }
  return out.sort();
}

export function gitWorkingTreeState(repoRoot, paths = undefined) {
  const args = ['status', '--porcelain'];
  if (paths && paths.length > 0) args.push('--', ...paths);
  const output = gitOutput(args, repoRoot);
  if (output === undefined) return { available: false, dirty: false, paths: [] };
  const dirtyPaths = porcelainPaths(output);
  return { available: true, dirty: dirtyPaths.length > 0, paths: dirtyPaths };
}

function latestMtimeMs(dir, extensions) {
  let latest = 0;
  let count = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
        try {
          const mtime = statSync(full).mtimeMs;
          if (mtime > latest) latest = mtime;
          count += 1;
        } catch {
          /* ignore disappearing file */
        }
      }
    }
  };
  walk(dir);
  return count > 0 ? latest : undefined;
}

/**
 * SIM-9: detect stale built dist output by comparing package source mtimes with
 * the built entry file. Timestamps are used only to make the boolean decision;
 * they are never embedded in the manifest (which must stay deterministic).
 */
export function packageBuildState(repoRoot, packages = BUILT_PACKAGES) {
  const staleDist = [];
  const missingDist = [];
  for (const short of packages) {
    const srcDir = join(repoRoot, 'packages', short, 'src');
    const distEntry = join(repoRoot, 'packages', short, 'dist', 'index.js');
    if (!existsSync(distEntry)) {
      missingDist.push(short);
      continue;
    }
    const latestSrc = latestMtimeMs(srcDir, ['.ts']);
    if (latestSrc === undefined) continue;
    let distMtime;
    try {
      distMtime = statSync(distEntry).mtimeMs;
    } catch {
      missingDist.push(short);
      continue;
    }
    if (latestSrc > distMtime) staleDist.push(short);
  }
  return { staleDist: staleDist.sort(), missingDist: missingDist.sort() };
}

/**
 * Execution provenance record (SIM-9). Captures source revision, worktree
 * cleanliness for executed inputs/packages and dist freshness without leaking
 * non-deterministic absolute paths or timestamps into the manifest.
 */
export function collectExecutionProvenance({ repoRoot = REPO_ROOT, executedIds = [] } = {}) {
  const worktree = gitWorkingTreeState(repoRoot);
  const dirtyInputs = executedIds.length > 0
    ? gitWorkingTreeState(repoRoot, executedIds).paths
    : [];
  const dirtySourcePackages = [];
  for (const short of BUILT_PACKAGES) {
    const state = gitWorkingTreeState(repoRoot, [
      `packages/${short}/src`,
      `packages/${short}/package.json`,
    ]);
    if (state.dirty) dirtySourcePackages.push(short);
  }
  const build = packageBuildState(repoRoot);
  return {
    sourceRevision: sourceRevision(),
    workingTreeDirty: worktree.dirty,
    dirtyExecutedInputs: dirtyInputs,
    dirtySourcePackages: dirtySourcePackages.sort(),
    staleDist: build.staleDist,
    missingDist: build.missingDist,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Collect the transitive relative-import closure of built JS entry files, so
 * executed-artifact provenance covers every module the runtime imports.
 */
export function collectTransitiveJsInputs(repoRoot, seeds) {
  const seen = new Set();
  const importPattern = /(?:from\s*|import\s*\(|export\s+\*\s+from\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  const walk = (absolutePath) => {
    const rel = relative(repoRoot, absolutePath).split('\\').join('/');
    if (seen.has(rel)) return;
    seen.add(rel);
    let source;
    try {
      source = readFileSync(absolutePath, 'utf8');
    } catch {
      return;
    }
    let match;
    while ((match = importPattern.exec(source)) !== null) {
      let target = resolve(dirname(absolutePath), match[1]);
      if (!existsSync(target)) {
        if (existsSync(`${target}.js`)) target = `${target}.js`;
        else if (existsSync(join(target, 'index.js'))) target = join(target, 'index.js');
        else continue;
      }
      let stat;
      try {
        stat = statSync(target);
      } catch {
        continue;
      }
      if (stat.isFile()) walk(target);
    }
  };
  for (const seed of seeds) walk(resolve(repoRoot, seed));
  return [...seen].sort();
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
  executedArtifacts = [],
  provenance,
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
    executedArtifacts,
    ...(provenance !== undefined ? { provenance } : {}),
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

/** True when a manifest commits to the executed implementation and build state. */
export function hasExecutionProvenance(manifest) {
  return Boolean(
    manifest
    && Array.isArray(manifest.executedArtifacts)
    && manifest.executedArtifacts.length > 0
    && manifest.provenance
    && typeof manifest.provenance === 'object'
    && typeof manifest.provenance.sourceRevision === 'string'
    && manifest.provenance.sourceRevision.length > 0
    && manifest.provenance.sourceRevision !== 'unknown',
  );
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

  // SIM-8: when portable artifact bytes are embedded, every manifest model
  // and executed-artifact entry must have matching content-addressed bytes.
  if (bundle && Object.prototype.hasOwnProperty.call(bundle, 'artifacts')) {
    if (!Array.isArray(bundle.artifacts)) {
      reasons.push('ARTIFACTS_MALFORMED');
    } else {
      const byKey = new Map();
      for (const art of bundle.artifacts) {
        const id = art?.id;
        const ref = art?.ref;
        if (
          typeof id !== 'string'
          || id.length === 0
          || !ref
          || ref.algorithm !== 'sha3-256'
          || typeof ref.digest !== 'string'
          || !/^[0-9a-f]{64}$/.test(ref.digest)
          || typeof art?.bytes !== 'string'
          || art.bytes.length === 0
          || !/^[A-Za-z0-9+/]*={0,2}$/.test(art.bytes)
        ) {
          reasons.push(`ARTIFACT_MALFORMED@${typeof id === 'string' ? id : '<unknown>'}`);
          continue;
        }
        const key = `${id}\0${ref.digest}`;
        if (byKey.has(key)) {
          reasons.push(`ARTIFACT_DUPLICATE@${id}`);
          continue;
        }
        byKey.set(key, art);
        const bytes = Buffer.from(art.bytes, 'base64');
        const digest = toHex(sha3_256(new Uint8Array(bytes)));
        if (digest !== ref.digest) {
          reasons.push(`ARTIFACT_DIGEST_MISMATCH@${id}`);
        }
      }
      // Missing entries are intentionally left to asynchronous content
      // verification so the result is classified as internally consistent but
      // incomplete, never as a complete successful verification.
    }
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

/**
 * Combine structural verification with artifact-content verification into the
 * four SIM-8 outcomes:
 *   - valid-and-complete: structural OK, all referenced bytes match, provenance bound;
 *   - valid-but-incomplete: internally consistent but referenced content is missing;
 *   - unauthenticated: self-consistent but no complete executed-artifact provenance;
 *   - invalid: structural/digest/path/ref/validation failure.
 */
export function classifyVerification({ structural, models, executed, manifest }) {
  const modelResult = models ?? { mismatches: [], unavailable: [], rejected: [], verified: [] };
  const execResult = executed ?? { mismatches: [], unavailable: [], rejected: [], verified: [] };
  const mismatches = [...(modelResult.mismatches ?? []), ...(execResult.mismatches ?? [])];
  const rejected = [...(modelResult.rejected ?? []), ...(execResult.rejected ?? [])];
  const unavailable = [
    ...(modelResult.unavailable ?? []),
    ...(execResult.unavailable ?? []),
  ];
  const structuralValid = Boolean(structural?.valid);
  const validationFailed = manifest?.validation?.passed === false;

  let status;
  if (!structuralValid || validationFailed || mismatches.length > 0 || rejected.length > 0) {
    status = VERIFICATION_STATUS.INVALID;
  } else if (unavailable.length > 0) {
    status = VERIFICATION_STATUS.INCOMPLETE;
  } else if (!hasExecutionProvenance(manifest)) {
    status = VERIFICATION_STATUS.UNAUTHENTICATED;
  } else {
    status = VERIFICATION_STATUS.VALID_COMPLETE;
  }

  return {
    status,
    valid: status === VERIFICATION_STATUS.VALID_COMPLETE,
    complete: status === VERIFICATION_STATUS.VALID_COMPLETE,
    authenticated: status !== VERIFICATION_STATUS.UNAUTHENTICATED && status !== VERIFICATION_STATUS.INVALID,
    structuralValid,
    mismatches,
    rejected,
    unavailable,
  };
}

export function buildBundle({ manifest, manifestDigest, manifestArtifact, entries, episode, artifacts }) {
  return {
    schema: BUNDLE_SCHEMA,
    manifest,
    manifestDigest,
    manifestArtifact,
    ...(artifacts !== undefined ? { artifacts } : {}),
    entries,
    episode,
  };
}
