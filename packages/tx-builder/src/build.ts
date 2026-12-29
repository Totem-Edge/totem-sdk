/**
 * @totemsdk/tx-builder/build
 *
 * Canonical Minima transaction + witness assembly.
 *
 * This is the edge-capable path: build the transaction locally, assemble the
 * complete witness (signatures, coin proofs, script proofs), serialize it for
 * `txnimport`, and sign the digest with a local signer. No node-side
 * `txncreate`/`txnbasics` is required.
 */

import {
  hexToBytes,
  concat,
  mxToHex,
  sha3_256,
  serializeRealMMRProof,
  writeMiniData,
  writeMiniNumber,
  writeMiniString,
  serializeTransactionObject as serializeTransaction,
  precomputeTransactionCoinID,
  type MinimaCoin,
  type MinimaTransaction,
  type StateVariable,
  type RawStateVariable,
} from '@totemsdk/core';
import {
  deduplicateScriptDescriptors,
  serializeScriptProofWithProof,
  toNodeScript,
  computeScriptAddress,
  type ExternalSignature,
  type MMRProof,
  type ScriptDescriptor,
  type StateValue,
} from '@totemsdk/core/scripts';
import type { EnhancedBuildParams } from './enhanced-types.js';
import { parseDecimalToBigInt } from './coin-selection.js';

export interface EnhancedBuildResult {
  transaction: MinimaTransaction;
  digestTx: Uint8Array;
  digestTxHex: string;
  serialized: Uint8Array;
  serializedHex: string;
  scriptDescriptors: ScriptDescriptor[];
  extraScripts: Map<string, string>;
  coinProofsHex: string[];
}

export interface WotsSignatureProofHex {
  leafPubkey: string;
  signature: string;
  mmrProof: string;
}

/**
 * Hierarchical per-address TreeKey signature data.
 *
 * `proofs` is the Root→L1→L2→DATA chain; each `mmrProof` is already serialized
 * in the Minima MMR proof wire format (the extension returns it that way).
 */
export interface WotsSignatureData {
  addressIndex?: number;
  l1?: number;
  l2?: number;
  rootPublicKey: string;
  hierarchical: boolean;
  proofs: WotsSignatureProofHex[];
}

export interface WitnessSections {
  signatures: Uint8Array;
  coinProofs: Uint8Array;
  scriptProofs: Uint8Array;
}

const MINIMA_TOKEN_ID = new Uint8Array([0x00]);
const ZERO_TXPOWID = new Uint8Array([0x00]);
const ZERO_HASH = new Uint8Array(32);

function addressBytes(address: string): Uint8Array {
  const hex = address.startsWith('Mx') || address.startsWith('mx') ? mxToHex(address) : address;
  const clean = hex.replace(/^0x/i, '');
  if (clean.length % 2 !== 0) throw new Error(`Invalid address hex: ${address}`);
  const bytes = hexToBytes(clean);
  // Never pad or cut: a shorter or longer value is a different address from the one that was shown and checked.
  if (bytes.length !== 32) throw new Error(`Address must be exactly 32 bytes: ${address}`);
  return bytes;
}

/** PandaPools fork: an output may also go to the 10-byte PandaPools registry address (never an input). */
function outputAddressBytes(address: string): Uint8Array {
  if (/^0x50414e4441504f4f4c53$/i.test(address)) return hexToBytes(address.slice(2));
  return addressBytes(address);
}

function tokenIdBytes(tokenId?: string): Uint8Array {
  if (!tokenId) return MINIMA_TOKEN_ID;
  const clean = tokenId.replace(/^0x/i, '');
  return hexToBytes(clean);
}

