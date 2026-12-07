/**
 * chain-provider/coin-proof.ts — exact Minima CoinProof verification.
 *
 * `coinexport` returns two views of the same evidence: `coinproof` (JSON,
 * convenient but lossy — MiniNumber.toString() strips trailing zeros) and
 * `data` (the serialized CoinProof). A coin's MMR leaf hashes the *serialized*
 * coin and the amount's exact scale, so verifying the JSON view alone can both
 * accept a fabricated coin and reject a real fractional one. R3-DEP-7.
 *
 * Layout (Minima Java):
 *   Coin: coinid hash, address hash, amount MiniNumber, tokenid hash,
 *         storestate byte, MMREntryNumber (MiniNumber scale + MiniData),
 *         spent byte, created MiniNumber, state count, StateVariables,
 *         token flag (+ Token when set).
 *   MMRProof: blocktime MiniNumber, chunk count, then each chunk
 *         (isLeft byte, sibling hash, sibling value MiniNumber).
 */

import {
  MINIMA_DECIMALS,
  amountToAtoms,
  bytesToHex,
  decodeMx,
  hexToBytes,
  javaHashAllObjects,
  writeMiniData,
  writeMiniNumber,
} from '@totemsdk/core';

export interface RawMiniNumber {
  scale: number;
  unscaled: bigint;
  /** The exact wire bytes (scale, length, unscaled). */
  bytes: Uint8Array;
}

export interface ParsedCoinProof {
  coin: {
    coinId: string;
    address: string;
    tokenId: string;
    amount: RawMiniNumber;
    /** The coin's serialized bytes, exactly as they appear in the proof. */
    bytes: Uint8Array;
  };
  chunks: Array<{ isLeft: boolean; data: Uint8Array; value: RawMiniNumber }>;
}

const ZERO = new Uint8Array([0x00, 0x01, 0x00]);
const ONE = new Uint8Array([0x00, 0x01, 0x01]);

function truncated(): never {
  throw new Error('truncated coin proof');
}

function need(data: Uint8Array, offset: number, length: number): void {
  if (offset + length > data.length) truncated();
}

