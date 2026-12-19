/**
 * OMN-R5-04: durable write-ahead record for a channel opening.
 *
 * The host writes the complete planned channel (including the co-signed
 * sequence state and its close package) before broadcasting the funding
 * transaction. A crash after broadcast can therefore restore a locally
 * recoverable channel instead of leaving a funded coin with no local state.
 */
import type { ChannelProposal, OmniaChannel } from '@totemsdk/omnia';

export interface PendingOpeningRecord {
  operationId: string;
  channelId: string;
  /** Complete planned/final channel, including latestState + closePackage. */
  channel: OmniaChannel;
  proposal: ChannelProposal;
  /** Expected funding output coin id; used to observe the broadcast on recovery. */
  fundingCoinId: string;
  fundingTxId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PendingOpeningStore {
  save(record: PendingOpeningRecord): void;
  clear(operationId: string): void;
  list(): PendingOpeningRecord[];
}

export function createPendingOpeningStore(
  records: Map<string, PendingOpeningRecord>,
): PendingOpeningStore {
  return {
    save(record: PendingOpeningRecord): void {
      records.set(record.operationId, record);
    },
    clear(operationId: string): void {
      records.delete(operationId);
    },
    list(): PendingOpeningRecord[] {
      return Array.from(records.values());
    },
  };
}
