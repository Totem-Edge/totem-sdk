#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-4 — a 200 response with a non-JSON body is returned as data.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `postCommand` returns the raw body text when `JSON.parse` fails
 * (minima-rpc/src/transport.ts:266-272 and :326-330):
 *
 *   try { envelope = JSON.parse(text) } catch { return text; }
 *
 * The typed client then casts that string to whatever the caller asked for
 * (minima-rpc/src/client.ts:64-75: `return result as Coin[]`), and
 * `MinimaRpcProvider.getCoins` casts it again
 * (chain-provider/src/providers/minima-rpc.ts:44).
 *
 * Consequences:
 *  - `getCoins()` resolves with a *string*, so any `.filter`/`.map` on it
 *    throws a TypeError (settlement.ts:979, api/methods.ts:3956);
 *  - `getCoin()`'s wallet fallback returns `coins[0]`, i.e. the first
 *    *character* of the body, as a truthy "coin" (providers/minima-rpc.ts:73-74);
 *  - `broadcastTxPoW` reports `{ success: true }` with no txpowid because
 *    `result?.txpowid` on a string is undefined (providers/minima-rpc.ts:240-253),
 *    and channel.ts:357-361 only fails on `success === false`.
 *
 * Concrete adversary: a proxy, captive portal, restarting node, or hostile
 * provider answers HTTP 200 with text/HTML. Queries look successful and return
 * non-data; a broadcast that never happened looks successful.
 *
 * EXPECTED ON FREEZE: fails (a string is returned as a coin list; a failed
 * broadcast is `success: true`).
 * EXPECTED AFTER FIX: passes (a non-JSON 200 is an error, not a result).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-4-nonjson-is-data.cjs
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
      '^@totemsdk/minima-rpc$': '<rootDir>/packages/minima-rpc/src/index.ts',
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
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

const http = require('node:http');
const { createMinimaRpcClient } = require('@totemsdk/minima-rpc');
const { MinimaRpcProvider } = require('@totemsdk/chain-provider');

let server;
let port;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('Bad Gateway');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

describe('R3-DEP-4 non-JSON 200 is not a successful result', () => {
  it('does not return a string as a coin list', async () => {
    const client = createMinimaRpcClient({ host: '127.0.0.1', port, ssl: false, password: 'x' });
    const coins = await client.coins({ address: 'MxA' });
    console.log('client.coins() ->', typeof coins, JSON.stringify(coins));
    expect(Array.isArray(coins)).toBe(true);

    const provider = new MinimaRpcProvider(client);
    const viaProvider = await provider.getCoins({ address: 'MxA' });
    console.log('provider.getCoins() ->', typeof viaProvider, JSON.stringify(viaProvider));
    expect(Array.isArray(viaProvider)).toBe(true);
  });

  it('does not turn the body into a truthy single-character coin', async () => {
    const client = createMinimaRpcClient({ host: '127.0.0.1', port, ssl: false, password: 'x' });
    const provider = new MinimaRpcProvider(client);
    const coin = await provider.getCoin('a-coin-id-that-was-never-found');
    console.log('provider.getCoin() ->', JSON.stringify(coin));
    // A failed lookup must be null, not the first character of an error page.
    expect(coin).toBeNull();
  });

  it('does not report a broadcast that returned text as success', async () => {
    const client = createMinimaRpcClient({ host: '127.0.0.1', port, ssl: false, password: 'x' });
    const provider = new MinimaRpcProvider(client);
    const result = await provider.broadcastTxPoW('00');
    console.log('broadcastTxPoW() ->', JSON.stringify(result));
    expect(result.success).toBe(false);
  });
});
