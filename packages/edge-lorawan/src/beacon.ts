/**
 * Chain-tip announcement: an unauthenticated LoRaWAN hint and a signed record.
 *
 * A WOTS signature is kilobytes; the smallest LoRaWAN uplink is 19 bytes. The
 * two therefore cannot be the same object (RFC-091 §8, D25):
 *
 *  - `TipHint` is 17 bytes and **unauthenticated**. A forged hint can only
 *    trigger a fetch; it can never move the caller's tip.
 *  - `SignedTipRecord` is 177 bytes with a 64-byte signature under a pinned
 *    beacon key. It fits EU868 DR4+/US915 DR3+; below that it travels over BLE.
 *
 * `evaluateTipRecord` returns `fetch`, never `advance`: the caller still has to
 * fetch and validate the block through its normal path. That is the whole
 * point of the split, and it is expressed in the return type.
 */
export const TIP_HINT_VERSION = 1;
export const TIP_HINT_BYTES = 17;
export const TIP_RECORD_VERSION = 1;
/** version + network + height + tip + prev + generatedAt + keyId + signature. */
export const TIP_RECORD_BYTES = 177;
export const TIP_RECORD_SIGNED_BYTES = TIP_RECORD_BYTES - 64;

const HASH_BYTES = 32;
const TAG_BYTES = 8;
const KEY_ID_BYTES = 32;
const SIGNATURE_BYTES = 64;

export interface TipHint {
  networkId: number;
  height: number;
  /** Truncated tip identity; only used to decide whether to fetch the record. */
  tipTag: Uint8Array;
}

export interface SignedTipRecord {
  networkId: number;
  height: number;
  tipHash: Uint8Array;
  prevHash: Uint8Array;
  /** Wall-clock milliseconds when the record was produced. */
  generatedAt: number;
  signerKeyId: Uint8Array;
  signature: Uint8Array;
}

export interface TipHintPolicy {
  networkId: number;
  /** Highest height the caller already has. */
  lastHeight: number;
}

export interface TipBeaconVerifier {
  /** Verify `signature` over `message` with the pinned `publicKey`. */
  verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean | Promise<boolean>;
}

export interface TipRecordPolicy {
  verifier: TipBeaconVerifier;
  /** Pinned beacon key, distinct from the wallet's WOTS identity. */
  publicKey: Uint8Array;
  /** Key id the caller expects in the record. */
  signerKeyId: Uint8Array;
  networkId: number;
  /** Highest height the caller already has. */
  lastHeight: number;
  /** Maximum accepted age of `generatedAt`. */
  maxAgeMs: number;
  now: number;
  /** Tolerated clock skew into the future (default 60 s). */
  maxClockSkewMs?: number;
}

export type TipIgnoreReason =
  | 'wrong-network'
  | 'stale'
  | 'future'
  | 'not-newer'
  | 'wrong-key'
  | 'bad-signature';

export type TipBeaconDecision =
  | { kind: 'ignore'; reason: TipIgnoreReason }
  | { kind: 'fetch'; height: number; tipHash: Uint8Array };

function asBytes(value: Uint8Array, length: number, name: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`${name} must be ${length} bytes`);
  }
  return value;
}

function asU32(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must be a uint32`);
  }
  return value;
}

function writeU64(view: DataView, offset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('u64 value must be a safe nonnegative integer');
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  view.setUint32(offset, hi);
  view.setUint32(offset + 4, lo);
}

function readU64(view: DataView, offset: number): number {
  return view.getUint32(offset) * 0x100000000 + view.getUint32(offset + 4);
}

/** The 8-byte tag the hint carries for a tip hash. */
export function tipTagOf(tipHash: Uint8Array): Uint8Array {
  return asBytes(tipHash, HASH_BYTES, 'tipHash').slice(0, TAG_BYTES);
}

export function makeTipHint(record: Pick<SignedTipRecord, 'networkId' | 'height' | 'tipHash'>): TipHint {
  return {
    networkId: record.networkId,
    height: record.height,
    tipTag: tipTagOf(record.tipHash),
  };
}

export function encodeTipHint(hint: TipHint): Uint8Array {
  const out = new Uint8Array(TIP_HINT_BYTES);
  const view = new DataView(out.buffer);
  out[0] = TIP_HINT_VERSION;
  view.setUint32(1, asU32(hint.networkId, 'networkId'));
  view.setUint32(5, asU32(hint.height, 'height'));
  out.set(asBytes(hint.tipTag, TAG_BYTES, 'tipTag'), 9);
  return out;
}

export function decodeTipHint(bytes: Uint8Array): TipHint {
  if (!(bytes instanceof Uint8Array) || bytes.length !== TIP_HINT_BYTES) {
    throw new Error(`tip hint must be ${TIP_HINT_BYTES} bytes`);
  }
  if (bytes[0] !== TIP_HINT_VERSION) throw new Error(`unsupported tip hint version ${bytes[0]}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    networkId: view.getUint32(1),
    height: view.getUint32(5),
    tipTag: bytes.slice(9, 9 + TAG_BYTES),
  };
}

