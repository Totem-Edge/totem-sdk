/**
 * @module @totemsdk/storage/transaction
 *
 * Transaction + CAS helpers. The primary primitives live on the stores
 * (`TransactionalStore.transaction()`, `CasStore.conditionalUpdate`); this
 * module adds the single-commit outbox-style enqueue generalization of
 * `transitionAndEnqueue`.
 */

import { StorageError } from './errors.js';
import type { CasStore } from './types.js';

export interface EnqueueReceipt {
  readonly index: number;
}

export async function enqueueItem<T>(
  store: CasStore,
  key: string,
  item: T,
): Promise<EnqueueReceipt> {
  // A transaction is only a batch, not a lock: two concurrent enqueues that
  // read-modify-write a whole array through `transaction()` both read the same
  // committed state and the later commit silently overwrites the earlier item
  // (OMN-217). The CAS callback runs against the serialized committed state, so
  // every concurrent append lands in the committed array.
  const result = await store.conditionalUpdate<T[]>(key, (current) => ({
    next: [...(current ?? []), item],
  }));
  if (!result.applied || result.value === null) {
    throw new StorageError('enqueueItem conditional update was not applied', 'write-failed', { key });
  }
  return { index: result.value.length - 1 };
}
