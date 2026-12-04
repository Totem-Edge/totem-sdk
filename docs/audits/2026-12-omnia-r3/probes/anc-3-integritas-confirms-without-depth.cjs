#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-3 — the Integritas adapter confirms without finality depth.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `createIntegritasAnchorProvider().check()` takes `finality` and never reads
 * it (providers/integritas.ts:56-72). A successful `verifyHash()` — a hosted
 * "does this hash exist" call with no transaction lookup and no height — is
 * mapped straight to `status: 'confirmed'`, whatever `confirmations` the
 * response carries (including `0`, or none at all). `AnchorService.check()`
 * persists that status verbatim (service.ts:232-245), and
 * `AnchorVerification.valid` is then `result.valid && record.status ===
 * 'confirmed'` (integritas.ts:80): the finality control the caller configured
 * (`FinalityPolicy.minConfirmations`, default 3) is never applied on this
 * provider path.
 *
 * Adversary: the hosted anchor provider (a declared threat). It reports a hash
 * it stamped in the mempool, or before it is buried, as final. The service
 * records `confirmed` and `verify()` reports `valid: true`. A reorg of the
 * stamp is invisible because no transaction is ever read.
 *
 * EXPECTED ON FREEZE: fails (record is confirmed at 0 confirmations).
 * EXPECTED AFTER FIX: passes (status stays pending below minConfirmations).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-3-integritas-confirms-without-depth.cjs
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
const {
  AnchorService,
  createIntegritasAnchorProvider,
  createDurableAnchorJournal,
} = require('@totemsdk/proof-anchor');
const { MemoryStore } = require('@totemsdk/storage');

function seed(byte) {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

const PROOF = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'totem:subject:anc-3', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(11),
  0,
);

const TX = 'integritas-tx-anc-3';

/** A hosted proof provider that answers "the hash is known" with zero depth. */
function hostedProvider(reportedConfirmations) {
  return {
    capabilities: ['hash:stamp', 'hash:check', 'hash:verify'],
    async stampHash() {
      return { ok: true, data: { anchorRef: { txId: TX } } };
    },
    async verifyHash() {
      return { valid: true, data: { txId: TX, confirmations: reportedConfirmations } };
    },
    async checkHash() {
      return { ok: true, data: { txId: TX } };
    },
  };
}

describe('R3-ANC-3 Integritas finality', () => {
  it('does not confirm a hash below the configured confirmation depth', async () => {
    const provider = createIntegritasAnchorProvider({ provider: hostedProvider(0) });
    const journal = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
    const service = new AnchorService({
      provider,
      journal,
      finality: { minConfirmations: 12, timeoutMs: 60_000, reorgWindowBlocks: 20 },
    });

    const draft = await service.create(PROOF);
    const submitted = await service.submit(draft.anchorId);
    expect(submitted.status).toBe('submitted');

    const checked = await service.check(draft.anchorId);
    console.log('record after check:', JSON.stringify(checked));
    const verification = await service.verify(draft.anchorId);
    console.log('verification:', JSON.stringify(verification));

    // Invariant: at 0 confirmations against minConfirmations: 12 this anchor is
    // not final, so neither the record nor verify() may say otherwise.
    expect(checked.status).toBe('submitted');
    expect(verification.valid).toBe(false);
  });
});
