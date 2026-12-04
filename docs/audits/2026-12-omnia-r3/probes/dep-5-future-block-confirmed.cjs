#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-5 — confirmation depth is a bare provider integer; the shared definition
 * is bypassed and the containing block has no identity.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `@totemsdk/core` has one correct definition (confirmation.ts:12-24): depth is
 * `tip - created`, `0` for a coin in the tip block, and `null` for a missing,
 * future-dated or zero creation/inclusion height.
 *
 * The provider boundary does not enforce it:
 *  - `mapMinimaTransaction` accepts any number as the inclusion block,
 *    including 0 and a height above the tip (providers/transaction.ts:79-84);
 *  - `ChainTransaction` carries no containing-block hash at all
 *    (types.ts:168-186), and `ChainTip.hash` is never read by any caller, so
 *    a same-height reorg is unobservable;
 *  - call sites then do their own arithmetic:
 *      proof-anchor providers/native-node.ts:119
 *        `tx.block ? Math.max(1, tip.block - tx.block + 1) : 0`
 *      omnia settlement.ts:884
 *        `const confirmations = tip.block - transaction.block;`
 *      omnia-host api/methods.ts:2761
 *        `Math.max(0, tip.block - coin.created + 1)`
 *
 * Concrete adversary: the provider reports `block = tip + 100` for an
 * anchor/settlement body. `Math.max(1, negative)` is 1, so the future-dated
 * transaction is "confirmed" at minConfirmations 1. `block = 0` is rejected by
 * the shared definition but becomes `tip - 0` confirmations at settlement.ts:884.
 *
 * EXPECTED ON FREEZE: fails (a future-dated body is reported confirmed).
 * EXPECTED AFTER FIX: passes (a future/zero block cannot produce a
 * confirmation, and depth is computed by the shared function).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-5-future-block-confirmed.cjs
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
      '^@totemsdk/core/scripts$': '<rootDir>/packages/core/src/scripts/index.ts',
      '^@totemsdk/tx-builder$': '<rootDir>/packages/tx-builder/src/index.ts',
      '^@totemsdk/txpow$': '<rootDir>/packages/txpow/src/index.ts',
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

const { confirmationDepth } = require('@totemsdk/chain-provider');
const { mapMinimaTransaction } = require('../../../../packages/chain-provider/src/providers/transaction.ts');
const {
  createNativeNodeAnchorProvider,
} = require('../../../../packages/proof-anchor/src/providers/native-node.ts');
const { DEFAULT_FINALITY } = require('../../../../packages/proof-anchor/src/types.ts');

const TIP = 500;

function anchorFor(provider) {
  return createNativeNodeAnchorProvider({
    provider,
    ownerAddresses: ['MxOWNER'],
    ownerPublicKey: '00'.repeat(32),
    signer: { publicKeyDigest: '00'.repeat(32), sign: async () => new Uint8Array() },
  });
}

describe('R3-DEP-5 a future or absent inclusion height is not a confirmation', () => {
  it('rejects a future block and a zero block at the boundary', () => {
    // The shared definition is correct; the provider mapping must not erase it.
    expect(confirmationDepth(TIP + 100, TIP)).toBeNull();
    expect(confirmationDepth(0, TIP)).toBeNull();

    const future = mapMinimaTransaction('future-tx', {
      txpow: { txpowid: 'future-tx', block: TIP + 100, body: { txn: { inputs: [], outputs: [] } } },
    });
    const zero = mapMinimaTransaction('zero-tx', {
      txpow: { txpowid: 'zero-tx', block: 0, body: { txn: { inputs: [], outputs: [] } } },
    });
    console.log('mapped future block ->', future.block, 'zero block ->', zero.block);
    // A body that is not in a block, or is in a block that does not exist yet,
    // must not carry a usable inclusion height.
    expect(future.block).toBeUndefined();
    expect(zero.block).toBeUndefined();
  });

  it('does not report a body included above the tip as confirmed', async () => {
    const provider = {
      getTransaction: async (id) => ({
        txpowid: id,
        block: TIP + 100, // "included" a hundred blocks after the tip
        inputs: [],
        outputs: [{ address: 'MxOWNER', amount: '1' }],
      }),
      getTip: async () => ({ block: TIP, hash: 'tip-hash' }),
      submitTransaction: async () => ({ success: false }),
    };
    const checked = await anchorFor(provider).check(
      { anchorId: 'a1', status: 'pending', txId: 'future-tx', commitment: '00' },
      { minConfirmations: 1, timeoutMs: DEFAULT_FINALITY.timeoutMs, reorgWindowBlocks: DEFAULT_FINALITY.reorgWindowBlocks },
    );
    console.log('check() for a future-dated body ->', JSON.stringify(checked));
    expect(checked.status).not.toBe('confirmed');
  });

  it('produces the same verdict for a canonical tip and a same-height fork', async () => {
    // The tip hash is the only field that could distinguish the two, and no
    // caller reads it: the body has no block hash to compare it with.
    const tipA = { block: TIP, hash: 'canonical-hash' };
    const tipB = { block: TIP, hash: 'orphan-hash' };
    const body = { txpowid: 'tx', block: TIP - 10, inputs: [], outputs: [{ address: 'MxOWNER', amount: '1' }] };
    const verdict = async (tip) => {
      const provider = {
        getTransaction: async () => body,
        getTip: async () => tip,
        submitTransaction: async () => ({ success: false }),
      };
      return (await anchorFor(provider).check({ anchorId: 'a', status: 'pending', txId: 'tx', commitment: '00' }, DEFAULT_FINALITY)).status;
    };
    const a = await verdict(tipA);
    const b = await verdict(tipB);
    console.log('verdict canonical ->', a, '| orphan fork ->', b);
    // If depth were bound to a block hash, the orphan branch could not confirm.
    expect(b).not.toBe('confirmed');
  });
});
