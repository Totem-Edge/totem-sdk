/**
 * @totemsdk/tx-builder/fund
 *
 * Coin selection + fee/change construction. Produces `EnhancedBuildParams`
 * ready for `buildTransaction` / `serializeWitness`.
 */

import { createSignedByDescriptor, type ScriptDescriptor, type StateValue } from '@totemsdk/core/scripts';
import { addDecimalStrings, compareDecimal, CoinSelectionService, type SpendableCoin } from './coin-selection.js';
import type { CoinProvider, TxCoin } from './coin-provider.js';
import type { EnhancedBuildParams, EnhancedCoinInput, EnhancedCoinOutput } from './enhanced-types.js';

export interface FundedPaymentOutput {
  address: string;
  amount: string;
  /** Token to pay. Defaults to native MINIMA (`0x00`). */
  tokenId?: string;
  /** Optional state variables to place on this output. */
  state?: StateValue[];
  /** Whether the output keeps its state. Defaults to true when state is present. */
  storeState?: boolean;
}

export interface FundedPaymentParams {
  provider: CoinProvider;
  /** Addresses that may fund the payment. */
  ownerAddresses: string[];
  /** Legacy single-recipient mode. Mutually exclusive with `outputs`. */
  recipient?: string;
  /** Legacy single-recipient amount. Mutually exclusive with `outputs`. */
  amount?: string;
  /** Legacy single-recipient token. Defaults to native MINIMA (`0x00`). */
  tokenId?: string;
  /** Multi-recipient mode. Mutually exclusive with `recipient`/`amount`. */
  outputs?: FundedPaymentOutput[];
  /** Public key used for the default `RETURN SIGNEDBY(pubkey)` input descriptor. */
  ownerPublicKey: string;
  /** Where token/fee change goes. Defaults to the first owner address. */
  changeAddress?: string;
  /**
   * Native fee coin amount. When paying a token, a separate native coin of at
   * least this amount is selected and returned as change.
   */
  feeAmount?: string;
  /** Explicit fee coin id (skips fee coin selection). */
  feeCoinId?: string;
  /** Custom descriptor for non-standard inputs (HTLC/MAST/etc.). */
  scriptDescriptorFor?: (coin: TxCoin) => ScriptDescriptor;
  /** Fetch `coinexport` proofs for inputs when the provider supports it. */
  fetchProofs?: boolean;
  /** Optional state variables to place on the legacy recipient output. */
  recipientState?: StateValue[];
  /** Whether the legacy recipient output keeps its state. Defaults to true when state is present. */
  storeState?: boolean;
}

export interface FundedPaymentChange {
  tokenId: string;
  amount: string;
}

export interface FundedPayment {
  buildParams: EnhancedBuildParams;
  selected: TxCoin[];
  /** Change for the first requested output's token (legacy single-recipient shape). */
  change: string;
  /** Exact change for every token that has positive change. */
  changes: FundedPaymentChange[];
  feeCoin?: TxCoin;
}

interface RequestedOutput {
  address: string;
  amount: string;
  tokenId: string;
  state?: StateValue[];
  storeState?: boolean;
}

function toSpendable(coin: TxCoin): SpendableCoin {
  return {
    coinId: coin.coinId,
    address: coin.address,
    amount: coin.amount,
    tokenid: coin.tokenId,
    created: 0,
    spent: coin.spent,
    expiresAt: coin.expiresAt,
  };
}

