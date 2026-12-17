/**
 * agent-policy/sqlite-run-state-store.ts — Durable atomic run + grant usage store.
 *
 * Implements both `RunStateStore` and `GrantUsageStore` on a single SQLite
 * database. Every reservation atomically covers:
 *
 *   - mandate usage (per-mandate count/amount, reserved → committed/aborted)
 *   - run budgets (committed/reserved/aborted step counts)
 *   - concurrency capacity (reserved slot)
 *   - operation nonce (anti-replay, unique per run)
 *
 * The connection, journal/busy pragmas, and transaction lifecycle are owned by
 * the shared `SqliteStore` primitive from `@totemsdk/storage/sqlite`
 * (RFC-007 §4.2). SQLite is synchronous on `better-sqlite3`; `transactionalSync`
 * makes each multi-statement mutation atomic and serialized across the process
 * and durable across restarts when backed by a file path. Pass ':memory:' for
 * ephemeral tests.
 */

import { SqliteStore, type SqliteTx } from '@totemsdk/storage/sqlite';
import type { UsageLimit } from '@totemsdk/authority';
import type { StepAuthorization, StepReceipt } from './run.js';
import { type GrantUsageStore } from './grant-usage.js';
import {
  type RunMandateUsage,
  type RunMandateUsageEntry,
  type RunMandateUsageLimit,
  type RunReservation,
  type RunStateSnapshot,
  type RunStateStore,
  type RunStepReceipt,
} from './run-state-store.js';
import {
  applyCommittedTotals,
  assertUsageWithinLimit,
  planAbortStep,
  planCommitStep,
  planReconcileReservation,
  planRecoverReservations,
  planReserveStep,
  planRenewReservation,
  planSettleReservation,
  sortStepReceipts,
  synthesizeRunReceipt,
} from './run-state-transitions.js';
import {
  assertSettlementInstruction,
  releasedUsage,
  sumReservedUsage,
  type SettlementInstructionV1,
} from './settlement.js';

type ReservationKind = 'run' | 'grant';
type ReservationStatus = 'reserved' | 'committed' | 'aborted' | 'unknown';

/** Conservative outcome for an unsettled (recovered) reservation. */
type ReservationSettlementOutcome = import('./run-state-store.js').ReservationSettlementOutcome;
type OutOfBandReservation = import('./run-state-store.js').OutOfBandReservation;

interface ReservationRow {
  reservation_id: string;
  run_id: string;
  step_id: string;
  kind: ReservationKind;
  status: ReservationStatus;
  reserved_at: number;
  expires_at: number;
  record_json: string;
  receipt_json: string | null;
  abort_reason: string | null;
}

interface MandateUsageRow {
  reservation_id: string;
  mandate_id: string;
  count: number;
  amount: string | null;
  status: ReservationStatus;
}

export interface SqliteRunStateStoreOptions {
  /** Injectable clock (defaults to Date.now). */
  now?: () => number;
  /** Reservation TTL in ms (default 60_000). */
  ttlMs?: number;
}

export class SqliteRunStateStore implements RunStateStore, GrantUsageStore {
  private readonly store: SqliteStore;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(dbPath: string, options?: SqliteRunStateStoreOptions) {
    this.store = new SqliteStore(dbPath, {
      createKvTable: false,
      foreignKeys: true,
    });
    this.store.transactionalSync((tx) =>
      tx.exec(`
        CREATE TABLE IF NOT EXISTS autonomy_runs (
          run_id TEXT PRIMARY KEY,
          snapshot_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS autonomy_reservations (
          reservation_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          reserved_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          record_json TEXT NOT NULL,
          receipt_json TEXT,
          abort_reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_reservations_run
          ON autonomy_reservations(run_id, status);

        CREATE TABLE IF NOT EXISTS autonomy_nonces (
          run_id TEXT NOT NULL,
          nonce TEXT NOT NULL,
          PRIMARY KEY (run_id, nonce)
        );

        CREATE TABLE IF NOT EXISTS autonomy_mandate_usage (
          reservation_id TEXT NOT NULL,
          mandate_id TEXT NOT NULL,
          count INTEGER NOT NULL,
          amount TEXT,
          status TEXT NOT NULL,
          PRIMARY KEY (reservation_id, mandate_id)
        );
        CREATE INDEX IF NOT EXISTS idx_mandate_usage
          ON autonomy_mandate_usage(mandate_id, status);
      `),
    );
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? 60_000;
  }

