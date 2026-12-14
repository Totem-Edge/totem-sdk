#!/usr/bin/env node
/**
 * SIM-4 probe — duplicate operation identity across reservations.
 *
 * An ACK-lost dispatch leaves a held reservation. The agent retries with a new
 * idempotency key, creating a second reservation. The durable operation record
 * names the reservation that owns the operation; the duplicate reservation is
 * refused (`OPERATION_DUPLICATE` / not-dispatched) and released, so only the
 * owning reservation can settle the real consumption.
 *
 * Exit 0 when reproduced (double charge), 1 when the SDK prevents it.
 */

import { OUTCOME } from '../../../../tests/experiment/lib/device.mjs';
import { createSettlementHarness } from '../../../../tests/experiment/lib/harness.mjs';
import { MANDATE_PROOF_ID } from '../../../../tests/experiment/lib/sdk-native.mjs';

// maxParallel 2: the ordinary case for a host with concurrent actions. At
// maxParallel 1 the concurrency ceiling incidentally blocks the retry.
const h = await createSettlementHarness({ maxParallel: 2 });
const preparedCommandDigest = `prepared:${h.action}`;

const first = await h.dispatch({ outcome: OUTCOME.CONFIRMED, loseAck: true });
const operationId = h.channel.findByCommand(preparedCommandDigest);
h.advance(5_000);

const retry = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'sim-4-retry' });
const record = await h.operationStore.getOperation(operationId);

// A host that reconciles per reservation tries to settle every reservation it
// was given. The duplicate is already aborted; settle errors are not a double
// charge, so observe the outcome rather than aborting the probe.
const attempted = [first.reservationId];
if (retry.reservationId && retry.errorCode !== 'OPERATION_DUPLICATE') {
  attempted.push(retry.reservationId);
}
for (const reservationId of attempted) {
  const instruction = h.settlementFor(reservationId, operationId, {
    preparedCommandDigest,
    mandateIds: [MANDATE_PROOF_ID],
  });
  if (!instruction) continue;
  try {
    await h.run.policy.settleActual(instruction);
  } catch {
    /* rejected: reservation was not the owner or was already released */
  }
}

const run = await h.store.getRun(h.runId);
const charged = run.totals.spentByToken['0x00'];
const actuations = h.channel.stats.accepted;

const reproduced = charged === '2000' && actuations === 1;
console.log(
  reproduced
    ? `SIM-4 reproduced: ${actuations} actuation charged ${charged} across two reservations (${run.totals.committedSteps} settlements).`
    : `SIM-4 not reproduced: charged ${charged} for ${actuations} actuation(s); `
      + `retry=${retry.errorCode ?? 'accepted'}, owner=${record?.reservationId ?? 'none'}.`,
);
process.exit(reproduced ? 0 : 1);
