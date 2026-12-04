#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-1 — the provider boundary synthesises the identity fields callers
 * compare, so "the answer is for the thing I asked about" is not a check.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Three fields that callers treat as evidence are filled in from the *request*
 * when the upstream omits them:
 *
 *   HostedProvider.getCoins       address: u.address ?? query.address    hosted.ts:134
 *   HostedProvider.getCoin        coinid:  u.coinid  ?? coinId           hosted.ts:153
 *   MinimaRpcProvider.exportCoin  { coinid: coinId, data: res.data }     minima-rpc.ts:56
 *   mapMinimaTransaction          txpowid: ... ?? txpowid (argument)     transaction.ts:87
 *
 * A caller therefore cannot reject a substituted body/coin/proof by comparing
 * the returned identity with the one it asked for: the adapter has already made
 * them equal. When the upstream *does* report a different id, the adapter hands
 * the different id back and no call site looks at it (verifiers.ts:110-155,
 * settlement.ts:647, settlement.ts:837, relay-client.ts:463).
 *
 * Concrete adversary: a hosted provider answers every `txpow txpowid:<unknown>`
 * with the body of one real, confirmed transaction and omits the `txpowid`
 * field. The SDK labels it with whatever id was asked for; the allocation
 * recovery verifier then reads `outputs[]` from a body that is not the
 * transaction it claims to have verified.
 *
 * EXPECTED ON FREEZE: fails (the adapter invents the requested identity).
 * EXPECTED AFTER FIX: passes (a response that carried no identity keeps none,
 * so a caller can require `sameCoinId(reply.id, requested)` and mean it).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-1-request-echo-identity.cjs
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
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
      '^@totemsdk/minima-rpc$': '<rootDir>/packages/minima-rpc/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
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

const { HostedProvider, MinimaRpcProvider } = require('@totemsdk/chain-provider');
const { mapMinimaTransaction } = require('../../../../packages/chain-provider/src/providers/transaction.ts');

describe('R3-DEP-1 provider response identity is not request identity', () => {
  it('does not stamp the queried address onto a coin the upstream did not attribute', async () => {
    const requested = 'MxREQUESTED-ADDRESS-DOES-NOT-OWN-THIS-COIN';
    const provider = new HostedProvider({ baseUrl: 'https://hosted.invalid', apiKey: 'k' });
    // Upstream omits `address` on the UTXO.
    provider.fetchJson = async () => ({
      utxos: [{ coinid: 'foreign-coin', amount: '100', tokenid: '0x00' }],
    });
    const coins = await provider.getCoins({ address: requested });
    console.log('HostedProvider.getCoins ->', JSON.stringify(coins));
    expect(coins).toHaveLength(1);
    // If the upstream did not say who owns it, the answer must not say either:
    // `coin.address === requested` must not become true by construction.
    expect(coins[0].address).not.toBe(requested);
  });

  it('does not stamp the requested id onto an exported coin proof', async () => {
    const stub = { coinExport: async () => ({ data: 'deadbeef', coinproof: { coin: { coinid: 'x' } } }) };
    const provider = new MinimaRpcProvider(stub);
    const exported = await provider.exportCoin('wanted-coin');
    console.log('MinimaRpcProvider.exportCoin ->', exported);
    // The wrapper has no evidence that `data` is the proof for `wanted-coin`;
    // labelling it as such is exactly what makes a downstream check impossible.
    expect(exported.coinid).toBe('x');
  });

  it('does not label a transaction body with an id the node never reported', () => {
    const bodyNoId = {
      txpow: {
        block: 42,
        body: { txn: { inputs: [], outputs: [{ address: 'MxVICTIM', amount: '1000' }] } },
      },
    };
    const stamped = mapMinimaTransaction('wanted-but-never-seen', bodyNoId);
    console.log('mapMinimaTransaction(no upstream id) ->', JSON.stringify(stamped));
    // "I asked for X" is not evidence that this body is X.
    expect(stamped.txpowid).not.toBe('wanted-but-never-seen');

    const foreign = {
      txpow: {
        txpowid: 'a-real-confirmed-transaction',
        block: 42,
        body: { txn: { inputs: [], outputs: [{ address: 'MxVICTIM', amount: '1000' }] } },
      },
    };
    const replied = mapMinimaTransaction('wanted-but-never-seen', foreign);
    console.log('mapMinimaTransaction(foreign id) ->', JSON.stringify(replied));
    // A body for a different transaction is surfaced as such (callers may then
    // reject it); this half already holds, the assertion documents the shape.
    expect(replied.txpowid).toBe('a-real-confirmed-transaction');
  });
});
