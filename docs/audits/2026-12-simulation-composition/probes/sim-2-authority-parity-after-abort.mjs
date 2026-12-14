#!/usr/bin/env node
/**
 * SIM-2 probe — MemoryRunStateStore.abortStep sets the reservation to
 * 'aborted' but leaves the mandate usage row 'reserved'; SqliteRunStateStore
 * records 'aborted'. RFC-022-A requires in-memory/durable parity.
 *
 * Exit 0 when reproduced, 1 when the two authorities agree.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteRunStateStore } from '../../../../packages/agent-policy/dist/index.js';
import { OUTCOME } from '../../../../tests/experiment/lib/device.mjs';
import { createSettlementHarness } from '../../../../tests/experiment/lib/harness.mjs';

const dir = mkdtempSync(join(tmpdir(), 'sim-2-'));
let store;
try {
  const memory = await createSettlementHarness({ runId: 'sim-2' });
  await memory.dispatch({ outcome: OUTCOME.REFUSED });
  const memoryUsage = await memory.store.getMandateUsage(memory.lastAbortedReservationId);

  const clock = { t: 1_000_000 };
  store = new SqliteRunStateStore(join(dir, 'authority.sqlite'), { now: () => clock.t });
  const durable = await createSettlementHarness({ runId: 'sim-2', startAt: clock.t });
  durable.useStore(store);
  await durable.restart();
  await durable.dispatch({ outcome: OUTCOME.REFUSED });
  const durableUsage = await durable.store.getMandateUsage(durable.lastAbortedReservationId);

  const reproduced = memoryUsage[0]?.status === 'reserved' && durableUsage[0]?.status === 'aborted';
  console.log(
    reproduced
      ? 'SIM-2 reproduced: memory mandate row stays "reserved", SQLite row is "aborted".'
      : `SIM-2 not reproduced: memory=${memoryUsage[0]?.status}, sqlite=${durableUsage[0]?.status}.`,
  );
  process.exit(reproduced ? 0 : 1);
} finally {
  try {
    store?.close();
  } catch {
    /* already closed */
  }
  rmSync(dir, { recursive: true, force: true });
}