function dedupe(coins: TxCoin[]): TxCoin[] {
  const seen = new Set<string>();
  const out: TxCoin[] = [];
  for (const coin of coins) {
    const key = coin.coinId.replace(/^0x/i, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(coin);
  }
  return out;
}

async function coinsForAddresses(
  provider: CoinProvider,
  addresses: string[],
  tokenId: string,
): Promise<TxCoin[]> {
  const all: TxCoin[] = [];
  for (const address of addresses) {
    all.push(...(await provider.getCoins({ address, tokenId, sendable: true })));
  }
  return dedupe(all);
}

function normalizeOutput(
  output: unknown,
  label: string,
  fallbackTokenId: string,
): RequestedOutput {
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw new Error(`buildFundedPayment: ${label} must be an object`);
  }
  const o = output as Record<string, unknown>;
  if (typeof o.address !== 'string' || o.address.length === 0) {
    throw new Error(`buildFundedPayment: ${label}.address is required`);
  }
  if (typeof o.amount !== 'string' || o.amount.length === 0) {
    throw new Error(`buildFundedPayment: ${label}.amount is required`);
  }
  if (o.tokenId !== undefined && typeof o.tokenId !== 'string') {
    throw new Error(`buildFundedPayment: ${label}.tokenId must be a string`);
  }
  if (o.state !== undefined && !Array.isArray(o.state)) {
    throw new Error(`buildFundedPayment: ${label}.state must be an array`);
  }
  if (o.storeState !== undefined && typeof o.storeState !== 'boolean') {
    throw new Error(`buildFundedPayment: ${label}.storeState must be a boolean`);
  }
  const state = Array.isArray(o.state) ? (o.state as StateValue[]) : undefined;
  const storeState = typeof o.storeState === 'boolean'
    ? o.storeState
    : state
      ? true
      : undefined;

  return {
    address: o.address,
    amount: o.amount,
    tokenId: (o.tokenId as string | undefined) ?? fallbackTokenId,
    ...(state ? { state } : {}),
    ...(storeState !== undefined ? { storeState } : {}),
  };
}

function resolveRequestedOutputs(params: FundedPaymentParams): RequestedOutput[] {
  const usesOutputs = params.outputs !== undefined;
  const usesLegacy = params.recipient !== undefined || params.amount !== undefined;
  if (usesOutputs && usesLegacy) {
    throw new Error('buildFundedPayment: provide either outputs[] or recipient/amount, not both');
  }
  if (usesOutputs) {
    if (!Array.isArray(params.outputs) || params.outputs.length === 0) {
      throw new Error('buildFundedPayment: outputs[] must be a non-empty array');
    }
    return params.outputs.map((output, index) => normalizeOutput(output, `outputs[${index}]`, '0x00'));
  }
  if (typeof params.recipient !== 'string' || params.recipient.length === 0) {
    throw new Error('buildFundedPayment: recipient or outputs[] required');
  }
  if (typeof params.amount !== 'string' || params.amount.length === 0) {
    throw new Error('buildFundedPayment: amount required');
  }
  return [normalizeOutput({
    address: params.recipient,
    amount: params.amount,
    tokenId: params.tokenId ?? '0x00',
    ...(params.recipientState !== undefined ? { state: params.recipientState } : {}),
    ...(params.storeState !== undefined ? { storeState: params.storeState } : {}),
  }, 'recipient', '0x00')];
}

/**
 * Select coins for a payment (single or multiple recipient outputs across one
 * or more tokens), add a fee coin (for token payments), and build outputs
 * including per-token change. Each token target is the exact sum of its
 * requested outputs.
 */
