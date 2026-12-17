#!/usr/bin/env node
'use strict';
/** AL-03 — historical six-argument buildPaymentRequest must retain maxInputAmount. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const { buildPaymentRequest } = require('../../../../packages/omnia-router/src/request.ts');

describe('AL-03 six-argument request cap', () => {
  it('keeps both historical financial caps', () => {
    const request = buildPaymentRequest(100n, '0x00', 1000n, 'memo', 7n, 55n);
    expect(request.maxFee).toBe(7n);
    expect(request.maxInputAmount).toBe(55n);
  });
});