function hex0x(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function stateValueToVariable(sv: StateValue): StateVariable {
  return { port: sv.port, value: sv.value, type: sv.type };
}


/**
 * Byte-exact fields of the Coin at the head of a serialized CoinProof (the
 * `coinexport` payload: Coin || MMRProof).
 *
 * A node compares a transaction input with the Coin inside its CoinProof, and a
 * token coin must carry its Token details: KISS VM reads token amounts through
 * the token scale (GETINAMT / GETOUTAMT / VERIFYOUT) and the node rejects a
 * token coin that has none. Building inputs from the caller's decimal fields
 * with `token: null` therefore produced transactions that could never spend
 * or create a token coin. The slices here are copied verbatim from the proof
 * that goes into the witness, so the input is the same coin by construction.
 */
interface ProofCoinFields {
  coinId: Uint8Array;
  address: Uint8Array;
  rawAmountBytes: Uint8Array;
  tokenId: Uint8Array;
  storeState: boolean;
  rawMmrEntryBytes: Uint8Array;
  mmrEntryNumber: bigint;
  spent: boolean;
  rawBlockCreatedBytes: Uint8Array;
  state: RawStateVariable[];
  rawTokenData?: Uint8Array;
}

const STATE_HEX = 1, STATE_NUMBER = 2, STATE_STRING = 4, STATE_BOOL = 8;

function coinFieldsFromProof(proofHex: string): ProofCoinFields {
  const data = hexToBytes(proofHex.replace(/^0x/i, ''));
  let o = 0;
  const need = (n: number) => {
    if (n < 0 || o + n > data.length) throw new Error('CoinProof: unexpected end of data');
  };
  const u32 = () => {
    need(4);
    const v = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0;
    o += 4;
    return v;
  };
  const miniData = () => { const n = u32(); need(n); const b = data.slice(o, o + n); o += n; return b; };
  const skipMiniData = () => { const n = u32(); need(n); o += n; };
  const miniNumberRaw = () => { need(2); const n = 2 + data[o + 1]; need(n); const b = data.slice(o, o + n); o += n; return b; };
  const byte = () => { need(1); return data[o++]; };
  const toBig = (b: Uint8Array) => { let v = 0n; for (const x of b) v = (v << 8n) | BigInt(x); return v; };

  const coinId = miniData();
  const address = miniData();
  const rawAmountBytes = miniNumberRaw();
  const tokenId = miniData();
  const storeState = byte() === 1;
  const mmrStart = o;
  miniNumberRaw();
  const mmrEntryNumber = toBig(miniData());
  const rawMmrEntryBytes = data.slice(mmrStart, o);
  const spent = byte() === 1;
  const rawBlockCreatedBytes = miniNumberRaw();

  const stateCount = Number(toBig(miniNumberRaw().slice(2)));
  if (stateCount > 256) throw new Error('CoinProof: implausible state count');
  const state: RawStateVariable[] = [];
  for (let i = 0; i < stateCount; i++) {
    const port = byte();
    const type = byte();
    const start = o;
    if (type === STATE_HEX || type === STATE_STRING) skipMiniData();
    else if (type === STATE_NUMBER) miniNumberRaw();
    else if (type === STATE_BOOL) byte();
    else throw new Error('CoinProof: unknown state variable type ' + type);
    state.push({ port, type, rawData: data.slice(start, o) } as RawStateVariable);
  }

  let rawTokenData: Uint8Array | undefined;
  if (byte() === 1) {
    const start = o;
    skipMiniData();   // token coinid
    skipMiniData();   // token script
    miniNumberRaw();  // scale
    miniNumberRaw();  // total amount
    skipMiniData();   // name
    miniNumberRaw();  // created
    rawTokenData = data.slice(start, o);
  }
  return { coinId, address, rawAmountBytes, tokenId, storeState, rawMmrEntryBytes, mmrEntryNumber, spent, rawBlockCreatedBytes, state, rawTokenData };
}

/** Exact comparison of a declared decimal amount with a serialized MiniNumber (scale byte, length byte, unscaled big-endian). */
function amountEqualsMiniNumber(declared: string, raw: Uint8Array): boolean {
  if (typeof declared !== 'string' || !/^\d+(?:\.\d+)?$/.test(declared)) return false;
  const [w, fr = ''] = declared.split('.');
  let dUnits = BigInt(w + fr), dScale = fr.length;
  let pUnits = 0n;
  for (let i = 2; i < raw.length; i++) pUnits = (pUnits << 8n) | BigInt(raw[i]);
  let pScale = raw[0];
  if (pScale > 127) return false; // negative scale is never produced for coin amounts
  if (dScale < pScale) { dUnits *= 10n ** BigInt(pScale - dScale); dScale = pScale; }
  else if (pScale < dScale) { pUnits *= 10n ** BigInt(dScale - pScale); }
  return dUnits === pUnits;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Build a Minima transaction from enhanced inputs/outputs and transaction state.
 *
 * Amounts are decimal strings (Minima scale handled at serialization time), not
 * pre-scaled integers.
 */
export function buildTransaction(params: EnhancedBuildParams): EnhancedBuildResult {
  const { inputs, outputs, transactionState, linkHash } = params;
  if (!inputs || inputs.length === 0) throw new Error('No input coins provided');
  if (!outputs || outputs.length === 0) throw new Error('No output coins provided');

  // A node rejects an unbalanced transaction, so failing here turns a late,
  // opaque broadcast error into a build error the caller can fix. Value may
  // leave as an explicit burn; it may never be created.
  const sums = (coins: Array<{ amount?: string; tokenId?: string }>) => {
    const totals = new Map<string, bigint>();
    for (const coin of coins) {
      const token = (coin.tokenId ?? '0x00').toLowerCase();
      let amount: bigint;
      try {
        // Amounts are decimal MINIMA text (R1); parse them exactly instead of
        // using BigInt, which rejects any fractional value.
        amount = parseDecimalToBigInt(coin.amount ?? '0');
      } catch {
        throw new Error(`Invalid amount '${String(coin.amount)}' for token ${token}`);
      }
      if (amount < 0n) {
        // CAN-017: a negative output could offset a positive one and still
        // balance, producing a coin with a nonsensical amount.
        throw new Error(`Negative amount '${String(coin.amount)}' for token ${token}`);
      }
      totals.set(token, (totals.get(token) ?? 0n) + amount);
    }
    return totals;
  };
  const inputTotals = sums(inputs);
  for (const [token, total] of sums(outputs)) {
    const available = inputTotals.get(token) ?? 0n;
    if (total > available) {
      throw new Error(
        `Unbalanced transaction: outputs ${total} exceed inputs ${available} for token ${token}`,
      );
    }
  }

  // Token details per token id, taken from the input CoinProofs (see coinFieldsFromProof).
  const tokenDataById = new Map<string, Uint8Array>();

  const inputCoins: MinimaCoin[] = inputs.map((input) => {
    if (input.coinProofHex) {
      const p = coinFieldsFromProof(input.coinProofHex);
      const wantId = hexToBytes(input.coinId.replace(/^0x/i, ''));
      if (!sameBytes(p.coinId, wantId)) throw new Error('CoinProof does not match input coin ' + input.coinId);
      if (!sameBytes(p.address, addressBytes(input.address))) throw new Error('CoinProof address does not match input ' + input.coinId);
      if (!sameBytes(p.tokenId, tokenIdBytes(input.tokenId))) throw new Error('CoinProof token does not match input ' + input.coinId);
      // The wallet's spending-limit check trusts the declared amounts, so they must be the coin's real amounts.
      if (!amountEqualsMiniNumber(String(input.amount), p.rawAmountBytes)) throw new Error('CoinProof amount does not match input ' + input.coinId);
      if (p.rawTokenData) tokenDataById.set(hex0x(p.tokenId), p.rawTokenData);
      return {
        coinId: p.coinId,
        address: p.address,
        amount: input.amount || '0',
        tokenId: p.tokenId,
        token: null,
        storeState: p.storeState,
        state: p.state,
        mmrEntryNumber: p.mmrEntryNumber,
        spent: p.spent,
        created: 0n,
        rawAmountBytes: p.rawAmountBytes,
        rawMmrEntryBytes: p.rawMmrEntryBytes,
        rawBlockCreatedBytes: p.rawBlockCreatedBytes,
        rawTokenData: p.rawTokenData,
      };
    }
    return {
    coinId: (() => {
      const clean = input.coinId.replace(/^0x/i, '');
      const bytes = hexToBytes(clean);
      const padded = new Uint8Array(32);
      padded.set(bytes.slice(0, 32));
      return padded;
    })(),
    address: addressBytes(input.address),
    amount: input.amount || '0',
    tokenId: tokenIdBytes(input.tokenId),
    token: null,
    storeState: input.scriptDescriptor.storeState || false,
    state: (input.scriptDescriptor.stateVariables ?? []).map(stateValueToVariable),
    mmrEntryNumber: 0n,
    spent: false,
    created: 0n,
    };
  });

  // With proofs attached this is a real spend: a token output with no token details can never be valid.
  if (inputs.some((i) => i.coinProofHex)) {
    for (const output of outputs) {
      const id = tokenIdBytes(output.tokenId);
      const native = id.length === 1 && id[0] === 0x00;
      if (!native && !tokenDataById.has(hex0x(id))) {
        throw new Error('No input CoinProof carries token details for output token ' + hex0x(id));
      }
    }
  }

  // PandaPools fork: a coin at the registry address can never be spent, so only the fixed announce amount, once.
  const toRegistry = outputs.filter((o) => /^0x50414e4441504f4f4c53$/i.test(String(o.address)));
  if (toRegistry.length > 1 || toRegistry.some((o) => (o.amount || '0') !== '0.000000001' || !(tokenIdBytes(o.tokenId).length === 1 && tokenIdBytes(o.tokenId)[0] === 0x00))) {
    throw new Error('The PandaPools registry address takes one output of exactly 0.000000001 MINIMA');
  }

  const outputCoins: MinimaCoin[] = outputs.map((output) => ({
    coinId: ZERO_HASH,
    address: outputAddressBytes(output.address),
    amount: output.amount || '0',
    tokenId: tokenIdBytes(output.tokenId),
    token: null,
    rawTokenData: tokenDataById.get(hex0x(tokenIdBytes(output.tokenId))),
    storeState: output.storeState || false,
    state: (output.state ?? []).map(stateValueToVariable),
    mmrEntryNumber: 0n,
    spent: false,
    created: 0n,
  }));

  const transaction: MinimaTransaction = {
    linkHash: linkHash || ZERO_TXPOWID,
    inputs: inputCoins,
    outputs: outputCoins,
    state: (transactionState ?? []).map(stateValueToVariable),
  };

  const scriptDescriptors = inputs.map((input) => input.scriptDescriptor);
  const extraScripts = new Map<string, string>();
  for (const descriptor of scriptDescriptors) {
    if (!descriptor.extraScripts) continue;
    for (const [script, proof] of descriptor.extraScripts) extraScripts.set(script, proof);
  }

  const coinProofsHex = inputs
    .map((input) => input.coinProofHex)
    .filter((proof): proof is string => Boolean(proof));

  // Java's txnpost/ txnsign path precomputes output coin IDs before the
  // transaction digest is signed. Without this the signer and the node hash
  // different bytes and the node reports SIGNATURE FAIL.
  precomputeTransactionCoinID(transaction);

  const serialized = serializeTransaction(transaction);
  const digestTx = sha3_256(serialized);

  return {
    transaction,
    digestTx,
    digestTxHex: hex0x(digestTx),
    serialized,
    serializedHex: hex0x(serialized),
    scriptDescriptors,
    extraScripts,
    coinProofsHex,
  };
}

function serializeSignatureProof(
  publicKey: Uint8Array,
  signature: Uint8Array,
  proof: MMRProof,
): Uint8Array {
  return concat(writeMiniData(publicKey), writeMiniData(signature), serializeRealMMRProof(proof));
}

function serializeSignature(signatureProofs: Uint8Array[]): Uint8Array {
  return concat(
    writeMiniNumber(BigInt(signatureProofs.length), 0),
    ...signatureProofs,
  );
}

function readMiniNumber(bytes: Uint8Array, offset: number): { value: bigint; bytesRead: number } {
  const length = (bytes[offset + 1] << 24) | (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 8) | bytes[offset + 4];
  if (length === 0) return { value: 0n, bytesRead: 5 };
  const data = bytes.slice(offset + 5, offset + 5 + length);
  let value = 0n;
  for (const b of data) value = (value << 8n) | BigInt(b);
  return { value, bytesRead: 5 + length };
}

function parseMMRProofHex(proofHex: string): MMRProof {
  const bytes = hexToBytes(proofHex);
  let offset = 0;
  const blockTime = readMiniNumber(bytes, offset);
  offset += blockTime.bytesRead;
  const chainLength = readMiniNumber(bytes, offset);
  offset += chainLength.bytesRead;
  const chunks = [];
  for (let i = 0; i < Number(chainLength.value); i += 1) {
    const isLeft = bytes[offset] === 1;
    offset += 1;
    const dataLength = (bytes[offset] << 24) | (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    const data = bytes.slice(offset, offset + dataLength);
    offset += dataLength;
    const value = readMiniNumber(bytes, offset);
    offset += value.bytesRead;
    chunks.push({ isLeft, mmrData: { data, value: value.value } });
  }
  return { chunks };
}

/**
 * Serialize the three Minima witness sections:
 *
 *   [Signature count][Signature…]
 *   [CoinProof count][CoinProof…]
 *   [ScriptProof count][ScriptProof…]
 *
 * `coinProofsHex` must be the serialized `coinexport` payload. Script proofs are
 * derived from each input's `ScriptDescriptor`; extra MAST scripts are appended.
 */
export function serializeWitness(
  wotsData: WotsSignatureData | undefined,
  coinProofsHex: string[],
  scriptDescriptors: ScriptDescriptor[],
  extraScripts?: Map<string, string>,
  externalSignatures?: ExternalSignature[],
): Uint8Array {
  const parts: Uint8Array[] = [];

  if (wotsData) {
    if (!wotsData.proofs || wotsData.proofs.length === 0) {
      throw new Error('WotsSignatureData requires a hierarchical proofs array');
    }
    const validExternal = (externalSignatures ?? []).filter((sig) => sig.validated);
    parts.push(writeMiniNumber(BigInt(1 + validExternal.length), 0));

    const signatureProofs = wotsData.proofs.map((proof) =>
      concat(
        writeMiniData(hexToBytes(proof.leafPubkey)),
        writeMiniData(hexToBytes(proof.signature)),
        hexToBytes(proof.mmrProof),
      ),
    );
    parts.push(serializeSignature(signatureProofs));

    for (const ext of validExternal) {
      parts.push(
        serializeSignature([
          serializeSignatureProof(
            hexToBytes(ext.publicKey),
            hexToBytes(ext.signature),
            ext.proof ?? { chunks: [] },
          ),
        ]),
      );
    }
  } else {
    parts.push(writeMiniNumber(0n, 0));
  }

  parts.push(writeMiniNumber(BigInt(coinProofsHex.length), 0));
  for (const proofHex of coinProofsHex) parts.push(hexToBytes(proofHex));

  const allScriptProofs: Uint8Array[] = [];
  for (const descriptor of deduplicateScriptDescriptors(scriptDescriptors).values()) {
    // The node derives the ScriptProof address from the script bytes. Use the
    // same canonical form used to derive the coin address.
    const canonical = toNodeScript(descriptor.script);
    allScriptProofs.push(
      serializeScriptProofWithProof(canonical, descriptor.mastProof ?? { chunks: [] }),
    );
  }
  if (extraScripts) {
    for (const [script, proofHex] of extraScripts) {
      allScriptProofs.push(
        serializeScriptProofWithProof(
          toNodeScript(script),
          proofHex ? parseMMRProofHex(proofHex) : { chunks: [] },
        ),
      );
    }
  }
  parts.push(writeMiniNumber(BigInt(allScriptProofs.length), 0));
  for (const proof of allScriptProofs) parts.push(proof);

  return concat(...parts);
}

/** Serialize a TxnRow for `txnimport`: MiniString(id) + Transaction + Witness. */
export function serializeForTxnImport(
  txId: string,
  transaction: MinimaTransaction,
  witness: Uint8Array,
): Uint8Array {
  return concat(writeMiniString(txId), serializeTransaction(transaction), witness);
}

/**
 * Build the canonical ScriptProof bytes for a single script (empty MMR proof).
 * This is the local equivalent of the node's `ScriptProof(script)` constructor
 * and of `txninput scriptmmr:true`.
 */
export function buildScriptProof(script: string): Uint8Array {
  return serializeScriptProofWithProof(toNodeScript(script), { chunks: [] });
}

/** Address (hex data) for a script, matching the node's `Address(script)`. */
export function scriptAddress(script: string): string {
  return computeScriptAddress(script);
}

/**
 * Compute the transaction digest a signer must sign.
 */
export function transactionSigningDigestHex(params: EnhancedBuildParams): string {
  return buildTransaction(params).digestTxHex;
}
