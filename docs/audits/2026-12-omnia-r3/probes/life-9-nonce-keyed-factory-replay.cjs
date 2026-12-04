#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-9 — factory/VC proposal idempotency is keyed by the peer-chosen
 * nonce, so a re-delivered proposal with a new nonce is signed again and burns
 * another WOTS leaf.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:856   const key = factoryReplies.key(peerCacheId(peer), msg.type, msg.channelId, msg.nonce)
 *   lifecycle.ts:1294  const key = vcReplies.key(peerCacheId(peer), msg.type, msg.channelId, msg.nonce, payload.kind)
 *   reply-cache.ts:48  key = [peer, type, kind, channelId, nonce].join(':')
 *
 * The nonce is a field of the inbound message; a peer that resends the same
 * FACTORY_CLOSE_PROPOSAL with nonce+1 is a cache miss. Nothing downstream
 * remembers that this exact factory settlement was already signed (contrast
 * FACTORY_FUNDING_REQUEST, which is guarded by `factoryFundingSignatures`
 * keyed by the funding digest, lifecycle.ts:864).
 *
 * The settlement draft the host signs is rebuilt from its own factory, so the
 * second signature covers the same bytes at the same factory sequence. It is
 * not a different close — it is a duplicate signature bought with one integer.
 * `signFactorySettlement` reserves a fresh leaf on every call
 * (omnia-factory/src/settlement.ts:127), and the host runs on a single global
 * leaf cursor for its one physical tree (signing.ts:250-275), so a peer can
 * spend the host's whole signing capacity with a loop over `nonce`.
 *
 * Adversary: any peer that is admitted to a factory this host participates in
 * resends the same FACTORY_CLOSE_PROPOSAL 1024 times with increasing nonces.
 * Each pass signs, until reservation fails — after which the host can no longer
 * co-sign a state update, settle a channel or close a factory: settlement is
 * blocked and value is stranded until the operator re-provisions the tree.
 *
 * EXPECTED ON FREEZE: fails (two deliveries, one settlement, two signatures).
 * EXPECTED AFTER FIX: passes (the second delivery is answered from a guard
 * keyed by the factory id + settlement digest, not by the nonce).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-9-nonce-keyed-factory-replay.cjs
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

// The real signFactorySettlement reserves a leaf on every call; stub it so the
// probe can count settlements without slowing down, and keep everything else.
jest.mock('@totemsdk/omnia-factory', () => {
  const actual = jest.requireActual('@totemsdk/omnia-factory');
  const DRAFT = {
    settlementDraft: { kind: 'settlement', factoryId: 'factory-under-test' },
    settlementTxHex: '0xdead',
    txDigest: new Uint8Array(32).fill(1),
  };
  const signFactorySettlement = jest.fn(async () => ({
    partyId: 'alice',
    signature: new Uint8Array(64).fill(7),
    reservationId: 'res-1',
  }));
  return {
    ...actual,
    __DRAFT: DRAFT,
    buildFactorySettlement: jest.fn(() => DRAFT),
    signFactorySettlement,
  };
});

const os = require('node:os');
const factorySdk = require('@totemsdk/omnia-factory');
const { loadConfigFromEnv } = require('../../../../packages/omnia-host/src/config.ts');
const { createHostSigning } = require('../../../../packages/omnia-host/src/signing.ts');
const { createOmniaHost } = require('../../../../packages/omnia-host/src/lifecycle.ts');

jest.setTimeout(120_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const FACTORY_ID = 'factory-under-test';
const ALICE = '0x' + 'aa'.repeat(32);
const BOB = '0x' + 'bb'.repeat(32);

function fakeChainAdapter() {
  return {
    getCoins: async () => [],
    getCoin: async () => null,
    getProof: async () => null,
    getTip: async () => ({ block: 1 }),
    getToken: async () => null,
    broadcastTxPoW: async () => ({ success: true, txpowid: '00' }),
    subscribe: () => () => {},
    close: () => {},
  };
}

function closeProposal(nonce, channelId) {
  return {
    type: 'FACTORY_CLOSE_PROPOSAL',
    channelId,
    nonce,
    payload: {
      factoryId: FACTORY_ID,
      draft: {
        settlementDraft: factorySdk.__DRAFT.settlementDraft,
        settlementTxHex: factorySdk.__DRAFT.settlementTxHex,
        txDigest: factorySdk.__DRAFT.txDigest,
      },
    },
  };
}

describe('R3-HOST-9 a re-delivered factory close is signed again for a new nonce', () => {
  it('signs one factory settlement exactly once no matter which nonce it arrives with', async () => {
    const dbPath = path.join(os.tmpdir(), `omnia-r3-host9-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));

    const factory = {
      factoryId: FACTORY_ID,
      status: 'active',
      participants: [
        { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: BOB, addressIndex: 1 },
      ],
      allocations: { alice: 600n, bob: 400n },
      totalValue: 1000n,
      tokenId: '0x00',
      tokenScale: 0,
      virtualChannels: [],
      currentSequence: 3,
      stateLog: [],
    };

    let listener;
    const swarm = {
      advertise() {},
      connectToPeer() { throw new Error('no peers in this probe'); },
      listenForChannels: (cb) => { listener = cb; return () => {}; },
      broadcast() {},
      close: async () => undefined,
    };
    const sent = [];
    const peer = {
      pubkey: BOB,
      channelId: FACTORY_ID,
      sendMessage: async (msg) => { sent.push(msg); },
      onMessage: () => () => {},
      onReconnected: () => () => {},
      disconnect() {},
      isConnected: () => true,
    };
    const leaseProvider = {
      reserveKeyUse: jest.fn(async () => ({ reservationId: 'res', indices: { addressIndex: 0, l1: 0, l2: 0 } })),
      commitKeyUse: jest.fn(async () => undefined),
      burnReservation: jest.fn(async () => undefined),
    };

    const host = createOmniaHost(
      loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }),
      {
        swarm,
        chainAdapter: fakeChainAdapter(),
        channelStore: new Map(),
        factories: new Map([[FACTORY_ID, factory]]),
        factoryBundles: { alice: { signer: signing.signer, leaseProvider } },
        localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
        factoryAuthorization: async () => undefined,
        operationStore: { close() {} },
        controlServer: { listen: async () => undefined, close: async () => undefined },
        signer: signing.signer,
        leaseProvider: signing.leaseProvider,
      },
    );

    try {
      await host.start();
      expect(typeof listener).toBe('function');

      // The same close proposal, delivered twice, differing only in `nonce`.
      listener(peer, closeProposal(1, FACTORY_ID));
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 2));
      listener(peer, closeProposal(2, FACTORY_ID));
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 2));

      const settlementsSigned = factorySdk.signFactorySettlement.mock.calls.length;
      console.log('settlement signatures produced for one factory close:', settlementsSigned);
      console.log('replies sent:', JSON.stringify(sent.map((m) => m.type)));
      // EXPECTED AFTER FIX: one settlement, one signature.
      expect({ signaturesForOneFactorySettlement: settlementsSigned })
        .toEqual({ signaturesForOneFactorySettlement: 1 });
    } finally {
      await host.close();
    }
  });
});
