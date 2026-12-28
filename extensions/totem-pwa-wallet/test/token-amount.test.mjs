/**
 * Token amount decoding at the PWA boundary. Raw Minima backing amounts are
 * 44-decimal node MiniNumber text; custom tokens use their own decimals.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeMinimaAmount,
  decodeTokenAmount,
  tokenAtomsToDisplay,
  tryResolveTokenDecimals,
} from '../src/core/format.ts';

const RAW_20_TOKENS_2DP = '0.' + '0'.repeat(40) + '2';

test('PWA decoder converts raw token backing with the token decimals', () => {
  assert.equal(decodeMinimaAmount(RAW_20_TOKENS_2DP, 2), '20');
  assert.equal(decodeTokenAmount(RAW_20_TOKENS_2DP, 2), '20');
  assert.equal(tokenAtomsToDisplay(2000n, 2), '20');
});

test('PWA decoder preserves native MINIMA at 44 decimals', () => {
  assert.equal(decodeMinimaAmount('0.2', 44), '0.2');
});

test('missing token decimals are not silently defaulted to 44', () => {
  assert.equal(tryResolveTokenDecimals('0xabc'), null);
  assert.equal(tryResolveTokenDecimals('0x00'), 44);
  assert.equal(decodeMinimaAmount(RAW_20_TOKENS_2DP, undefined), '—');
});
