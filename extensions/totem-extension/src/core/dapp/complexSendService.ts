/**
 * Orchestration for `TOTEM_SEND_COMPLEX` (scripted / multi-output dApp send).
 *
 * The background handler supplies unlock/custody gates and Chrome/wallet
 * ports. This module owns validation, permission checks for every output
 * token, approval, build/submit execution, and per-token recording — all from
 * the same normalized plan.
 */

import { sha3_256 } from '@noble/hashes/sha3.js';
import { TOTEM_CHAIN_ID } from '../../constants';
import { normalizeAddrToHex } from '../signing/signDataValidator';
import { hexToMx } from '../utils/minima-base32';
import { buildDAppComplexTransactionPlan } from './complexTransactionPlan';

export interface DAppComplexApprovalParams {
  origin: string;
  to: string;
  amount: string;
  tokenId: string;
  intent: string;
  mode: 'build' | 'submit';
  outputs: Array<{ address: string; amount: string; tokenId?: string }>;
}

export interface DAppComplexTransactionDeps {
  getSite(origin: string): { addressIndex: number } | undefined;
  getAccountByIndex(index: number): { index: number; address: string } | undefined;
  getAllWalletAddresses(): string[];
  getTransactionPermission(origin: string): { allowedIntents: unknown[] } | undefined;
  canExecuteTransactionForIntents(
    origin: string,
    intents: unknown[],
    tokenId: string,
    amount: string,
  ): { allowed: boolean; reason?: string };
  showTransactionApprovalPopup(params: DAppComplexApprovalParams): Promise<boolean>;
  buildUnsigned(
    buildParams: Record<string, unknown>,
    intent: string,
    accountAddress: string,
  ): Promise<{ error?: string; result?: unknown }>;
  sendComplex(
    buildParams: Record<string, unknown>,
    intent: string,
    accountAddress: string,
    perAddressPublicKey?: string,
  ): Promise<{ error?: string; result?: unknown }>;
  getPerAddressPublicKey(index: number): string | undefined;
  recordTransactions(
    origin: string,
    transfers: Array<{ tokenId: string; amount: string }>,
  ): Promise<void>;
  updateLastUsed(origin: string): Promise<void>;
}

function ensureMxAddr(addr: string): string {
  if (!addr) return '';
  if (addr.startsWith('Mx') || addr.startsWith('mx')) return addr;
  if (addr.startsWith('0x') || addr.startsWith('0X')) return hexToMx(addr);
  return addr;
}

function canonicalJson(obj: unknown): string {
  if (obj === null || obj === undefined) return JSON.stringify(obj);
  if (typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const record = obj as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs = sortedKeys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key]));
  return '{' + pairs.join(',') + '}';
}

