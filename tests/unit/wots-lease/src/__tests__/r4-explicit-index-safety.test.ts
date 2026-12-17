/**
 * R4 WOTS explicit-index safety: a failed/conflicted reservation remains
 * unavailable across restart, and concurrent explicit reservations admit at
 * most one claimant.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '@totemsdk/storage/fs';
import { LocalLeaseProvider } from '../local.js';
import { P2PQuorumLeaseProvider } from '../quorum.js';
import { QuorumConflictError } from '../errors.js';
import type { QuorumPeer } from '../types.js';

class MemoryStorage {
  private store = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | null> { return (this.store.get(key) as T) ?? null; }
  async set<T>(key: string, value: T): Promise<void> { this.store.set(key, value); }
  async remove(key: string): Promise<boolean> { return this.store.delete(key); }
  async clear(): Promise<void> { this.store.clear(); }
  async keys(): Promise<string[]> { return [...this.store.keys()]; }
  async has(key: string): Promise<boolean> { return this.store.has(key); }
}

const PEER: QuorumPeer = {
  peerId: 'peer-a',
  async request(message) {
    if (message.type === 'LEASE_RESERVE') {
      const payload = message.payload as {
        indices: { addressIndex: number; l1: number; l2: number };
        ttlMs?: number;
      };
      return {
        type: 'LEASE_RESPONSE',
        payload: {
          action: 'reserved',
          reservation: {
            reservationId: 'peer-res',
            indices: payload.indices,
            expiresAt: Date.now() + (payload.ttlMs ?? 120_000),
          },
        },
      };
    }
    return { type: 'LEASE_RESPONSE', payload: { action: 'committed' } };
  },
};

const CONFLICT_PEER: QuorumPeer = {
  peerId: 'peer-b',
  async request() {
    return { type: 'ERROR', payload: { message: 'slot taken' } };
  },
};

describe('R4 explicit-index WOTS reservation safety', () => {
  test('quorum conflict burns the local slot permanently across restart', async () => {
    const storage = new MemoryStorage();
    const local = new LocalLeaseProvider(storage);
    const quorum = new P2PQuorumLeaseProvider({
      local,
      peers: [CONFLICT_PEER],
      minAttestations: 1,
    });
    await expect(quorum.reserveKeyUse({ treeId: 'wallet' })).rejects.toBeInstanceOf(QuorumConflictError);

    const reserved = local.getJournal().getAll().find(
      (entry) => entry.treeId === 'wallet' && entry.status === 'reserved',
    );
    expect(reserved?.reservationId).toBeTruthy();

    const reopened = new LocalLeaseProvider(storage);
    await reopened.initialize();
    expect(reopened.getJournal().getByReservation(reserved!.reservationId!)?.status).toBe('burned');
    const next = await reopened.reserveKeyUse({ treeId: 'wallet' });
    expect(next.indices).toEqual({ addressIndex: 0, l1: 0, l2: 1 });
  });

  test('certificate-signing failure after local reservation still prevents leaf reuse', async () => {
    const storage = new MemoryStorage();
    const local = new LocalLeaseProvider(storage);
    const quorum = new P2PQuorumLeaseProvider({
      local,
      peers: [PEER],
      minAttestations: 1,
      certificateSigner: {
        publicKeyDigest: '0x' + '12'.repeat(32),
        sign: async () => { throw new Error('signer unavailable'); },
        verify: async () => false,
      },
    });
    await expect(quorum.reserveKeyUse({ treeId: 'wallet' })).rejects.toThrow(/signer unavailable/);

    const reopened = new LocalLeaseProvider(storage);
    await reopened.initialize();
    await expect(reopened.reserveSpecificKeyUse(
      { treeId: 'wallet' },
      { addressIndex: 0, l1: 0, l2: 0 },
    )).rejects.toThrow(/unavailable/);
    const next = await reopened.reserveKeyUse({ treeId: 'wallet' });
    expect(next.indices).toEqual({ addressIndex: 0, l1: 0, l2: 1 });
  });

  test('concurrent explicit-index reservations admit one claimant and never reuse after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r4-wots-cas-'));
    try {
      const first = new LocalLeaseProvider(new FileStore(dir));
      const second = new LocalLeaseProvider(new FileStore(dir));
      await Promise.all([first.initialize(), second.initialize()]);
      const indices = { addressIndex: 0, l1: 0, l2: 0 };
      const results = await Promise.allSettled([
        first.reserveSpecificKeyUse({ treeId: 'cas-tree' }, indices),
        second.reserveSpecificKeyUse({ treeId: 'cas-tree' }, indices),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);

      const reopened = new LocalLeaseProvider(new FileStore(dir));
      await reopened.initialize();
      await expect(reopened.reserveSpecificKeyUse({ treeId: 'cas-tree' }, indices))
        .rejects.toThrow(/unavailable/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
