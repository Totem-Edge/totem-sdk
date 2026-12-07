/**
 * chain-provider/verify-deposit.ts — Funding-truth verification.
 *
 * "Verified every time means on-chain check," so this module is the single
 * place a deposit's funding is checked: an unspent coin, owned by the LP,
 * for the claimed token and amount. The offline variant anchors a legacy
 * chunk MMR proof against a known root so a peer with a lookup root can
 * re-validate a deposit without reaching the node.
 */

import {
  amountToAtoms,
  bytesToHex,
  calculateProofRoot,
  createMMRDataLeafNode,
  decodeMx,
  hexToBytes,
  minimaCoinFromJson,
  parseMMRProofFromHex,
  serializeCoin,
  sha3_256,
  toHex,
  verifyMMRProof,
} from '@totemsdk/core';
import { confirmationDepth } from './chain-confirmation.js';
import type {
  ChainStateProvider,
  Coin,
  DepositAddressOptions,
  DepositVerification,
  DepositVerifier,
  MmrChunkProof,
  VerifyDepositParams,
} from './types.js';

export const DEPOSIT_ADDRESS_DOMAIN = 'totemsdk/chain-provider/deposit/v1';

/** Reduce an address to its root bytes: Mx addresses decode, 0x-hex roots pass through. */
function rootBytesOf(value: string): Uint8Array | null {
  const v = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(v.replace(/^0x/, ''))) {
    return hexToBytes(v);
  }
  try {
    return decodeMx(v);
  } catch {
    return null;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Normalize ownership comparison (#2): totem-node reports `address`/`miniaddress`
 * as 0x-hex script roots while LPs hold Mx addresses. Either form compares equal.
 */
function addressesEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const ra = rootBytesOf(a);
  const rb = rootBytesOf(b);
  return !!ra && !!rb && bytesEqual(ra, rb);
}

/**
 * Is the coin chain-confirmed? (#7) An unspent coin in the node's mempool has
 * mmrentry '0' and can still be double-spent. treat anything without a positive
 * mmrentry as unconfirmed.
 */
function isConfirmed(coin: Coin): boolean {
  const entry = coin.mmrentry;
  if (entry === undefined || entry === null) return false;
  const num = parseInt(String(entry), 10);
  return Number.isFinite(num) && num > 0;
}

/**
 * The shared all-gates deposit evaluation. Used by the generic `verifyDeposit`
 * and by `MinimaRpcProvider` (which reads the coin proof via `coinexport`).
 */
export function evaluateDeposit(coin: Coin, spent: boolean, params: VerifyDepositParams): DepositVerification {
  const unspent = spent !== true && coin.spent !== true;
  const ownedByOwner = addressesEqual(coin.address, params.ownerAddress) || addressesEqual(coin.miniaddress ?? coin.address, params.ownerAddress);
  const tokenMatches = params.tokenId ? coin.tokenid === params.tokenId : coin.tokenid === '0x00' || coin.tokenid === '0x01';
  // R3-DEP-6: the amount gate uses the same strict parser as the rest of the
  // SDK. A prefix-tolerant comparison accepted '1e6' as 1 and a negative claim
  // as 0, which made every coin sufficient.
  const amountAtoms = (value: string): bigint | null => {
    try {
      return amountToAtoms(value);
    } catch {
      return null;
    }
  };
  let amountSufficient = true;
  if (params.claimedAmount !== undefined) {
    const have = amountAtoms(coin.amount);
    const want = amountAtoms(params.claimedAmount);
    amountSufficient = have !== null && want !== null && have >= want;
  }
  // OMN-054/OMN-124: depth comes from the shared definition. When a tip is
  // supplied it is authoritative — a positive `mmrentry` alone cannot confirm a
  // coin. Without a tip, fall back to the node's chain-presence flag.
  const depthValue = confirmationDepth(coin.created, params.chainTip ?? Number.NaN);
  const depth = depthValue === null ? undefined : depthValue;
  const confirmed = depth !== undefined ? depth >= 1 : isConfirmed(coin);
  const depthSufficient = params.minConfirmations === undefined
    ? true
    : depth !== undefined && depth >= params.minConfirmations;

  const gates = [unspent, ownedByOwner, tokenMatches, amountSufficient, depthSufficient];
  if (params.requireConfirmed) gates.push(confirmed);

  return {
    valid: gates.every(Boolean),
    exists: true,
    unspent,
    confirmed,
    ownedByOwner,
    tokenMatches,
    amountSufficient,
    ...(depth !== undefined ? { confirmations: depth } : {}),
    reason: gates.every(Boolean)
      ? undefined
      : !confirmed && params.requireConfirmed
        ? 'coin is not chain-confirmed'
        : !depthSufficient
          ? 'coin does not meet the required confirmation depth'
          : 'deposit funding check failed',
    coin,
  };
}

export function notFoundResult(reason: string): DepositVerification {
  return {
    valid: false,
    exists: false,
    unspent: false,
    confirmed: false,
    ownedByOwner: false,
    tokenMatches: false,
    amountSufficient: false,
    reason,
  };
}

/**
 * Live deposit check against a chain provider. All gates must hold:
 *  1. the coin exists;
 *  2. it is unspent (confirmed on-chain, never a declared flag);
 *  3. it is owned by `ownerAddress` (Mx or 0x-root form);
 *  4. its tokenid matches (base MINIMA = '0x00' when none is requested);
 *  5. its amount covers `claimedAmount`;
 *  6. when `requireConfirmed` is set, the coin is chain-confirmed.
 */
export async function verifyDeposit(
  provider: Pick<ChainStateProvider, 'getCoin'>,
  params: VerifyDepositParams,
): Promise<DepositVerification> {
  let coin;
  try {
    coin = await provider.getCoin(params.coinId);
  } catch (error) {
    return {
      valid: false,
      exists: false,
      unspent: false,
      confirmed: false,
      ownedByOwner: false,
      tokenMatches: false,
      amountSufficient: false,
      reason: 'unable to reach chain provider',
      error,
    };
  }

  if (!coin) {
    return notFoundResult(`coin ${params.coinId} not found on chain`);
  }

  return evaluateDeposit(coin, coin.spent === true, params);
}

/**
 * Offline verification of a legacy chunk MMR proof against an expected root.
 * Pure function — a peer holding (leafPubkey, proof, root) can re-validate a
 * deposit commitment without node access. The proof is encoded to the wasm
 * contract (hex `data`, decimal-string `value` per chunk).
 */
export function verifyDepositMmrProof(
  leafPubkey: Uint8Array,
  proof: MmrChunkProof,
  expectedRoot: Uint8Array,
): boolean {
  const proofJson = JSON.stringify({
    chunks: proof.chunks.map((c) => ({
      isLeft: c.isLeft,
      mmrData: {
        data: bytesToHex(c.mmrData.data),
        value: c.mmrData.value.toString(),
      },
    })),
  });
  return verifyMMRProof(leafPubkey, proofJson, expectedRoot as never);
}

/** Decode a JSON/wire MMR value without guessing: anything unrecognised is null. */
function proofBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value) && value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Uint8Array.from(value as number[]);
  }
  if (typeof value === 'string') {
    const hex = value.replace(/^0x/i, '').trim();
    if (hex.length > 0 && hex.length % 2 === 0 && /^[0-9a-f]*$/i.test(hex)) {
      return hexToBytes(hex);
    }
  }
  return null;
}

