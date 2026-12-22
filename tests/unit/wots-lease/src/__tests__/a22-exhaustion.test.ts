/**
 * RFC-022 Amendment A — A22: lease/signing capacity exhaustion.
 *
 * "Lease/signing capacity exhausted → deny pre-dispatch or hold uncertain;
 *  never fabricate terminal proof."
 *
 * The governed runtime never signs by itself: a terminal `executionProof` is an
 * opaque host-supplied value. So A22 reduces to two guarantees at the seam:
 *
 *   1. when the WOTS keyspace is exhausted, allocation fails closed with a
 *      typed error and does not hand back a slot (no silent reuse);
 *   2. signing over an exhausted/capacity-denied lease produces no proof at all
 *      — a caller cannot mistake a failed reservation for a signed receipt.
 */

import { MemoryStore } from '@totemsdk/storage';
import { createProof, signWithLease } from '@totemsdk/proof';

import { LocalLeaseProvider } from '../local.js';
import { WatermarkExhaustedError } from '../errors.js';
import { seedLeaseWatermark } from '../seed.js';

const MAX_L = 64;
const CAPACITY = MAX_L * MAX_L * MAX_L;
const LAST_FLAT = CAPACITY - 1; // (addressIndex 63, l1 63, l2 63)

async function exhaustedProvider(): Promise<LocalLeaseProvider> {
  const local = new LocalLeaseProvider(new MemoryStore());
  await local.initialize();
  // Seed at the final slot and mark it consumed, so the next allocation has
  // nowhere to go. This is the same state a fully spent tree reaches.
  await seedLeaseWatermark({
    local,
    treeId: 'tree-exhausted',
    exported: {
      version: 1,
      treeId: 'tree-exhausted',
      addressCursor: MAX_L - 1,
      l1Cursor: MAX_L - 1,
      l2Cursor: MAX_L - 1,
      unavailable: [LAST_FLAT],
    },
  });
  return local;
}

describe('RFC-022 Amendment A A22 — lease capacity exhaustion', () => {
  it('fails closed with a typed error instead of allocating a spent slot', async () => {
    const local = await exhaustedProvider();

    await expect(local.reserveKeyUse({ treeId: 'tree-exhausted' }))
      .rejects.toBeInstanceOf(WatermarkExhaustedError);

    // Repeated attempts must not "find" a slot or reuse the last one.
    await expect(local.reserveKeyUse({ treeId: 'tree-exhausted' }))
      .rejects.toBeInstanceOf(WatermarkExhaustedError);
  });

  it('produces no proof when the lease cannot be reserved', async () => {
    let committed = false;
    let burned = false;

    const provider = {
      async reserveKeyUse(): Promise<never> {
        throw new WatermarkExhaustedError('tree-exhausted');
      },
      async commitKeyUse(): Promise<void> {
        committed = true;
      },
      async burnReservation(): Promise<void> {
        burned = true;
      },
    };

    const unsigned = createProof({
      kind: 'attestation',
      subject: { id: 'evidence-1', kind: 'inference-evidence' },
      issuer: 'capture-service',
      issuedAt: 1000,
    });

    await expect(
      signWithLease(unsigned, new Uint8Array(32), provider, { treeId: 'tree-exhausted' }),
    ).rejects.toBeInstanceOf(WatermarkExhaustedError);

    // No reservation existed, so there is nothing to commit or burn — and,
    // critically, no SignedProof was returned that a receipt could claim.
    expect(committed).toBe(false);
    expect(burned).toBe(false);
  });
});
