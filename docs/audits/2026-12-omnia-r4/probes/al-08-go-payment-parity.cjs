#!/usr/bin/env node
'use strict';
/** AL-08 — Go PaymentRequest must model every financial limit. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const fs = require('node:fs');
const path = require('node:path');

describe('AL-08 Go payment contract parity', () => {
  it('carries maxFee, maxInputAmount, and minAmountOut JSON fields', () => {
    const goDir = path.resolve(__dirname, '..', '..', '..', '..', 'packages', 'omnia-router', 'go');
    const types = fs.readFileSync(path.join(goDir, 'types.go'), 'utf8');
    expect(types).toMatch(/MaxFee\s+string\s+`json:"maxFee,omitempty"`/);
    expect(types).toMatch(/MaxInputAmount\s+string\s+`json:"maxInputAmount,omitempty"`/);
    expect(types).toMatch(/MinAmountOut\s+string\s+`json:"minAmountOut,omitempty"`/);
  });
});
