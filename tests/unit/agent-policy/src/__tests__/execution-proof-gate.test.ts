/**
 * RFC-022 Amendment A — A22 runtime gate: verified execution proof.
 *
 * The runtime never signs, so `executionProof` is host-supplied. Off by default
 * (historical behaviour); when required, a missing or unverifiable proof must
 * fail closed BEFORE any ledger mutation.
 */

import { MemoryGrantUsageStore } from '../../../../../packages/agent-policy/src/grant-usage.js';
import { MemoryRunStateStore } from '../../../../../packages/agent-policy/src/run-state-store.js';
import { GrantBoundPolicy } from '../../../../../packages/agent-policy/src/grant-bound.js';
import { GrantBoundAutonomyPolicy } from '../../../../../packages/agent-policy/src/grant-bound-autonomy.js';
import {
  assertExecutionProof,
  ExecutionProofGateMisconfiguredError,
  ExecutionProofInvalidError,
  ExecutionProofRequiredError,
} from '../../../../../packages/agent-policy/src/execution-proof.js';
import type { RunReservation, RunStateSnapshot, RunStateStore } from '../../../../../packages/agent-policy/src/run-state-store.js';

const identityResolver = { resolve: () => undefined };
const mandateResolver = async () => undefined;

async function reserveGrant(store: MemoryGrantUsageStore): Promise<string> {
  const reservation = await store.authorizeAndReserve({
    runId: 'run-1',
    stepId: 's1',
    mandateId: 'mandate-1',
    actionDigest: 'digest-1',
    usageDelta: { count: 1, amount: '1000' },
    now: 1000,
  });
  return reservation.reservationId;
}

function snapshot(): RunStateSnapshot {
  return {
    runId: 'run-1',
    profileId: 'single_step',
    principal: 'PRINCIPAL',
    agentId: 'ag',
    grantProofIds: [],
    startedAt: 0,
    totals: {
      committedSteps: 0,
      reservedSteps: 0,
      abortedSteps: 0,
      spentByToken: {},
      feesByToken: {},
      outstandingByToken: {},
      usedNonces: [],
    },
  };
}

function reservation(): RunReservation {
  return {
    reservationId: 'res-1',
    runId: 'run-1',
    stepId: 's1',
    actionDigest: 'digest-1',
    stepAction: 'simulate',
    effects: { spends: [], fees: [], channels: [] },
    reservedAt: 1000,
    expiresAt: 2000,
    status: 'reserved',
    mandateIds: ['mandate-1'],
    decisionIds: ['decision-1'],
    usageDeltas: [{ mandateId: 'mandate-1', delta: { count: 1 } }],
  };
}

describe('RFC-022 Amendment A A22 — execution-proof gate', () => {
  describe('assertExecutionProof', () => {
    it('is a no-op when the gate is off', async () => {
      await expect(assertExecutionProof(undefined, undefined)).resolves.toBeUndefined();
      await expect(assertExecutionProof({}, 'anything')).resolves.toBeUndefined();
    });

    it('requires a verifier when enforcement is requested', async () => {
      await expect(assertExecutionProof({ requireExecutionProof: true }, { valid: true }))
        .rejects.toBeInstanceOf(ExecutionProofGateMisconfiguredError);
    });

    it('rejects a missing proof, an unverifiable proof and a throwing verifier', async () => {
      const gate = { requireExecutionProof: true, verifyExecutionProof: (p: unknown) => (p as { valid?: boolean })?.valid === true };
      await expect(assertExecutionProof(gate, undefined)).rejects.toBeInstanceOf(ExecutionProofRequiredError);
      await expect(assertExecutionProof(gate, { valid: false })).rejects.toBeInstanceOf(ExecutionProofInvalidError);
      await expect(assertExecutionProof({
        requireExecutionProof: true,
        verifyExecutionProof: () => { throw new Error('verifier offline'); },
      }, { valid: true })).rejects.toBeInstanceOf(ExecutionProofInvalidError);
    });

    it('accepts a verified proof', async () => {
      await expect(assertExecutionProof({
        requireExecutionProof: true,
        verifyExecutionProof: () => true,
      }, { valid: true })).resolves.toBeUndefined();
    });
  });

  describe('GrantBoundPolicy.commitStep', () => {
    it('keeps historical behaviour when the gate is off', async () => {
      const store = new MemoryGrantUsageStore({ now: () => 1000 });
      const reservationId = await reserveGrant(store);
      const policy = new GrantBoundPolicy({ mandateResolver, identityResolver, usageStore: store, now: () => 1000 });

      await policy.commitStep(reservationId);
      expect(await store.listCommittedReceipts('mandate-1')).toHaveLength(1);
    });

    it('fails closed without mutating the ledger when proof is missing or invalid', async () => {
      const store = new MemoryGrantUsageStore({ now: () => 1000 });
      const reservationId = await reserveGrant(store);
      const policy = new GrantBoundPolicy({
        mandateResolver,
        identityResolver,
        usageStore: store,
        now: () => 1000,
        requireExecutionProof: true,
        verifyExecutionProof: (p) => (p as { valid?: boolean })?.valid === true,
      });

      await expect(policy.commitStep(reservationId)).rejects.toBeInstanceOf(ExecutionProofRequiredError);
      await expect(policy.commitStep(reservationId, { valid: false })).rejects.toBeInstanceOf(ExecutionProofInvalidError);
      expect(await store.listCommittedReceipts('mandate-1')).toHaveLength(0);

      // The reservation is still usable once a valid proof is presented.
      await policy.commitStep(reservationId, { valid: true });
      const receipts = await store.listCommittedReceipts('mandate-1');
      expect(receipts).toHaveLength(1);
      expect(receipts[0].executionProof).toEqual({ valid: true });
    });
  });

  describe('GrantBoundAutonomyPolicy.commit', () => {
    it('rejects an invalid proof before touching the run state store', async () => {
      let commitCalls = 0;
      const stateStore = {
        getReservation: async () => reservation(),
        commitStep: async () => { commitCalls += 1; },
      } as unknown as RunStateStore;

      const policy = new GrantBoundAutonomyPolicy({
        autonomyProfiles: {
          single_step: { profileId: 'single_step', mode: 'single_step', runLimits: {} },
        },
        mandateResolver,
        identityResolver,
        stateStore,
        now: () => 1000,
        requireExecutionProof: true,
        verifyExecutionProof: () => false,
      });

      await expect(policy.commit({ reservationId: 'res-1', executionProof: { valid: false } }))
        .rejects.toBeInstanceOf(ExecutionProofInvalidError);
      expect(commitCalls).toBe(0);
    });

    it('commits with a verified proof', async () => {
      const store = new MemoryRunStateStore({ now: () => 1000 });
      await store.createRun(snapshot());
      await store.reserveStep(reservation());

      const policy = new GrantBoundAutonomyPolicy({
        autonomyProfiles: {
          single_step: { profileId: 'single_step', mode: 'single_step', runLimits: {} },
        },
        mandateResolver,
        identityResolver,
        stateStore: store,
        now: () => 1000,
        requireExecutionProof: true,
        verifyExecutionProof: () => true,
      });

      const receipt = await policy.commit({ reservationId: 'res-1', executionProof: { valid: true } });
      expect(receipt.executionProof).toEqual({ valid: true });
      expect((await store.getRun('run-1'))?.totals.committedSteps).toBe(1);
    });
  });
});
