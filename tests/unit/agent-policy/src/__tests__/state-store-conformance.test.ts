/**
 * RFC-022-A A21 / RFC-007 §3.5 — shared conformance for the run-state
 * authorities. The in-memory and SQLite stores must make the same reservation
 * and mandate-usage transitions; a reporting divergence is a contract bug.
 */

import { MemoryRunStateStore } from '../run-state-store.js';
import { SqliteRunStateStore } from '../sqlite-run-state-store.js';
import type {
  RunReservation,
  RunStateSnapshot,
  RunStateStore,
  RunStepReceipt,
} from '../run-state-store.js';

const RUN_ID = 'run-conf';
const MANDATE_ID = 'totem:mandate:owner';

function snapshot(runId: string): RunStateSnapshot {
  return {
    runId,
    profileId: 'conformance',
    principal: 'PRINCIPAL',
    agentId: 'agent-1',
    grantProofIds: [MANDATE_ID],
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

function reservation(reservationId: string, reservedAt: number, ttlMs = 60_000): RunReservation {
  return {
    reservationId,
    runId: RUN_ID,
    stepId: `step-${reservationId}`,
    stepAction: 'pay',
    actionDigest: `digest-${reservationId}`,
    effects: { spends: [{ tokenId: '0x00', amount: '100' }], fees: [], channels: [] },
    reservedAt,
    expiresAt: reservedAt + ttlMs,
    status: 'reserved',
    mandateIds: [MANDATE_ID],
    decisionIds: ['decision-1'],
    usageDeltas: [{ mandateId: MANDATE_ID, delta: { count: 1, amount: '100' } }],
  };
}

function receipt(reservationId: string): RunStepReceipt {
  return {
    reservationId,
    runId: RUN_ID,
    stepId: `step-${reservationId}`,
    actionDigest: `digest-${reservationId}`,
    committedAt: 1,
    mandateIds: [MANDATE_ID],
    decisionIds: ['decision-1'],
    effects: { spends: [{ tokenId: '0x00', amount: '100' }], fees: [], channels: [] },
  };
}

function sqliteAvailable(): boolean {
  try {
    const store = new SqliteRunStateStore(':memory:');
    store.close();
    return true;
  } catch (error) {
    if (String(error).includes('Could not locate the bindings file')) return false;
    throw error;
  }
}

interface StoreCase {
  name: string;
  create: (now: () => number) => RunStateStore;
  close?: (store: RunStateStore) => void;
}

const CASES: StoreCase[] = [
  {
    name: 'memory',
    create: (now) => new MemoryRunStateStore({ now }),
  },
];
if (sqliteAvailable()) {
  CASES.push({
    name: 'sqlite',
    create: (now) => new SqliteRunStateStore(':memory:', { now }),
    close: (store) => (store as SqliteRunStateStore).close(),
  });
}

describe.each(CASES)('RunStateStore conformance — $name', ({ create, close }) => {
  it('marks mandate usage committed with the reservation', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-commit', clock.t);
      await store.reserveStep(res);
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'reserved' },
      ]);

      await store.commitStep(res.reservationId, receipt(res.reservationId));
      expect((await store.getReservation(res.reservationId))?.status).toBe('committed');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'committed' },
      ]);
    } finally {
      close?.(store);
    }
  });

  it('marks mandate usage aborted when the reservation aborts', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-abort', clock.t);
      await store.reserveStep(res);
      await store.abortStep(res.reservationId, 'boom');

      expect((await store.getReservation(res.reservationId))?.status).toBe('aborted');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'aborted' },
      ]);
      const run = await store.getRun(RUN_ID);
      expect(run?.totals.abortedSteps).toBe(1);
      expect(run?.totals.reservedSteps).toBe(0);
    } finally {
      close?.(store);
    }
  });

  it('orders committed receipts identically by commit time (SIM-7)', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const first = reservation('res-order-a', 1_000);
      const second = reservation('res-order-b', 1_010);
      await store.reserveStep(first);
      await store.reserveStep(second);
      // Commit the later reservation first; its receipt has the later commit time
      // only if committed last, so exercise out-of-order commit timestamps.
      await store.commitStep(first.reservationId, { ...receipt(first.reservationId), committedAt: 5_000 });
      await store.commitStep(second.reservationId, { ...receipt(second.reservationId), committedAt: 2_000 });
      const listed = await store.listStepReceipts(RUN_ID);
      expect(listed.map((r) => r.reservationId)).toEqual([second.reservationId, first.reservationId]);
    } finally {
      close?.(store);
    }
  });

  it('keeps reservation and mandate usage unknown on a direct commit after expiry (SIM-7)', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-direct-expire', clock.t, 100);
      await store.reserveStep(res);

      clock.t = 10_000;
      await expect(store.commitStep(res.reservationId, receipt(res.reservationId))).rejects.toThrow(/expired/);
      expect((await store.getReservation(res.reservationId))?.status).toBe('unknown');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'unknown' },
      ]);
      const run = await store.getRun(RUN_ID);
      expect(run?.totals.reservedSteps).toBe(1);
      expect(run?.totals.committedSteps).toBe(0);
    } finally {
      close?.(store);
    }
  });

  it('keeps reservation and mandate usage unknown on an expired renewal (SIM-7)', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-renew-expire', clock.t, 100);
      await store.reserveStep(res);

      clock.t = 10_000;
      await expect(store.renewReservation(res.reservationId, 20_000, clock.t)).rejects.toThrow(/expired/);
      expect((await store.getReservation(res.reservationId))?.status).toBe('unknown');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'unknown' },
      ]);
    } finally {
      close?.(store);
    }
  });

  it('keeps an expired reservation unknown until reconciliation', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-expire', clock.t, 100);
      await store.reserveStep(res);

      clock.t = 10_000;
      const recovered = await store.recoverReservations(RUN_ID);
      expect(recovered.map((r) => r.reservationId)).toContain(res.reservationId);
      expect((await store.getReservation(res.reservationId))?.status).toBe('unknown');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'unknown' },
      ]);

      await store.reconcileReservation(res.reservationId, 'definitely-not-executed', { reason: 'no dispatch' });
      expect((await store.getReservation(res.reservationId))?.status).toBe('aborted');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'aborted' },
      ]);
    } finally {
      close?.(store);
    }
  });

  it('marks mandate usage committed when an unknown reservation is reconciled as completed', async () => {
    const clock = { t: 1_000 };
    const store = create(() => clock.t);
    try {
      await store.createRun(snapshot(RUN_ID));
      const res = reservation('res-reconcile', clock.t, 100);
      await store.reserveStep(res);

      clock.t = 10_000;
      await store.recoverReservations(RUN_ID);
      await store.reconcileReservation(res.reservationId, 'completed', {
        receipt: receipt(res.reservationId),
      });

      expect((await store.getReservation(res.reservationId))?.status).toBe('committed');
      expect(await store.getMandateUsage(res.reservationId)).toEqual([
        { mandateId: MANDATE_ID, count: 1, amount: '100', status: 'committed' },
      ]);
      const run = await store.getRun(RUN_ID);
      expect(run?.totals.committedSteps).toBe(1);
      expect(run?.totals.reservedSteps).toBe(0);
    } finally {
      close?.(store);
    }
  });
});
