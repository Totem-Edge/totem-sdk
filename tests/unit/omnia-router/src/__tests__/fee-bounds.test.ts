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
  executeCrossTokenPayment,
  executeMultiHopPayment,
  hopFee,
  MAX_HOP_FEE_RATE,
  planHopAmounts,
  validateRoute,
} from '../index';
import type {
  ChannelOps,
  CrossTokenRoute,
  LeaseProvider,
  RouterChannel,
  RoutingHop,
  SwapHop,
} from '../index';

const SCALE = 100_000_000n;
const TOKEN = '0x00';
const TOKEN_B = '0xBBBB';
const ALICE = 'pk-alice';
const HOP = 'pk-hop';
const CAROL = 'pk-carol';
const LP: LeaseProvider = {};

function mkChannel(id: string, from: string, to: string, tokenId = TOKEN): RouterChannel {
  const balance = 1000n * SCALE;
  return {
    channelId: id,
    tokenId,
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

describe('OMN-FEE-BOUND cross-token routes', () => {
  const BRIDGE = 'pk-bridge';

  function crossRoute(overrides: { preAmount?: bigint; rate?: string; preFeeRate?: bigint } = {}) {
    const amountIn = 100n * SCALE;
    const amountOut = 150n * SCALE;
    const swap: SwapHop = {
      isSwap: true,
      channelId: 'c1',
      from: HOP,
      to: CAROL,
      amount: amountIn,
      tokenId: TOKEN,
      tokenIn: TOKEN,
      tokenOut: TOKEN_B,
      amountIn,
      amountOut,
      rate: overrides.rate ?? '1.5',
      inboundChannelId: 'c1',
      outboundChannelId: 'c2',
    };
    const pre: RoutingHop = {
      channelId: 'c0',
      from: ALICE,
      to: HOP,
      amount: overrides.preAmount ?? amountIn,
      tokenId: TOKEN,
      ...(overrides.preFeeRate !== undefined ? { feeRate: overrides.preFeeRate } : {}),
    };
    const route: CrossTokenRoute = {
      hops: [pre, swap],
      swapHops: [swap],
      totalFees: 0n,
      tokenIn: TOKEN,
      tokenOut: TOKEN_B,
      estimatedBlocks: 4,
    };
    const channels = new Map<string, RouterChannel>([
      ['c0', mkChannel('c0', ALICE, HOP, TOKEN)],
      ['c1', mkChannel('c1', HOP, BRIDGE, TOKEN)],
      ['c2', mkChannel('c2', BRIDGE, CAROL, TOKEN_B)],
    ]);
    const lps = new Map([['c0', LP], ['c1', LP], ['c2', LP]]);
    return { route, channels, lps };
  }

  test('rejects an inflated pre-swap hop amount before locking', async () => {
    const { route, channels, lps } = crossRoute({ preAmount: 500n * SCALE });
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
        maxInputAmount: 100n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locked).toEqual([]);
  });

  test('rejects a swap whose amountOut does not match its rate', async () => {
    const { route, channels, lps } = crossRoute({ rate: '2.0' });
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
        maxInputAmount: 100n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locked).toEqual([]);
  });

  test('requires maxInputAmount on an output-denominated cross-token request', async () => {
    const { route, channels, lps } = crossRoute();
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/requires maxInputAmount/);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locked).toEqual([]);
  });

  test('enforces the payer maxInputAmount on an output-denominated request', async () => {
    const { route, channels, lps } = crossRoute();
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
        maxInputAmount: 50n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locked).toEqual([]);
  });

  test('rejects a route that delivers less than minAmountOut', async () => {
    const { route, channels, lps } = crossRoute();
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(100n * SCALE, TOKEN, 1000n, undefined, {
        minAmountOut: 151n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/minAmountOut/);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locked).toEqual([]);
  });

  test('rejects an over-ceiling feeRate on a cross-token hop', async () => {
    const { route, channels, lps } = crossRoute({ preFeeRate: 5n * SCALE });
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
        maxInputAmount: 100n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_FEE_EXCEEDED');
    expect(locked).toEqual([]);
  });

  test('accepts a consistent cross-token route within both caps', async () => {
    const { route, channels, lps } = crossRoute();
    const locked: bigint[] = [];
    const result = await executeCrossTokenPayment(
      mkOps(locked),
      channels,
      route,
      buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
        maxInputAmount: 100n * SCALE,
        minAmountOut: 150n * SCALE,
      }),
      lps,
    );
    expect(result.success).toBe(true);
    expect(locked).toEqual([100n * SCALE, 100n * SCALE, 150n * SCALE]);
  });
});

describe('OMN-FEE-BOUND buildPaymentRequest', () => {
  test('carries the payer fee cap', () => {
    const request = buildPaymentRequest(1n, TOKEN, 10n, 'memo', 7n);
    expect(request.maxFee).toBe(7n);
    expect(buildPaymentRequest(1n, TOKEN, 10n).maxFee).toBeUndefined();
  });

  test('accepts cross-token limits without losing the fee cap', () => {
    const request = buildPaymentRequest(1n, TOKEN, 10n, undefined, {
      maxFee: 7n,
      maxInputAmount: 11n,
      minAmountOut: 5n,
    });
    expect(request.maxFee).toBe(7n);
    expect(request.maxInputAmount).toBe(11n);
    expect(request.minAmountOut).toBe(5n);
  });
});
