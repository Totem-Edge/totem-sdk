#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-5 — the native provider confirms a transaction without checking the
 * committed state, and reads "not in the node's index" as a reorg.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `check()` (providers/native-node.ts:107-136) looks up `record.txId`, computes
 * a depth from the tip and returns `confirmed` once depth >= minConfirmations.
 * It never calls `stateMatches()` — only `verify()` does that
 * (providers/native-node.ts:159). So `AnchorService.check()` persists
 * `status: 'confirmed'` for a transaction that does not carry the anchor
 * commitment at all; the commitment is first examined by a later `verify()`
 * call, which then returns `valid: false` for the record the service just
 * called confirmed. A provider that maps the txId to the wrong transaction (or
 * a node that returns any tx for the id) gets the anchor recorded as final with
 * no commitment evidence.
 *
 * The same lookup has no way to say "I do not know": `if (!tx)` returns
 * `reorged` for any `confirmed` record (line 113-116). A node that has not yet
 * indexed the tx, is resyncing, or was pruned returns null for a live
 * transaction, and the record is downgraded to `reorged` — indistinguishable
 * from a real reorg, and indistinguishable from "never broadcast" for a
 * `submitted` record.
 *
 * Adversary: the injected chain provider (a declared threat: "tx body"). It
 * returns a mined transaction with the wrong state, or omits the transaction
 * once, and the service's lifecycle status misreports the anchor as final /
 * reorged without any change on chain.
 *
 * EXPECTED ON FREEZE: fails (confirmed without the commitment; reorged on a
 * single miss).
 * EXPECTED AFTER FIX: passes.
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-5-native-confirms-without-state.cjs
 */

const path = require('node:path');

if (!process.env.JEST_WORKER_ID) {
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const config = {
    rootDir: root,
    testEnvironment: 'node',
    testMatch: [path.resolve(__filename)],
    moduleFileExtensions: ['ts', 'js', 'cjs', 'mjs'],
    modulePathIgnorePatterns: ['<rootDir>/packages/.*/dist/'],
    transform: {
      '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true } }],
      '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true } }],
    },
    moduleNameMapper: {
      '^@totemsdk/proof-anchor$': '<rootDir>/packages/proof-anchor/src/index.ts',
      '^@totemsdk/proof$': '<rootDir>/packages/proof/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/types$': '<rootDir>/packages/storage/src/types.ts',
      '^@totemsdk/storage/errors$': '<rootDir>/packages/storage/src/errors.ts',
      '^(\\.{1,2}/.*)\\.js$': '$1',
    },
  };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand'], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

const { createProof, signProof } = require('@totemsdk/proof');
const {
  AnchorService,
  createNativeNodeAnchorProvider,
  createDurableAnchorJournal,
} = require('@totemsdk/proof-anchor');
const { MemoryStore } = require('@totemsdk/storage');

function seed(byte) {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

const PROOF = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'totem:subject:anc-5', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(17),
  0,
);

const TX_ID = 'native-tx-anc-5';

/** A chain provider whose tx body does not carry the anchor commitment. */
function chainStub(options = {}) {
  const unrelatedTx = {
    txpowid: TX_ID,
    block: 100,
    outputs: [
      {
        address: 'MxSomeoneElse',
        amount: '1',
        // A state output exists, but at another port with another value.
        state: [{ port: 7, value: 'f'.repeat(64), type: 'hex' }],
      },
    ],
    inputs: [],
  };
  const state = { missing: options.missing === true, tx: unrelatedTx };
  return {
    state,
    provider: {
      async getTransaction() {
        if (state.missing) return null;
        return state.tx;
      },
      async getTip() {
        return { block: 110, hash: 'tip', timestamp: 0 };
      },
      async getCoins() {
        return [];
      },
      async submitTransaction() {
        return { success: true, txpowid: TX_ID };
      },
    },
  };
}

function nativeProvider(chain, port) {
  return createNativeNodeAnchorProvider({
    provider: chain.provider,
    ownerAddresses: ['MxOwner'],
    ownerPublicKey: '00'.repeat(32),
    signer: async () => ({ witness: '00', publicKey: '00' }),
    port,
  });
}

/** Seed a submitted record with a txId through the real journal + service. */
async function seededAnchor(provider, extra = {}) {
  const shared = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
  const service = new AnchorService({ provider, journal: shared });
  const draft = await service.create(PROOF, extra);
  await shared.saveRecord({
    ...(await shared.getRecord(draft.anchorId)),
    status: 'submitted',
    txId: TX_ID,
    submittedAt: 2_000,
    attempts: 1,
  });
  return { service, shared, draft };
}

describe('R3-ANC-5 native check evidence', () => {
  it('does not confirm a transaction that does not carry the commitment', async () => {
    const chain = chainStub();
    const provider = nativeProvider(chain, 0);
    const { service, draft } = await seededAnchor(provider);

    const checked = await service.check(draft.anchorId);
    const verification = await service.verify(draft.anchorId);
    console.log('check:', JSON.stringify(checked));
    console.log('verify:', JSON.stringify(verification));

    // Invariant: `confirmed` requires the commitment seen in the tx state, the
    // same fact verify() reports. The two must not disagree.
    expect(checked.status).toBe('submitted');
    expect(verification.valid).toBe(false);
    expect((checked.status === 'confirmed') === verification.valid).toBe(true);
  });

  it('does not read a missing transaction as a reorg', async () => {
    const chain = chainStub();
    const provider = nativeProvider(chain, 0);
    chain.state.missing = true; // resync / prune / lagging index, tx still live

    const afterMiss = await provider.check({
      anchorId: 'a',
      proofId: 'p',
      commitment: 'a'.repeat(64),
      provider: 'minima-node',
      chainId: 'minima',
      port: 0,
      idempotencyKey: 'k',
      status: 'confirmed',
      createdAt: 1,
      attempts: 1,
      txId: TX_ID,
    });
    console.log('after a single missing lookup:', JSON.stringify(afterMiss));
    // A lookup miss is "unknown", not "the chain reorged it out".
    expect(afterMiss.status).not.toBe('reorged');
  });
});
