#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-10 — the factory-mutation lock key is taken from the peer's
 * `channelId`, not from the factory the handler mutates, so messages for one
 * factory do not serialise.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:843   onFactoryMessage = (peer, msg) => withChannelLock(`factory:${channelLockKey(msg)}`, ...)
 *   channel-lock.ts:54 channelLockKey(msg) = msg.channelId ?? payload.channelId ?? ...
 *   lifecycle.ts:957-990  the handler then mutates the factory named by
 *                      payload.factoryId: closeSettlements.set, signFactorySettlement,
 *                      factories.set.
 *   lifecycle.ts:1239-1243 onVcMessage locks `factory:<payload.factoryId>`.
 *   methods.ts:2621, 5142, 5215  the RPC factory paths lock `factory:<factoryId>`.
 *
 * One record, three different lock keys for the same factory: whichever key the
 * *peer* puts in `channelId` decides which critical section the handler joins.
 * Two FACTORY_CLOSE_PROPOSAL messages for factory F with channelId "a" and "b"
 * therefore run at the same time, each rebuilding the same settlement from the
 * same factory object and each spending a WOTS leaf; a peer message for F never
 * excludes a concurrent RPC close/open of F either, so the `factories.set`
 * calls in FACTORY_FINALIZED / VC_FINALIZED can overwrite each other's read of
 * `known` (a lost update on funding refs, allocations and the VC set).
 *
 * Adversary: a factory participant (or any peer that reaches the handler)
 * labels its close proposal with a channelId of its choosing, races a second
 * delivery of it, and gets two signatures for one factory settlement while the
 * host believes the factory write path is serialised.
 *
 * EXPECTED ON FREEZE: fails (two handler bodies are inside the critical section
 * at once for one factory).
 * EXPECTED AFTER FIX: passes (the lock key is `factory:<payload.factoryId>`, so
 * the second delivery waits and observes a single critical section).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-10-factory-lock-key-peer-chosen.cjs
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

describe('R3-HOST-10 one factory is not one critical section', () => {
  it('serialises two close proposals for the same factory that name different channelIds', async () => {
    const dbPath = path.join(os.tmpdir(), `omnia-r3-host10-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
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

    // Observe how many handler bodies are inside the factory decision at once.
    let inFlight = 0;
    let maxInFlight = 0;
    const authorize = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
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
        factoryAuthorization: authorize,
        operationStore: { close() {} },
        controlServer: { listen: async () => undefined, close: async () => undefined },
        signer: signing.signer,
        leaseProvider: signing.leaseProvider,
      },
    );

    try {
      await host.start();
      expect(typeof listener).toBe('function');

      // One factory settlement, delivered twice, same nonce, peer-chosen
      // channelId values that are not the factory id.
      listener(peer, closeProposal(1, 'peer-chosen-a'));
      listener(peer, closeProposal(1, 'peer-chosen-b'));
      for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 5));

      console.log('max handler bodies inside one factory at once:', maxInFlight);
      console.log('settlement signatures produced:', factorySdk.signFactorySettlement.mock.calls.length);
      console.log('replies sent:', JSON.stringify(sent.map((m) => m.type)));
      // EXPECTED AFTER FIX: one critical section at a time.
      expect({ maxConcurrentFactoryDecisions: maxInFlight })
        .toEqual({ maxConcurrentFactoryDecisions: 1 });
    } finally {
      await host.close();
    }
  });
});
