/**
 * @module @totemsdk/proof
 *
 * Portable proof layer for Totem Edge.
 * Pure package — no network, no DHT, no blockchain submission.
 *
 * EdgeProofPort context: @totemsdk/edge/src/ports.ts defines a stub EdgeProofPort
 * with unknown types. The free functions (createProof, signProof, verifyProof) and
 * the ProofProvider interface here are the concrete implementations that will be
 * bridged into EdgeProofPort in a future @totemsdk/edge update.
 */

export type {
  ProofKind,
  ProofSubject,
  EvidenceRef,
  AnchorRef,
  AnchoredProof,
  ProofAnchorVerificationInput,
  ProofAnchorVerifierResult,
  ProofAnchorVerifier,
  VerifyAnchorOptions,
  ProofAnchorVerificationResult,
  VerifyProofWithAnchoringOptions,
  ProofAnchoringVerifyResult,
  ProofLink,
  UnsignedProof,
  SignedProof,
  ProofVerifyResult,
  ProofOperationResult,
  ProofProviderCapability,
  ProofProvider,
  SigningIndices,
} from './types.js';

export { sha3_256 } from '@totemsdk/core';

export {
  toHex,
  canonicalJson,
  computeProofId,
  hashProofPayload,
  hashEvidence,
} from './canonical.js';

export type { CreateProofParams } from './proof.js';
export {
  createProof,
  signProof,
  signWithLease,
  verifyProofSignature,
  verifyProofPayload,
  verifyProof,
  verifyProofIdIntegrity,
  verifyProofWithAnchoring,
} from './proof.js';

export {
  createAnchorCommitment,
  createAnchoredProof,
  attachAnchor,
  matchesAnchorCommitment,
  verifyAnchorRef,
  verifyAnchorWithVerifier,
} from './anchor.js';

export type { CreateManifestProofParams } from './manifest-proof.js';
export {
  createManifestProof,
  createManifestProofFor,
  manifestContentId,
  verifyManifestProof,
} from './manifest-proof.js';

export type { CreateIdentityProofParams } from './identity-proof.js';
export {
  createIdentityProof,
  verifyIdentityProof,
} from './identity-proof.js';

// Oracle observation policy / quorum / aggregation runtime (RFC-048 §3.1, OMP-18)
export { ORACLE_OBSERVATION_DOMAIN, applyOraclePolicy, medianAtoms } from './oracle-policy.js';
export type {
  OracleObservationV1,
  OraclePolicy,
  OracleAggregation,
  VerifiedObservationSetV1,
  OraclePolicyResult,
  ApplyOraclePolicyOptions,
} from './oracle-policy.js';
