/**
 * WatermarkStore - Per-Address WOTS Index Tracking
 * 
 * Updated 2026-02-05 for Per-Address TreeKey Architecture:
 * - Each address (0-63) has its own TreeKey with independent (l1, l2) indices
 * - Total capacity: 64 addresses × 64 × 64 = 262,144 one-time signatures
 * - Signing path: Root → L1 → DATA (2 proofs per signature)
 * 
 * Security invariants:
 * - Watermarks MUST advance monotonically (never decrease)
 * - Legacy format detection blocks signing until explicit migration
 * - Storage corruption is detected via validation on load
 */

import {
  classifyCapacity,
  SIGNATURE_CAPACITY_PER_ADDRESS,
  SignatureCapacity,
} from './signatureCapacity';

export interface PerAddressIndices {
  l1: number;
  l2: number;
}

export interface SigningIndices {
  addressIndex: number;
  l1: number;
  l2: number;
}

/** @deprecated Use SigningIndices instead */
export interface WotsIndices {
  l1: number;
  l2: number;
  l3: number;
}

export interface AddressWatermark {
  /** Set by restoreFromServer on an address the server reports as fully passed AND on which this install
   *  had done nothing at all. Nothing is ever handed out locally on such an address, so a server-leased
   *  position there cannot be in use locally. */
  restored?: boolean;
  /** The highest count the server has reported for this address (flattened l1*64+l2). Every position
   *  below it may have been signed with by an earlier install: never handed out, never given back. */
  serverFloor?: number;
  next_l1: number;
  next_l2: number;
  usedIndices: Array<[number, number]>;
  /**
   * Slots that were atomically reserved and then released before signing
   * (e.g. the user rejected the request, or the challenge expired). These
   * leaves were never consumed and are safe to hand out again.
   */
  releasedIndices?: Array<[number, number]>;
}

export interface WatermarkState {
  version: 2;
  addresses: { [addressIndex: number]: AddressWatermark };
  lastSyncTimestamp?: number;
}

/** @deprecated */
export interface LegacyWatermarkState {
  version?: 1;
  next_l1: number;
  next_l2: number;
  next_l3: number;
  usedIndices: Array<[number, number, number]>;
  lastSyncTimestamp?: number;
  serverWatermark?: WotsIndices;
}

const STORAGE_KEY = 'totem_wots_watermark';

export class WatermarkStore {
  private state: WatermarkState | null = null;
  private _legacyDetected = false;

  async load(): Promise<WatermarkState | null> {
    // The state in memory is the truth once loaded. Re-reading storage here could replace it with an older
    // copy while a claim or reservation is being written, and hand the same position out twice.
    if (this.state) return this.state;
    try {
      const result = await chrome.storage.local.getTyped(STORAGE_KEY);
      if (this.state) return this.state;
      if (result[STORAGE_KEY]) {
        const stored = result[STORAGE_KEY];

        if (!stored.version || stored.version === 1 || stored.next_l1 !== undefined) {
          console.warn('[WatermarkStore] Legacy v1 format detected — signing blocked until migration');
          this._legacyDetected = true;
          return null;
        }

        const validated = stored as WatermarkState;
        if (!this.validateState(validated)) {
          console.error('[WatermarkStore] Stored state failed validation — treating as corrupted');
          this._legacyDetected = true;
          return null;
        }

        this.state = validated;
        return this.state;
      }
      return null;
    } catch (error) {
      console.error('[WatermarkStore] Failed to load watermark:', error);
      return null;
    }
  }

  private validateState(state: WatermarkState): boolean {
    if (state.version !== 2) return false;
    if (!state.addresses || typeof state.addresses !== 'object') return false;

    for (const key of Object.keys(state.addresses)) {
      const idx = Number(key);
      if (isNaN(idx) || idx < 0 || idx >= 64) return false;

      const aw = state.addresses[idx];
      if (!aw) continue;
      if (typeof aw.next_l1 !== 'number' || typeof aw.next_l2 !== 'number') return false;
      if (aw.next_l1 < 0 || aw.next_l1 > 64) return false;
      if (aw.next_l2 < 0 || aw.next_l2 >= 64 && aw.next_l1 < 64) return false;
      if (!Array.isArray(aw.usedIndices)) return false;
    }
    return true;
  }

