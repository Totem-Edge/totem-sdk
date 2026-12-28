import {
  MINIMA_DECIMALS,
  amountToAtoms,
  atomsToAmount,
  decodeTokenAmount,
  encodeTokenAmount,
  tokenAtomsToDisplay,
  displayToTokenAtoms,
  describeTokenAmount,
  resolveTokenDecimals,
  tryResolveTokenDecimals,
  formatTokenAmount,
  formatRawTokenAmount,
  isNativeTokenId,
} from '@totemsdk/core';

describe('token amount conversions', () => {
  // 20 tokens with 2 decimals = 2000 token atoms = 2e-41 raw Minima backing.
  const RAW_20_TOKENS_2DP = '0.' + '0'.repeat(40) + '2';

  it('decodes raw Minima backing to display token units using the token decimals', () => {
    expect(RAW_20_TOKENS_2DP.length).toBe(43);
    expect(amountToAtoms(RAW_20_TOKENS_2DP)).toBe(2000n);
    expect(decodeTokenAmount(RAW_20_TOKENS_2DP, 2)).toBe('20');
    expect(decodeTokenAmount(RAW_20_TOKENS_2DP, 0)).toBe('2000');
    expect(decodeTokenAmount(RAW_20_TOKENS_2DP, MINIMA_DECIMALS)).toBe(RAW_20_TOKENS_2DP);
  });

  it('round-trips display tokens through raw backing and token atoms', () => {
    expect(encodeTokenAmount('20', 2)).toBe(RAW_20_TOKENS_2DP);
    expect(displayToTokenAtoms('20', 2)).toBe(2000n);
    expect(tokenAtomsToDisplay(2000n, 2)).toBe('20');
    expect(tokenAtomsToDisplay('2000', 2)).toBe('20');
    expect(decodeTokenAmount(encodeTokenAmount('1.5', 8), 8)).toBe('1.5');
    expect(decodeTokenAmount('0.2', MINIMA_DECIMALS)).toBe('0.2');
    expect(encodeTokenAmount('0.2', MINIMA_DECIMALS)).toBe('0.2');
  });

  it('preserves token precision and handles fractional atoms', () => {
    expect(decodeTokenAmount('0.' + '0'.repeat(40) + '2001', 2)).toBe('20.01');
    expect(encodeTokenAmount('20.01', 2)).toBe('0.' + '0'.repeat(40) + '2001');
    expect(decodeTokenAmount('0.' + '0'.repeat(40) + '2', 4)).toBe('0.2');
    expect(encodeTokenAmount('0.2', 4)).toBe('0.' + '0'.repeat(40) + '2');
  });

  it('resolves and validates token decimals without silent 44 fallbacks', () => {
    expect(isNativeTokenId('0x00')).toBe(true);
    expect(isNativeTokenId('0x0000')).toBe(true);
    expect(isNativeTokenId('')).toBe(true);
    expect(isNativeTokenId('0xabc')).toBe(false);

    expect(resolveTokenDecimals('0x00')).toBe(44);
    expect(resolveTokenDecimals('0xabc', undefined, '8')).toBe(8);
    expect(resolveTokenDecimals('0xabc', 2)).toBe(2);
    expect(tryResolveTokenDecimals('0xabc', undefined, null)).toBeNull();
    expect(() => resolveTokenDecimals('0xabc')).toThrow(/unavailable/);
    expect(() => resolveTokenDecimals('0xabc', 45)).toThrow(/invalid decimals/);
    expect(() => resolveTokenDecimals('0xabc', '2.5')).toThrow(/invalid decimals/);
    expect(() => resolveTokenDecimals('0xabc', -1)).toThrow(/invalid decimals/);
  });

  it('describes raw amounts with explicit error reporting', () => {
    expect(describeTokenAmount(RAW_20_TOKENS_2DP, 2)).toEqual({
      ok: true,
      rawAmount: RAW_20_TOKENS_2DP,
      tokenAmount: '20',
      tokenAtoms: '2000',
      decimals: 2,
    });
    const missing = describeTokenAmount(RAW_20_TOKENS_2DP, undefined);
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('TOKEN_DECIMALS_UNAVAILABLE');
    expect(missing.tokenAmount).toBeUndefined();

    const invalidRaw = describeTokenAmount('not-a-number', 2);
    expect(invalidRaw.ok).toBe(false);
    expect(invalidRaw.errorCode).toBe('INVALID_TOKEN_AMOUNT');
  });

  it('rejects malformed amounts and precision beyond the token decimals', () => {
    expect(() => decodeTokenAmount('-1', 2)).toThrow(/INVALID|non-negative|decimal/i);
    expect(() => decodeTokenAmount('1e-3', 2)).toThrow(/decimal/);
    expect(() => encodeTokenAmount('1.234', 2)).toThrow(/more than 2 decimal/);
    expect(encodeTokenAmount('1.00', 2)).toBe(encodeTokenAmount('1', 2));
    expect(() => tokenAtomsToDisplay(-1n, 2)).toThrow(/non-negative/);
    expect(() => tokenAtomsToDisplay('abc', 2)).toThrow(/invalid token atoms/);
    expect(() => decodeTokenAmount(RAW_20_TOKENS_2DP, undefined)).toThrow(/unavailable/);
  });

  it('formats display units only and rounds explicitly', () => {
    expect(formatTokenAmount('20', { maxFractionDigits: 2, minFractionDigits: 2 })).toBe('20.00');
    expect(formatTokenAmount('1.23456789', { maxFractionDigits: 4 })).toBe('1.2346');
    expect(formatTokenAmount('1.005', { maxFractionDigits: 2 })).toBe('1.01');
    expect(formatTokenAmount('0', { maxFractionDigits: 2, minFractionDigits: 2 })).toBe('0.00');
    expect(formatTokenAmount('-1.25', { maxFractionDigits: 1 })).toBe('-1.3');
    expect(formatTokenAmount('1234567.8', { maxFractionDigits: 2, groupThousands: true }))
      .toBe('1\u202f234\u202f567.8');
    expect(formatRawTokenAmount(RAW_20_TOKENS_2DP, 2, { maxFractionDigits: 2, minFractionDigits: 2 }))
      .toBe('20.00');
    // Native MINIMA stays in 44-decimal Units: an atom amount is 1e-44 MINIMA.
    expect(atomsToAmount(amountToAtoms('0.2'))).toBe('0.2');
  });
});
