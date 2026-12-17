/**
 * Shared run-state transition engine (SIM-7 refactor).
 *
 * Both the in-memory (backed by `@totemsdk/storage` `MemoryStore`) and SQLite
 * run-state authorities call these pure planners so reservation, mandate-usage
 * and receipt transitions cannot drift between implementations. Persistence
 * and atomicity stay with the storage adapter; business rules live here once.
 */

import { amountToAtoms, atomsToAmount } from '@totemsdk/core';
import type { UsageLimit } from '@totemsdk/authority';
import {
  assertUsageWithinLimit,
  sumUsageEntries,
  type UsageLimitEntry,
} from './usage-limits.js';

export { assertUsageWithinLimit, sumUsageEntries } from './usage-limits.js';
import type { StepEffects } from './run.js';
import {
  assertSettlementInstruction,
  releasedUsage,
  sumReservedUsage,
  type ActualConsumptionV1,
  type DispatchState,
  type SettlementInstructionV1,
  type TerminalOutcome,
} from './settlement.js';
import type {
  OutOfBandReservation,
  ReservationSettlementOutcome,
  RunMandateUsage,
  RunMandateUsageLimit,
  RunReservation,
  RunSessionTotals,
  RunStateSnapshot,
  RunStepReceipt,
} from './run-state-store.js';

/** Canonical in-memory run-state document persisted through `MemoryStore`. */
export interface RunStateDocument {
  runs: Record<string, RunStateSnapshot>;
  reservations: Record<string, RunReservation>;
  receipts: Record<string, RunStepReceipt>;
  mandateUsage: Record<string, RunMandateUsage[]>;
}

export function emptyRunStateDocument(): RunStateDocument {
  return { runs: {}, reservations: {}, receipts: {}, mandateUsage: {} };
}

export function cloneRunStateDocument(doc: RunStateDocument): RunStateDocument {
  return structuredClone(doc);
}

export function buildMandateUsageRows(reservation: RunReservation): RunMandateUsage[] {
  return (reservation.usageDeltas ?? []).map((u) => ({
    mandateId: u.mandateId,
    count: u.delta.count,
    ...(u.delta.amount !== undefined ? { amount: u.delta.amount } : {}),
    status: 'reserved' as const,
  }));
}

export function mandateDeltaForReservation(
  reservation: RunReservation,
  mandateId: string,
): { count: number; amount?: string } {
  let count = 0;
  let amount: bigint | undefined;
  for (const u of reservation.usageDeltas ?? []) {
    if (u.mandateId !== mandateId) continue;
    count += u.delta.count;
    if (u.delta.amount !== undefined) {
      amount = (amount ?? 0n) + BigInt(u.delta.amount);
    }
  }
  return { count, ...(amount !== undefined ? { amount: amount.toString() } : {}) };
}

export function planReserveStep(
  reservation: RunReservation,
  existingStatus: string | undefined,
  limits: RunMandateUsageLimit[] | undefined,
  usageEntriesFor: (mandateId: string) => ReadonlyArray<{
    count: number;
    amount?: string;
    status: RunMandateUsage['status'];
    reservedAt: number;
  }>,
):
  | { kind: 'noop' }
  | { kind: 'reserve'; usageRows: RunMandateUsage[] } {
  if (existingStatus === 'reserved') return { kind: 'noop' };
  for (const { mandateId, usageLimit } of limits ?? []) {
    const delta = mandateDeltaForReservation(reservation, mandateId);
    assertUsageWithinLimit(
      mandateId,
      usageEntriesFor(mandateId),
      delta,
      usageLimit,
      reservation.reservedAt,
    );
  }
  return { kind: 'reserve', usageRows: buildMandateUsageRows(reservation) };
}

export function bumpReserved(totals: RunSessionTotals): void {
  totals.reservedSteps += 1;
}

export function bumpAborted(totals: RunSessionTotals): void {
  totals.abortedSteps += 1;
  totals.reservedSteps = Math.max(0, totals.reservedSteps - 1);
}

