#!/usr/bin/env node
'use strict';
/**
 * R3-AUTH-1 — the acceptor's reservation TTL releases the CONC-9 in-flight entry
 * but never releases the channel, so one accepted proposal parks the channel
 * `quiesced` forever.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Path (packages/omnia-splice/src/coordination.ts):
 *   handleProposalOnce  quiesces + signs the acceptance, records it, sets
 *                       pendingAcceptances, arms the burn timer      :454-509
 *   burnPending         at TTL: deletes the in-memory attempt and burns the
 *                       WOTS reservation — the channel is NOT restored :297-308
 *   handleFinalized     after the burn the expectation is gone, so a late
 *                       SPLICE_FINALIZED throws instead of adopting   :730-736
 *
 * `burnPending` is the terminal path for an attempt the peer never finalized.
 * The reservation is burned, so the acceptance can never be committed, and the
 * channel is left with status 'quiesced'. Nothing in the module ever moves it
 * back: `restoreChannel` exists but is only called on the two pre-record
 * failure paths (:461, :485), and no restart path re-reads the reservation
 * expiry (the timer is in-memory and unref'd, :315-321).
 *
 * A quiesced channel cannot sign any further state: updateState requires
 * 'active' (packages/omnia/src/channel.ts:836), addHTLC the same
 * (htlc.ts:232), a cooperative settlement requires ['active',
 * 'closing_mutual'] (settlement.ts:332), and quiesceChannel requires 'active'
 * (quiesce.ts:66) so the channel cannot even be re-quiesced into a fresh
 * attempt.
 *
 * Concrete adversary: the peer sends one proposal that does not reduce the
 * local balance (auto-accepted, no approval prompt), receives the acceptance,
 * and stays silent. At the acceptor's TTL the channel is dead for payments and
 * settlement — permanently, and a restart does not help because the timer is
 * gone too.
 *
 * EXPECTED ON FREEZE: fails (the channel is still 'quiesced' after the burn and
 * rejects a state update).
 * EXPECTED AFTER FIX: passes (burning an abandoned acceptance re-opens the
 * channel on its signed quiesce state, like the R2-SPL-9 rollback).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/spl-1-ttl-burn-strands-channel.cjs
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
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/snapshot$': '<rootDir>/packages/storage/src/snapshot.ts',
      '^@totemsdk/storage/(.*)$': '<rootDir>/packages/storage/src/$1',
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

const { sha3_256 } = require('@totemsdk/core');
const {
  _resetChannelWatermarks,
  createOmniaCoordination,
  updateState,
  DefaultEltooPaymentProgram,
} = require('@totemsdk/omnia');
const { createSpliceCoordination } = require('../../../../packages/omnia-splice/src/coordination.ts');
const { quiesceChannel, proposeSpliceIn } = require('../../../../packages/omnia-splice/src/index.ts');

const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);
const FUNDING_COIN_ID = '0x' + 'cc'.repeat(32);
const FUNDING_ADDRESS = '0x' + 'dd'.repeat(32);
const NEW_COIN_ID = '0x' + '11'.repeat(32);
const SPLICE_COIN_ADDRESS = 'Mx' + 'dd'.repeat(20);

function mockVerify(sig, digest, pkd) {
  const expected = sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...digest]));
  return expected.length === sig.length && expected.every((b, i) => b === sig[i]);
}

function makeSigner(pkd) {
  return {
    publicKeyDigest: pkd,
    async sign(payload) {
      return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...payload]));
    },
  };
}

function makeWotsLease() {
  let c = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({ reservationId: `r-${++c}`, indices: { l1: c, l2: 0, addressIndex: 0 }, expiresAt: Date.now() + 3_600_000 })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
    getLocalWatermark: async (treeId) => ({ treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096 }),
    publishWatermark: async () => {},
    syncLeaseJournal: async () => ({ synced: true, conflicts: [] }),
    verifyLeaseCertificate: async () => true,
  };
}

function makeLeaseProvider(pkd) {
  const wotsLease = makeWotsLease();
  return { lp: { signer: makeSigner(pkd), wotsLease }, wotsLease };
}

let _seq = 0;
function makeChannel() {
  const s = ++_seq;
  return {
    channelId: '0xab' + s.toString(16).padStart(62, '0'),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: FUNDING_COIN_ID,
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: FUNDING_ADDRESS,
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: PKD_ALICE, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: PKD_BOB, addressIndex: 1 },
    ],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 5,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
  };
}

function directContext(proposal, store, sent) {
  return {
    peer: { pubkey: 'A' },
    from: 'A',
    message: {
      type: 'SPLICE_PROPOSAL',
      channelId: proposal.channelId,
      correlationId: proposal.spliceId,
      nonce: 1,
      payload: proposal,
    },
    correlationId: proposal.spliceId,
    store,
    policy: { autoAccept: true, ttlMs: 60_000 },
    send: async (type, payload) => { sent.push({ type, payload }); },
    sendTo: async () => {},
  };
}

describe('R3-AUTH-1 reservation TTL releases the in-flight entry but not the channel', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('re-opens the channel when the abandonment TTL burns the acceptance', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    // Non-reducing for bob (400 -> 450): auto-accepted, no approval prompt.
    const proposal = await proposeSpliceIn(
      q, NEW_COIN_ID, 500n, alice.lp, { alice: 1050n, bob: 450n }, SPLICE_COIN_ADDRESS,
    );

    const bob = makeLeaseProvider(PKD_BOB);
    const channels = new Map([[ch.channelId, ch]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      // The abandonment deadline, not the 24 h default: the peer never finalizes.
      ttlMs: 5,
    });
    const store = createOmniaCoordination({}).store;
    const sent = [];
    await splice.handlers.SPLICE_PROPOSAL(directContext(proposal, store, sent));

    expect(sent.filter((m) => m.type === 'SPLICE_ACCEPT')).toHaveLength(1);
    const quiesced = channels.get(ch.channelId);
    expect(quiesced.status).toBe('quiesced');

    // Let the reservation TTL fire. The attempt is now abandoned: the leaf is
    // burned, so the acceptance can never be committed and the peer can never
    // complete this splice.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bob.wotsLease.burnReservation).toHaveBeenCalled();

    const afterTtl = channels.get(ch.channelId);
    console.log('channel after the abandonment TTL ->', afterTtl.status, 'seq', afterTtl.currentSequence);

    // The channel must be usable again. A quiesced channel cannot sign anything:
    // updateState/addHTLC require 'active', settlement requires active/
    // closing_mutual, and quiesceChannel requires 'active' as well.
    expect(afterTtl.status).toBe('active');

    const { signedState, error } = await updateState(
      afterTtl,
      { newBalances: { alice: 550n, bob: 450n } },
      bob.wotsLease,
      bob.lp.signer,
    );
    expect(error).toBeUndefined();
    expect(signedState.sequence).toBe(afterTtl.currentSequence + 1);
  });
});
