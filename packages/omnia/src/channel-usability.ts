/**
 * OMN-R5-06: one authoritative "can this channel carry value right now?"
 * predicate.
 *
 * Status alone is a local label. A channel is only usable for payment
 * acceptance or routing when it is active AND the live channel coin this
 * channel state depends on is still on chain, unspent, and carries the
 * channel's asset/amount terms. Missing funding coins were previously treated
 * as "no finding", so inbound updates and routing could keep treating a dead
 * channel as economically backed.
 */
import { decodeMx } from '@totemsdk/core';
import type { ChainStateProvider, Coin } from '@totemsdk/chain-provider';
import type { OmniaChannel } from './types.js';
import { coinAmountAtoms } from './units.js';
import { coinStateValue } from './chain-truth.js';
import { STATE_SEQUENCE_PORT, toRawMinima } from './transactions.js';

export type ChannelUsabilityCode =
  | 'NOT_ACTIVE'
  | 'NO_FUNDING_COIN'
  | 'FUNDING_COIN_UNAVAILABLE'
  | 'FUNDING_COIN_SPENT'
  | 'FUNDING_COIN_MISMATCH'
  | 'FUNDING_SEQUENCE_MISMATCH';

export interface ChannelUsabilityResult {
  usable: boolean;
  code?: ChannelUsabilityCode;
  reason?: string;
  coinId?: string;
  coin?: Coin;
}

function normalizeAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const raw = value.trim();
  if (raw.startsWith('0x') || raw.startsWith('0X')) return raw.toLowerCase();
  try {
    return '0x' + Buffer.from(decodeMx(raw)).toString('hex').toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** Pure status component shared by sync routing views and async checks. */
export function channelStatusUsability(channel: Pick<OmniaChannel, 'status'>): ChannelUsabilityResult {
  if (channel.status !== 'active') {
    return {
      usable: false,
      code: 'NOT_ACTIVE',
      reason: `channel status is ${channel.status}`,
    };
  }
  return { usable: true };
}

export interface ChannelUsabilityOptions {
  /** Require chain verification of the live funding coin. Default true when provider can getCoin. */
  requireFundingCoin?: boolean;
}

/**
 * Evaluate channel usability against the channel record and (when available)
 * the authoritative chain view. Fails closed on a missing or spent coin and on
 * asset/amount/sequence mismatch.
 */
export async function evaluateChannelUsability(
  channel: OmniaChannel,
  chainProvider?: Pick<ChainStateProvider, 'getCoin'> | null,
  options: ChannelUsabilityOptions = {},
): Promise<ChannelUsabilityResult> {
  const status = channelStatusUsability(channel);
  if (!status.usable) return status;

  if (!channel.fundingCoinId) {
    return { usable: false, code: 'NO_FUNDING_COIN', reason: 'channel has no fundingCoinId' };
  }
  if (options.requireFundingCoin === false || !chainProvider || typeof chainProvider.getCoin !== 'function') {
    return { usable: true, coinId: channel.latestCoinId ?? channel.fundingCoinId };
  }

  const coinId = channel.latestCoinId ?? channel.fundingCoinId;
  let coin: Coin | null;
  try {
    coin = await chainProvider.getCoin(coinId);
  } catch (error) {
    return {
      usable: false,
      code: 'FUNDING_COIN_UNAVAILABLE',
      reason: `funding coin ${coinId} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      coinId,
    };
  }
  if (!coin) {
    return {
      usable: false,
      code: 'FUNDING_COIN_UNAVAILABLE',
      reason: `funding coin ${coinId} is not visible on chain`,
      coinId,
    };
  }
  if (coin.spent === true) {
    return {
      usable: false,
      code: 'FUNDING_COIN_SPENT',
      reason: `funding coin ${coinId} has been spent`,
      coinId,
      coin,
    };
  }
  if (
    channel.fundingAddress
    && coin.address
    && normalizeAddress(coin.address) !== normalizeAddress(channel.fundingAddress)
  ) {
    return {
      usable: false,
      code: 'FUNDING_COIN_MISMATCH',
      reason: `funding coin ${coinId} pays ${coin.address}, not channel address ${channel.fundingAddress}`,
      coinId,
      coin,
    };
  }
  if (coin.tokenid !== undefined && channel.tokenId && coin.tokenid.toLowerCase() !== channel.tokenId.toLowerCase()) {
    return {
      usable: false,
      code: 'FUNDING_COIN_MISMATCH',
      reason: `funding coin ${coinId} carries token ${coin.tokenid}, not ${channel.tokenId}`,
      coinId,
      coin,
    };
  }
  if (coin.amount !== undefined) {
    let actual: bigint;
    try {
      actual = coinAmountAtoms(coin);
    } catch (error) {
      return {
        usable: false,
        code: 'FUNDING_COIN_MISMATCH',
        reason: `funding coin ${coinId} amount is malformed: ${error instanceof Error ? error.message : String(error)}`,
        coinId,
        coin,
      };
    }
    const expected = toRawMinima(channel.totalValue, channel.tokenScale ?? 0);
    if (actual !== expected) {
      return {
        usable: false,
        code: 'FUNDING_COIN_MISMATCH',
        reason: `funding coin ${coinId} carries ${actual.toString()} atoms, not the channel total ${expected.toString()}`,
        coinId,
        coin,
      };
    }
  }
  const coinSequence = coinStateValue(coin, STATE_SEQUENCE_PORT);
  if (coinSequence !== null) {
    const expectedSequence = channel.onChainSequence ?? 0;
    if (Number(coinSequence) !== expectedSequence) {
      return {
        usable: false,
        code: 'FUNDING_SEQUENCE_MISMATCH',
        reason: `funding coin ${coinId} carries sequence ${coinSequence}, not on-chain sequence ${expectedSequence}`,
        coinId,
        coin,
      };
    }
  }
  return { usable: true, coinId, coin };
}