export function foldReceiptEffects(totals: RunSessionTotals, effects: StepEffects | undefined): void {
  for (const s of effects?.spends ?? []) {
    totals.spentByToken[s.tokenId] = accumulateDecimal(totals.spentByToken[s.tokenId], s.amount);
  }
  for (const f of effects?.fees ?? []) {
    totals.feesByToken[f.tokenId] = accumulateDecimal(totals.feesByToken[f.tokenId], f.amount);
  }
  for (const c of effects?.channels ?? []) {
    totals.outstandingByToken[c.channelId] = accumulateDecimal(totals.outstandingByToken[c.channelId], '0');
  }
}

export function applyCommittedTotals(totals: RunSessionTotals, effects: StepEffects | undefined): void {
  totals.committedSteps += 1;
  totals.reservedSteps = Math.max(0, totals.reservedSteps - 1);
  foldReceiptEffects(totals, effects);
}

export function sortStepReceipts(receipts: RunStepReceipt[]): RunStepReceipt[] {
  return receipts.sort(
    (a, b) => a.committedAt - b.committedAt || a.reservationId.localeCompare(b.reservationId),
  );
}

export function synthesizeRunReceipt(reservation: RunReservation, now: number): RunStepReceipt {
  return {
    reservationId: reservation.reservationId,
    runId: reservation.runId,
    stepId: reservation.stepId,
    actionDigest: reservation.actionDigest,
    committedAt: now,
    mandateIds: reservation.mandateIds ?? [],
    decisionIds: reservation.decisionIds ?? [],
    effects: reservation.effects,
    ...(reservation.evidence !== undefined ? { evidence: reservation.evidence } : {}),
  };
}

export type PlanCommitStep =
  | {
    kind: 'expired';
    error: string;
    reservationPatch: { status: 'unknown'; abortReason: string };
    mandateUsageStatus: 'unknown';
  }
  | {
    kind: 'committed';
    reservationPatch: { status: 'committed'; receipt: RunStepReceipt };
    mandateUsageStatus: 'committed';
    receipt: RunStepReceipt;
  };

export function planCommitStep(
  reservation: RunReservation,
  receipt: RunStepReceipt,
  now: number,
): PlanCommitStep {
  if (reservation.status !== 'reserved') {
    throw new Error(`reservation ${reservation.reservationId} is in status '${reservation.status}'`);
  }
  if (now > reservation.expiresAt) {
    return {
      kind: 'expired',
      error: `reservation ${reservation.reservationId} has expired`,
      reservationPatch: { status: 'unknown', abortReason: 'reservation expired' },
      mandateUsageStatus: 'unknown',
    };
  }
  return {
    kind: 'committed',
    reservationPatch: { status: 'committed', receipt },
    mandateUsageStatus: 'committed',
    receipt,
  };
}

export type PlanAbortStep =
  | { kind: 'noop' }
  | {
    kind: 'aborted';
    reservationPatch: { status: 'aborted'; abortReason: string };
    mandateUsageStatus: 'aborted';
  };

export function planAbortStep(reservation: RunReservation, reason: string): PlanAbortStep {
  if (reservation.status !== 'reserved') return { kind: 'noop' };
  return {
    kind: 'aborted',
    reservationPatch: { status: 'aborted', abortReason: reason },
    mandateUsageStatus: 'aborted',
  };
}

export interface RecoverableReservation {
  reservationId: string;
  runId: string;
  stepId: string;
  kind: 'run' | 'grant';
  status: RunReservation['status'];
  reservedAt: number;
  expiresAt: number;
}

export function planRecoverReservations(
  items: ReadonlyArray<RecoverableReservation>,
  now: number,
  runId?: string,
): { expired: Array<{ reservationId: string; abortReason: string; mandateUsageStatus: 'unknown' }>; outOfBand: OutOfBandReservation[] } {
  const expired: Array<{ reservationId: string; abortReason: string; mandateUsageStatus: 'unknown' }> = [];
  const outOfBand: OutOfBandReservation[] = [];
  const expiredIds = new Set<string>();
  for (const item of items) {
    if (runId !== undefined && item.runId !== runId) continue;
    if (item.status === 'reserved' && now > item.expiresAt) {
      expired.push({
        reservationId: item.reservationId,
        abortReason: 'reservation expired',
        mandateUsageStatus: 'unknown',
      });
      expiredIds.add(item.reservationId);
    }
    if (item.status === 'unknown' || expiredIds.has(item.reservationId)) {
      outOfBand.push({
        reservationId: item.reservationId,
        runId: item.runId,
        stepId: item.stepId,
        kind: item.kind,
        reservedAt: item.reservedAt,
        expiresAt: item.expiresAt,
      });
    }
  }
  outOfBand.sort(
    (a, b) => a.reservedAt - b.reservedAt || a.reservationId.localeCompare(b.reservationId),
  );
  return { expired, outOfBand };
}

