/**
 * Complex/scripted transaction assembly (TOTEM_SEND_COMPLEX).
 *
 * Uses the existing EnhancedTransactionBuilder and the per-address TreeKey
 * signing path. Works in both provider modes:
 *   - Hawk: proofs from the local node, finalize via node txnimport/txnpost.
 *   - Axia: prepare → /coinproofs → local sign → /finalize.
 *
 * Scope: one wallet-owned signing address per request (the connected spend
 * address). Inputs owned by other parties must carry
 * `scriptDescriptor.externalSignatures`, which are passed through to the
 * witness. Multiple distinct wallet-owned addresses are rejected explicitly
 * rather than producing an incomplete witness.
 */

import {
  buildEnhancedTransaction,
  serializeEnhancedForTxnImport,
  hexToBytes,
  type EnhancedBuildParams,
  type EnhancedCoinInput,
  type EnhancedCoinOutput,
} from './EnhancedTransactionBuilder';
import type { ExternalSignature } from './types/ScriptTypes';
import { TransactionService } from './service';
import { isHawkTransactionMode } from '../providers/activeNode';
import { walletManager } from '../wallet';
import { mxToHex } from '../utils/minima-base32';
import { watermarkStore } from '../stores/WatermarkStore';
import { withSigningLock } from '../stores/signingLock';
import { recordWatermarkMirror } from '../providers/watermarkSafety';

function toHex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function strip0x(value: string): string {
  return value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
}

function ensure0x(value: string): string {
  if (!value) return value;
  return value.startsWith('0x') || value.startsWith('0X') ? value : `0x${value}`;
}

/**
 * The transaction builder and wallet ownership checks operate on 0x addresses.
 * dApps commonly pass Minima `Mx…` addresses (for example, the fee coin from
 * TOTEM_GET_COINS), so normalize those before the builder sees them.
 */
function ensureAddressHex(value: string): string {
  if (!value) return value;
  if (value.startsWith('Mx') || value.startsWith('mx')) return mxToHex(value);
  return ensure0x(value);
}

function proofHexFrom(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (typeof value.data === 'string') return value.data;
    if (typeof value.coinProofHex === 'string') return value.coinProofHex;
    if (typeof value.proof === 'string') return value.proof;
  }
  return undefined;
}

function mapInput(input: any): EnhancedCoinInput {
  const descriptor = input?.scriptDescriptor ?? {};
  const address = ensureAddressHex(input.address);
  const extraScripts =
    descriptor.extraScripts && !(descriptor.extraScripts instanceof Map)
      ? new Map<string, string>(Object.entries(descriptor.extraScripts as Record<string, string>))
      : descriptor.extraScripts;

  return {
    coinId: ensure0x(input.coinId),
    address,
    amount: String(input.amount),
    tokenId: ensure0x(input.tokenId || '0x00'),
    scriptDescriptor: {
      ...descriptor,
      address,
      ...(extraScripts ? { extraScripts } : {}),
    },
    ...(proofHexFrom(input.coinProof) ? { coinProofHex: strip0x(proofHexFrom(input.coinProof)!) } : {}),
  };
}

function mapOutput(output: any): EnhancedCoinOutput {
  return {
    address: ensureAddressHex(output.address),
    amount: String(output.amount),
    tokenId: ensure0x(output.tokenId || '0x00'),
    ...(output.storeState !== undefined ? { storeState: output.storeState } : {}),
    ...(Array.isArray(output.state) ? { state: output.state } : {}),
  };
}

function toEnhancedParams(buildParams: any): EnhancedBuildParams {
  if (!buildParams || !Array.isArray(buildParams.inputs) || buildParams.inputs.length === 0) {
    throw new Error('buildParams.inputs must be a non-empty array');
  }
  if (!Array.isArray(buildParams.outputs) || buildParams.outputs.length === 0) {
    throw new Error('buildParams.outputs must be a non-empty array');
  }

  const inputs = buildParams.inputs.map(mapInput);

  // `STATE(n)` reads the transaction's new state, not the spent coin's state.
  // HTLC descriptors carry the preimage in `stateVariables`; lift those into
  // `transactionState` so the HTLC script can check SHA3(STATE(1)).
  const stateByPort = new Map<number, any>();
  if (Array.isArray(buildParams.transactionState)) {
    for (const sv of buildParams.transactionState) stateByPort.set(Number(sv.port), sv);
  }
  for (const input of inputs) {
    const descriptor = input.scriptDescriptor as any;
    if (
      descriptor?.scriptType === 'htlc' &&
      Array.isArray(descriptor.stateVariables)
    ) {
      for (const sv of descriptor.stateVariables) {
        const port = Number(sv.port);
        if (!stateByPort.has(port)) {
          // The installed @totemsdk/core may encode the preimage as a string;
          // the script hashes raw bytes, so force hex for HTLC state.
          stateByPort.set(port, { ...sv, type: sv.type === 'string' ? 'hex' : sv.type });
        }
      }
      delete descriptor.stateVariables;
    }
  }

  return {
    inputs,
    outputs: buildParams.outputs.map(mapOutput),
    ...(stateByPort.size > 0
      ? { transactionState: [...stateByPort.values()] as any }
      : {}),
    ...(typeof buildParams.linkHash === 'string' && buildParams.linkHash.length > 0
      ? { linkHash: hexToBytes(buildParams.linkHash) }
      : {}),
  };
}

