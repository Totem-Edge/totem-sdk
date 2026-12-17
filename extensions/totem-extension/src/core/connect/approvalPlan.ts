/**
 * Extension-side approval adapter for the shared connect wallet runtime.
 *
 * The runtime calls `approve({ method, params, origin })` for every
 * approval-required lowercase `totem_*` method. This module resolves the
 * request into an explicit popup plan (or a fail-closed rejection) before any
 * wallet logic executes.
 *
 * Security properties:
 * - The origin is the host-resolved trusted origin passed by the runtime;
 *   caller-supplied `params.origin` is never trusted.
 * - Unknown methods, missing/invalid origins, malformed sign requests, and
 *   popup errors all resolve to denial.
 */

import type { ApprovalPort } from '@totemsdk/connect';

export interface SharedApprovalRequest {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly origin?: string;
  readonly signal?: AbortSignal;
}

export interface TransactionApprovalPlan {
  origin: string;
  to: string;
  amount: string;
  tokenId: string;
  intent: string;
  mode?: 'build' | 'submit' | 'broadcast';
  outputs?: Array<{ address: string; amount: string; tokenId?: string }>;
}

export interface OmniaApprovalPlan {
  origin: string;
  /** Popup operation kind (see `omnia-approval.js` LABELS). */
  operation: string;
  channelId?: string;
  factoryId?: string;
  spliceId?: string;
  proposer?: string;
}

export type ExtensionApprovalPlan =
  | ({ kind: 'transaction' } & TransactionApprovalPlan)
  | ({ kind: 'omnia' } & OmniaApprovalPlan)
  | { kind: 'reject'; reason: string };

export interface ExtensionApprovalDeps {
  showTransactionApproval(params: TransactionApprovalPlan): Promise<boolean>;
  showOmniaApproval(params: OmniaApprovalPlan): Promise<boolean>;
  /**
   * Optional host-side input authorization (for example, only the connected
   * site's address may sign). Unauthorized sign inputs fail closed before the
   * popup opens.
   */
  authorizeInput?(origin: string, address: string): boolean;
  onReject?(info: { method: string; reason: string }): void;
}

const OMNIA_MUTATION_KINDS: Readonly<Record<string, string>> = {
  totem_omniaOpenChannel: 'open-channel',
  totem_omniaPay: 'pay',
  totem_omniaSettle: 'settle',
  totem_omniaCloseChannel: 'close-channel',
  totem_omniaPayMultiHop: 'pay-multi-hop',
  totem_omniaCreateFactory: 'create-factory',
  totem_omniaOpenVirtualChannel: 'open-virtual-channel',
  totem_omniaCloseFactory: 'close-factory',
  totem_omniaSpliceIn: 'splice-in',
  totem_omniaSpliceOut: 'splice-out',
};

function reject(reason: string): ExtensionApprovalPlan {
  return { kind: 'reject', reason };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function optionalString(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

export function resolveExtensionApprovalPlan(
  request: SharedApprovalRequest,
  options: { authorizeInput?: (origin: string, address: string) => boolean } = {},
): ExtensionApprovalPlan {
  const method = request?.method;
  if (!isNonEmptyString(method)) return reject('Method is required');

  // Host-resolved only: never fall back to params.origin.
  const origin = isNonEmptyString(request.origin) ? request.origin : undefined;
  if (!origin) return reject('A verified origin is required');

  const params = request.params && typeof request.params === 'object' && !Array.isArray(request.params)
    ? request.params
    : {};

  if (method === 'totem_signTransaction') {
    const unsignedHex = params.unsignedHex;
    if (
      !isNonEmptyString(unsignedHex) ||
      !/^(0x)?[0-9a-fA-F]+$/.test(unsignedHex) ||
      (unsignedHex.startsWith('0x') ? unsignedHex.length - 2 : unsignedHex.length) % 2 !== 0
    ) {
      return reject('unsignedHex must be a valid hex string');
    }

    const rawInputs = params.inputAddresses;
    if (
      !Array.isArray(rawInputs) ||
      rawInputs.length === 0 ||
      rawInputs.some((address) => !isNonEmptyString(address))
    ) {
      return reject('inputAddresses must be a non-empty array of strings');
    }
    const inputAddresses = rawInputs as string[];
    if (options.authorizeInput) {
      const unauthorized = inputAddresses.find((address) => !options.authorizeInput!(origin, address));
      if (unauthorized) {
        return reject(`ADDRESS_NOT_AUTHORIZED: Input address ${unauthorized} is not a connected account`);
      }
    }
    const shown = inputAddresses.slice(0, 3).join(', ');
    const suffix = inputAddresses.length > 3 ? ` (+${inputAddresses.length - 3} more)` : '';

    return {
      kind: 'transaction',
      origin,
      to: `Sign transaction (${inputAddresses.length} input${inputAddresses.length === 1 ? '' : 's'}): ${shown}${suffix}`,
      amount: String(inputAddresses.length),
      tokenId: '0x00',
      intent: 'sign_transaction',
    };
  }

  const omniaKind = OMNIA_MUTATION_KINDS[method];
  if (omniaKind) {
    const channelId = optionalString(params.channelId);
    const factoryId = optionalString(params.factoryId);
    const spliceId = optionalString(params.spliceId);
    const proposer = optionalString(params.proposer);
    return {
      kind: 'omnia',
      origin,
      operation: omniaKind,
      ...(channelId ? { channelId } : {}),
      ...(factoryId ? { factoryId } : {}),
      ...(spliceId ? { spliceId } : {}),
      ...(proposer ? { proposer } : {}),
    };
  }

  return reject(`No approval surface is configured for ${method}`);
}

/**
 * Build an `ApprovalPort` that routes shared-runtime approvals to the
 * extension's existing popup functions. Always fail-closed: any unknown or
 * malformed request, aborted signal, or popup error returns false.
 */
export function createExtensionApprovalPort(deps: ExtensionApprovalDeps): ApprovalPort {
  return {
    async request<T = unknown>(req: SharedApprovalRequest): Promise<T> {
      if (req.signal?.aborted) return false as T;

      const plan = resolveExtensionApprovalPlan(
        req,
        deps.authorizeInput ? { authorizeInput: deps.authorizeInput } : {},
      );
      if (plan.kind === 'reject') {
        deps.onReject?.({ method: String(req.method ?? ''), reason: plan.reason });
        return false as T;
      }

      try {
        const approved = plan.kind === 'transaction'
          ? await deps.showTransactionApproval(plan)
          : await deps.showOmniaApproval(plan);
        return (approved === true) as T;
      } catch {
        return false as T;
      }
    },
  };
}
