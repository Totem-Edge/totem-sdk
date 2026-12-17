import { fromChainProvider } from '../../../packages/tx-builder/src/coin-provider';
import { buildFundedPayment } from '../../../packages/tx-builder/src/fund';

const OWNER = '0x' + '11'.repeat(32);
const RECIPIENT_A = '0x' + '22'.repeat(32);
const RECIPIENT_B = '0x' + '33'.repeat(32);
const PUB = '0x' + '66'.repeat(32);
const TOKEN_A = '0x' + 'aa'.repeat(32);
const TOKEN_B = '0x' + 'bb'.repeat(32);

function provider() {
  return fromChainProvider({
    async getCoins(query: { address?: string; tokenId?: string }) {
      if (query.tokenId === TOKEN_A) {
        return [
          { coinid: '0x' + 'a1'.repeat(32), address: OWNER, amount: '100', tokenid: TOKEN_A, spent: false },
        ];
      }
      if (query.tokenId === TOKEN_B) {
        return [
          { coinid: '0x' + 'b1'.repeat(32), address: OWNER, amount: '50', tokenid: TOKEN_B, spent: false },
        ];
      }
      return [
        { coinid: '0x' + 'c1'.repeat(32), address: OWNER, amount: '1000', tokenid: '0x00', spent: false },
      ];
    },
    async exportCoin(coinId: string) {
      return { coinid: coinId, data: '0xdeadbeef' };
    },
  });
}

describe('buildFundedPayment multi-output', () => {
  test('sums multiple outputs of the same token and creates one exact change output', async () => {
    const funded = await buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      outputs: [
        { address: RECIPIENT_A, amount: '30' },
        { address: RECIPIENT_B, amount: '20' },
      ],
      ownerPublicKey: PUB,
    });

    expect(funded.selected).toHaveLength(1);
    expect(funded.change).toBe('950');
    expect(funded.changes).toEqual([{ tokenId: '0x00', amount: '950' }]);
    expect(funded.buildParams.outputs).toEqual([
      { address: RECIPIENT_A, amount: '30', tokenId: '0x00' },
      { address: RECIPIENT_B, amount: '20', tokenId: '0x00' },
      { address: OWNER, amount: '950', tokenId: '0x00' },
    ]);
  });

  test('selects per-token inputs, per-token change, a native fee coin, and keeps output state', async () => {
    const funded = await buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      outputs: [
        { address: RECIPIENT_A, amount: '70', tokenId: TOKEN_A },
        {
          address: RECIPIENT_B,
          amount: '40',
          tokenId: TOKEN_B,
          state: [{ port: 0, value: 'cafe', type: 'hex' }],
          storeState: true,
        },
      ],
      ownerPublicKey: PUB,
      feeAmount: '10',
      fetchProofs: true,
    });

    expect(funded.buildParams.inputs).toHaveLength(3);
    expect(funded.buildParams.inputs.map((i) => i.tokenId)).toEqual([TOKEN_A, TOKEN_B, '0x00']);
    expect(funded.buildParams.inputs.every((input) => Boolean(input.coinProofHex))).toBe(true);
    expect(funded.feeCoin).toMatchObject({ tokenId: '0x00', amount: '1000' });
    expect(funded.changes).toEqual([
      { tokenId: TOKEN_A, amount: '30' },
      { tokenId: TOKEN_B, amount: '10' },
    ]);
    expect(funded.buildParams.outputs).toEqual([
      { address: RECIPIENT_A, amount: '70', tokenId: TOKEN_A },
      {
        address: RECIPIENT_B,
        amount: '40',
        tokenId: TOKEN_B,
        state: [{ port: 0, value: 'cafe', type: 'hex' }],
        storeState: true,
      },
      { address: OWNER, amount: '30', tokenId: TOKEN_A },
      { address: OWNER, amount: '10', tokenId: TOKEN_B },
      { address: OWNER, amount: '1000', tokenId: '0x00' },
    ]);
  });

  test('fails when the summed per-token target exceeds available coins', async () => {
    await expect(buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      outputs: [
        { address: RECIPIENT_A, amount: '80', tokenId: TOKEN_A },
        { address: RECIPIENT_B, amount: '30', tokenId: TOKEN_A },
      ],
      ownerPublicKey: PUB,
    })).rejects.toThrow(/Insufficient .* funds for 110/);
  });

  test('rejects ambiguous legacy + outputs parameters and malformed outputs', async () => {
    await expect(buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      recipient: RECIPIENT_A,
      amount: '1',
      outputs: [{ address: RECIPIENT_B, amount: '1' }],
      ownerPublicKey: PUB,
    })).rejects.toThrow(/either outputs\[\] or recipient\/amount/);

    await expect(buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      outputs: [],
      ownerPublicKey: PUB,
    })).rejects.toThrow(/non-empty array/);

    await expect(buildFundedPayment({
      provider: provider(),
      ownerAddresses: [OWNER],
      outputs: [{ address: RECIPIENT_A, amount: '1', state: { port: 0 } as any }],
      ownerPublicKey: PUB,
    })).rejects.toThrow(/state must be an array/);
  });
});
