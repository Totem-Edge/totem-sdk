/**
 * R4 WOTS-06: host capability detection must not expose explicit-index
 * reservation when the underlying provider omits that optional method.
 */
import { createGlobalLeaseProvider } from '../signing.js';

function baseProvider(withExplicit: boolean) {
  return {
    async reserveKeyUse() {
      return { reservationId: 'r1', indices: { addressIndex: 0, l1: 0, l2: 0 }, expiresAt: Date.now() + 1000 };
    },
    async commitKeyUse() {},
    async burnReservation() {},
    async getLocalWatermark() {
      return { treeId: 'wallet', addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 1 };
    },
    async publishWatermark() {},
    async syncLeaseJournal() { return { synced: true, conflicts: [] }; },
    async verifyLeaseCertificate() { return false; },
    ...(withExplicit ? {
      async reserveSpecificKeyUse() {
        return { reservationId: 'r1', indices: { addressIndex: 0, l1: 0, l2: 0 }, expiresAt: Date.now() + 1000 };
      },
    } : {}),
  };
}

describe('R4 host lease capability detection', () => {
  test('createGlobalLeaseProvider mirrors explicit-index availability', () => {
    const without = createGlobalLeaseProvider(baseProvider(false) as any, 'tree', 0);
    const withExplicit = createGlobalLeaseProvider(baseProvider(true) as any, 'tree', 0);
    expect(typeof (without as any).reserveSpecificKeyUse).toBe('undefined');
    expect(typeof (withExplicit as any).reserveSpecificKeyUse).toBe('function');
  });
});
