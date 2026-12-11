/**
 * Phase 2 — governed asynchronous action and settlement under unreliable
 * operating conditions.
 *
 * This suite exercises the *real* SDK path:
 *
 *   AgentEdgeRuntime.executeAction
 *     -> GrantBoundAutonomyPolicy.authorizeAndReserve
 *       -> RunStateStore (in-memory or SQLite authority)
 *
 *   host reconciliation
 *     -> GrantBoundAutonomyPolicy.settleActual
 *       -> RunStateStore.settleReservation (validated, idempotent)
 *
 * Only the device is synthetic. The assertions are ledger assertions, not
 * `ok` assertions: reservation status, committed/held/released capacity, run
 * totals, per-mandate rows, receipt fields and replay idempotence.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { OUTCOME, createSettlementHarness } from '../lib/harness.mjs';
import { MANDATE_PROOF_ID } from '../lib/sdk-native.mjs';
import { SqliteRunStateStore } from '../../../packages/agent-policy/dist/index.js';

const PREPARED_DIGEST = (action) => `prepared:${action}`;

/** Token capacity actually held for a reservation (the RFC's 1000/400/600 vector). */
function reservedSpend(reservation) {
  const spend = reservation?.effects?.spends?.find((s) => s.tokenId === '0x00');
  return spend?.amount ?? '0';
}

async function dispatchAndSettle(harness, plan, { mandateIds = [MANDATE_PROOF_ID], advanceMs = 5_000 } = {}) {
  const dispatched = await harness.dispatch(plan);
  assert.equal(dispatched.ok, true, `dispatch failed: ${dispatched.errorCode ?? ''} ${dispatched.error ?? ''}`);
  assert.equal(dispatched.dispatchState, 'dispatched');
  assert.equal(dispatched.phase, 'accepted');
  assert.ok(dispatched.reservationId);

  harness.advance(advanceMs);
  const instruction = harness.settlementFor(dispatched.reservationId, dispatched.operationId, {
    preparedCommandDigest: PREPARED_DIGEST(harness.action),
    mandateIds,
  });
  assert.ok(instruction, 'provider should report a terminal outcome after completion');
  return { dispatched, instruction };
}

// ── A04: accepted is not completed ─────────────────────────────────────────
test('A04 accepted async operation holds the reservation and charges nothing', async () => {
  const h = await createSettlementHarness();
  const result = await h.dispatch({ outcome: OUTCOME.CONFIRMED });

  assert.equal(result.ok, true);
  assert.equal(result.dispatchState, 'dispatched');
  assert.equal(result.phase, 'accepted');
  assert.equal(result.policyResult?.reason, 'reservation held for reconciliation');

  const ledger = await h.ledger(result.reservationId);
  assert.equal(ledger.reservation.status, 'reserved');
  assert.equal(ledger.receipt, undefined);
  assert.equal(ledger.totals.committedSteps, 0);
  assert.equal(ledger.totals.reservedSteps, 1);
  assert.equal(ledger.totals.spentByToken['0x00'], undefined);
  assert.deepEqual(ledger.usage, [{
    mandateId: MANDATE_PROOF_ID,
    count: 1,
    amount: '1000',
    status: 'reserved',
  }]);
  assert.equal(reservedSpend(ledger.reservation), '1000');
});

// ── A06: executed failure settles measured partial usage ───────────────────
test('A06 executed failure charges measured usage and releases the remainder', async () => {
  const h = await createSettlementHarness();
  const { dispatched, instruction } = await dispatchAndSettle(h, {
    outcome: OUTCOME.FAILED,
    chargeFraction: 0.4,
  });

  const receipt = await h.run.policy.settleActual(instruction);
  assert.equal(receipt.terminalOutcome, 'failed');
  assert.equal(receipt.dispatchState, 'dispatched');

  const ledger = await h.ledger(dispatched.reservationId);
  assert.equal(ledger.reservation.status, 'committed');
  assert.equal(ledger.totals.committedSteps, 1);
  assert.equal(ledger.totals.reservedSteps, 0);
  assert.equal(ledger.totals.abortedSteps, 0);
  // The measured 40% is what the run is charged; the unused 60% is released.
  assert.equal(ledger.totals.spentByToken['0x00'], '400');
  assert.equal(receipt.effects.spends[0].amount, '400');
  assert.equal(ledger.usage[0].status, 'committed');

  const reserved = BigInt(reservedSpend(ledger.reservation));
  const spent = BigInt(ledger.totals.spentByToken['0x00']);
  assert.equal((reserved - spent).toString(), '600', '600 of the 1000 ceiling must remain available');
});