function readLength(data: Uint8Array, offset: number): number {
  need(data, offset, 4);
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

function readBytes(data: Uint8Array, offset: number): { bytes: Uint8Array; next: number } {
  const length = readLength(data, offset);
  need(data, offset + 4, length);
  return { bytes: data.slice(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function readMiniNumber(data: Uint8Array, offset: number): { value: RawMiniNumber; next: number } {
  need(data, offset, 2);
  const scale = data[offset];
  const length = data[offset + 1];
  need(data, offset + 2, length);
  let unscaled = 0n;
  for (const byte of data.slice(offset + 2, offset + 2 + length)) {
    unscaled = (unscaled << 8n) | BigInt(byte);
  }
  return {
    value: { scale, unscaled, bytes: data.slice(offset, offset + 2 + length) },
    next: offset + 2 + length,
  };
}

function readByte(data: Uint8Array, offset: number): number {
  need(data, offset, 1);
  return data[offset];
}

/** MiniByte port, MiniByte type, then a type-specific payload. */
function skipStateVariable(data: Uint8Array, offset: number): number {
  readByte(data, offset); // port
  const type = readByte(data, offset + 1);
  const start = offset + 2;
  switch (type) {
    case 8: // BOOL
      return start + 1;
    case 1: // HEX (MiniData)
    case 4: // STRING (MiniString)
      return readBytes(data, start).next;
    case 2: // NUMBER
      return readMiniNumber(data, start).next;
    default:
      throw new Error(`unknown state variable type ${type}`);
  }
}

/** Token: coinid hash, script, scale, amount, name, created. */
function skipToken(data: Uint8Array, offset: number): number {
  let next = readBytes(data, offset).next; // coinid
  next = readBytes(data, next).next; // script (MiniString)
  next = readMiniNumber(data, next).next; // scale
  next = readMiniNumber(data, next).next; // minima amount
  next = readBytes(data, next).next; // name (MiniString)
  return readMiniNumber(data, next).next; // created
}

/** Parse the serialized `coinexport` CoinProof. Throws on malformed bytes. */
export function parseSerializedCoinProof(data: Uint8Array): ParsedCoinProof {
  const coinId = readBytes(data, 0);
  const address = readBytes(data, coinId.next);
  const amount = readMiniNumber(data, address.next);
  const tokenId = readBytes(data, amount.next);
  let offset = tokenId.next;

  offset += 1; // storestate MiniByte
  offset = readMiniNumber(data, offset).next; // MMREntryNumber scale
  offset = readBytes(data, offset).next; // MMREntryNumber unscaled
  offset += 1; // spent MiniByte
  offset = readMiniNumber(data, offset).next; // block created

  const stateCount = readMiniNumber(data, offset);
  offset = stateCount.next;
  if (Number(stateCount.value.unscaled) > data.length) truncated();
  for (let i = 0; i < Number(stateCount.value.unscaled); i++) {
    offset = skipStateVariable(data, offset);
  }

  const hasToken = readByte(data, offset) === 1;
  offset += 1;
  if (hasToken) offset = skipToken(data, offset);

  const coinEnd = offset;
  offset = readMiniNumber(data, offset).next; // MMRProof.blocktime
  const chunkCount = readMiniNumber(data, offset);
  offset = chunkCount.next;
  if (Number(chunkCount.value.unscaled) > data.length) truncated();

  const chunks: ParsedCoinProof['chunks'] = [];
  for (let i = 0; i < Number(chunkCount.value.unscaled); i++) {
    const isLeft = readByte(data, offset) === 1;
    offset += 1;
    const hash = readBytes(data, offset);
    offset = hash.next;
    const value = readMiniNumber(data, offset);
    offset = value.next;
    chunks.push({ isLeft, data: hash.bytes, value: value.value });
  }

  return {
    coin: {
      coinId: bytesToHex(coinId.bytes),
      address: bytesToHex(address.bytes),
      tokenId: bytesToHex(tokenId.bytes),
      amount: amount.value,
      bytes: data.slice(0, coinEnd),
    },
    chunks,
  };
}

function sumMiniNumbers(left: RawMiniNumber, right: RawMiniNumber): RawMiniNumber {
  const scale = Math.max(left.scale, right.scale);
  if (scale > MINIMA_DECIMALS) throw new Error(`MiniNumber scale ${scale} exceeds ${MINIMA_DECIMALS}`);
  const unscaled = left.unscaled * 10n ** BigInt(scale - left.scale)
    + right.unscaled * 10n ** BigInt(scale - right.scale);
  return { scale, unscaled, bytes: writeMiniNumber(unscaled, scale) };
}

/** Recompute the MMR root from the serialized coin and its proof chunks. */
export function computeCoinProofRoot(proof: ParsedCoinProof): Uint8Array {
  let current = {
    data: javaHashAllObjects(ZERO, proof.coin.bytes, proof.coin.amount.bytes),
    value: proof.coin.amount,
  };
  for (const chunk of proof.chunks) {
    const left = chunk.isLeft ? chunk : current;
    const right = chunk.isLeft ? current : chunk;
    const value = sumMiniNumbers(left.value, right.value);
    const data = javaHashAllObjects(
      ONE,
      writeMiniData(left.data),
      writeMiniData(right.data),
      value.bytes,
    );
    current = { data, value };
  }
  return current.data;
}

function rootBytes(value: string): Uint8Array | null {
  const raw = value.trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]{64}$/i.test(raw)) return null;
  return hexToBytes(raw);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Verify the serialized CoinProof's root against a caller-supplied MMR root. */
export function verifySerializedCoinProof(proof: ParsedCoinProof, expectedRoot: string): boolean {
  const root = rootBytes(expectedRoot);
  if (!root) return false;
  try {
    return bytesEqual(computeCoinProofRoot(proof), root);
  } catch {
    return false;
  }
}

function normalizeHex(value: string): string {
  const raw = value.trim();
  try {
    return bytesToHex(/^mx/i.test(raw) ? decodeMx(raw) : hexToBytes(raw));
  } catch {
    return '';
  }
}

function amountAtoms(value: RawMiniNumber): bigint {
  if (value.scale > MINIMA_DECIMALS) throw new Error('amount scale too large');
  return value.unscaled * 10n ** BigInt(MINIMA_DECIMALS - value.scale);
}

/**
 * Bind the serialized coin to the JSON coin the deposit gate evaluated. The
 * proof is only evidence for the fields the gate reads: id, owner, token and
 * amount. A mismatch is a fabricated response, not a proof.
 */
export function serializedCoinMatches(
  proof: ParsedCoinProof,
  coin: { coinid: string; address: string; miniaddress?: string; tokenid: string; amount: string },
): boolean {
  if (normalizeHex(proof.coin.coinId) !== normalizeHex(coin.coinid)) return false;
  if (normalizeHex(proof.coin.tokenId) !== normalizeHex(coin.tokenid)) return false;
  const owner = normalizeHex(coin.address) || normalizeHex(coin.miniaddress ?? '');
  if (!owner || normalizeHex(proof.coin.address) !== owner) return false;
  try {
    return amountAtoms(proof.coin.amount) === amountToAtoms(coin.amount);
  } catch {
    return false;
  }
}
