/**
 * Episode sealing and verification (RFC-047 §9.2, §10, §13).
 *
 * The Episode is a stable commitment to a bounded interval of a Storage
 * Journal. Verification recomputes the commitment from the as-stored entries
 * and does not require ProofGraph.
 *
 * NOTE (Phase-1 caveat): the Journal may forward-migrate an entry on read. An
 * Episode commitment is defined over the *as-stored* representation, so a
 * verifier must read through a journal configured to preserve that form (or a
 * future raw-entry read). This is recorded for the conformance track.
 */

import { hashCanonicalStrict } from '@totemsdk/core';
import type { Journal, JournalEntry } from '@totemsdk/storage';

import type {
  ActorDisclosure,
  ClockDomain,
  ControlOrigin,
  EnvironmentMode,
  EpisodeCompleteness,
  ExperienceActivity,
  ExperienceEpisode,
} from './types.js';

export const EXPERIENCE_EPISODE_VERSION = 1;

/** Content digest of one journal entry's as-stored record. */
export function computeActivityDigest(entry: JournalEntry<ExperienceActivity>): string {
  return hashCanonicalStrict('totem.experience.journal-record.v1', {
    seq: entry.seq,
    version: entry.version,
    createdAt: entry.createdAt,
    activity: entry.record,
  });
}

/** Commitment to a bounded interval, binding the journal identity. */
export function computeIntervalDigest(
  journalId: string,
  entries: readonly JournalEntry<ExperienceActivity>[],
): string {
  return hashCanonicalStrict('totem.experience.episode-interval.v1', {
    journalId,
    entries: entries.map((entry) => ({
      seq: entry.seq,
      digest: computeActivityDigest(entry),
    })),
  });
}

export function computeEpisodeId(
  sessionId: string,
  journalId: string,
  intervalDigest: string,
  controlOrigin: ControlOrigin,
  environment: EnvironmentMode,
  actorDisclosure: ActorDisclosure,
): string {
  return (
    'totem:episode:' +
    hashCanonicalStrict('totem.experience.episode.v1', {
      sessionId,
      journalId,
      intervalDigest,
      controlOrigin,
      environment,
      actorDisclosure,
    })
  );
}

/**
 * Same-actor pseudonyms use this ActorRef namespace. A pseudonymous Episode may
 * carry these refs; a disclosed Episode must carry at least one non-pseudonym
 * actor.
 */
export const PSEUDONYM_NAMESPACE = 'pseudonym';

/**
 * Derive disclosure from the records: no refs is `none`, all refs are
 * pseudonyms is `pseudonymous`, otherwise `disclosed`.
 */
export function deriveActorDisclosure(
  entries: readonly JournalEntry<ExperienceActivity>[],
): ActorDisclosure {
  const refs = entries
    .map((entry) => entry.record.actorRef)
    .filter((ref): ref is NonNullable<typeof ref> => ref !== undefined);
  if (refs.length === 0) return 'none';
  if (refs.every((ref) => ref.namespace === PSEUDONYM_NAMESPACE)) return 'pseudonymous';
  return 'disclosed';
}

/**
 * RFC-047 §19/§26.3 (Amendment D): the Episode's environment is a summary of
 * the activities it covers, never an independent label. A synthetic interval
 * cannot be re-sealed as `real`.
 */
export function deriveEnvironment(
  entries: readonly JournalEntry<ExperienceActivity>[],
): EnvironmentMode {
  const modes = new Set(entries.map((entry) => entry.record.environment));
  if (modes.has('unknown')) return 'unknown';
  if (modes.size === 1) return [...modes][0]!;
  // Any mixture of real and simulated activity is a hybrid Episode. A mix that
  // includes hybrid is also hybrid.
  if (modes.has('hybrid') || (modes.has('real') && modes.has('simulated'))) return 'hybrid';
  return 'unknown';
}

/**
 * RFC-047 §19: control origin may change during an Episode. A single declared
 * origin is only valid when every covered activity agrees; otherwise the
 * Episode must say `mixed`.
 */
export function deriveControlOrigin(
  entries: readonly JournalEntry<ExperienceActivity>[],
): ControlOrigin {
  const origins = new Set(entries.map((entry) => entry.record.controlOrigin));
  if (origins.size === 1) return [...origins][0]!;
  return 'mixed';
}

export interface SealEpisodeInput {
  journalId: string;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  controlOrigin: ControlOrigin;
  environment: EnvironmentMode;
  clockDomains: ClockDomain[];
  completeness?: EpisodeCompleteness;
  /** Defaults from the records; pass `none` to assert no actor linkage. */
  actorDisclosure?: ActorDisclosure;
  sealedAt?: number;
}

