/**
 * RFC-035 B4 (wallet side) — bind the multi-hop forwarder to a wallet peer.
 *
 * The forwarder itself is transport-agnostic: it peels an envelope and locks the
 * outgoing HTLC. What was missing is the hook that recognises a forwarding
 * instruction when it arrives. A wallet receives `STATE_UPDATE` on its relay
 * peer; when the payload carries `forward: { hashlock, envelope }` this node is
 * an intermediary on that route.
 *
 * This module wires the two together and keeps the failure posture of the rest
 * of the coordination stack: an instruction that cannot be matched to a pending
 * received HTLC is reported, never guessed at, and a duplicate is refused rather
 * than locking a second outgoing HTLC for the same hashlock.
 */

import { verifyStateForCoSign } from '@totemsdk/omnia';
import type {
  ChannelSigner,
  OmniaChannel,
  OmniaPeer,
  OmniaSwarm,
  SignedChannelState,
} from '@totemsdk/omnia';
import type { ChainStateProvider } from '@totemsdk/chain-provider';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { RoutingEnvelopeCodec } from '@totemsdk/omnia-router';
import {
  createMultiHopForwarder,
  type HtlcLinkJournal,
  type MultiHopForwarder,
  type RelaySwapQuote,
} from './forwarder.js';

export interface WalletForwardingError {
  reason: 'unknown-channel' | 'not-counterparty' | 'no-pending-htlc' | 'invalid-forward' | 'forward-failed';
  channelId: string;
  hashlock?: string;
  error?: unknown;
}

export interface WalletForwardingOptions {
  /** The wallet's live channels; the forwarder updates them in place. */
  channels: Map<string, OmniaChannel>;
  signer: ChannelSigner;
  leaseProvider: WotsLeaseProvider;
  chainProvider: ChainStateProvider;
  swarm: OmniaSwarm;
  /** Durable journal; a volatile one would strand locked liquidity on restart. */
  linkJournal: HtlcLinkJournal;
  codec?: RoutingEnvelopeCodec;
  /**
   * Recipient-side preimage resolver. Wallets usually resolve from a pending
   * invoice; without it the final hop stays pending (explicit non-terminal).
   */
  resolvePreimage?: (hashlock: string) => Promise<string | undefined> | string | undefined;
  /**
   * R2-RTR-9: verifier for a cross-token swap quote.
   *
   * `createMultiHopForwarder` refuses every cross-asset forward without one, but
   * this wallet-side wrapper never forwarded the option (or the quote carried by
   * the instruction), so a wallet could not forward across assets at all. Supply
   * this to make cross-asset forwarding reachable; same-asset forwarding does
   * not need it.
   */
  verifySwapQuote?: (quote: RelaySwapQuote, payload: string) => Promise<boolean> | boolean;
  /** Clock injection for swap-quote expiry. Defaults to `Date.now()`. */
  now?: () => number;
  /** Observability hook; never used for control flow. */
  onError?: (info: WalletForwardingError) => void;
  onForward?: (info: { hashlock: string; via: string; outChannelId: string; outHtlcId: string }) => void;
  onSettled?: (info: { hashlock: string; inChannelId: string; inHtlcId: string }) => void;
}

export interface WalletForwarding {
  forwarder: MultiHopForwarder;
  /** Register the forwarding instruction handler for one peer. */
  bindPeer(peer: OmniaPeer): () => void;
  /** Detach every bound peer. */
  close(): void;
}

interface ForwardInstruction {
  hashlock: string;
  envelope: string;
  /** R2-RTR-9: the signed deal that authorizes a cross-asset forward. */
  swapQuote?: RelaySwapQuote;
}

function normaliseBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return undefined;
}

/**
 * R2-RTR-9: decode the swap quote carried by a forwarding instruction.
 *
 * The quote crosses the transport as JSON, so `amountIn`/`amountOut` arrive as
 * strings (or numbers) rather than `bigint`. A quote that does not carry the
 * exact fields the forwarder compares is dropped rather than guessed at: the
 * forwarder then refuses the cross-asset forward for lack of a quote.
 */
