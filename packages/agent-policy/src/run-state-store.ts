/**
 * agent-policy/run-state-store.ts — Atomic run session state.
 *
 * One reservation must atomically cover mandate usage, agent-policy
 * rate/amount limits, run budgets, concurrency capacity and the operation
 * nonce. This store is the single place run-level state is kept. The in-memory
 * implementation is correct within one process (single-threaded event loop);
 * a durable implementation (SQLite/Postgres) is a drop-in replacement.
 */

import { amountToAtoms, atomsToAmount } from '@totemsdk/core';
import type { UsageLimit } from '@totemsdk/authority';
import { MemoryStore } from '@totemsdk/storage';
import type { CanonicalAgentAction } from './run.js';
import {
  assertSettlementInstruction,
  releasedUsage,
  sumReservedUsage,
  type ActualConsumptionV1,
  type DispatchState,
  type SettlementInstructionV1,
  type SettlementReceiptFields,
  type TerminalOutcome,
} from './settlement.js';
import {
  applyCommittedTotals,
  bumpAborted,
  bumpReserved,
  cloneRunStateDocument,
  emptyRunStateDocument,
  planAbortStep,
  planCommitStep,
  planReconcileReservation,
  planRecoverReservations,
  planRenewReservation,
  planReserveStep,
  planSettleReservation,
  sortStepReceipts,
  type RunStateDocument,
} from './run-state-transitions.js';

export interface RunSessionTotals {
  committedSteps: number;
  reservedSteps: number;
  abortedSteps: number;
  spentByToken: Record<string, string>;
  feesByToken: Record<string, string>;
  outstandingByToken: Record<string, string>;
  usedNonces: string[];
}

export interface RunStateSnapshot {
  runId: string;
  profileId: string;
  principal: string;
  agentId: string;
  grantProofIds: string[];
  startedAt: number;
  deadlineAt?: number;
  totals: RunSessionTotals;
}

/**
 * RFC-017: a semantic decision reference recorded as inert run evidence. The
 * shape mirrors `@totemsdk/decision`'s `DecisionRefRecord` so `@totemsdk/edge`
 * can pass a verified ref through while agent-policy stays free of a decision
 * runtime dependency. A ref grants nothing and is never evaluated as policy.
 */
export interface DecisionRefEvidence {
  readonly kind: 'decision';
  readonly receiptId: string;
  readonly decisionKind: 'questions' | 'action';
  readonly providerId: string;
  readonly issuedAt: number;
  readonly requestDigest: string;
  readonly stateDigest: string;
  readonly candidateSetDigest: string;
  readonly outputDigest: string;
  readonly selected?: { readonly operation?: string; readonly target?: string };
  readonly verification: 'verified' | 'unverified';
}

/** Evidence captured during preparation/execution and recorded on the receipt. */
export interface RunStepEvidence {
  simulation?: unknown;
  quoteTimestamp?: number;
  executionReceipt?: unknown;
  postconditionsVerified?: boolean;
  /** RFC-017: the semantic decision that motivated this step. */
  decisionRef?: DecisionRefEvidence;
}

export interface RunReservation {
  reservationId: string;
  runId: string;
  stepId: string;
  actionDigest: string;
  /** The action string (for transition validation across steps). */
  stepAction: string;
  /** The authorized step effects (for run-total folding on commit). */
  effects?: import('./run.js').StepEffects;
  reservedAt: number;
  expiresAt: number;
  /**
   * `unknown` = the executor never settled the step (crash/timeout). The
   * budget stays HELD until the host reconciles the outcome explicitly.
   */
  status: 'reserved' | 'committed' | 'aborted' | 'unknown';
  abortReason?: string;
  receipt?: RunStepReceipt;
  /** RFC-017: preparation/execution evidence captured with the reservation. */
  evidence?: RunStepEvidence;
  /** Mandates/decisions that authorized this step. */
  mandateIds?: string[];
  decisionIds?: string[];
  /** Per-mandate usage reserved atomically with the run-state reservation. */
  usageDeltas?: Array<{ mandateId: string; delta: { count: number; amount?: string } }>;
  /** RFC-022 Amendment A: the settlement that closed this reservation. */
  settlementId?: string;
  dispatchState?: DispatchState;
  terminalOutcome?: TerminalOutcome;
  actualConsumption?: ActualConsumptionV1;
}