export type PlanReconcileReservation =
  | {
    kind: 'aborted';
    reservationPatch: { status: 'aborted'; abortReason: string };
    mandateUsageStatus: 'aborted';
    runEffect: 'aborted';
  }
  | {
    kind: 'completed';
    reservationPatch: { status: 'committed'; receipt: RunStepReceipt; abortReason: undefined };
    mandateUsageStatus: 'committed';
    runEffect: 'committed';
    receipt: RunStepReceipt;
  };

export function planReconcileReservation(
  reservation: RunReservation,
  outcome: ReservationSettlementOutcome,
  opts: { receipt?: RunStepReceipt; reason?: string } | undefined,
  now: number,
): PlanReconcileReservation {
  let effectiveStatus = reservation.status;
  if (effectiveStatus === 'reserved' && now > reservation.expiresAt) {
    effectiveStatus = 'unknown';
  }
  if (effectiveStatus !== 'unknown') {
    throw new Error(
      `reservation ${reservation.reservationId} is in status '${reservation.status}' — only unsettled reservations reconcile`,
    );
  }
  if (outcome === 'definitely-not-executed') {
    return {
      kind: 'aborted',
      reservationPatch: {
        status: 'aborted',
        abortReason: opts?.reason ?? 'reconciled: definitely not executed',
      },
      mandateUsageStatus: 'aborted',
      runEffect: 'aborted',
    };
  }
  const receipt = opts?.receipt ?? synthesizeRunReceipt(reservation, now);
  return {
    kind: 'completed',
    reservationPatch: { status: 'committed', receipt, abortReason: undefined },
    mandateUsageStatus: 'committed',
    runEffect: 'committed',
    receipt,
  };
}

export interface PlanSettleReservation {
  kind: 'replay' | 'settled';
  receipt: RunStepReceipt;
  reservationPatch: {
    status: 'aborted' | 'committed';
    receipt: RunStepReceipt;
    abortReason?: string;
    settlementId: string;
    dispatchState: DispatchState;
    terminalOutcome: TerminalOutcome;
    actualConsumption?: ActualConsumptionV1;
  };
  mandateUsageStatus: 'aborted' | 'committed';
  mandateUsageRows: RunMandateUsage[];
  runEffect: 'aborted' | 'committed';
}