function readSwapQuote(value: unknown): RelaySwapQuote | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const amountIn = normaliseBigInt(raw.amountIn);
  const amountOut = normaliseBigInt(raw.amountOut);
  if (typeof raw.tokenIn !== 'string' || typeof raw.tokenOut !== 'string') return undefined;
  if (amountIn === undefined || amountOut === undefined) return undefined;
  if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return undefined;
  if (typeof raw.signature !== 'string' || raw.signature.length === 0) return undefined;

  const quote: RelaySwapQuote = {
    tokenIn: raw.tokenIn,
    tokenOut: raw.tokenOut,
    amountIn,
    amountOut,
    expiresAt: raw.expiresAt,
    signature: raw.signature,
  };
  if (typeof raw.maxSlippageBps === 'number') quote.maxSlippageBps = raw.maxSlippageBps;
  if (typeof raw.quotedBy === 'string') quote.quotedBy = raw.quotedBy;
  return quote;
}

function readForwardInstruction(payload: unknown): ForwardInstruction | null {
  if (!payload || typeof payload !== 'object') return null;
  const forward = (payload as { forward?: unknown }).forward;
  if (!forward || typeof forward !== 'object') return null;
  const { hashlock, envelope, swapQuote } = forward as {
    hashlock?: unknown;
    envelope?: unknown;
    swapQuote?: unknown;
  };
  if (typeof hashlock !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hashlock)) return null;
  if (typeof envelope !== 'string' || envelope.length === 0) return null;
  const parsedQuote = readSwapQuote(swapQuote);
  return {
    hashlock,
    envelope,
    ...(parsedQuote ? { swapQuote: parsedQuote } : {}),
  };
}

function normaliseBigIntRecord(value: unknown): Record<string, bigint> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, bigint> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const parsed = normaliseBigInt(raw);
    if (parsed === undefined) return null;
    out[key] = parsed;
  }
  return out;
}

/**
 * R3-AUTH-3: a forwarding instruction is only honoured when it rides on a
 * counterparty-signed partial state for this channel's next sequence. The
 * signature is the identity — never `peer.pubkey`, which the relay sets from
 * an unauthenticated `env.from`.
 */
function readSignedPartialState(payload: unknown): SignedChannelState | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.sequence !== 'number' || !Number.isInteger(raw.sequence) || raw.sequence <= 0) return null;
  const balances = normaliseBigIntRecord(raw.balances);
  if (!balances) return null;
  if (typeof raw.transactionHex !== 'string' || raw.transactionHex.length === 0) return null;
  if (!raw.signatures || typeof raw.signatures !== 'object' || Array.isArray(raw.signatures)) return null;
  if (!raw.signingIndices || typeof raw.signingIndices !== 'object' || Array.isArray(raw.signingIndices)) return null;

  const signatures = raw.signatures as Record<string, unknown>;
  const signingIndices = raw.signingIndices as Record<string, unknown>;
  const signedPartyIds = Object.keys(signatures);
  if (signedPartyIds.length !== 1) return null;
  const signedPartyId = signedPartyIds[0]!;
  if (!signingIndices[signedPartyId] || typeof signingIndices[signedPartyId] !== 'object') return null;

  const pendingHTLCs: Array<Record<string, unknown>> = [];
  const rawHtlcs = Array.isArray(raw.pendingHTLCs) ? raw.pendingHTLCs : [];
  for (const entry of rawHtlcs) {
    if (!entry || typeof entry !== 'object') return null;
    const htlc = entry as Record<string, unknown>;
    const amount = normaliseBigInt(htlc.amount);
    const timeoutBlock = normaliseBigInt(htlc.timeoutBlock);
    if (amount === undefined || timeoutBlock === undefined) return null;
    pendingHTLCs.push({ ...htlc, amount, timeoutBlock });
  }

  return {
    sequence: raw.sequence,
    balances,
    pendingHTLCs: pendingHTLCs as never,
    stateVariables: Array.isArray(raw.stateVariables) ? raw.stateVariables as never : [],
    transactionHex: raw.transactionHex,
    signatures: signatures as never,
    signingIndices: signingIndices as never,
    ...(raw.closePackage !== undefined ? { closePackage: raw.closePackage as never } : {}),
    ...(raw.programTransition !== undefined ? { programTransition: raw.programTransition as never } : {}),
  };
}

function normaliseKey(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower.startsWith('0x') ? lower.slice(2) : lower;
}

