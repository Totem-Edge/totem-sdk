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

export interface RunStateStore {
  createRun(snapshot: RunStateSnapshot): Promise<void>;
  getRun(runId: string): Promise<RunStateSnapshot | undefined>;
  reserveStep(reservation: RunReservation): Promise<void>;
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

export class MemoryRunStateStore implements RunStateStore {
  private readonly runs = new Map<string, RunStateSnapshot>();
  private readonly reservations = new Map<string, RunReservation>();
  private readonly receipts = new Map<string, RunStepReceipt>();
  private readonly mandateUsage = new Map<string, RunMandateUsage[]>();
  private readonly now: () => number;

  constructor(options?: MemoryRunStateStoreOptions) {
    this.now = options?.now ?? (() => Date.now());
  }

  async createRun(snapshot: RunStateSnapshot): Promise<void> {
    if (this.runs.has(snapshot.runId)) {
      throw new Error(`run ${snapshot.runId} already exists`);
    }
    this.runs.set(snapshot.runId, snapshot);
  }

  async getRun(runId: string): Promise<RunStateSnapshot | undefined> {
    return this.runs.get(runId);
  }

  async reserveStep(reservation: RunReservation): Promise<void> {
    const existing = this.reservations.get(reservation.reservationId);
    if (existing && existing.status === 'reserved') return;
    this.reservations.set(reservation.reservationId, reservation);
    this.mandateUsage.set(
      reservation.reservationId,
      (reservation.usageDeltas ?? []).map((u) => ({
        mandateId: u.mandateId,
        count: u.delta.count,
        ...(u.delta.amount !== undefined ? { amount: u.delta.amount } : {}),
        status: 'reserved' as const,
      })),
    );
    const run = this.runs.get(reservation.runId);
    if (run) {
      run.totals.reservedSteps += 1;
    }
  }

  async commitStep(reservationId: string, receipt: RunStepReceipt): Promise<void> {
    const res = this.reservations.get(reservationId);
    if (!res) throw new Error(`reservation ${reservationId} not found`);
    if (res.status !== 'reserved') throw new Error(`reservation ${reservationId} is in status '${res.status}'`);
    if (this.now() > res.expiresAt) {
      // Conservative: an expired, unsettled reservation is outcome-unknown.
      // Its budget stays HELD until the host reconciles it explicitly.
      res.status = 'unknown';
      throw new Error(`reservation ${reservationId} has expired`);
    }
    res.status = 'committed';
    res.receipt = receipt;
    this.receipts.set(reservationId, receipt);
    // RFC-022-A A21: the mandate usage row follows the reservation transition
    // in both authorities (SQLite already did this).
    this.setMandateUsageStatus(reservationId, 'committed');

    const run = this.runs.get(res.runId);
    if (run) {
      run.totals.committedSteps += 1;
      run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
      // Fold verified step effects into run totals.
      for (const s of receipt.effects?.spends ?? []) {
        run.totals.spentByToken[s.tokenId] = accumulate(run.totals.spentByToken[s.tokenId], s.amount);
      }
      for (const f of receipt.effects?.fees ?? []) {
        run.totals.feesByToken[f.tokenId] = accumulate(run.totals.feesByToken[f.tokenId], f.amount);
      }
      for (const c of receipt.effects?.channels ?? []) {
        run.totals.outstandingByToken[c.channelId] = accumulate(run.totals.outstandingByToken[c.channelId], '0');
      }
    }
  }

  async abortStep(reservationId: string, reason: string): Promise<void> {
    const res = this.reservations.get(reservationId);
    if (!res) throw new Error(`reservation ${reservationId} not found`);
    if (res.status !== 'reserved') return;
    res.status = 'aborted';
    res.abortReason = reason;
    this.setMandateUsageStatus(reservationId, 'aborted');
    const run = this.runs.get(res.runId);
    if (run) {
      run.totals.abortedSteps += 1;
      run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
    }
  }

  async getReservation(reservationId: string): Promise<RunReservation | undefined> {
    return this.reservations.get(reservationId);
  }

  async getReceipt(reservationId: string): Promise<RunStepReceipt | undefined> {
    return this.receipts.get(reservationId);
  }

  async listStepReceipts(runId: string): Promise<RunStepReceipt[]> {
    const out: RunStepReceipt[] = [];
    for (const r of this.reservations.values()) {
      if (r.runId === runId && r.status === 'committed' && r.receipt) out.push(r.receipt);
    }
    return out.sort((a, b) => a.committedAt - b.committedAt);
  }