export interface RunStepReceipt extends SettlementReceiptFields {
  reservationId: string;
  runId: string;
  stepId: string;
  actionDigest: string;
  committedAt: number;
  executionProof?: unknown;
  /** Mandates that authorized this step. */
  mandateIds: string[];
  /** Authority decision ids that authorized this step. */
  decisionIds: string[];
  /** Verified effects — folded into run totals on commit. */
  effects?: import('./run.js').StepEffects;
  /** RFC-017: preparation/execution evidence recorded with this step. */
  evidence?: RunStepEvidence;
}

export interface RunMandateUsage {
  mandateId: string;
  count: number;
  amount?: string;
  status: 'reserved' | 'committed' | 'aborted' | 'unknown';
}

export interface RunMandateUsageEntry {
  reservationId: string;
  mandateId: string;
  count: number;
  amount?: string;
  status: 'reserved' | 'committed' | 'aborted' | 'unknown';
  /** Reservation timestamp used for mandate usage windows. */
  reservedAt: number;
}

/** Mandate ceiling enforced atomically with a run-state reservation (SIM-5). */
export interface RunMandateUsageLimit {
  mandateId: string;
  usageLimit: UsageLimit;
}

export interface RunStateStore {
  createRun(snapshot: RunStateSnapshot): Promise<void>;
  getRun(runId: string): Promise<RunStateSnapshot | undefined>;
  /**
   * Reserve a run step. When `limits` are supplied, mandate usage
   * (committed + reserved + outcome-unknown, across all runs) is checked in
   * the same atomic section as the reservation. Exceeding a limit rejects
   * with `GrantUsageLimitExceededError` and leaves no reservation behind.
   */
  reserveStep(reservation: RunReservation, limits?: RunMandateUsageLimit[]): Promise<void>;
  commitStep(reservationId: string, receipt: RunStepReceipt): Promise<void>;
  abortStep(reservationId: string, reason: string): Promise<void>;
  getReservation(reservationId: string): Promise<RunReservation | undefined>;
  getReceipt(reservationId: string): Promise<RunStepReceipt | undefined>;
  listStepReceipts(runId: string): Promise<RunStepReceipt[]>;
  checkNonce(runId: string, nonce: string): Promise<boolean>;
  /**
   * Conservative reservation recovery (RFC-007 §3.5): a reservation that was
   * never settled before its deadline is classified `unknown` — its budget is
   * HELD, never restored by expiry. Returns every unsettled reservation.
   */
  recoverReservations(runId?: string): Promise<OutOfBandReservation[]>;
  /**
   * Settle a recovered (`unknown`) reservation. The ONLY way an unsettled
   * reservation releases its budget is an explicit `'definitely-not-executed'`
   * reconciliation; `'completed'` commits it and folds the receipt into the
   * run totals.
   */
  reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt; reason?: string },
  ): Promise<void>;
  /**
   * RFC-022 Amendment A: settle by verified dispatch, terminal outcome and
   * actual consumption. Idempotent by `settlementId`; conflicting settlement
   * of an already-closed reservation fails closed.
   */
  settleReservation(instruction: SettlementInstructionV1): Promise<RunStepReceipt>;
  /**
   * Extend a still-reserved lease before expiry. This is a trusted
   * coordinator operation; a renewal never extends an already-expired
   * reservation or an absolute policy ceiling.
   */
  renewReservation(reservationId: string, extendsTo: number, now?: number): Promise<void>;
  /** Per-mandate reserved/actual usage rows for ledger assertions. */
  getMandateUsage(reservationId: string): Promise<RunMandateUsage[]>;
  /**
   * All mandate usage rows for a mandate across every run (committed,
   * reserved, aborted and outcome-unknown). Used for mandate-wide snapshots
   * and ceilings — a mandate is not scoped to one run.
   */
  listMandateUsage(mandateId: string): Promise<RunMandateUsageEntry[]>;
}