function externalSignaturesFrom(params: EnhancedBuildParams): ExternalSignature[] {
  const out: ExternalSignature[] = [];
  for (const input of params.inputs) {
    const raw = (input.scriptDescriptor as any)?.externalSignatures;
    if (!Array.isArray(raw)) continue;
    for (const sig of raw) {
      if (!sig || typeof sig.publicKey !== 'string' || typeof sig.signature !== 'string') continue;
      out.push({
        publicKey: sig.publicKey,
        signature: sig.signature,
        ...(sig.proof ? { proof: sig.proof } : {}),
        signatureType: sig.signatureType === 'standard' ? 'standard' : 'wots',
        // The SDK's validator is currently a structural stub; the node is the
        // final verifier. Only explicitly-shaped signatures are forwarded.
        validated: true,
      });
    }
  }
  return out;
}

function ownedAddressIndexFor(inputs: EnhancedCoinInput[]): number {
  const indices = new Set<number>();
  for (const input of inputs) {
    const index = walletManager.getAddressIndex(input.address);
    if (index !== null && index !== undefined) indices.add(index);
  }
  if (indices.size === 0) {
    throw new Error('None of the input addresses belong to this wallet');
  }
  if (indices.size > 1) {
    throw new Error(
      'Complex sends from multiple wallet addresses are not supported yet; sign per address with TOTEM_SIGN_DATA and broadcast',
    );
  }
  return [...indices][0];
}

function attachProofs(params: EnhancedBuildParams, proofs: string[]): void {
  params.inputs.forEach((input, index) => {
    if (!input.coinProofHex && proofs[index]) input.coinProofHex = strip0x(proofs[index]);
  });
}

export interface ComplexBuildResult {
  unsignedHex: string;
  digestTxHex: string;
  digestTx: string;
  changeOutput: null;
  fee: null;
  inputCoinProofs: Array<{
    coinId: string;
    amount: string;
    tokenId: string;
    address: string;
    proof: string | null;
  }>;
  scriptDescriptors: any[];
  coinProofsHex: string[];
}

/**
 * Build the unsigned transaction only. Consumes no WOTS keys or leases.
 */
export async function buildComplexUnsigned(buildParams: any): Promise<ComplexBuildResult> {
  const params = toEnhancedParams(buildParams);

  // Hawk can fetch proofs without a lease; Axia build mode relies on the
  // caller-provided `coinProof` because its proof endpoint is lease-scoped.
  if (await isHawkTransactionMode()) {
    const missing = params.inputs.filter((i) => !i.coinProofHex).map((i) => i.coinId);
    if (missing.length > 0) {
      const proofs = await TransactionService.fetchCoinProofs('', params.inputs.map((i) => i.coinId));
      attachProofs(params, proofs);
    }
  }

  const built = buildEnhancedTransaction(params);

  return {
    unsignedHex: toHex(built.serialized),
    digestTxHex: toHex(built.digestTx),
    digestTx: toHex(built.digestTx),
    changeOutput: null,
    fee: null,
    inputCoinProofs: params.inputs.map((input) => ({
      coinId: input.coinId,
      amount: String(input.amount),
      tokenId: input.tokenId || '0x00',
      address: input.address,
      proof: input.coinProofHex ? ensure0x(input.coinProofHex) : null,
    })),
    scriptDescriptors: params.inputs.map((i) => i.scriptDescriptor),
    coinProofsHex: built.coinProofsHex,
  };
}

export interface ComplexSendResult {
  success: true;
  mode: 'submit';
  txpowid: string;
  status: 'submitted';
  detectedIntent?: string;
  inputCount: number;
  outputCount: number;
  /** PandaPools fork: the one-time key position this send consumed. */
  wotsPosition?: { addressIndex: number; l1: number; l2: number };
}

/**
 * Build, sign (this wallet's inputs) and finalize a complex transaction.
 * External signatures supplied by the dApp are forwarded to the witness.
 */
export async function sendComplex(
  buildParams: any,
  detectedIntent?: string,
): Promise<ComplexSendResult> {
  // PandaPools fork: the error says, by where it happened and never by its wording, whether the transaction
  // can have reached the network. Before the hand-over: "Not sent: …" (it cannot go through later).
  // From the hand-over on: "While posting: …" (unknown), so text from a server can never read as "Not sent".
  const stage = { handedOver: false };
  try {
    return await sendComplexStaged(buildParams, detectedIntent, stage);
  } catch (e: any) {
    const m = String(e?.message || e);
    if (stage.handedOver) throw new Error('While posting: ' + m);
    throw new Error(m.startsWith('Not sent: ') ? m : 'Not sent: ' + m);
  }
}

