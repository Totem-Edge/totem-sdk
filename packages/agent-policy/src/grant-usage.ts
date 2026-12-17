/**
 * agent-policy/grant-usage.ts — Shared transactional grant usage accounting.
 *
 * Unifies the parallel lifecycle implementations in agent-policy and
 * governance behind one port. The durable implementation must atomically
 * cover mandate usage, local quotas (amount cap, rate limit, run limits),
 * and step receipt/outbox creation — so two concurrent steps can never
 * independently observe the same remaining grant budget.
 */

import type { UsageLimit } from '@totemsdk/authority';
import { MemoryStore } from '@totemsdk/storage';
import type { StepAuthorization, StepReceipt } from './run.js';
import type { OutOfBandReservation, ReservationSettlementOutcome } from './run-state-store.js';
import {
  assertSettlementInstruction,
  releasedUsage,
  sumReservedUsage,
  type ActualConsumptionV1,
  type SettlementInstructionV1,
  type TerminalOutcome,
} from './settlement.js';
import {
  assertUsageWithinLimit,
  GrantUsageLimitExceededError,
  type UsageLimitEntry,
} from './usage-limits.js';

export { GrantUsageLimitExceededError } from './usage-limits.js';

export interface GrantUsageStore {
  /**
   * Atomically reserve mandate usage + local quotas for a step.
   *
   * When `usageLimit` is supplied, the limit is enforced against committed +
   * reserved usage inside the same critical section as the reservation, so a
   * concurrent burst can never over-reserve the budget (AUD-020). Exceeding it
   * throws `GrantUsageLimitExceededError`.
   */
  authorizeAndReserve(input: {
    runId: string;
    stepId: string;
    mandateId: string;
    actionDigest: string;
    usageDelta: { count: number; amount?: string };
    now: number;
    ttlMs?: number;
    usageLimit?: UsageLimit;
  }): Promise<StepAuthorization>;
  /** Commit a reservation after execution succeeds. */
  commit(reservationId: string, receipt: StepReceipt): Promise<void>;
  /** Abort a reservation after execution fails or is cancelled. */
  abort(reservationId: string, reason: string): Promise<void>;
  /** Run-level accounting for local bounds. */
  countCommitted(runId: string): Promise<number>;
  countReserved(runId: string): Promise<number>;
  countAborted(runId: string): Promise<number>;
  /** Reservations whose outcome is unknown after crash/timeout — budget HELD. */
  countUnknown(runId: string): Promise<number>;
  /** Committed receipts for a mandate — used to build the usage snapshot. */
  listCommittedReceipts(mandateId: string): Promise<StepReceipt[]>;
  /** Read a reservation (for commit/abort bookkeeping). */
  getReservation(reservationId: string): Promise<StepAuthorization | undefined>;
  /**
   * Conservative reservation recovery: unsettled past-deadline reservations are
   * classified `unknown` and their budget is HELD until explicit reconciliation.
   */
  recoverReservations(runId?: string): Promise<OutOfBandReservation[]>;
  /**
   * Explicit settlement of a recovered (`unknown`) reservation. The only way
   * budget is released is `'definitely-not-executed'`; `'completed'` commits.
   */
  reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: StepReceipt; reason?: string },
  ): Promise<void>;
  /** RFC-022 Amendment A: settle a grant reservation by verified actual use. */
  settleActual(instruction: SettlementInstructionV1): Promise<StepReceipt>;
  /** Extend a still-reserved grant lease before expiry. */
  renewReservation(reservationId: string, extendsTo: number, now?: number): Promise<void>;
}

export interface MemoryGrantUsageStoreOptions {
  /** Injectable clock (defaults to Date.now). */
  now?: () => number;
  /** Reservation TTL in ms (default 60_000). */
  ttlMs?: number;
}

interface ReservationRecord {
  authorization: StepAuthorization;
  status: 'reserved' | 'committed' | 'aborted' | 'unknown';
  abortReason?: string;
  receipt?: StepReceipt;
  /** Actual usage charged on settlement; reserved usage remains on the authorization. */
  actualUsageDelta?: { count: number; amount?: string };
  settlementId?: string;
  terminalOutcome?: TerminalOutcome;
  actualConsumption?: ActualConsumptionV1;
}

interface GrantUsageDocument {
  reservations: Record<string, ReservationRecord>;
}

const MEMORY_GRANT_STATE_KEY = 'totem:agent-policy:grant-usage:v1';

function emptyGrantUsageDocument(): GrantUsageDocument {
  return { reservations: {} };
}

