/**
 * Canonical JSON, hashing helpers, and proof ID computation.
 *
 * `canonicalJson` and `toHex` are re-exported from `@totemsdk/core`
 * (the legacy sorted-key encoder, frozen for historical preimages).
 * `computeProofId`, `hashProofPayload`, and `hashEvidence` route through
 * `hashCanonical` so canonical-JSON hashing uses the single Noble SHA3-256
 * kernel in core.
 */

import { canonicalJson, hashCanonical, toHex } from '@totemsdk/core';
import type { UnsignedProof, EvidenceRef } from './types.js';

export { canonicalJson, toHex };

/**
 * Compute a deterministic proof ID from the core unsigned fields (excluding proofId).
 * This is the primary ID rule — callers must strip `proofId` before passing in.
 */
export function computeProofId(input: Omit<UnsignedProof, 'proofId'>): string {
  return 'totem:proof:' + hashCanonical('totem-proof', input);
}

/**
 * Hash a complete UnsignedProof (including proofId) for external consumers.
 */
export function hashProofPayload(unsignedProof: UnsignedProof): string {
  return hashCanonical('totem-proof', unsignedProof);
}

/**
 * Hash a single EvidenceRef for integrity checks.
 */
export function hashEvidence(evidence: EvidenceRef): string {
  return hashCanonical('', evidence);
}
