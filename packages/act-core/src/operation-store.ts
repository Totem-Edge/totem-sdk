/**
 * RFC-010 §6.6 — durable device-operation records.
 *
 * Edge's `stepId`/`nonce` replay-protect *authorization*; they do not give
 * device actuation an at-most-once guarantee. This store persists a record per
 * deterministic `operationId` (see `computeOperationId`) over the shared
 * `@totemsdk/storage` revision-CAS snapshot, so a re-submitted or retried
 * action resolves to the same record, concurrent double-submits are serialized,
 * and the outcome survives restart.
 */

import {
  createRevisionedSnapshotStore,
  type RevisionedSnapshotStore,
} from '@totemsdk/storage/snapshot';
import type { StorageAdapterWithCapabilities, CasStore, WriteAckMode } from '@totemsdk/storage/types';
import { StorageError } from '@totemsdk/storage/errors';
import type { ActionOutcome } from './edge-adapter.js';

const DEFAULT_NAMESPACE = 'totem_industrial_action:v1:';

/** `in-flight`, non-terminal accepted/running/reconciling, or a terminal outcome. */
export type OperationStatus = 'in-flight' | ActionOutcome;

export interface DeviceOperationRecord {
  operationId: string;
  proposalId?: string;
  invocationId?: string;
  status: OperationStatus;
  attempts: number;
  outcome?: ActionOutcome;
  updatedAt: number;
  result?: unknown;
  error?: string;
  /** Adapter-declared handle (mission/session/goal id) for reconciliation. */
  handle?: unknown;
  /** Adapter-declared non-terminal progress. */
  progress?: { fraction?: number; detail?: string; at: number };
  cancelRequested?: boolean;
  /**
   * Owning RFC-019 reservation (from the runtime-trusted execution context,
   * RFC-022-A §3.2) to settle after confirmed/failed reconciliation.
   */
  reservationId?: string;
  authorityDecisionId?: string;
  /** RFC-022 prepared-command digest this record is bound to. */
  preparedCommandHash?: string;
}

export interface OperationClaim {
  /** True when this caller created the in-flight record (owns actuation). */
  claimed: boolean;
  record: DeviceOperationRecord;
}

export interface DeviceOperationStore {
  /**
   * Atomically claim an operation. Returns the existing record when one is
   * already present (terminal or in-flight); otherwise creates an `in-flight`
   * record and returns `claimed: true`.
   */
  claimOperation(
    operationId: string,
    proposalId: string | undefined,
    now: number,
    reservationId?: string,
  ): Promise<OperationClaim>;
  /** Replace a record (typically transitioning it out of `in-flight`). */
  transitionOperation(next: DeviceOperationRecord): Promise<boolean>;
  getOperation(operationId: string): Promise<DeviceOperationRecord | undefined>;
  /** Optional: list operations that still need reconciliation/attention. */
  listOpen?(): Promise<DeviceOperationRecord[]>;
}

export function isTerminalOperationStatus(status: OperationStatus): boolean {
  return status === 'confirmed' || status === 'failed' || status === 'aborted' ||
    status === 'safe-stated' || status === 'suppressed' || status === 'requires-reset';
}

/**
 * `unknown` is an observation, not an irreversible terminal state: an
 * unresolved operation must remain reconcilable (RFC-022 Amendment A §5).
 */
export function isReconcilableOperationStatus(status: OperationStatus): boolean {
  return status === 'unknown' || status === 'accepted' || status === 'running' || status === 'reconciling';
}

const NON_TERMINAL_NEXT: Record<string, ReadonlySet<OperationStatus>> = {
  'in-flight': new Set([
    'accepted', 'running', 'reconciling', 'unknown',
    'confirmed', 'failed', 'aborted', 'safe-stated', 'suppressed', 'requires-reset',
  ]),
  accepted: new Set([
    'accepted', 'running', 'reconciling', 'unknown',
    'confirmed', 'failed', 'aborted', 'safe-stated', 'suppressed', 'requires-reset',
  ]),
  running: new Set([
    'running', 'accepted', 'reconciling', 'unknown',
    'confirmed', 'failed', 'aborted', 'safe-stated', 'suppressed', 'requires-reset',
  ]),
  reconciling: new Set([
    'reconciling', 'accepted', 'running', 'unknown',
    'confirmed', 'failed', 'aborted', 'safe-stated', 'suppressed', 'requires-reset',
  ]),
  unknown: new Set([
    'unknown', 'accepted', 'running', 'reconciling',
    'confirmed', 'failed', 'aborted', 'safe-stated', 'suppressed', 'requires-reset',
  ]),
};

