/**
 * Omnia → proofgraph anchor-subject adapter (R3-ANC-11).
 *
 * The host is the component that knows a channel's funding transaction, coin
 * and participant set. It derives the proofgraph subject from that local state
 * instead of passing a caller-supplied string, so an anchor cannot be
 * re-pointed at another channel or coin.
 */

import { computeAnchorSubjectId, DEFAULT_ANCHOR_CHAIN_ID } from '@totemsdk/proofgraph';
import type { OmniaChannel } from '@totemsdk/omnia';

/** Deterministic subject for an Omnia channel's funding fact. */
export function computeOmniaChannelAnchorSubject(
  channel: Pick<OmniaChannel, 'fundingTxId' | 'fundingCoinId' | 'parties'>,
  chainId: string = DEFAULT_ANCHOR_CHAIN_ID,
): string {
  return computeAnchorSubjectId({
    kind: 'omnia-channel',
    chainId,
    ...(channel.fundingTxId ? { txId: channel.fundingTxId } : {}),
    ...(channel.fundingCoinId ? { coinId: channel.fundingCoinId } : {}),
    owner: [...channel.parties]
      .map((party) => party.publicKeyDigest.toLowerCase())
      .sort()
      .join(','),
  });
}

/** Deterministic subject for an Omnia transaction anchor. */
export function computeOmniaTransactionAnchorSubject(
  txId: string,
  chainId: string = DEFAULT_ANCHOR_CHAIN_ID,
): string {
  return computeAnchorSubjectId({ kind: 'omnia-transaction', chainId, txId });
}
