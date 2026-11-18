/**
 * agent-policy/settlement-journal.ts — append-only settlement evidence.
 *
 * RFC-022 Amendment A §4/A12/A13: a settlement must be recoverable after a
 * crash by *replay*, not by reconstructing intent from mutable rows. This module
 * records settlement intent and outcome in the shared `@totemsdk/storage`
 * Journal (append-only, CAS-sequenced, `recover()`-able), then relies on the
 * existing `settlementId` idempotence in the stores to make replay safe.
 *
 * Ordering is journal-first:
 *
 *   1. append `intent`            (durable statement of what we are about to do)
 *   2. settle in the domain store (atomic; idempotent by settlementId)
 *   3. append `applied`/`failed`  (durable outcome)
 *
 * A crash between 1 and 2 is recovered by replaying the intent. A crash between
 * 2 and 3 is recovered because settling the same `settlementId` again returns
 * the persisted receipt rather than charging twice.
 *
 * Cross-store atomicity is deliberately NOT claimed: the journal and the domain
 * store are separate durable systems. Correctness comes from replay + idempotence,
 * which RFC-022A §4 requires.
 */
import { createJournal, type Journal, type JournalEntry } from '@totemsdk/storage';
import type { SettlementInstructionV1 } from './settlement.js';

export const SETTLEMENT_EVENT_SCHEMA = 'totem:agent-policy:settlement-event/v1' as const;

export type SettlementEventKind = 'intent' | 'applied' | 'failed' | 'abandoned';

export interface SettlementJournalEventV1 {
  schema: typeof SETTLEMENT_EVENT_SCHEMA;
  event: SettlementEventKind;
  settlementId: string;
  reservationId: string;
  instruction: SettlementInstructionV1;
  /** Persisted receipt on `applied`; the store's receipt shape. */
  receipt?: unknown;
  /** Human-readable cause for `failed` / `abandoned`. */
  reason?: string;
  at: number;
}

/**
 * Minimal port over any settlement-capable store. Both `RunStateStore` and
 * `GrantUsageStore` adapt to it; the journal never needs the wider interfaces.
 */
export interface SettlementSettler {
  settleReservation(instruction: SettlementInstructionV1): Promise<unknown>;
}

export interface SettlementRecoveryReport {
  /** Intents settled during recovery. */
  replayed: string[];
  /** Intents whose reservation no longer exists (crash before reserve). */
  abandoned: string[];
  /** Intents that could not be settled (conflict or rejected). */
  failed: string[];
}

export interface SettlementJournal {
  recordIntent(instruction: SettlementInstructionV1, at: number): Promise<JournalEntry<SettlementJournalEventV1>>;
  recordOutcome(
    instruction: SettlementInstructionV1,
    event: SettlementEventKind,
    at: number,
    detail?: { receipt?: unknown; reason?: string },
  ): Promise<JournalEntry<SettlementJournalEventV1>>;
  /** Replay every intent that has no recorded outcome. */
  recover(settler: SettlementSettler, now: number): Promise<SettlementRecoveryReport>;
  /** Full ordered history (test/inspection aid). */
  entries(): Promise<JournalEntry<SettlementJournalEventV1>[]>;
}

function isMissingReservation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /reservation .* not found/i.test(msg);
}

export function createSettlementJournal(
  adapter: Parameters<typeof createJournal<SettlementJournalEventV1>>[0],
  options: Parameters<typeof createJournal<SettlementJournalEventV1>>[1] = {},
): SettlementJournal {
  const journal: Journal<SettlementJournalEventV1> = createJournal<SettlementJournalEventV1>(adapter, options);

  function record(
    instruction: SettlementInstructionV1,
    event: SettlementEventKind,
    at: number,
    detail: { receipt?: unknown; reason?: string } = {},
  ) {
    return journal.append({
      schema: SETTLEMENT_EVENT_SCHEMA,
      event,
      settlementId: instruction.settlementId,
      reservationId: instruction.reservationId,
      instruction,
      ...(detail.receipt !== undefined ? { receipt: detail.receipt } : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
      at,
    });
  }

  return {
    recordIntent: (instruction, at) => record(instruction, 'intent', at),
    recordOutcome: (instruction, event, at, detail) => record(instruction, event, at, detail),

    async entries() {
      return journal.read();
    },

    async recover(settler, now) {
      const entries = await journal.read();
      const report: SettlementRecoveryReport = { replayed: [], abandoned: [], failed: [] };

      // Last outcome per settlement id; intents without an outcome are replayed.
      const settled = new Set<string>();
      const intents = new Map<string, SettlementInstructionV1>();
      for (const entry of entries) {
        const ev = entry.record;
        if (ev.event === 'intent') {
          if (!intents.has(ev.settlementId)) intents.set(ev.settlementId, ev.instruction);
        } else {
          settled.add(ev.settlementId);
        }
      }

      for (const [settlementId, instruction] of intents) {
        if (settled.has(settlementId)) continue;
        try {
          const receipt = await settler.settleReservation(instruction);
          await record(instruction, 'applied', now, { receipt });
          report.replayed.push(settlementId);
        } catch (err) {
          if (isMissingReservation(err)) {
            await record(instruction, 'abandoned', now, {
              reason: err instanceof Error ? err.message : String(err),
            });
            report.abandoned.push(settlementId);
          } else {
            await record(instruction, 'failed', now, {
              reason: err instanceof Error ? err.message : String(err),
            });
            report.failed.push(settlementId);
          }
        }
      }

      return report;
    },
  };
}

/**
 * Journal-first settlement. Prefer this over calling `settleReservation`
 * directly in any path that can survive a crash.
 */
export async function settleWithJournal(
  journal: SettlementJournal,
  settler: SettlementSettler,
  instruction: SettlementInstructionV1,
  at: number,
): Promise<unknown> {
  await journal.recordIntent(instruction, at);
  try {
    const receipt = await settler.settleReservation(instruction);
    await journal.recordOutcome(instruction, 'applied', at, { receipt });
    return receipt;
  } catch (err) {
    const kind: SettlementEventKind = isMissingReservation(err) ? 'abandoned' : 'failed';
    await journal.recordOutcome(instruction, kind, at, {
      reason: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
