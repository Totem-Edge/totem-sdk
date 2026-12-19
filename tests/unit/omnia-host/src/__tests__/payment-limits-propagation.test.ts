/**
 * R4 financial intent preservation at the host RPC boundary:
 * payMultiHop must parse malformed payer limits fail-closed and propagate
 * maxInputAmount / minAmountOut / maxFee into the router request.
 */
import { createHostMethods, type HostApiContext } from '../api/methods.js';

const LOCAL = '0x' + 'AA'.repeat(32);
const REMOTE = '0x' + 'BB'.repeat(32);

function hostHarness() {
  const records = new Map<string, any>();
  const context = {
    channels: new Map([
      ['c1', { channelId: 'c1', status: 'active', fundingCoinId: '0x' + '11'.repeat(32) }],
      ['c2', { channelId: 'c2', status: 'active', fundingCoinId: '0x' + '22'.repeat(32) }],
    ]),
    routing: { getRoute: jest.fn() },
    operations: {
      get: (id: string) => records.get(id),
      create: (id: string, request?: unknown) => {
        const record = { operationId: id, status: 'pending', request };
        records.set(id, record);
        return record;
      },
      transition: (id: string, _from: string, to: string, patch?: any) => {
        const record = records.get(id);
        record.status = to;
        record.result = patch?.result;
        return record;
      },
      listByStatus: () => [],
    },
    signer: { publicKeyDigest: LOCAL, sign: jest.fn() },
    leaseProvider: {
      reserveKeyUse: jest.fn(),
      commitKeyUse: jest.fn(),
      burnReservation: jest.fn(),
    },
    chainProvider: { broadcastTxPoW: jest.fn() },
    localParticipant: { partyId: 'alice', publicKeyDigest: LOCAL, addressIndex: 0 },
  } as unknown as HostApiContext;
  return { context, methods: createHostMethods(context) };
}

function swapRoute() {
  return {
    tokenIn: '0x00',
    tokenOut: '0xBBBB',
    totalFees: '0',
    estimatedBlocks: 2,
    hops: [{
      channelId: 'c1',
      isSwap: true,
      from: 'alice',
      to: REMOTE,
      amount: '1',
      tokenId: '0x00',
      tokenIn: '0x00',
      tokenOut: '0xBBBB',
      amountIn: '1',
      amountOut: '1.5',
      rate: '1.5',
      inboundChannelId: 'c1',
      outboundChannelId: 'c2',
    }],
  };
}

function singleRoute() {
  return {
    tokenIn: '0x00',
    tokenOut: '0x00',
    totalFees: '0',
    estimatedBlocks: 2,
    hops: [
      { channelId: 'c1', from: 'alice', to: REMOTE, amount: '1', tokenId: '0x00' },
      { channelId: 'c2', from: REMOTE, to: 'carol', amount: '1', tokenId: '0x00' },
    ],
  };
}

function baseParams(route: unknown, extra: Record<string, unknown> = {}) {
  return {
    operationId: 'pay-r4',
    route,
    hashlock: '0x' + '11'.repeat(32),
    preimage: '0x' + '22'.repeat(32),
    amount: '1',
    tokenId: '0x00',
    expiryBlock: '1000',
    ...extra,
  };
}

describe('R4 host payment limit propagation', () => {
  test('rejects malformed or negative payer limit fields instead of silently dropping them', async () => {
    const { methods } = hostHarness();
    const pay = methods.get('omnia/payMultiHop')!;
    await expect(pay(baseParams(singleRoute(), { maxInputAmount: null })))
      .rejects.toThrow(/maxInputAmount must be a non-negative decimal amount string/);
    await expect(pay(baseParams(singleRoute(), { minAmountOut: 2 })))
      .rejects.toThrow(/minAmountOut must be a non-negative decimal amount string/);
    await expect(pay(baseParams(singleRoute(), { maxFee: 'not-a-number' })))
      .rejects.toThrow(/maxFee must be a non-negative decimal amount string/);
  });

  test('propagates maxInputAmount to the cross-token router request', async () => {
    const { methods } = hostHarness();
    const pay = methods.get('omnia/payMultiHop')!;
    const result = await pay(baseParams(swapRoute(), { maxInputAmount: '0.5' })) as any;
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/maxInputAmount/);
  });

  test('propagates minAmountOut to the cross-token router request', async () => {
    const { methods } = hostHarness();
    const pay = methods.get('omnia/payMultiHop')!;
    const result = await pay(baseParams(swapRoute(), { minAmountOut: '2' })) as any;
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/minAmountOut/);
  });

  test('propagates maxFee to the single-token router request (rejects negative wire value)', async () => {
    const { methods } = hostHarness();
    const pay = methods.get('omnia/payMultiHop')!;
    await expect(pay(baseParams(singleRoute(), { maxFee: '-1' })))
      .rejects.toThrow(/maxFee/);
  });
});