export async function sealEpisode(
  journal: Journal<ExperienceActivity>,
  input: SealEpisodeInput,
): Promise<ExperienceEpisode> {
  if (!Number.isInteger(input.fromSeq) || input.fromSeq < 1) {
    throw new Error('fromSeq must be a positive integer');
  }
  if (!Number.isInteger(input.toSeq) || input.toSeq < input.fromSeq) {
    throw new Error('toSeq must be an integer >= fromSeq');
  }

  const entries = await journal.read(input.fromSeq, input.toSeq);
  if (entries.length === 0) {
    throw new Error('episode interval contains no journal entries');
  }

  // RFC-047 Amendment D: the Episode summary must agree with its records.
  // This is enforced at seal time and re-checked by the verifier.
  const derivedEnvironment = deriveEnvironment(entries);
  if (input.environment !== derivedEnvironment) {
    throw new Error(
      `episode environment '${input.environment}' contradicts its records ('${derivedEnvironment}')`,
    );
  }
  const derivedControlOrigin = deriveControlOrigin(entries);
  if (input.controlOrigin !== derivedControlOrigin) {
    throw new Error(
      `episode controlOrigin '${input.controlOrigin}' contradicts its records ('${derivedControlOrigin}')`,
    );
  }

  const intervalDigest = computeIntervalDigest(input.journalId, entries);
  const actorDisclosure = input.actorDisclosure ?? deriveActorDisclosure(entries);
  const episodeId = computeEpisodeId(
    input.sessionId,
    input.journalId,
    intervalDigest,
    input.controlOrigin,
    input.environment,
    actorDisclosure,
  );

  return {
    schema: 'totem:experience:episode/v1',
    episodeId,
    sessionId: input.sessionId,
    journalId: input.journalId,
    interval: {
      fromSeq: input.fromSeq,
      toSeq: input.toSeq,
      recordCount: entries.length,
      firstAt: entries[0]!.createdAt,
      lastAt: entries[entries.length - 1]!.createdAt,
    },
    intervalDigest,
    controlOrigin: input.controlOrigin,
    environment: input.environment,
    actorDisclosure,
    completeness: input.completeness ?? { complete: true, gaps: [] },
    clockDomains: input.clockDomains,
    sealedAt: input.sealedAt ?? Date.now(),
    version: EXPERIENCE_EPISODE_VERSION,
  };
}

export interface EpisodeVerification {
  valid: boolean;
  reasons: string[];
}

/** Verify from as-stored entries (used by portable evidence bundles). */
export function verifyEpisodeEntries(
  journalId: string,
  entries: readonly JournalEntry<ExperienceActivity>[],
  episode: ExperienceEpisode,
): EpisodeVerification {
  const reasons: string[] = [];

  if (episode.journalId !== journalId) reasons.push('JOURNAL_MISMATCH');
  if (entries.length !== episode.interval.recordCount) reasons.push('RECORD_COUNT_MISMATCH');

  // RFC-047 Amendment D: a commitment recomputed under the Episode's own
  // metadata is not enough. The metadata must match the covered records, so
  // synthetic activity cannot be re-sealed as real.
  if (episode.environment !== deriveEnvironment(entries)) {
    reasons.push('ENVIRONMENT_CLASSIFICATION_MISMATCH');
  }
  if (episode.controlOrigin !== deriveControlOrigin(entries)) {
    reasons.push('CONTROL_ORIGIN_CLASSIFICATION_MISMATCH');
  }

  const intervalDigest = computeIntervalDigest(journalId, entries);
  if (intervalDigest !== episode.intervalDigest) reasons.push('INTERVAL_DIGEST_MISMATCH');

  const episodeId = computeEpisodeId(
    episode.sessionId,
    episode.journalId,
    intervalDigest,
    episode.controlOrigin,
    episode.environment,
    episode.actorDisclosure,
  );
  if (episodeId !== episode.episodeId) reasons.push('EPISODE_ID_MISMATCH');

  if (episode.completeness.complete && episode.completeness.gaps.length > 0) {
    reasons.push('COMPLETENESS_CONTRADICTION');
  }

  const actorRefs = entries
    .map((entry) => entry.record.actorRef)
    .filter((ref): ref is NonNullable<typeof ref> => ref !== undefined);
  if (episode.actorDisclosure === 'none' && actorRefs.length > 0) {
    reasons.push('ACTOR_DISCLOSURE_CONTRADICTION');
  }
  if (episode.actorDisclosure === 'disclosed') {
    // `disclosed` is an entity linkage claim, not merely "some ref exists".
    if (!actorRefs.some((ref) => ref.namespace !== PSEUDONYM_NAMESPACE)) {
      reasons.push('ACTOR_DISCLOSURE_CONTRADICTION');
    }
  }
  if (episode.actorDisclosure === 'pseudonymous') {
    if (
      actorRefs.length === 0
      || !actorRefs.every((ref) => ref.namespace === PSEUDONYM_NAMESPACE)
    ) {
      reasons.push('ACTOR_DISCLOSURE_CONTRADICTION');
    }
  }

  return { valid: reasons.length === 0, reasons };
}

/** Verify an Episode against a live journal. */
export async function verifyEpisode(
  journal: Journal<ExperienceActivity>,
  journalId: string,
  episode: ExperienceEpisode,
): Promise<EpisodeVerification> {
  const entries = await journal.read(episode.interval.fromSeq, episode.interval.toSeq);
  return verifyEpisodeEntries(journalId, entries, episode);
}
