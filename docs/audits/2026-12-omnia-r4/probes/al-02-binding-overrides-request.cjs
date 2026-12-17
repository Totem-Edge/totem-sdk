#!/usr/bin/env node
'use strict';
/** AL-02 — a complete RouteBinding must not replace original request constraints. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const {
  buildPaymentRequest,
  executeCrossTokenPayment,
} = require('../../../../packages/omnia-router/src/index.ts');

const SCALE = 100_000_000n;
const TOKEN_A = '0x00';
const TOKEN_B = '0xBBBB';
const ALICE = 'pk-alice';
const BRIDGE = 'pk-bridge';
const CAROL = 'pk-carol';
const LP = {};

function mkChannel(id, from, to, tokenId) {
  return {
    channelId: id, tokenId,
    parties: [{ partyId: 'A', publicKeyDigest: from, addressIndex: 0 }, { partyId: 'B', publicKeyDigest: to, addressIndex: 0 }],
    balances: { A: 1000n * SCALE, B: 0n }, pendingHTLCs: [], totalValue: 1000n * SCALE,
    currentSequence: 0, status: 'active', localSigner: { publicKeyDigest: from },
  };
}

function setup() {
  const amountIn = 100n * SCALE;
  const amountOut = 150n * SCALE;
  const swap = {
    isSwap: true, channelId: 'c1', from: ALICE, to: CAROL, amount: amountIn, tokenId: TOKEN_A,
    tokenIn: TOKEN_A, tokenOut: TOKEN_B, amountIn, amountOut, rate: '1.5',
    inboundChannelId: 'c1', outboundChannelId: 'c2',
  };
  const pre = { channelId: 'c0', from: ALICE, to: BRIDGE, amount: amountIn, tokenId: TOKEN_A };
  const route = { hops: [pre, swap], swapHops: [swap], totalFees: 0n, tokenIn: TOKEN_A, tokenOut: TOKEN_B, estimatedBlocks: 4 };
  const channels = new Map([
    ['c0', mkChannel('c0', ALICE, BRIDGE, TOKEN_A)],
    ['c1', mkChannel('c1', ALICE, BRIDGE, TOKEN_A)],
    ['c2', mkChannel('c2', BRIDGE, CAROL, TOKEN_B)],
  ]);
  const lps = new Map([['c0', LP], ['c1', LP], ['c2', LP]]);
  return { route, channels, lps };
}

function ops(onLock) {
  return {
    async addHTLC(channel) { onLock(); return { channel: { ...channel, currentSequence: channel.currentSequence + 1 }, htlcId: 'h' }; },
    async fulfillHTLC(channel) { return { channel }; },
    async timeoutHTLC(channel) { return { channel }; },
  };
}

describe('AL-02 binding is additive', () => {
  it('refuses a binding that replaces an impossible requested output', async () => {
    const { route, channels, lps } = setup();
    let locks = 0;
    const request = buildPaymentRequest(200n * SCALE, TOKEN_B, 1000n, undefined, { maxInputAmount: 100n * SCALE });
    const result = await executeCrossTokenPayment(
      ops(() => { locks += 1; }), channels, route, request, lps, undefined,
      { payer: ALICE, recipient: CAROL, amount: 150n * SCALE, tokenId: TOKEN_B },
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_AMOUNT_MISMATCH');
    expect(locks).toBe(0);
  });
});
