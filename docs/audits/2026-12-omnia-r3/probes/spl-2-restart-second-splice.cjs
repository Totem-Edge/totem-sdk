#!/usr/bin/env node
'use strict';
/**
 * R3-AUTH-2 — the CONC-9 in-flight guard is in-memory only: after a restart the
 * same quiesced channel accepts a second proposal while the first acceptance is
 * still recorded and co-signed, so the acceptor signs two drafts that spend one
 * coin at one sequence.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * Path (packages/omnia-splice/src/coordination.ts):
 *   pendingAcceptances  new Map() per createSpliceCoordination call   :285
 *   inFlight guard      scans that in-memory map only                 :350-358
 *   recordAcceptance    writes the acceptance durably                  :469-475
 *   burnTimers          in-memory, unref'd; a restart drops both      :286, :315-321
 *
 * The guard and the evidence have different lifetimes. The acceptance is
 * journaled in the CoordinationStore (durable by contract, README/RFC-035) and
 * remains valid forever — it is a WOTS signature over a channel-bound digest.
 * `pendingAcceptances` is rebuilt from nothing: there is no constructor scan of
 * `store.listAcceptances` and no marker on the channel that names the live
 * splice. A host restart between SPLICE_ACCEPT and SPLICE_FINALIZED therefore
 * re-admits proposals for the same predecessor coin.
 *
 * Concrete adversary: peer proposes splice A (non-reducing, auto-accepted) and
 * withholds SPLICE_FINALIZED. The wallet restarts (update, tab reload, crash,
 * or an operator restart) with the channel still quiesced and the acceptance in
 * the durable store. The peer then proposes splice B for the same channel and
 * coin at the same next sequence, with a different balance split. The restarted
 * acceptor sees an empty in-flight map, quiesces nothing (already quiesced),
 * signs a second acceptance, and records it. Two drafts now spend the same
 * channel coin at the same sequence, each with the acceptor's signature —
 * exactly the state CONC-9 exists to prevent. Finalizing one while observing
 * the other leaves the victim's channel pointing at a coin that never existed.
 *
 * EXPECTED ON FREEZE: fails (the second proposal is signed and announced).
 * EXPECTED AFTER FIX: passes (a proposal for an already-quiesced channel whose
 * acceptance is still live is refused before consent, quiesce or signing).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/spl-2-restart-second-splice.cjs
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

const acceptReservations = (lease) =>
  lease.wotsLease.reserveKeyUse.mock.calls
    .filter(([params]) => (params && params.purpose) === 'omnia-splice-accept').length;

describe('R3-AUTH-2 CONC-9 in-flight guard does not survive a restart', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('refuses a second proposal for the same predecessor coin after a restart', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    // The acceptor's own durable copy of the channel, already quiesced by the
    // first splice (the state a restart restores from the channel store).
    const q = await quiesceChannel(ch, alice.lp);
    // Same coin, same next sequence, two different splits of the same total.
    // Both raise bob's balance (400 -> 450 / 500), so neither needs approval.
    const proposalA = await proposeSpliceIn(
      q, NEW_COIN_ID, 500n, alice.lp, { alice: 1050n, bob: 450n }, SPLICE_COIN_ADDRESS,
    );
    const proposalB = await proposeSpliceIn(
      q, NEW_COIN_ID, 500n, alice.lp, { alice: 1000n, bob: 500n }, SPLICE_COIN_ADDRESS,
    );
    expect(proposalA.spliceId).not.toBe(proposalB.spliceId);
    expect(proposalA.spliceTxDraft.inputs[0].coinId)
      .toBe(proposalB.spliceTxDraft.inputs[0].coinId);
    expect(proposalA.spliceTxDraft.nextSequence)
      .toBe(proposalB.spliceTxDraft.nextSequence);

    // One durable coordination store (RFC-035: proposals/acceptances persist).
    const store = createOmniaCoordination({}).store;
    const channels = new Map([[q.channelId, q]]);

    const before = makeLeaseProvider(PKD_BOB);
    const first = createSpliceCoordination({
      channels, leaseProvider: before.lp, verifySignature: mockVerify, requireBroadcast: false,
    });
    const sentA = [];
    await first.handlers.SPLICE_PROPOSAL(directContext(proposalA, store, sentA));
    expect(sentA.filter((m) => m.type === 'SPLICE_ACCEPT')).toHaveLength(1);
    expect(acceptReservations(before)).toBe(1);

    // Restart: a new coordination instance over the same durable channel store
    // and the same durable acceptance store. Every in-memory attempt record is
    // gone (pendingAcceptances, acceptedExpectations, burnTimers).
    const after = makeLeaseProvider(PKD_BOB);
    const restarted = createSpliceCoordination({
      channels, leaseProvider: after.lp, verifySignature: mockVerify, requireBroadcast: false,
    });
    const sentB = [];
    await expect(
      restarted.handlers.SPLICE_PROPOSAL(directContext(proposalB, store, sentB)),
    ).rejects.toThrow(/in flight/);

    // The victim must not co-sign a second draft over the same coin, and must
    // not announce a second acceptance.
    expect(sentB.filter((m) => m.type === 'SPLICE_ACCEPT')).toHaveLength(0);
    expect(acceptReservations(after)).toBe(0);
    expect(await store.listAcceptances(proposalB.spliceId)).toHaveLength(0);
  });
});
