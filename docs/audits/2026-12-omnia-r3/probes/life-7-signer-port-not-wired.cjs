#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-7 — the configured SignerPort is wired to the RPC methods but not to
 * the peer message handlers, so every peer-driven co-signature bypasses the
 * custody/policy gate.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:1554        createHostMethods({ ..., signerPort: dependencies.signerPort })
 *   lifecycle.ts:1410-1452   createOmniaIntegration(swarm, store, { signer, leaseProvider, ... })
 *                            — no `signerPort` key
 *   omnia/integration.ts:1130, 815   signSettlementRequest(..., config.signerPort)
 *                                    signState(..., config.signerPort)
 *   omnia/sign.ts:69-71      `if (!signerPort) return options.signer.sign(...)`
 *
 * `signDigestWithCustody` exists precisely so a hosted wallet's policy engine
 * sees every chain signature (R2-SET-8). On the default host path the peer
 * branch never supplies the port, so the raw ChannelSigner signs whatever the
 * peer asked for, and the omission is invisible: nothing logs, nothing fails.
 *
 * Adversary: an operator runs a hosted-custody host with a policy SignerPort
 * that refuses (no disclosure / over the limit). A peer sends
 * SETTLEMENT_PROPOSAL{signRequest:true} with the canonical settlement for the
 * channel; the host signs with the raw key and ACKs the signature back.
 *
 * EXPECTED ON FREEZE: fails (a signature is produced although the only
 * configured signer port refuses every request).
 * EXPECTED AFTER FIX: passes (lifecycle passes `signerPort` into
 * createOmniaIntegration, so the refusal is what the peer receives).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-7-signer-port-not-wired.cjs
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

describe('R3-HOST-7 the host SignerPort is not consulted for peer co-signing', () => {
  it('refuses to co-sign a settlement when the configured signer port refuses', async () => {
    const dbPath = path.join(os.tmpdir(), `omnia-r3-host7-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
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

    // The only signer port this deployment configured: it refuses everything.
    const refusals = [];
    const denyPort = {
      publicKeyDigest: signing.publicKeyDigest,
      async sign(req) {
        refusals.push(req);
        throw new Error('policy: peer-initiated settlement is not disclosed/approved');
      },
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
        signerPort: denyPort,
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
      console.log('signer-port refusals:', refusals.length);
      console.log('replies sent to the peer:', JSON.stringify(sent.map((m) => m.type)));
      // EXPECTED AFTER FIX: the denial reached the peer, so the host produced no
      // signature and the configured port was consulted exactly once.
      expect({
        coSignedDespitePolicyRefusal: Boolean(ack),
        signerPortCalls: refusals.length,
      }).toEqual({ coSignedDespitePolicyRefusal: false, signerPortCalls: 1 });
    } finally {
      await host.close();
    }
  });
});