export type ReservationSettlementOutcome = 'completed' | 'definitely-not-executed';

/** A reservation surfaced by `recoverReservations()` for out-of-band settlement. */
export interface OutOfBandReservation {
  reservationId: string;
  runId: string;
  stepId: string;
  kind: 'run' | 'grant';
  reservedAt: number;
  expiresAt: number;
}

export interface MemoryRunStateStoreOptions {
  now?: () => number;
}

const MEMORY_STATE_KEY = 'totem:agent-policy:run-state:v1';

function mandateUsageEntriesFromDocument(doc: RunStateDocument, mandateId: string): RunMandateUsageEntry[] {
  const out: RunMandateUsageEntry[] = [];
  for (const [reservationId, rows] of Object.entries(doc.mandateUsage)) {
    const reservation = doc.reservations[reservationId];
    for (const row of rows) {
      if (row.mandateId !== mandateId) continue;
      out.push({
        reservationId,
        mandateId: row.mandateId,
        count: row.count,
        ...(row.amount !== undefined ? { amount: row.amount } : {}),
        status: row.status,
        reservedAt: reservation?.reservedAt ?? 0,
      });
    }
  }
  return out.sort((a, b) => a.reservedAt - b.reservedAt || a.reservationId.localeCompare(b.reservationId));
}

function setUsageStatusInDocument(
  doc: RunStateDocument,
  reservationId: string,
  status: RunMandateUsage['status'],
): void {
  const rows = doc.mandateUsage[reservationId];
  if (!rows) throw new Error(`reservation ${reservationId} has no mandate usage rows`);
  doc.mandateUsage[reservationId] = rows.map((u) => ({ ...u, status }));
}

/**
 * In-memory run-state authority persisted through `@totemsdk/storage`'s
 * `MemoryStore`. Every mutation is an atomic `conditionalUpdate` over the
 * canonical `RunStateDocument`, and all transition rules come from the shared
 * planner module used by `SqliteRunStateStore` (SIM-7).
 */
export class MemoryRunStateStore implements RunStateStore {
  private readonly store: MemoryStore;
  private readonly now: () => number;

  constructor(options?: MemoryRunStateStoreOptions) {
    this.store = new MemoryStore();
    this.now = options?.now ?? (() => Date.now());
  }

  private async mutate<T>(mutator: (doc: RunStateDocument) => T): Promise<T> {
    let result!: T;
    await this.store.conditionalUpdate<RunStateDocument>(MEMORY_STATE_KEY, (current) => {
      const doc = current ? cloneRunStateDocument(current) : emptyRunStateDocument();
      result = mutator(doc);
      return { next: doc };
    });
    return result;
  }

  private async readDocument(): Promise<RunStateDocument | undefined> {
    return (await this.store.get<RunStateDocument>(MEMORY_STATE_KEY)) ?? undefined;
  }

  async createRun(snapshot: RunStateSnapshot): Promise<void> {
    await this.mutate((doc) => {
      if (doc.runs[snapshot.runId]) throw new Error(`run ${snapshot.runId} already exists`);
      doc.runs[snapshot.runId] = structuredClone(snapshot);
    });
  }

  async getRun(runId: string): Promise<RunStateSnapshot | undefined> {
    const doc = await this.readDocument();
    const run = doc?.runs[runId];
    return run ? structuredClone(run) : undefined;
  }

  async reserveStep(reservation: RunReservation, limits?: RunMandateUsageLimit[]): Promise<void> {
    await this.mutate((doc) => {
      const existing = doc.reservations[reservation.reservationId];
      const plan = planReserveStep(
        reservation,
        existing?.status,
        limits,
        (mandateId) => mandateUsageEntriesFromDocument(doc, mandateId),
      );
      if (plan.kind === 'noop') return;
      doc.reservations[reservation.reservationId] = structuredClone(reservation);
      doc.mandateUsage[reservation.reservationId] = plan.usageRows;
      const run = doc.runs[reservation.runId];
      if (run) bumpReserved(run.totals);
    });
  }

