/**
 * Pure normalization/validation for `TOTEM_SEND_TRANSACTION` requests.
 *
 * Everything displayed, permission-checked, recorded, and executed is derived
 * from the returned plan. Single-output sends use the legacy WOTS_SEND path;
 * multi-output sends use the canonical enhanced transaction builder path.
 * Unsupported output fields are rejected explicitly, never silently dropped.
 */

import { parseMinimaAmount } from '../../constants';

/** A hex address that is not exactly 32 bytes would be padded or cut by older builders and pay somewhere
 *  else. Mx addresses are length-checked by the builder itself. */
function is32ByteAddress(addr: string): boolean {
  if (addr.startsWith('Mx') || addr.startsWith('mx')) return true;
  return /^0x[0-9a-fA-F]{64}$/.test(addr);
}
import {
  TOTEM_SEND_TRANSACTION_VERSION,
  type DAppStateVariable,
  type TotemTransactionErrorCode,
} from './TotemSendTransactionTypes';
import { computeExactTokenTotals, type DAppTokenTotal } from './tokenTotals';

export interface DAppSendOutputPlan {
  address: string;
  amount: string;
  tokenId: string;
  state?: DAppStateVariable[];
  storeState?: boolean;
}

export interface DAppSingleSendPlan {
  intent: string;
  to: string;
  amount: string;
  tokenId: string;
  amountBaseUnits: string;
  burnBaseUnits?: string;
  /** Raw display burn amount, when non-zero. */
  burnAmount?: string;
  outputState?: DAppStateVariable[];
  storeState?: boolean;
  transactionState?: DAppStateVariable[];
  /** All outputs shown in approval and executed. */
  outputs: DAppSendOutputPlan[];
  /** Exact total output amount per tokenId. */
  tokenTotals: DAppTokenTotal[];
  /** Exact total for the primary output's token. */
  primaryTokenTotal: string;
}

export interface DAppSendPlanResult {
  ok: boolean;
  plan?: DAppSingleSendPlan;
  error?: string;
  errorCode?: TotemTransactionErrorCode;
}

const ALLOWED_OUTPUT_KEYS = new Set(['address', 'amount', 'tokenId', 'state', 'storeState']);

function fail(error: string, errorCode: TotemTransactionErrorCode): DAppSendPlanResult {
  return { ok: false, error, errorCode };
}

function toBaseUnits(value: string): string {
  // dApp API amounts are display units ("1.5"). WOTS_SEND takes base units,
  // while tolerating an already-base-unit integer for older dApps.
  return /^\d{44,}$/.test(value) ? value : parseMinimaAmount(value);
}

