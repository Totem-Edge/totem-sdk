import { F, hex } from '@totemsdk/core';
import type { PaymentRequest } from './types.js';

/**
 * Generate a random 32-byte preimage, compute SHA3-256(preimage) as the
 * hashlock, and return a PaymentRequest that is ready to share.
 *
 * The returned PaymentRequest includes the `preimage` field so the payer
 * can call executeMultiHopPayment.  Strip `preimage` before forwarding the
 * request to intermediaries.
 *
 * Compatible with Bare/Pear environments: uses globalThis.crypto.getRandomValues
 * (Web Crypto API, available in Node ≥18, browsers, and Pear/Bare runtimes).
 */
export interface PaymentRequestLimits {
  /** Absolute cap on total single-token routing fees (atoms). */
  maxFee?: bigint;
  /** Output-denominated cross-token spend cap (input asset, atoms). */
  maxInputAmount?: bigint;
  /** Minimum output accepted on a cross-token payment (output asset, atoms). */
  minAmountOut?: bigint;
}

export function buildPaymentRequest(
  amount:       bigint,
  tokenId:      string,
  expiryBlock:  bigint,
  description?: string,
  limits?:      bigint | PaymentRequestLimits,
): PaymentRequest {
  const preimageBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(preimageBytes);
  const preimage = '0x' + hex(preimageBytes);
  const hashlock = '0x' + hex(F(preimageBytes));
  // A bare bigint is the historical maxFee argument.
  const resolved: PaymentRequestLimits = typeof limits === 'bigint'
    ? { maxFee: limits }
    : (limits ?? {});

  return {
    hashlock,
    preimage,
    amount,
    tokenId,
    expiryBlock,
    description,
    ...(resolved.maxFee !== undefined ? { maxFee: resolved.maxFee } : {}),
    ...(resolved.maxInputAmount !== undefined ? { maxInputAmount: resolved.maxInputAmount } : {}),
    ...(resolved.minAmountOut !== undefined ? { minAmountOut: resolved.minAmountOut } : {}),
  };
}

/**
 * Recipient-side variant: generates a payment request for the token they want
 * to receive.  The API is identical to buildPaymentRequest — the distinction
 * is conceptual (recipient generates hashlock; sender sources liquidity).
 */
export function buildCrossTokenRequest(
  amountOut:    bigint,
  tokenOut:     string,
  expiryBlock:  bigint,
  description?: string,
): PaymentRequest {
  return buildPaymentRequest(amountOut, tokenOut, expiryBlock, description);
}