  async save(watermark: WatermarkState): Promise<void> {
    if (this.state) {
      for (const key of Object.keys(watermark.addresses)) {
        const idx = Number(key);
        const prev = this.state.addresses[idx];
        const next = watermark.addresses[idx];
        if (prev && next) {
          const prevFlat = this.flattenPerAddressIndex(prev.next_l1, prev.next_l2);
          const nextFlat = this.flattenPerAddressIndex(next.next_l1, next.next_l2);
          if (nextFlat < prevFlat) {
            throw new Error(
              `WatermarkStore: monotonicity violation for address ${idx} — ` +
              `cannot decrease from (${prev.next_l1},${prev.next_l2}) to (${next.next_l1},${next.next_l2})`
            );
          }
        }
      }
    }

    try {
      this.state = watermark;
      await chrome.storage.local.set({
        [STORAGE_KEY]: watermark
      });
    } catch (error) {
      console.error('[WatermarkStore] Failed to save watermark:', error);
      throw error;
    }
  }

  async clear(): Promise<void> {
    try {
      this.state = null;
      this._legacyDetected = false;
      await chrome.storage.local.remove(STORAGE_KEY);
    } catch (error) {
      console.error('[WatermarkStore] Failed to clear watermark:', error);
      throw error;
    }
  }

  getCurrent(): WatermarkState | null {
    return this.state;
  }

  isLegacyBlocked(): boolean {
    return this._legacyDetected;
  }

  async initialize(): Promise<WatermarkState> {
    const existing = await this.load();
    if (existing) {
      return existing;
    }

    if (this._legacyDetected) {
      throw new Error(
        'WatermarkStore: legacy v1 format detected. ' +
        'Call migrateLegacy() to safely migrate before signing.'
      );
    }

    const initialState: WatermarkState = {
      version: 2,
      addresses: {}
    };

    for (let i = 0; i < 64; i++) {
      initialState.addresses[i] = {
        next_l1: 0,
        next_l2: 0,
        usedIndices: []
      };
    }

    await this.save(initialState);
    return initialState;
  }

  async migrateLegacy(): Promise<WatermarkState> {
    const result = await chrome.storage.local.getTyped(STORAGE_KEY);
    const stored = result[STORAGE_KEY];

    if (!stored || (stored.version === 2 && stored.addresses)) {
      this._legacyDetected = false;
      if (stored) {
        this.state = stored as WatermarkState;
        return this.state;
      }
      return this.initialize();
    }

    const legacy = stored as LegacyWatermarkState;
    console.log('[WatermarkStore] Migrating legacy v1 → v2');

    const migratedState: WatermarkState = {
      version: 2,
      addresses: {}
    };

    for (let i = 0; i < 64; i++) {
      migratedState.addresses[i] = {
        next_l1: 0,
        next_l2: 0,
        usedIndices: []
      };
    }

    if (legacy.usedIndices && legacy.usedIndices.length > 0) {
      for (const [l1, l2, l3] of legacy.usedIndices) {
        const addressIndex = l1;
        if (addressIndex >= 0 && addressIndex < 64) {
          const addr = migratedState.addresses[addressIndex];
          addr.usedIndices.push([l2, l3]);

          const usedFlat = l2 * 64 + l3;
          const currentFlat = addr.next_l1 * 64 + addr.next_l2;
          if (usedFlat >= currentFlat) {
            const nextIndices = this.calculateNextPerAddressIndices({ l1: l2, l2: l3 });
            addr.next_l1 = nextIndices.l1;
            addr.next_l2 = nextIndices.l2;
          }
        }
      }
    }

    this.state = null;
    this._legacyDetected = false;
    await this.save(migratedState);
    console.log('[WatermarkStore] Migration complete');
    return migratedState;
  }

  private getOrCreateAddressWatermark(addressIndex: number): AddressWatermark {
    if (!this.state) {
      throw new Error('Watermark not initialized');
    }
    
    if (!this.state.addresses[addressIndex]) {
      this.state.addresses[addressIndex] = {
        next_l1: 0,
        next_l2: 0,
        usedIndices: []
      };
    }
    
    return this.state.addresses[addressIndex];
  }

