/**
 * Regression tests for financial intent preservation (R4):
 * - legacy six-argument request builder keeps both caps
 * - cross-token builders preserve limits / payer-side limit attachment
 * - RouteBinding is additive and cannot override the original payment request
 * - Go request contract preserves limits across JSON
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  attachPaymentLimits,
  buildCrossTokenRequest,
  buildPaymentRequest,
  executeCrossTokenPayment,
} from '../index';
import type {
  ChannelOps,
  CrossTokenRoute,
  LeaseProvider,
  PaymentRequest,
  RouterChannel,
  RoutingHop,
  SwapHop,
} from '../index';

const SCALE = 100_000_000n;
const TOKEN_A = '0x00';
const TOKEN_B = '0xBBBB';
const ALICE = 'pk-alice';
const HOP = 'pk-hop';
const BRIDGE = 'pk-bridge';
const CAROL = 'pk-carol';
const LP: LeaseProvider = {};

function mkChannel(id: string, from: string, to: string, tokenId: string): RouterChannel {
  return {
    channelId: id,
    tokenId,
    parties: [
      { partyId: 'A', publicKeyDigest: from, addressIndex: 0 },
      { partyId: 'B', publicKeyDigest: to, addressIndex: 0 },
    ],
    balances: { A: 1000n * SCALE, B: 0n },
    pendingHTLCs: [],
    totalValue: 1000n * SCALE,
    currentSequence: 0,
    status: 'active',
    localSigner: { publicKeyDigest: from },
  };
}

function crossSetup() {
  const amountIn = 100n * SCALE;
  const amountOut = 150n * SCALE;
  const swap: SwapHop = {
    isSwap: true,
    channelId: 'c1',
    from: HOP,
    to: CAROL,
    amount: amountIn,
    tokenId: TOKEN_A,
    tokenIn: TOKEN_A,
    tokenOut: TOKEN_B,
    amountIn,
    amountOut,
    rate: '1.5',
    inboundChannelId: 'c1',
    outboundChannelId: 'c2',
  };
  const pre: RoutingHop = {
    channelId: 'c0',
    from: ALICE,
    to: HOP,
    amount: amountIn,
    tokenId: TOKEN_A,
  };
  const route: CrossTokenRoute = {
    hops: [pre, swap],
    swapHops: [swap],
    totalFees: 0n,
    tokenIn: TOKEN_A,
    tokenOut: TOKEN_B,
    estimatedBlocks: 4,
  };
  const channels = new Map<string, RouterChannel>([
    ['c0', mkChannel('c0', ALICE, HOP, TOKEN_A)],
    ['c1', mkChannel('c1', HOP, BRIDGE, TOKEN_A)],
    ['c2', mkChannel('c2', BRIDGE, CAROL, TOKEN_B)],
  ]);
  const lps = new Map<string, LeaseProvider>([['c0', LP], ['c1', LP], ['c2', LP]]);
  return { route, channels, lps };
}

function makeOps(onLock: () => void): ChannelOps {
  return {
    async addHTLC(channel) {
      onLock();
      return {
        channel: { ...channel, currentSequence: channel.currentSequence + 1 },
        htlcId: `htlc-${channel.channelId}`,
      };
    },
    async fulfillHTLC(channel) { return { channel }; },
    async timeoutHTLC(channel) { return { channel }; },
  };
}

describe('R4 financial intent preservation', () => {
  test('preserves legacy six-argument payment request caps', () => {
    const request = buildPaymentRequest(100n, TOKEN_A, 1000n, 'memo', 7n, 55n);
    expect(request.maxFee).toBe(7n);
    expect(request.maxInputAmount).toBe(55n);

    expect(() => buildPaymentRequest(100n, TOKEN_A, 1000n, undefined, {
      maxInputAmount: 10n,
    }, 11n)).toThrow(/conflicting maxInputAmount/);
    expect(() => buildPaymentRequest(100n, TOKEN_A, 1000n, undefined, -1n))
      .toThrow(/non-negative bigint/);
    expect(() => buildPaymentRequest(100n, TOKEN_A, 1000n, undefined, {
      maxFee: -1n,
    })).toThrow(/non-negative bigint/);
  });

  test('cross-token builders preserve limits and payer limit attachment keeps invoice terms', () => {
    const invoice = buildCrossTokenRequest(150n * SCALE, TOKEN_B, 1000n, 'invoice', {
      minAmountOut: 150n * SCALE,
    });
    expect(invoice.amount).toBe(150n * SCALE);
    expect(invoice.tokenId).toBe(TOKEN_B);
    expect(invoice.minAmountOut).toBe(150n * SCALE);
    expect(invoice.maxInputAmount).toBeUndefined();

    const payerRequest: PaymentRequest = attachPaymentLimits(invoice, {
      maxInputAmount: 100n * SCALE,
    });
    expect(payerRequest).toMatchObject({
      amount: 150n * SCALE,
      tokenId: TOKEN_B,
      maxInputAmount: 100n * SCALE,
      minAmountOut: 150n * SCALE,
    });
    expect(() => attachPaymentLimits(invoice, { minAmountOut: 1n }))
      .toThrow(/conflicting minAmountOut/);
  });

  test('complete route binding cannot override original payment request constraints', async () => {
    const { route, channels, lps } = crossSetup();
    let locks = 0;
    const request = buildPaymentRequest(200n * SCALE, TOKEN_B, 1000n, undefined, {
      maxInputAmount: 100n * SCALE,
    });
    const result = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }),
      channels,
      route,
      request,
      lps,
      undefined,
      { payer: ALICE, recipient: CAROL, amount: 150n * SCALE, tokenId: TOKEN_B },
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(result.error).toMatch(/request expects 20000000000/);
    expect(locks).toBe(0);
  });

  test('complete binding cannot hide an input-denominated request mismatch', async () => {
    const { route, channels, lps } = crossSetup();
    let locks = 0;
    const request = buildPaymentRequest(99n * SCALE, TOKEN_A, 1000n);
    const result = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }),
      channels,
      route,
      request,
      lps,
      undefined,
      { payer: ALICE, recipient: CAROL, amount: 150n * SCALE, tokenId: TOKEN_B },
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(result.error).toMatch(/request spends 9900000000/);
    expect(locks).toBe(0);
  });

  test('contradictory binding asset is refused as an additive-constraint conflict', async () => {
    const { route, channels, lps } = crossSetup();
    let locks = 0;
    const request = buildPaymentRequest(150n * SCALE, TOKEN_B, 1000n, undefined, {
      maxInputAmount: 100n * SCALE,
    });
    const result = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }),
      channels,
      route,
      request,
      lps,
      undefined,
      { payer: ALICE, recipient: CAROL, amount: 150n * SCALE, tokenId: '0xCCCC' },
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_TOKEN_MISMATCH');
    expect(result.error).toMatch(/binding expects 0xCCCC/i);
    expect(locks).toBe(0);
  });

  test('recipient cross-token invoice plus payer-attached limits executes within both caps', async () => {
    const { route, channels, lps } = crossSetup();
    let locks = 0;
    const invoice = buildCrossTokenRequest(150n * SCALE, TOKEN_B, 1000n, 'invoice');
    const request = attachPaymentLimits(invoice, {
      maxInputAmount: 100n * SCALE,
      minAmountOut: 150n * SCALE,
    });
    const result = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }),
      channels,
      route,
      request,
      lps,
    );
    expect(result.success).toBe(true);
    expect(locks).toBeGreaterThan(0);
  });

  test('raw negative limits on a wire PaymentRequest are rejected before locking', async () => {
    const { route, channels, lps } = crossSetup();
    let locks = 0;
    const base = buildPaymentRequest(100n * SCALE, TOKEN_A, 1000n);
    const negativeInput = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }), channels, route,
      { ...base, tokenId: TOKEN_B, amount: 150n * SCALE, maxInputAmount: -1n },
      lps,
    );
    expect(negativeInput.success).toBe(false);
    expect(negativeInput.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(negativeInput.error).toMatch(/maxInputAmount must be non-negative/);

    const negativeOut = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }), channels, route,
      { ...base, tokenId: TOKEN_B, amount: 150n * SCALE, maxInputAmount: 100n * SCALE, minAmountOut: -1n },
      lps,
    );
    expect(negativeOut.success).toBe(false);
    expect(negativeOut.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(negativeOut.error).toMatch(/minAmountOut must be non-negative/);

    const negativeFee = await executeCrossTokenPayment(
      makeOps(() => { locks += 1; }), channels, route,
      { ...base, tokenId: TOKEN_B, amount: 150n * SCALE, maxInputAmount: 100n * SCALE, maxFee: -1n },
      lps,
    );
    expect(negativeFee.success).toBe(false);
    expect(negativeFee.errorCode).toBe('ROUTE_FEE_EXCEEDED');
    expect(negativeFee.error).toMatch(/maxFee must be non-negative/);
    expect(locks).toBe(0);
  });

  test('Go payment request JSON round-trip preserves all financial limits', () => {
    const goDir = path.resolve(__dirname, '../../../../../packages/omnia-router/go');
    const types = readFileSync(path.join(goDir, 'types.go'), 'utf8');
    const request = readFileSync(path.join(goDir, 'request.go'), 'utf8');
    expect(types).toMatch(/MaxFee\s+string\s+`json:"maxFee,omitempty"`/);
    expect(types).toMatch(/MaxInputAmount\s+string\s+`json:"maxInputAmount,omitempty"`/);
    expect(types).toMatch(/MinAmountOut\s+string\s+`json:"minAmountOut,omitempty"`/);
    expect(request).toMatch(/BuildCrossTokenRequestWithLimits/);
    expect(request).toMatch(/MaxInputAmount:\s+limits\.MaxInputAmount/);
    expect(request).toMatch(/MinAmountOut:\s+limits\.MinAmountOut/);
    expect(request).toMatch(/MaxFee:\s+limits\.MaxFee/);

    const go = spawnSync('go', ['version'], { encoding: 'utf8' });
    if (go.status === 0) {
      const output = spawnSync(
        'go',
        ['test', '-run', 'TestPaymentRequestJSONPreservesFinancialLimits|TestBuildCrossTokenRequestWithLimits|TestBuildPaymentRequestLegacySignatureStaysCompatible', './...'],
        { cwd: goDir, encoding: 'utf8' },
      );
      expect(output.status).toBe(0);
      expect(output.stdout).toMatch(/ok/);
    }
  });
});
