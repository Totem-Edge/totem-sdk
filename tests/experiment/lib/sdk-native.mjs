/**
 * Native SDK fixture for the governed-settlement experiment.
 *
 * Everything here is real `@totemsdk/*` code: identity documents, signed
 * mandates, the authority-bound autonomy policy, the run-state authority and
 * the governed agent runtime. Only the *environment* is synthetic (the
 * actuation channel in `device.mjs`).
 *
 * This is the distinction the experiment exists to test. Re-implementing the
 * settlement state machine here would reproduce our own assumptions and hide
 * defects in the SDK.
 */

import { readFileSync } from 'node:fs';

import {
  init,
  scriptFromWotsPk,
  scriptToAddress,
  wotsKeypairFromSeed,
} from '../../../packages/core/dist/index.js';
import {
  GrantBoundAutonomyPolicy,
  MemoryRunStateStore,
} from '../../../packages/agent-policy/dist/index.js';
import { createAgentMandate } from '../../../packages/authority/dist/index.js';
import { createProof, signProof } from '../../../packages/proof/dist/index.js';
import {
  createDelegationClaim,
  createIdentityDocument,
  signIdentityClaim,
} from '../../../packages/identity/dist/index.js';
import {
  createAgentEdgeRuntime,
  createCapabilitySet,
  createEdgeActionRegistry,
} from '../../../packages/edge/dist/index.js';

// WOTS signing is WASM-backed; initialise the kernel exactly as the existing
// qualification suites do.
const coreGlue = new URL('../../../packages/core-wasm/pkg-web/totemsdk_core_wasm.js', import.meta.url);
await init({ module_or_path: readFileSync(new URL('./totemsdk_core_wasm_bg.wasm', coreGlue)) });

const SEED_ROOT = seed(400);
const SEED_CTRL = seed(401);
const SEED_AGENT = seed(403);

function seed(n) {
  const s = new Uint8Array(32);
  s[0] = n & 0xff;
  return s;
}

function addressOf(seedBytes, keyIndex = 0) {
  return scriptToAddress(scriptFromWotsPk(wotsKeypairFromSeed(seedBytes, keyIndex).pk));
}

export const ADDRESSES = {
  root: addressOf(SEED_ROOT, 0),
  controller: addressOf(SEED_CTRL, 0),
  agent: addressOf(SEED_AGENT, 0),
};

export const MANDATE_PROOF_ID = 'totem:mandate:experiment';

/**
 * Build the identity graph and the mandate proof that authorises the agent.
 * The mandate is signed with WOTS key index 1 (the delegation claim uses 0) so
 * the fixture does not reuse a one-time key across two messages.
 */
export async function createAuthorityFixture({ usageLimit = { maxCount: 100 }, scope = '*' } = {}) {
  const document = createIdentityDocument({
    kind: 'agent',
    rootAddress: ADDRESSES.root,
    controllerAddress: ADDRESSES.controller,
  });
  const claim = createDelegationClaim({
    issuer: ADDRESSES.root,
    subject: document.id,
    delegatedAddress: ADDRESSES.agent,
    scopes: ['authority:grant'],
    issuedAt: 1000,
  });
  const signedClaim = await signIdentityClaim(claim, SEED_ROOT, 0);

  const resolver = {
    resolve: (id) => (id === document.id ? { document, claims: [signedClaim] } : undefined),
  };

  const mandate = createAgentMandate({
    // The controller issues the mandate. `isGrantorAuthorized` permits root or
    // controller, and using the controller keeps every WOTS one-time key bound
    // to exactly one message in this fixture (root/0 signs the delegation
    // claim, controller/0 signs the mandate).
    grantor: ADDRESSES.controller,
    grantee: ADDRESSES.agent,
    principal: document.id,
    scope,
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
  const proof = await signProof(unsigned, SEED_CTRL, 0);

  return { document, identityResolver: resolver, mandateProof: proof, mandate };
}

export const PROFILE_ID = 'experiment';

/** Autonomy profile: one step at a time, bounded gross spend. */
export const AUTONOMY_PROFILE = {
  profileId: PROFILE_ID,
  mode: 'dynamic',
  runLimits: {
    maxSteps: 20,
    maxParallel: 1,
    maxFailures: 3,
    maxDurationMs: 3_600_000,
    maxGrossSpend: { tokenId: '0x00', amount: '10000' },
    maxFees: { tokenId: '0x00', amount: '10' },
  },
  boundaryFailure: 'request_narrow_grant',
};

/**
 * A real governed run over a chosen run-state store.
 * `now` is a caller-controlled clock so reservation lease behaviour is
 * exercised deterministically rather than by sleeping.
 */
export async function openGovernedRun({
  stateStore,
  now,
  runId = 'sim-run-1',
  usageLimit,
  mandateResolver,
  /** Concurrency ceiling for this run. Default 1 (the profile's value). */
  maxParallel = AUTONOMY_PROFILE.runLimits.maxParallel,
}) {
  const fixture = await createAuthorityFixture({ usageLimit });
  // A per-run profile copy: the shared constant is never mutated.
  const profile = {
    ...AUTONOMY_PROFILE,
    runLimits: { ...AUTONOMY_PROFILE.runLimits, maxParallel },
  };
  const policy = new GrantBoundAutonomyPolicy({
    autonomyProfiles: { [PROFILE_ID]: profile },
    mandateResolver: mandateResolver ?? (async (id) => (id === MANDATE_PROOF_ID ? fixture.mandateProof : undefined)),
    identityResolver: fixture.identityResolver,
    stateStore,
    now,
  });
  // Idempotent open: after a restart the run snapshot already exists.
  const existing = await policy.getRun(runId);
  if (!existing) {
    await policy.openRun({
      runId,
      agentId: ADDRESSES.agent,
      principal: fixture.document.id,
      grantProofIds: [MANDATE_PROOF_ID],
      profileId: PROFILE_ID,
      startedAt: now(),
    });
  }
  return { ...fixture, policy, runId };
}

/**
 * Register one asynchronous action definition on a fresh registry and build the
 * governed runtime. The definition's `execute` is supplied by the caller — it
 * is the real SDK seam through which the synthetic device is reached.
 */
export function createGovernedRuntime({
  policy,
  runId,
  principal,
  now,
  action,
  execute,
  capability = 'industrial:action',
}) {
  const registry = createEdgeActionRegistry();
  registry.register(
    {
      capability,
      effect: 'write',
      executionMode: 'asynchronous',
      prepare: async () => ({
        operationId: `${action}:op`,
        preparedCommandHash: `prepared:${action}`,
        command: { action },
      }),
      deriveEffects: () => ({ spends: [{ tokenId: '0x00', amount: '1000' }], fees: [], channels: [] }),
      execute,
    },
    action,
  );
  const runtime = createAgentEdgeRuntime({
    deviceId: 'dev-experiment',
    capabilities: createCapabilitySet([capability]),
    registry,
    policy,
    runId,
    principal,
    agentId: ADDRESSES.agent,
    now,
  });
  return { runtime, registry };
}

export { MemoryRunStateStore };