  async markUsed(indices: SigningIndices): Promise<void> {
    if (!this.state) {
      await this.load();
    }

    if (!this.state) {
      throw new Error('Watermark not initialized');
    }

    if (this._legacyDetected) {
      throw new Error('Signing blocked: legacy watermark format requires migration');
    }

    const addrWm = this.getOrCreateAddressWatermark(indices.addressIndex);
    
    const alreadyUsed = addrWm.usedIndices.some(([l1, l2]) => 
      l1 === indices.l1 && l2 === indices.l2
    );
    
    if (!alreadyUsed) {
      addrWm.usedIndices.push([indices.l1, indices.l2]);
    } else {
      console.warn(`[WatermarkStore] Indices already used: address=${indices.addressIndex}, (l1=${indices.l1}, l2=${indices.l2})`);
    }

    // A slot that was reserved from the released pool is now genuinely used —
    // remove it from the pool so it can never be handed out again.
    if (addrWm.releasedIndices && addrWm.releasedIndices.length > 0) {
      addrWm.releasedIndices = addrWm.releasedIndices.filter(
        ([l1, l2]) => !(l1 === indices.l1 && l2 === indices.l2)
      );
    }

    await this.save(this.state);
  }

  /**
   * Atomically reserve the next unused signing slot for an address.
   *
   * Unlike {@link getNextIndicesForAddress} (a non-reserving read), this method
   * immediately advances the watermark and persists it before returning, so two
   * concurrent callers can never be handed the same WOTS leaf. Previously
   * released-but-unsigned slots are reused first to avoid leaking capacity.
   *
   * Callers MUST call {@link markUsed} after a successful signature, or
   * {@link releaseReservation} if the request is rejected/expired before signing.
   */
  async reserveNextIndicesForAddress(addressIndex: number): Promise<SigningIndices | null> {
    if (!this.state) {
      await this.load();
    }

    if (!this.state) {
      throw new Error('Watermark not initialized');
    }

    if (this._legacyDetected) {
      throw new Error('Signing blocked: legacy watermark format requires migration');
    }

    const addrWm = this.getOrCreateAddressWatermark(addressIndex);

    // Reuse a previously released slot first (sorted ascending).
    const released = Array.isArray(addrWm.releasedIndices)
      ? addrWm.releasedIndices
      : (addrWm.releasedIndices = []);
    while (released.length > 0) {
      const [l1, l2] = released.shift()!;
      const alreadyUsed = addrWm.usedIndices.some(([u1, u2]) => u1 === l1 && u2 === l2);
      if (!alreadyUsed) {
        await this.save(this.state);
        return { addressIndex, l1, l2 };
      }
    }

    if (this.isAddressExhausted(addressIndex)) {
      return null;
    }

    // Never hand out a fresh slot that is already recorded as used (it may have been signed through a
    // server lease): step past it.
    while (addrWm.next_l1 < 64 && addrWm.usedIndices.some(([u1, u2]) => u1 === addrWm.next_l1 && u2 === addrWm.next_l2)) {
      const skip = this.calculateNextPerAddressIndices({ l1: addrWm.next_l1, l2: addrWm.next_l2 });
      addrWm.next_l1 = skip.l1;
      addrWm.next_l2 = skip.l2;
    }
    if (this.isAddressExhausted(addressIndex)) {
      await this.save(this.state);
      return null;
    }

    const indices: SigningIndices = {
      addressIndex,
      l1: addrWm.next_l1,
      l2: addrWm.next_l2
    };

    const next = this.calculateNextPerAddressIndices({ l1: indices.l1, l2: indices.l2 });
    addrWm.next_l1 = next.l1;
    addrWm.next_l2 = next.l2;

    await this.save(this.state);
    return indices;
  }

