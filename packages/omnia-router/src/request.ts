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

const LIMIT_KEYS = new Set(['maxFee', 'maxInputAmount', 'minAmountOut']);

function assertLimit(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new Error(`${name} must be a non-negative bigint atom amount`);
  }
}

function normalizeLimits(limits?: bigint | PaymentRequestLimits): PaymentRequestLimits {
  if (limits === undefined) return {};
  if (typeof limits === 'bigint') {
    assertLimit('maxFee', limits);
    return { maxFee: limits };
  }
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('payment request limits must be a bigint or a PaymentRequestLimits object');
  }
  for (const key of Object.keys(limits)) {
    if (!LIMIT_KEYS.has(key)) {
      throw new Error(`unknown payment request limit: ${key}`);
    }
  }
  const resolved: PaymentRequestLimits = {};
  if (limits.maxFee !== undefined) {
    assertLimit('maxFee', limits.maxFee);
    resolved.maxFee = limits.maxFee;
  }
  if (limits.maxInputAmount !== undefined) {
    assertLimit('maxInputAmount', limits.maxInputAmount);
    resolved.maxInputAmount = limits.maxInputAmount;
  }
  if (limits.minAmountOut !== undefined) {
    assertLimit('minAmountOut', limits.minAmountOut);
    resolved.minAmountOut = limits.minAmountOut;
  }
  return resolved;
}

function resolveLimits(
  limits?: bigint | PaymentRequestLimits,
  legacyMaxInputAmount?: bigint,
): PaymentRequestLimits {
  const resolved = normalizeLimits(limits);
  if (legacyMaxInputAmount !== undefined) {
    assertLimit('maxInputAmount', legacyMaxInputAmount);
    if (resolved.maxInputAmount !== undefined && resolved.maxInputAmount !== legacyMaxInputAmount) {
      throw new Error(
        `conflicting maxInputAmount values: ${resolved.maxInputAmount.toString()} and ${legacyMaxInputAmount.toString()}`,
      );
    }
    resolved.maxInputAmount = legacyMaxInputAmount;
  }
  return resolved;
}

/**
 * Attach payer-authorised financial limits to an existing (for example
 * recipient-created) request without changing its payment terms.
 */
export function attachPaymentLimits(
  request: PaymentRequest,
  limits: PaymentRequestLimits,
): PaymentRequest {
  const resolved = normalizeLimits(limits);
  for (const key of Object.keys(resolved) as Array<keyof PaymentRequestLimits>) {
    const value = resolved[key];
    const existing = request[key];
    if (existing !== undefined && value !== undefined && existing !== value) {
      throw new Error(`conflicting ${key} value on payment request`);
    }
  }
  return { ...request, ...resolved };
}

export function buildPaymentRequest(
  amount:       bigint,
  tokenId:      string,
  expiryBlock:  bigint,
  description?: string,
  limits?:      bigint | PaymentRequestLimits,
  /**
   * Deprecated sixth-argument compatibility: historical callers passed
   * `maxFee` fifth and `maxInputAmount` sixth. Preserve it rather than silently
   * discarding a financial constraint.
   */
  legacyMaxInputAmount?: bigint,
): PaymentRequest {
  const preimageBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(preimageBytes);
  const preimage = '0x' + hex(preimageBytes);
  const hashlock = '0x' + hex(F(preimageBytes));
  const resolved = resolveLimits(limits, legacyMaxInputAmount);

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
 * Optional limits are accepted for callers that construct both sides; a payer
 * receiving an invoice should attach their own limits with `attachPaymentLimits`.
 */
export function buildCrossTokenRequest(
  amountOut:    bigint,
  tokenOut:     string,
  expiryBlock:  bigint,
  description?: string,
  limits?:      bigint | PaymentRequestLimits,
  legacyMaxInputAmount?: bigint,
): PaymentRequest {
  return buildPaymentRequest(
    amountOut,
    tokenOut,
    expiryBlock,
    description,
    limits,
    legacyMaxInputAmount,
  );
}
