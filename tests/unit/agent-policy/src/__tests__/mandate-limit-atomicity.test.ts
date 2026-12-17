/**
 * SIM-5 — mandate ceilings include outstanding reservations and are enforced
 * atomically with the reservation across both run-state authorities.
 */

import { createAgentMandate } from '@totemsdk/authority';
import { createProof, signProof } from '@totemsdk/proof';
import { createIdentityDocument, createDelegationClaim, signIdentityClaim } from '@totemsdk/identity';
import { wotsKeypairFromSeed, scriptFromWotsPk, scriptToAddress } from '@totemsdk/core';
import type { AuthorityIdentityResolver, UsageLimit } from '@totemsdk/authority';
import type { SignedProof } from '@totemsdk/proof';

import { GrantBoundAutonomyPolicy } from '../grant-bound-autonomy.js';
import { MemoryRunStateStore, type RunStateStore } from '../run-state-store.js';
import { SqliteRunStateStore } from '../sqlite-run-state-store.js';
import {
  computeSettlementId,
  type SettlementInstructionV1,
} from '../../../../../packages/agent-policy/src/settlement.js';
import type { AutonomyProfile, CanonicalAgentAction } from '../run.js';

function seed(n: number): Uint8Array {
  const s = new Uint8Array(32);
  s[0] = n & 0xff;
  return s;
}
function addressOf(seedBytes: Uint8Array): string {
  return scriptToAddress(scriptFromWotsPk(wotsKeypairFromSeed(seedBytes, 0).pk));
}
const SEED_ROOT = seed(300);
const SEED_CTRL = seed(301);
const SEED_AGENT = seed(303);
const ADDR_ROOT = addressOf(SEED_ROOT);
const ADDR_AGENT = addressOf(SEED_AGENT);
const MANDATE_ID = 'totem:mandate:sim5';

let PRINCIPAL_ID = 'PRINCIPAL';

async function makeResolver(): Promise<{ resolver: AuthorityIdentityResolver; identityId: string }> {
  const doc = createIdentityDocument({
    kind: 'agent',
    rootAddress: ADDR_ROOT,
    controllerAddress: addressOf(SEED_CTRL),
  });
  const claim = createDelegationClaim({
    issuer: ADDR_ROOT,
    subject: doc.id,
    delegatedAddress: ADDR_AGENT,
    scopes: ['authority:grant'],
    issuedAt: 1000,
  });
  const signed = await signIdentityClaim(claim, SEED_ROOT, 0);
  const graph = { document: doc, claims: [signed] };
  return {
    resolver: { resolve: (id: string) => (id === doc.id ? graph : undefined) } as AuthorityIdentityResolver,
    identityId: doc.id,
  };
}

function makeMandateProof(identityId: string, usageLimit: UsageLimit): SignedProof {
  const mandate = createAgentMandate({
    grantor: ADDR_ROOT,
    grantee: ADDR_AGENT,
    principal: identityId,
    scope: '*',
    usageLimit,
    issuedAt: 0,
  });
  const unsigned = createProof({
    kind: 'custom',
    subject: { id: mandate.grantee, kind: 'agent' },
    issuer: mandate.grantor,
    issuedAt: mandate.issuedAt,
    expiresAt: mandate.expiresAt,
    payload: { schema: 'totem:authority:mandate/v1', mandate },
  });
  return signProof(unsigned, SEED_ROOT, 0);
}

const PROFILE: AutonomyProfile = {
  profileId: 'sim5',
  mode: 'dynamic',
  runLimits: {
    maxSteps: 20,
    maxParallel: 10,
    maxFailures: 5,
    maxDurationMs: 3_600_000,
    maxGrossSpend: { tokenId: '0x00', amount: '100000' },
    maxFees: { tokenId: '0x00', amount: '0' },
  },
  boundaryFailure: 'reject',
};

