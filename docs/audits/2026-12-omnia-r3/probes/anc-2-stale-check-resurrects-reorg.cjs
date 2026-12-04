#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-2 — a stale `check()` resurrects a reorged anchor as `confirmed`.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `AnchorService.check()` (packages/proof-anchor/src/service.ts:226-247) reads
 * the record, awaits the provider, then writes `{...record, status}` where
 * `record` is the snapshot taken *before* the provider call. The only
 * concurrent-write guard in `saveRecord`
 * (packages/proof-anchor/src/durable-journal.ts:134-142) refuses to downgrade
 * a `confirmed` record; `reorged` is not protected. So a check whose provider
 * answer was computed before a reorg overwrites the reorg observation.
 *
 * EXPECTED ON FREEZE: fails (final status is `confirmed`).
 * EXPECTED AFTER FIX: passes (final status is `reorged`).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-2-stale-check-resurrects-reorg.cjs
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
    subject: { id: 'totem:subject:anc-2', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(9),
  0,
);

class RacingProvider {
  constructor() {
    this.id = 'racing';
    this.capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
    this.queue = [];
  }
  async submit() {
    return { txId: 'tx-anc-2', submittedAt: 2_000 };
  }
  check() {
    const next = this.queue.shift();
    if (!next) return Promise.resolve({ status: 'pending' });
    return next();
  }
  async verify(record) {
    return {
      valid: record.status === 'confirmed',
      status: record.status,
      provider: this.id,
      commitmentMatches: record.status === 'confirmed',
      txId: record.txId,
    };
  }
}

describe('R3-ANC-2 stale check vs reorg', () => {
  it('does not resurrect a reorged anchor from a check computed before the reorg', async () => {
    const provider = new RacingProvider();
    const shared = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
    const workerA = new AnchorService({ provider, journal: shared, workerId: 'a' });
    const workerB = new AnchorService({ provider, journal: shared, workerId: 'b' });

    const draft = await workerA.create(PROOF);
    await workerA.submit(draft.anchorId);

    // Check #1 reads the record (status: submitted), asks the provider, and the
    // provider's answer is held while check #2 observes a reorg.
    let releaseLateAnswer;
    const lateAnswer = new Promise((resolve) => {
      releaseLateAnswer = resolve;
    });
    provider.queue.push(async () => {
      await lateAnswer;
      return { status: 'confirmed', txId: 'tx-anc-2', block: 10, confirmations: 6 };
    });
    provider.queue.push(async () => ({ status: 'reorged', txId: 'tx-anc-2', confirmations: 0 }));

    const stale = workerA.check(draft.anchorId); // holds a pre-reorg snapshot
    const reorg = await workerB.check(draft.anchorId); // observes the reorg first
    expect(reorg.status).toBe('reorged');

    releaseLateAnswer();
    await stale;

    const final = await shared.getRecord(draft.anchorId);
    // The invariant: once a reorg has been observed, only a *newer* provider
    // observation may move the record; a check that started earlier must not.
    expect(final && final.status).toBe('reorged');
  });
});