/** Canonical bytes covered by the signature (everything except the signature). */
export function tipRecordMessage(record: Omit<SignedTipRecord, 'signature'>): Uint8Array {
  const out = new Uint8Array(TIP_RECORD_SIGNED_BYTES);
  const view = new DataView(out.buffer);
  out[0] = TIP_RECORD_VERSION;
  view.setUint32(1, asU32(record.networkId, 'networkId'));
  view.setUint32(5, asU32(record.height, 'height'));
  out.set(asBytes(record.tipHash, HASH_BYTES, 'tipHash'), 9);
  out.set(asBytes(record.prevHash, HASH_BYTES, 'prevHash'), 41);
  writeU64(view, 73, record.generatedAt);
  out.set(asBytes(record.signerKeyId, KEY_ID_BYTES, 'signerKeyId'), 81);
  return out;
}

export function encodeTipRecord(record: SignedTipRecord): Uint8Array {
  const message = tipRecordMessage(record);
  const signature = asBytes(record.signature, SIGNATURE_BYTES, 'signature');
  const out = new Uint8Array(TIP_RECORD_BYTES);
  out.set(message, 0);
  out.set(signature, message.length);
  return out;
}

export function decodeTipRecord(bytes: Uint8Array): SignedTipRecord {
  if (!(bytes instanceof Uint8Array) || bytes.length !== TIP_RECORD_BYTES) {
    throw new Error(`tip record must be ${TIP_RECORD_BYTES} bytes`);
  }
  if (bytes[0] !== TIP_RECORD_VERSION) throw new Error(`unsupported tip record version ${bytes[0]}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    networkId: view.getUint32(1),
    height: view.getUint32(5),
    tipHash: bytes.slice(9, 41),
    prevHash: bytes.slice(41, 73),
    generatedAt: readU64(view, 73),
    signerKeyId: bytes.slice(81, 81 + KEY_ID_BYTES),
    signature: bytes.slice(TIP_RECORD_SIGNED_BYTES),
  };
}

/**
 * Decide what a hint is allowed to do. There is deliberately no `advance`
 * outcome: a hint is unauthenticated and can only cause a fetch.
 */
export function evaluateTipHint(hint: TipHint, policy: TipHintPolicy): 'ignore' | 'fetch' {
  if (hint.networkId !== policy.networkId) return 'ignore';
  return hint.height > policy.lastHeight ? 'fetch' : 'ignore';
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Verify a signed record and decide whether to fetch. A valid record always
 * yields `fetch`; the chain advances only after normal block validation.
 */
export async function evaluateTipRecord(
  record: SignedTipRecord,
  policy: TipRecordPolicy,
): Promise<TipBeaconDecision> {
  if (record.networkId !== policy.networkId) return { kind: 'ignore', reason: 'wrong-network' };
  if (record.height <= policy.lastHeight) return { kind: 'ignore', reason: 'not-newer' };
  if (!sameBytes(record.signerKeyId, policy.signerKeyId)) return { kind: 'ignore', reason: 'wrong-key' };

  const skew = policy.maxClockSkewMs ?? 60_000;
  if (record.generatedAt > policy.now + skew) return { kind: 'ignore', reason: 'future' };
  if (policy.now - record.generatedAt > policy.maxAgeMs) return { kind: 'ignore', reason: 'stale' };

  const message = tipRecordMessage(record);
  let valid = false;
  try {
    valid = await policy.verifier.verify(policy.publicKey, message, record.signature);
  } catch {
    valid = false;
  }
  if (!valid) return { kind: 'ignore', reason: 'bad-signature' };
  return { kind: 'fetch', height: record.height, tipHash: record.tipHash.slice() };
}

/** Uplink FRMPayload limit by region/data rate (LoRaWAN Regional Parameters). */
const MAX_UPLINK_BY_REGION: Record<string, number[]> = {
  EU868: [51, 51, 51, 115, 242, 242, 242, 242],
  US915: [19, 61, 133, 250, 250, 250, 250, 250],
  AU915: [51, 51, 51, 115, 242, 242, 242, 242],
  AS923: [51, 51, 51, 115, 242, 242, 242, 242],
  IN865: [51, 51, 51, 115, 242, 242, 242, 242],
  KR920: [51, 51, 51, 115, 242, 242, 242, 242],
};

export function maxUplinkPayload(region: string, dataRate: number): number | undefined {
  const table = MAX_UPLINK_BY_REGION[region.trim().toUpperCase()];
  if (!table || !Number.isInteger(dataRate) || dataRate < 0 || dataRate >= table.length) return undefined;
  return table[dataRate];
}

/** The 17-byte hint fits every region and data rate in the table. */
export function hintFits(region: string, dataRate: number): boolean {
  const limit = maxUplinkPayload(region, dataRate);
  return limit !== undefined && limit >= TIP_HINT_BYTES;
}

/** The 177-byte record needs EU868 DR4+ / US915 DR3+ (or BLE). */
export function recordFits(region: string, dataRate: number): boolean {
  const limit = maxUplinkPayload(region, dataRate);
  return limit !== undefined && limit >= TIP_RECORD_BYTES;
}
