#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-6 — one failed index write discards the txId of a live submission.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `saveRecord()` performs the record CAS (durable-journal.ts:132-147) and then
 * writes four plain `set`/`remove` index entries (durable-journal.ts:101-108,
 * 148). Those writes are not CAS and not atomic with the record. If one throws,
 * the record has already advanced but the caller sees an error.
 *
 * `AnchorService.submit()` wraps *both* the provider call and the journal writes
 * in one `try` (service.ts:138-153), and its `catch` treats every failure as
 * "the provider may have accepted" (service.ts:169-179). So a storage error on
 * an index write after a successful submission is converted into
 * `status: 'ambiguous'` built from the pre-submit snapshot (`...claimed`), which
 * drops `txId`. The anchor was paid for and is on chain, but its record no
 * longer names it, `submit()` refuses `ambiguous` (service.ts:132-134), and the
 * only remaining recourse is a new scope — a second anchor, i.e. paying twice.
 *
 * Adversary: the operator's storage adapter (a declared threat: "their own
 * storage/adapter implementation"). A single failed `set` on the status index
 * is enough. Nothing calls `recover()`, and `recover()` is not part of the
 * required `AnchorJournal` interface, so the desynchronised index is never
 * repaired either.
 *
 * EXPECTED ON FREEZE: fails (status ambiguous, txId lost).
 * EXPECTED AFTER FIX: passes (journal durability errors never impersonate a
 * provider failure).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-6-index-failure-drops-txid.cjs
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
    subject: { id: 'totem:subject:anc-6', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(19),
  0,
);

/** MemoryStore whose `status:submitted` index write fails exactly once. */
function flakyStore() {
  const inner = new MemoryStore();
  const state = { failNextStatusIndex: false };
  const adapter = {
    capabilities: inner.capabilities,
    failurePolicy: inner.failurePolicy,
    get: (key) => inner.get(key),
    async set(key, value) {
      if (state.failNextStatusIndex && key.includes(':status:submitted:')) {
        state.failNextStatusIndex = false;
        throw new Error('storage: status index write failed');
      }
      return inner.set(key, value);
    },
    remove: (key) => inner.remove(key),
    has: (key) => inner.has(key),
    keys: () => inner.keys(),
    clear: () => inner.clear(),
    conditionalUpdate: (key, update) => inner.conditionalUpdate(key, update),
  };
  return { store: adapter, state };
}

describe('R3-ANC-6 durability vs submit classification', () => {
  it('keeps the txId when only an index write fails after the submission', async () => {
    const { store, state } = flakyStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const provider = {
      id: 'ok',
      capabilities: { submit: true, check: true, verify: true, batch: false, native: false },
      async submit() {
        return { txId: 'tx-anc-6', submittedAt: 2_000 };
      },
      async check() {
        return { status: 'confirmed', txId: 'tx-anc-6', confirmations: 9 };
      },
      async verify(record) {
        return { valid: record.status === 'confirmed', status: record.status, provider: 'ok', commitmentMatches: true };
      },
    };
    const service = new AnchorService({ provider, journal });

    const draft = await service.create(PROOF);
    state.failNextStatusIndex = true; // one transient adapter failure

    const after = await service.submit(draft.anchorId);
    const persisted = await journal.getRecord(draft.anchorId);
    console.log('submit() returned:', JSON.stringify(after));
    console.log('journal record:', JSON.stringify(persisted));

    // Invariant: the provider accepted (`tx-anc-6`). A journal/index failure may
    // not discard that fact or reclassify the submission as unknown.
    expect(after.status).toBe('submitted');
    expect(after.txId).toBe('tx-anc-6');
    expect(persisted && persisted.status).toBe('submitted');
    expect(persisted && persisted.txId).toBe('tx-anc-6');
  });
});