// ── A07 / A13: unknown dispatch holds, then reconciles from evidence ───────
test('A07 an unknown dispatch is held, never released, and later reconciled', async () => {
  const h = await createSettlementHarness();
  const result = await h.dispatch({ outcome: OUTCOME.CONFIRMED, loseAck: true });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'EXECUTION_UNCERTAIN');
  assert.equal(result.dispatchState, 'unknown');

  const before = await h.ledger(result.reservationId);
  assert.equal(before.reservation.status, 'reserved', 'unknown must not release or commit');
  assert.equal(before.totals.spentByToken['0x00'], undefined);
  assert.equal(before.totals.abortedSteps, 0);
  assert.equal(before.receipt, undefined);

  // The provider's record is found out of band: the operation did run.
  const operationId = h.channel.findByCommand(PREPARED_DIGEST(h.action));
  assert.ok(operationId, 'the device must have recorded the accepted command');
  h.advance(5_000);

  const instruction = h.settlementFor(result.reservationId, operationId, {
    preparedCommandDigest: PREPARED_DIGEST(h.action),
    mandateIds: [MANDATE_PROOF_ID],
  });
  const receipt = await h.run.policy.settleActual(instruction);

  assert.equal(receipt.terminalOutcome, 'confirmed');
  const after = await h.ledger(result.reservationId);
  assert.equal(after.reservation.status, 'committed');
  assert.equal(after.totals.spentByToken['0x00'], '1000');
  assert.equal(after.totals.abortedSteps, 0);
});

// ── A05: refused before dispatch releases everything ──────────────────────
test('A05 a refusal before dispatch releases the reservation', async () => {
  const h = await createSettlementHarness();
  const result = await h.dispatch({ outcome: OUTCOME.REFUSED });

  assert.equal(result.ok, false);
  // The definition's own error code is preserved on the released result.
  assert.equal(result.errorCode, 'DEVICE_REFUSED');

  // The governed result does not surface `reservationId` on the abort path;
  // the harness observes the host-side release call instead.
  const reservationId = h.lastAbortedReservationId;
  assert.ok(reservationId, 'the runtime must have released a reservation');

  const ledger = await h.ledger(reservationId);
  assert.equal(ledger.reservation.status, 'aborted');
  assert.equal(ledger.totals.abortedSteps, 1);
  assert.equal(ledger.totals.committedSteps, 0);
  assert.equal(ledger.totals.spentByToken['0x00'], undefined);

  // Both authorities record the release on the mandate usage row.
  assert.equal(ledger.usage[0].status, 'aborted');
});

// ── A21b: authority parity after a proven non-dispatch ────────────────────
test('A21b in-memory and SQLite authorities agree on mandate status after abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'totem-experiment-abort-'));
  try {
    const memory = await createSettlementHarness({ runId: 'abort-parity' });
    const m = await memory.dispatch({ outcome: OUTCOME.REFUSED });
    assert.equal(m.errorCode, 'DEVICE_REFUSED');
    const memoryUsage = await memory.store.getMandateUsage(memory.lastAbortedReservationId);

    const clock = { t: 1_000_000 };
    const store = new SqliteRunStateStore(join(dir, 'abort.sqlite'), { now: () => clock.t });
    const durable = await createSettlementHarness({ runId: 'abort-parity', startAt: clock.t });
    durable.useStore(store);
    await durable.restart();
    const d = await durable.dispatch({ outcome: OUTCOME.REFUSED });
    assert.equal(d.errorCode, 'DEVICE_REFUSED');
    const durableUsage = await durable.store.getMandateUsage(durable.lastAbortedReservationId);

    assert.equal(durableUsage[0].status, 'aborted', 'the durable authority records the release');
    assert.equal(memoryUsage[0].status, 'aborted', 'the in-memory authority records the release');
    assert.equal(memoryUsage[0].status, durableUsage[0].status, 'authorities must agree');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── A09: duplicate retry does not reserve or dispatch twice ───────────────
test('A09 a retried idempotency key is rejected as a replay with no second dispatch', async () => {
  const h = await createSettlementHarness();
  const first = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'op-42' });
  assert.equal(first.ok, true);

  const second = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'op-42' });
  assert.equal(second.ok, false);
  assert.equal(second.errorCode, 'IDEMPOTENT_REPLAY');

  assert.equal(h.channel.stats.submitted, 1, 'the device must be touched exactly once');
  assert.equal(h.channel.stats.accepted, 1);

  const total = await h.store.getRun(h.runId);
  assert.equal(total.totals.reservedSteps, 1);
});

