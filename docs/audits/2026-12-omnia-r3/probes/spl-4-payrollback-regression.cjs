#!/usr/bin/env node
'use strict';
/**
 * R3-AUTH-4 — the ACK-timeout rollback writes back a *stale* channel snapshot,
 * so a delayed ACK regresses the sequence past an update that was signed and
 * seals the channel at a sequence the next update can never use.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Path: packages/omnia/src/relay-client.ts (the wallet/relay `pay` this package
 * composes — packages/omnia-relay/src/client.ts:472 returns `...base`, so
 * `client.pay()` is exactly this function).
 *
 *   pay()                                   :212-313
 *     channels.set(channelId, result.channel)      // optimistic  :236
 *     ... wait for the peer ACK
 *     channels.set(channelId, advancePastFailedUpdate(channel, ...))  :277 / :297
 *
 *   advancePastFailedUpdate(channel, signedSequence)                  :103-110
 *     currentSequence: Math.max(channel.currentSequence, signedSequence),
 *     ...channel            // `channel` is the snapshot read BEFORE the await
 *
 * R2-SIGN-2 made the rollback keep the signed sequence so the sealed watermark
 * is not re-used with a different payload. But the helper applies Math.max to
 * the *pre-update snapshot*, not to the live map entry: a concurrent update that
 * advanced the channel while this pay was waiting for its ACK is overwritten by
 * an object whose currentSequence is older. The map moves backwards; the
 * module-level watermark does not.
 *
 * Concrete adversary: the peer withholds the ACK for payment A (delayed ACKs
 * are explicitly in the threat model). The wallet starts payment B, which
 * reads the optimistic state, signs sequence N+1 and (here) fails to merge its
 * co-signature. When A's 30 s timeout finally fires, the rollback rewrites the
 * channel to sequence N while sequence N+1/N+2 were signed. Every later
 * updateState then proposes a sequence the watermark already holds with a
 * different payload and is refused with DoubleSignError — the channel can never
 * sign again in this process (payments, HTLCs, settlement).
 *
 * EXPECTED ON FREEZE: fails (the channel's currentSequence goes backwards and
 * the next update is refused as a double sign at the sealed sequence).
 * EXPECTED AFTER FIX: passes (the rollback takes the max against the live entry,
 * so the channel keeps the highest signed sequence and the next update signs a
 * fresh one).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/spl-4-payrollback-regression.cjs
 */

const path = require('node:path');

if (!process.env.JEST_WORKER_ID) {
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const config = {
    rootDir: root,
    testEnvironment: 'node',
    testMatch: [path.resolve(__filename)],
    moduleFileExtensions: ['ts', 'js', 'cjs', 'mjs'],
    modulePathIgnorePatterns: ['<rootDir>/packages/.*/dist/'],
    transform: {
      '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, target: 'ES2022', lib: ['ES2022', 'DOM'] } }],
      '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true } }],
    },
    moduleNameMapper: {
      '^@totemsdk/omnia/relay$': '<rootDir>/packages/omnia/src/relay-client.ts',
      '^@totemsdk/omnia$': '<rootDir>/packages/omnia/src/index.ts',
      '^@totemsdk/omnia-splice$': '<rootDir>/packages/omnia-splice/src/index.ts',
      '^@totemsdk/omnia-factory$': '<rootDir>/packages/omnia-factory/src/index.ts',
      '^@totemsdk/omnia-router$': '<rootDir>/packages/omnia-router/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/wots-lease$': '<rootDir>/packages/wots-lease/src/index.ts',
      '^@totemsdk/txpow$': '<rootDir>/packages/txpow/src/index.ts',
      '^@totemsdk/tx-builder$': '<rootDir>/packages/tx-builder/src/index.ts',
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
      '^@totemsdk/lookup-protocol$': '<rootDir>/packages/lookup-protocol/src/index.ts',
      '^@totemsdk/stream-transport$': '<rootDir>/packages/stream-transport/src/index.ts',
      '^@totemsdk/pubsub-transport$': '<rootDir>/packages/pubsub-transport/src/index.ts',
      '^@totemsdk/root-identity$': '<rootDir>/packages/root-identity/src/index.ts',
      '^@totemsdk/identity$': '<rootDir>/packages/identity/src/index.ts',
      '^@totemsdk/proof$': '<rootDir>/packages/proof/src/index.ts',
      '^@totemsdk/manifest$': '<rootDir>/packages/manifest/src/index.ts',
      '^@totemsdk/kissvm$': '<rootDir>/packages/kissvm/src/index.ts',
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/(.*)$': '<rootDir>/packages/storage/src/$1',
      '^(\\.{1,2}/.*)\\.js$': '$1',
    },
  };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand'], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

const { createOmniaRelayClient } = require('../../../../packages/omnia-relay/src/client.ts');
const { updateState } = require('../../../../packages/omnia/src/channel.ts');
const { _resetChannelWatermarks, setSigningJournal } = require('../../../../packages/omnia/src/guards.ts');

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';

const alice = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

function liveChannel() {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [alice, bob],
    balances: { alice: 600n, bob: 400n },
    openingBalances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 1,
    onChainSequence: 1,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
  };
}

