#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-3 — an RPC failure is reported as "transaction not found", and the
 * anchor path turns that into `reorged`.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Every read that a caller needs to distinguish "absent" from "failed" goes
 * through a `catch { return null }`:
 *
 *   MinimaRpcProvider.getTransaction   providers/minima-rpc.ts:88-95
 *   MinimaRpcProvider.getCoin          providers/minima-rpc.ts:59-78
 *   HostedProvider.getTransaction      providers/hosted.ts:208-216
 *
 * `proof-anchor`'s native provider then does (providers/native-node.ts:112-116):
 *
 *   const tx = await provider.getTransaction(record.txId);
 *   if (!tx) return record.status === 'confirmed'
 *     ? { status: 'reorged', ... }
 *     : { status: 'pending', ... };
 *
 * So a 500, a timeout, an aborted fetch, or a malformed `txpow` envelope is
 * indistinguishable from "the chain no longer has this transaction", and an
 * anchor that is on chain and final is downgraded to `reorged`.
 *
 * Concrete adversary: a provider that is briefly unreachable (or deliberately
 * answers `txpow` with an error) during `check()` makes a confirmed anchor look
 * reorged. Nothing in the record is wrong; the status flips on transport noise.
 *
 * EXPECTED ON FREEZE: fails (`check()` returns `reorged` for an HTTP failure).
 * EXPECTED AFTER FIX: passes (the provider surfaces the error / a tagged
 * result, and `check()` keeps the record `confirmed` on an unreadable tip).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-3-rpc-error-is-reorged.cjs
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
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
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
const {
  createNativeNodeAnchorProvider,
} = require('../../../../packages/proof-anchor/src/providers/native-node.ts');
const { DEFAULT_FINALITY } = require('../../../../packages/proof-anchor/src/types.ts');

function anchorFor(provider) {
  return createNativeNodeAnchorProvider({
    provider,
    ownerAddresses: ['MxOWNER'],
    ownerPublicKey: '00'.repeat(32),
    // check()/verify() never use the signer; they only read the provider.
    signer: { publicKeyDigest: '00'.repeat(32), sign: async () => new Uint8Array() },
  });
}

describe('R3-DEP-3 a failed transaction read is not a reorg', () => {
  it('keeps a confirmed anchor confirmed when the node errors', async () => {
    const erroringClient = {
      runCommand: async () => { throw new Error('HTTP 500 from node'); },
      getTip: async () => ({ block: 500, hash: 'h500' }),
    };
    const provider = new MinimaRpcProvider(erroringClient);

    // 1. The failure is erased at the provider boundary.
    const tx = await provider.getTransaction('tx-on-chain');
    console.log('getTransaction under HTTP 500 ->', tx);
    expect(tx).toBeNull();

    // 2. proof-anchor reads that null as "gone".
    const anchor = anchorFor(provider);
    const record = { anchorId: 'a1', status: 'confirmed', txId: 'tx-on-chain', commitment: '00' };
    const checked = await anchor.check(record, DEFAULT_FINALITY);
    console.log('check() under HTTP 500 ->', JSON.stringify(checked));
    expect(checked.status).not.toBe('reorged');

    // 3. The same answer is produced for a genuinely absent transaction: the
    //    caller cannot tell the two cases apart.
    const notFoundClient = {
      runCommand: async () => ({ found: false }),
      getTip: async () => ({ block: 500, hash: 'h500' }),
    };
    const absent = await anchorFor(new MinimaRpcProvider(notFoundClient)).check(record, DEFAULT_FINALITY);
    console.log('check() for a genuinely absent tx ->', JSON.stringify(absent));
    expect(absent.status).toBe(checked.status); // indistinguishable today
  });
});
