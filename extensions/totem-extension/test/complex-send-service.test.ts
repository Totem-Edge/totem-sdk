import './setup';

jest.mock('@noble/hashes/sha3.js', () => {
  const sha3_256: any = (_data: Uint8Array) => new Uint8Array(32).fill(0xcd);
  sha3_256.arrayBuffer = (_data: Uint8Array) => new ArrayBuffer(32);
  return { sha3_256 };
});

import { executeDAppComplexTransaction, type DAppComplexTransactionDeps } from '../src/core/dapp/complexSendService';

const ORIGIN = 'https://example.com';
const SOURCE = '0x582aa40ea996419a3d8a5d26039a4e9584b746c2c26f860dac8372bea4457af6';      // the real address of the script 'RETURN TRUE' used below
const TO = '0x' + '22'.repeat(32);

function buildParams() {
  return {
    inputs: [{
      coinId: '0x' + '44'.repeat(32),
      address: SOURCE,
      amount: '1',
      scriptDescriptor: { scriptType: 'custom', script: 'RETURN TRUE' },
    }],
    outputs: [
      { address: TO, amount: '0.1' },
      { address: TO, amount: '0.2', tokenId: '0x' + 'aa'.repeat(32) },
    ],
  };
}

test('complex build mode associates the plan with popup and executed outputs', async () => {
  const deps: DAppComplexTransactionDeps = {
    getSite: jest.fn().mockReturnValue({ addressIndex: 0 }),
    getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: SOURCE }),
    getAllWalletAddresses: jest.fn().mockReturnValue([SOURCE]),
    getTransactionPermission: jest.fn().mockReturnValue({ allowedIntents: ['complex_send'] }),
    canExecuteTransactionForIntents: jest.fn().mockReturnValue({ allowed: true }),
    showTransactionApprovalPopup: jest.fn().mockResolvedValue(true),
    buildUnsigned: jest.fn().mockResolvedValue({
      result: {
        unsignedHex: '0xabcd',
        digestTxHex: '0x' + '12'.repeat(32),
        inputCoinProofs: [{
          coinId: '0x' + '44'.repeat(32),
          amount: '1',
          tokenId: '0x00',
          address: SOURCE,
          proof: null,
        }],
      },
    }),
    sendComplex: jest.fn(),
    getPerAddressPublicKey: jest.fn().mockReturnValue(undefined),
    recordTransactions: jest.fn().mockResolvedValue(undefined),
    updateLastUsed: jest.fn().mockResolvedValue(undefined),
  };

  const result = await executeDAppComplexTransaction({
    origin: ORIGIN,
    buildParams: buildParams(),
    mode: 'build',
  }, deps);

  const expectedOutputs = [
    { address: TO, amount: '0.1', tokenId: '0x00' },
    { address: TO, amount: '0.2', tokenId: '0x' + 'aa'.repeat(32) },
  ];
  const approved = (deps.showTransactionApprovalPopup as jest.Mock).mock.calls[0][0];
  const executedParams = (deps.buildUnsigned as jest.Mock).mock.calls[0][0];

  expect(approved.outputs).toEqual(expectedOutputs);
  expect(executedParams.outputs).toEqual(expectedOutputs);
  expect(result).toMatchObject({
    success: true,
    mode: 'build',
    unsignedHex: '0xabcd',
    chainId: 'minima-mainnet',
    blobHash: '0x' + 'cd'.repeat(32),
  });
  expect(deps.sendComplex).not.toHaveBeenCalled();
  expect(deps.recordTransactions).not.toHaveBeenCalled();
});