function leasePort() {
  let counter = 0;
  return {
    reserveKeyUse: async () => {
      counter += 1;
      return {
        reservationId: `res-${counter}`,
        indices: { addressIndex: 0, l1: 0, l2: counter % 64 },
        expiresAt: Date.now() + 60_000,
      };
    },
    commitKeyUse: async () => {},
    burnReservation: async () => {},
    releaseReservation: async () => {},
  };
}

function localSigner() {
  return {
    publicKeyDigest: ALICE_PKD,
    sign: async () => {
      const signature = new Uint8Array(1088);
      signature[0] = 1;
      return signature;
    },
  };
}

/**
 * A peer that delivers the wallet's STATE_UPDATE to the listening `pay` call.
 * `ackFor` decides whether a given update is answered; the answer's signature is
 * never valid WOTS material, so the merge fails and `pay` takes its rollback.
 */
function peerHarness(ackFor) {
  const listeners = [];
  const sent = [];
  const peer = {
    pubkey: BOB_PKD,
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type !== 'STATE_UPDATE') return;
      if (!ackFor(msg)) return;
      const reply = {
        type: 'ACK',
        channelId: msg.channelId,
        nonce: msg.nonce,
        payload: {
          partialState: {
            signatures: { bob: new Uint8Array([7, 7, 7]) },
            signingIndices: { bob: { addressIndex: 1, l1: 0, l2: 1 } },
            closePackage: {},
          },
        },
      };
      for (const cb of [...listeners]) cb(reply);
    },
    onMessage: (cb) => { listeners.push(cb); return () => {}; },
  };
  const swarm = {
    advertise: () => {},
    connectToPeer: async () => peer,
    listenForChannels: () => () => {},
    broadcast: async () => {},
    close: async () => {},
  };
  return { peer, swarm, sent };
}

describe('R3-AUTH-4 delayed ACK rollback regresses the signed sequence', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
    setSigningJournal(undefined);
  });

  afterEach(() => {
    _resetChannelWatermarks();
    setSigningJournal(undefined);
    jest.useRealTimers();
  });

  it('does not move the channel behind a sequence that was already signed', async () => {
    const channel = liveChannel();
    const channelId = channel.channelId;
    const channels = new Map([[channelId, channel]]);
    const leaseProvider = leasePort();
    const signer = localSigner();

    // Payment A: no ACK at all. Payment B: answered with an unusable signature.
    let updates = 0;
    const { peer, swarm } = peerHarness(() => {
      updates += 1;
      return updates >= 2;
    });

    const client = createOmniaRelayClient({
      swarm,
      channels,
      localParticipant: alice,
      signer,
      leaseProvider,
      chainProvider: {},
      autoAccept: false,
    });

    jest.useFakeTimers();

    // let A reach the wire (the optimistic channel is already in the map)
    let resolveFirstSent;
    const firstSent = new Promise((resolve) => { resolveFirstSent = resolve; });
    const realSend = peer.sendMessage;
    let stateUpdatesSent = 0;
    peer.sendMessage = async (msg) => {
      if (msg.type === 'STATE_UPDATE') stateUpdatesSent += 1;
      const mine = stateUpdatesSent;
      await realSend(msg);
      if (mine === 1) resolveFirstSent();
    };

    const a = client.pay({ channelId, amount: '100' });
    await firstSent;
    expect(channels.get(channelId).currentSequence).toBe(2);

    // `pay` correlates the ACK by `Date.now()`. Move the clock one tick so the
    // two payments cannot share a nonce (with frozen time they would).
    await jest.advanceTimersByTimeAsync(1);

    // Payment B runs while A waits for its ACK: it reads the optimistic seq 2,
    // signs seq 3, then fails to merge the co-signature and rolls back to 3.
    const b = await client.pay({ channelId, amount: '200' });
    expect(b.success).toBe(false);
    expect(b.errorCode).toBe('PEER_NOT_COSIGNED');
    const afterB = channels.get(channelId).currentSequence;
    console.log('after the concurrent payment rolled back -> seq', afterB);

    // A's 30 s co-sign timeout fires last. The rollback uses the snapshot A read
    // before its await (seq 1) and rewrites the live entry.
    await jest.advanceTimersByTimeAsync(30_000);
    const aResult = await a;
    expect(aResult.success).toBe(false);

    const afterA = channels.get(channelId);
    console.log('after the delayed ACK rollback -> seq', afterA.currentSequence,
      'balances', afterA.balances);

    // What the regression costs: the next update proposes a sequence the
    // module-level watermark already holds with a different payload.
    let nextError;
    try {
      await updateState(
        afterA,
        { newBalances: { alice: 450n, bob: 550n } },
        leaseProvider,
        signer,
      );
    } catch (error) {
      nextError = error;
    }
    console.log('next update after the regression ->', nextError ? String(nextError) : 'signed');

    // The channel must never move behind a sequence this process signed.
    expect(afterA.currentSequence).toBeGreaterThanOrEqual(afterB);
    // ... and it must still be able to sign a fresh state.
    expect(nextError).toBeUndefined();

    await client.close();
  });
});
