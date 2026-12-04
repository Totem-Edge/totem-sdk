#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-6 — two amount parsers in the same package disagree.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `@totemsdk/core` defines the canonical parser, `amountToAtoms`: a strict
 * non-negative plain decimal (`"1"`, `"1.0"`, `"01"`), 44 decimal places,
 * everything else throws (core/src/amount.ts:26-49).
 *
 * `@totemsdk/chain-provider`'s deposit gate uses a *different* parser,
 * `compareAmounts`, which takes the leading numeric prefix and ignores the
 * rest (verify-deposit.ts:218-224):
 *
 *   "1e6"    -> 1        (amountToAtoms throws)
 *   "1abc"   -> 1        (amountToAtoms throws)
 *   "1.5:u"  -> 1.5      (MiniNumber suffix, intended)
 *   "-1"     -> 0        (amountToAtoms throws)
 *
 * `evaluateDeposit` then reports `valid: true` for a coin whose amount Omnia's
 * settlement maths cannot read: "deposit verified on chain" and "amount usable
 * by the channel path" are decided by different rules. A negative
 * `claimedAmount` also makes `compareAmounts(coin.amount, claimed) >= 0` true
 * for every coin, disabling the amount gate entirely.
 *
 * Concrete adversary: a provider (or an integrator passing a caller-supplied
 * claim) returns `amount: "1e6"` / `amount: "1abc"`, or passes
 * `claimedAmount: "-1"`. The on-chain funding check says the coin covers the
 * claim; the settlement path throws on the same coin.
 *
 * EXPECTED ON FREEZE: fails (the gate approves strings the canonical parser
 * rejects, and a negative claim disables the amount gate).
 * EXPECTED AFTER FIX: passes (one parser, and a claim that is not a canonical
 * non-negative decimal is refused).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-6-amount-parser-split.cjs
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

const { amountToAtoms } = require('@totemsdk/core');
const { compareAmounts, evaluateDeposit } = require('../../../../packages/chain-provider/src/verify-deposit.ts');

const coin = (amount) => ({
  coinid: 'coin-1',
  amount,
  address: 'MxOWNER',
  miniaddress: 'MxOWNER',
  tokenid: '0x00',
  mmrentry: '1',
  created: '1',
});

describe('R3-DEP-6 deposit amount gate uses the canonical parser', () => {
  it('refuses an amount string the canonical parser rejects', () => {
    for (const bad of ['1e6', '1abc', '1.5.0']) {
      // Sanity: the canonical parser is strict, as documented.
      expect(() => amountToAtoms(bad)).toThrow();
      // The deposit gate's comparison must not silently read a prefix.
      expect(compareAmounts(bad, '1')).not.toBe(0);
    }
  });

  it('does not report a deposit valid when its coin amount is unparseable', () => {
    const result = evaluateDeposit(coin('1e6'), false, {
      coinId: 'coin-1',
      ownerAddress: 'MxOWNER',
      claimedAmount: '1',
    });
    console.log('evaluateDeposit(amount="1e6", claim="1") ->', JSON.stringify(result));
    expect(result.valid).toBe(false);
    expect(result.amountSufficient).toBe(false);
  });

  it('does not disable the amount gate with a negative claim', () => {
    console.log('compareAmounts("-1", "0") =', compareAmounts('-1', '0'));
    expect(compareAmounts('-1', '0')).not.toBe(0);

    const result = evaluateDeposit(coin('0'), false, {
      coinId: 'coin-1',
      ownerAddress: 'MxOWNER',
      claimedAmount: '-1',
    });
    console.log('evaluateDeposit(amount="0", claim="-1") ->', JSON.stringify(result));
    // A claim that is not a canonical non-negative decimal is not a claim.
    expect(result.amountSufficient).toBe(false);
  });
});
