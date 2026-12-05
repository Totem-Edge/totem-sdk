/**
 * Omnia R3 (2026-12) regression gates for the proof-anchor lifecycle.
 *
 * Each `it` below fails against freeze 3c2e686f for the stated reason and is
 * the invariant cited by the corresponding catalog row.
 */

import { createProof, signProof } from '@totemsdk/proof';
import { MemoryStore } from '@totemsdk/storage';
import {
  AnchorService,
  createDurableAnchorJournal,
  createIntegritasAnchorProvider,
  createNativeNodeAnchorProvider,
  type AnchorCheck,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
  type AnchorVerification,
} from '@totemsdk/proof-anchor';

function seed(byte: number): Uint8Array {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

function proofFor(tag: string, byte: number) {
  return signProof(
    createProof({
      kind: 'attestation',
      subject: { id: `totem:subject:r3-${tag}`, kind: 'device' },
      issuer: 'MxIssuer',
      issuedAt: 1_000,
    }),
    seed(byte),
    0,
  );
}

const PROOF = proofFor('anchoring', 31);

function journalFor(store: MemoryStore | AdapterLike = new MemoryStore()) {
  return createDurableAnchorJournal(store as never, { requireAckMode: 'volatile' });
}

interface ConditionalDecision<T> {
  next: T;
}
interface ConditionalAbort {
  abort: string;
}

/** The subset of StorageAdapter the journal needs, for interleaving hooks. */
interface AdapterLike {
  capabilities: unknown;
  failurePolicy: unknown;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<boolean>;
  has(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  clear(): Promise<void>;
  conditionalUpdate<T>(
    key: string,
    update: (current: T | null) => ConditionalDecision<T> | ConditionalAbort,
  ): Promise<{ applied: boolean; value: T | null; revision: number }>;
}

const passthroughProvider = { id: 'passthrough' } as unknown as AnchorProvider;

// ---------------------------------------------------------------------------
// R3-ANC-1 — recover() must CAS on the record it read.
// ---------------------------------------------------------------------------

function hookedStore(): {
  store: AdapterLike;
  state: { armed: boolean; winner: AnchorRecord | null };
} {
  const inner = new MemoryStore();
  const state: { armed: boolean; winner: AnchorRecord | null } = { armed: false, winner: null };
  const store: AdapterLike = {
    capabilities: inner.capabilities,
    failurePolicy: inner.failurePolicy,
    get: (key) => inner.get(key),
    set: (key, value) => inner.set(key, value),
    remove: (key) => inner.remove(key),
    has: (key) => inner.has(key),
    keys: () => inner.keys(),
    clear: () => inner.clear(),
    async conditionalUpdate<T>(
      key: string,
      update: (current: T | null) => ConditionalDecision<T> | ConditionalAbort,
    ) {
      if (state.armed && key.includes(':record:') && state.winner) {
        state.armed = false;
        const winner = state.winner;
        state.winner = null;
        // The in-flight worker's successful saveRecord() lands first, through
        // a real CAS, exactly in the window between recover()'s read and write.
        await inner.conditionalUpdate<AnchorRecord>(key, () => ({ next: winner }));
      }
      return inner.conditionalUpdate<T>(key, update);
    },
  };
  return { store, state };
}

describe('R3-ANC-1 recover() versus a concurrent submission', () => {
  it('does not turn a concurrently submitted anchor into ambiguous', async () => {
    const { store, state } = hookedStore();
    const journal = createDurableAnchorJournal(store as never, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: passthroughProvider, journal });

    const draft = await service.create(PROOF);
    const claimed = await journal.claimSubmission(draft.anchorId, 'worker-a', 1_000, 0);
    expect(claimed?.status).toBe('submitting');

    // The worker is alive: the provider accepted and the txId was persisted
    // just as recovery decides the lease is stale.
    state.winner = {
      ...claimed!,
      status: 'submitted',
      txId: 'tx-anc-1',
      submittedAt: 2_000,
      submissionLeaseUntil: undefined,
      submissionWorker: undefined,
    };
    state.armed = true;

    const report = await journal.recover(5_000);
    const final = await journal.getRecord(draft.anchorId);

    expect(final?.status).toBe('submitted');
    expect(final?.txId).toBe('tx-anc-1');
    expect(report.ambiguous).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// R3-ANC-2 — a check computed before a reorg may not resurrect the record.
// ---------------------------------------------------------------------------

class RacingProvider implements AnchorProvider {
  readonly id = 'racing';
  readonly capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
  readonly queue: Array<() => Promise<AnchorCheck>> = [];

  async submit(): Promise<AnchorSubmission> {
    return { txId: 'tx-anc-2', submittedAt: 2_000 };
  }

  check(): Promise<AnchorCheck> {
    const next = this.queue.shift();
    return next ? next() : Promise.resolve({ status: 'pending' });
  }

  async verify(record: AnchorRecord): Promise<AnchorVerification> {
    return {
      valid: record.status === 'confirmed',
      status: record.status,
      provider: this.id,
      commitmentMatches: record.status === 'confirmed',
      ...(record.txId ? { txId: record.txId } : {}),
    };
  }
}

describe('R3-ANC-2 stale check versus a reorg observation', () => {
  it('does not resurrect a reorged anchor from a check computed before the reorg', async () => {
    const provider = new RacingProvider();
    const shared = journalFor();
    const workerA = new AnchorService({ provider, journal: shared, workerId: 'a' });
    const workerB = new AnchorService({ provider, journal: shared, workerId: 'b' });

    const draft = await workerA.create(PROOF);
    await workerA.submit(draft.anchorId);

    let releaseLateAnswer!: () => void;
    const lateAnswer = new Promise<void>((resolve) => {
      releaseLateAnswer = resolve;
    });
    provider.queue.push(async () => {
      await lateAnswer;
      return { status: 'confirmed', txId: 'tx-anc-2', block: 10, confirmations: 6 };
    });
    provider.queue.push(async () => ({ status: 'reorged', txId: 'tx-anc-2', confirmations: 0 }));

    const stale = workerA.check(draft.anchorId);
    const reorg = await workerB.check(draft.anchorId);
    expect(reorg.status).toBe('reorged');

    releaseLateAnswer();
    const staleResult = await stale;

    const final = await shared.getRecord(draft.anchorId);
    expect(final?.status).toBe('reorged');
    expect(staleResult.status).toBe('reorged');
  });
});

// ---------------------------------------------------------------------------
// R3-ANC-3 — finality is enforced by the service, not only by an adapter.
// ---------------------------------------------------------------------------

function hostedProvider(reportedConfirmations: number | undefined) {
  return {
    capabilities: ['hash:stamp', 'hash:check', 'hash:verify'],
    async stampHash() {
      return { ok: true, data: { anchorRef: { txId: 'integritas-tx-anc-3' } } };
    },
    async verifyHash() {
      return {
        valid: true,
        data: {
          txId: 'integritas-tx-anc-3',
          ...(reportedConfirmations === undefined ? {} : { confirmations: reportedConfirmations }),
          timestamp: 4_000,
        },
      };
    },
    async checkHash() {
      return { ok: true, data: { txId: 'integritas-tx-anc-3' } };
    },
  };
}

const LOW_FINALITY = { minConfirmations: 12, timeoutMs: 60_000, reorgWindowBlocks: 20 };

describe('R3-ANC-3 finality enforced at the service boundary', () => {
  it('does not persist confirmed for a hash reported below minConfirmations', async () => {
    const provider = createIntegritasAnchorProvider({ provider: hostedProvider(0) as never });
    const service = new AnchorService({
      provider,
      journal: journalFor(),
      finality: LOW_FINALITY,
    });

    const draft = await service.create(PROOF);
    const submitted = await service.submit(draft.anchorId);
    expect(submitted.status).toBe('submitted');

    const checked = await service.check(draft.anchorId);
    expect(checked.status).toBe('submitted');
    expect(checked.confirmedAt).toBeUndefined();

    const verification = await service.verify(draft.anchorId);
    expect(verification.valid).toBe(false);
  });

  it('does not persist confirmed when the provider cannot report depth', async () => {
    const provider = createIntegritasAnchorProvider({ provider: hostedProvider(undefined) as never });
    const service = new AnchorService({ provider, journal: journalFor(), finality: LOW_FINALITY });
    const draft = await service.create(PROOF);
    await service.submit(draft.anchorId);

    const checked = await service.check(draft.anchorId);
    expect(checked.status).toBe('submitted');
  });

  it('still confirms once the reported depth meets the policy', async () => {
    const provider = createIntegritasAnchorProvider({ provider: hostedProvider(12) as never });
    const service = new AnchorService({ provider, journal: journalFor(), finality: LOW_FINALITY });
    const draft = await service.create(PROOF);
    await service.submit(draft.anchorId);

    const checked = await service.check(draft.anchorId);
    expect(checked.status).toBe('confirmed');
    expect(checked.confirmations).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// R3-ANC-5 — native check needs the committed state and must not invent reorgs.
// ---------------------------------------------------------------------------

const NATIVE_TX_ID = 'native-tx-anc-5';

function chainStub(options: { missing?: boolean; carriesCommitment?: boolean } = {}) {
  const state = {
    missing: options.missing === true,
    carriesCommitment: options.carriesCommitment === true,
  };
  return {
    state,
    provider: {
      async getTransaction(txId: string) {
        if (state.missing) return null;
        return {
          txpowid: txId,
          block: 100,
          inputs: [],
          outputs: [
            {
              address: 'MxAnchor',
              amount: '0.001',
              state: state.carriesCommitment
                ? [{ port: 0, value: 'a'.repeat(64), type: 'hex' }]
                : [{ port: 7, value: 'f'.repeat(64), type: 'hex' }],
            },
          ],
        };
      },
      async getTip() {
        return { block: 110, hash: 'tip', timestamp: 0 };
      },
      async getCoins() {
        return [];
      },
      async submitTransaction() {
        return { success: true, txpowid: NATIVE_TX_ID };
      },
    },
  };
}

function nativeProvider(chain: ReturnType<typeof chainStub>) {
  return createNativeNodeAnchorProvider({
    provider: chain.provider as never,
    ownerAddresses: ['MxOwner'],
    ownerPublicKey: '00'.repeat(32),
    signer: {} as never,
    port: 0,
  });
}

async function seededNativeAnchor(
  provider: AnchorProvider,
  commitment: string,
): Promise<{ service: AnchorService; shared: ReturnType<typeof journalFor>; anchorId: string }> {
  const shared = journalFor();
  const service = new AnchorService({ provider, journal: shared });
  const intent = await service.create(PROOF);
  await shared.saveRecord({
    ...(await shared.getRecord(intent.anchorId))!,
    commitment,
    status: 'submitted',
    txId: NATIVE_TX_ID,
    submittedAt: 2_000,
    attempts: 1,
  });
  return { service, shared, anchorId: intent.anchorId };
}

describe('R3-ANC-5 native check requires state evidence', () => {
  it('does not confirm a transaction that does not carry the commitment', async () => {
    const chain = chainStub();
    const provider = nativeProvider(chain);
    const commitment = 'b'.repeat(64);
    const { service, anchorId } = await seededNativeAnchor(provider, commitment);

    const checked = await service.check(anchorId);
    const verification = await service.verify(anchorId);

    expect(checked.status).toBe('submitted');
    expect(checked.confirmedAt).toBeUndefined();
    expect(verification.valid).toBe(false);
    // check() and verify() may not disagree about finality.
    expect(checked.status === 'confirmed').toBe(verification.valid);
  });

  it('R3-DEP-5 does not confirm a transaction reported in a future block', async () => {
    const chain = chainStub({ carriesCommitment: true });
    const original = chain.provider.getTransaction;
    chain.provider.getTransaction = async (txId: string) => ({
      ...(await original(txId)),
      block: 1_000,
    });
    const provider = nativeProvider(chain);
    const commitment = 'a'.repeat(64);
    const { shared, anchorId } = await seededNativeAnchor(provider, commitment);
    // With minConfirmations 1, the old `Math.max(1, tip - block + 1)` reported
    // one confirmation for a block above the tip; the shared rule reports none.
    const service = new AnchorService({
      provider,
      journal: shared,
      finality: { minConfirmations: 1, timeoutMs: 60_000, reorgWindowBlocks: 20 },
    });

    const checked = await service.check(anchorId);
    expect(checked.status).toBe('submitted');
    expect(checked.confirmedAt).toBeUndefined();
  });

  it('does not read a single missing lookup as a reorg', async () => {
    const chain = chainStub({ missing: true });
    const provider = nativeProvider(chain);
    const checked = await provider.check({
      anchorId: 'a',
      proofId: 'p',
      commitment: 'a'.repeat(64),
      provider: 'minima-node',
      chainId: 'minima',
      port: 0,
      idempotencyKey: 'k',
      status: 'confirmed',
      createdAt: 1,
      attempts: 1,
      txId: NATIVE_TX_ID,
    });

    expect(checked.status).not.toBe('reorged');
    expect(checked.error?.code).toBe('TX_NOT_VISIBLE');
  });
});

// ---------------------------------------------------------------------------
// R3-ANC-4 — the submitted txId is immutable; verify() judges the verdict.
// ---------------------------------------------------------------------------

const SUBMITTED_TX = 'tx-paid-for-this-anchor';
const OTHER_TX = 'tx-from-another-anchor';

class EquivocatingProvider implements AnchorProvider {
  readonly id = 'equivocating';
  readonly capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
  contradictoryVerification = false;

  async submit(): Promise<AnchorSubmission> {
    return {
      txId: SUBMITTED_TX,
      submittedAt: 2_000,
      anchorRef: { provider: this.id, hash: PROOF.proofId, txId: SUBMITTED_TX },
    };
  }

  async check(): Promise<AnchorCheck> {
    return { status: 'confirmed', txId: OTHER_TX, block: 10, confirmations: 8 };
  }

  async verify(record: AnchorRecord): Promise<AnchorVerification> {
    return {
      valid: true,
      status: record.status,
      provider: this.id,
      commitmentMatches: !this.contradictoryVerification,
      ...(record.txId ? { txId: record.txId } : {}),
      ...(this.contradictoryVerification ? { reason: 'hash not verified' } : {}),
    };
  }
}

async function submittedEquivocatingAnchor() {
  const provider = new EquivocatingProvider();
  const shared = journalFor();
  const service = new AnchorService({ provider, journal: shared });
  const draft = await service.create(PROOF);
  const submitted = await service.submit(draft.anchorId);
  const checked = await service.check(draft.anchorId);
  return { provider, service, draft, submitted, checked };
}

describe('R3-ANC-4 txId binding and verification judgement', () => {
  it('confirmation may not re-point the anchor at another transaction', async () => {
    const { submitted, checked } = await submittedEquivocatingAnchor();
    expect(submitted.txId).toBe(SUBMITTED_TX);
    expect(checked.txId).toBe(SUBMITTED_TX);
    expect(checked.anchorRef?.txId).toBe(checked.txId);
  });

  it('verify() judges the provider answer instead of echoing it', async () => {
    const { provider, service, draft } = await submittedEquivocatingAnchor();
    provider.contradictoryVerification = true;
    const verification = await service.verify(draft.anchorId);
    expect(verification.valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// R3-ANC-6 — a derived-index write failure is not provider ambiguity.
// ---------------------------------------------------------------------------

function flakyStore(): {
  store: AdapterLike;
  state: { failNextStatusIndex: boolean };
} {
  const inner = new MemoryStore();
  const state = { failNextStatusIndex: false };
  const store: AdapterLike = {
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
  return { store, state };
}

class AcceptingProvider implements AnchorProvider {
  readonly id = 'ok';
  readonly capabilities = { submit: true, check: true, verify: true, batch: false, native: false };

  async submit(): Promise<AnchorSubmission> {
    return { txId: 'tx-anc-6', submittedAt: 2_000 };
  }

  async check(record: AnchorRecord): Promise<AnchorCheck> {
    return { status: 'confirmed', txId: record.txId, confirmations: 9 };
  }

  async verify(record: AnchorRecord): Promise<AnchorVerification> {
    return {
      valid: record.status === 'confirmed',
      status: record.status,
      provider: this.id,
      commitmentMatches: true,
      ...(record.txId ? { txId: record.txId } : {}),
    };
  }
}

describe('R3-ANC-6 durability versus submit classification', () => {
  it('keeps the txId when only an index write fails after the submission', async () => {
    const { store, state } = flakyStore();
    const journal = createDurableAnchorJournal(store as never, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new AcceptingProvider(), journal });

    const draft = await service.create(PROOF);
    state.failNextStatusIndex = true;

    const after = await service.submit(draft.anchorId);
    const persisted = await journal.getRecord(draft.anchorId);

    expect(after.status).toBe('submitted');
    expect(after.txId).toBe('tx-anc-6');
    expect(persisted?.status).toBe('submitted');
    expect(persisted?.txId).toBe('tx-anc-6');
  });
});