/**
 * Legal lifecycle transition (SIM-6): terminal states are absorbing; an
 * in-flight operation cannot regress back to in-flight; unknown/reconciling
 * stay reconcilable until a terminal outcome is established.
 */
export function isLegalOperationTransition(from: OperationStatus, to: OperationStatus): boolean {
  if (isTerminalOperationStatus(from)) return false;
  return NON_TERMINAL_NEXT[from]?.has(to) ?? false;
}

/**
 * Validate an update against the existing durable record (SIM-6). Ownership,
 * operation identity, proposal binding and the first prepared-command binding
 * are immutable; terminal records cannot be rewritten; timestamps and attempt
 * counts cannot move backwards.
 */
export function validateOperationTransition(
  current: DeviceOperationRecord,
  next: DeviceOperationRecord,
): string | undefined {
  if (current.operationId !== next.operationId) return 'operationId is immutable';
  if (current.proposalId !== next.proposalId) return 'proposalId is immutable';
  if (current.reservationId !== next.reservationId) {
    return current.reservationId === undefined
      ? 'legacy ownerless operation cannot acquire a reservation owner'
      : 'reservation ownership is immutable';
  }
  if (current.preparedCommandHash !== undefined && next.preparedCommandHash !== current.preparedCommandHash) {
    return 'prepared-command binding is immutable';
  }
  if (!isLegalOperationTransition(current.status, next.status)) {
    return `illegal operation transition '${current.status}' -> '${next.status}'`;
  }
  if (!Number.isFinite(next.updatedAt) || next.updatedAt < current.updatedAt) {
    return 'stale operation update';
  }
  if (next.attempts < current.attempts || !Number.isInteger(next.attempts) || next.attempts < 0) {
    return 'attempts cannot move backwards';
  }
  if (current.cancelRequested === true && next.cancelRequested !== true) {
    return 'cancelRequested cannot be cleared';
  }
  return undefined;
}

export interface DurableDeviceOperationStoreOptions {
  readonly namespace?: string;
  readonly requireAckMode?: WriteAckMode;
}

interface OperationState {
  operations: Record<string, DeviceOperationRecord>;
}

export function createDurableDeviceOperationStore(
  adapter: StorageAdapterWithCapabilities & CasStore,
  options: DurableDeviceOperationStoreOptions = {},
): DeviceOperationStore {
  const snapshots: RevisionedSnapshotStore<OperationState> = createRevisionedSnapshotStore(adapter, {
    namespace: options.namespace ?? DEFAULT_NAMESPACE,
    requireAckMode: options.requireAckMode,
    empty: (): OperationState => ({ operations: {} }),
    validate: assertOperationState,
  });

  return {
    async claimOperation(operationId, proposalId, now, reservationId) {
      let claim: OperationClaim | undefined;
      await snapshots.mutate((state) => {
        const existing = state.operations[operationId];
        if (existing) {
          claim = { claimed: false, record: existing };
          return state;
        }
        const record: DeviceOperationRecord = {
          operationId,
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(reservationId !== undefined ? { reservationId } : {}),
          status: 'in-flight',
          attempts: 0,
          updatedAt: now,
        };
        claim = { claimed: true, record };
        return { ...state, operations: { ...state.operations, [operationId]: record } };
      });
      // `mutate` always runs the callback, so `claim` is assigned.
      return claim as OperationClaim;
    },

    async transitionOperation(next) {
      let transitioned = false;
      await snapshots.mutate((state) => {
        const current = state.operations[next.operationId];
        if (!current) return state;
        if (validateOperationTransition(current, next) !== undefined) return state;
        transitioned = true;
        return { ...state, operations: { ...state.operations, [next.operationId]: next } };
      });
      return transitioned;
    },

    async getOperation(operationId) {
      const state: OperationState = await snapshots.load();
      return state.operations[operationId];
    },

    async listOpen() {
      const state: OperationState = await snapshots.load();
      return Object.values(state.operations).filter((record) => !isTerminalOperationStatus(record.status));
    },
  };
}

function assertOperationState(state: OperationState): void {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    throw new StorageError('device-operation state is not an object', 'corrupt');
  }
  const value = (state as unknown as Record<string, unknown>).operations;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StorageError('device-operation state is missing section "operations"', 'corrupt');
  }
}
