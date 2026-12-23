/**
 * Canonical JSON and plain hex helpers for identity hashing/signing.
 *
 * Re-exported from `@totemsdk/core`: the legacy sorted-key encoder and
 * lowercase, unprefixed hex are frozen for historical commitments.
 * `bytesToHex` from core adds a `0x` prefix — do not use it for identity IDs.
 */
export { canonicalJson, toHex } from '@totemsdk/core';