  async checkNonce(runId: string, nonce: string): Promise<boolean> {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    if (run.totals.usedNonces.includes(nonce)) return false;
    run.totals.usedNonces.push(nonce);
    return true;
  }

  async recoverReservations(runId?: string): Promise<OutOfBandReservation[]> {
    const now = this.now();
    const unsettled: OutOfBandReservation[] = [];
    for (const res of this.reservations.values()) {
      if (runId !== undefined && res.runId !== runId) continue;
      if (res.status === 'reserved' && now > res.expiresAt) {
        // Outcome-unknown — hold the budget until the host reconciles.
        res.status = 'unknown';
        this.setMandateUsageStatus(res.reservationId, 'unknown');
        if (res.abortReason === undefined) res.abortReason = 'reservation expired';
      }
      if (res.status === 'unknown') {
        unsettled.push({ reservationId: res.reservationId, runId: res.runId, stepId: res.stepId, kind: 'run', reservedAt: res.reservedAt, expiresAt: res.expiresAt });
      }
    }
    return unsettled;
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt; reason?: string },
  ): Promise<void> {
    const res = this.reservations.get(reservationId);
    if (!res) throw new Error(`reservation ${reservationId} not found`);
    if (res.status === 'reserved' && this.now() > res.expiresAt) {
      res.status = 'unknown';
    }
    if (res.status !== 'unknown') throw new Error(`reservation ${reservationId} is in status '${res.status}' — only unsettled reservations reconcile`);

    if (outcome === 'definitely-not-executed') {
      res.status = 'aborted';
      res.abortReason = opts?.reason ?? 'reconciled: definitely not executed';
      this.setMandateUsageStatus(reservationId, 'aborted');
      const run = this.runs.get(res.runId);
      if (run) {
        run.totals.abortedSteps += 1;
        run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
      }
      return;
    }

    const receipt: RunStepReceipt = opts?.receipt ?? {
      reservationId: res.reservationId,
      runId: res.runId,
      stepId: res.stepId,
      actionDigest: res.actionDigest,
      committedAt: this.now(),
      mandateIds: res.mandateIds ?? [],
      decisionIds: res.decisionIds ?? [],
      effects: res.effects,
      ...(res.evidence !== undefined ? { evidence: res.evidence } : {}),
    };
    res.status = 'committed';
    res.receipt = receipt;
    this.receipts.set(reservationId, receipt);
    // RFC-022-A A21: the mandate usage row follows the reservation transition
    // in both authorities (SQLite already did this).
    this.setMandateUsageStatus(reservationId, 'committed');

    const run = this.runs.get(res.runId);
    if (run) {
      run.totals.committedSteps += 1;
      run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
      for (const s of receipt.effects?.spends ?? []) {
        run.totals.spentByToken[s.tokenId] = accumulate(run.totals.spentByToken[s.tokenId], s.amount);
      }
      for (const f of receipt.effects?.fees ?? []) {
        run.totals.feesByToken[f.tokenId] = accumulate(run.totals.feesByToken[f.tokenId], f.amount);
      }
      for (const c of receipt.effects?.channels ?? []) {
        run.totals.outstandingByToken[c.channelId] = accumulate(run.totals.outstandingByToken[c.channelId], '0');
      }
    }
  }

