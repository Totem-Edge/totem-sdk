/**
 * Shared mandate usage-limit arithmetic for run-state and grant-usage stores.
 *
 * A mandate ceiling applies to committed + outstanding reserved + outcome-
 * unknown usage in the window containing `now`; only aborted rows release
 * capacity. Keeping this calculation in one place prevents the memory and
 * SQLite authorities from drifting.
 */

import type { UsageLimit } from '@totemsdk/authority';

/**
 * Thrown by `authorizeAndReserve` when the requested delta would exceed the
 * supplied mandate usage limit. The check and the reservation happen in one
 * critical section (AUD-020), so concurrent callers cannot each observe the
 * same remaining budget.
 */
export class GrantUsageLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrantUsageLimitExceededError';
  }
}

export type UsageEntryStatus = 'reserved' | 'committed' | 'aborted' | 'unknown';

export interface UsageLimitEntry {
  count: number;
  amount?: string;
  status: UsageEntryStatus;
  reservedAt: number;
}

/** Sum committed + reserved + unknown usage in the window containing `now`. */
export function sumUsageEntries(
  entries: ReadonlyArray<UsageLimitEntry>,
  now: number,
  windowMs?: number,
): { count: number; amount: bigint } {
  let windowStart: number | undefined;
  let windowEnd: number | undefined;
  if (windowMs !== undefined && windowMs > 0) {
    windowStart = Math.floor(now / windowMs) * windowMs;
    windowEnd = windowStart + windowMs;
  }
  let count = 0;
  let amount = 0n;
  for (const entry of entries) {
    if (entry.status !== 'committed' && entry.status !== 'reserved' && entry.status !== 'unknown') continue;
    if (windowStart !== undefined && windowEnd !== undefined) {
      if (entry.reservedAt < windowStart || entry.reservedAt >= windowEnd) continue;
    }
    count += entry.count;
    if (entry.amount !== undefined) amount += BigInt(entry.amount);
  }
  return { count, amount };
}

export function assertUsageWithinLimit(
  mandateId: string,
  entries: ReadonlyArray<UsageLimitEntry>,
  delta: { count: number; amount?: string },
  limit: UsageLimit,
  now: number,
): void {
  const current = sumUsageEntries(entries, now, limit.windowMs);
  if (limit.maxCount !== undefined && current.count + delta.count > limit.maxCount) {
    throw new GrantUsageLimitExceededError(
      `grant usage limit exceeded for mandate ${mandateId}: count ${current.count} + ${delta.count} > maxCount ${limit.maxCount}`,
    );
  }
  if (limit.maxTotal !== undefined) {
    const proposed = delta.amount !== undefined ? BigInt(delta.amount) : 0n;
    if (current.amount + proposed > BigInt(limit.maxTotal)) {
      throw new GrantUsageLimitExceededError(
        `grant usage limit exceeded for mandate ${mandateId}: amount ${current.amount} + ${proposed} > maxTotal ${limit.maxTotal}`,
      );
    }
  }
}
