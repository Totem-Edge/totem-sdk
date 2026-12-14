/**
 * Governed-settlement experiment harness.
 *
 * Composes the real SDK pieces (policy, run-state authority, governed runtime)
 * around the synthetic actuation channel. The host role is explicit: the agent
 * dispatches, the provider reports, the *host* settles. The governed runtime
 * offers no reconciliation entry point by design, so reconciliation is modelled
 * where it actually happens — in the host.
 */

import { createDurableDeviceOperationStore } from '../../../packages/act-core/dist/index.js';
import { MemoryStore } from '../../../packages/storage/dist/index.js';
import { computeSettlementId } from '../../../packages/agent-policy/dist/index.js';
import { amountToAtoms, atomsToAmount } from '../../../packages/core/dist/index.js';

import { createActuationChannel, OUTCOME } from './device.mjs';
import { ADDRESSES, MemoryRunStateStore, createGovernedRuntime, openGovernedRun } from './sdk-native.mjs';

export const DEFAULT_RESERVED_SPEND = { tokenId: '0x00', amount: '1000' };
export const RESERVATION_TTL_MS = 60_000;

/** In-memory RFC-010 §6.6 operation store; the default at-most-once guard. */
export function createMemoryOperationStore() {
  return createDurableDeviceOperationStore(new MemoryStore(), { requireAckMode: 'volatile' });
}

/**
 * @param {object} [opts]
 * @param {string} [opts.runId]
 * @param {number} [opts.startAt]           initial virtual wall clock (ms)
 * @param {object} [opts.usageLimit]        mandate usage limit
 * @param {string|number} [opts.masterSeed] channel randomness seed
 * @param {number} [opts.capacity]          concurrent device operations
 * @param {{min:number,max:number}} [opts.serviceMs]
 * @param {string} [opts.action]
 */
export async function createSettlementHarness({
  runId = 'sim-run-1',
  startAt = 1_000_000,
  usageLimit = { maxCount: 100 },
  masterSeed = 'simnia/settlement/v1',
  capacity = 1,
  serviceMs = { min: 100, max: 900 },
  action = 'device:actuate',
  /**
   * `DeviceOperationStore` (act-core) backing at-most-once operation claims.
   * Defaults to an in-memory durable store; pass `null` to disable claims.
   */
  operationStore = createMemoryOperationStore(),
  /** Concurrency ceiling; >1 is required to hold two reservations at once. */
  maxParallel = 1,
} = {}) {
  const clock = { t: startAt };
  const now = () => clock.t;

  let store = new MemoryRunStateStore({ now });
  let run = await openGovernedRun({ stateStore: store, now, runId, usageLimit, maxParallel });

  const channel = createActuationChannel({ masterSeed, capacity, serviceMs });

  let pendingPlan = { outcome: OUTCOME.CONFIRMED };
  let built;
  let abortedReservationId;

  /**
   * Observe the host-side release call (`reservationId` is now also surfaced
   * on the runtime's aborted result; this stays as a cross-check).
   */
  function instrument(policy) {
    const originalAbort = policy.abort.bind(policy);
    policy.abort = async (reservationId, error) => {
      abortedReservationId = reservationId;
      return originalAbort(reservationId, error);
    };
    return policy;
  }

  function buildRuntime() {
    built = createGovernedRuntime({
      policy: instrument(run.policy),
      runId,
      principal: run.document.id,
      now,
      action,
      execute: async (prepared, context) => {
        const plan = pendingPlan;
        const owningReservationId = context?.reservationId;

        // RFC-010 §6.6 at-most-once claim, bound to the runtime-trusted
        // reservation identity (RFC-022-A §3.2). A re-submitted command
        // resolves to the existing record and must NOT actuate again. If the
        // record is owned by another reservation, report a proven non-dispatch
        // so the runtime releases the duplicate reservation.
        if (operationStore) {
          const claim = await operationStore.claimOperation(
            prepared.operationId,
            undefined,
            clock.t,
            owningReservationId,
          );
          if (!claim.claimed) {
            const ownedByAnother = owningReservationId !== undefined
              && claim.record.reservationId !== undefined
              && claim.record.reservationId !== owningReservationId;
            return {
              ok: false,
              dispatchState: ownedByAnother ? 'not-dispatched' : 'dispatched',
              ...(ownedByAnother
                ? { terminalOutcome: 'aborted' }
                : { phase: 'running' }),
              errorCode: ownedByAnother ? 'OPERATION_DUPLICATE' : 'OPERATION_PENDING',
              error: ownedByAnother
                ? `operation ${prepared.operationId} is owned by reservation ${claim.record.reservationId}`
                : `operation ${prepared.operationId} is not terminal (status '${claim.record.status}')`,
              operationId: prepared.operationId,
            };
          }
          await operationStore.transitionOperation({
            ...claim.record,
            status: 'accepted',
            attempts: claim.record.attempts + 1,
            updatedAt: clock.t,
          });
        }

        const submission = channel.submit({
          operationId: prepared.operationId,
          preparedCommandHash: prepared.preparedCommandHash,
          plan: { reserved: DEFAULT_RESERVED_SPEND, ...plan },
        });

        if (!submission.accepted) {
          return {
            ok: false,
            dispatchState: 'not-dispatched',
            terminalOutcome: 'failed',
            error: 'device refused the command before dispatch',
            errorCode: 'DEVICE_REFUSED',
            operationId: submission.operationId,
          };
        }

        if (submission.duplicate) {
          // The provider already knows this prepared command. A duplicate
          // submission is not a new physical operation, whatever its current
          // provider state — so it is non-terminal from the runtime's view.
          return {
            ok: false,
            dispatchState: 'dispatched',
            phase: 'running',
            error: 'operation is not terminal',
            errorCode: 'OPERATION_PENDING',
            operationId: submission.operationId,
          };
        }

        if (plan.loseAck) {
          // The command reached the device; the acknowledgement did not come back.
          return {
            ok: false,
            dispatchState: 'unknown',
            terminalOutcome: 'unknown',
            error: 'acknowledgement lost',
            errorCode: 'ACK_LOST',
          };
        }

        return {
          ok: true,
          dispatchState: 'dispatched',
          phase: 'accepted',
          operationId: submission.operationId,
          data: { accepted: true },
        };
      },
    });
    return built;
  }

  buildRuntime();

  const harness = {
    action,
    runId,
    run,
    store,
    channel,
    clock,
    now,
    operationStore,

    /** Close a durable operation record after reconciliation (host-side). */
    async closeOperation(operationId, status) {
      if (!operationStore) return;
      const record = await operationStore.getOperation(operationId);
      if (!record) return;
      await operationStore.transitionOperation({ ...record, status, updatedAt: clock.t });
    },

    get runtime() {
      return built.runtime;
    },

    /** Reservation released by the runtime on a proven non-dispatch. */
    get lastAbortedReservationId() {
      return abortedReservationId;
    },

    /** Dispatch one governed action under a plan. `plan` is the environment. */
    async dispatch(plan = { outcome: OUTCOME.CONFIRMED }, options = {}) {
      pendingPlan = plan;
      return built.runtime.executeAction({
        action,
        subject: 'machine-1',
        ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.decisionRef !== undefined ? { decisionRef: options.decisionRef } : {}),
      });
    },

    advance(ms) {
      clock.t += ms;
      channel.advance(ms);
      return clock.t;
    },

    /** What the provider reports, mapped to an RFC-022-A settlement instruction. */
    settlementFor(reservationId, operationId, { preparedCommandDigest, mandateIds = [], evidenceRefs = [] } = {}) {
      const observation = channel.poll(operationId);
      return buildInstructionFromObservation({
        reservationId,
        operationId,
        preparedCommandDigest,
        observation,
        mandateIds,
        evidenceRefs,
        measuredAt: clock.t,
      });
    },

    async ledger(reservationId) {
      const snapshot = await store.getRun(runId);
      const reservation = await store.getReservation(reservationId);
      const receipt = await store.getReceipt(reservationId);
      const usage = await store.getMandateUsage(reservationId);
      return { totals: snapshot.totals, reservation, receipt, usage };
    },

    /** Re-open the policy over the same authority: a process restart. */
    async restart() {
      run = await openGovernedRun({ stateStore: store, now, runId, usageLimit, maxParallel });
      harness.run = run;
      buildRuntime();
      return harness;
    },

    /** Replace the authority with a durable one (for restart tests). */
    useStore(next) {
      store = next;
      harness.store = next;
      return harness;
    },
  };

  return harness;
}