/** Conservative expiry: unsettled past-deadline grants become `unknown` (HELD). */
function expireGrantRecords(doc: GrantUsageDocument, now: number): void {
  for (const rec of Object.values(doc.reservations)) {
    if (rec.status === 'reserved' && now > rec.authorization.expiresAt) {
      rec.status = 'unknown';
    }
  }
}

function usageEntriesForMandate(doc: GrantUsageDocument, mandateId: string): UsageLimitEntry[] {
  const entries: UsageLimitEntry[] = [];
  for (const rec of Object.values(doc.reservations)) {
    if (rec.authorization.mandateId !== mandateId) continue;
    if (rec.status !== 'committed' && rec.status !== 'reserved' && rec.status !== 'unknown') continue;
    const charged = rec.status === 'committed'
      ? (rec.actualUsageDelta ?? rec.authorization.usageDelta)
      : rec.authorization.usageDelta;
    entries.push({
      count: charged.count,
      ...(charged.amount !== undefined ? { amount: charged.amount } : {}),
      status: rec.status,
      reservedAt: rec.authorization.reservedAt,
    });
  }
  return entries;
}

/**
 * In-memory `GrantUsageStore` persisted through `@totemsdk/storage`'s
 * `MemoryStore` using atomic `conditionalUpdate` mutations. Every reservation,
 * commit, abort, recovery and settlement transition is a single critical
 * section in the storage adapter; there is no ad-hoc mutable map state.
 */
export class MemoryGrantUsageStore implements GrantUsageStore {
  private readonly store: MemoryStore;
  private readonly now: () => number;
  private readonly ttlMs: number;
  /** Read-through mirror used only for the legacy synchronous `getReceipt`. */
  private snapshot: GrantUsageDocument = emptyGrantUsageDocument();

  constructor(options?: MemoryGrantUsageStoreOptions) {
    this.store = new MemoryStore();
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? 60_000;
  }

  private async mutate<T>(mutator: (doc: GrantUsageDocument) => T): Promise<T> {
    let result!: T;
    let nextDoc: GrantUsageDocument | undefined;
    await this.store.conditionalUpdate<GrantUsageDocument>(MEMORY_GRANT_STATE_KEY, (current) => {
      const doc = current ? structuredClone(current) : emptyGrantUsageDocument();
      result = mutator(doc);
      nextDoc = doc;
      return { next: doc };
    });
    if (nextDoc) this.snapshot = nextDoc;
    return result;
  }

  private async readDocument(): Promise<GrantUsageDocument> {
    const stored = await this.store.get<GrantUsageDocument>(MEMORY_GRANT_STATE_KEY);
    const doc = stored ?? emptyGrantUsageDocument();
    this.snapshot = structuredClone(doc);
    return doc;
  }

  async authorizeAndReserve(input: {
    runId: string;
    stepId: string;
    mandateId: string;
    actionDigest: string;
    usageDelta: { count: number; amount?: string };
    now: number;
    ttlMs?: number;
    usageLimit?: UsageLimit;
  }): Promise<StepAuthorization> {
    return this.mutate((doc) => {
      expireGrantRecords(doc, input.now);
      const reservedAt = input.now;
      const expiresAt = reservedAt + (input.ttlMs ?? this.ttlMs);
      // Unique over the complete request binding (AUD-021).
      const reservationId = `res:${input.runId}:${input.stepId}:${input.mandateId}:${input.actionDigest}:${reservedAt}`;

      const existing = doc.reservations[reservationId];
      if (existing && existing.status === 'reserved') {
        const a = existing.authorization;
        if (
          a.runId !== input.runId ||
          a.stepId !== input.stepId ||
          a.mandateId !== input.mandateId ||
          a.actionDigest !== input.actionDigest
        ) {
          throw new Error(`reservation id collision for ${reservationId}`);
        }
        return structuredClone(a);
      }

      // Atomic limit enforcement inside the same MemoryStore CAS mutation.
      if (input.usageLimit) {
        assertUsageWithinLimit(
          input.mandateId,
          usageEntriesForMandate(doc, input.mandateId),
          input.usageDelta,
          input.usageLimit,
          input.now,
        );
      }

      const authorization: StepAuthorization = {
        reservationId,
        decision: {
          allowed: true,
          matchedRules: ['grant:usage:reserved'],
          failedRules: [],
          intentId: input.actionDigest,
          mandateId: input.mandateId,
          decisionId: `totem:decision:${reservationId}`,
          evaluatedAt: reservedAt,
          policyVersion: '0.1.0',
          mandateVerification: {
            valid: true,
            identityVerified: true,
            scopeMatch: true,
            usageExceeded: false,
            expired: false,
            identityRevoked: false,
            mandateRevoked: false,
          },
          usageSnapshot: {
            mandateProofId: input.mandateId,
            totalCount: 0,
          },
          usageSnapshotHash: '',
          evidenceIds: [],
          usageDelta: input.usageDelta,
        },
        usageDelta: input.usageDelta,
        mandateId: input.mandateId,
        runId: input.runId,
        stepId: input.stepId,
        actionDigest: input.actionDigest,
        reservedAt,
        expiresAt,
      };

      doc.reservations[reservationId] = { authorization, status: 'reserved' };
      return structuredClone(authorization);
    });
  }