function action(runId: string, stepId: string, amount = '800'): CanonicalAgentAction {
  return {
    action: 'pay',
    principal: PRINCIPAL_ID,
    agent: ADDR_AGENT,
    effects: {
      spends: [{ tokenId: '0x00', amount }],
      fees: [],
      channels: [],
    },
    runId,
    stepId,
    nonce: `${runId}:${stepId}`,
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

interface CaseFactory {
  name: string;
  create: (clock: { t: number }) => RunStateStore;
  close?: (store: RunStateStore) => void;
}

const CASES: CaseFactory[] = [
  { name: 'memory', create: (clock) => new MemoryRunStateStore({ now: () => clock.t }) },
];
if (sqliteAvailable()) {
  CASES.push({
    name: 'sqlite',
    create: (clock) => new SqliteRunStateStore(':memory:', { now: () => clock.t }),
    close: (store) => (store as SqliteRunStateStore).close(),
  });
}

interface Harness {
  policy: GrantBoundAutonomyPolicy;
  store: RunStateStore;
  clock: { t: number };
  close: () => void;
}

async function openCase(
  factory: CaseFactory,
  usageLimit: UsageLimit = { maxCount: 100, maxTotal: '1000' },
  initialClock = 1_000,
): Promise<Harness> {
  const clock = { t: initialClock };
  const store = factory.create(clock);
  const { resolver, identityId } = await makeResolver();
  PRINCIPAL_ID = identityId;
  const mandate = makeMandateProof(identityId, usageLimit);
  const policy = new GrantBoundAutonomyPolicy({
    autonomyProfiles: { sim5: PROFILE },
    mandateResolver: async (id) => (id === MANDATE_ID ? mandate : undefined),
    identityResolver: resolver,
    stateStore: store,
    now: () => clock.t,
  });
  return {
    policy,
    store,
    clock,
    close: () => factory.close?.(store),
  };
}

async function openRun(h: Harness, runId = 'run-1'): Promise<void> {
  await h.policy.openRun({
    runId,
    agentId: ADDR_AGENT,
    principal: PRINCIPAL_ID,
    grantProofIds: [MANDATE_ID],
    profileId: 'sim5',
  });
}

function settleActualInstruction(
  reservationId: string,
  actualAmount: string,
  reservedAmount = '800',
): SettlementInstructionV1 {
  const body = {
    schema: 'totem:act:settlement/v1' as const,
    reservationId,
    operationId: 'op-1',
    preparedCommandDigest: 'prepared-1',
    dispatchState: 'dispatched' as const,
    terminalOutcome: 'failed' as const,
    disposition: 'settle-actual' as const,
    actual: {
      schema: 'totem:act:actual-consumption/v1' as const,
      spends: [{ tokenId: '0x00', amount: actualAmount }],
      fees: [],
      mandateUsage: [{ mandateId: MANDATE_ID, count: 1, amount: actualAmount }],
      evidenceRefs: ['meter:1'],
      measuredAt: 1_500,
      measurementStatus: 'verified' as const,
    },
    evidenceRefs: ['meter:1'],
  };
  void reservedAmount;
  return { ...body, settlementId: computeSettlementId(body) };
}

describe.each(CASES)('SIM-5 atomic mandate limits — $name', (factory) => {
  it('counts an outstanding reservation against a second sequential request', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h);
      const first = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 's1', nonce: 'n1', action: action('run-1', 's1', '800'),
      });
      expect(first.outcome).toBe('approved');

      const second = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 's2', nonce: 'n2', action: action('run-1', 's2', '800'),
      });
      expect(second.outcome).not.toBe('approved');
      const run = await h.policy.getRun('run-1');
      expect(run?.totals.reservedSteps).toBe(1);
      expect(run?.totals.committedSteps).toBe(0);
    } finally {
      h.close();
    }
  });

  it('admits exactly one of two concurrent reservations under the ceiling', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h);
      const results = await Promise.all([
        h.policy.authorizeAndReserve({
          runId: 'run-1', stepId: 'c1', nonce: 'cn1', action: action('run-1', 'c1', '800'),
        }),
        h.policy.authorizeAndReserve({
          runId: 'run-1', stepId: 'c2', nonce: 'cn2', action: action('run-1', 'c2', '800'),
        }),
      ]);
      expect(results.filter((r) => r.outcome === 'approved')).toHaveLength(1);
      expect(results.filter((r) => r.outcome !== 'approved')).toHaveLength(1);
      const run = await h.policy.getRun('run-1');
      expect(run?.totals.reservedSteps).toBe(1);
    } finally {
      h.close();
    }
  });

  it('keeps unknown (expired) usage held until explicit release', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h);
      const first = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'u1', nonce: 'un1', action: action('run-1', 'u1', '800'),
      });
      expect(first.outcome).toBe('approved');
      const reservationId = (first as { reservationId: string }).reservationId;

      h.clock.t += 60_001;
      const held = await h.policy.recoverReservations('run-1');
      expect(held).toHaveLength(1);
      expect((await h.store.getMandateUsage(reservationId))[0].status).toBe('unknown');

      const blocked = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'u2', nonce: 'un2', action: action('run-1', 'u2', '300'),
      });
      expect(blocked.outcome).not.toBe('approved');

      await h.policy.reconcileReservation(reservationId, 'definitely-not-executed');
      const allowed = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'u3', nonce: 'un3', action: action('run-1', 'u3', '800'),
      });
      expect(allowed.outcome).toBe('approved');
    } finally {
      h.close();
    }
  });

  it('charges settled actual usage rather than the original reservation', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h);
      const first = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'p1', nonce: 'pn1', action: action('run-1', 'p1', '800'),
      });
      expect(first.outcome).toBe('approved');
      const reservationId = (first as { reservationId: string }).reservationId;

      h.clock.t += 5_000;
      await h.policy.settleActual(settleActualInstruction(reservationId, '400'));

      const within = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'p2', nonce: 'pn2', action: action('run-1', 'p2', '600'),
      });
      expect(within.outcome).toBe('approved');

      const over = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'p3', nonce: 'pn3', action: action('run-1', 'p3', '1'),
      });
      expect(over.outcome).not.toBe('approved');
    } finally {
      h.close();
    }
  });

  it('releases mandate budget on abort', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h);
      const first = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'a1', nonce: 'an1', action: action('run-1', 'a1', '800'),
      });
      expect(first.outcome).toBe('approved');
      await h.policy.abort((first as { reservationId: string }).reservationId, 'refused');

      const second = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'a2', nonce: 'an2', action: action('run-1', 'a2', '800'),
      });
      expect(second.outcome).toBe('approved');
    } finally {
      h.close();
    }
  });

  it('enforces a shared mandate across multiple runs', async () => {
    const h = await openCase(factory);
    try {
      await openRun(h, 'run-1');
      await openRun(h, 'run-2');

      const first = await h.policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'm1', nonce: 'mn1', action: action('run-1', 'm1', '800'),
      });
      expect(first.outcome).toBe('approved');

      const second = await h.policy.authorizeAndReserve({
        runId: 'run-2', stepId: 'm2', nonce: 'mn2', action: action('run-2', 'm2', '800'),
      });
      expect(second.outcome).not.toBe('approved');
    } finally {
      h.close();
    }
  });
});

