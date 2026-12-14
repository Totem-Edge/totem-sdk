#!/usr/bin/env node
/**
 * SIM-1 probe — a mandate's usageLimit.maxTotal is never consumed by governed
 * edge actions, because AgentEdgeRuntime does not populate
 * CanonicalAgentAction.constraints (so authority/usage.ts derives no amount).
 *
 * Exit 0 when reproduced, 1 when the SDK has started enforcing the cap.
 */

import { OUTCOME } from '../../../../tests/experiment/lib/device.mjs';
import { createSettlementHarness } from '../../../../tests/experiment/lib/harness.mjs';
import { MANDATE_PROOF_ID } from '../../../../tests/experiment/lib/sdk-native.mjs';

const h = await createSettlementHarness({ usageLimit: { maxCount: 100, maxTotal: '1000' } });

// First action consumes the mandate's entire declared total (1000).
const first = await h.dispatch({ outcome: OUTCOME.CONFIRMED });
h.advance(5_000);
await h.run.policy.settleActual(
  h.settlementFor(first.reservationId, first.operationId, {
    preparedCommandDigest: `prepared:${h.action}`,
    mandateIds: [MANDATE_PROOF_ID],
  }),
);

const spent = (await h.store.getRun(h.runId)).totals.spentByToken['0x00'];
const reservation = await h.store.getReservation(first.reservationId);

// Second action against an exhausted mandate.
const second = await h.dispatch({ outcome: OUTCOME.CONFIRMED }, { idempotencyKey: 'sim-1-second' });

const reproduced =
  spent === '1000' &&
  reservation.usageDeltas?.[0]?.delta?.amount === undefined &&
  second.ok === true;

console.log(
  reproduced
    ? `SIM-1 reproduced: mandate total 1000 spent, yet a second action was authorised (${second.reservationId}).`
    : `SIM-1 not reproduced: second action ${second.ok ? 'allowed' : `denied (${second.errorCode})`}.`,
);
process.exit(reproduced ? 0 : 1);