  async commit(reservationId: string, receipt: StepReceipt): Promise<void> {
    let expiryError: string | undefined;
    await this.mutate((doc) => {
      const rec = doc.reservations[reservationId];
      if (!rec) throw new Error(`reservation ${reservationId} not found`);
      if (rec.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${rec.status}'`);
      if (this.now() > rec.authorization.expiresAt) {
        rec.status = 'unknown';
        expiryError = `reservation ${reservationId} has expired`;
        return;
      }
      rec.status = 'committed';
      rec.receipt = structuredClone(receipt);
      rec.actualUsageDelta = structuredClone(rec.authorization.usageDelta);
    });
    if (expiryError) throw new Error(expiryError);
  }

  async abort(reservationId: string, reason: string): Promise<void> {
    await this.mutate((doc) => {
      const rec = doc.reservations[reservationId];
      if (!rec) throw new Error(`reservation ${reservationId} not found`);
      if (rec.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${rec.status}'`);
      rec.status = 'aborted';
      rec.abortReason = reason;
    });
  }

  async getReservation(reservationId: string): Promise<StepAuthorization | undefined> {
    const doc = await this.readDocument();
    const rec = doc.reservations[reservationId];
    return rec ? structuredClone(rec.authorization) : undefined;
  }

  getReceipt(reservationId: string): StepReceipt | undefined {
    const rec = this.snapshot.reservations[reservationId];
    return rec?.receipt ? structuredClone(rec.receipt) : undefined;
  }

  async countCommitted(runId: string): Promise<number> {
    return this.countByRun(runId, 'committed');
  }

  async countReserved(runId: string): Promise<number> {
    return this.countByRun(runId, 'reserved');
  }

  async countAborted(runId: string): Promise<number> {
    return this.countByRun(runId, 'aborted');
  }

  async countUnknown(runId: string): Promise<number> {
    return this.countByRun(runId, 'unknown');
  }

  async recoverReservations(runId?: string): Promise<OutOfBandReservation[]> {
    return this.mutate((doc) => {
      expireGrantRecords(doc, this.now());
      const unsettled: OutOfBandReservation[] = [];
      for (const rec of Object.values(doc.reservations)) {
        if (runId !== undefined && rec.authorization.runId !== runId) continue;
        if (rec.status === 'unknown') {
          const a = rec.authorization;
          unsettled.push({ reservationId: a.reservationId, runId: a.runId, stepId: a.stepId, kind: 'grant', reservedAt: a.reservedAt, expiresAt: a.expiresAt });
        }
      }
      return unsettled;
    });
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: StepReceipt; reason?: string },
  ): Promise<void> {
    await this.mutate((doc) => {
      const rec = doc.reservations[reservationId];
      if (!rec) throw new Error(`reservation ${reservationId} not found`);
      if (rec.status === 'reserved' && this.now() > rec.authorization.expiresAt) {
        rec.status = 'unknown';
      }
      if (rec.status !== 'unknown') {
        throw new Error(`reservation ${reservationId} is in status '${rec.status}' — only unsettled reservations reconcile`);
      }
      if (outcome === 'definitely-not-executed') {
        rec.status = 'aborted';
        rec.abortReason = opts?.reason ?? 'reconciled: definitely not executed';
        return;
      }
      rec.status = 'committed';
      rec.actualUsageDelta = structuredClone(rec.authorization.usageDelta);
      rec.receipt = structuredClone(opts?.receipt ?? {
        reservationId: rec.authorization.reservationId,
        runId: rec.authorization.runId,
        stepId: rec.authorization.stepId,
        mandateId: rec.authorization.mandateId,
        actionDigest: rec.authorization.actionDigest,
        committedAt: this.now(),
        usageDelta: rec.authorization.usageDelta,
      });
    });
  }

  async settleActual(instruction: SettlementInstructionV1): Promise<StepReceipt> {
    return this.mutate((doc) => {
      const rec = doc.reservations[instruction.reservationId];
      if (!rec) throw new Error(`reservation ${instruction.reservationId} not found`);

      if (rec.receipt?.settlementId === instruction.settlementId) return structuredClone(rec.receipt);
      if (rec.status === 'committed' || rec.status === 'aborted') {
        throw new Error(
          `reservation ${instruction.reservationId} is already settled; conflicting settlement ${instruction.settlementId}`,
        );
      }

      // Validate before mutating expiry state: a rejected settlement leaves the
      // record untouched, matching the SQLite transaction rollback path.
      assertSettlementInstruction(
        instruction,
        undefined,
        [{ mandateId: rec.authorization.mandateId, delta: rec.authorization.usageDelta }],
      );

      if (rec.status === 'reserved' && this.now() > rec.authorization.expiresAt) {
        rec.status = 'unknown';
        rec.abortReason = 'reservation expired';
      }

      const reserved = sumReservedUsage([{
        mandateId: rec.authorization.mandateId,
        delta: rec.authorization.usageDelta,
      }]);
      const actualUsage = instruction.actual
        ? sumReservedUsage(instruction.actual.mandateUsage.map((u) => ({
          mandateId: u.mandateId,
          delta: { count: u.count, ...(u.amount !== undefined ? { amount: u.amount } : {}) },
        })))
        : undefined;
      const released = instruction.disposition === 'commit-reserved'
        ? (reserved.amount !== undefined ? { count: 0, amount: '0' } : { count: 0 })
        : releasedUsage(reserved, actualUsage);

      const receipt: StepReceipt = {
        reservationId: rec.authorization.reservationId,
        runId: rec.authorization.runId,
        stepId: rec.authorization.stepId,
        mandateId: rec.authorization.mandateId,
        actionDigest: rec.authorization.actionDigest,
        committedAt: this.now(),
        usageDelta: reserved,
        settlementId: instruction.settlementId,
        dispatchState: instruction.dispatchState,
        terminalOutcome: instruction.terminalOutcome,
        ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
        reservedUsage: reserved,
        releasedUsage: released,
      };

      rec.receipt = receipt;
      rec.settlementId = instruction.settlementId;
      rec.terminalOutcome = instruction.terminalOutcome;
      if (instruction.actual !== undefined) rec.actualConsumption = instruction.actual;

      if (instruction.disposition === 'release-nonexecution') {
        rec.status = 'aborted';
        rec.abortReason = `settled: ${instruction.terminalOutcome} (not dispatched)`;
      } else {
        rec.status = 'committed';
        rec.actualUsageDelta = instruction.disposition === 'commit-reserved'
          ? structuredClone(rec.authorization.usageDelta)
          : actualUsage;
      }

      return structuredClone(receipt);
    });
  }

  async renewReservation(reservationId: string, extendsTo: number, now: number = this.now()): Promise<void> {
    let expiryError: string | undefined;
    await this.mutate((doc) => {
      const rec = doc.reservations[reservationId];
      if (!rec) throw new Error(`reservation ${reservationId} not found`);
      if (rec.status !== 'reserved') {
        throw new Error(`reservation ${reservationId} is in status '${rec.status}' — only reserved leases renew`);
      }
      if (now > rec.authorization.expiresAt) {
        rec.status = 'unknown';
        expiryError = `reservation ${reservationId} has expired and requires reconciliation, not renewal`;
        return;
      }
      if (!Number.isFinite(extendsTo) || extendsTo <= rec.authorization.expiresAt) {
        throw new Error(`reservation ${reservationId} renewal must extend past ${rec.authorization.expiresAt}`);
      }
      rec.authorization.expiresAt = extendsTo;
    });
    if (expiryError) throw new Error(expiryError);
  }

  async listCommittedReceipts(mandateId: string): Promise<StepReceipt[]> {
    const doc = await this.readDocument();
    const out: StepReceipt[] = [];
    for (const rec of Object.values(doc.reservations)) {
      if (rec.status === 'committed' && rec.receipt && rec.receipt.mandateId === mandateId) {
        out.push(structuredClone(rec.receipt));
      }
    }
    return out.sort((a, b) => a.committedAt - b.committedAt);
  }

  private async countByRun(runId: string, status: ReservationRecord['status']): Promise<number> {
    return this.mutate((doc) => {
      // Expire stale reservations before counting (AUD-022).
      expireGrantRecords(doc, this.now());
      let n = 0;
      for (const rec of Object.values(doc.reservations)) {
        if (rec.status === status && rec.authorization.runId === runId) n++;
      }
      return n;
    });
  }
}
