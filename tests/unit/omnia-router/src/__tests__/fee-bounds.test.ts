/**
 * OMN-FEE-BOUND — a route cannot charge the payer an arbitrary multiple.
 *
 * Per-hop `feeRate` comes from the route provider. It used to be taken
 * verbatim, and route validation only compared the last hop amount (whose
 * downstream fee slice is always empty), so a connected, amount-correct route
 * with `feeRate = 5 * SCALE` made the payer lock six times the request.
 */

import {
  addChannel,
  buildPaymentRequest,
  createChannelGraph,
  executeMultiHopPayment,
  hopFee,
  MAX_HOP_FEE_RATE,
  planHopAmounts,
  validateRoute,
} from '../index';
import type {
  ChannelOps,
  LeaseProvider,
  RouterChannel,
  RoutingHop,
} from '../index';

const SCALE = 100_000_000n;
const TOKEN = '0x00';
const ALICE = 'pk-alice';
const HOP = 'pk-hop';
const CAROL = 'pk-carol';
const LP: LeaseProvider = {};

function mkChannel(id: string, from: string, to: string): RouterChannel {
  const balance = 1000n * SCALE;
  return {
    channelId: id,
    tokenId: TOKEN,
    parties: [
      { partyId: 'A', publicKeyDigest: from, addressIndex: 0 },
      { partyId: 'B', publicKeyDigest: to, addressIndex: 0 },
    ],
    balances: { A: balance, B: 0n },
    pendingHTLCs: [],
    totalValue: balance,
    currentSequence: 0,
    status: 'active',
    localSigner: { publicKeyDigest: from },
  };
}

function mkChannels(): Map<string, RouterChannel> {
  return new Map([
    ['c1', mkChannel('c1', ALICE, HOP)],
    ['c2', mkChannel('c2', HOP, CAROL)],
  ]);
}

function mkOps(locked: bigint[] = []): ChannelOps {
  const addHTLC: ChannelOps['addHTLC'] = async (channel, params) => {
    locked.push(params.amount);
    return {
      channel: { ...channel, currentSequence: channel.currentSequence + 1 },
      htlcId: `htlc-${channel.channelId}`,
    };
  };
  const fulfillHTLC: ChannelOps['fulfillHTLC'] = async (channel) => ({ channel });
  const timeoutHTLC: ChannelOps['timeoutHTLC'] = async (channel) => ({ channel });
  return { addHTLC, fulfillHTLC, timeoutHTLC };
}

function mkRoute(firstRate: bigint, secondRate: bigint = 0n): RoutingHop[] {
  return [
    { channelId: 'c1', from: ALICE, to: HOP, amount: 100n * SCALE, tokenId: TOKEN, feeRate: firstRate },
    { channelId: 'c2', from: HOP, to: CAROL, amount: 100n * SCALE, tokenId: TOKEN, feeRate: secondRate },
  ];
}

function mkPayment(amount = 100n * SCALE, maxFee?: bigint) {
  const request = buildPaymentRequest(amount, TOKEN, 1000n, undefined, maxFee);
  return request;
}

describe('OMN-FEE-BOUND planHopAmounts', () => {
  test('refuses the reported 5x feeRate instead of locking 6x the amount', () => {
    const result = planHopAmounts(mkRoute(5n * SCALE), 100n * SCALE);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/per-hop ceiling/);
  });

  test('a rate at the ceiling yields only the bounded fee', () => {
    const amount = 100n * SCALE;
    const result = planHopAmounts(mkRoute(MAX_HOP_FEE_RATE), amount);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fees).toEqual([hopFee(amount, MAX_HOP_FEE_RATE), 0n]);
    expect(result.amounts).toEqual([amount + hopFee(amount, MAX_HOP_FEE_RATE), amount]);
    expect(result.totalFees).toBe(hopFee(amount, MAX_HOP_FEE_RATE));
  });

  test('rejects a total above the payer’s maxFee even when every hop is in bounds', () => {
    const amount = 100n * SCALE;
    const result = planHopAmounts(mkRoute(MAX_HOP_FEE_RATE), amount, hopFee(amount, MAX_HOP_FEE_RATE) - 1n);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/maxFee/);
  });

  test('accepts a total equal to the payer’s maxFee', () => {
    const amount = 100n * SCALE;
    const result = planHopAmounts(mkRoute(MAX_HOP_FEE_RATE), amount, hopFee(amount, MAX_HOP_FEE_RATE));
    expect(result.ok).toBe(true);
  });
});

