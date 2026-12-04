#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-1 — FACTORY_CLOSE_FINALIZED is a settlement claim whose txId is never
 * derived from the settlement this host signed, so any mined transaction closes
 * the factory.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `assertFactoryCloseSettlement` (peer-guards.ts:172-202) checks:
 *   - payload.factoryId === factory.factoryId
 *   - payload.txId is a non-empty string            (never hashed, never parsed)
 *   - payload.finalAllocations deep-equals factory.allocations
 *   - payload.settlementTxHex === expected.settlementTxHex (only when this host
 *     happened to co-sign a close proposal earlier in the same process)
 * The settlement bytes and the transaction id are compared *separately*. Nothing
 * computes the tx id of `settlementTxHex`, and nothing reads `payload.txId`
 * against it — so a peer keeps the signed hex and names a different transaction.
 * The guard also takes no sender identity: any authenticated peer that knows a
 * factory id and its split is treated as a participant.
 *
 * `lifecycle.ts:1008-1054` then passes that peer-chosen `payload.txId` to
 * `settlementInclusion`, which only asks the provider "is this tx in a block,
 * deep enough". On success the factory is written `status: 'closed'`, the
 * pending-close record is deleted, and the tip reconciler stops watching it.
 *
 * Concrete adversary: a counterparty receives FACTORY_CLOSE_PROPOSAL, this host
 * signs and records `closeSettlements[factoryId] = {settlementTxHex}`, the peer
 * never broadcasts that settlement. It replies FACTORY_CLOSE_FINALIZED with the
 * exact signed hex, the exact split, and `txId` = the factory's own funding
 * transaction (already mined, deep). Host: factory closed. Chain: no settlement.
 *
 * EXPECTED ON FREEZE: fails (the guard accepts a txId it cannot derive, and the
 * close is confirmed against an unrelated body).
 * EXPECTED AFTER FIX: passes (a close txId must be derived from / equal to the
 * settlement bytes the host signed, and the sender must be a participant).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-1-factory-close-txid-unbound.cjs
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

const { assertFactoryCloseSettlement } = require('../../../../packages/omnia-host/src/peer-guards.ts');
const { settlementInclusion } = require('../../../../packages/omnia-host/src/api/methods.ts');

const SIGNED_SETTLEMENT_HEX = '0200000001' + 'ab'.repeat(40);
const SIGNED_TXID = 'aa'.repeat(32); // what buildFactorySettlement's bytes hash to
const FUNDING_TXID = 'ff'.repeat(32); // a real, mined, unrelated transaction

function factory() {
  return {
    factoryId: 'factory-1',
    currentSequence: 4,
    fundingCoinId: '0x' + FUNDING_TXID,
    fundingTxId: FUNDING_TXID,
    participants: [
      { partyId: 'A', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0 },
      { partyId: 'B', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 0 },
    ],
    allocations: { A: 60n, B: 40n },
    virtualChannels: [],
  };
}

describe('R3-HOST-1 a factory close is bound to the settlement transaction', () => {
  it('rejects a settlement txId that is not the id of the settlement bytes', () => {
    const payload = {
      factoryId: 'factory-1',
      txId: FUNDING_TXID, // not SIGNED_TXID
      finalAllocations: { A: 60n, B: 40n },
      settlementTxHex: SIGNED_SETTLEMENT_HEX,
    };
    const expected = { settlementTxHex: SIGNED_SETTLEMENT_HEX };
    console.log('payload txId ->', payload.txId, 'signed settlement bytes ->', payload.settlementTxHex.slice(0, 16) + '…');
    // The host signed the bytes; the claim names a different transaction. A guard
    // that cannot derive the id from the bytes must refuse rather than accept
    // "matching hex AND arbitrary id".
    expect(() => assertFactoryCloseSettlement(factory(), payload, expected)).toThrow(/txId|transaction id|settlement/i);
  });

  it('cannot be closed by a transaction that is not the settlement', async () => {
    // The peer-chosen id names the funding transaction: mined and deep, and it
    // pays nobody the settlement split.
    const chainProvider = {
      getTip: async () => ({ block: 1000, hash: 'tip' }),
      getTransaction: async (id) => ({
        txpowid: id,
        block: 10,
        inputs: [],
        outputs: [{ address: 'MxFUNDING', amount: '100' }],
      }),
    };
    const inclusion = await settlementInclusion(
      { chainProvider },
      { txpowId: FUNDING_TXID, minConfirmations: 1 },
    );
    console.log('inclusion of the funding tx as the factory settlement ->', JSON.stringify(inclusion));
    // lifecycle.ts:1026 only asks inclusion. If inclusion confirms, the factory
    // is written closed and stops being watched.
    expect(inclusion.confirmed).toBe(false);
  });
});
