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
import { GrantUsageLimitExceededError, type GrantUsageStore } from './grant-usage.js';
import {
  accumulate,
  type RunMandateUsage,
  type RunReservation,
  type RunStateSnapshot,
  type RunStateStore,
  type RunStepReceipt,
} from './run-state-store.js';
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

  reserveStep(reservation: RunReservation): Promise<void> {
    try {
      this.store.transactionalSync((tx) => {
        const existing = this.getReservationRow(tx, reservation.reservationId);
        if (existing && existing.status === 'reserved') return;
        this.insertReservation(tx, 'run', reservation.reservationId, reservation.runId, reservation.stepId, reservation, reservation.reservedAt, reservation.expiresAt);
        for (const u of reservation.usageDeltas ?? []) {
          this.insertMandateUsage(tx, reservation.reservationId, u.mandateId, u.delta.count, u.delta.amount, 'reserved');
        }
        this.bumpRunTotal(tx, reservation.runId, 'reservedSteps', 1);
      });
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async commitStep(reservationId: string, receipt: RunStepReceipt): Promise<void> {
    let expired = false;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${row.status}'`);
      if (this.now() > row.expires_at) {
        // Conservative recovery: an expired, unsettled step is outcome-unknown.
        // The budget is HELD (never released by expiry) until the host
        // reconciles via `reconcileReservation`. The transition commits BEFORE
        // surfacing the expiry error.
        this.setReservationStatus(tx, reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, reservationId, 'unknown');
        expired = true;
        return;
      }
      this.setReservationStatus(tx, reservationId, 'committed', receipt, undefined);
      this.setMandateUsageStatus(tx, reservationId, 'committed');
      this.foldReceiptIntoRun(tx, row.run_id, receipt);
    });
    if (expired) throw new Error(`reservation ${reservationId} has expired`);
  }

  async abortStep(reservationId: string, reason: string): Promise<void> {
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status !== 'reserved') return;
      this.setReservationStatus(tx, reservationId, 'aborted', undefined, reason);
      this.setMandateUsageStatus(tx, reservationId, 'aborted');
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
        ORDER BY reserved_at
      `, runId),
    );
    return Promise.resolve(rows.map((r) => JSON.parse(r.receipt_json) as RunStepReceipt));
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
    const rows = this.store.transactionalSync((tx) => {
      this.expireReservations(tx, now, runId);
      return tx.all<ReservationRow>('SELECT * FROM autonomy_reservations WHERE status = ?', 'unknown');
    });
    return Promise.resolve(rows.map((r) => ({
      reservationId: r.reservation_id,
      runId: r.run_id,
      stepId: r.step_id,
      kind: r.kind as ReservationKind,
      reservedAt: r.reserved_at,
      expiresAt: r.expires_at,
    })));
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt | StepReceipt; reason?: string },
  ): Promise<void> {
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status === 'reserved' && this.now() > row.expires_at) {
        this.setReservationStatus(tx, reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, reservationId, 'unknown');
      }
      const current = this.getReservationRow(tx, reservationId) as ReservationRow;
      if (current.status !== 'unknown') {
        throw new Error(`reservation ${reservationId} is in status '${current.status}' — only unsettled reservations reconcile`);
      }
      if (outcome === 'definitely-not-executed') {
        this.setReservationStatus(tx, reservationId, 'aborted', undefined, opts?.reason ?? 'reconciled: definitely not executed');
        this.setMandateUsageStatus(tx, reservationId, 'aborted');
        if (current.kind === 'run') {
          this.bumpRunTotal(tx, current.run_id, 'abortedSteps', 1);
          this.bumpRunTotal(tx, current.run_id, 'reservedSteps', -1);
        }
        return;
      }
      const receipt = opts?.receipt ?? this.synthesizeReceipt(current);
      this.setReservationStatus(tx, reservationId, 'committed', receipt, undefined);
      this.setMandateUsageStatus(tx, reservationId, 'committed');
      if (current.kind === 'run') this.foldReceiptIntoRun(tx, current.run_id, receipt as RunStepReceipt);
    });
  }

  async settleReservation(instruction: SettlementInstructionV1): Promise<RunStepReceipt> {
    let result: RunStepReceipt | undefined;
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, instruction.reservationId);
      if (!row) throw new Error(`reservation ${instruction.reservationId} not found`);

      if (row.receipt_json) {
        const existing = JSON.parse(row.receipt_json) as RunStepReceipt;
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

      const record = JSON.parse(row.record_json) as RunReservation;
      if (row.status === 'reserved' && this.now() > row.expires_at) {
        this.setReservationStatus(tx, instruction.reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, instruction.reservationId, 'unknown');
      }

      assertSettlementInstruction(instruction, record.effects, record.usageDeltas ?? []);

      const reserved = sumReservedUsage(record.usageDeltas);
      const actualUsage = instruction.actual
        ? sumReservedUsage(instruction.actual.mandateUsage.map((u) => ({
          mandateId: u.mandateId,
          delta: { count: u.count, ...(u.amount !== undefined ? { amount: u.amount } : {}) },
        })))
        : undefined;
      const released = instruction.disposition === 'commit-reserved'
        ? (reserved.amount !== undefined ? { count: 0, amount: '0' } : { count: 0 })
        : releasedUsage(reserved, actualUsage);
      const effects = instruction.disposition === 'release-nonexecution'
        ? { spends: [], fees: [], channels: [] }
        : instruction.disposition === 'commit-reserved'
          ? record.effects
          : {
            spends: instruction.actual?.spends ?? [],
            ...(instruction.actual?.fees !== undefined ? { fees: instruction.actual.fees } : {}),
            channels: [],
          };
      const receipt: RunStepReceipt = {
        reservationId: record.reservationId,
        runId: record.runId,
        stepId: record.stepId,
        actionDigest: record.actionDigest,
        committedAt: this.now(),
        mandateIds: record.mandateIds ?? [],
        decisionIds: record.decisionIds ?? [],
        effects,
        ...(record.evidence !== undefined ? { evidence: record.evidence } : {}),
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
        this.bumpRunTotal(tx, row.run_id, 'abortedSteps', 1);
        this.bumpRunTotal(tx, row.run_id, 'reservedSteps', -1);
      } else {
        this.setReservationStatus(tx, instruction.reservationId, 'committed', receipt, undefined);
        const usageRows = tx.all<MandateUsageRow>(
          'SELECT * FROM autonomy_mandate_usage WHERE reservation_id = ?',
          instruction.reservationId,
        );
        const actualByMandate = new Map((instruction.actual?.mandateUsage ?? []).map((u) => [u.mandateId, u]));
        for (const u of usageRows) {
          const actual = actualByMandate.get(u.mandate_id);
          const count = instruction.disposition === 'commit-reserved' ? u.count : (actual?.count ?? 0);
          const amount = instruction.disposition === 'commit-reserved' ? u.amount : (actual?.amount ?? null);
          tx.run(
            `UPDATE autonomy_mandate_usage SET count = ?, amount = ?, status = 'committed'
             WHERE reservation_id = ? AND mandate_id = ?`,
            count, amount, instruction.reservationId, u.mandate_id,
          );
        }
        this.foldReceiptIntoRun(tx, row.run_id, receipt);
      }

      result = receipt;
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
    this.store.transactionalSync((tx) => {
      const row = this.getReservationRow(tx, reservationId);
      if (!row) throw new Error(`reservation ${reservationId} not found`);
      if (row.status !== 'reserved') {
        throw new Error(`reservation ${reservationId} is in status '${row.status}' — only reserved leases renew`);
      }
      if (now > row.expires_at) {
        this.setReservationStatus(tx, reservationId, 'unknown', undefined, 'reservation expired');
        this.setMandateUsageStatus(tx, reservationId, 'unknown');
        throw new Error(`reservation ${reservationId} has expired and requires reconciliation, not renewal`);
      }
      if (!Number.isFinite(extendsTo) || extendsTo <= row.expires_at) {
        throw new Error(`reservation ${reservationId} renewal must extend past ${row.expires_at}`);
      }
      tx.run('UPDATE autonomy_reservations SET expires_at = ? WHERE reservation_id = ?', extendsTo, reservationId);
      const record = JSON.parse(row.record_json) as { expiresAt?: number };
      record.expiresAt = extendsTo;
      tx.run('UPDATE autonomy_reservations SET record_json = ? WHERE reservation_id = ?', JSON.stringify(record), reservationId);
    });
  }

  async getMandateUsage(reservationId: string): Promise<RunMandateUsage[]> {
    const rows = this.store.transactionalSync((tx) =>
      tx.all<MandateUsageRow>('SELECT * FROM autonomy_mandate_usage WHERE reservation_id = ?', reservationId),
    );
    return rows.map((row) => ({
      mandateId: row.mandate_id,
      count: row.count,
      ...(row.amount !== null ? { amount: row.amount } : {}),
      status: row.status,
    }));
  }

  /** Enforce a mandate usage limit against committed + outstanding reserved usage. */
  private assertWithinLimit(
    tx: SqliteTx,
    mandateId: string,
    delta: { count: number; amount?: string },
    limit: UsageLimit,
    now: number,
  ): void {
    let windowStart: number | null = null;
    if (limit.windowMs !== undefined && limit.windowMs > 0) {
      windowStart = Math.floor(now / limit.windowMs) * limit.windowMs;
    }
    const rows = tx.all<{ count: number; amount: string | null; reserved_at: number }>(
      `SELECT u.count AS count, u.amount AS amount, r.reserved_at AS reserved_at
       FROM autonomy_mandate_usage u
       JOIN autonomy_reservations r ON r.reservation_id = u.reservation_id
       WHERE u.mandate_id = ? AND u.status IN ('committed', 'reserved')`,
      mandateId,
    );
    let count = 0;
    let amount = 0n;
    for (const row of rows) {
      if (windowStart !== null && row.reserved_at < windowStart) continue;
      count += row.count;
      if (row.amount !== null && row.amount !== undefined) amount += BigInt(row.amount);
    }
    if (limit.maxCount !== undefined && count + delta.count > limit.maxCount) {
      throw new GrantUsageLimitExceededError(
        `grant usage limit exceeded for mandate ${mandateId}: count ${count} + ${delta.count} > maxCount ${limit.maxCount}`,
      );
    }
    if (limit.maxTotal !== undefined) {
      const proposed = delta.amount !== undefined ? BigInt(delta.amount) : 0n;
      if (amount + proposed > BigInt(limit.maxTotal)) {
        throw new GrantUsageLimitExceededError(
          `grant usage limit exceeded for mandate ${mandateId}: amount ${amount} + ${proposed} > maxTotal ${limit.maxTotal}`,
        );
      }
    }
  }

  private synthesizeReceipt(row: ReservationRow): RunStepReceipt | StepReceipt {    const record = JSON.parse(row.record_json) as RunReservation | StepAuthorization;
    if (row.kind === 'run') {
      const res = record as RunReservation;
      return {
        reservationId: res.reservationId,
        runId: res.runId,
        stepId: res.stepId,
        actionDigest: res.actionDigest,
        committedAt: this.now(),
        mandateIds: res.mandateIds ?? [],
        decisionIds: res.decisionIds ?? [],
        effects: res.effects,
        ...(res.evidence !== undefined ? { evidence: res.evidence } : {}),
      } satisfies RunStepReceipt;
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
    snapshot.totals.committedSteps += 1;
    snapshot.totals.reservedSteps = Math.max(0, snapshot.totals.reservedSteps - 1);
    for (const s of receipt.effects?.spends ?? []) {
      snapshot.totals.spentByToken[s.tokenId] = accumulate(snapshot.totals.spentByToken[s.tokenId], s.amount);
    }
    for (const f of receipt.effects?.fees ?? []) {
      snapshot.totals.feesByToken[f.tokenId] = accumulate(snapshot.totals.feesByToken[f.tokenId], f.amount);
    }
    for (const c of receipt.effects?.channels ?? []) {
      snapshot.totals.outstandingByToken[c.channelId] = accumulate(snapshot.totals.outstandingByToken[c.channelId], '0');
    }
    tx.run('UPDATE autonomy_runs SET snapshot_json = ? WHERE run_id = ?', JSON.stringify(snapshot), runId);
  }

  /** Flip past-deadline `reserved` rows to `unknown` (budget stays HELD). */
  private expireReservations(tx: SqliteTx, now: number, runId?: string): void {
    if (runId === undefined) {
      tx.run(
        "UPDATE autonomy_reservations SET status = 'unknown', abort_reason = 'reservation expired' WHERE status = 'reserved' AND expires_at < ?",
        now,
      );
    } else {
      tx.run(
        "UPDATE autonomy_reservations SET status = 'unknown', abort_reason = 'reservation expired' WHERE status = 'reserved' AND run_id = ? AND expires_at < ?",
        runId, now,
      );
    }
    tx.run(
      `UPDATE autonomy_mandate_usage SET status = 'unknown'
       WHERE status = 'reserved' AND reservation_id IN (
         SELECT reservation_id FROM autonomy_reservations WHERE status = 'unknown'
       )`,
    );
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