export function buildDAppSendTransactionPlan(request: unknown): DAppSendPlanResult {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return fail('Invalid transaction request', 'INVALID_REQUEST');
  }

  const req = request as Record<string, unknown>;

  if (req.version !== TOTEM_SEND_TRANSACTION_VERSION) {
    return fail(
      `Unsupported version: ${String(req.version)}. Expected ${TOTEM_SEND_TRANSACTION_VERSION}`,
      'INVALID_REQUEST'
    );
  }

  if (!Array.isArray(req.outputs) || req.outputs.length === 0) {
    return fail('outputs must be a non-empty array', 'INVALID_REQUEST');
  }

  const rawOutputs = req.outputs as unknown[];

  for (let i = 0; i < rawOutputs.length; i++) {
    const output = rawOutputs[i] as Record<string, unknown> | null;
    if (!output || typeof output !== 'object' || Array.isArray(output)) {
      return fail(`outputs[${i}] must be an object`, 'INVALID_REQUEST');
    }
    if (!output.address || typeof output.address !== 'string') {
      return fail(`outputs[${i}].address is required`, 'INVALID_REQUEST');
    }
    if (!is32ByteAddress(output.address)) {
      return fail(`outputs[${i}].address must be an Mx address or 0x followed by exactly 64 hex characters`, 'INVALID_REQUEST');
    }
    if (!output.amount || typeof output.amount !== 'string') {
      return fail(`outputs[${i}].amount is required`, 'INVALID_REQUEST');
    }
  }

  // Preserve the specific stateful-multi-output disposition: per-output state
  // on non-primary outputs is still routed to TOTEM_SEND_COMPLEX.
  for (let i = 1; i < rawOutputs.length; i++) {
    const output = rawOutputs[i] as Record<string, unknown>;
    if (output.state !== undefined || output.storeState !== undefined) {
      return fail(
        `outputs[${i}] carries state; stateful multi-output sends require TOTEM_SEND_COMPLEX`,
        'UNSUPPORTED_STATEFUL_SEND'
      );
    }
  }

  const normalizedOutputs: DAppSendOutputPlan[] = [];
  for (let i = 0; i < rawOutputs.length; i++) {
    const output = rawOutputs[i] as Record<string, unknown>;
    for (const key of Object.keys(output)) {
      if (!ALLOWED_OUTPUT_KEYS.has(key) && output[key] !== undefined) {
        return fail(
          `outputs[${i}].${key} is not supported by TOTEM_SEND_TRANSACTION`,
          'UNSUPPORTED_OUTPUT_FEATURE'
        );
      }
    }
    if (output.tokenId !== undefined && typeof output.tokenId !== 'string') {
      return fail(`outputs[${i}].tokenId must be a string`, 'INVALID_REQUEST');
    }
    if (output.state !== undefined && !Array.isArray(output.state)) {
      return fail(`outputs[${i}].state must be an array`, 'INVALID_REQUEST');
    }
    if (output.storeState !== undefined && typeof output.storeState !== 'boolean') {
      return fail(`outputs[${i}].storeState must be a boolean`, 'INVALID_REQUEST');
    }
    normalizedOutputs.push({
      address: output.address as string,
      amount: output.amount as string,
      tokenId: (output.tokenId as string | undefined) || '0x00',
      ...(Array.isArray(output.state) ? { state: output.state as DAppStateVariable[] } : {}),
      ...(typeof output.storeState === 'boolean' ? { storeState: output.storeState } : {}),
    });
  }

  if (req.transactionState !== undefined && !Array.isArray(req.transactionState)) {
    return fail('transactionState must be an array', 'INVALID_REQUEST');
  }
  if (req.burn !== undefined && typeof req.burn !== 'string') {
    return fail('burn must be a string', 'INVALID_REQUEST');
  }

  const intent = req.intent || 'send';
  if (typeof intent !== 'string') {
    return fail('intent must be a string', 'INVALID_REQUEST');
  }

  const totalsResult = computeExactTokenTotals(normalizedOutputs);
  if (!totalsResult.ok || !totalsResult.totals) {
    return fail(totalsResult.error || 'outputs contain invalid amounts', 'INVALID_REQUEST');
  }

  const primaryOutput = normalizedOutputs[0];
  const tokenId = primaryOutput.tokenId;
  const amount = primaryOutput.amount;
  const amountBaseUnits = toBaseUnits(amount);
  const burn = req.burn as string | undefined;
  const hasBurn = typeof burn === 'string' && burn.length > 0 && burn !== '0';
  const burnBaseUnits = hasBurn ? toBaseUnits(burn) : undefined;

  const transactionState = Array.isArray(req.transactionState)
    ? (req.transactionState as DAppStateVariable[])
    : undefined;
  const outputState = primaryOutput.state;
  const storeState = primaryOutput.storeState;
  const primaryTokenTotal = totalsResult.totals.find((t) => t.tokenId === tokenId)?.amount ?? '0';

  return {
    ok: true,
    plan: {
      intent,
      to: primaryOutput.address,
      amount,
      tokenId,
      amountBaseUnits,
      ...(burnBaseUnits ? { burnBaseUnits } : {}),
      ...(hasBurn ? { burnAmount: burn } : {}),
      ...(outputState ? { outputState } : {}),
      ...(storeState !== undefined ? { storeState } : {}),
      ...(transactionState ? { transactionState } : {}),
      outputs: normalizedOutputs,
      tokenTotals: totalsResult.totals,
      primaryTokenTotal,
    },
  };
}

/**
 * Build the exact `WOTS_SEND` params for a normalized single-send plan.
 * Keeping this next to the plan makes "approved outputs === executed outputs"
 * directly testable.
 */
export function wotsSendParamsFromPlan(
  plan: DAppSingleSendPlan,
  sourceAddress: string
): Record<string, unknown> {
  return {
    to: plan.to,
    amount: plan.amountBaseUnits,
    tokenid: plan.tokenId,
    sourceAddress,
    ...(plan.burnBaseUnits ? { burn: plan.burnBaseUnits } : {}),
    ...(plan.outputState ? { state: plan.outputState } : {}),
    ...(plan.storeState !== undefined ? { storeState: plan.storeState } : {}),
    ...(plan.transactionState ? { transactionState: plan.transactionState } : {}),
  };
}