  async commitStep(reservationId: string, receipt: RunStepReceipt): Promise<void> {
    let expiryError: string | undefined;
    await this.mutate((doc) => {
      const reservation = doc.reservations[reservationId];
      if (!reservation) throw new Error(`reservation ${reservationId} not found`);
      const plan = planCommitStep(reservation, receipt, this.now());
      if (plan.kind === 'expired') {
        reservation.status = plan.reservationPatch.status;
        reservation.abortReason = plan.reservationPatch.abortReason;
        setUsageStatusInDocument(doc, reservationId, plan.mandateUsageStatus);
        expiryError = plan.error;
        return;
      }
      reservation.status = plan.reservationPatch.status;
      reservation.receipt = plan.reservationPatch.receipt;
      doc.receipts[reservationId] = receipt;
      setUsageStatusInDocument(doc, reservationId, plan.mandateUsageStatus);
      const run = doc.runs[reservation.runId];
      if (run) applyCommittedTotals(run.totals, receipt.effects);
    });
    if (expiryError) throw new Error(expiryError);
  }

  async abortStep(reservationId: string, reason: string): Promise<void> {
    await this.mutate((doc) => {
      const reservation = doc.reservations[reservationId];
      if (!reservation) throw new Error(`reservation ${reservationId} not found`);
      const plan = planAbortStep(reservation, reason);
      if (plan.kind === 'noop') return;
      reservation.status = plan.reservationPatch.status;
      reservation.abortReason = plan.reservationPatch.abortReason;
      setUsageStatusInDocument(doc, reservationId, plan.mandateUsageStatus);
      const run = doc.runs[reservation.runId];
      if (run) bumpAborted(run.totals);
    });
  }

  async getReservation(reservationId: string): Promise<RunReservation | undefined> {
    const doc = await this.readDocument();
    const reservation = doc?.reservations[reservationId];
    return reservation ? structuredClone(reservation) : undefined;
  }

  async getReceipt(reservationId: string): Promise<RunStepReceipt | undefined> {
    const doc = await this.readDocument();
    const receipt = doc?.receipts[reservationId];
    return receipt ? structuredClone(receipt) : undefined;
  }

  async listStepReceipts(runId: string): Promise<RunStepReceipt[]> {
    const doc = await this.readDocument();
    if (!doc) return [];
    const out: RunStepReceipt[] = [];
    for (const reservation of Object.values(doc.reservations)) {
      if (reservation.runId === runId && reservation.status === 'committed' && reservation.receipt) {
        out.push(structuredClone(reservation.receipt));
      }
    }
    return sortStepReceipts(out);
  }

  async checkNonce(runId: string, nonce: string): Promise<boolean> {
    return this.mutate((doc) => {
      const run = doc.runs[runId];
      if (!run) throw new Error(`run ${runId} not found`);
      if (run.totals.usedNonces.includes(nonce)) return false;
      run.totals.usedNonces.push(nonce);
      return true;
    });
  }

