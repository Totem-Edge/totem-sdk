#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-5 — the canonical VTXO claim preimage names the signer but not the
 * payee, so one signed claim is valid for any destination.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `computeVtxoClaimPreimage` (@totemsdk/vtxo claim-policy.ts:95-119) binds:
 *   domain | poolId | vtxoId | tokenId | amount | owner | signer | block |
 *   claimAmount | path | scope | htlc(paymentId,hashlock,status) | preimage
 * and nothing else. There is no recipient/beneficiary field, no nonce and no
 * single-use marker, so the bytes the owner signs say "this VTXO may be
 * claimed", not "pay X".
 *
 * The host's verifier (verifiers.ts:183-215) then correctly checks that the
 * signature belongs to `signer`:
 *   - key-shaped signer: the 32-byte root key itself (self-authenticating but
 *     only authoritative for a policy that already names that key);
 *   - address-shaped signer: resolved through the provider (R3-DEP-2 covers the
 *     missing address→key binding);
 *   - `publicKey` is only a hint and must equal the resolved key.
 * All of that is sound. What it proves is bounded by the preimage: a hostile
 * operator/relayer that receives the owner's signed claim can submit it with its
 * own payout address, and nothing the verifier looks at changes.
 *
 * Concrete adversary: the owner signs a claim and sends it to the pool operator
 * (the normal flow). The operator — or anyone who observes the witness — uses
 * the same `(signer, signature)` bytes in a payout record whose recipient is the
 * operator. The host reports `policySatisfied: true`; the owner's signature has
 * not authorised that payee.
 *
 * EXPECTED ON FREEZE: fails (two different destinations hash to the same bytes,
 * so the same signature verifies for both).
 * EXPECTED AFTER FIX: passes (the destination is inside the canonical preimage,
 * so a signature for one payee does not verify for another).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-5-claim-preimage-no-payee.cjs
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
      '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
      '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
    },
    moduleNameMapper: {
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
      '^@totemsdk/minima-rpc$': '<rootDir>/packages/minima-rpc/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/omnia$': '<rootDir>/packages/omnia/src/index.ts',
      '^@totemsdk/omnia-factory$': '<rootDir>/packages/omnia-factory/src/index.ts',
      '^@totemsdk/omnia-pool$': '<rootDir>/packages/omnia-pool/src/index.ts',
      '^@totemsdk/omnia-router$': '<rootDir>/packages/omnia-router/src/index.ts',
      '^@totemsdk/omnia-splice$': '<rootDir>/packages/omnia-splice/src/index.ts',
      '^@totemsdk/vtxo$': '<rootDir>/packages/vtxo/src/index.ts',
      '^@totemsdk/liquidity-bond$': '<rootDir>/packages/liquidity-bond/src/index.ts',
      '^@totemsdk/identity$': '<rootDir>/packages/identity/src/index.ts',
      '^@totemsdk/wots-lease$': '<rootDir>/packages/wots-lease/src/index.ts',
      '^@totemsdk/agent-policy$': '<rootDir>/packages/agent-policy/src/index.ts',
      '^@totemsdk/agent-policy/settlement$': '<rootDir>/packages/agent-policy/src/settlement.ts',
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/sqlite$': '<rootDir>/packages/storage/src/adapters/sqlite-store.ts',
      '^@totemsdk/storage/sqlite-sync$': '<rootDir>/packages/storage/src/adapters/sync-sqlite-store.ts',
      '^@totemsdk/storage/memory$': '<rootDir>/packages/storage/src/adapters/memory-store.ts',
      '^@totemsdk/storage/fs$': '<rootDir>/packages/storage/src/adapters/file-store.ts',
      '^@totemsdk/storage/journal$': '<rootDir>/packages/storage/src/journal.ts',
      '^@totemsdk/storage/snapshot$': '<rootDir>/packages/storage/src/snapshot.ts',
      '^@totemsdk/storage/codec$': '<rootDir>/packages/storage/src/codec.ts',
      '^@totemsdk/storage/errors$': '<rootDir>/packages/storage/src/errors.ts',
      '^@totemsdk/storage/types$': '<rootDir>/packages/storage/src/types.ts',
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

const os = require('node:os');
const { sha3_256 } = require('@totemsdk/core');
const { computeVtxoClaimPreimage } = require('@totemsdk/vtxo');
const { createHostSigning } = require('../../../../packages/omnia-host/src/signing.ts');
const { loadConfigFromEnv } = require('../../../../packages/omnia-host/src/config.ts');
const { createChainVtxoClaimVerifier } = require('../../../../packages/omnia-host/src/verifiers.ts');

const HEX_SEED = '0x' + 'ab'.repeat(32);
const dbPath = `${os.tmpdir()}/omnia-host-probe-claim-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;
const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));
const OWNER_KEY = signing.publicKeyDigest;

const vtxo = {
  vtxoId: 'vtxo-1',
  poolId: 'pool-1',
  tokenId: '0x00',
  amount: 100n,
  owner: OWNER_KEY,
};
const witness = { signers: [OWNER_KEY], path: 'claim', scope: 'claim', claimAmount: 100n };
const ctx = { block: 5, poolId: 'pool-1', tokenId: '0x00' };

/** The same claim authorising a payout to `destination`. */
function preimageFor(destination) {
  return computeVtxoClaimPreimage(vtxo, { ...witness, destination }, ctx, OWNER_KEY);
}

describe('R3-HOST-5 a VTXO claim names the payee it authorises', () => {
  it('produces different canonical bytes for different payout destinations', () => {
    const toOwner = Buffer.from(preimageFor('MxOWNER'));
    const toRelayer = Buffer.from(preimageFor('MxRELAYER'));
    console.log('preimage(owner) ->', toOwner.toString('utf8').slice(0, 80) + '…');
    expect(toOwner.equals(toRelayer)).toBe(false);
  });

  it('does not accept the owner signature for a different payee', async () => {
    const verifier = createChainVtxoClaimVerifier({
      // The key path needs no lookup; this also documents that the signer
      // identity is self-authenticating, not a hint the caller can pick freely.
      chainProvider: { getAddressInfo: async () => ({ publickey: OWNER_KEY, script: 'ff' }) },
    });
    const signature = await signing.signer.sign(sha3_256(preimageFor('MxOWNER')), {
      addressIndex: 0,
      l1: 0,
      l2: 0,
    });
    const forOwner = await verifier({
      signer: OWNER_KEY,
      preimage: preimageFor('MxOWNER'),
      signature,
    });
    const forRelayer = await verifier({
      signer: OWNER_KEY,
      preimage: preimageFor('MxRELAYER'),
      signature,
    });
    console.log('verifies for owner ->', forOwner, '| verifies for relayer ->', forRelayer);
    expect(forOwner).toBe(true);
    // A signature over a claim that names no payee cannot distinguish the two.
    expect(forRelayer).toBe(false);
  });
});