// ── A16 / idempotence: settlement happens at most once ────────────────────
test('A16 replaying the same settlement is a no-op and a conflicting settlement fails closed', async () => {
  const h = await createSettlementHarness();
  const { dispatched, instruction } = await dispatchAndSettle(h, {
    outcome: OUTCOME.FAILED,
    chargeFraction: 0.4,
  });

  const first = await h.run.policy.settleActual(instruction);
  const replay = await h.run.policy.settleActual(instruction);
  assert.deepEqual(replay, first, 'an identical settlement id must return the persisted receipt');

  const afterReplay = await h.ledger(dispatched.reservationId);
  assert.equal(afterReplay.totals.spentByToken['0x00'], '400', 'replay must not double-charge');

  const conflicting = { ...instruction, settlementId: 'deliberately-different' };
  await assert.rejects(
    () => h.run.policy.settleActual(conflicting),
    /already settled/,
  );
  const afterConflict = await h.ledger(dispatched.reservationId);
  assert.equal(afterConflict.totals.spentByToken['0x00'], '400');
});

// ── A14: expiry holds; recovery settles after the TTL ─────────────────────
test('A14 a terminal outcome after the reservation TTL still settles through the recovery path', async () => {
  const h = await createSettlementHarness();
  const result = await h.dispatch({ outcome: OUTCOME.CONFIRMED });
  assert.equal(result.ok, true);

  // Past the 60s reservation lease.
  h.advance(60_001);

  const held = await h.run.policy.recoverReservations(h.runId);
  assert.equal(held.length, 1);
  assert.equal(held[0].reservationId, result.reservationId);

  const expired = await h.ledger(result.reservationId);
  assert.equal(expired.reservation.status, 'unknown');
  assert.equal(expired.totals.spentByToken['0x00'], undefined, 'expiry must never refund');

  h.advance(5_000);
  const instruction = h.settlementFor(result.reservationId, result.operationId, {
    preparedCommandDigest: PREPARED_DIGEST(h.action),
    mandateIds: [MANDATE_PROOF_ID],
  });
  const receipt = await h.run.policy.settleActual(instruction);
  assert.equal(receipt.terminalOutcome, 'confirmed');

  const settled = await h.ledger(result.reservationId);
  assert.equal(settled.reservation.status, 'committed');
  assert.equal(settled.totals.spentByToken['0x00'], '1000');
});

test('A14b a normal commit is rejected after expiry and leaves the budget held', async () => {
  const h = await createSettlementHarness();
  const result = await h.dispatch({ outcome: OUTCOME.CONFIRMED });
  h.advance(60_001);

  await assert.rejects(
    () => h.run.policy.commit({ reservationId: result.reservationId, executionProof: { ok: true } }),
    /expired/,
  );

  const ledger = await h.ledger(result.reservationId);
  assert.equal(ledger.reservation.status, 'unknown');
  assert.equal(ledger.totals.spentByToken['0x00'], undefined);
  assert.equal(ledger.totals.committedSteps, 0);
});

// ── A17 / A18: measurement rules fail closed ──────────────────────────────
test('A17 unavailable measurement cannot be settled as zero', async () => {
  const h = await createSettlementHarness();
  const { dispatched, instruction } = await dispatchAndSettle(h, {
    outcome: OUTCOME.FAILED,
    chargeFraction: 0.4,
  });

  const unavailable = {
    ...instruction,
    actual: { ...instruction.actual, measurementStatus: 'unavailable' },
    settlementId: 'unavailable-1',
  };
  await assert.rejects(() => h.run.policy.settleActual(unavailable), /unavailable measurements/);

  const ledger = await h.ledger(dispatched.reservationId);
  assert.equal(ledger.totals.spentByToken['0x00'], undefined);
});

test('A18 actual usage above the reserved ceiling is rejected without mutating the ledger', async () => {
  const h = await createSettlementHarness();
  const { dispatched, instruction } = await dispatchAndSettle(h, {
    outcome: OUTCOME.FAILED,
    chargeFraction: 0.4,
  });

  const overReserved = {
    ...instruction,
    actual: {
      ...instruction.actual,
      spends: [{ tokenId: '0x00', amount: '1001' }],
    },
    settlementId: 'over-reserved-1',
  };
  await assert.rejects(() => h.run.policy.settleActual(overReserved), /exceeds reserved/);

  const ledger = await h.ledger(dispatched.reservationId);
  assert.equal(ledger.totals.spentByToken['0x00'], undefined);
  assert.equal(ledger.reservation.status, 'reserved');
});

