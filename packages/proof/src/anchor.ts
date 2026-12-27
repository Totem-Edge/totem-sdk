/**
 * Anchor helpers.
 *
 * Trust boundary:
 *   - `createAnchorCommitment` is a deterministic commitment over
 *     `proofId + subject`; it does not bind signature bytes.
 *   - `attachAnchor` stores post-hoc metadata outside the WOTS-signed region.
 *   - `matchesAnchorCommitment` / `verifyAnchorRef` only compare that
 *     commitment hash. They do NOT prove on-chain inclusion or confirmation.
 *   - `verifyAnchorWithVerifier` adds txId/confirmation checks through a
 *     caller-supplied provider/chain verifier (fail-closed).
 */

import { sha3_256, toHex } from '@totemsdk/core';
import { canonicalJson } from './canonical.js';
import type {
  AnchorRef,
  AnchoredProof,
  ProofAnchorVerificationInput,
  ProofAnchorVerifier,
  ProofAnchorVerificationResult,
  SignedProof,
  VerifyAnchorOptions,
} from './types.js';

/**
 * Compute a deterministic anchor commitment for a SignedProof.
 * Used as the hash submitted to an anchoring provider (e.g. Integritas).
 *
 * The commitment hashes `proofId + subject`; it deliberately does not change
 * historical bytes. It does not bind the signature block.
 */
export function createAnchorCommitment(signedProof: SignedProof): string {
  const input = 'totem-anchor' + signedProof.proofId + canonicalJson(signedProof.subject);
  return toHex(sha3_256(new TextEncoder().encode(input)));
}

/** Pair a signed proof with an anchor record without mutating the proof. */
export function createAnchoredProof(signedProof: SignedProof, anchor: AnchorRef): AnchoredProof {
  return { proof: signedProof, anchor };
}

/**
 * Attach an AnchorRef to a SignedProof without changing proofId.
 *
 * @deprecated The anchor is mutable, unverified metadata outside the signed
 * region and is ignored by `verifyProof`. Prefer `createAnchoredProof` and
 * verify with `verifyAnchorWithVerifier`.
 */
export function attachAnchor(signedProof: SignedProof, anchorRef: AnchorRef): SignedProof {
  return { ...signedProof, anchor: anchorRef };
}

/**
 * Check only whether `anchorRef.hash` equals the deterministic commitment for
 * this proof. This is not chain verification and does not validate txId,
 * provider, confirmations or signer consent.
 */
export function matchesAnchorCommitment(signedProof: SignedProof, anchorRef: AnchorRef): boolean {
  return createAnchorCommitment(signedProof) === anchorRef.hash;
}

/**
 * @deprecated Renamed for clarity: this only checks commitment equality.
 * Use `matchesAnchorCommitment` for the equality check, or
 * `verifyAnchorWithVerifier` for provider/chain verification.
 */
export function verifyAnchorRef(signedProof: SignedProof, anchorRef: AnchorRef): boolean {
  return matchesAnchorCommitment(signedProof, anchorRef);
}

/**
 * Verify an anchor record with a caller-supplied provider/chain verifier.
 *
 * The check fails closed: commitment mismatch, missing txId (by default),
 * verifier rejection/throw, missing confirmations (when required), or a status
 * other than `confirmed` (when required) all return `verified: false`.
 * This package still performs no network or chain I/O itself.
 */
export async function verifyAnchorWithVerifier(
  signedProof: SignedProof,
  anchorRef: AnchorRef,
  verifier: ProofAnchorVerifier,
  options: VerifyAnchorOptions = {},
): Promise<ProofAnchorVerificationResult> {
  const commitment = createAnchorCommitment(signedProof);
  const commitmentMatches = anchorRef.hash === commitment;
  const txIdPresent = typeof anchorRef.txId === 'string' && anchorRef.txId.trim().length > 0;

  if (!commitmentMatches) {
    return {
      commitmentMatches: false,
      txIdPresent,
      verified: false,
      reason: 'anchor commitment does not match proof',
    };
  }

  if (options.requireTxId !== false && !txIdPresent) {
    return {
      commitmentMatches: true,
      txIdPresent: false,
      verified: false,
      reason: 'anchor txId is required for verification',
    };
  }

  const input: ProofAnchorVerificationInput = {
    ...anchorRef,
    proofId: signedProof.proofId,
    commitment,
  };

  let verdict;
  try {
    verdict = await verifier.verify(input);
  } catch (error) {
    return {
      commitmentMatches: true,
      txIdPresent,
      verified: false,
      reason: `anchor verifier failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!verdict || typeof verdict !== 'object' || typeof verdict.valid !== 'boolean') {
    return {
      commitmentMatches: true,
      txIdPresent,
      verified: false,
      reason: 'anchor verifier returned an invalid verdict',
    };
  }

  const status = verdict.status;
  const confirmations = verdict.confirmations;
  const confirmedAt = verdict.confirmedAt;

  if (options.requireConfirmedStatus && status !== 'confirmed') {
    return {
      commitmentMatches: true,
      txIdPresent,
      verified: false,
      status,
      confirmations,
      confirmedAt,
      reason: `anchor status is ${status ?? 'unknown'}, expected confirmed`,
    };
  }

  if (
    options.minConfirmations !== undefined &&
    (confirmations ?? 0) < options.minConfirmations
  ) {
    return {
      commitmentMatches: true,
      txIdPresent,
      verified: false,
      status,
      confirmations,
      confirmedAt,
      reason: `anchor confirmations ${confirmations ?? 0} below required ${options.minConfirmations}`,
    };
  }

  if (!verdict.valid) {
    return {
      commitmentMatches: true,
      txIdPresent,
      verified: false,
      status,
      confirmations,
      confirmedAt,
      reason: verdict.reason ?? 'anchor verifier rejected anchor',
    };
  }

  return {
    commitmentMatches: true,
    txIdPresent,
    verified: true,
    status,
    confirmations,
    confirmedAt,
  };
}
