/**
 * Governed-settlement experiment harness.
 *
 * Composes the real SDK pieces (policy, run-state authority, governed runtime)
 * around the synthetic actuation channel. The host role is explicit: the agent
 * dispatches, the provider reports, the *host* settles. The governed runtime
 * offers no reconciliation entry point by design, so reconciliation is modelled
 * where it actually happens — in the host.
 */

import { computeSettlementId } from '../../../packages/agent-policy/dist/index.js';
import { amountToAtoms, atomsToAmount } from '../../../packages/core/dist/index.js';

import { createActuationChannel, OUTCOME } from './device.mjs';
import { ADDRESSES, MemoryRunStateStore, createGovernedRuntime, openGovernedRun } from './sdk-native.mjs';

export const DEFAULT_RESERVED_SPEND = { tokenId: '0x00', amount: '1000' };
export const RESERVATION_TTL_MS = 60_000;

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
} = {}) {
  const clock = { t: startAt };
  const now = () => clock.t;

  let store = new MemoryRunStateStore({ now });
  let run = await openGovernedRun({ stateStore: store, now, runId, usageLimit });

  const channel = createActuationChannel({ masterSeed, capacity, serviceMs });

  let pendingPlan = { outcome: OUTCOME.CONFIRMED };
  let built;
  let abortedReservationId;

  /**
   * Observe the host-side release call. The runtime's aborted result does not
   * surface `reservationId`, so the harness records it here — it is an
   * observation of the real SDK call, not a re-implementation of it.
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
      execute: async (prepared) => {
        const plan = pendingPlan;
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

        if (submission.duplicate && submission.status === 'running') {
          // A retry while the original is still in flight is NOT a new operation.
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
      run = await openGovernedRun({ stateStore: store, now, runId, usageLimit });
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
