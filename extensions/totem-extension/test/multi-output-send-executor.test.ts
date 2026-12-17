import './setup';

jest.mock('@noble/hashes/sha3.js', () => {
  const sha3_256: any = (_data: Uint8Array) => new Uint8Array(32);
  sha3_256.arrayBuffer = (_data: Uint8Array) => new ArrayBuffer(32);
  return { sha3_256 };
});

import { buildDAppSendTransactionPlan } from '../src/core/dapp/sendTransactionPlan';
import { executeMultiOutputSend, type MultiOutputSendDeps } from '../src/core/dapp/multiOutputSendExecutor';

const SOURCE = '0x' + '11'.repeat(32);
const TOKEN_A = '0x' + 'aa'.repeat(32);
const PUBKEY = '0x' + '55'.repeat(32);

function makeDeps(overrides: Partial<MultiOutputSendDeps> = {}): MultiOutputSendDeps & {
  selectCoinsForSend: jest.Mock;
  sendComplex: jest.Mock;
} {
  return {
    getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: SOURCE, publicKey: PUBKEY }),
    selectCoinsForSend: jest.fn().mockImplementation(async (_source, options) => ({
      selectedCoins: [{
        coinId: '0x' + '66'.repeat(32),
        address: SOURCE,
        amount: options.tokenId === TOKEN_A ? '1' : '5',
        tokenid: options.tokenId,
      }],
      totalSelected: options.tokenId === TOKEN_A ? '1' : '5',
      change: options.tokenId === TOKEN_A ? '0.5' : '2',
      insufficientFunds: false,
      fromAddresses: [SOURCE],
    })),
    sendComplex: jest.fn().mockResolvedValue({ result: { txpowid: 'multi-1' } }),
    ...overrides,
  } as any;
}

function plan(outputs: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const result = buildDAppSendTransactionPlan({
    version: 1,
    intent: 'send',
    outputs,
    ...extra,
  });
  if (!result.ok || !result.plan) throw new Error(result.error || 'plan failed');
  return result.plan;
}

describe('executeMultiOutputSend', () => {
  test('selects per token, builds signedby inputs, returns per-token change, and delegates to complex builder', async () => {
    const deps = makeDeps();
    const p = plan([
      { address: 'MxOne', amount: '1' },
      { address: 'MxTwo', amount: '0.25', tokenId: TOKEN_A },
    ]);

    const result = await executeMultiOutputSend(p, { addressIndex: 0 }, SOURCE, deps);

    expect(result).toEqual({ result: { txpowid: 'multi-1' } });
    expect(deps.selectCoinsForSend).toHaveBeenCalledWith(SOURCE, { targetAmount: '1', tokenId: '0x00' });
    expect(deps.selectCoinsForSend).toHaveBeenCalledWith(SOURCE, { targetAmount: '0.25', tokenId: TOKEN_A });
    expect(deps.sendComplex).toHaveBeenCalledWith(expect.objectContaining({
      inputs: expect.arrayContaining([
        expect.objectContaining({
          address: SOURCE,
          scriptDescriptor: expect.objectContaining({
            scriptType: 'signedby',
            script: `RETURN SIGNEDBY(0x${'55'.repeat(32)})`,
            wotsRootPublicKey: PUBKEY,
          }),
        }),
      ]),
      outputs: [
        { address: 'MxOne', amount: '1', tokenId: '0x00' },
        { address: 'MxTwo', amount: '0.25', tokenId: TOKEN_A },
        { address: SOURCE, amount: '2', tokenId: '0x00' },
        { address: SOURCE, amount: '0.5', tokenId: TOKEN_A },
      ],
    }), 'send');
  });

  test('includes native burn in selection target and leaves it out of change/outputs', async () => {
    const deps = makeDeps({
      selectCoinsForSend: jest.fn().mockResolvedValue({
        selectedCoins: [{
          coinId: '0x' + '66'.repeat(32),
          address: SOURCE,
          amount: '5',
          tokenid: '0x00',
        }],
        totalSelected: '5',
        change: '2.5',
        insufficientFunds: false,
        fromAddresses: [SOURCE],
      }),
    });
    const p = plan([{ address: 'MxOne', amount: '2' }], { burn: '0.5' });

    const result = await executeMultiOutputSend(p, { addressIndex: 0 }, SOURCE, deps);

    expect(result.result).toEqual({ txpowid: 'multi-1' });
    expect(deps.selectCoinsForSend).toHaveBeenCalledWith(SOURCE, { targetAmount: '2.5', tokenId: '0x00' });
    const outputs = deps.sendComplex.mock.calls[0][0].outputs as Array<Record<string, unknown>>;
    expect(outputs).toEqual([
      { address: 'MxOne', amount: '2', tokenId: '0x00' },
      { address: SOURCE, amount: '2.5', tokenId: '0x00' },
    ]);
  });

  test('rejects burn on non-native multi-output sends', async () => {
    const deps = makeDeps();
    const p = plan([
      { address: 'MxOne', amount: '1' },
      { address: 'MxTwo', amount: '0.25', tokenId: TOKEN_A },
    ], { burn: '0.5' });

    const result = await executeMultiOutputSend(p, { addressIndex: 0 }, SOURCE, deps);
    expect(result.error).toMatch(/Burn is only supported for native/i);
    expect(deps.selectCoinsForSend).not.toHaveBeenCalled();
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('fails closed on insufficient funds, multi-address selection, and missing public key', async () => {
    const instance = plan([
      { address: 'MxOne', amount: '1' },
      { address: 'MxTwo', amount: '2' },
    ]);
    expect(await executeMultiOutputSend(instance, { addressIndex: 0 }, SOURCE, makeDeps({
      selectCoinsForSend: jest.fn().mockResolvedValue({
        selectedCoins: [],
        totalSelected: '0',
        change: '0',
        insufficientFunds: true,
        fromAddresses: [],
      }),
    }))).toMatchObject({ error: expect.stringMatching(/Insufficient funds/) });

    expect(await executeMultiOutputSend(instance, { addressIndex: 0 }, SOURCE, makeDeps({
      selectCoinsForSend: jest.fn().mockResolvedValue({
        selectedCoins: [{
          coinId: '0x' + '66'.repeat(32),
          address: SOURCE,
          amount: '3',
          tokenid: '0x00',
        }],
        totalSelected: '3',
        change: '0',
        insufficientFunds: false,
        fromAddresses: [SOURCE, '0x' + '77'.repeat(32)],
      }),
    }))).toMatchObject({ error: expect.stringMatching(/multiple wallet addresses/) });

    expect(await executeMultiOutputSend(instance, { addressIndex: 0 }, SOURCE, makeDeps({
      getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: SOURCE }),
    }))).toMatchObject({ error: expect.stringMatching(/public key unavailable/) });
  });
});
