/**
 * Experience session composition (RFC-047 §8).
 *
 * A Session is the durable identity/context for a bounded recording; the
 * Episode commits to an interval inside it. Composition is deliberately thin:
 * the caller supplies the journal identity and physical clock domains, and this
 * module rejects malformed or duplicated domain ids before any activity is
 * recorded.
 */

import type { ClockDomain, ExperienceSession } from './types.js';

export interface CreateExperienceSessionInput {
  sessionId: string;
  journalId: string;
  /** Defaults to now. */
  startedAt?: number;
  clockDomains: readonly ClockDomain[];
  metadata?: Record<string, unknown>;
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
}

function assertSafeTime(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
}

export function createExperienceSession(
  input: CreateExperienceSessionInput,
): ExperienceSession {
  if (typeof input !== 'object' || input === null) {
    throw new Error('session input must be an object');
  }
  assertNonEmpty(input.sessionId, 'sessionId');
  assertNonEmpty(input.journalId, 'journalId');
  const startedAt = input.startedAt ?? Date.now();
  assertSafeTime(startedAt, 'startedAt');

  if (!Array.isArray(input.clockDomains) || input.clockDomains.length === 0) {
    throw new Error('clockDomains must contain at least one clock domain');
  }
  const ids = new Set<string>();
  for (const domain of input.clockDomains) {
    if (typeof domain !== 'object' || domain === null) {
      throw new Error('clockDomains entries must be objects');
    }
    assertNonEmpty(domain.id, 'clock domain id');
    if (ids.has(domain.id)) {
      throw new Error(`duplicate clock domain id: ${domain.id}`);
    }
    ids.add(domain.id);
  }

  return {
    sessionId: input.sessionId,
    journalId: input.journalId,
    startedAt,
    clockDomains: input.clockDomains.map((domain) => ({ ...domain })),
    ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
  };
}