  // ── RunStateStore ─────────────────────────────────────────────────────────

  createRun(snapshot: RunStateSnapshot): Promise<void> {
    this.store.transactionalSync((tx) => {
      tx.run(
        'INSERT INTO autonomy_runs (run_id, snapshot_json, created_at) VALUES (?, ?, ?)',
        snapshot.runId, JSON.stringify(snapshot), snapshot.startedAt,
      );
    });
    return Promise.resolve();
  }

  getRun(runId: string): Promise<RunStateSnapshot | undefined> {
    const row = this.store.transactionalSync((tx) =>
      tx.get<{ snapshot_json: string }>('SELECT snapshot_json FROM autonomy_runs WHERE run_id = ?', runId),
    );
    return Promise.resolve(row ? (JSON.parse(row.snapshot_json) as RunStateSnapshot) : undefined);
  }

  reserveStep(reservation: RunReservation, limits?: RunMandateUsageLimit[]): Promise<void> {
    try {
      this.store.transactionalSync((tx) => {
        const existing = this.getReservationRow(tx, reservation.reservationId);
        // Atomic limit enforcement (SIM-5): shared planner checks committed +
        // reserved + unknown usage across all runs inside the same transaction.
        const plan = planReserveStep(
          reservation,
          existing?.status,
          limits,
          (mandateId) => this.mandateUsageEntriesInTx(tx, mandateId),
        );
        if (plan.kind === 'noop') return;
        this.insertReservation(tx, 'run', reservation.reservationId, reservation.runId, reservation.stepId, reservation, reservation.reservedAt, reservation.expiresAt);
        for (const row of plan.usageRows) {
          this.insertMandateUsage(tx, reservation.reservationId, row.mandateId, row.count, row.amount, 'reserved');
        }
        this.bumpRunTotal(tx, reservation.runId, 'reservedSteps', 1);
      });
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async commitStep(reservationId: string, receipt: RunStepReceipt): Promise<void> {
    let expiryError: string | undefined;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      const plan = planCommitStep(this.runReservationFromRow(row), receipt, this.now());
      if (plan.kind === 'expired') {
        // Conservative recovery: transition persists before surfacing the error.
        this.setReservationStatus(tx, reservationId, plan.reservationPatch.status, undefined, plan.reservationPatch.abortReason);
        this.setMandateUsageStatus(tx, reservationId, plan.mandateUsageStatus);
        expiryError = plan.error;
        return;
      }
      this.setReservationStatus(tx, reservationId, plan.reservationPatch.status, plan.reservationPatch.receipt, undefined);
      this.setMandateUsageStatus(tx, reservationId, plan.mandateUsageStatus);
      this.foldReceiptIntoRun(tx, row.run_id, plan.receipt);
    });
    if (expiryError) throw new Error(expiryError);
  }

