import './setup';
import { buildDAppComplexTransactionPlan } from '../src/core/dapp/complexTransactionPlan';

const SOURCE = '0x' + '11'.repeat(32);
const OUTPUT_A = '0x' + '22'.repeat(32);
const OUTPUT_B = '0x' + '33'.repeat(32);
const TOKEN_A = '0x' + 'aa'.repeat(32);
const TOKEN_B = '0x' + 'bb'.repeat(32);

function complexRequest(overrides: Record<string, unknown> = {}) {
  return {
    inputs: [{
      coinId: '0x' + '44'.repeat(32),
      address: SOURCE,
      amount: '1',
      scriptDescriptor: { scriptType: 'custom', script: 'RETURN TRUE' },
    }],
    outputs: [{ address: OUTPUT_A, amount: '1' }],
    ...overrides,
  };
}

describe('TOTEM_SEND_COMPLEX request plan', () => {
  test('rejects unhandled output fields explicitly', () => {
    for (const badOutput of [
      { address: OUTPUT_A, amount: '1', script: 'RETURN TRUE' },
      { address: OUTPUT_A, amount: '1', scriptRef: '0xabc' },
      { address: OUTPUT_A, amount: '1', memo: 'ignored' },
    ]) {
      const result = buildDAppComplexTransactionPlan(complexRequest({ outputs: [badOutput] }));
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('UNSUPPORTED_OUTPUT_FEATURE');
      expect(result.error).toMatch(/not supported/i);
    }
  });

  test('rejects malformed input/output shapes', () => {
    expect(buildDAppComplexTransactionPlan(null).errorCode).toBe('INVALID_REQUEST');
    expect(buildDAppComplexTransactionPlan(complexRequest({ inputs: [] })).errorCode).toBe('INVALID_REQUEST');
    expect(buildDAppComplexTransactionPlan(complexRequest({ outputs: [] })).errorCode).toBe('INVALID_REQUEST');
    expect(buildDAppComplexTransactionPlan(complexRequest({
      inputs: [{ coinId: '0x1', address: SOURCE, amount: '1', scriptDescriptor: { scriptType: 'custom' } }],
    })).errorCode).toBe('INVALID_REQUEST');
    expect(buildDAppComplexTransactionPlan(complexRequest({
      outputs: [{ address: OUTPUT_A, amount: '-1' }],
    })).errorCode).toBe('INVALID_REQUEST');
    expect(buildDAppComplexTransactionPlan(complexRequest({
      outputs: [{ address: OUTPUT_A, amount: '1', state: { port: 0 } }],
    })).errorCode).toBe('INVALID_REQUEST');
  });

  test('normalizes outputs and defaults tokenId to 0x00', () => {
    const result = buildDAppComplexTransactionPlan(complexRequest({
      outputs: [{ address: OUTPUT_A, amount: '1.25', storeState: true, state: [{ port: 0, value: '1' }] }],
    }));

    expect(result.ok).toBe(true);
    expect(result.plan?.outputs).toEqual([{
      address: OUTPUT_A,
      amount: '1.25',
      tokenId: '0x00',
      storeState: true,
      state: [{ port: 0, value: '1' }],
    }]);
    expect(result.plan?.tokenTotals).toEqual([{ tokenId: '0x00', amount: '1.25' }]);
    expect(result.plan?.primaryTokenTotal).toBe('1.25');
  });

  test('computes exact per-token totals without float summation or cross-token mixing', () => {
    const result = buildDAppComplexTransactionPlan(complexRequest({
      outputs: [
        { address: OUTPUT_A, amount: '0.1' },
        { address: OUTPUT_B, amount: '0.2', tokenId: TOKEN_A },
        { address: OUTPUT_A, amount: '0.2' },
        { address: OUTPUT_B, amount: '9007199254740993.00000000000000000001', tokenId: TOKEN_B },
        { address: OUTPUT_A, amount: '1', tokenId: TOKEN_B },
      ],
    }));

    expect(result.ok).toBe(true);
    const totals = new Map(result.plan!.tokenTotals.map((t) => [t.tokenId, t.amount]));
    expect(totals.get('0x00')).toBe('0.3');
    expect(totals.get(TOKEN_A)).toBe('0.2');
    expect(totals.get(TOKEN_B)).toBe('9007199254740994.00000000000000000001');
    expect(result.plan?.primaryTokenTotal).toBe('0.3');
  });

  test('rejects non-decimal output amounts instead of producing an unsafe total', () => {
    const result = buildDAppComplexTransactionPlan(complexRequest({
      outputs: [{ address: OUTPUT_A, amount: '1e-3' }],
    }));
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_REQUEST');
  });
});
