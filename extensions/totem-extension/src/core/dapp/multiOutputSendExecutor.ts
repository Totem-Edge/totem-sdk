/**
 * Multi-output dApp send execution through the canonical enhanced
 * (`@totemsdk/tx-builder`) transaction path.
 *
 * Coin selection happens once per required token on the connected source
 * address. Inputs and outputs are then handed to the existing complex-send
 * pipeline, which builds with `@totemsdk/tx-builder` and signs with the
 * connected account's per-address TreeKey. Change is returned per token; any
 * native amount not assigned to outputs or change is an explicit burn.
 */

import { formatMinimaAmount, MINIMA_DECIMALS } from '../../constants';
import { addDecimalStrings, compareDecimal } from '../transaction/CoinSelectionService';
import { mxToHex } from '../utils/minima-base32';
import type { DAppSingleSendPlan } from './sendTransactionPlan';

function normalizeAddressHex(address: string): string {
  if (!address) return '';
  if (address.startsWith('Mx') || address.startsWith('mx')) return mxToHex(address).toLowerCase();
  return address.toLowerCase();
}

export interface MultiOutputSelectedCoin {
  coinId: string;
  address: string;
  amount: string;
  tokenid?: string;
}

export interface MultiOutputCoinSelection {
  selectedCoins: MultiOutputSelectedCoin[];
  totalSelected: string;
  change: string;
  insufficientFunds: boolean;
  fromAddresses: string[];
}

export interface MultiOutputSendDeps {
  getAccountByIndex(index: number): {
    address: string;
    publicKey?: string;
    index?: number;
  } | undefined;
  selectCoinsForSend(
    sourceAddress: string,
    options: { targetAmount: string; tokenId: string },
  ): Promise<MultiOutputCoinSelection>;
  sendComplex(
    buildParams: Record<string, unknown>,
    intent: string,
  ): Promise<{ error?: string; result?: { txpowid?: string } }>;
}

export interface MultiOutputSendResult {
  error?: string;
  result?: { txpowid?: string };
}

function scriptPubkeyHex(publicKey: string): string {
  const clean = publicKey.replace(/^0x/i, '').toUpperCase();
  return `0x${clean}`;
}

export async function executeMultiOutputSend(
  plan: DAppSingleSendPlan,
  site: { addressIndex: number },
  sourceAddress: string,
  deps: MultiOutputSendDeps,
): Promise<MultiOutputSendResult> {
  const account = deps.getAccountByIndex(site.addressIndex);
  if (!account) {
    return { error: 'Connected account not found' };
  }
  if (!account.publicKey) {
    return { error: 'Connected account public key unavailable for multi-output send' };
  }

  if (
    plan.burnBaseUnits &&
    plan.tokenTotals.some((total) => total.tokenId !== '0x00')
  ) {
    return { error: 'Burn is only supported for native Minima sends' };
  }

  const burnDecimal = plan.burnBaseUnits
    ? formatMinimaAmount(plan.burnBaseUnits, MINIMA_DECIMALS)
    : '0';
  const pubkeyHex = scriptPubkeyHex(account.publicKey);
  const signedByScript = `RETURN SIGNEDBY(${pubkeyHex})`;

  const inputs: Array<Record<string, unknown>> = [];
  const changeOutputs: Array<Record<string, unknown>> = [];
  const selectedIds = new Set<string>();

  for (const total of plan.tokenTotals) {
    const targetAmount = total.tokenId === '0x00' && burnDecimal !== '0'
      ? addDecimalStrings(total.amount, burnDecimal)
      : total.amount;

    const selection = await deps.selectCoinsForSend(sourceAddress, {
      targetAmount,
      tokenId: total.tokenId,
    });

    if (selection.insufficientFunds) {
      return {
        error: `Insufficient funds: need ${targetAmount}, have ${selection.totalSelected}`,
      };
    }
    if (selection.selectedCoins.length === 0) {
      return { error: `No spendable coins found for token ${total.tokenId}` };
    }
    if (selection.fromAddresses.length > 1) {
      return {
        error: 'Selected coins span multiple wallet addresses. A send must use only the selected address.',
      };
    }

    for (const coin of selection.selectedCoins) {
      const key = coin.coinId.replace(/^0x/i, '').toLowerCase();
      if (selectedIds.has(key)) continue;
      selectedIds.add(key);
      const addressHex = normalizeAddressHex(coin.address);
      inputs.push({
        coinId: coin.coinId,
        address: addressHex,
        amount: coin.amount,
        tokenId: coin.tokenid || total.tokenId,
        scriptDescriptor: {
          scriptType: 'signedby',
          address: addressHex,
          script: signedByScript,
          wotsRootPublicKey: pubkeyHex,
        },
      });
    }

    if (compareDecimal(selection.change, '0') > 0) {
      changeOutputs.push({
        address: sourceAddress,
        amount: selection.change,
        tokenId: total.tokenId,
      });
    }
  }

  const outputs = [
    ...plan.outputs.map((output) => ({
      address: output.address,
      amount: output.amount,
      tokenId: output.tokenId,
      ...(output.state ? { state: output.state } : {}),
      ...(output.storeState !== undefined ? { storeState: output.storeState } : {}),
    })),
    ...changeOutputs,
  ];

  const buildParams: Record<string, unknown> = {
    inputs,
    outputs,
    ...(plan.transactionState ? { transactionState: plan.transactionState } : {}),
  };

  return deps.sendComplex(buildParams, plan.intent);
}
