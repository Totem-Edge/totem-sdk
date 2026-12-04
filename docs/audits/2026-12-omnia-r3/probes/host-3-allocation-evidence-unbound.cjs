#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-3 — allocation recovery evidence is bound to an address and a token,
 * not to the transaction that was named nor to the allocation it releases.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `createChainAllocationRecoveryVerifier` (verifiers.ts:78-157) does the right
 * things for depth, owner and token:
 *   - `positionOf` miss / no `lpAddress` / `recoveredAmount < amount` → invalid;
 *   - `confirmationDepth(transaction.block, tip.block)` with minConfirmations;
 *   - sums only outputs whose address is `position.lpAddress` and whose token is
 *     `position.funding.tokenId`.
 * It does *not*:
 *   - compare `transaction.txpowid` with `claim.evidenceRef` (verifiers.ts:110);
 *     it reads a body and treats it as the named evidence, which is exactly the
 *     response-binding gap R3-DEP-1 documents at the adapter;
 *   - use `claim.allocationId` at all, and nothing records that an
 *     `evidenceRef` has already released capital. The same on-chain payout can
 *     therefore release allocation N, then allocation N+1 after the capital is
 *     re-allocated, and so on — every release restores `availableAmount` without
 *     new chain capital arriving.
 *
 * Concrete adversary: an LP (or the dapp/operator holding the control token)
 * allocates, receives one real payout to its own `lpAddress`, then re-allocates
 * and re-submits the same evidence transaction for each new allocation. A lying
 * provider can also answer `evidenceRef` with any historic payout body to the
 * same address.
 *
 * EXPECTED ON FREEZE: fails (a substituted body is accepted, and one payout
 * releases two allocations).
 * EXPECTED AFTER FIX: passes (the body id must equal `evidenceRef`, and one
 * evidence ref can back exactly one allocation release).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-3-allocation-evidence-unbound.cjs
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

const { createChainAllocationRecoveryVerifier } = require('../../../../packages/omnia-host/src/verifiers.ts');

const LP_ADDRESS = 'MxLP-OWNER-ADDRESS';
const EVIDENCE_REF = '0x' + 'aa'.repeat(32);
const OTHER_TXID = '0x' + 'bb'.repeat(32);

const position = {
  positionId: 'position-1',
  poolId: 'pool-1',
  lpAddress: LP_ADDRESS,
  amount: 100n,
  funding: { utxoRef: '0x01', tokenId: '0x00', amount: 100n, status: 'chain-confirmed' },
};

/** One real historic payout: 100 native to the LP address, mined at 400. */
const payoutBody = {
  txpowid: OTHER_TXID,
  block: 400,
  inputs: [{ coinId: '0x' + '77'.repeat(32) }],
  outputs: [{ address: LP_ADDRESS, amount: '100' }],
};

function verifier() {
  return createChainAllocationRecoveryVerifier({
    chainProvider: {
      getTip: async () => ({ block: 500, hash: 'tip' }),
      getTransaction: async () => payoutBody,
    },
    positionOf: (positionId) => (positionId === 'position-1' ? position : undefined),
  });
}

describe('R3-HOST-3 allocation recovery is evidence of this release', () => {
  it('refuses a body that is not the transaction named by evidenceRef', async () => {
    const verdict = await verifier()({
      positionId: 'position-1',
      allocationId: 'allocation-1',
      amount: 100n,
      evidenceRef: EVIDENCE_REF,
      recoveredAmount: 100n,
    });
    console.log('evidenceRef', EVIDENCE_REF, '-> provider body', payoutBody.txpowid, '->', JSON.stringify(verdict));
    expect(verdict.valid).toBe(false);
  });

  it('does not let one payout release a second allocation', async () => {
    const check = verifier();
    const first = await check({
      positionId: 'position-1',
      allocationId: 'allocation-1',
      amount: 100n,
      evidenceRef: EVIDENCE_REF,
      recoveredAmount: 100n,
    });
    const second = await check({
      positionId: 'position-1',
      allocationId: 'allocation-2', // a later allocation of the same capital
      amount: 100n,
      evidenceRef: EVIDENCE_REF, // the same already-spent evidence
      recoveredAmount: 100n,
    });
    console.log('release #1 ->', first.valid, '| release #2 with the same evidence ->', second.valid);
    expect(first.valid).toBe(true);
    // One on-chain payout cannot restore availability twice; the second release
    // has no new chain capital behind it.
    expect(second.valid).toBe(false);
  });
});