async function sendComplexStaged(
  buildParams: any,
  detectedIntent: string | undefined,
  stage: { handedOver: boolean },
): Promise<ComplexSendResult> {
  const params = toEnhancedParams(buildParams);
  const addressIndex = ownedAddressIndexFor(params.inputs);

  // A one-time key position is spent the moment it signs, whether or not the transaction is later
  // accepted. So it is settled and written down BEFORE anything else is done with the lease:
  //  - a position this wallet reserved itself (own-node mode: the lease is in the local lease store) was
  //    already taken out of circulation by that reservation, and is recorded as used;
  //  - a position handed out by the server is claimed: refused if this wallet already used it or may be
  //    using it right now. A refused lease is abandoned and another is asked for, a few times at most.
  // If the position cannot be recorded, nothing is signed. A crash after this point wastes the position;
  // it can never sign twice.
  const { leaseStore } = await import('../stores/LeaseStore');
  let prepared: any;
  let usedIndices = { addressIndex: 0, l1: 0, l2: 0 };
  for (let attempt = 0; ; attempt++) {
    const txId = `complex-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    prepared = await walletManager.requestLease({ txId, addressIndex });
    if (
      typeof prepared.addressIndex !== 'number' ||
      typeof prepared.l1 !== 'number' ||
      typeof prepared.l2 !== 'number' ||
      !prepared.leaseToken
    ) {
      throw new Error('Lease response is missing signing indices');
    }
    usedIndices = { addressIndex: prepared.addressIndex, l1: prepared.l1, l2: prepared.l2 };
    const own = leaseStore.getByToken(prepared.leaseToken);
    const reservedHere = !!own && !!own.indices && own.indices.addressIndex === usedIndices.addressIndex &&
      own.indices.l1 === usedIndices.l1 && own.indices.l2 === usedIndices.l2;
    try {
      if (reservedHere) {
        await withSigningLock(async () => {
          // A local reservation is good for one signature only: not if it is already recorded as used,
          // and not if its lease is no longer active (a replayed token).
          const aw = watermarkStore.getCurrent()?.addresses[usedIndices.addressIndex];
          if ((aw?.usedIndices || []).some(([u1, u2]) => u1 === usedIndices.l1 && u2 === usedIndices.l2)) {
            throw new Error('One-time key position already used');
          }
          if (own!.status !== 'active') throw new Error('Lease is no longer active');
          await watermarkStore.markUsed(usedIndices);
        });
      }
      else await withSigningLock(() => watermarkStore.claimLeasedPosition(usedIndices));
      break;
    } catch (e: any) {
      if (reservedHere || attempt >= 3) throw new Error('Not signed: ' + String(e?.message || e));
    }
  }
  await recordWatermarkMirror(true).catch(() => {});

  // PandaPools fork: a failure from here up to the hand-over to the network is reported as "Not sent":
  // the transaction never left this wallet, so the caller need not treat its outcome as unknown.
  let built: ReturnType<typeof buildEnhancedTransaction>, signed: any, txnImportHex: string, importId: string;
  try {
  const proofs = await TransactionService.fetchCoinProofs(
    prepared.leaseToken,
    params.inputs.map((i) => i.coinId),
  );
  attachProofs(params, proofs);

  built = buildEnhancedTransaction(params);

  signed = await walletManager.signTransactionPerAddress({
    addressIndex: prepared.addressIndex,
    l1: prepared.l1,
    l2: prepared.l2,
    digestTx: built.digestTxHex,
  });
  if (!signed?.witnessBundle?.rootPublicKey) {
    throw new Error('Failed to sign complex transaction');
  }

  console.log(`[TOTEM_SEND_COMPLEX] WOTS position used: address=${usedIndices.addressIndex} l1=${usedIndices.l1} l2=${usedIndices.l2}`);

  const wotsData = {
    addressIndex: signed.witnessBundle.addressIndex,
    l1: signed.witnessBundle.l1,
    l2: signed.witnessBundle.l2,
    hierarchical: true,
    proofs: signed.witnessBundle.proofs,
    rootPublicKey: signed.witnessBundle.rootPublicKey,
  };

  importId = `totem-${prepared.leaseId || Date.now()}`;
  const txnImportBytes = serializeEnhancedForTxnImport(
    built.transaction,
    importId,
    wotsData,
    built.coinProofsHex,
    built.scriptDescriptors,
    built.extraScripts,
    externalSignaturesFrom(params),
  );
  txnImportHex = toHex(txnImportBytes);
  } catch (e: any) {
    throw new Error('Not sent: ' + String(e?.message || e));
  }

  stage.handedOver = true;
  const finalized = await walletManager.finalizeTransaction({
    leaseToken: prepared.leaseToken,
    signedHex: txnImportHex,
    importId,
  });
  if (!finalized?.txpowid) {
    throw new Error('Finalize returned no txpowid');
  }

  return {
    success: true,
    mode: 'submit',
    txpowid: finalized.txpowid,
    status: 'submitted',
    ...(detectedIntent ? { detectedIntent } : {}),
    inputCount: params.inputs.length,
    outputCount: params.outputs.length,
    wotsPosition: usedIndices,
  } as ComplexSendResult;
}
