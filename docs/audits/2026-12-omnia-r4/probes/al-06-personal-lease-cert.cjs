#!/usr/bin/env node
'use strict';
/** AL-06 — personal lease reservation must reject unverifiable certificates. */
const { runProbe } = require('./run-probe.cjs');
runProbe(__filename);
const { PersonalLeaseNodeProvider } = require('../../../../packages/wots-lease/src/stubs.ts');

const NODE_PUBKEY = 'aabbccddeeff0011223344556677889900aabbccddeeff0011223344556677889900';

describe('AL-06 personal lease certificate validation', () => {
  it('rejects a reservation whose certificate has no verifier', async () => {
    const now = Date.now();
    const body = {
      reservation: { reservationId: 'r1', indices: { addressIndex: 0, l1: 0, l2: 0 }, expiresAt: now + 60_000 },
      certificate: {
        reservationId: 'r1', treeId: 'wallet', indices: { addressIndex: 0, l1: 0, l2: 0 },
        issuedBy: NODE_PUBKEY, issuedAt: now, expiresAt: now + 60_000, signature: 'aabbcc',
      },
    };
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
    });
    const provider = new PersonalLeaseNodeProvider({ nodeUrl: 'http://localhost:1', nodePubkey: NODE_PUBKEY });
    await expect(provider.reserveKeyUse({ treeId: 'wallet' })).rejects.toThrow(/certificate/);
  });
});
