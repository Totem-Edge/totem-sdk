/**
 * RFC-022 Amendment A — A12/A13 crash-restart recovery via the settlement journal.
 *
 * The journal is the append-only record of intent; the store is the atomic
 * authorisation state. Recovery replays intents that have no outcome, relying on
 * the stores' `settlementId` idempotence so a crash between settle and outcome
 * cannot double-charge.
 */

import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { MemoryStore } from '../../../../../packages/storage/src/adapters/memory-store.js';
import { SqliteStore } from '../../../../../packages/storage/src/adapters/sqlite-store.js';
import { MemoryRunStateStore } from '../../../../../packages/agent-policy/src/run-state-store.js';
import { SqliteRunStateStore } from '../../../../../packages/agent-policy/src/sqlite-run-state-store.js';
import type { RunReservation, RunStateSnapshot } from '../../../../../packages/agent-policy/src/run-state-store.js';
import type { SettlementInstructionV1 } from '../../../../../packages/agent-policy/src/settlement.js';
import { computeSettlementId } from '../../../../../packages/agent-policy/src/settlement.js';
import {
  createSettlementJournal,
  settleWithJournal,
} from '../../../../../packages/agent-policy/src/settlement-journal.js';

function snapshot(runId = 'run-1'): RunStateSnapshot {
  return {
    runId,
    profileId: 'channel-rebalance',
    principal: 'PRINCIPAL',
    agentId: 'ag',
    grantProofIds: ['totem:mandate:owner'],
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

function reservation(overrides: Partial<RunReservation> = {}): RunReservation {
  return {
    reservationId: 'res:run-1:s1:1000',
    runId: 'run-1',
    stepId: 's1',
    actionDigest: 'digest-s1',
    stepAction: 'simulate',
    effects: { spends: [{ tokenId: '0x00', amount: '1000' }], fees: [], channels: [] },
    reservedAt: 1000,
    expiresAt: 2000,
    status: 'reserved',
    mandateIds: ['totem:mandate:owner'],
    decisionIds: ['decision-1'],
    usageDeltas: [{ mandateId: 'totem:mandate:owner', delta: { count: 1, amount: '1000' } }],
    ...overrides,
  };
}

function instruction(overrides: Partial<Omit<SettlementInstructionV1, 'settlementId'>> = {}): SettlementInstructionV1 {
  const body = {
    schema: 'totem:act:settlement/v1' as const,
    reservationId: 'res:run-1:s1:1000',
    operationId: 'op-1',
    preparedCommandDigest: 'prepared-1',
    dispatchState: 'dispatched' as const,
    terminalOutcome: 'failed' as const,
    disposition: 'settle-actual' as const,
    actual: {
      schema: 'totem:act:actual-consumption/v1' as const,
      spends: [{ tokenId: '0x00', amount: '400' }],
      fees: [],
      mandateUsage: [{ mandateId: 'totem:mandate:owner', count: 1, amount: '400' }],
      evidenceRefs: ['meter:1'],
      measuredAt: 1500,
      measurementStatus: 'verified' as const,
    },
    evidenceRefs: ['meter:1'],
    ...overrides,
  };
  return { ...body, settlementId: computeSettlementId(body) };
}

const volatileJournal = () => createSettlementJournal(new MemoryStore(), { requireAckMode: 'volatile' });

describe('RFC-022 Amendment A crash recovery (A12/A13)', () => {
  it('A13: replays an intent that never reached the store', async () => {
    const store = new MemoryRunStateStore({ now: () => 1000 });
    const journal = volatileJournal();
    await store.createRun(snapshot());
    await store.reserveStep(reservation());

    const instructionOne = instruction();
    await journal.recordIntent(instructionOne, 1000);
    // crash here: nothing was settled

    const report = await journal.recover(store, 1600);
    expect(report.replayed).toEqual([instructionOne.settlementId]);
    expect(report.failed).toEqual([]);

    const run = await store.getRun('run-1');
    expect(run?.totals.committedSteps).toBe(1);
    expect(run?.totals.spentByToken['0x00']).toBe('400');
    expect((await store.getMandateUsage('res:run-1:s1:1000'))[0].amount).toBe('400');

    // A second recovery must not replay again or write a second outcome.
    const again = await journal.recover(store, 1700);
    expect(again.replayed).toEqual([]);
    expect((await store.getRun('run-1'))?.totals.spentByToken['0x00']).toBe('400');
    expect((await journal.entries()).map(e => e.record.event)).toEqual(['intent', 'applied']);
  });

  it('A13: does not double-charge when the store settled before the outcome was journaled', async () => {
    const store = new MemoryRunStateStore({ now: () => 1000 });
    const journal = volatileJournal();
    await store.createRun(snapshot());
    await store.reserveStep(reservation());

    const instructionOne = instruction();
    await journal.recordIntent(instructionOne, 1000);
    await store.settleReservation(instructionOne);
    // crash here: `applied` was never written

    const report = await journal.recover(store, 1600);
    expect(report.replayed).toEqual([instructionOne.settlementId]);
    expect((await store.getRun('run-1'))?.totals.spentByToken['0x00']).toBe('400');
    expect((await store.getRun('run-1'))?.totals.committedSteps).toBe(1);
    expect((await journal.entries()).filter(e => e.record.event === 'applied')).toHaveLength(1);
  });

  it('A12: abandons an intent whose reservation never existed (crash before reserve)', async () => {
    const store = new MemoryRunStateStore({ now: () => 1000 });
    const journal = volatileJournal();

    const instructionOne = instruction();
    await journal.recordIntent(instructionOne, 1000);

    const report = await journal.recover(store, 1600);
    expect(report.abandoned).toEqual([instructionOne.settlementId]);
    expect(report.replayed).toEqual([]);
    expect(await store.getRun('run-1')).toBeUndefined();
    expect((await journal.entries()).map(e => e.record.event)).toEqual(['intent', 'abandoned']);
  });

  it('A21: survives a durable restart without replaying settled work', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'totem-settlement-'));
    const dbPath = join(dir, 'state.sqlite');
    const journalPath = join(dir, 'journal.sqlite');

    try {
      const store = new SqliteRunStateStore(dbPath, { now: () => 1000 });
      const journalAdapter = new SqliteStore(journalPath);
      const journal = createSettlementJournal(journalAdapter);

      await store.createRun(snapshot());
      await store.reserveStep(reservation());
      const instructionOne = instruction();
      await settleWithJournal(journal, store, instructionOne, 1000);
      store.close();
      journalAdapter.close();

      // Restart: reopen both durable stores and recover.
      const reopened = new SqliteRunStateStore(dbPath, { now: () => 1600 });
      const reopenedJournal = createSettlementJournal(new SqliteStore(journalPath));
      const report = await reopenedJournal.recover(reopened, 1600);

      expect(report.replayed).toEqual([]);
      const run = await reopened.getRun('run-1');
      expect(run?.totals.committedSteps).toBe(1);
      expect(run?.totals.spentByToken['0x00']).toBe('400');
      expect((await reopenedJournal.entries()).map(e => e.record.event)).toEqual(['intent', 'applied']);
      reopened.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
