#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-4 — the default chain adapter drops verifyDeposit, so the host's
 * deposit gate never reads a coin proof on the path a real host takes.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `createTotemNodeAdapter` (chain/totem-node-adapter.ts:91-133) re-exports
 * `getCoins`, `getAddressInfo`, `exportCoin`, `getTransaction`, `getProof`,
 * `getTip`, ... but not `verifyDeposit`, even though the provider it wraps —
 * `MinimaRpcProvider` — implements it (providers/minima-rpc.ts:103-131) and the
 * adapter forwards every other optional method. The adapter is what
 * `lifecycle.ts:552-568` builds when a deployment does not inject a provider, so
 * this is the default host.
 *
 * `omnia/depositToPool` (api/methods.ts:3257-3307) branches:
 *   - `chain.verifyDeposit` present → requireConfirmed + minConfirmations + tip;
 *   - otherwise → `getCoin`, then `mmrentry !== '0'`, `created > 0`,
 *     `tip - created + 1 >= 1`, address string, token, amount.
 * On the default adapter the second branch always runs. That branch is a pure
 * object check: the provider's `coinproof` (and any MMR root) is never read, and
 * the same provider's `verifyDeposit` — which would read it — is unreachable.
 *
 * Concrete adversary: the injected/hostile node answers `coinexport` with no
 * coinproof (so its own deposit verifier says "not found") but answers the wallet
 * `coins` query with a well-formed coin at the LP's address. The host accepts the
 * deposit; `depositToPool` activates an LP position whose `availableAmount` is
 * backed by nothing.
 *
 * EXPECTED ON FREEZE: fails (the adapter has no verifyDeposit and the deposit is
 * accepted from the coin object).
 * EXPECTED AFTER FIX: passes (the adapter forwards verifyDeposit, and a coin the
 * node's own verifier cannot find is not a deposit).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-4-default-adapter-drops-verifydeposit.cjs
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

const { MinimaRpcProvider } = require('@totemsdk/chain-provider');
const { createTotemNodeAdapter } = require('../../../../packages/omnia-host/src/chain/totem-node-adapter.ts');
const { createHostMethods } = require('../../../../packages/omnia-host/src/api/methods.ts');

const COIN_ID = '0x' + '11'.repeat(32);
const LP_ADDRESS = 'MxLP';

/** A coin the node's wallet query claims exists, but coinexport cannot prove. */
const fabricatedCoin = {
  coinid: COIN_ID,
  amount: '5',
  address: LP_ADDRESS,
  tokenid: '0x00',
  spent: false,
  mmrentry: '1',
  created: '10',
};

function adapterForNode() {
  const client = {
    // coinexport: no coinproof at all, so MinimaRpcProvider.verifyDeposit → not found.
    coinExport: async () => ({}),
    // wallet query: a well-formed coin with no chain proof behind it.
    coins: async () => [fabricatedCoin],
    addressInfo: async () => null,
    runCommand: async () => ({}),
  };
  const provider = new MinimaRpcProvider(client);
  provider.getTip = async () => ({ block: 10, hash: '0x01' });
  return { provider, adapter: createTotemNodeAdapter({ host: '127.0.0.1', port: 1, provider }) };
}

function hostContext(chainProvider) {
  const signer = {
    publicKeyDigest: '0x' + 'ab'.repeat(32),
    sign: async () => new Uint8Array(1088),
  };
  return {
    signer,
    leaseProvider: {
      reserveKeyUse: async () => ({
        reservationId: 'r-1',
        indices: { addressIndex: 0, l1: 0, l2: 0 },
        expiresAt: Date.now() + 1000,
      }),
      commitKeyUse: async () => undefined,
      burnReservation: async () => undefined,
    },
    channels: new Map(),
    pools: new Map(),
    poolPositions: new Map(),
    operations: {
      get: () => undefined,
      create: () => ({ operationId: 'op', status: 'pending' }),
      transition: () => ({ operationId: 'op', status: 'committed' }),
      listByStatus: () => [],
    },
    localParticipant: { partyId: 'operator', publicKeyDigest: signer.publicKeyDigest, addressIndex: 0 },
    custodyMode: 'self',
    chainProvider,
  };
}

async function seededDeposit(chainProvider) {
  const methods = createHostMethods(hostContext(chainProvider));
  await methods.get('omnia/createLiquidityPool')({
    poolId: 'deposit-pool',
    operatorAddress: 'MxOPERATOR',
    tokenId: '0x00',
    purpose: 'community-liquidity',
    poolType: 'community-pool',
    capacity: '10',
    feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
  });
  return methods.get('omnia/depositToPool')({
    poolId: 'deposit-pool',
    lpAddress: LP_ADDRESS,
    amount: '1',
    purpose: 'community-liquidity',
    underlyingUtxoRef: COIN_ID,
  });
}

describe('R3-HOST-4 the default chain adapter keeps the deposit proof gate', () => {
  it('forwards the provider deposit verifier the adapter is given', () => {
    const { provider, adapter } = adapterForNode();
    console.log('provider.verifyDeposit ->', typeof provider.verifyDeposit, '| adapter.verifyDeposit ->', typeof adapter.verifyDeposit);
    expect(typeof provider.verifyDeposit).toBe('function');
    // The adapter forwards exportCoin/getProof/getTransaction but not this one,
    // so the host can never take the verified branch.
    expect(typeof adapter.verifyDeposit).toBe('function');
  });

  it('does not accept a deposit the node itself cannot prove', async () => {
    const { provider, adapter } = adapterForNode();
    const ownVerdict = await provider.verifyDeposit({ coinId: COIN_ID, ownerAddress: LP_ADDRESS });
    console.log('node deposit verifier ->', JSON.stringify(ownVerdict));
    expect(ownVerdict.valid).toBe(false);
    // The host is given the default adapter, exactly as lifecycle.ts builds it.
    await expect(seededDeposit(adapter)).rejects.toThrow(/not|confirm|proof|verified/i);
  });
});
