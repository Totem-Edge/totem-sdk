#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-7 — the deposit gate reads `coinproof.coin` and discards
 * `coinproof.proof`, so a fabricated coin is "on-chain verified".
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * MinimaRpcProvider.verifyDeposit documents coinexport as returning
 * "found/unspent/owned/token/amount + the full coin proof"
 * (providers/minima-rpc.ts:96-102). The body then does:
 *
 *   const exported = await this.client.coinExport(params.coinId);   :105
 *   const coin = exported?.coinproof?.coin as unknown as Coin;      :106
 *   return evaluateDeposit(coin, spent, params);                    :111
 *
 * `coinproof.proof` — typed as the MMR proof in
 * `CoinExportResult.coinproof.proof` (minima-rpc/src/types.ts:198-206) — is
 * never read, passed to `verifyDepositMmrProof` (verify-deposit.ts:163-178),
 * or checked against `getMmrRoot()` (providers/minima-rpc.ts:131-135), which
 * the same class implements. The generic `withDepositVerifier` path does not
 * even ask for a proof: it goes through `getCoin` (verify-deposit.ts:201-211).
 *
 * Concrete adversary: a hosted/proxied (or merely compromised) provider
 * answers `coinexport` for a coin that does not exist with a well-formed
 * `coin` object and no usable proof. Every gate in `evaluateDeposit` is
 * satisfied from that object alone — owner address, token, amount, depth from
 * `created` + the caller's tip — and the deposit is reported `valid: true`.
 *
 * Consumers (no channel/factory caller exists; this is the pool-capital
 * control): omnia-host `depositToLiquidityPool` builds its verifier from
 * `chain.verifyDeposit` (api/methods.ts:3252-3287) and feeds `depositToPool`
 * (api/methods.ts:3316), which activates an LP position with
 * `availableAmount` = the claimed amount (omnia-pool/src/deposit.ts:118-146,
 * 153-188). liquidity-bond's accept/confirm gate calls the same verifier
 * (liquidity-bond/src/commitment.ts:56,120,159).
 *
 * EXPECTED ON FREEZE: fails (fabricated coin, with a bogus or absent proof, is
 * accepted as chain-confirmed).
 * EXPECTED AFTER FIX: passes (the proof is verified against a root the caller
 * supplies or pinned out of band, and a coin without one is not verified).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-7-deposit-ignores-coinproof.cjs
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
const { verifyDepositMmrProof } = require('../../../../packages/chain-provider/src/verify-deposit.ts');

const OWNER = 'MxATTACKER-CONTROLLED-ADDRESS';

/** A coin that is not on any chain; every field is what evaluateDeposit reads. */
function fabricatedCoin() {
  return {
    coinid: 'fabricated-coin-id',
    amount: '100',
    address: OWNER,
    miniaddress: OWNER,
    tokenid: '0x00',
    storestate: false,
    spent: false,
    mmrentry: '42',
    created: '1',
  };
}

/**
 * @param {boolean} withProof when false the coinproof payload carries no
 * `proof` field at all — the shape a provider controls.
 */
function provider(withProof) {
  const evidence = { proofReads: 0, mmrProofCalls: 0, megammrCalls: 0 };
  const coinproof = { coin: fabricatedCoin(), data: 'not-a-real-coin-export' };
  if (withProof) {
    // Present but meaningless. A getter counts reads so the probe can tell
    // whether the verifier looked at the evidence at all.
    Object.defineProperty(coinproof, 'proof', {
      enumerable: true,
      get() {
        evidence.proofReads += 1;
        return { chunks: [] };
      },
    });
  }
  const client = {
    coinExport: async (coinId) => ({ coinid: coinId, data: coinproof.data, coinproof }),
    mmrProof: async (coinId) => {
      evidence.mmrProofCalls += 1;
      return { coinid: coinId, data: { chunks: [] } };
    },
    megammr: async () => {
      evidence.megammrCalls += 1;
      return { hash: '00'.repeat(32), size: '0', block: 0 };
    },
  };
  return { provider: new MinimaRpcProvider(client), evidence };
}

const DEPOSIT = {
  coinId: 'fabricated-coin-id',
  ownerAddress: OWNER,
  tokenId: '0x00',
  claimedAmount: '100',
  requireConfirmed: true,
  minConfirmations: 1,
  chainTip: 1000,
};

describe('R3-DEP-7 deposit verification uses the coin proof', () => {
  it('does not accept a fabricated coin whose coinproof is unusable', async () => {
    const { provider: rpc, evidence } = provider(true);
    const verified = await rpc.verifyDeposit(DEPOSIT);
    console.log('verifyDeposit(fabricated, bogus proof) ->', JSON.stringify(verified));
    console.log('evidence read while verifying ->', JSON.stringify(evidence));
    expect(verified.valid).toBe(false);
  });

  it('does not accept a fabricated coin whose coinproof has no proof at all', async () => {
    const { provider: rpc } = provider(false);
    const verified = await rpc.verifyDeposit(DEPOSIT);
    console.log('verifyDeposit(fabricated, proof absent) ->', JSON.stringify(verified));
    expect(verified.valid).toBe(false);
  });

  it('reads some cryptographic evidence before calling a deposit verified', async () => {
    const { provider: rpc, evidence } = provider(true);
    await rpc.verifyDeposit(DEPOSIT);
    const read = evidence.proofReads + evidence.mmrProofCalls + evidence.megammrCalls;
    console.log('cryptographic evidence reads ->', read, JSON.stringify(evidence));
    // A proof or a root must be consulted; neither is today.
    expect(read).toBeGreaterThan(0);
  });

  it('already ships a verifier that rejects this proof (it is simply not wired in)', () => {
    let rejected;
    try {
      rejected = verifyDepositMmrProof(new Uint8Array(32), { chunks: [] }, new Uint8Array(32)) !== true;
    } catch {
      rejected = true;
    }
    console.log('verifyDepositMmrProof(garbage) rejected ->', rejected);
    expect(rejected).toBe(true);
  });
});
