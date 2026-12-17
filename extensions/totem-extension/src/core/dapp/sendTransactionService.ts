/**
 * Orchestration for `TOTEM_SEND_TRANSACTION` (single-recipient dApp send).
 *
 * The background handler supplies Chrome/wallet dependencies as ports; this
 * module owns the consent/permission/execution sequence and always derives
 * approval, permission checks, execution params, and recording from the same
 * normalized plan.
 */

import {
  buildDAppSendTransactionPlan,
  wotsSendParamsFromPlan,
} from './sendTransactionPlan';

export interface DAppSendTransactionDeps {
  getSite(origin: string): { addressIndex: number } | undefined;
  canExecuteTransaction(
    origin: string,
    intent: unknown,
    tokenId: string,
    amount: string,
  ): { allowed: boolean; reason?: string };
  getTransactionPermission(origin: string): { allowedIntents: unknown[] } | undefined;
  showTransactionApprovalPopup(params: {
    origin: string;
    to: string;
    amount: string;
    tokenId: string;
    intent: string;
    outputs: Array<{ address: string; amount: string; tokenId?: string }>;
  }): Promise<boolean>;
  getAccountByIndex(index: number): { address: string; publicKey?: string; index?: number } | undefined;
  sendViaWots(params: Record<string, unknown>): Promise<{
    error?: string;
    result?: { txpowid?: string };
  }>;
  sendMultiOutput?(
    plan: import('./sendTransactionPlan').DAppSingleSendPlan,
    site: { addressIndex: number },
    account: { address: string },
  ): Promise<{
    error?: string;
    result?: { txpowid?: string };
  }>;
  recordTransaction(origin: string, tokenId: string, amount: string): Promise<void>;
  recordTransactions?(
    origin: string,
    transfers: Array<{ tokenId: string; amount: string }>,
  ): Promise<void>;
  updateLastUsed(origin: string): Promise<void>;
}

export async function executeDAppSendTransaction(
  params: Record<string, unknown> | undefined,
  deps: DAppSendTransactionDeps,
): Promise<Record<string, unknown>> {
  const origin = typeof params?.origin === 'string' ? params.origin : '';
  const txRequest = params?.request;

  if (!origin) {
    return { success: false, error: 'Origin is required', errorCode: 'INVALID_REQUEST' };
  }

  console.log('[TOTEM_SEND_TRANSACTION] Transaction request from:', origin);

  const site = deps.getSite(origin);
  if (!site) {
    return { success: false, error: 'Site not connected. Call TOTEM_CONNECT first.', errorCode: 'SITE_NOT_CONNECTED' };
  }

  const planResult = buildDAppSendTransactionPlan(txRequest);
  if (!planResult.ok || !planResult.plan) {
    return {
      success: false,
      error: planResult.error || 'Invalid transaction request',
      errorCode: planResult.errorCode || 'INVALID_REQUEST',
    };
  }
  const plan = planResult.plan;

  // Permission, approval display, execution, and recording all derive from
  // the same normalized plan. Every output token's exact total is checked.
  for (const total of plan.tokenTotals) {
    const permissionCheck = deps.canExecuteTransaction(
      origin,
      plan.intent,
      total.tokenId,
      total.amount,
    );
    if (!permissionCheck.allowed) {
      console.log('[TOTEM_SEND_TRANSACTION] Permission denied:', permissionCheck.reason);
      const txPerm = deps.getTransactionPermission(origin);
      if (!txPerm) {
        return {
          success: false,
          error: 'Transaction permission required',
          errorCode: 'PERMISSION_DENIED',
          requiresApproval: true,
          requestedIntent: plan.intent,
          requestedToken: total.tokenId,
          requestedAmount: total.amount,
        };
      }
      return {
        success: false,
        error: permissionCheck.reason,
        errorCode: 'PERMISSION_DENIED',
      };
    }
  }

  const isMultiOutput = plan.outputs.length > 1;
  if (isMultiOutput && (!deps.sendMultiOutput || !deps.recordTransactions)) {
    return {
      success: false,
      error: 'Multi-output send execution is not configured',
      errorCode: 'UNSUPPORTED',
    };
  }

  console.log('[TOTEM_SEND_TRANSACTION] Showing approval popup for user confirmation...');
  const approved = await deps.showTransactionApprovalPopup({
    origin,
    to: plan.to,
    amount: isMultiOutput ? plan.primaryTokenTotal : plan.amount,
    tokenId: plan.tokenId,
    intent: plan.intent,
    outputs: plan.outputs.map((output) => ({
      address: output.address,
      amount: output.amount,
      tokenId: output.tokenId,
    })),
  });
  if (!approved) {
    console.log('[TOTEM_SEND_TRANSACTION] User rejected transaction');
    return { success: false, error: 'Transaction rejected by user', errorCode: 'USER_REJECTED' };
  }

  console.log('[TOTEM_SEND_TRANSACTION] User approved transaction, proceeding...');
  console.log('[TOTEM_SEND_TRANSACTION] Permission granted, preparing transaction...');

  const account = deps.getAccountByIndex(site.addressIndex);
  if (!account) {
    return { success: false, error: 'Connected address not found in wallet', errorCode: 'BUILD_FAILED' };
  }

  let executionResult: { error?: string; result?: { txpowid?: string } };
  if (isMultiOutput) {
    executionResult = await deps.sendMultiOutput!(plan, site, account);
    if (executionResult.error) {
      return { success: false, error: executionResult.error, errorCode: 'BUILD_FAILED' };
    }
    await deps.recordTransactions!(
      origin,
      plan.tokenTotals.map((total) => ({ tokenId: total.tokenId, amount: total.amount })),
    );
  } else {
    executionResult = await deps.sendViaWots(wotsSendParamsFromPlan(plan, account.address));
    if (executionResult.error) {
      return { success: false, error: executionResult.error, errorCode: 'BUILD_FAILED' };
    }
    await deps.recordTransaction(origin, plan.tokenId, plan.amount);
  }
  await deps.updateLastUsed(origin);

  console.log('[TOTEM_SEND_TRANSACTION] Transaction successful:', executionResult.result?.txpowid);
  return {
    success: true,
    txpowid: executionResult.result?.txpowid,
    status: 'submitted',
  };
}