function proofValue(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Normalize the node's `coinproof.proof` into the chunk proof the verifier
 * consumes. The field is `unknown` in the RPC contract: totem-node may return
 * `{ chunks }`, a `proofchain` array, or the serialized hex payload. Anything
 * else is invalid, never a reason to skip the check. R3-DEP-7.
 */
export function normalizeMmrChunkProof(value: unknown): MmrChunkProof | null {
  let candidate = value;
  if (candidate && typeof candidate === 'object' && !(candidate instanceof Uint8Array) && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>;
    if (Array.isArray(record.chunks)) candidate = record.chunks;
    else if (Array.isArray(record.proofchain)) candidate = record.proofchain;
    else if (record.data !== undefined) candidate = record.data;
  }

  if (typeof candidate === 'string' || candidate instanceof Uint8Array) {
    const bytes = proofBytes(candidate);
    if (!bytes) return null;
    try {
      return parseMMRProofFromHex(bytes).proof;
    } catch {
      return null;
    }
  }

  if (!Array.isArray(candidate)) return null;
  const chunks: MmrChunkProof['chunks'] = [];
  for (const raw of candidate) {
    if (!raw || typeof raw !== 'object') return null;
    const chunk = raw as Record<string, unknown>;
    const mmrData = chunk.mmrData as Record<string, unknown> | undefined;
    if (!mmrData) return null;
    const data = proofBytes(mmrData.data);
    const amount = mmrData.value === undefined ? 0n : proofValue(mmrData.value);
    if (!data || amount === null) return null;
    chunks.push({
      isLeft: chunk.isLeft === true,
      mmrData: { data, value: amount },
    });
  }
  return { chunks };
}

/**
 * Rebuild the MMR leaf Minima hashes for a coin proof:
 * `MMRData.CreateMMRDataLeafNode(coin, coin.amount)`. The leaf is the serialized
 * coin, not the bare coin id; the sum value is the coin amount. R3-DEP-7.
 */
function coinProofLeaf(coin: Coin): { data: Uint8Array; value: bigint } | null {
  try {
    const json = { ...coin } as Record<string, unknown>;
    if (typeof json.address === 'string' && !/^0x/i.test(json.address)) {
      json.address = bytesToHex(decodeMx(json.address));
    }
    const minimaCoin = minimaCoinFromJson(json);
    return createMMRDataLeafNode(serializeCoin(minimaCoin), amountToAtoms(minimaCoin.amount));
  } catch {
    return null;
  }
}

/**
 * Verify a coin's exported MMR proof against a root the caller trusts
 * independently of the provider. Returns false for a missing, malformed or
 * mismatched proof — the deposit gate must fail closed, not fall back to the
 * provider's `coin` object. R3-DEP-7.
 */
export function verifyDepositCoinProof(
  coin: Coin,
  proof: unknown,
  expectedRoot: string | Uint8Array,
): boolean {
  const leaf = coinProofLeaf(coin);
  const chunks = normalizeMmrChunkProof(proof);
  const root = typeof expectedRoot === 'string' ? rootBytesOf(expectedRoot) : expectedRoot;
  if (!leaf || !chunks || !root || root.length !== 32) return false;
  try {
    return bytesEqual(calculateProofRoot(leaf, chunks), root);
  } catch {
    return false;
  }
}

/**
 * Deterministic, domain-separated funding address for an LP deposit. In
 * production this is the channel/pool script address the LP pays into and the
 * funding check is run against; keeping it a pure derivation keeps issue #25
 * constructable and checkable without a live script compiler.
 */
export function depositAddressFor(lp: string, opts?: DepositAddressOptions): string {
  const scope = [
    DEPOSIT_ADDRESS_DOMAIN,
    lp,
    opts?.poolId ?? '',
    opts?.tokenId ?? '0x00',
  ].join('|');
  return `Mx${toHex(sha3_256(new TextEncoder().encode(scope))).slice(0, 80)}`;
}

/**
 * Default `DepositVerifier` over any `ChainStateProvider`. The live path uses
 * `getCoin`; the MMR-root path returns `null` unless the base provider knows a
 * root (concrete providers override `getMmrRoot`).
 */
export function withDepositVerifier(provider: ChainStateProvider): ChainStateProvider & DepositVerifier {
  // R3-DEP-7: a provider that can attest a coin proof must be the path used;
  // the generic `getCoin` check cannot see `coinproof.proof`. Delegate the
  // caller-supplied MMR root through instead of silently dropping it.
  const ownVerifier = (provider as unknown as { verifyDeposit?: (params: VerifyDepositParams) => Promise<DepositVerification> }).verifyDeposit;
  const ownRoot = (provider as unknown as { getMmrRoot?: () => Promise<string | null> }).getMmrRoot;
  const verifier: DepositVerifier = {
    verifyDeposit: (params: VerifyDepositParams) =>
      typeof ownVerifier === 'function' ? ownVerifier.call(provider, params) : verifyDeposit(provider, params),
    depositAddressFor,
    getMmrRoot: async () => (typeof ownRoot === 'function' ? ownRoot.call(provider) : null),
    verifyMmrDeposit: (params) => Promise.resolve(verifyDepositMmrProof(params.leafPubkey, params.proof, params.expectedRoot)),
  };
  // Prototype-chain the wrapper onto the provider so class methods stay
  // reachable and `this` still resolves against the original instance (AUD-039).
  return Object.assign(Object.create(provider), verifier);
}

/**
 * Parse a decimal amount — possibly a MiniNumber "decimal.uuid" string — into
 * its whole part and full fractional digit string. The numeric prefix is used
 * and fractional precision is preserved, never truncated (AUD-038).
 */
function splitAmount(decimalOrMinima: string): { whole: bigint; frac: string } {
  const match = /^([0-9]+(?:\.[0-9]+)?)/.exec(decimalOrMinima.trim());
  const num = match ? match[1] : decimalOrMinima.trim();
  if (!num || !/^[0-9]+(\.[0-9]+)?$/.test(num)) return { whole: 0n, frac: '' };
  const [whole, frac] = num.split('.');
  return { whole: BigInt(whole), frac: frac ?? '' };
}

/**
 * Compare two decimal amounts exactly at a common scale derived from the
 * inputs. Neither side is fixed-truncated, so a claim can never be rounded
 * down into passing (AUD-038).
 */
export function compareAmounts(a: string, b: string): number {
  const left = splitAmount(a);
  const right = splitAmount(b);
  if (left.whole < right.whole) return -1;
  if (left.whole > right.whole) return 1;
  const scale = Math.max(left.frac.length, right.frac.length);
  const leftFrac = BigInt(left.frac.padEnd(scale, '0') || '0');
  const rightFrac = BigInt(right.frac.padEnd(scale, '0') || '0');
  if (leftFrac < rightFrac) return -1;
  if (leftFrac > rightFrac) return 1;
  return 0;
}
