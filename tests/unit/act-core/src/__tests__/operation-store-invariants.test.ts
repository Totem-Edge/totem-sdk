/**
 * SIM-6 — durable operation ownership, identity, prepared-command binding and
 * lifecycle invariants are enforced at the store boundary.
 */

import { MemoryStore } from '@totemsdk/storage';

import { createDurableDeviceOperationStore } from '../operation-store.js';
import type { DeviceOperationRecord } from '../operation-store.js';
import { toEdgeActionDefinition } from '../edge-adapter.js';
import type { IndustrialActionDefinition, PreparedDeviceOp } from '../edge-adapter.js';
import type { ActionSchema } from '../types.js';

function store() {
  return createDurableDeviceOperationStore(new MemoryStore(), { requireAckMode: 'volatile' });
}

async function claimed(operationId = 'op-1', reservationId: string | undefined = 'res-1'): Promise<DeviceOperationRecord> {
  const s = store();
  const claim = await s.claimOperation(operationId, 'prop-1', 1_000, reservationId);
  return claim.record;
}

describe('SIM-6 durable operation store invariants', () => {
  it('rejects changing reservation ownership', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001 };
    expect(await s.transitionOperation(accepted)).toBe(true);

    expect(await s.transitionOperation({ ...accepted, reservationId: 'res-2', updatedAt: 1_002 })).toBe(false);
    expect(await s.transitionOperation({ ...accepted, reservationId: undefined, updatedAt: 1_002 })).toBe(false);
    expect((await s.getOperation('op-1'))?.reservationId).toBe('res-1');
  });

  it('does not let a legacy ownerless record acquire an owner', async () => {
    const s = store();
    const claim = await s.claimOperation('op-legacy', undefined, 1_000);
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001 };
    expect(await s.transitionOperation(accepted)).toBe(true);
    expect(await s.transitionOperation({ ...accepted, reservationId: 'res-new', updatedAt: 1_002 })).toBe(false);
    expect((await s.getOperation('op-legacy'))?.reservationId).toBeUndefined();
  });

  it('refuses a legacy ownerless operation through the edge adapter without dispatching', async () => {
    const s = store();
    const actuate = jest.fn(async () => ({ ok: true, data: { applied: true } }));
    const def: IndustrialActionDefinition = {
      kind: 'temp.set',
      description: 'set',
      schema: { parameters: [{ name: 'setpoint', type: 'number', required: true }], context: [] } as ActionSchema,
      capability: 'industrial:action',
      effect: 'write',
      policy: { failureMode: 'abort' },
      prepare: async (p) => ({ resourceId: 'HVAC-03', command: { setpoint: p.setpoint } }),
      deriveEffects: () => ({ spends: [] }),
      actuate,
    };
    const edgeDef = toEdgeActionDefinition(def, { operationStore: s });
    const input = { action: 'industrial:temp.set', subject: 'HVAC-03', payload: { setpoint: 22 }, context: {} };
    const prepared = (await edgeDef.prepare(input)) as PreparedDeviceOp;

    // Simulate a pre-SIM-4 legacy record: no reservationId.
    const legacy = await s.claimOperation(prepared.operationId, undefined, 1_000);
    expect(legacy.record.reservationId).toBeUndefined();
    expect(await s.transitionOperation({
      ...legacy.record,
      status: 'confirmed',
      outcome: 'confirmed',
      attempts: 1,
      updatedAt: 1_001,
      preparedCommandHash: prepared.preparedCommandHash,
    })).toBe(true);

    const result = await edgeDef.execute(prepared, {
      action: 'industrial:temp.set',
      runId: 'run-1',
      reservationId: 'res-new',
      stepId: 'step-1',
      preparedCommandDigest: prepared.preparedCommandHash,
    });
    expect(result.ok).toBe(false);
    expect((result as { errorCode?: string }).errorCode).toBe('OPERATION_UNOWNED');
    expect((result as { dispatchState?: string }).dispatchState).toBe('not-dispatched');
    expect(actuate).not.toHaveBeenCalled();
    expect((await s.getOperation(prepared.operationId))?.reservationId).toBeUndefined();
  });

  it('locks the prepared-command binding once recorded', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const first = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001, preparedCommandHash: 'hash-a' };
    expect(await s.transitionOperation(first)).toBe(true);

    expect(await s.transitionOperation({ ...first, status: 'confirmed', outcome: 'confirmed', updatedAt: 1_002, preparedCommandHash: 'hash-b' })).toBe(false);
    expect(await s.transitionOperation({ ...first, status: 'confirmed', outcome: 'confirmed', updatedAt: 1_002, preparedCommandHash: undefined })).toBe(false);
    expect((await s.getOperation('op-1'))?.preparedCommandHash).toBe('hash-a');
  });

  it('protects terminal states from regression and overwrite', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001 };
    expect(await s.transitionOperation(accepted)).toBe(true);
    const confirmed = { ...accepted, status: 'confirmed' as const, outcome: 'confirmed' as const, updatedAt: 1_002 };
    expect(await s.transitionOperation(confirmed)).toBe(true);

    for (const status of ['in-flight', 'accepted', 'running', 'reconciling', 'failed', 'confirmed'] as const) {
      expect(await s.transitionOperation({ ...confirmed, status, outcome: status === 'confirmed' ? 'confirmed' : undefined, updatedAt: 1_003 })).toBe(false);
    }
    expect((await s.getOperation('op-1'))?.status).toBe('confirmed');
  });

  it('rejects stale updates and attempts regression', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 2, updatedAt: 1_010 };
    expect(await s.transitionOperation(accepted)).toBe(true);

    expect(await s.transitionOperation({ ...accepted, status: 'running' as const, updatedAt: 1_009 })).toBe(false);
    expect(await s.transitionOperation({ ...accepted, status: 'running' as const, attempts: 1, updatedAt: 1_011 })).toBe(false);
    expect(await s.transitionOperation({ ...accepted, status: 'running' as const, updatedAt: 1_011 })).toBe(true);
  });

  it('serialises conflicting terminal transitions so only one wins', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001 };
    expect(await s.transitionOperation(accepted)).toBe(true);

    const confirmed = s.transitionOperation({ ...accepted, status: 'confirmed', outcome: 'confirmed', updatedAt: 1_002 });
    const failed = s.transitionOperation({ ...accepted, status: 'failed', outcome: 'failed', updatedAt: 1_002 });
    const outcomes = await Promise.all([confirmed, failed]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(['confirmed', 'failed']).toContain((await s.getOperation('op-1'))?.status);
  });

  it('keeps unknown/reconciling reconcilable until a terminal outcome', async () => {
    const s = store();
    const claim = await s.claimOperation('op-1', 'prop-1', 1_000, 'res-1');
    const accepted = { ...claim.record, status: 'accepted' as const, attempts: 1, updatedAt: 1_001 };
    expect(await s.transitionOperation(accepted)).toBe(true);
    const reconciling = { ...accepted, status: 'reconciling' as const, outcome: 'unknown' as const, updatedAt: 1_002 };
    expect(await s.transitionOperation(reconciling)).toBe(true);
    expect(await s.transitionOperation({ ...reconciling, status: 'confirmed' as const, outcome: 'confirmed' as const, updatedAt: 1_003 })).toBe(true);
  });
});