  async abortStep(reservationId: string, reason: string): Promise<void> {
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      const plan = planAbortStep(this.runReservationFromRow(row), reason);
      if (plan.kind === 'noop') return;
      this.setReservationStatus(tx, reservationId, plan.reservationPatch.status, undefined, plan.reservationPatch.abortReason);
      this.setMandateUsageStatus(tx, reservationId, plan.mandateUsageStatus);
      this.bumpRunTotal(tx, row.run_id, 'abortedSteps', 1);
      this.bumpRunTotal(tx, row.run_id, 'reservedSteps', -1);
    });
  }

  getReservation(reservationId: string): Promise<RunReservation | undefined>;
  getReservation(reservationId: string): Promise<StepAuthorization | undefined>;
  getReservation(reservationId: string): Promise<RunReservation | StepAuthorization | undefined> {
    const row = this.getReservationRow(undefined, reservationId);
    if (!row) return Promise.resolve(undefined);
    const record = JSON.parse(row.record_json) as RunReservation | StepAuthorization;
    if (row.kind === 'run') {
      const reservation = record as RunReservation;
      reservation.status = row.status;
      reservation.abortReason = row.abort_reason ?? undefined;
      if (row.receipt_json) reservation.receipt = JSON.parse(row.receipt_json) as RunStepReceipt;
    }
    return Promise.resolve(record);
  }

  getReceipt(reservationId: string): Promise<RunStepReceipt | undefined> {
    const row = this.getReservationRow(undefined, reservationId);
    return Promise.resolve(row?.receipt_json ? (JSON.parse(row.receipt_json) as RunStepReceipt) : undefined);
  }

  listStepReceipts(runId: string): Promise<RunStepReceipt[]> {
    const rows = this.store.transactionalSync((tx) =>
      tx.all<{ receipt_json: string }>(`
        SELECT receipt_json FROM autonomy_reservations
        WHERE run_id = ? AND status = 'committed' AND receipt_json IS NOT NULL
      `, runId),
    );
    // Parity with MemoryRunStateStore (SIM-7): shared ordering function.
    return Promise.resolve(
      sortStepReceipts(rows.map((r) => JSON.parse(r.receipt_json) as RunStepReceipt)),
    );
  }

  checkNonce(runId: string, nonce: string): Promise<boolean> {
    const touched = this.store.transactionalSync((tx) =>
      tx.run('INSERT OR IGNORE INTO autonomy_nonces (run_id, nonce) VALUES (?, ?)', runId, nonce),
    );
    return Promise.resolve(touched === 1);
  }

  // ── GrantUsageStore ───────────────────────────────────────────────────────

  authorizeAndReserve(input: {
    runId: string;
    stepId: string;
    mandateId: string;
    actionDigest: string;
    usageDelta: { count: number; amount?: string };
    now: number;
    ttlMs?: number;
    usageLimit?: UsageLimit;
  }): Promise<StepAuthorization> {
    const reservedAt = input.now;
    const expiresAt = reservedAt + (input.ttlMs ?? this.ttlMs);
    // Unique over the complete request binding (AUD-021).
    const reservationId = `grant:${input.runId}:${input.stepId}:${input.mandateId}:${input.actionDigest}:${reservedAt}`;

    return Promise.resolve(this.store.transactionalSync((tx) => {
      const existing = this.getReservationRow(tx, reservationId);
      if (existing && existing.status === 'reserved') {
        const a = JSON.parse(existing.record_json) as StepAuthorization;
        if (
          a.runId !== input.runId ||
          a.stepId !== input.stepId ||
          a.mandateId !== input.mandateId ||
          a.actionDigest !== input.actionDigest
        ) {
          throw new Error(`reservation id collision for ${reservationId}`);
        }
        return a;
      }
      // Atomic limit enforcement (AUD-020): the committed + outstanding
      // reserved totals and the reservation share one SQLite transaction, so a
      // concurrent burst cannot over-reserve the mandate budget. Throwing rolls
      // the transaction back with nothing inserted.
      if (input.usageLimit) {
        this.assertWithinLimit(tx, input.mandateId, input.usageDelta, input.usageLimit, input.now);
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
      this.insertReservation(tx, 'grant', reservationId, input.runId, input.stepId, authorization, reservedAt, expiresAt);
      this.insertMandateUsage(tx, reservationId, input.mandateId, input.usageDelta.count, input.usageDelta.amount, 'reserved');
      return authorization;
    }));
  }

  async commit(reservationId: string, receipt: StepReceipt): Promise<void> {
    let expired = false;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${row.status}'`);
      if (this.now() > row.expires_at) {
        // Conservative recovery: outcome-unknown — budget HELD until reconcile.
        this.setReservationStatus(tx, reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, reservationId, 'unknown');
        expired = true;
        return;
      }
      this.setReservationStatus(tx, reservationId, 'committed', receipt, undefined);
      this.setMandateUsageStatus(tx, reservationId, 'committed');
    });
    if (expired) throw new Error(`reservation ${reservationId} has expired`);
  }

  async abort(reservationId: string, reason: string): Promise<void> {
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${row.status}'`);
      this.setReservationStatus(tx, reservationId, 'aborted', undefined, reason);
      this.setMandateUsageStatus(tx, reservationId, 'aborted');
    });
  }

  countCommitted(runId: string): Promise<number> {
    return this.countByRun(runId, 'committed');
  }

  countReserved(runId: string): Promise<number> {
    // Expire stale reservations before counting (AUD-022) so an expired,
    // unreconciled reservation cannot block the parallel-slot precheck forever.
    const now = this.now();
    const row = this.store.transactionalSync((tx) => {
      this.expireReservations(tx, now, runId);
      return tx.get<{ count: number }>(`
        SELECT COUNT(*) AS count FROM autonomy_reservations
        WHERE run_id = ? AND status = ?
      `, runId, 'reserved');
    });
    return Promise.resolve(row?.count ?? 0);
  }

  countAborted(runId: string): Promise<number> {
    return this.countByRun(runId, 'aborted');
  }

  countUnknown(runId: string): Promise<number> {
    return this.countByRun(runId, 'unknown');
  }

  recoverReservations(runId?: string): Promise<OutOfBandReservation[]> {
    const now = this.now();
    const outOfBand = this.store.transactionalSync((tx) => {
      const rows = tx.all<ReservationRow>('SELECT * FROM autonomy_reservations');
      const plan = planRecoverReservations(
        rows.map((row) => ({
          reservationId: row.reservation_id,
          runId: row.run_id,
          stepId: row.step_id,
          kind: row.kind as ReservationKind,
          status: row.status,
          reservedAt: row.reserved_at,
          expiresAt: row.expires_at,
        })),
        now,
        runId,
      );
      for (const expired of plan.expired) {
        this.setReservationStatus(tx, expired.reservationId, 'unknown', undefined, expired.abortReason);
        this.setMandateUsageStatus(tx, expired.reservationId, expired.mandateUsageStatus);
      }
      return plan.outOfBand;
    });
    return Promise.resolve(outOfBand);
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt | StepReceipt; reason?: string },
  ): Promise<void> {
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.kind === 'run') {
        const plan = planReconcileReservation(
          this.runReservationFromRow(row),
          outcome,
          opts as { receipt?: RunStepReceipt; reason?: string } | undefined,
          this.now(),
        );
        this.setReservationStatus(
          tx,
          reservationId,
          plan.reservationPatch.status,
          plan.kind === 'completed' ? plan.receipt : undefined,
          plan.reservationPatch.abortReason,
        );
        this.setMandateUsageStatus(tx, reservationId, plan.mandateUsageStatus);
        if (plan.runEffect === 'aborted') {
          this.bumpRunTotal(tx, row.run_id, 'abortedSteps', 1);
          this.bumpRunTotal(tx, row.run_id, 'reservedSteps', -1);
        } else {
          this.foldReceiptIntoRun(tx, row.run_id, plan.receipt);
        }
        return;
      }
      // Grant-usage reconcile legacy path (same transition rules; no run totals).
      const effectiveStatus = row.status === 'reserved' && this.now() > row.expires_at ? 'unknown' : row.status;
      if (effectiveStatus !== 'unknown') {
        throw new Error(`reservation ${reservationId} is in status '${row.status}' — only unsettled reservations reconcile`);
      }
      if (outcome === 'definitely-not-executed') {
        this.setReservationStatus(tx, reservationId, 'aborted', undefined, opts?.reason ?? 'reconciled: definitely not executed');
        this.setMandateUsageStatus(tx, reservationId, 'aborted');
        return;
      }
      const receipt = opts?.receipt ?? this.synthesizeReceipt(row);
      this.setReservationStatus(tx, reservationId, 'committed', receipt, undefined);
      this.setMandateUsageStatus(tx, reservationId, 'committed');
    });
  }

  async settleReservation(instruction: SettlementInstructionV1): Promise<RunStepReceipt> {
    let result: RunStepReceipt | undefined;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, instruction.reservationId);
      if (!row) throw new Error(`reservation ${instruction.reservationId} not found`);
      const reservation = this.runReservationFromRow(row);
      const plan = planSettleReservation(
        reservation,
        this.mandateUsageRowsInTx(tx, instruction.reservationId),
        instruction,
        this.now(),
      );
      if (plan.kind === 'replay') {
        result = plan.receipt;
        return;
      }
      if (plan.runEffect === 'aborted') {
        this.setReservationStatus(
          tx,
          instruction.reservationId,
          'aborted',
          plan.receipt,
          plan.reservationPatch.abortReason,
        );
        this.setMandateUsageStatus(tx, instruction.reservationId, 'aborted');
        this.bumpRunTotal(tx, row.run_id, 'abortedSteps', 1);
        this.bumpRunTotal(tx, row.run_id, 'reservedSteps', -1);
      } else {
        this.setReservationStatus(tx, instruction.reservationId, 'committed', plan.receipt, undefined);
        for (const usage of plan.mandateUsageRows) {
          tx.run(
            `UPDATE autonomy_mandate_usage SET count = ?, amount = ?, status = 'committed'
             WHERE reservation_id = ? AND mandate_id = ?`,
            usage.count, usage.amount ?? null, instruction.reservationId, usage.mandateId,
          );
        }
        this.foldReceiptIntoRun(tx, row.run_id, plan.receipt);
      }
      result = plan.receipt;
    });
    if (!result) throw new Error(`reservation ${instruction.reservationId} settlement produced no receipt`);
    return result;
  }

  async settleActual(instruction: SettlementInstructionV1): Promise<StepReceipt> {
    let result: StepReceipt | undefined;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, instruction.reservationId);
      if (!row) throw new Error(`reservation ${instruction.reservationId} not found`);

      if (row.receipt_json) {
        const existing = JSON.parse(row.receipt_json) as StepReceipt;
        if (existing.settlementId === instruction.settlementId) {
          result = existing;
          return;
        }
      }
      if (row.status === 'committed' || row.status === 'aborted') {
        throw new Error(
          `reservation ${instruction.reservationId} is already settled; conflicting settlement ${instruction.settlementId}`,
        );
      }

      const authorization = JSON.parse(row.record_json) as StepAuthorization;
      if (row.status === 'reserved' && this.now() > row.expires_at) {
        this.setReservationStatus(tx, instruction.reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, instruction.reservationId, 'unknown');
      }

      assertSettlementInstruction(
        instruction,
        undefined,
        [{ mandateId: authorization.mandateId, delta: authorization.usageDelta }],
      );

      const reserved = sumReservedUsage([{
        mandateId: authorization.mandateId,
        delta: authorization.usageDelta,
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
        reservationId: authorization.reservationId,
        runId: authorization.runId,
        stepId: authorization.stepId,
        mandateId: authorization.mandateId,
        actionDigest: authorization.actionDigest,
        committedAt: this.now(),
        usageDelta: reserved,
        settlementId: instruction.settlementId,
        dispatchState: instruction.dispatchState,
        terminalOutcome: instruction.terminalOutcome,
        ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
        reservedUsage: reserved,
        releasedUsage: released,
      };

      if (instruction.disposition === 'release-nonexecution') {
        this.setReservationStatus(
          tx,
          instruction.reservationId,
          'aborted',
          receipt,
          `settled: ${instruction.terminalOutcome} (not dispatched)`,
        );
        this.setMandateUsageStatus(tx, instruction.reservationId, 'aborted');
      } else {
        this.setReservationStatus(tx, instruction.reservationId, 'committed', receipt, undefined);
        const count = instruction.disposition === 'commit-reserved'
          ? authorization.usageDelta.count
          : (actualUsage?.count ?? 0);
        const amount = instruction.disposition === 'commit-reserved'
          ? authorization.usageDelta.amount ?? null
          : actualUsage?.amount ?? null;
        tx.run(
          `UPDATE autonomy_mandate_usage SET count = ?, amount = ?, status = 'committed'
           WHERE reservation_id = ? AND mandate_id = ?`,
          count, amount, instruction.reservationId, authorization.mandateId,
        );
      }

      result = receipt;
    });
    if (!result) throw new Error(`reservation ${instruction.reservationId} settlement produced no receipt`);
    return result;
  }

  async renewReservation(reservationId: string, extendsTo: number, now: number = this.now()): Promise<void> {
    let expiryError: string | undefined;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      const plan = planRenewReservation(this.runReservationFromRow(row), extendsTo, now);
      if (plan.kind === 'expired') {
        this.setReservationStatus(tx, reservationId, plan.reservationPatch.status, undefined, plan.reservationPatch.abortReason);
        this.setMandateUsageStatus(tx, reservationId, plan.mandateUsageStatus);
        expiryError = plan.error;
        return;
      }
      tx.run('UPDATE autonomy_reservations SET expires_at = ? WHERE reservation_id = ?', plan.expiresAt, reservationId);
      const record = JSON.parse(row.record_json) as { expiresAt?: number };
      record.expiresAt = plan.expiresAt;
      tx.run('UPDATE autonomy_reservations SET record_json = ? WHERE reservation_id = ?', JSON.stringify(record), reservationId);
    });
    if (expiryError) throw new Error(expiryError);
  }

  async getMandateUsage(reservationId: string): Promise<RunMandateUsage[]> {
    return this.store.transactionalSync((tx) => this.mandateUsageRowsInTx(tx, reservationId));
  }

  async listMandateUsage(mandateId: string): Promise<RunMandateUsageEntry[]> {
    return this.store.transactionalSync((tx) => this.mandateUsageEntriesInTx(tx, mandateId));
  }

  private mandateUsageRowsInTx(tx: SqliteTx, reservationId: string): RunMandateUsage[] {
    const rows = tx.all<MandateUsageRow>(
      'SELECT * FROM autonomy_mandate_usage WHERE reservation_id = ?',
      reservationId,
    );
    return rows.map((row) => ({
      mandateId: row.mandate_id,
      count: row.count,
      ...(row.amount !== null ? { amount: row.amount } : {}),
      status: row.status,
    }));
  }

  private mandateUsageEntriesInTx(tx: SqliteTx, mandateId: string): RunMandateUsageEntry[] {
    const rows = tx.all<MandateUsageRow & { reserved_at: number }>(
      `SELECT u.reservation_id, u.mandate_id, u.count, u.amount, u.status, r.reserved_at
       FROM autonomy_mandate_usage u
       JOIN autonomy_reservations r ON r.reservation_id = u.reservation_id
       WHERE u.mandate_id = ?
       ORDER BY r.reserved_at, u.reservation_id`,
      mandateId,
    );
    return rows.map((row) => ({
      reservationId: row.reservation_id,
      mandateId: row.mandate_id,
      count: row.count,
      ...(row.amount !== null ? { amount: row.amount } : {}),
      status: row.status,
      reservedAt: row.reserved_at,
    }));
  }

  /** Enforce a mandate usage limit against committed + outstanding held usage. */
  private assertWithinLimit(
    tx: SqliteTx,
    mandateId: string,
    delta: { count: number; amount?: string },
    limit: UsageLimit,
    now: number,
  ): void {
    assertUsageWithinLimit(
      mandateId,
      this.mandateUsageEntriesInTx(tx, mandateId),
      delta,
      limit,
      now,
    );
  }

  private runReservationFromRow(row: ReservationRow): RunReservation {
    const record = JSON.parse(row.record_json) as RunReservation;
    return {
      ...record,
      reservationId: row.reservation_id,
      runId: row.run_id,
      stepId: row.step_id,
      status: row.status,
      expiresAt: row.expires_at,
      abortReason: row.abort_reason ?? undefined,
      ...(row.receipt_json ? { receipt: JSON.parse(row.receipt_json) as RunStepReceipt } : {}),
    };
  }

  private synthesizeReceipt(row: ReservationRow): RunStepReceipt | StepReceipt {
    const record = JSON.parse(row.record_json) as RunReservation | StepAuthorization;
    if (row.kind === 'run') {
      return synthesizeRunReceipt(this.runReservationFromRow(row), this.now());
    }
    const auth = record as StepAuthorization;
    return {
      reservationId: auth.reservationId,
      runId: auth.runId,
      stepId: auth.stepId,
      mandateId: auth.mandateId,
      actionDigest: auth.actionDigest,
      committedAt: this.now(),
      usageDelta: auth.usageDelta,
    } satisfies StepReceipt;
  }

  listCommittedReceipts(mandateId: string): Promise<StepReceipt[]> {
    const rows = this.store.transactionalSync((tx) =>
      tx.all<{ receipt_json: string }>(`
        SELECT r.receipt_json FROM autonomy_reservations r
        JOIN autonomy_mandate_usage u ON u.reservation_id = r.reservation_id
        WHERE u.mandate_id = ? AND u.status = 'committed' AND r.receipt_json IS NOT NULL
        ORDER BY r.reserved_at
      `, mandateId),
    );
    return Promise.resolve(rows.map((row) => JSON.parse(row.receipt_json) as StepReceipt));
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private getReservationRow(tx: SqliteTx | undefined, reservationId: string): ReservationRow | undefined {
    const run = (t: SqliteTx) => t.get<ReservationRow>(
      'SELECT * FROM autonomy_reservations WHERE reservation_id = ?',
      reservationId,
    );
    return tx ? run(tx) : this.store.transactionalSync(run);
  }

  private insertReservation(
    tx: SqliteTx,
    kind: ReservationKind,
    reservationId: string,
    runId: string,
    stepId: string,
    record: unknown,
    reservedAt: number,
    expiresAt: number,
  ): void {
    tx.run(
      `
      INSERT OR IGNORE INTO autonomy_reservations
        (reservation_id, run_id, step_id, kind, status, reserved_at, expires_at, record_json)
      VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?)
      `,
      reservationId, runId, stepId, kind, reservedAt, expiresAt, JSON.stringify(record),
    );
  }

  private insertMandateUsage(
    tx: SqliteTx,
    reservationId: string,
    mandateId: string,
    count: number,
    amount: string | undefined,
    status: ReservationStatus,
  ): void {
    tx.run(
      `
      INSERT OR IGNORE INTO autonomy_mandate_usage
        (reservation_id, mandate_id, count, amount, status)
      VALUES (?, ?, ?, ?, ?)
      `,
      reservationId, mandateId, count, amount ?? null, status,
    );
  }

  private setReservationStatus(
    tx: SqliteTx,
    reservationId: string,
    status: ReservationStatus,
    receipt: unknown,
    abortReason: string | undefined,
  ): void {
    tx.run(
      `
      UPDATE autonomy_reservations
      SET status = ?, receipt_json = ?, abort_reason = ?
      WHERE reservation_id = ?
      `,
      status, receipt === undefined ? null : JSON.stringify(receipt), abortReason ?? null, reservationId,
    );
  }

  private setMandateUsageStatus(tx: SqliteTx, reservationId: string, status: ReservationStatus): void {
    tx.run('UPDATE autonomy_mandate_usage SET status = ? WHERE reservation_id = ?', status, reservationId);
  }

  private bumpRunTotal(tx: SqliteTx, runId: string, field: 'reservedSteps' | 'abortedSteps', delta: number): void {
    const row = tx.get<{ snapshot_json: string }>('SELECT snapshot_json FROM autonomy_runs WHERE run_id = ?', runId);
    if (!row) return;
    const snapshot = JSON.parse(row.snapshot_json) as RunStateSnapshot;
    snapshot.totals[field] = Math.max(0, snapshot.totals[field] + delta);
    tx.run('UPDATE autonomy_runs SET snapshot_json = ? WHERE run_id = ?', JSON.stringify(snapshot), runId);
  }

  private foldReceiptIntoRun(tx: SqliteTx, runId: string, receipt: RunStepReceipt): void {
    const row = tx.get<{ snapshot_json: string }>('SELECT snapshot_json FROM autonomy_runs WHERE run_id = ?', runId);
    if (!row) return;
    const snapshot = JSON.parse(row.snapshot_json) as RunStateSnapshot;
    applyCommittedTotals(snapshot.totals, receipt.effects);
    tx.run('UPDATE autonomy_runs SET snapshot_json = ? WHERE run_id = ?', JSON.stringify(snapshot), runId);
  }

  /** Flip past-deadline `reserved` rows to `unknown` (budget stays HELD). */
  private expireReservations(tx: SqliteTx, now: number, runId?: string): void {
    const rows = tx.all<ReservationRow>('SELECT * FROM autonomy_reservations');
    const plan = planRecoverReservations(
      rows.map((row) => ({
        reservationId: row.reservation_id,
        runId: row.run_id,
        stepId: row.step_id,
        kind: row.kind as ReservationKind,
        status: row.status,
        reservedAt: row.reserved_at,
        expiresAt: row.expires_at,
      })),
      now,
      runId,
    );
    for (const expired of plan.expired) {
      this.setReservationStatus(tx, expired.reservationId, 'unknown', undefined, expired.abortReason);
      this.setMandateUsageStatus(tx, expired.reservationId, expired.mandateUsageStatus);
    }
  }

  private countByRun(runId: string, status: ReservationStatus): Promise<number> {
    const row = this.store.transactionalSync((tx) =>
      tx.get<{ count: number }>(`
        SELECT COUNT(*) AS count FROM autonomy_reservations
        WHERE run_id = ? AND status = ?
      `, runId, status),
    );
    return Promise.resolve(row?.count ?? 0);
  }

  close(): void {
    void this.store.close();
  }
}