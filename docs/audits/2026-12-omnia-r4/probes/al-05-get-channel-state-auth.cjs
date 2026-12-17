#!/usr/bin/env node
'use strict';
/** AL-05 — state-mutating getChannelState must not be classified read-only. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const { READ_ONLY_METHODS, requiresHostAuth } = require('../../../../packages/omnia-host/src/api/methods.ts');

describe('AL-05 getChannelState auth boundary', () => {
  it('requires authentication for both getChannelState aliases', () => {
    expect(requiresHostAuth('omnia/getChannelState')).toBe(true);
    expect(requiresHostAuth('totem_omniaGetChannelState')).toBe(true);
    expect(READ_ONLY_METHODS.has('omnia/getChannelState')).toBe(false);
    expect(READ_ONLY_METHODS.has('totem_omniaGetChannelState')).toBe(false);
  });
});