// ── A21: durable restart preserves the ledger and settlement idempotence ──
test('A21 a SQLite restart preserves held capacity and settles exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'totem-experiment-'));
  const dbPath = join(dir, 'authority.sqlite');
  const sharedClock = { t: 1_000_000 };
  let store;
  try {
    store = new SqliteRunStateStore(dbPath, { now: () => sharedClock.t });
    const h = await createSettlementHarness({ runId: 'restart-run', startAt: sharedClock.t });

    // Move the authority to the durable store; the run snapshot is created
    // there on the first restart.
    h.useStore(store);
    await h.restart();

    const result = await h.dispatch({ outcome: OUTCOME.FAILED, chargeFraction: 0.4 });
    assert.equal(result.ok, true, `${result.errorCode ?? ''} ${result.error ?? ''}`);

    // Hard restart: close the database and reopen the same file.
    store.close();
    store = new SqliteRunStateStore(dbPath, { now: () => sharedClock.t });

    const reopened = h.useStore(store);
    await reopened.restart();

    const afterRestart = await store.getReservation(result.reservationId);
    assert.equal(afterRestart.status, 'reserved', 'a restart must not silently release held capacity');

    reopened.advance(5_000);
    const instruction = reopened.settlementFor(result.reservationId, result.operationId, {
      preparedCommandDigest: PREPARED_DIGEST(reopened.action),
      mandateIds: [MANDATE_PROOF_ID],
    });
    const receipt = await reopened.run.policy.settleActual(instruction);
    assert.equal(receipt.terminalOutcome, 'failed');

    const replay = await reopened.run.policy.settleActual(instruction);
    assert.deepEqual(replay, receipt);

    const run = await store.getRun('restart-run');
    assert.equal(run.totals.spentByToken['0x00'], '400');
    assert.equal(run.totals.committedSteps, 1);
    assert.equal(run.totals.reservedSteps, 0);
  } finally {
    try {
      store?.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── isolation: the experiment cannot reach the production action surface ──
test('the governed runtime only exposes the experiment registry', async () => {
  const h = await createSettlementHarness();

  const unknown = await h.runtime.executeAction({ action: 'wallet:pay', subject: 'anything' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errorCode, 'UNKNOWN_ACTION');

  const ungrantable = await h.runtime.executeAction({ action: 'keylease:burn', subject: 'anything' });
  assert.equal(ungrantable.ok, false);
  assert.equal(ungrantable.errorCode, 'UNGRANTABLE_ACTION');
});

// ── characterisation: per-mandate amount budgets via AgentEdgeRuntime ─────
test('AgentEdgeRuntime reserves the verified spend amount, so maxTotal is enforced', async () => {
  const h = await createSettlementHarness({ usageLimit: { maxCount: 100, maxTotal: '1000' } });

  // First action consumes the mandate's entire declared total (1000).
  const first = await dispatchAndSettle(h, { outcome: OUTCOME.CONFIRMED });
  await h.run.policy.settleActual(first.instruction);

  const reservation = await h.store.getReservation(first.dispatched.reservationId);
  assert.deepEqual(
    reservation.usageDeltas.map((u) => u.mandateId),
    [MANDATE_PROOF_ID],
  );
  assert.equal(reservation.usageDeltas[0].delta.count, 1);
  assert.equal(
    reservation.usageDeltas[0].delta.amount,
    '1000',
    'a governed edge action reserves the verified spend amount',
  );
  const settled = await h.store.getRun(h.runId);
  assert.equal(settled.totals.spentByToken['0x00'], '1000');

  // The mandate's entire total is spent, so the next action is refused.
  const second = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'second' });
  assert.equal(second.ok, false, 'maxTotal must refuse the second action');
  assert.equal(second.errorCode, 'REQUIRES_HUMAN');
});

test('the in-memory authority and SQLite authority agree on a settled receipt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'totem-experiment-parity-'));
  try {
    const memoryHarness = await createSettlementHarness({ runId: 'parity' });
    const mem = await dispatchAndSettle(memoryHarness, { outcome: OUTCOME.FAILED, chargeFraction: 0.4 });
    const memReceipt = await memoryHarness.run.policy.settleActual(mem.instruction);

    const clock = { t: 1_000_000 };
    const store = new SqliteRunStateStore(join(dir, 'parity.sqlite'), { now: () => clock.t });
    const liteHarness = await createSettlementHarness({ runId: 'parity', startAt: clock.t });
    liteHarness.useStore(store);
    await liteHarness.restart();

    const lite = await dispatchAndSettle(liteHarness, { outcome: OUTCOME.FAILED, chargeFraction: 0.4 });
    const liteReceipt = await liteHarness.run.policy.settleActual(lite.instruction);

    // Same scenario, same seed, same authority semantics: identical ledger fields.
    for (const key of ['terminalOutcome', 'dispatchState', 'reservedUsage', 'releasedUsage', 'settlementId']) {
      assert.deepEqual(liteReceipt[key], memReceipt[key], `receipt.${key} must agree across authorities`);
    }
    assert.deepEqual(
      (await store.getRun('parity')).totals.spentByToken,
      (await memoryHarness.store.getRun('parity')).totals.spentByToken,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
