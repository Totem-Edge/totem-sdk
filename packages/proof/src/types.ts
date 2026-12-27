/**
 * @totemsdk/proof — Type definitions
 *
 * Pure schema — no network, no DHT, no blockchain submission.
 */

/**
 * Minimal signing indices matching @totemsdk/wots-lease's SigningIndices.
 * Kept here so signWithLease can accept any structurally compatible provider
 * without a hard dependency on @totemsdk/wots-lease.
 */
export interface SigningIndices {
  addressIndex: number;
  l1: number;
  l2: number;
}

export type ProofKind =
  | 'attestation'
  | 'ownership'
  | 'capability'
  | 'revocation'
  | 'delegation'
  | 'manifest'
  | 'identity'
  | 'custom';

export interface ProofSubject {
  id: string;
  kind: string;
  address?: string;
  metadata?: Record<string, unknown>;
}

export interface EvidenceRef {
  id: string;
  kind: string;
  hash: string;
  metadata?: Record<string, unknown>;
}

export interface AnchorRef {
  provider: string;
  hash: string;
  txId?: string;
  confirmedAt?: number;
  metadata?: Record<string, unknown>;
}

export interface ProofLink {
  proofId: string;
  kind: string;
}

export interface UnsignedProof {
  proofId: string;
  kind: ProofKind;
  subject: ProofSubject;
  issuer: string;
  issuedAt: number;
  expiresAt?: number;
  evidence?: EvidenceRef[];
  links?: ProofLink[];
  payload?: Record<string, unknown>;
}

/**
 * A proof after WOTS signing.
 *
 * `signature.message` is optional debug-only metadata — it is NEVER used as
 * the source of truth during verification. The digest is always recomputed
 * from the canonical JSON of the unsigned proof fields.
 */
export interface SignedProof extends UnsignedProof {
  signature: {
    address: string;
    publicKey: string;
    signature: string;
    message?: string;
  };
  /**
   * @deprecated Post-hoc, unverified metadata hint only. `verifyProof` ignores
   * this field and its contents are outside the WOTS-signed region. Use
   * `AnchoredProof` (`createAnchoredProof`) plus `verifyAnchorWithVerifier`
   * for a separately verified anchor record.
   */
  anchor?: AnchorRef;
  rootIdentityProof?: string;
}

/**
 * A signed proof paired with an anchor record outside the signed envelope.
 * The anchor is post-hoc metadata until checked with a verifier.
 */
export interface AnchoredProof {
  proof: SignedProof;
  anchor: AnchorRef;
}

export interface ProofVerifyResult {
  /**
   * True only when proofId integrity, WOTS signature and expiry checks pass.
   * It does NOT assert anchoring, chain finality, or issuer-address policy.
   */
  valid: boolean;
  expired?: boolean;
  reason?: string;
  signerAddress?: string;
}

/** Input passed to a caller-supplied anchor verifier. */
export interface ProofAnchorVerificationInput extends AnchorRef {
  proofId: string;
  commitment: string;
}

/** Verdict returned by an anchor verifier (provider, chain, or proofgraph). */
export interface ProofAnchorVerifierResult {
  valid: boolean;
  status?: string;
  confirmations?: number;
  confirmedAt?: number;
  reason?: string;
}

/**
 * Structural verifier interface for account/chain anchoring checks.
 * A `@totemsdk/proofgraph` `AnchorVerifier` is compatible with this shape.
 */
export interface ProofAnchorVerifier {
  verify(
    anchor: ProofAnchorVerificationInput,
  ): Promise<ProofAnchorVerifierResult> | ProofAnchorVerifierResult;
}

export interface VerifyAnchorOptions {
  /** Require the anchor record to carry a non-empty txId. Default: true. */
  requireTxId?: boolean;
  /** Require the verifier to report at least this many confirmations. */
  minConfirmations?: number;
  /** Require the verifier to report status === 'confirmed'. Default: false. */
  requireConfirmedStatus?: boolean;
}

export interface ProofAnchorVerificationResult {
  commitmentMatches: boolean;
  txIdPresent: boolean;
  verified: boolean;
  status?: string;
  confirmations?: number;
  confirmedAt?: number;
  reason?: string;
}

export interface VerifyProofWithAnchoringOptions extends VerifyAnchorOptions {
  graceMs?: number;
  now?: number;
}

/**
 * Composite verification report. Each obligation is reported separately so a
 * caller cannot confuse signer consent with anchoring or chain finality.
 */
export interface ProofAnchoringVerifyResult {
  proofValid: boolean;
  signatureValid: boolean;
  proofIdValid: boolean;
  payloadValid: boolean;
  expired: boolean;
  signerAddress?: string;
  proofReason?: string;
  anchorPresent: boolean;
  anchorCommitmentValid: boolean;
  anchorVerified: boolean;
  anchorStatus?: string;
  anchorConfirmations?: number;
  anchorConfirmedAt?: number;
  anchorReason?: string;
  reasons: string[];
}

export interface ProofOperationResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  providerRef?: string;
}

export type ProofProviderCapability =
  | 'hash:stamp'
  | 'hash:check'
  | 'hash:verify'
  | 'proof:anchor'
  | 'proof:check'
  | 'proof:verify';

export interface ProofProvider {
  readonly capabilities: ProofProviderCapability[];
  stampHash?(params: { hash: string }): Promise<ProofOperationResult>;
  checkHash?(params: { hash: string }): Promise<ProofOperationResult>;
  verifyHash?(params: { hash: string; reportRequired?: boolean }): Promise<ProofVerifyResult>;
  anchorProof?(signedProof: SignedProof): Promise<ProofOperationResult>;
  checkProof?(signedProof: SignedProof): Promise<ProofOperationResult>;
  verifyProof?(signedProof: SignedProof, options?: { skipLocalVerification?: boolean }): Promise<ProofVerifyResult>;
}
