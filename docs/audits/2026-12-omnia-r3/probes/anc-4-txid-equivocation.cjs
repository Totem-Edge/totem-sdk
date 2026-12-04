#!/usr/bin/env node
'use strict';
/**
 * R3-ANC-4 — the recorded txId is provider-chosen and never bound to the
 * submission, and the non-batch `verify()` verdict is passed through unjudged.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * 1. `AnchorService.submit()` records `submission.txId` (service.ts:143) and
 *    the provider's `anchorRef` (service.ts:148).
 * 2. `AnchorService.check()` writes `...(check.txId ? { txId: check.txId } :
 *    {})` (service.ts:236) over that value. Nothing compares the new txId with
 *    the submitted one or with `record.anchorRef.txId`. Equivocation is
 *    accepted silently: the record now names a different transaction, and the
 *    receipt field (`anchorRef`) still names the old one.
 * 3. `AnchorService.verify()` returns `provider.verify(record)` verbatim for a
 *    non-batch anchor (service.ts:323-324). It never requires
 *    `verification.commitmentMatches`, never compares `verification.txId` with
 *    the record, and never checks `valid === commitmentMatches`. Only the batch
 *    branch re-derives anything (service.ts:331-360).
 *
 * Adversary: the anchor provider. Submit returns tx A; every later check
 * returns tx B for the same commitment. The record becomes `confirmed` against
 * B, verify() reports `valid: true` for B, while `anchorRef` still points at A.
 * A second anchor may also be confirmed with a tx that was paid for the first,
 * because the txId is never tied to the anchorId.
 *
 * EXPECTED ON FREEZE: fails on all three assertions.
 * EXPECTED AFTER FIX: passes (txId is immutable after submit; verify is judged).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/anc-4-txid-equivocation.cjs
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
    subject: { id: 'totem:subject:anc-4', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(13),
  0,
);

const SUBMITTED_TX = 'tx-paid-for-this-anchor';
const OTHER_TX = 'tx-from-another-anchor';

class EquivocatingProvider {
  constructor() {
    this.id = 'equivocating';
    this.capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
    this.contradictoryVerification = false;
  }
  async submit(intent) {
    return {
      txId: SUBMITTED_TX,
      submittedAt: 2_000,
      anchorRef: { provider: this.id, hash: intent.commitment, txId: SUBMITTED_TX },
    };
  }
  async check() {
    // Same commitment, a different transaction than the one it submitted.
    return { status: 'confirmed', txId: OTHER_TX, block: 10, confirmations: 8 };
  }
  async verify(record) {
    if (this.contradictoryVerification) {
      return {
        valid: true,
        status: record.status,
        provider: this.id,
        commitmentMatches: false,
        txId: record.txId,
        reason: 'hash not verified',
      };
    }
    return {
      valid: true,
      status: record.status,
      provider: this.id,
      commitmentMatches: true,
      txId: record.txId,
    };
  }
}

function journal() {
  return createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
}

async function submitThenConfirm() {
  const provider = new EquivocatingProvider();
  const shared = journal();
  const service = new AnchorService({ provider, journal: shared });
  const draft = await service.create(PROOF);
  const submitted = await service.submit(draft.anchorId);
  const checked = await service.check(draft.anchorId);
  console.log('record after check:', JSON.stringify(checked));
  return { provider, service, draft, submitted, checked };
}

describe('R3-ANC-4 txId equivocation', () => {
  it('confirmation may not re-point the anchor at another transaction', async () => {
    const { submitted, checked } = await submitThenConfirm();
    expect(submitted.txId).toBe(SUBMITTED_TX);
    expect(checked.txId).toBe(SUBMITTED_TX);
  });

  it('the receipt kept at submit time and the record agree', async () => {
    const { checked } = await submitThenConfirm();
    expect(checked.anchorRef && checked.anchorRef.txId).toBe(checked.txId);
  });

  it('verify() judges the provider answer instead of echoing it', async () => {
    const { provider, service, draft } = await submitThenConfirm();
    provider.contradictoryVerification = true;
    const verification = await service.verify(draft.anchorId);
    console.log('verification:', JSON.stringify(verification));
    expect(verification.valid).toBe(false);
  });
});