  /**
   * Release a reservation that was never signed (user rejected / challenge
   * expired). The slot is returned to the reusable pool so the address does not
   * leak one-time-signature capacity. Slots that were already marked used are
   * ignored, so a signed leaf can never be recycled.
   */
  async releaseReservation(indices: SigningIndices): Promise<void> {
    if (!this.state) {
      await this.load();
    }

    if (!this.state || this._legacyDetected) {
      return;
    }

    const addrWm = this.getOrCreateAddressWatermark(indices.addressIndex);
    const { l1, l2 } = indices;

    const alreadyUsed = addrWm.usedIndices.some(([u1, u2]) => u1 === l1 && u2 === l2);
    if (alreadyUsed) {
      return;
    }
    // Below the server's count: an earlier install may have used it. It is not given back.
    if (this.flattenPerAddressIndex(l1, l2) < (addrWm.serverFloor ?? 0)) {
      return;
    }

    const released = Array.isArray(addrWm.releasedIndices)
      ? addrWm.releasedIndices
      : (addrWm.releasedIndices = []);
    if (!released.some(([r1, r2]) => r1 === l1 && r2 === l2)) {
      released.push([l1, l2]);
      released.sort(
        (a, b) =>
          this.flattenPerAddressIndex(a[0], a[1]) - this.flattenPerAddressIndex(b[0], b[1])
      );
    }

    await this.save(this.state);
  }

  async advanceWatermark(indices: SigningIndices): Promise<void> {
    if (!this.state) {
      await this.load();
    }

    if (!this.state) {
      throw new Error('Watermark not initialized');
    }

    if (this._legacyDetected) {
      throw new Error('Signing blocked: legacy watermark format requires migration');
    }

    const addrWm = this.getOrCreateAddressWatermark(indices.addressIndex);
    const nextIndices = this.calculateNextPerAddressIndices({ l1: indices.l1, l2: indices.l2 });

    // The watermark only ever moves forward. Moving it back would hand out one-time keys again.
    if (this.flattenPerAddressIndex(nextIndices.l1, nextIndices.l2) <= this.flattenPerAddressIndex(addrWm.next_l1, addrWm.next_l2)) {
      return;
    }
    addrWm.next_l1 = nextIndices.l1;
    addrWm.next_l2 = nextIndices.l2;

    await this.save(this.state);
  }

  /**
   * Claim a position that someone else chose (a server lease) BEFORE it signs.
   * Refuses a position this wallet has already used, or one below the local watermark that is not in the
   * released pool (it was handed out locally and may be signing right now). On success the position is
   * stored as used and the watermark is moved past it, durably, so that a crash after this point can only
   * waste the position, never reuse it. Call inside the signing lock.
   */
  async claimLeasedPosition(indices: SigningIndices): Promise<void> {
    if (!this.state) {
      await this.load();
    }
    if (!this.state) {
      throw new Error('Watermark not initialized');
    }
    if (this._legacyDetected) {
      throw new Error('Signing blocked: legacy watermark format requires migration');
    }
    const { addressIndex, l1, l2 } = indices;
    const whole = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n < max;
    if (!whole(addressIndex, 64) || !whole(l1, 64) || !whole(l2, 64)) {
      throw new Error('Signing position is out of range');
    }
    const addrWm = this.getOrCreateAddressWatermark(addressIndex);
    if (addrWm.usedIndices.some(([u1, u2]) => u1 === l1 && u2 === l2)) {
      throw new Error(`One-time key position already used: address=${addressIndex} l1=${l1} l2=${l2}`);
    }
    const released = Array.isArray(addrWm.releasedIndices) ? addrWm.releasedIndices : [];
    const wasReleased = released.some(([r1, r2]) => r1 === l1 && r2 === l2);
    const below = this.flattenPerAddressIndex(l1, l2) < this.flattenPerAddressIndex(addrWm.next_l1, addrWm.next_l2);
    const restoredPast = addrWm.restored === true && addrWm.next_l1 >= 64;
    if (below && !wasReleased && !restoredPast) {
      throw new Error(`One-time key position is behind this wallet's own count and may be in use: address=${addressIndex} l1=${l1} l2=${l2}`);
    }
    addrWm.usedIndices.push([l1, l2]);
    if (wasReleased) {
      addrWm.releasedIndices = released.filter(([r1, r2]) => !(r1 === l1 && r2 === l2));
    }
    if (!below) {
      const next = this.calculateNextPerAddressIndices({ l1, l2 });
      addrWm.next_l1 = next.l1;
      addrWm.next_l2 = next.l2;
    }
    await this.save(this.state);
  }

