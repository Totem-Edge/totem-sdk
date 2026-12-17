/**
 * Pure validation/planning for `TOTEM_SEND_COMPLEX` requests.
 *
 * Normalizes the outputs that are displayed for approval and executed, rejects
 * output fields the complex builder cannot represent, and computes exact
 * per-token output totals (never floating-point sums across tokens).
 */

import type { TotemTransactionErrorCode } from './TotemSendTransactionTypes';
import { computeExactTokenTotals, type DAppTokenTotal } from './tokenTotals';
export type { DAppTokenTotal } from './tokenTotals';

export interface DAppComplexOutputPlan {
  address: string;
  amount: string;
  tokenId: string;
  storeState?: boolean;
  state?: unknown[];
}

export interface DAppComplexTransactionPlan {
  outputs: DAppComplexOutputPlan[];
  /** Exact total output amount per tokenId. */
  tokenTotals: DAppTokenTotal[];
  primaryOutput: DAppComplexOutputPlan;
  /** Exact total for the primary output's token. */
  primaryTokenTotal: string;
}

export interface DAppComplexPlanResult {
  ok: boolean;
  plan?: DAppComplexTransactionPlan;
  error?: string;
  errorCode?: TotemTransactionErrorCode;
}

const ALLOWED_OUTPUT_KEYS = new Set(['address', 'amount', 'tokenId', 'storeState', 'state']);
function fail(error: string, errorCode: TotemTransactionErrorCode): DAppComplexPlanResult {
  return { ok: false, error, errorCode };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function buildDAppComplexTransactionPlan(buildParams: unknown): DAppComplexPlanResult {
  if (!buildParams || typeof buildParams !== 'object' || Array.isArray(buildParams)) {
    return fail('buildParams object required', 'INVALID_REQUEST');
  }

  const bp = buildParams as Record<string, unknown>;

  if (!Array.isArray(bp.inputs) || bp.inputs.length === 0) {
    return fail('buildParams.inputs must be a non-empty array', 'INVALID_REQUEST');
  }

  if (!Array.isArray(bp.outputs) || bp.outputs.length === 0) {
    return fail('buildParams.outputs must be a non-empty array', 'INVALID_REQUEST');
  }

  for (let i = 0; i < bp.inputs.length; i++) {
    const input = bp.inputs[i] as Record<string, unknown> | null;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return fail(`inputs[${i}] requires coinId, address, and amount`, 'INVALID_REQUEST');
    }
    if (!isNonEmptyString(input.coinId) || !isNonEmptyString(input.address) || !isNonEmptyString(input.amount)) {
      return fail(`inputs[${i}] requires coinId, address, and amount`, 'INVALID_REQUEST');
    }
    const sd = input.scriptDescriptor as Record<string, unknown> | null;
    if (
      !sd ||
      typeof sd !== 'object' ||
      Array.isArray(sd) ||
      !isNonEmptyString(sd.scriptType) ||
      !isNonEmptyString(sd.script)
    ) {
      return fail(`inputs[${i}].scriptDescriptor requires scriptType and script`, 'INVALID_REQUEST');
    }
  }

  const outputs: DAppComplexOutputPlan[] = [];

  for (let i = 0; i < bp.outputs.length; i++) {
    const output = bp.outputs[i] as Record<string, unknown> | null;
    if (!output || typeof output !== 'object' || Array.isArray(output)) {
      return fail(`outputs[${i}] must be an object`, 'INVALID_REQUEST');
    }
    if (!isNonEmptyString(output.address) || !isNonEmptyString(output.amount)) {
      return fail(`outputs[${i}] requires address and amount`, 'INVALID_REQUEST');
    }

    for (const key of Object.keys(output)) {
      if (!ALLOWED_OUTPUT_KEYS.has(key) && output[key] !== undefined) {
        return fail(
          `outputs[${i}].${key} is not supported by TOTEM_SEND_COMPLEX`,
          'UNSUPPORTED_OUTPUT_FEATURE'
        );
      }
    }

    if (output.tokenId !== undefined && typeof output.tokenId !== 'string') {
      return fail(`outputs[${i}].tokenId must be a string`, 'INVALID_REQUEST');
    }
    if (output.storeState !== undefined && typeof output.storeState !== 'boolean') {
      return fail(`outputs[${i}].storeState must be a boolean`, 'INVALID_REQUEST');
    }
    if (output.state !== undefined && !Array.isArray(output.state)) {
      return fail(`outputs[${i}].state must be an array`, 'INVALID_REQUEST');
    }

    const tokenId = (output.tokenId as string | undefined) || '0x00';
    outputs.push({
      address: output.address as string,
      amount: output.amount as string,
      tokenId,
      ...(typeof output.storeState === 'boolean' ? { storeState: output.storeState } : {}),
      ...(Array.isArray(output.state) ? { state: output.state } : {}),
    });
  }

  const totalsResult = computeExactTokenTotals(outputs);
  if (!totalsResult.ok || !totalsResult.totals) {
    return fail(totalsResult.error || 'outputs contain invalid amounts', 'INVALID_REQUEST');
  }
  const totals = totalsResult.totals;
  const primaryOutput = outputs[0];
  const primaryTokenTotal = totals.find((t) => t.tokenId === primaryOutput.tokenId)?.amount ?? '0';

  return {
    ok: true,
    plan: {
      outputs,
      tokenTotals: totals,
      primaryOutput,
      primaryTokenTotal,
    },
  };
}
