#!/usr/bin/env node
'use strict';
/**
 * R3-AUTH-3 — a forwarding instruction is honoured from an unsigned
 * STATE_UPDATE whose only identity is the relay's unauthenticated `from`
 * header, so a third party can make the wallet lock an outgoing HTLC.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Path (packages/omnia-relay/src/wallet-forwarding.ts):
 *   bindPeer      handles every STATE_UPDATE and reads payload.forward  :190-196
 *   isCounterparty compares peer.pubkey to the party's declared transport
 *                 key (or its publicKeyDigest)                          :152-170
 *   forwardIncoming -> addHTLC locks the outgoing HTLC                  :228-241
 *
 * Nothing in that path verifies that the STATE_UPDATE carries a
 * counterparty-signed state; `readForwardInstruction` only checks the shape of
 * `payload.forward` (:120-137). The "counterparty" test is a comparison against
 * `peer.pubkey`, which the relay transport sets from the frame's `env.from`
 * field with no authentication:
 *
 *   packages/omnia/src/relay.ts:286-296  senderPubkey = msg.env.from; a peer
 *                                        entry keyed by it is created and the
 *                                        frame is delivered on it.
 *   packages/omnia-relay/src/server.ts:69-78  any client may `sub` to any
 *                                        topic; `pub` forwards `env` verbatim.
 *
 * So `env.from` is a claim, and it is the same value as the channel's
 * `transportPubkey` (the relay topic key) — public to anyone who can compute
 * `peerTopic(pubkey)`. R2-RTR-2 moved the OMN-195 check from the channel key to
 * the transport key, but on the relay the transport key is not authenticated,
 * so the control is not a control.
 *
 * Concrete adversary: the relay sees a payment in flight on channel V-A (the
 * envelope codec is cleartext, so the hashlock is visible). A third party C
 * publishes a frame to V's topic with `from` = A's transport key, channelId = V
 * and A's channel, payload = { forward: { hashlock, envelope } } where the
 * envelope names C on another of V's channels. V peels it, locks an HTLC of
 * `next.amount` (up to the incoming amount) to C, burns a WOTS leaf and sends
 * the signed state update to C — on an instruction A never sent.
 *
 * EXPECTED ON FREEZE: fails (the outgoing channel gains a pending HTLC).
 * EXPECTED AFTER FIX: passes (a forward instruction that is not carried by a
 * counterparty-signed state is ignored before any signing).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/spl-3-unsigned-forward-instruction.cjs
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
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/wots-lease$': '<rootDir>/packages/wots-lease/src/index.ts',
      '^@totemsdk/txpow$': '<rootDir>/packages/txpow/src/index.ts',
      '^@totemsdk/tx-builder$': '<rootDir>/packages/tx-builder/src/index.ts',
      '^@totemsdk/omnia$': '<rootDir>/packages/omnia/src/index.ts',
      '^@totemsdk/omnia-router$': '<rootDir>/packages/omnia-router/src/index.ts',
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/snapshot$': '<rootDir>/packages/storage/src/snapshot.ts',
      '^@totemsdk/storage/(.*)$': '<rootDir>/packages/storage/src/$1',
      '^@totemsdk/storage/(.*)$': '<rootDir>/packages/storage/src/$1',
      '^@totemsdk/omnia-relay$': '<rootDir>/packages/omnia-relay/src/index.ts',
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

const { sha3_256, HTLCHelper } = require('@totemsdk/core');
const { DefaultEltooPaymentProgram, addHTLC } = require('@totemsdk/omnia');
const { createCleartextRoutingCodec } = require('@totemsdk/omnia-router');
const { createWalletForwarding } = require('../../../../packages/omnia-relay/src/wallet-forwarding.ts');
const { createDurableHtlcLinkJournal } = require('../../../../packages/omnia-relay/src/link-journal.ts');

const A = '0x' + 'aa'.repeat(32);          // the honest counterparty (remote)
const A_TRANSPORT = 'transport-key-of-A';   // A's relay/transport key: public, unauthenticated
const I = '0x' + '11'.repeat(32);          // the victim (local)
const C = '0x' + 'bb'.repeat(32);          // the attacker's channel key

function signer(pkd) {
  return { publicKeyDigest: pkd, sign: async (p) => sha3_256(p) };
}

function lease() {
  let c = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({ reservationId: `r-${++c}`, indices: { addressIndex: 0, l1: c, l2: 0 }, expiresAt: Date.now() + 3_600_000 })),
    commitKeyUse: async () => {},
    burnReservation: async () => {},
    getLocalWatermark: async (treeId) => ({ treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096 }),
    publishWatermark: async () => {},
    syncLeaseJournal: async () => ({ synced: true, conflicts: [] }),
    verifyLeaseCertificate: async () => true,
  };
}

function memoryJournal() {
  const values = new Map();
  const storage = {
    get: async (key) => (values.has(key) ? values.get(key) : null),
    set: async (key, value) => { values.set(key, value); },
    remove: async (key) => values.delete(key),
    clear: async () => { values.clear(); },
    keys: async () => [...values.keys()],
    has: async (key) => values.has(key),
  };
  return createDurableHtlcLinkJournal(storage);
}

let seq = 0;
function makeChannel(p1, p2, balances, transportOfP1) {
  const s = ++seq;
  return {
    channelId: '0xab' + s.toString(16).padStart(62, '0'),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    contestDelayBlocks: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'first', publicKeyDigest: p1, addressIndex: 0, ...(transportOfP1 ? { transportPubkey: transportOfP1 } : {}) },
      { partyId: 'second', publicKeyDigest: p2, addressIndex: 1 },
    ],
    balances,
    pendingHTLCs: [],
    currentSequence: 1,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('R3-AUTH-3 forward instruction is not authenticated', () => {
  it('ignores a forward instruction carried by an unsigned, spoofed STATE_UPDATE', async () => {
    const lp = lease();
    const sg = signer(I);
    // Incoming channel V<->A with a real, pending received HTLC (a payment in
    // flight that an observer of the relay can see, cleartext envelope).
    const inChannel = makeChannel(A, I, { first: 500n, second: 500n }, A_TRANSPORT);
    const { hash: hashlock } = HTLCHelper.generateSecret();
    const incoming = await addHTLC(
      inChannel,
      { amount: 100n, hashlock, timeoutBlock: 110n, direction: 'received', counterpartPublicKeyDigest: A },
      lp,
      sg,
    );
    // A second channel the victim has — the attacker is its counterparty.
    const outChannel = makeChannel(I, C, { first: 500n, second: 500n });

    const channels = new Map([
      [inChannel.channelId, incoming.channel],
      [outChannel.channelId, outChannel],
    ]);
    const peer = {
      // What a relay client controls: `env.from` (relay.ts:286-296).
      pubkey: A_TRANSPORT,
      sendMessage: jest.fn(async () => {}),
      onMessage: jest.fn(() => () => {}),
    };
    const listeners = [];
    peer.onMessage = (cb) => { listeners.push(cb); return () => {}; };
    const swarm = {
      advertise: jest.fn(),
      connectToPeer: jest.fn(async () => peer),
      listenForChannels: jest.fn(() => () => {}),
      broadcast: jest.fn(async () => {}),
      close: jest.fn(async () => {}),
    };

    const wallet = createWalletForwarding({
      channels,
      signer: sg,
      leaseProvider: lp,
      chainProvider: { getTip: async () => ({ block: 10n, hash: '0x0a' }) },
      swarm,
      linkJournal: memoryJournal(),
    });
    wallet.bindPeer(peer);

    // The attacker's envelope: peel to C on the victim's second channel.
    const codec = createCleartextRoutingCodec();
    const envelope = codec.build([{
      channelId: outChannel.channelId,
      from: I,
      to: C,
      amount: 90n,
      tokenId: '0x00',
      timeoutBlock: 100n,
    }]);

    // Signatures produced so far: only the incoming HTLC the fixture built.
    const reservationsBefore = lp.reserveKeyUse.mock.calls.length;

    // No signature, no partial state — only the forwarding instruction.
    for (const cb of listeners) {
      cb({
        type: 'STATE_UPDATE',
        channelId: inChannel.channelId,
        nonce: Date.now(),
        payload: { forward: { hashlock, envelope } },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 40));

    const locked = channels.get(outChannel.channelId).pendingHTLCs;
    console.log('outgoing pending HTLCs after a forged forward ->', locked.length);
    // Nothing was signed: the instruction is not bound to the counterparty.
    expect(locked).toHaveLength(0);
    // The wallet did not lease a WOTS leaf for an instruction no party signed.
    expect(lp.reserveKeyUse.mock.calls.length).toBe(reservationsBefore);
  });
});