  /** True when the position is below the count the server has reported for its address. Synchronous, so
   *  it can sit directly in front of a signature with nothing able to run in between. */
  isBelowServerFloor(indices: SigningIndices): boolean {
    const aw = this.state?.addresses[indices.addressIndex];
    return !!aw && this.flattenPerAddressIndex(indices.l1, indices.l2) < (aw.serverFloor ?? 0);
  }

  /**
   * Last check before a locally reserved position signs. A restore from the server may have landed while
   * the approval popup was open; a position below the server's count, or one recorded as used meanwhile,
   * must not sign. Call inside the signing lock, immediately before signing.
   */
  async assertReservationUsable(indices: SigningIndices): Promise<void> {
    if (!this.state) await this.load();
    if (!this.state || this._legacyDetected) throw new Error('Not signed: signing positions are not available');
    const addrWm = this.getOrCreateAddressWatermark(indices.addressIndex);
    if (this.flattenPerAddressIndex(indices.l1, indices.l2) < (addrWm.serverFloor ?? 0)) {
      throw new Error('Not signed: this signing position was overtaken by the server\'s count. Try again.');
    }
    if (addrWm.usedIndices.some(([u1, u2]) => u1 === indices.l1 && u2 === indices.l2)) {
      throw new Error('Not signed: this signing position is already used. Try again.');
    }
  }

  private calculateNextPerAddressIndices(current: PerAddressIndices): PerAddressIndices {
    let { l1, l2 } = current;

    l2++;
    if (l2 >= 64) {
      l2 = 0;
      l1++;
    }

    return { l1, l2 };
  }

  isAddressExhausted(addressIndex: number): boolean {
    if (!this.state) return false;
    const addrWm = this.state.addresses[addressIndex];
    if (!addrWm) return false;
    return addrWm.next_l1 >= 64;
  }

  hasAvailableIndices(): boolean {
    if (!this.state) return false;
    
    for (let i = 0; i < 64; i++) {
      if (!this.isAddressExhausted(i)) {
        return true;
      }
    }
    return false;
  }

  getNextIndicesForAddress(addressIndex: number): SigningIndices | null {
    if (!this.state || this.isAddressExhausted(addressIndex)) {
      return null;
    }

    const addrWm = this.getOrCreateAddressWatermark(addressIndex);
    
    return {
      addressIndex,
      l1: addrWm.next_l1,
      l2: addrWm.next_l2
    };
  }

  /**
   * Returns the signing capacity for a single address based on the current
   * watermark position. The watermark counts every leaf consumed for either
   * verify (auth) or spend signatures, so this is the authoritative measure
   * of how much of the address's one-time signature budget has been used.
   */
  getAddressCapacity(addressIndex: number): SignatureCapacity {
    if (!this.state) {
      return classifyCapacity(0, SIGNATURE_CAPACITY_PER_ADDRESS);
    }
    const addrWm = this.state.addresses[addressIndex];
    if (!addrWm) {
      return classifyCapacity(0, SIGNATURE_CAPACITY_PER_ADDRESS);
    }
    const used = addrWm.next_l1 * 64 + addrWm.next_l2;
    return classifyCapacity(used, SIGNATURE_CAPACITY_PER_ADDRESS);
  }

  getAddressUsage(addressIndex: number): { used: number; total: number; percentage: number } {
    if (!this.state) {
      return { used: 0, total: 4096, percentage: 0 };
    }
    
    const addrWm = this.state.addresses[addressIndex];
    const used = addrWm ? addrWm.usedIndices.length : 0;
    const total = 64 * 64;
    
    return {
      used,
      total,
      percentage: (used / total) * 100
    };
  }

  getTotalUsage(): { used: number; total: number; percentage: number } {
    if (!this.state) {
      return { used: 0, total: 262144, percentage: 0 };
    }
    
    let totalUsed = 0;
    for (let i = 0; i < 64; i++) {
      const addrWm = this.state.addresses[i];
      if (addrWm) {
        totalUsed += addrWm.next_l1 * 64 + addrWm.next_l2;
      }
    }
    
    const total = 64 * 64 * 64;
    return {
      used: totalUsed,
      total,
      percentage: (totalUsed / total) * 100
    };
  }

