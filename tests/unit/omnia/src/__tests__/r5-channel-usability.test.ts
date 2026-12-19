import { atomsToAmount } from '@totemsdk/core';
import type { OmniaChannel } from '@totemsdk/omnia';
import { channelStatusUsability, evaluateChannelUsability } from '../../../../../packages/omnia/src/channel-usability.js';

function channel(over: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: 'c1',
    fundingTxId: 'tx',
    fundingCoinId: '0x' + 'aa'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + '11'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [],
    balances: {},
    pendingHTLCs: [],
    currentSequence: 0,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function coin(over: Record<string, unknown> = {}) {
  return {
    coinid: '0x' + 'aa'.repeat(32),
    address: '0x' + '11'.repeat(32),
    amount: atomsToAmount(1000n),
    tokenid: '0x00',
    spent: false,
    created: '1',
    state: [{ port: 101, value: '0' }],
    ...over,
  };
}

describe('R5 authoritative channel usability', () => {
  it('rejects non-active channels', () => {
    expect(channelStatusUsability(channel({ status: 'closing_unilateral' })).code).toBe('NOT_ACTIVE');
  });

  it('accepts an active channel with a live matching funding coin', async () => {
    const result = await evaluateChannelUsability(channel(), { getCoin: async () => coin() } as any);
    expect(result.usable).toBe(true);
  });

  it('rejects a missing, spent, or mismatched funding coin', async () => {
    const missing = await evaluateChannelUsability(channel(), { getCoin: async () => null } as any);
    expect(missing.usable).toBe(false);
    expect(missing.code).toBe('FUNDING_COIN_UNAVAILABLE');
    const spent = await evaluateChannelUsability(channel(), { getCoin: async () => coin({ spent: true }) } as any);
    expect(spent.code).toBe('FUNDING_COIN_SPENT');
    const amount = await evaluateChannelUsability(channel(), { getCoin: async () => coin({ amount: '999' }) } as any);
    expect(amount.code).toBe('FUNDING_COIN_MISMATCH');
    const sequence = await evaluateChannelUsability(channel(), {
      getCoin: async () => coin({ state: [{ port: 101, value: '2' }] }),
    } as any);
    expect(sequence.code).toBe('FUNDING_SEQUENCE_MISMATCH');
  });
});