describe('SIM-5 durable restart', () => {
  it('holds outstanding mandate usage across a SQLite reopen', async () => {
    if (!sqliteAvailable()) return;
    const dir = require('node:os').tmpdir();
    const path = `${dir}/totem-sim5-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;
    const clock = { t: 1_000 };
    const { resolver, identityId } = await makeResolver();
    PRINCIPAL_ID = identityId;
    const mandate = makeMandateProof(identityId, { maxCount: 100, maxTotal: '1000' });

    let store = new SqliteRunStateStore(path, { now: () => clock.t });
    try {
      let policy = new GrantBoundAutonomyPolicy({
        autonomyProfiles: { sim5: PROFILE },
        mandateResolver: async () => mandate,
        identityResolver: resolver,
        stateStore: store,
        now: () => clock.t,
      });
      await policy.openRun({
        runId: 'run-1', agentId: ADDR_AGENT, principal: PRINCIPAL_ID,
        grantProofIds: [MANDATE_ID], profileId: 'sim5',
      });
      const first = await policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'r1', nonce: 'rn1', action: action('run-1', 'r1', '800'),
      });
      expect(first.outcome).toBe('approved');
      store.close();

      store = new SqliteRunStateStore(path, { now: () => clock.t });
      policy = new GrantBoundAutonomyPolicy({
        autonomyProfiles: { sim5: PROFILE },
        mandateResolver: async () => mandate,
        identityResolver: resolver,
        stateStore: store,
        now: () => clock.t,
      });
      const second = await policy.authorizeAndReserve({
        runId: 'run-1', stepId: 'r2', nonce: 'rn2', action: action('run-1', 'r2', '800'),
      });
      expect(second.outcome).not.toBe('approved');
    } finally {
      try { store.close(); } catch { /* already closed */ }
      require('node:fs').unlinkSync(path);
    }
  });
});