  private flattenPerAddressIndex(l1: number, l2: number): number {
    return (l1 * 64) + l2;
  }

  /** @deprecated For migration use only */
  static convertLegacyIndices(legacy: WotsIndices): SigningIndices {
    return {
      addressIndex: legacy.l1,
      l1: legacy.l2,
      l2: legacy.l3
    };
  }

  async isLegacyFormat(): Promise<boolean> {
    try {
      const result = await chrome.storage.local.getTyped(STORAGE_KEY);
      if (!result[STORAGE_KEY]) return false;
      
      const stored = result[STORAGE_KEY];
      return !stored.version || stored.version === 1 || stored.next_l1 !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Restore watermark from a server-side (l1, l2, l3) watermark after extension reinstall.
   *
   * The server stores the old 3-level format where:
   *   l1 = address index that was last used
   *   l2 = per-address next_l1 (TreeKey L1 within that address)
   *   l3 = per-address next_l2 (TreeKey L2 within that address)
   *
   * Reconstruction logic:
   *   - Addresses 0 … l1-1  → exhausted: next_l1=64, next_l2=0
   *   - Address  l1         → in progress: next_l1=l2, next_l2=l3
   *   - Addresses l1+1 … 63 → untouched: next_l1=0, next_l2=0
   */
  async restoreFromServer(l1: number, l2: number, l3: number): Promise<WatermarkState> {
    // Merge, never overwrite: positions already recorded as used here are kept, and a count is only ever
    // moved forward. The existing state object is changed in place, so a save already under way writes
    // the merged result and not an older copy.
    if (!this.state) { try { await this.load(); } catch { /* start empty */ } }
    if (this._legacyDetected) {
      throw new Error('WatermarkStore: legacy format detected; a restore would overwrite it. Migrate first.');
    }
    const restoredState: WatermarkState = this.state || { version: 2, addresses: {} };
    restoredState.lastSyncTimestamp = Date.now();
    for (let i = 0; i < 64; i++) {
      const want = i < l1 ? { next_l1: 64, next_l2: 0 } : i === l1 ? { next_l1: l2, next_l2: l3 } : { next_l1: 0, next_l2: 0 };
      const have = restoredState.addresses[i];
      // Untouched here: no count, nothing used, nothing released — so nothing can be in flight on it.
      const untouched = !have || (have.next_l1 === 0 && have.next_l2 === 0 && have.usedIndices.length === 0 &&
        (!have.releasedIndices || have.releasedIndices.length === 0));
      if (!have) {
        restoredState.addresses[i] = { ...want, usedIndices: [] };
      } else if (this.flattenPerAddressIndex(want.next_l1, want.next_l2) > this.flattenPerAddressIndex(have.next_l1, have.next_l2)) {
        have.next_l1 = want.next_l1;
        have.next_l2 = want.next_l2;
      }
      // A slot given back locally that is below the server's count may have been signed with by an
      // earlier install, so it must not be handed out again — whether or not the count moved. The floor is
      // kept, so the same holds for a slot that is given back, or about to sign, after this restore.
      const entry = restoredState.addresses[i];
      entry.serverFloor = Math.max(entry.serverFloor ?? 0, this.flattenPerAddressIndex(want.next_l1, want.next_l2));
      if (have && have.releasedIndices) {
        const floor = entry.serverFloor;
        have.releasedIndices = have.releasedIndices.filter(([r1, r2]) => this.flattenPerAddressIndex(r1, r2) >= floor);
      }
      if (i < l1 && untouched) restoredState.addresses[i].restored = true;
    }

    this.state = restoredState;
    await chrome.storage.local.set({ [STORAGE_KEY]: restoredState });

    console.log(`[WatermarkStore] Restored from server watermark (l1=${l1}, l2=${l2}, l3=${l3})`);
    return restoredState;
  }
}

export const watermarkStore = new WatermarkStore();
