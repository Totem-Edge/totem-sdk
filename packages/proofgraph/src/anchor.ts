/**
 * Anchor status derivation and subject binding.
 *
 * `proofgraph` never invents chain facts. An anchor's status is a function of
 * the observation recorded on the node (txId + depth), never a caller-supplied
 * label that can stand on its own.
 */

import type { ProofGraphAnchorStatus } from './types.js';

export const ANCHOR_STATUSES: ReadonlySet<string> = new Set([
  'unconfirmed',
  'pending',
  'confirmed',
  'failed',
  'reorged',
  'ambiguous',
]);

export interface AnchorObservation {
  status?: ProofGraphAnchorStatus;
  provider?: string;
  txId?: string;
  block?: number;
  confirmations?: number;
  confirmedAt?: number;
  error?: { code: string; message: string };
}

/** A confirmation needs both the transaction that carries the root and depth. */
export function hasConfirmationDepth(observation: AnchorObservation): boolean {
  return (
    typeof observation.txId === 'string' &&
    observation.txId.length > 0 &&
    typeof observation.confirmations === 'number' &&
    Number.isFinite(observation.confirmations) &&
    observation.confirmations >= 1
  );
}

/**
 * Derive the status that an observation can actually support.
 *
 * - `confirmed` without a txId and depth is only a pending claim.
 * - `reorged` / `failed` without a txId cannot name the observation they
 *   correct, so they are ambiguous rather than authoritative.
 */
export function deriveAnchorStatus(observation: AnchorObservation): ProofGraphAnchorStatus {
  const requested = observation.status;
  if (requested !== undefined && !ANCHOR_STATUSES.has(requested)) {
    throw new Error(`proofgraph: invalid anchor status "${String(requested)}"`);
  }
  if (requested === 'confirmed' && !hasConfirmationDepth(observation)) {
    return 'pending';
  }
  if ((requested === 'reorged' || requested === 'failed') && !observation.txId) {
    return 'ambiguous';
  }
  if (requested !== undefined) return requested;
  // No explicit label: derive the strongest status the observation supports.
  if (hasConfirmationDepth(observation)) return 'confirmed';
  if (typeof observation.txId === 'string' && observation.txId.length > 0) return 'pending';
  return 'unconfirmed';
}

/**
 * True when the caller supplied something that can change an anchor's state.
 * A bare re-add (hash only, perhaps a subject) must not wipe an observation.
 */
export function carriesAnchorState(input: AnchorObservation): boolean {
  return (
    input.status !== undefined ||
    input.error !== undefined ||
    input.confirmations !== undefined ||
    input.block !== undefined ||
    input.confirmedAt !== undefined
  );
}