  async settleReservation(instruction: SettlementInstructionV1): Promise<RunStepReceipt> {
    const res = this.reservations.get(instruction.reservationId);
    if (!res) throw new Error(`reservation ${instruction.reservationId} not found`);

    // Idempotent replay: the same settlement id returns the persisted receipt.
    if (res.receipt?.settlementId === instruction.settlementId) return res.receipt;
    if (res.status === 'committed' || res.status === 'aborted') {
      throw new Error(
        `reservation ${instruction.reservationId} is already settled; conflicting settlement ${instruction.settlementId}`,
      );
    }

    // A terminal event after TTL is still settleable through this recovery path.
    if (res.status === 'reserved' && this.now() > res.expiresAt) {
      res.status = 'unknown';
      res.abortReason = 'reservation expired';
    }

    assertSettlementInstruction(instruction, res.effects, res.usageDeltas ?? []);

    const reserved = sumReservedUsage(res.usageDeltas);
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
        ? res.effects
        : {
          spends: instruction.actual?.spends ?? [],
          ...(instruction.actual?.fees !== undefined ? { fees: instruction.actual.fees } : {}),
          channels: [],
        };

    const receipt: RunStepReceipt = {
      reservationId: res.reservationId,
      runId: res.runId,
      stepId: res.stepId,
      actionDigest: res.actionDigest,
      committedAt: this.now(),
      mandateIds: res.mandateIds ?? [],
      decisionIds: res.decisionIds ?? [],
      effects,
      ...(res.evidence !== undefined ? { evidence: res.evidence } : {}),
      settlementId: instruction.settlementId,
      dispatchState: instruction.dispatchState,
      terminalOutcome: instruction.terminalOutcome,
      ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
      reservedUsage: reserved,
      releasedUsage: released,
    };

    res.receipt = receipt;
    res.settlementId = instruction.settlementId;
    res.dispatchState = instruction.dispatchState;
    res.terminalOutcome = instruction.terminalOutcome;
    if (instruction.actual !== undefined) res.actualConsumption = instruction.actual;
    this.receipts.set(res.reservationId, receipt);

    const run = this.runs.get(res.runId);
    if (instruction.disposition === 'release-nonexecution') {
      res.status = 'aborted';
      res.abortReason = `settled: ${instruction.terminalOutcome} (not dispatched)`;
      if (run) {
        run.totals.abortedSteps += 1;
        run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
      }
      this.mandateUsage.set(res.reservationId, (this.mandateUsage.get(res.reservationId) ?? [])
        .map((u) => ({ ...u, status: 'aborted' as const })));
    } else {
      res.status = 'committed';
      if (run) {
        run.totals.committedSteps += 1;
        run.totals.reservedSteps = Math.max(0, run.totals.reservedSteps - 1);
        for (const s of receipt.effects?.spends ?? []) {
          run.totals.spentByToken[s.tokenId] = accumulate(run.totals.spentByToken[s.tokenId], s.amount);
        }
        for (const f of receipt.effects?.fees ?? []) {
          run.totals.feesByToken[f.tokenId] = accumulate(run.totals.feesByToken[f.tokenId], f.amount);
        }
        for (const c of receipt.effects?.channels ?? []) {
          run.totals.outstandingByToken[c.channelId] = accumulate(run.totals.outstandingByToken[c.channelId], '0');
        }
      }
      const actualByMandate = new Map((instruction.actual?.mandateUsage ?? []).map((u) => [u.mandateId, u]));
      this.mandateUsage.set(res.reservationId, (this.mandateUsage.get(res.reservationId) ?? [])
        .map((u) => {
          if (instruction.disposition === 'commit-reserved') {
            return { ...u, status: 'committed' as const };
          }
          const actual = actualByMandate.get(u.mandateId);
          return {
            mandateId: u.mandateId,
            count: actual?.count ?? 0,
            ...(actual?.amount !== undefined ? { amount: actual.amount } : {}),
            status: 'committed' as const,
          };
        }));
    }

    return receipt;
  }

  async renewReservation(reservationId: string, extendsTo: number, now: number = this.now()): Promise<void> {
    const res = this.reservations.get(reservationId);
    if (!res) throw new Error(`reservation ${reservationId} not found`);
    if (res.status !== 'reserved') {
      throw new Error(`reservation ${reservationId} is in status '${res.status}' — only reserved leases renew`);
    }
    if (now > res.expiresAt) {
      res.status = 'unknown';
      throw new Error(`reservation ${reservationId} has expired and requires reconciliation, not renewal`);
    }
    if (!Number.isFinite(extendsTo) || extendsTo <= res.expiresAt) {
      throw new Error(`reservation ${reservationId} renewal must extend past ${res.expiresAt}`);
    }
    res.expiresAt = extendsTo;
  }

  async getMandateUsage(reservationId: string): Promise<RunMandateUsage[]> {
    return (this.mandateUsage.get(reservationId) ?? []).map((u) => ({ ...u }));
  }

  /** Keep the mandate usage row in lock-step with its reservation. */
  private setMandateUsageStatus(
    reservationId: string,
    status: RunMandateUsage['status'],
  ): void {
    const rows = this.mandateUsage.get(reservationId);
    if (!rows) {
      throw new Error(`reservation ${reservationId} has no mandate usage rows`);
    }
    this.mandateUsage.set(reservationId, rows.map((u) => ({ ...u, status })));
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
