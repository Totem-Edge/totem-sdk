/**
 * Phase 2b — duplicate operation identity across reservations (SIM-4).
 *
 * The dangerous retry is not the same idempotency key (covered in A09). It is:
 *
 *   dispatch -> ACK lost -> reservation held (unknown)
 *   agent retries with a NEW idempotency key -> second reservation
 *   the provider recognises the prepared command and does not actuate again
 *
 * RFC-022-A §3.2 now passes a runtime-trusted execution context (reservation
 * identity + prepared-command digest) to the action definition. The durable
 * operation record (RFC-010 §6.6) names the reservation that claimed it, and a
 * different reservation retrying the same operation is refused with
 * `OPERATION_DUPLICATE` / `not-dispatched` so the runtime releases the
 * duplicate reservation instead of holding it. Only the owning reservation
 * settles the real consumption.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createDurableDeviceOperationStore } from '../../../packages/act-core/dist/index.js';
import { MemoryStore } from '../../../packages/storage/dist/index.js';
import { SqliteStore } from '../../../packages/storage/dist/adapters/sqlite-store.js';

import { OUTCOME, createSettlementHarness } from '../lib/harness.mjs';
import { MANDATE_PROOF_ID } from '../lib/sdk-native.mjs';

const PREPARED_DIGEST = (action) => `prepared:${action}`;

function memoryOperationStore() {
  return createDurableDeviceOperationStore(new MemoryStore(), { requireAckMode: 'volatile' });
}

async function settleConfirmed(harness, reservationId, operationId) {
  const instruction = harness.settlementFor(reservationId, operationId, {
    preparedCommandDigest: PREPARED_DIGEST(harness.action),
    mandateIds: [MANDATE_PROOF_ID],
  });
  assert.ok(instruction, 'provider must report a terminal outcome');
  return harness.run.policy.settleActual(instruction);
}

test('an un-keyed retry is refused by the durable operation claim and its reservation released', async () => {
  // maxParallel 2 is the ordinary case: a host that allows concurrent actions
  // (a device fleet, not one serialised machine).
  const h = await createSettlementHarness({ maxParallel: 2 });

  // 1. Dispatch; the command reaches the device but the ACK is lost.
  const first = await h.dispatch({ outcome: OUTCOME.CONFIRMED, loseAck: true });
  assert.equal(first.errorCode, 'EXECUTION_UNCERTAIN');
  const operationId = h.channel.findByCommand(PREPARED_DIGEST(h.action));
  assert.ok(operationId);

  // The durable record names the reservation that owns the operation.
  const record = await h.operationStore.getOperation(operationId);
  assert.equal(record.reservationId, first.reservationId);

  // 2. The work completes, but the agent does not know that yet.
  h.advance(5_000);

  // 3. The agent retries with a fresh idempotency key: new nonce, new reservation.
  const retry = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'retry-1' });
  assert.equal(retry.ok, false);
  assert.equal(retry.errorCode, 'OPERATION_DUPLICATE');
  assert.equal(retry.dispatchState, 'not-dispatched');
  assert.equal(retry.terminalOutcome, 'aborted');
  assert.ok(retry.reservationId);
  assert.notEqual(retry.reservationId, first.reservationId);
  assert.equal(retry.reservationId, h.lastAbortedReservationId);

  // The duplicate reservation is released, not charged or held.
  const duplicateLedger = await h.ledger(retry.reservationId);
  assert.equal(duplicateLedger.reservation.status, 'aborted');
  assert.equal(duplicateLedger.totals.spentByToken['0x00'], undefined);

  assert.equal(h.channel.stats.accepted, 1, 'the device actuated exactly once');
  assert.equal(h.channel.operations.size, 1, 'exactly one physical operation exists');

  // 4. Only the owning reservation settles the real consumption, once.
  await settleConfirmed(h, first.reservationId, operationId);

  const run = await h.store.getRun(h.runId);
  assert.equal(run.totals.committedSteps, 1);
  assert.equal(run.totals.abortedSteps, 1);
  assert.equal(run.totals.spentByToken['0x00'], '1000');
  assert.equal(h.channel.stats.accepted, 1, 'nothing was dispatched or charged twice');
});

test('a durable operation claim refuses the retry and releases its reservation', async () => {
  const operationStore = memoryOperationStore();
  const h = await createSettlementHarness({ operationStore, maxParallel: 2 });

  const first = await h.dispatch({ outcome: OUTCOME.CONFIRMED, loseAck: true });
  assert.equal(first.errorCode, 'EXECUTION_UNCERTAIN');
  const operationId = h.channel.findByCommand(PREPARED_DIGEST(h.action));
  h.advance(5_000);

  const record = await operationStore.getOperation(operationId);
  assert.equal(record.status, 'accepted');
  assert.equal(record.attempts, 1);
  assert.equal(record.reservationId, first.reservationId);

  const retry = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'retry-1' });
  assert.equal(retry.ok, false);
  assert.equal(retry.errorCode, 'OPERATION_DUPLICATE');

  // The duplicate reservation is released, not charged.
  const duplicateReservation = h.lastAbortedReservationId;
  assert.ok(duplicateReservation);
  assert.notEqual(duplicateReservation, first.reservationId);
  const duplicateLedger = await h.ledger(duplicateReservation);
  assert.equal(duplicateLedger.reservation.status, 'aborted');
  assert.equal(duplicateLedger.totals.spentByToken['0x00'], undefined);

  // The original reservation still settles the real consumption, once.
  await settleConfirmed(h, first.reservationId, operationId);
  const run = await h.store.getRun(h.runId);
  assert.equal(run.totals.spentByToken['0x00'], '1000');
  assert.equal(run.totals.committedSteps, 1);
  assert.equal(run.totals.abortedSteps, 1);
  assert.equal(h.channel.stats.accepted, 1);

  // Host closes the operation record; nothing remains open.
  await h.closeOperation(operationId, 'confirmed');
  assert.equal((await operationStore.getOperation(operationId)).status, 'confirmed');
  assert.deepEqual(await operationStore.listOpen(), []);
});

test('the operation identity survives a durable restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'totem-op-identity-'));
  const dbPath = join(dir, 'operations.sqlite');
  let store;
  try {
    store = new SqliteStore(dbPath);
    const operations = createDurableDeviceOperationStore(store);
    const first = await operations.claimOperation('op-1', undefined, 1_000, 'res-1');
    assert.equal(first.record.reservationId, 'res-1');
    assert.equal(first.claimed, true);
    await operations.transitionOperation({ ...first.record, status: 'accepted', attempts: 1, updatedAt: 1_000 });
    store.close();

    store = new SqliteStore(dbPath);
    const reopened = createDurableDeviceOperationStore(store);
    const retry = await reopened.claimOperation('op-1', undefined, 2_000, 'res-2');
    assert.equal(retry.claimed, false, 'a fresh process must not re-claim an existing operation');
    assert.equal(retry.record.status, 'accepted');
    assert.equal(retry.record.reservationId, 'res-1', 'the owning reservation survives restart');

    const record = await reopened.getOperation('op-1');
    assert.equal(record.attempts, 1);
    store.close();
  } finally {
    try {
      store?.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
