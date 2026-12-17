import './setup';
import { parseMinimaAmount } from '../src/constants';
import {
  buildDAppSendTransactionPlan,
  wotsSendParamsFromPlan,
} from '../src/core/dapp/sendTransactionPlan';

const RECIPIENT = 'MxRecipientAddress';
const BASE_OUTPUT = { address: RECIPIENT, amount: '1.5' };
const TOKEN_A = '0x' + 'aa'.repeat(32);

function request(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    intent: 'send',
    outputs: [BASE_OUTPUT],
    ...overrides,
  };
}

describe('TOTEM_SEND_TRANSACTION request plan', () => {
  test('normalizes ordinary multi-output requests instead of dropping outputs', () => {
    const result = buildDAppSendTransactionPlan(request({
      outputs: [
        { address: 'MxOne', amount: '1' },
        { address: 'MxTwo', amount: '2' },
        { address: 'MxThree', amount: '0.5', tokenId: TOKEN_A },
      ],
    }));

    expect(result.ok).toBe(true);
    expect(result.plan?.outputs).toEqual([
      { address: 'MxOne', amount: '1', tokenId: '0x00' },
      { address: 'MxTwo', amount: '2', tokenId: '0x00' },
      { address: 'MxThree', amount: '0.5', tokenId: TOKEN_A },
    ]);
    expect(result.plan?.tokenTotals).toEqual([
      { tokenId: '0x00', amount: '3' },
      { tokenId: TOKEN_A, amount: '0.5' },
    ]);
    expect(result.plan?.primaryTokenTotal).toBe('3');
  });

  test('preserves the specific stateful-multi-output disposition', () => {
    const result = buildDAppSendTransactionPlan(request({
      outputs: [
        BASE_OUTPUT,
        { address: 'MxTwo', amount: '2', state: [{ port: 0, value: '1' }] },
      ],
    }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe('UNSUPPORTED_STATEFUL_SEND');
    }
  });

  test.each([
    ['script', { ...BASE_OUTPUT, script: 'RETURN TRUE' }],
    ['scriptRef', { ...BASE_OUTPUT, scriptRef: '0xabc' }],
    ['unknown field', { ...BASE_OUTPUT, memo: 'ignored' }],
  ])('rejects unhandled output field %s', (_label, output) => {
    const result = buildDAppSendTransactionPlan(request({ outputs: [output] }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe('UNSUPPORTED_OUTPUT_FEATURE');
      expect(result.error).toMatch(/not supported/i);
    }
  });

  test('rejects unhandled fields on non-primary outputs too', () => {
    const result = buildDAppSendTransactionPlan(request({
      outputs: [BASE_OUTPUT, { address: 'MxTwo', amount: '2', script: 'RETURN TRUE' }],
    }));
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('UNSUPPORTED_OUTPUT_FEATURE');
  });

  test('rejects malformed single-output state shape rather than silently dropping it', () => {
    const result = buildDAppSendTransactionPlan(request({
      outputs: [{ ...BASE_OUTPUT, state: { port: 0 } }],
    }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe('INVALID_REQUEST');
    }
  });

  test('normalizes a single-output request into one canonical plan', () => {
    const transactionState = [{ port: 1, value: '2' }];
    const outputState = [{ port: 0, value: '1' }];
    const result = buildDAppSendTransactionPlan(request({
      burn: '0.5',
      transactionState,
      outputs: [{
        ...BASE_OUTPUT,
        state: outputState,
        storeState: true,
      }],
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan).toEqual({
      intent: 'send',
      to: RECIPIENT,
      amount: '1.5',
      tokenId: '0x00',
      amountBaseUnits: parseMinimaAmount('1.5'),
      burnBaseUnits: parseMinimaAmount('0.5'),
      burnAmount: '0.5',
      outputState,
      storeState: true,
      transactionState,
      outputs: [{ address: RECIPIENT, amount: '1.5', tokenId: '0x00', state: outputState, storeState: true }],
      tokenTotals: [{ tokenId: '0x00', amount: '1.5' }],
      primaryTokenTotal: '1.5',
    });
  });

  test('uses explicit tokenId and preserves already-base-unit amounts', () => {
    const baseUnits = '1' + '0'.repeat(44);
    const result = buildDAppSendTransactionPlan(request({
      intent: 'token_send',
      outputs: [{ address: RECIPIENT, amount: baseUnits, tokenId: TOKEN_A }],
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan.intent).toBe('token_send');
    expect(result.plan.tokenId).toBe(TOKEN_A);
    expect(result.plan.amountBaseUnits).toBe(baseUnits);
    expect(result.plan.outputs).toEqual([{
      address: RECIPIENT,
      amount: baseUnits,
      tokenId: TOKEN_A,
    }]);
  });

  test('approved outputs exactly match executed WOTS_SEND recipient/token/amount', () => {
    const result = buildDAppSendTransactionPlan(request({
      outputs: [{ address: RECIPIENT, amount: '2.25', tokenId: '0x' + 'cd'.repeat(32) }],
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const exec = wotsSendParamsFromPlan(result.plan, 'MxSourceAddress');
    expect(result.plan.outputs).toHaveLength(1);
    expect(result.plan.outputs).toEqual([{
      address: exec.to,
      amount: result.plan.amount,
      tokenId: exec.tokenid,
    }]);
    expect(exec.amount).toBe(parseMinimaAmount('2.25'));
    expect(exec.sourceAddress).toBe('MxSourceAddress');
  });
});
