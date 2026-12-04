#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-2 — settlementInclusion proves depth for "a transaction id", not for
 * the settlement; a body for another transaction closes the channel.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `settlementInclusion` (methods.ts:288-400) has two modes:
 *   - `txpowId` present: `getTransaction(txpowId)`, then only
 *     `typeof transaction.block === 'number'` and depth (methods.ts:322-334).
 *     Neither `transaction.txpowid` nor `request.outputs` is read, so the body
 *     that proves inclusion need not be the transaction that was asked about and
 *     need not pay any of the settlement outputs.
 *   - no `txpowId`: the outputs fallback compares address + exact amount
 *     (methods.ts:346-377), which is the only mode that looks at value at all.
 *
 * Callers always pass both `txpowId` and `outputs` (settle 1740, 4627,
 * closeChannel 4738, reconciler 5882), so the value check is dead code on every
 * settlement path. `closeChannel` (methods.ts:4765-4786) then writes the channel
 * `closed` and deletes `pendingSettlements`, and the tip reconciler stops
 * watching a broadcast that never happened.
 *
 * Concrete adversary: the injected chain provider (threat model §3) answers the
 * settlement tx id with the body of a different, already-mined transaction — or
 * with the right id and outputs that pay nobody — and the host records the close.
 *
 * EXPECTED ON FREEZE: fails (a substituted body and a body that pays the wrong
 * party are both reported confirmed).
 * EXPECTED AFTER FIX: passes (the body's id must equal the request and its
 * outputs must cover the settlement outputs).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-2-inclusion-body-not-settlement.cjs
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

const { settlementInclusion } = require('../../../../packages/omnia-host/src/api/methods.ts');

const SETTLEMENT_TXID = 'aa'.repeat(32);
const OTHER_TXID = 'bb'.repeat(32);

function chain(body) {
  return {
    getTip: async () => ({ block: 500, hash: 'tip' }),
    getTransaction: async () => body,
  };
}

describe('R3-HOST-2 settlement inclusion is inclusion of the settlement', () => {
  it('does not confirm a transaction body the provider reported under another id', async () => {
    const body = {
      // The provider answered the request with a different transaction.
      txpowid: OTHER_TXID,
      block: 100,
      inputs: [{ coinId: '0x' + '01'.repeat(32) }],
      outputs: [{ address: 'MxPARTYA', amount: '40' }, { address: 'MxPARTYB', amount: '60' }],
    };
    const result = await settlementInclusion({ chainProvider: chain(body) }, {
      txpowId: SETTLEMENT_TXID,
      outputs: [
        { address: 'MxPARTYA', amount: 40n },
        { address: 'MxPARTYB', amount: 60n },
      ],
      minConfirmations: 1,
    });
    console.log('asked for', SETTLEMENT_TXID, '-> provider body id', body.txpowid, '->', JSON.stringify(result));
    // R3-DEP-1 shows the adapter can invent the requested id when upstream omits
    // one; a host that compares the id it got is the only thing that can catch it.
    expect(result.confirmed).toBe(false);
  });

  it('does not confirm a body that pays none of the settlement outputs', async () => {
    const body = {
      txpowid: SETTLEMENT_TXID,
      block: 100,
      inputs: [{ coinId: '0x' + '01'.repeat(32) }],
      outputs: [{ address: 'MxOPERATOR', amount: '100' }], // the split is 40/60
    };
    const result = await settlementInclusion({ chainProvider: chain(body) }, {
      txpowId: SETTLEMENT_TXID,
      outputs: [
        { address: 'MxPARTYA', amount: 40n },
        { address: 'MxPARTYB', amount: 60n },
      ],
      minConfirmations: 1,
    });
    console.log('settlement outputs vs body outputs ->', JSON.stringify(result));
    // The settlement bytes the host signed are the only definition of a close;
    // a body that pays someone else is not that settlement.
    expect(result.confirmed).toBe(false);
  });
});
