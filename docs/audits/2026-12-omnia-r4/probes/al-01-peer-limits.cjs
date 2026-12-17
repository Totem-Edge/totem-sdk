#!/usr/bin/env node
'use strict';
/** AL-01 — host payMultiHop must propagate maxInputAmount/minAmountOut/maxFee. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const { createHostMethods } = require('../../../../packages/omnia-host/src/api/methods.ts');

const LOCAL = '0x' + 'AA'.repeat(32);
const REMOTE = '0x' + 'BB'.repeat(32);

function harness() {
  const records = new Map();
  const context = {
    channels: new Map([['c1', {}], ['c2', {}]]),
    routing: { getRoute: jest.fn() },
    operations: {
      get: (id) => records.get(id),
      create: (id, request) => { const r = { operationId: id, status: 'pending', request }; records.set(id, r); return r; },
      transition: (id, _from, to) => { const r = records.get(id); r.status = to; return r; },
      listByStatus: () => [],
    },
    signer: { publicKeyDigest: LOCAL, sign: jest.fn() },
    leaseProvider: { reserveKeyUse: jest.fn(), commitKeyUse: jest.fn(), burnReservation: jest.fn() },
    chainProvider: { broadcastTxPoW: jest.fn() },
    localParticipant: { partyId: 'alice', publicKeyDigest: LOCAL, addressIndex: 0 },
  };
  return createHostMethods(context);
}

const route = {
  tokenIn: '0x00', tokenOut: '0xBBBB', totalFees: '0', estimatedBlocks: 2,
  hops: [{
    channelId: 'c1', isSwap: true, from: 'alice', to: REMOTE, amount: '1', tokenId: '0x00',
    tokenIn: '0x00', tokenOut: '0xBBBB', amountIn: '1', amountOut: '1.5', rate: '1.5',
    inboundChannelId: 'c1', outboundChannelId: 'c2',
  }],
};

describe('AL-01 host propagates payer limits', () => {
  it('rejects an input cap below the route swap input', async () => {
    const pay = harness().get('omnia/payMultiHop');
    const result = await pay({
      operationId: 'al-01', route, hashlock: '0x' + '11'.repeat(32), preimage: '0x' + '22'.repeat(32),
      amount: '1', tokenId: '0x00', expiryBlock: '1000', maxInputAmount: '0.5',
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/maxInputAmount/);
  });
});