describe('OMN-FEE-BOUND graph admission', () => {
  test('refuses an edge whose feeRate exceeds the ceiling', () => {
    const graph = createChannelGraph();
    expect(() => addChannel(graph, {
      channelId: 'greedy',
      from: ALICE,
      to: HOP,
      tokenId: TOKEN,
      availableBalance: 1000n * SCALE,
      htlcCapacity: 1000n * SCALE,
      feeRate: MAX_HOP_FEE_RATE + 1n,
    })).toThrow(/per-hop ceiling/);
  });

  test('accepts an edge at the ceiling', () => {
    const graph = createChannelGraph();
    expect(() => addChannel(graph, {
      channelId: 'at-ceiling',
      from: ALICE,
      to: HOP,
      tokenId: TOKEN,
      availableBalance: 1000n * SCALE,
      htlcCapacity: 1000n * SCALE,
      feeRate: MAX_HOP_FEE_RATE,
    })).not.toThrow();
  });
});

describe('OMN-FEE-BOUND execution', () => {
  test('a 5x feeRate route is refused before any HTLC is locked', async () => {
    const locked: bigint[] = [];
    const result = await executeMultiHopPayment(
      mkOps(locked),
      mkChannels(),
      {
        hops: mkRoute(5n * SCALE),
        totalFees: 0n,
        tokenIn: TOKEN,
        tokenOut: TOKEN,
        estimatedBlocks: 2,
      },
      mkPayment(),
      new Map([['c1', LP], ['c2', LP]]),
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_FEE_EXCEEDED');
    expect(result.error).toMatch(/ROUTE_FEE_EXCEEDED/);
    expect(locked).toEqual([]);
  });

  test('an in-bounds fee locks the bounded amount and succeeds', async () => {
    const locked: bigint[] = [];
    const amount = 100n * SCALE;
    const result = await executeMultiHopPayment(
      mkOps(locked),
      mkChannels(),
      {
        hops: mkRoute(MAX_HOP_FEE_RATE),
        totalFees: 0n,
        tokenIn: TOKEN,
        tokenOut: TOKEN,
        estimatedBlocks: 2,
      },
      mkPayment(amount),
      new Map([['c1', LP], ['c2', LP]]),
    );

    expect(result.success).toBe(true);
    expect(locked).toEqual([amount + hopFee(amount, MAX_HOP_FEE_RATE), amount]);
  });

  test('the payer maxFee applies to the executed route', async () => {
    const locked: bigint[] = [];
    const amount = 100n * SCALE;
    const result = await executeMultiHopPayment(
      mkOps(locked),
      mkChannels(),
      {
        hops: mkRoute(MAX_HOP_FEE_RATE),
        totalFees: 0n,
        tokenIn: TOKEN,
        tokenOut: TOKEN,
        estimatedBlocks: 2,
      },
      mkPayment(amount, hopFee(amount, MAX_HOP_FEE_RATE) - 1n),
      new Map([['c1', LP], ['c2', LP]]),
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_FEE_EXCEEDED');
    expect(locked).toEqual([]);
  });
});

describe('OMN-FEE-BOUND route validation', () => {
  const channels = mkChannels();

  test('rejects an inflated intermediate hop amount', () => {
    const result = validateRoute(channels, {
      hops: [
        { channelId: 'c1', from: ALICE, to: HOP, amount: 600n * SCALE, tokenId: TOKEN },
        { channelId: 'c2', from: HOP, to: CAROL, amount: 100n * SCALE, tokenId: TOKEN },
      ],
      totalFees: 0n,
      tokenIn: TOKEN,
      tokenOut: TOKEN,
      estimatedBlocks: 2,
    }, { amount: 100n * SCALE });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/per-hop ceiling/);
  });

  test('rejects a route whose total exceeds maxFee', () => {
    const result = validateRoute(channels, {
      hops: [
        { channelId: 'c1', from: ALICE, to: HOP, amount: 101n * SCALE, tokenId: TOKEN },
        { channelId: 'c2', from: HOP, to: CAROL, amount: 100n * SCALE, tokenId: TOKEN },
      ],
      totalFees: 0n,
      tokenIn: TOKEN,
      tokenOut: TOKEN,
      estimatedBlocks: 2,
    }, { amount: 100n * SCALE, maxFee: 0n });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/maxFee/);
  });
});

describe('OMN-FEE-BOUND buildPaymentRequest', () => {
  test('carries the payer fee cap', () => {
    const request = buildPaymentRequest(1n, TOKEN, 10n, 'memo', 7n);
    expect(request.maxFee).toBe(7n);
    expect(buildPaymentRequest(1n, TOKEN, 10n).maxFee).toBeUndefined();
  });
});