export async function buildFundedPayment(params: FundedPaymentParams): Promise<FundedPayment> {
  if (!params.ownerAddresses?.length) throw new Error('buildFundedPayment: ownerAddresses required');
  const changeAddress = params.changeAddress ?? params.ownerAddresses[0];
  const requestedOutputs = resolveRequestedOutputs(params);

  const totals = new Map<string, string>();
  for (const output of requestedOutputs) {
    const prior = totals.get(output.tokenId) ?? '0';
    totals.set(output.tokenId, addDecimalStrings(prior, output.amount));
  }

  const selected: TxCoin[] = [];
  const selectedIds = new Set<string>();
  const changes: FundedPaymentChange[] = [];

  for (const [tokenId, targetAmount] of totals.entries()) {
    const tokenCoins = (await coinsForAddresses(params.provider, params.ownerAddresses, tokenId))
      .filter((coin) => !selectedIds.has(coin.coinId.replace(/^0x/i, '').toLowerCase()));
    const service = new CoinSelectionService({
      async fetchCoins(addresses, requestedToken) {
        return (await coinsForAddresses(params.provider, addresses, requestedToken ?? tokenId))
          .filter((coin) => !selectedIds.has(coin.coinId.replace(/^0x/i, '').toLowerCase()))
          .map(toSpendable);
      },
    });
    const selection = service.selectCoins(
      tokenCoins.map(toSpendable),
      { mode: 'global', targetAmount, tokenId },
    );
    if (selection.insufficientFunds) {
      throw new Error(`Insufficient ${tokenId} funds for ${targetAmount}`);
    }

    const tokenSelectedIds = new Set(
      selection.selectedCoins.map((coin) => coin.coinId.replace(/^0x/i, '').toLowerCase()),
    );
    for (const coin of tokenCoins) {
      const key = coin.coinId.replace(/^0x/i, '').toLowerCase();
      if (tokenSelectedIds.has(key)) {
        selected.push(coin);
        selectedIds.add(key);
      }
    }

    if (compareDecimal(selection.change, '0') > 0) {
      changes.push({ tokenId, amount: selection.change });
    }
  }

  const requiresTokenFee = requestedOutputs.some((output) => output.tokenId !== '0x00');
  let feeCoin: TxCoin | undefined;
  if (params.feeCoinId) {
    feeCoin = (await params.provider.getCoins({ coinId: params.feeCoinId }))[0];
    if (!feeCoin) throw new Error(`Fee coin not found: ${params.feeCoinId}`);
  } else if (requiresTokenFee && compareDecimal(params.feeAmount ?? '0', '0') > 0) {
    const native = await coinsForAddresses(params.provider, params.ownerAddresses, '0x00');
    feeCoin = native
      .filter((coin) => !selectedIds.has(coin.coinId.replace(/^0x/i, '').toLowerCase()))
      .filter((coin) => compareDecimal(coin.amount, params.feeAmount ?? '0') >= 0)
      .sort((a, b) => compareDecimal(a.amount, b.amount))[0];
    if (!feeCoin) throw new Error('No native fee coin available');
  }

  // An explicit fee coin may already be part of the selected set (for example a
  // native payment). The fee is then already funded by that input; adding it a
  // second time duplicates the coin and double-counts its value.
  if (feeCoin && selectedIds.has(feeCoin.coinId.replace(/^0x/i, '').toLowerCase())) {
    feeCoin = undefined;
  }

  const descriptorFor = (coin: TxCoin): ScriptDescriptor =>
    params.scriptDescriptorFor?.(coin) ??
    createSignedByDescriptor(coin.address, params.ownerPublicKey);

  const inputs: EnhancedCoinInput[] = [];
  for (const coin of [...selected, ...(feeCoin ? [feeCoin] : [])]) {
    inputs.push({
      coinId: coin.coinId,
      address: coin.address,
      amount: coin.amount,
      tokenId: coin.tokenId,
      scriptDescriptor: descriptorFor(coin),
      ...(params.fetchProofs && params.provider.getCoinProof
        ? { coinProofHex: (await params.provider.getCoinProof(coin.coinId)) ?? undefined }
        : {}),
    });
  }

  const outputs: EnhancedCoinOutput[] = requestedOutputs.map((output) => ({
    address: output.address,
    amount: output.amount,
    tokenId: output.tokenId,
    ...(output.state ? { state: output.state } : {}),
    ...(output.storeState !== undefined ? { storeState: output.storeState } : {}),
  }));
  for (const change of changes) {
    outputs.push({ address: changeAddress, amount: change.amount, tokenId: change.tokenId });
  }
  if (feeCoin) {
    outputs.push({ address: changeAddress, amount: feeCoin.amount, tokenId: '0x00' });
  }

  const primaryTokenId = requestedOutputs[0].tokenId;
  const primaryChange = changes.find((change) => change.tokenId === primaryTokenId)?.amount ?? '0';

  return {
    buildParams: { inputs, outputs },
    selected,
    change: primaryChange,
    changes,
    feeCoin,
  };
}