  async recoverReservations(runId?: string): Promise<OutOfBandReservation[]> {
    return this.mutate((doc) => {
      const items = Object.values(doc.reservations).map((reservation) => ({
        reservationId: reservation.reservationId,
        runId: reservation.runId,
        stepId: reservation.stepId,
        kind: 'run' as const,
        status: reservation.status,
        reservedAt: reservation.reservedAt,
        expiresAt: reservation.expiresAt,
      }));
      const plan = planRecoverReservations(items, this.now(), runId);
      for (const expired of plan.expired) {
        const reservation = doc.reservations[expired.reservationId];
        reservation.status = 'unknown';
        if (reservation.abortReason === undefined) reservation.abortReason = expired.abortReason;
        setUsageStatusInDocument(doc, expired.reservationId, expired.mandateUsageStatus);
      }
      return plan.outOfBand;
    });
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt; reason?: string },
  ): Promise<void> {
    await this.mutate((doc) => {
      const reservation = doc.reservations[reservationId];
      if (!reservation) throw new Error(`reservation ${reservationId} not found`);
      const plan = planReconcileReservation(reservation, outcome, opts, this.now());
      reservation.status = plan.reservationPatch.status;
      reservation.abortReason = plan.reservationPatch.abortReason;
      if (plan.kind === 'completed') {
        reservation.receipt = plan.receipt;
        doc.receipts[reservationId] = plan.receipt;
      }
      setUsageStatusInDocument(doc, reservationId, plan.mandateUsageStatus);
      const run = doc.runs[reservation.runId];
      if (run) {
        if (plan.runEffect === 'aborted') bumpAborted(run.totals);
        else applyCommittedTotals(run.totals, plan.receipt.effects);
      }
    });
  }

  async settleReservation(instruction: SettlementInstructionV1): Promise<RunStepReceipt> {
    return this.mutate((doc) => {
      const reservation = doc.reservations[instruction.reservationId];
      if (!reservation) throw new Error(`reservation ${instruction.reservationId} not found`);
      const existingRows = doc.mandateUsage[instruction.reservationId] ?? [];
      const plan = planSettleReservation(reservation, existingRows, instruction, this.now());
      if (plan.kind === 'replay') return plan.receipt;
      const patch = plan.reservationPatch;
      reservation.status = patch.status;
      reservation.receipt = patch.receipt;
      reservation.settlementId = patch.settlementId;
      reservation.dispatchState = patch.dispatchState;
      reservation.terminalOutcome = patch.terminalOutcome;
      if (patch.actualConsumption !== undefined) reservation.actualConsumption = patch.actualConsumption;
      if (patch.abortReason !== undefined) reservation.abortReason = patch.abortReason;
      else delete reservation.abortReason;
      doc.receipts[instruction.reservationId] = plan.receipt;
      doc.mandateUsage[instruction.reservationId] = plan.mandateUsageRows.map((u) => ({ ...u }));
      const run = doc.runs[reservation.runId];
      if (run) {
        if (plan.runEffect === 'aborted') bumpAborted(run.totals);
        else applyCommittedTotals(run.totals, plan.receipt.effects);
      }
      return plan.receipt;
    });
  }

  async renewReservation(reservationId: string, extendsTo: number, now: number = this.now()): Promise<void> {
    let expiryError: string | undefined;
    await this.mutate((doc) => {
      const reservation = doc.reservations[reservationId];
      if (!reservation) throw new Error(`reservation ${reservationId} not found`);
      const plan = planRenewReservation(reservation, extendsTo, now);
      if (plan.kind === 'expired') {
        reservation.status = plan.reservationPatch.status;
        reservation.abortReason = plan.reservationPatch.abortReason;
        setUsageStatusInDocument(doc, reservationId, plan.mandateUsageStatus);
        expiryError = plan.error;
        return;
      }
      reservation.expiresAt = plan.expiresAt;
    });
    if (expiryError) throw new Error(expiryError);
  }

  async getMandateUsage(reservationId: string): Promise<RunMandateUsage[]> {
    const doc = await this.readDocument();
    return (doc?.mandateUsage[reservationId] ?? []).map((u) => ({ ...u }));
  }

  async listMandateUsage(mandateId: string): Promise<RunMandateUsageEntry[]> {
    const doc = await this.readDocument();
    if (!doc) return [];
    return mandateUsageEntriesFromDocument(doc, mandateId);
  }
}

/** Decimal-safe token/amount accumulation (MiniNumber precision, 44dp). */
function toScaled(v: string): bigint {
  try {
    return amountToAtoms(v);
  } catch {
    return 0n;
  }
}

function fromScaled(n: bigint): string {
  return n < 0n ? `-${atomsToAmount(-n)}` : atomsToAmount(n);
}

export function accumulate(a: string | undefined, b: string): string {
  return fromScaled(toScaled(a ?? '0') + toScaled(b));
}
