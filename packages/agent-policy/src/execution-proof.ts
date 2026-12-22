/**
 * agent-policy/execution-proof.ts — verified-proof gate (RFC-022 Amendment A, A22).
 *
 * `StepReceipt.executionProof` is a host-supplied, opaque value: the governed
 * runtime never signs, so it cannot invent or check a signature by itself. That
 * makes the field a trust-laundering hazard if it is stored verbatim — presence
 * of a value would imply validity.
 *
 * This gate makes the trust boundary explicit and optional:
 *
 *   requireExecutionProof: true  → a proof MUST be present and MUST verify
 *                                  before any commit/settlement is recorded
 *   default (undefined/false)    → historical behaviour: the proof is stored
 *                                  as an opaque reference, unverified
 *
 * Verification happens *before* any state mutation, so a rejected proof leaves
 * the reservation reserved (budget held) rather than settling it.
 */

export interface ExecutionProofGateOptions {
  /** Require a verified execution proof before committing a step. */
  requireExecutionProof?: boolean;
  /**
   * Verify a host-supplied proof. Required when `requireExecutionProof` is set;
   * a throwing or false-returning verifier fails closed.
   */
  verifyExecutionProof?: (proof: unknown) => Promise<boolean> | boolean;
}

export class ExecutionProofRequiredError extends Error {
  constructor() {
    super('execution proof is required before this step can be committed');
    this.name = 'ExecutionProofRequiredError';
  }
}

export class ExecutionProofInvalidError extends Error {
  constructor(reason?: string) {
    super(`execution proof did not verify${reason ? `: ${reason}` : ''}`);
    this.name = 'ExecutionProofInvalidError';
  }
}

export class ExecutionProofGateMisconfiguredError extends Error {
  constructor() {
    super('requireExecutionProof is set but no verifyExecutionProof verifier was configured');
    this.name = 'ExecutionProofGateMisconfiguredError';
  }
}

/**
 * Enforce the execution-proof gate. No-op when the gate is off.
 *
 * @throws {ExecutionProofGateMisconfiguredError} when required without a verifier
 * @throws {ExecutionProofRequiredError} when required and absent
 * @throws {ExecutionProofInvalidError} when the verifier returns false or throws
 */
export async function assertExecutionProof(
  options: ExecutionProofGateOptions | undefined,
  proof: unknown,
): Promise<void> {
  if (!options?.requireExecutionProof) return;
  if (typeof options.verifyExecutionProof !== 'function') {
    throw new ExecutionProofGateMisconfiguredError();
  }
  if (proof === undefined || proof === null) {
    throw new ExecutionProofRequiredError();
  }

  let verified: boolean;
  try {
    verified = await options.verifyExecutionProof(proof);
  } catch (err) {
    throw new ExecutionProofInvalidError(err instanceof Error ? err.message : String(err));
  }
  if (!verified) throw new ExecutionProofInvalidError();
}
