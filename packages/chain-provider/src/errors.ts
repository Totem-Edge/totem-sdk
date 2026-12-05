/**
 * A chain read failed at the transport or parse layer.
 *
 * Callers must be able to tell "the node says this does not exist" from "I
 * could not ask". Collapsing both to `null` lets a 500, a timeout or a
 * malformed response be reported as an absent transaction, a reorged anchor or
 * a missing settlement.
 */
export class ChainUnavailableError extends Error {
  readonly code = 'CHAIN_UNAVAILABLE';

  constructor(operation: string, options?: { cause?: unknown }) {
    super(`chain provider unavailable during ${operation}`);
    this.name = 'ChainUnavailableError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}
