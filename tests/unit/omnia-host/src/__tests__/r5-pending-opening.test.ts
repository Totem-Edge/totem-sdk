import type { OmniaChannel } from '@totemsdk/omnia';
import {
  createHostMethods,
  recoverPendingOpenings,
  requiresHostAuth,
  type HostApiContext,
} from '../../../../../packages/omnia-host/src/api/methods.js';
import { createPendingOpeningStore } from '../../../../../packages/omnia-host/src/stores/pending-opening-store.js';
import { atomsToAmount } from '@totemsdk/core';

const FUNDING_COIN = '0x' + 'aa'.repeat(32);
const ENCODED = '0x' + '01'.repeat(8);

function channel(): OmniaChannel {
  return {
    channelId: 'opening-1',
    fundingTxId: '',
    fundingCoinId: FUNDING_COIN,
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + '11'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 0,
    latestState: {
      sequence: 0,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    },
    stateLog: [],
    status: 'opening',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('R5 durable channel-opening recovery', () => {
  it('restores the complete channel and close package before clearing the journal', async () => {
    const store = createPendingOpeningStore(new Map());
    const planned = channel();
    store.save({
      operationId: 'op-1',
      channelId: planned.channelId,
      channel: planned,
      proposal: { channelId: planned.channelId } as never,
      fundingCoinId: FUNDING_COIN,
      createdAt: 1,
      updatedAt: 1,
    });
    const channels = new Map<string, OmniaChannel>();
    const context = {
      channels,
      pendingOpenings: store,
      chainProvider: {
        getCoin: async () => ({
          coinid: FUNDING_COIN,
          address: planned.fundingAddress,
          amount: atomsToAmount(1000n),
          tokenid: '0x00',
          spent: false,
          created: '20',
        }),
        getTip: async () => ({ block: 21, hash: ENCODED }),
      },
    } as unknown as HostApiContext;

    const results = await recoverPendingOpenings(context);
    expect(results).toEqual([{ operationId: 'op-1', channelId: 'opening-1', status: 'active' }]);
    expect(channels.get('opening-1')?.latestState?.sequence).toBe(0);
    expect(channels.get('opening-1')?.status).toBe('active');
    expect(store.list()).toEqual([]);
  });

  it('keeps the recovery record while the funding output is not visible', async () => {
    const store = createPendingOpeningStore(new Map());
    const planned = channel();
    store.save({
      operationId: 'op-2',
      channelId: planned.channelId,
      channel: planned,
      proposal: { channelId: planned.channelId } as never,
      fundingCoinId: FUNDING_COIN,
      createdAt: 1,
      updatedAt: 1,
    });
    const channels = new Map<string, OmniaChannel>();
    const context = {
      channels,
      pendingOpenings: store,
      chainProvider: { getCoin: async () => null },
    } as unknown as HostApiContext;

    const results = await recoverPendingOpenings(context);
    expect(results[0]?.status).toBe('pending');
    expect(channels.size).toBe(0);
    expect(store.list()).toHaveLength(1);
  });
});


describe('R5 unilateral-close host entry point', () => {
  it('exposes an authenticated RPC to independently start a unilateral close', () => {
    const context = {
      channels: new Map(),
      routing: { getRoute: async () => null },
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'x', status: 'pending' }),
        transition: () => ({ operationId: 'x', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: async () => new Uint8Array() },
      leaseProvider: { reserveKeyUse: async () => ({}), commitKeyUse: async () => {}, burnReservation: async () => {} },
      chainProvider: { getCoin: async () => null, getCoins: async () => [], getTip: async () => ({ block: 1 }) },
      localParticipant: { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);
    expect(methods.has('omnia/startUnilateralClose')).toBe(true);
    expect(methods.has('totem_omniaStartUnilateralClose')).toBe(true);
    expect(requiresHostAuth('omnia/startUnilateralClose')).toBe(true);
  });
});
