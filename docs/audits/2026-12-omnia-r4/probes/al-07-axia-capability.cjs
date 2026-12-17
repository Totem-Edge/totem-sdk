#!/usr/bin/env node
'use strict';
/** AL-07 — Axia providers must not advertise unsupported explicit-index support. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const { MemoryStore } = require('@totemsdk/storage');
const { AxiaLeaseProvider } = require('../../../../packages/wots-lease/src/axia.ts');
const { OmniaAxiaLeaseProvider } = require('../../../../packages/wots-lease/src/omnia-axia.ts');

describe('AL-07 Axia explicit-index capability', () => {
  it('omits reserveSpecificKeyUse when unsupported', () => {
    const axia = new AxiaLeaseProvider({
      apiUrl: 'http://localhost:1', apiKey: 'k', rootPublicKey: '0x' + 'ab'.repeat(32), storage: new MemoryStore(),
    });
    const omnia = new OmniaAxiaLeaseProvider({
      apiUrl: 'http://localhost:1', apiKey: 'k', rootPublicKey: '0x' + 'ab'.repeat(32), addressIndex: 0, storage: new MemoryStore(),
    });
    expect(typeof axia.reserveSpecificKeyUse).toBe('undefined');
    expect(typeof omnia.reserveSpecificKeyUse).toBe('undefined');
  });
});
