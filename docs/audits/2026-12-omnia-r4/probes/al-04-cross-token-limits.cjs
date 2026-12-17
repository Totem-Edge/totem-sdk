#!/usr/bin/env node
'use strict';
/** AL-04 — cross-token request builder and payer limit attachment preserve limits. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const {
  buildCrossTokenRequest,
  attachPaymentLimits,
} = require('../../../../packages/omnia-router/src/index.ts');

describe('AL-04 cross-token request limits', () => {
  it('carries and attaches payer limits without changing invoice terms', () => {
    const invoice = buildCrossTokenRequest(150n, '0xBBBB', 1000n, 'invoice', {
      minAmountOut: 150n,
    });
    expect(invoice.minAmountOut).toBe(150n);
    const request = attachPaymentLimits(invoice, { maxInputAmount: 100n });
    expect(request.maxInputAmount).toBe(100n);
    expect(request.amount).toBe(150n);
  });
});