export async function executeDAppComplexTransaction(
  input: { origin?: unknown; buildParams?: unknown; mode?: 'build' | 'submit' },
  deps: DAppComplexTransactionDeps,
): Promise<Record<string, unknown>> {
  const origin = typeof input.origin === 'string' ? input.origin : '';
  const mode = input.mode === 'build' ? 'build' : 'submit';
  if (!origin) {
    return { success: false, error: 'Origin is required', errorCode: 'INVALID_REQUEST' };
  }

  console.log(`[TOTEM_SEND_COMPLEX] Complex transaction request (mode=${mode}) from:`, origin);

  const site = deps.getSite(origin);
  if (!site) {
    return { success: false, error: 'Site not connected. Call TOTEM_CONNECT first.', errorCode: 'SITE_NOT_CONNECTED' };
  }

  const planResult = buildDAppComplexTransactionPlan(input.buildParams);
  if (!planResult.ok || !planResult.plan) {
    return {
      success: false,
      error: planResult.error || 'Invalid complex transaction request',
      errorCode: planResult.errorCode || 'INVALID_REQUEST',
    };
  }
  const plan = planResult.plan;
  const bp = input.buildParams as Record<string, any>;
  // Approval popup and execution use the same normalized outputs.
  const executionBuildParams = { ...bp, outputs: plan.outputs };

  const account = deps.getAccountByIndex(site.addressIndex);
  if (!account) {
    return { success: false, error: 'Connected account not found', errorCode: 'ACCOUNT_NOT_FOUND' };
  }

  const walletAddressesHex = deps.getAllWalletAddresses().map((a) => normalizeAddrToHex(a));
  const inputAddresses = bp.inputs.map((inp: any) => normalizeAddrToHex(inp.address || ''));
  const ownedInputCount = inputAddresses.filter((a: string) => walletAddressesHex.includes(a)).length;

  if (ownedInputCount === 0) {
    return {
      success: false,
      error: 'None of the input addresses belong to the connected wallet. At least one input must be owned by the signer.',
      errorCode: 'INPUT_OWNERSHIP_VIOLATION',
    };
  }

  const scriptTypes = bp.inputs.map((inp: any) => inp.scriptDescriptor?.scriptType || 'unknown');
  const hasMultisig = scriptTypes.some((t: string) => t === 'multisig' || t === 'multisig_mofn');
  const hasMAST = scriptTypes.some((t: string) => t === 'mast');
  const hasHTLC = scriptTypes.some((t: string) => t === 'htlc');
  const hasExchange = scriptTypes.some((t: string) => t === 'exchange');

  const detectedIntent = hasMultisig ? 'multisig'
    : hasHTLC ? 'htlc'
    : hasExchange ? 'swap'
    : hasMAST ? 'contract_call'
    : 'complex_send';

  const txPerm = deps.getTransactionPermission(origin);
  if (!txPerm || (!txPerm.allowedIntents.includes('complex_send') && !txPerm.allowedIntents.includes(detectedIntent))) {
    return {
      success: false,
      error: `Permission required for "${detectedIntent}" transactions. Grant "complex_send" or "${detectedIntent}" intent.`,
      errorCode: 'PERMISSION_DENIED',
      detectedIntent,
      scriptTypes,
      requiredIntent: 'complex_send',
    };
  }

  // Per-token allowlist and spending limits apply to complex sends too.
  const complexIntents = Array.from(new Set(['complex_send', detectedIntent]));
  for (const total of plan.tokenTotals) {
    const permissionCheck = deps.canExecuteTransactionForIntents(
      origin,
      complexIntents,
      total.tokenId,
      total.amount,
    );
    if (!permissionCheck.allowed) {
      return {
        success: false,
        error: permissionCheck.reason || `Permission denied for token ${total.tokenId}`,
        errorCode: 'PERMISSION_DENIED',
        detectedIntent,
        scriptTypes,
        requestedToken: total.tokenId,
        requestedAmount: total.amount,
      };
    }
  }

  const primaryOutput = plan.primaryOutput;
  const approvalDetails: DAppComplexApprovalParams = {
    origin,
    to: primaryOutput.address,
    amount: plan.primaryTokenTotal,
    tokenId: primaryOutput.tokenId,
    intent: detectedIntent,
    mode,
    outputs: plan.outputs.map((o) => ({
      address: o.address,
      amount: o.amount,
      tokenId: o.tokenId,
    })),
  };

  console.log(`[TOTEM_SEND_COMPLEX] Showing approval popup (mode=${mode}):`, {
    scriptTypes,
    detectedIntent,
    inputCount: bp.inputs.length,
    outputCount: plan.outputs.length,
    ownedInputs: ownedInputCount,
    externalInputs: bp.inputs.length - ownedInputCount,
    totalAmount: plan.primaryTokenTotal,
    tokenTotals: plan.tokenTotals,
  });

  const approved = await deps.showTransactionApprovalPopup(approvalDetails);
  if (!approved) {
    console.log('[TOTEM_SEND_COMPLEX] User rejected complex transaction');
    return { success: false, error: 'Transaction rejected by user', errorCode: 'USER_REJECTED' };
  }

  if (mode === 'build') {
    console.log('[TOTEM_SEND_COMPLEX] Build mode - constructing unsigned transaction blob...');
    const buildResult = await deps.buildUnsigned(
      executionBuildParams,
      detectedIntent,
      account.address,
    );
    if (buildResult.error || !buildResult.result) {
      return {
        success: false,
        error: buildResult.error || 'Build failed',
        errorCode: 'BUILD_FAILED',
      };
    }

    const built = buildResult.result as any;
    const inputCoinProofs =
      Array.isArray(built.inputCoinProofs) && built.inputCoinProofs.length > 0
        ? built.inputCoinProofs.map((proof: any) => ({
            coinId: proof.coinId,
            amount: proof.amount,
            tokenId: proof.tokenId || '0x00',
            address: ensureMxAddr(proof.address),
            proof: proof.proof || null,
          }))
        : bp.inputs.map((inp: any) => ({
            coinId: inp.coinId,
            amount: inp.amount,
            tokenId: inp.tokenId || '0x00',
            address: ensureMxAddr(inp.address),
            proof: inp.coinProof || null,
          }));

    const scriptDescriptors = bp.inputs.map((inp: any) => {
      const sd = inp.scriptDescriptor || {};
      return {
        scriptType: sd.scriptType || 'unknown',
        script: sd.script || '',
        ...(sd.scriptType === 'mast' ? {
          root: sd.root || null,
          branchScript: sd.branchScript || sd.script || '',
          proofPath: sd.proofPath || [],
          extraScripts: sd.extraScripts || [],
        } : {}),
        ...(sd.scriptType === 'multisig' || sd.scriptType === 'multisig_mofn' ? {
          requiredSignatures: sd.requiredSignatures || sd.m || null,
          totalSigners: sd.totalSigners || sd.n || null,
          signerKeys: sd.signerKeys || [],
        } : {}),
      };
    });

    const chainId = TOTEM_CHAIN_ID;
    const unsignedHex = built.unsignedHex || '';
    const digestTx = built.digestTxHex || built.digestTx || '';
    const canonicalBlob = canonicalJson({
      unsignedHex,
      digestTx,
      inputCoinProofs,
      scriptDescriptors,
      chainId,
    });

    let blobHash = '';
    try {
      const hashBytes = sha3_256(new TextEncoder().encode(canonicalBlob));
      blobHash = '0x' + Array.from(hashBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (hashError) {
      console.warn('[TOTEM_SEND_COMPLEX] blobHash computation failed:', hashError);
    }

    const buildPlan = {
      inputs: bp.inputs.map((inp: any) => ({
        coinId: inp.coinId,
        amount: inp.amount,
        tokenId: inp.tokenId || '0x00',
        address: ensureMxAddr(inp.address),
      })),
      outputs: plan.outputs.map((out) => ({
        address: ensureMxAddr(out.address),
        amount: out.amount,
        tokenId: out.tokenId,
      })),
      change: built.changeOutput || null,
      fee: built.fee || null,
    };

    console.log('[TOTEM_SEND_COMPLEX] Build mode complete:', {
      unsignedHexLength: unsignedHex.length,
      digestTx: digestTx.slice(0, 20) + '...',
      blobHash: blobHash.slice(0, 20) + '...',
      inputCount: inputCoinProofs.length,
      scriptDescriptorCount: scriptDescriptors.length,
    });

    return {
      success: true,
      mode: 'build',
      unsignedHex,
      digestTx,
      plan: buildPlan,
      inputCoinProofs,
      scriptDescriptors,
      chainId,
      blobHash,
      detectedIntent,
      scriptTypes,
    };
  }

  console.log('[TOTEM_SEND_COMPLEX] User approved, building enhanced transaction...');
  const complexPerAddressPubkey = deps.getPerAddressPublicKey(account.index);
  const wotsSendResult = await deps.sendComplex(
    executionBuildParams,
    detectedIntent,
    account.address,
    complexPerAddressPubkey,
  );
  if (wotsSendResult.error) {
    return {
      success: false,
      error: wotsSendResult.error,
      errorCode: 'BUILD_FAILED',
    };
  }

  await deps.recordTransactions(
    origin,
    plan.tokenTotals.map((total) => ({ tokenId: total.tokenId, amount: total.amount })),
  );
  await deps.updateLastUsed(origin);

  console.log(
    '[TOTEM_SEND_COMPLEX] Complex transaction successful:',
    (wotsSendResult.result as any)?.txpowid,
  );

  return {
    success: true,
    mode: 'submit',
    txpowid: (wotsSendResult.result as any)?.txpowid,
    status: 'submitted',
    detectedIntent,
    scriptTypes,
    inputCount: bp.inputs.length,
    outputCount: bp.outputs.length,
  };
}
