/**
 * Deterministic random streams for experiments (RFC-style seam, no SDK contract).
 *
 * The SDK deliberately has no RNG. Simulations must therefore supply their own,
 * and it must be *reproducible* and *stream-separated*:
 *
 *   - A master seed plus a stream label derives a 32-bit stream seed through
 *     `RNG_ALGORITHM`. The derivation is versioned so a future change is a new
 *     algorithm id, never a silent behavioural change.
 *   - Every independent stochastic mechanism (arrival process, service time,
 *     device latency, failure draws) gets its own stream. Two mechanisms that
 *     share a stream are correlated in ways the model does not intend.
 *   - Nothing here is cryptographic. It must never be used to derive keys,
 *     nonces or signing material.
 */

import { hashCanonicalStrict } from '../../../packages/core/dist/index.js';

/** Versioned stream-derivation identity, recorded in experiment evidence. */
export const RNG_ALGORITHM = 'totem:experiment:rng/v1';

/**
 * Derive a 32-bit stream seed from a master seed and a stream label.
 *
 * The SDK has no RNG, so the experiment owns the stream derivation — but it
 * hashes through the SDK canonical hash (`RNG_ALGORITHM` is the domain), not a
 * bespoke digest. Taking the first 32 bits of the hex digest is deliberate:
 * the output feeds a non-cryptographic PRNG and never a key or nonce.
 */
export function deriveStreamSeed(masterSeed, streamLabel) {
  const hex = hashCanonicalStrict(RNG_ALGORITHM, {
    master: String(masterSeed),
    stream: String(streamLabel),
  });
  return parseInt(hex.slice(0, 8), 16);
}

/**
 * mulberry32 — small, fast, well-distributed 32-bit PRNG with a state of one
 * word. Deterministic across platforms and Node versions because it is pure
 * integer arithmetic, unlike `Math.random()`.
 */
export function mulberry32(seed32) {
  let a = seed32 >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A named stream: the primitive generator plus its recorded seed. */
export function openStream(masterSeed, streamLabel) {
  const seed32 = deriveStreamSeed(masterSeed, streamLabel);
  const next = mulberry32(seed32);
  return { label: String(streamLabel), seed32, next };
}

/**
 * Exponential inter-arrival / service sample from a uniform stream.
 * `u` is drawn in (0,1) to keep `ln(1-u)` finite.
 */
export function exponential(stream, rate) {
  if (!(rate > 0)) throw new Error(`exponential: rate must be positive, got ${rate}`);
  let u = stream.next();
  if (u <= 0) u = Number.EPSILON;
  return -Math.log(1 - u) / rate;
}

/** Integer in [0, bound). Used for discrete choice, not for cryptography. */
export function integerBelow(stream, bound) {
  if (!Number.isInteger(bound) || bound <= 0) throw new Error('integerBelow: bound must be a positive integer');
  return Math.floor(stream.next() * bound);
}