export function planSettleReservation(
  reservation: RunReservation,
  existingUsageRows: RunMandateUsage[],
  instruction: SettlementInstructionV1,
  now: number,
): PlanSettleReservation {
  // Idempotent replay: the same settlement id returns the persisted receipt.
  if (reservation.receipt?.settlementId === instruction.settlementId) {
    return {
      kind: 'replay',
      receipt: reservation.receipt,
      reservationPatch: {
        status: reservation.status === 'aborted' ? 'aborted' : 'committed',
        receipt: reservation.receipt,
        ...(reservation.abortReason !== undefined ? { abortReason: reservation.abortReason } : {}),
        settlementId: instruction.settlementId,
        dispatchState: instruction.dispatchState,
        terminalOutcome: instruction.terminalOutcome,
        ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
      },
      mandateUsageStatus: reservation.receipt ? 'committed' : 'aborted',
      mandateUsageRows: existingUsageRows,
      runEffect: reservation.status === 'aborted' ? 'aborted' : 'committed',
    };
  }
  if (reservation.status === 'committed' || reservation.status === 'aborted') {
    throw new Error(
      `reservation ${instruction.reservationId} is already settled; conflicting settlement ${instruction.settlementId}`,
    );
  }

  // Validate before any state mutation (SQLite already rolls back on throw;
  // memory must not persist an expiry classification for a rejected settle).
  assertSettlementInstruction(instruction, reservation.effects, reservation.usageDeltas ?? []);

  const reserved = sumReservedUsage(reservation.usageDeltas);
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
      ? reservation.effects
      : {
        spends: instruction.actual?.spends ?? [],
        ...(instruction.actual?.fees !== undefined ? { fees: instruction.actual.fees } : {}),
        channels: [],
      };

  const receipt: RunStepReceipt = {
    reservationId: reservation.reservationId,
    runId: reservation.runId,
    stepId: reservation.stepId,
    actionDigest: reservation.actionDigest,
    committedAt: now,
    mandateIds: reservation.mandateIds ?? [],
    decisionIds: reservation.decisionIds ?? [],
    effects,
    ...(reservation.evidence !== undefined ? { evidence: reservation.evidence } : {}),
    settlementId: instruction.settlementId,
    dispatchState: instruction.dispatchState,
    terminalOutcome: instruction.terminalOutcome,
    ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
    reservedUsage: reserved,
    releasedUsage: released,
  };

  if (instruction.disposition === 'release-nonexecution') {
    return {
      kind: 'settled',
      receipt,
      reservationPatch: {
        status: 'aborted',
        receipt,
        abortReason: `settled: ${instruction.terminalOutcome} (not dispatched)`,
        settlementId: instruction.settlementId,
        dispatchState: instruction.dispatchState,
        terminalOutcome: instruction.terminalOutcome,
        ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
      },
      mandateUsageStatus: 'aborted',
      mandateUsageRows: existingUsageRows.map((u) => ({ ...u, status: 'aborted' as const })),
      runEffect: 'aborted',
    };
  }

  const actualByMandate = new Map((instruction.actual?.mandateUsage ?? []).map((u) => [u.mandateId, u]));
  const mandateUsageRows = existingUsageRows.map((u) => {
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
  });

  return {
    kind: 'settled',
    receipt,
    reservationPatch: {
      status: 'committed',
      receipt,
      settlementId: instruction.settlementId,
      dispatchState: instruction.dispatchState,
      terminalOutcome: instruction.terminalOutcome,
      ...(instruction.actual !== undefined ? { actualConsumption: instruction.actual } : {}),
    },
    mandateUsageStatus: 'committed',
    mandateUsageRows,
    runEffect: 'committed',
  };
}

export type PlanRenewReservation =
  | {
    kind: 'expired';
    error: string;
    reservationPatch: { status: 'unknown'; abortReason: string };
    mandateUsageStatus: 'unknown';
  }
  | { kind: 'extended'; expiresAt: number };

export function planRenewReservation(
  reservation: RunReservation,
  extendsTo: number,
  now: number,
): PlanRenewReservation {
  if (reservation.status !== 'reserved') {
    throw new Error(
      `reservation ${reservation.reservationId} is in status '${reservation.status}' — only reserved leases renew`,
    );
  }
  if (now > reservation.expiresAt) {
    return {
      kind: 'expired',
      error: `reservation ${reservation.reservationId} has expired and requires reconciliation, not renewal`,
      reservationPatch: { status: 'unknown', abortReason: 'reservation expired' },
      mandateUsageStatus: 'unknown',
    };
  }
  if (!Number.isFinite(extendsTo) || extendsTo <= reservation.expiresAt) {
    throw new Error(`reservation ${reservation.reservationId} renewal must extend past ${reservation.expiresAt}`);
  }
  return { kind: 'extended', expiresAt: extendsTo };
}

/** Decimal-safe token/amount accumulation (MiniNumber precision, 44dp). */
function accumulateDecimal(a: string | undefined, b: string): string {
  let av = 0n;
  let bv = 0n;
  try { av = amountToAtoms(a ?? '0'); } catch { /* invalid treated as zero */ }
  try { bv = amountToAtoms(b); } catch { /* invalid treated as zero */ }
  const sum = av + bv;
  return sum < 0n ? `-${atomsToAmount(-sum)}` : atomsToAmount(sum);
}
