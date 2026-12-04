#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-8 — an inbound SETTLEMENT_PROPOSAL is applied without binding the
 * sending peer to a party of the channel it names.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:1410-1452   createOmniaIntegration(...) is given no guard that
 *                            could bind `peer.pubkey` (only withChannelLock).
 *   omnia/integration.ts:1017-1085  _handleSettlementProposal: `store.get(msg.channelId)`
 *                            → `signSettlementRequest` / `proposeSettlement`.
 *                            No `peer.pubkey` is compared with `channel.parties`.
 *   cf. lifecycle.ts:685      SPLICE_PROPOSAL *does* call isChannelPeer(...)
 *   cf. lifecycle.ts:862      FACTORY_FUNDING_REQUEST *does* bind the digest to a
 *                            participant of an accepted factory.
 *
 * A connected peer that is not a party of the channel (it may hold no channel
 * at all) sends SETTLEMENT_PROPOSAL{signRequest:true} naming any channel id in
 * the host's store, with the canonical settlement rebuilt from public channel
 * terms. The host validates the draft against its own channel, then signs with
 * its channel key and ACKs the signature and partial state back to that peer.
 * Every other inbound mutation path (`SPLICE_PROPOSAL`, `CHANNEL_PROPOSAL`,
 * `FACTORY_FUNDING_REQUEST`, route announcements) is bound; this one is an
 * unauthenticated signing oracle on a channel the sender is not in.
 *
 * Adversary: any peer the transport admits (relay, DHT, hub, a second dapp
 * connection) obtains this host's WOTS co-signature over the cooperative
 * settlement of a channel it is not party to, together with the partial state,
 * and can do so for every channel the host holds. Two-party eltoo settlement
 * needs both signatures, so the stranger cannot close alone — but the host
 * signs a settlement for a relationship it cannot authenticate, and the
 * bearer signature is disclosed to whoever asked.
 *
 * EXPECTED ON FREEZE: fails (the stranger receives a signature).
 * EXPECTED AFTER FIX: passes (a non-party gets an ERROR and no signature).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-8-settlement-no-peer-binding.cjs
 */

const path = require('node:path');

if (!process.env.JEST_WORKER_ID) {
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const base = require(path.join(root, 'tests', 'jest', 'omnia-host.cjs'));
  const config = {
    ...base,
    rootDir: root,
    testMatch: [path.resolve(__filename)],
    moduleFileExtensions: ['ts', 'js', 'cjs'],
  };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand'], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

const os = require('node:os');
const { DefaultEltooPaymentProgram, buildSettlementSigningRequest } = require('@totemsdk/omnia');
const { loadConfigFromEnv } = require('../../../../packages/omnia-host/src/config.ts');
const { createHostSigning } = require('../../../../packages/omnia-host/src/signing.ts');
const { createOmniaHost } = require('../../../../packages/omnia-host/src/lifecycle.ts');

jest.setTimeout(120_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const BOB_DIGEST = '0x' + 'cd'.repeat(32);

function channelFor(signing) {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0, settlementAddress: '0x' + '44'.repeat(32) },
      { partyId: 'bob', publicKeyDigest: BOB_DIGEST, addressIndex: 1, settlementAddress: '0x' + '55'.repeat(32) },
    ],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 1,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function fakeChainAdapter() {
  return {
    getCoins: async () => [],
    getCoin: async () => null,
    getProof: async () => null,
    getTip: async () => ({ block: 1 }),
    getToken: async () => null,
    broadcastTxPoW: async () => ({ success: true, txpowid: '00' }),
    exportCoin: async () => ({ data: '00' }),
    subscribe: () => () => {},
    close: () => {},
  };
}

describe('R3-HOST-8 settlement co-signing is not bound to the sending peer', () => {
  it('does not disclose a channel settlement signature to a peer that is not a party', async () => {
    const dbPath = path.join(os.tmpdir(), `omnia-r3-host8-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));
    const channel = channelFor(signing);
    const request = buildSettlementSigningRequest(channel);

    let listener;
    const swarm = {
      advertise() {},
      connectToPeer() { throw new Error('no peers in this probe'); },
      listenForChannels: (cb) => { listener = cb; return () => {}; },
      broadcast() {},
      close: async () => undefined,
    };
    const sent = [];
    const stranger = {
      pubkey: '0x' + '99'.repeat(32),
      channelId: channel.channelId,
      sendMessage: async (msg) => { sent.push(msg); },
      onMessage: () => () => {},
      onReconnected: () => () => {},
      disconnect() {},
      isConnected: () => true,
    };

    const host = createOmniaHost(
      loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }),
      {
        swarm,
        chainAdapter: fakeChainAdapter(),
        channelStore: new Map([[channel.channelId, channel]]),
        operationStore: { close() {} },
        controlServer: { listen: async () => undefined, close: async () => undefined },
        signer: signing.signer,
        leaseProvider: signing.leaseProvider,
        localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      },
    );

    try {
      await host.start();
      expect(typeof listener).toBe('function');

      listener(stranger, {
        type: 'SETTLEMENT_PROPOSAL',
        channelId: channel.channelId,
        nonce: 1,
        payload: {
          signRequest: true,
          channelId: request.channelId,
          sequence: request.sequence,
          settlementTxHex: request.settlementTxHex,
          digestHex: request.digestHex,
          partyAddresses: request.partyAddresses,
        },
      });
      // Give the handler time to sign/ACK.
      for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 5));

      const ack = sent.find((m) => m.type === 'ACK' && m.payload && m.payload.signature);
      console.log('replies sent to the non-party peer:', JSON.stringify(sent.map((m) => m.type)));
      console.log('signature disclosed to the non-party peer:', Boolean(ack));
      // EXPECTED AFTER FIX: only the channel counterparty may obtain the
      // co-signature; a stranger receives an ERROR and no signature.
      expect({ signatureDisclosedToNonParty: Boolean(ack) })
        .toEqual({ signatureDisclosedToNonParty: false });
    } finally {
      await host.close();
    }
  });
});
