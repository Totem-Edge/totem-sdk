#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-1 — `recover()` clobbers a concurrent successful submission.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `createDurableAnchorJournal().recover()` reads a record, and if it is
 * `submitting` with an expired lease it runs
 *
 *   await cas(recordKey, () => ({ next }));        // durable-journal.ts:227
 *
 * The updater ignores `current`, so it is a blind write, not a CAS: any write
 * that lands between the read (line 219) and this call is overwritten. A worker
 * whose lease expired but whose `provider.submit()` returned a txId calls
 * `saveRecord({status:'submitted', txId})` (service.ts:140-151); recover() then
 * rewrites the record to `ambiguous` and drops the txId.
 *
 * The anchor is then stuck: `submit()` refuses `ambiguous`
 * (service.ts:132-134), and the native provider's `checkIntent()` never returns
 * a txId (providers/native-node.ts:170-180), so `reconcile()` can never move it
 * forward either. The only working recourse left to an operator is a new
 * `scope`, i.e. a second on-chain anchor: the provider is paid twice.
 *
 * EXPECTED ON FREEZE: fails (recover() writes `ambiguous` over `submitted`).
 * EXPECTED AFTER FIX: passes (the concurrent `submitted` record survives).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-1-recover-clobbers-submitted.cjs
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
      '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true } }],
      '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true } }],
    },
    moduleNameMapper: {
      '^@totemsdk/proof-anchor$': '<rootDir>/packages/proof-anchor/src/index.ts',
      '^@totemsdk/proof$': '<rootDir>/packages/proof/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
      '^@totemsdk/storage/types$': '<rootDir>/packages/storage/src/types.ts',
      '^@totemsdk/storage/errors$': '<rootDir>/packages/storage/src/errors.ts',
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

const { createProof, signProof } = require('@totemsdk/proof');
const { AnchorService, createDurableAnchorJournal } = require('@totemsdk/proof-anchor');
const { MemoryStore } = require('@totemsdk/storage');

function seed(byte) {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

const PROOF = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'totem:subject:anc-1', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(7),
  0,
);

/**
 * MemoryStore with one interleaving hook: just before recover()'s CAS on the
 * record key, the in-flight worker's successful submission is applied. This is
 * exactly the window between `recover()`'s read at durable-journal.ts:219 and
 * its write at :227; the hook only makes the race deterministic.
 */
function hookStore() {
  const inner = new MemoryStore();
  const state = { armed: false, winner: null };
  const adapter = {
    capabilities: inner.capabilities,
    failurePolicy: inner.failurePolicy,
    get: (key) => inner.get(key),
    set: (key, value) => inner.set(key, value),
    remove: (key) => inner.remove(key),
    has: (key) => inner.has(key),
    keys: () => inner.keys(),
    clear: () => inner.clear(),
    async conditionalUpdate(key, update) {
      if (state.armed && key.includes(':record:') && state.winner) {
        state.armed = false;
        const winner = state.winner;
        state.winner = null;
        // The worker's saveRecord() lands first, through a real CAS.
        await inner.conditionalUpdate(key, () => ({ next: winner }));
      }
      return inner.conditionalUpdate(key, update);
    },
  };
  return { store: adapter, state };
}

describe('R3-ANC-1 recover() vs an in-flight submission', () => {
  it('does not turn a concurrently submitted anchor into ambiguous', async () => {
    const { store, state } = hookStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: { id: 'p' }, journal });

    const draft = await service.create(PROOF);
    // A worker claimed the submission and died before recording a tx.
    const claimed = await journal.claimSubmission(draft.anchorId, 'worker-a', 1_000, 0);
    expect(claimed && claimed.status).toBe('submitting');

    // The same worker is actually alive: the provider accepted and returned a
    // txId just as recovery decides the lease is stale.
    const submitted = {
      ...claimed,
      status: 'submitted',
      txId: 'tx-anc-1',
      submittedAt: 2_000,
      submissionLeaseUntil: undefined,
      submissionWorker: undefined,
    };
    state.armed = true;
    state.winner = submitted;

    const report = await journal.recover(5_000);
    const final = await journal.getRecord(draft.anchorId);

    console.log('recover() report:', JSON.stringify(report));
    console.log('final record:', JSON.stringify(final));

    // Invariant: recovery may only expire a lease it still owns. A record that
    // another worker advanced to `submitted` with a txId must keep that txId.
    expect(final && final.status).toBe('submitted');
    expect(final && final.txId).toBe('tx-anc-1');
  });
});