/**
 * Build a settlement instruction strictly from provider observation plus host
 * context. A held (unknown / non-terminal) observation yields `null`: the host
 * has nothing to settle and must hold.
 */
export function buildInstructionFromObservation({
  reservationId,
  operationId,
  preparedCommandDigest,
  observation,
  mandateIds = [],
  evidenceRefs = [],
  disposition,
  measurementStatus = 'verified',
  measuredAt,
  override = {},
}) {
  if (!observation || !observation.known) return null;
  if (observation.status === 'unknown' || observation.status === 'running' || observation.status === 'queued') {
    return null;
  }

  const terminalOutcome = observation.status; // 'confirmed' | 'failed'
  const refs = evidenceRefs.length > 0 ? evidenceRefs : [`provider:${operationId}`];

  const actualSpends = observation.actual?.spends ?? [];
  const spendAtoms = actualSpends.reduce((sum, spend) => sum + amountToAtoms(spend.amount), 0n);
  // RFC-022-A: a reserved mandate amount must be settled with a measured
  // amount. Report the total measured spend so the mandate ledger keeps the
  // consumed budget instead of releasing it as if nothing was used.
  const mandateAmount = actualSpends.length > 0 ? atomsToAmount(spendAtoms) : undefined;
  const actual = disposition === 'release-nonexecution'
    ? undefined
    : {
        schema: 'totem:act:actual-consumption/v1',
        spends: actualSpends,
        fees: [],
        mandateUsage: mandateIds.map((mandateId) => ({
          mandateId,
          count: 1,
          ...(mandateAmount !== undefined ? { amount: mandateAmount } : {}),
        })),
        evidenceRefs: refs,
        measuredAt: measuredAt ?? observation.terminalAt ?? 0,
        measurementStatus,
      };

  const body = {
    schema: 'totem:act:settlement/v1',
    reservationId,
    operationId,
    preparedCommandDigest,
    dispatchState: 'dispatched',
    terminalOutcome,
    disposition: disposition ?? 'settle-actual',
    ...(actual !== undefined ? { actual } : {}),
    evidenceRefs: refs,
    ...override,
  };
  return { ...body, settlementId: computeSettlementId(body) };
}

export { ADDRESSES, OUTCOME };