export function createWalletForwarding(options: WalletForwardingOptions): WalletForwarding {
  const forwarder = createMultiHopForwarder({
    channels: options.channels,
    signer: options.signer,
    leaseProvider: options.leaseProvider,
    chainProvider: options.chainProvider,
    swarm: options.swarm,
    linkJournal: options.linkJournal,
    ...(options.codec ? { codec: options.codec } : {}),
    ...(options.resolvePreimage ? { resolvePreimage: options.resolvePreimage } : {}),
    ...(options.verifySwapQuote ? { verifySwapQuote: options.verifySwapQuote } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onForward ? { onForward: options.onForward } : {}),
    ...(options.onSettled ? { onSettled: options.onSettled } : {}),
  });

  const unsubscribers = new Set<() => void>();

  const bindPeer = (peer: OmniaPeer): (() => void) => {
    const unsubscribe = peer.onMessage((message) => {
      // Channel state updates only: coordination kinds carry their own handlers.
      if (message.type !== 'STATE_UPDATE') return;
      const instruction = readForwardInstruction(message.payload);
      if (!instruction) return;

      const channel = options.channels.get(message.channelId);
      if (!channel) {
        options.onError?.({ reason: 'unknown-channel', channelId: message.channelId, hashlock: instruction.hashlock });
        return;
      }

      // R3-AUTH-3: `peer.pubkey` is the relay's unauthenticated `env.from`
      // claim. The forwarding instruction must instead ride on a partial state
      // signed by the channel counterparty, at the channel's next sequence.
      const signedState = readSignedPartialState(message.payload);
      if (!signedState) {
        options.onError?.({
          reason: 'invalid-forward',
          channelId: channel.channelId,
          hashlock: instruction.hashlock,
          error: 'forward instruction is not carried by a signed partial state',
        });
        return;
      }

      const signedPartyId = Object.keys(signedState.signatures)[0];
      const signedParty = signedPartyId
        ? channel.parties.find((party) => party.partyId === signedPartyId)
        : undefined;
      if (
        !signedParty
        || normaliseKey(signedParty.publicKeyDigest) === normaliseKey(options.signer.publicKeyDigest)
      ) {
        options.onError?.({
          reason: 'not-counterparty',
          channelId: channel.channelId,
          hashlock: instruction.hashlock,
        });
        return;
      }

      if (signedState.sequence !== channel.currentSequence + 1) {
        options.onError?.({
          reason: 'invalid-forward',
          channelId: channel.channelId,
          hashlock: instruction.hashlock,
          error: `forward state sequence ${signedState.sequence} is not the next sequence ${channel.currentSequence + 1}`,
        });
        return;
      }

      void (async () => {
        const verdict = await verifyStateForCoSign(channel, signedState);
        if (!verdict.valid) {
          options.onError?.({
            reason: 'invalid-forward',
            channelId: channel.channelId,
            hashlock: instruction.hashlock,
            error: `forward state failed verification: ${verdict.errors.join('; ')}`,
          });
          return;
        }

        // The incoming HTLC is the anchor for the outgoing lock. Without a
        // local, pending, received HTLC the instruction cannot be honoured;
        // guessing (by amount or by recency) would lock liquidity against the
        // wrong leg.
        const htlc = channel.pendingHTLCs.find(
          (candidate) =>
            candidate.status === 'pending'
            && candidate.direction === 'received'
            && candidate.hashlock.toLowerCase() === instruction.hashlock.toLowerCase(),
        );
        if (!htlc) {
          options.onError?.({ reason: 'no-pending-htlc', channelId: channel.channelId, hashlock: instruction.hashlock });
          return;
        }

        await forwarder.forwardIncoming({
          inChannelId: channel.channelId,
          inHtlcId: htlc.htlcId,
          hashlock: instruction.hashlock,
          envelope: instruction.envelope,
          // R2-RTR-9: pass the signed deal through, otherwise the forwarder has
          // no quote to verify and every cross-asset forward is refused.
          ...(instruction.swapQuote ? { swapQuote: instruction.swapQuote } : {}),
          // R2-RTR-5: do NOT pass the incoming timeout as the onward deadline —
          // that value can never be strictly earlier, so it made every forward of
          // an unstamped route throw. The forwarder derives the latest deadline
          // that still satisfies the contest-window gap.
        });
      })().catch((error: unknown) => {
        options.onError?.({
          reason: 'forward-failed',
          channelId: channel.channelId,
          hashlock: instruction.hashlock,
          error,
        });
      });
    });
    unsubscribers.add(unsubscribe);
    return () => {
      unsubscribers.delete(unsubscribe);
      unsubscribe();
    };
  };

  return {
    forwarder,
    bindPeer,
    close() {
      for (const unsubscribe of unsubscribers) unsubscribe();
      unsubscribers.clear();
    },
  };
}
