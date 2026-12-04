#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-6 — the required confirmation depth of a VTXO exit is a caller
 * parameter, so a zero-confirmation exit is recorded as confirmed and final.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `omnia/completeVtxoExit` (api/methods.ts:3049-3088):
 *   requiredDepth = typeof params.confirmations === 'number' ? params.confirmations : 1
 *   ...
 *   if ((evidence.confirmations ?? 0) < requiredDepth) throw
 *   markExited(vtxo, { txpowId, evidence: { confirmed: true } })
 *
 * OMN-042 made a trusted verifier mandatory and moved "how deep" into
 * `evidence.confirmations`. But the *policy* (how deep is enough) is taken from
 * the same RPC message as the evidence, so the caller only ever has to agree with
 * itself. Passing `confirmations: 0` accepts a verifier verdict of depth 0 (a
 * mempool/zero-conf exit), and `markExited` then writes `exitState`, a terminal
 * state with no path back — the VTXO cannot be re-entered or re-exited.
 *
 * The verifier itself is not supplied by the default host at all
 * (`vtxoExitVerifier` is only forwarded from `OmniaHostDependencies`), so on a
 * default host the branch always throws; the only configuration in which this
 * method runs is one where a deployment supplied a verifier. In that
 * configuration the deployment's chain policy is overridden per request.
 *
 * Concrete adversary: a coordinator-mode operator (or a dapp holding the control
 * token) calls completeVtxoExit with `confirmations: 0` and a txpowId that is
 * only in the mempool — or one it observed, then double-spent. The host records
 * the user's VTXO as exited with `evidence: { confirmed: true }`.
 *
 * EXPECTED ON FREEZE: fails (depth 0 is accepted and the VTXO is marked exited).
 * EXPECTED AFTER FIX: passes (the required depth comes from host policy, not the
 * request message, and `confirmed` is derived from that policy).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/host-6-vtxo-exit-caller-depth.cjs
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

const { createHostMethods } = require('../../../../packages/omnia-host/src/api/methods.ts');

const OWNER = 'MxVTXO-OWNER';
const EXIT_TXID = '0x' + 'ee'.repeat(32);

function exitingVtxo() {
  return {
    vtxoId: 'vtxo-1',
    poolId: 'pool-1',
    owner: OWNER,
    amount: 100n,
    tokenId: '0x00',
    status: 'exiting',
    epoch: 1,
    proof: { leaf: 'aa', root: 'bb', siblings: [], positions: [], epoch: 1, batchId: 'b1' },
    history: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function context(vtxos, verifier) {
  return {
    channels: new Map(),
    vtxos,
    vtxoReceipts: new Map(),
    vtxoPools: new Map(),
    vtxoExitVerifier: verifier,
    chainProvider: { getTip: async () => ({ block: 100, hash: 'tip' }) },
    // completeVtxoExit is only registered on the signing surface; the method
    // itself does not sign, but the host refuses to expose mutation RPCs without
    // signing material (methods.ts:3928).
    signer: {
      publicKeyDigest: '0x' + 'ab'.repeat(32),
      sign: async () => new Uint8Array(1088),
    },
    leaseProvider: {
      reserveKeyUse: async () => ({
        reservationId: 'r-1',
        indices: { addressIndex: 0, l1: 0, l2: 0 },
        expiresAt: Date.now() + 1000,
      }),
      commitKeyUse: async () => undefined,
      burnReservation: async () => undefined,
    },
    localParticipant: { partyId: 'operator', publicKeyDigest: '0x' + 'ab'.repeat(32), addressIndex: 0 },
    custodyMode: 'coordinator',
  };
}

const jsonSafe = (value) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

describe('R3-HOST-6 VTXO exit confirmation depth is host policy', () => {
  it('does not accept a zero-confirmation exit because the caller asked for one', async () => {
    const vtxos = new Map([['vtxo-1', exitingVtxo()]]);
    // A deployment-supplied verifier that reports the exit is in the mempool.
    const verifier = async ({ vtxo }) => ({
      valid: true,
      owner: vtxo.owner,
      amount: vtxo.amount,
      tokenId: vtxo.tokenId,
      confirmations: 0,
    });
    const methods = createHostMethods(context(vtxos, verifier));
    let result;
    let error;
    try {
      result = await methods.get('omnia/completeVtxoExit')({
        vtxoId: 'vtxo-1',
        txpowId: EXIT_TXID,
        confirmations: 0, // the caller selects the depth requirement
      });
    } catch (err) {
      error = err;
    }
    console.log('completeVtxoExit(confirmations: 0) ->', error ? `threw: ${error.message}` : JSON.stringify(result));
    console.log('stored vtxo after the call ->', jsonSafe(vtxos.get('vtxo-1')));
    expect(error).toBeDefined();
    // markExited is terminal; a zero-conf exit must not reach it.
    expect(vtxos.get('vtxo-1').exitState).not.toBe('settled');
  });
});
