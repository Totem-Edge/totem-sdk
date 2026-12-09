/**
 * Multi-hop forwarding envelopes (RFC-035 B4).
 *
 * A forwarder is handed an opaque `routingEnvelope` alongside an incoming HTLC
 * and peels one hop from it: it learns the next hop, locks an HTLC onward, and
 * passes the remaining (smaller) envelope to that hop.
 *
 * The envelope is deliberately **opaque** so the representation is pluggable: the
 * cleartext codec (below) is the first implementation; an onion (X25519 + AEAD,
 * per-hop encryption keys advertised on graph edges) can be added behind the same
 * `RoutingEnvelopeCodec` seam without changing the message types.
 */

import type { Route, RoutingHop, SwapHop } from './types.js';

/** Onward instruction the forwarder peels from an envelope. */
export interface ForwardHop {
  /** Next-hop party public-key digest (the immediate recipient of the outgoing HTLC). */
  via: string;
  /** Optional explicit outgoing channel id (else the forwarder finds its channel to `via`). */
  channelId?: string;
  amount: bigint;
  tokenId: string;
  /** Absolute timeout (block) for the outgoing HTLC, when the envelope carries one. */
  timeoutBlock?: bigint;
}

export type PeelResult =
  /** This node is the recipient — no onward hop. */
  | {
    kind: 'final';
    /** RFC-068: receiver id (a blinded id on a blinded path). */
    receiverId?: string;
    /** RFC-068: true when `receiverId` is a blinded id, not the real party id. */
    blinded?: boolean;
    /** RFC-068: absolute block after which the path is void. */
    expiresAtBlock?: bigint;
    /** Opaque per-layer id, for replay deduplication. */
    layerId?: string;
    /** RFC-068: key for an authenticated, route-hiding failure packet. */
    failureKey?: string;
  }
  /** Forward to `next`; `onward` is the remaining envelope for that hop (absent at the last hop). */
  | {
    kind: 'forward';
    next: ForwardHop;
    onward?: string;
    layerId?: string;
    failureKey?: string;
  }
  /**
   * OMN-119: the envelope could not be decoded. This is NOT a final hop — an
   * intermediary must refuse it rather than become the recipient.
   */
  | { kind: 'invalid'; reason: string; code?: string };

/**
 * RFC-068 sender context. The cleartext codec ignores it; the onion codec
 * requires a payment id and the destination hops' onion public keys.
 */
export interface EnvelopeBuildContext {
  /** Payment/HTLC identity bound into every layer (replay domain). */
  paymentId?: string;
  /** Absolute block after which the path is void (0 / absent = no expiry). */
  expiresAtBlock?: bigint;
  /** Blinded or real receiver id placed in the final layer. */
  receiverId?: string;
  /** Marks `receiverId` as a blinded id rather than the real party id. */
  blinded?: boolean;
  /** Onion public key for the final receiver, when it is not in `onionKeys`. */
  receiverOnionKey?: string;
  /** Onion public key per hop id (the key of the node that peels that layer). */
  onionKeys?: Record<string, string>;
}

/** RFC-068 forwarder context. */
export interface EnvelopePeelContext {
  /** Payment/HTLC identity the layer is bound to. */
  paymentId?: string;
  /** Current chain tip, used to enforce the path expiry carried in the layer. */
  currentBlock?: bigint;
}

export interface EnvelopePeelSelf {
  publicKeyDigest: string;
  /** RFC-068: this hop's X25519 private key. */
  onionPrivateKey?: string;
}

export interface RoutingEnvelopeCodec {
  /**
   * What a forwarder can learn from the envelope. `cleartext` means the path is
   * visible to every hop it passes through, so a capability manifest must not
   * claim path privacy while this codec is in use (RFC-035 §6.7).
   */
  readonly pathPrivacy: 'cleartext' | 'onion';
  /** Sender: build the envelope from the onward hops (already excludes the first hop). */
  build(hops: (RoutingHop | SwapHop)[], context?: EnvelopeBuildContext): string;
  /** Forwarder: peel one hop for `self`. */
  peel(
    envelope: string,
    self: EnvelopePeelSelf,
    context?: EnvelopePeelContext,
  ): PeelResult;
}

/**
 * Cleartext routing codec: the envelope is the JSON of the remaining hops.
 * No confidentiality — a forwarder sees the path. Suitable for the RFC-035
 * "known counterparties" scope; swap for an onion codec when path privacy is
 * required.
 */
export function createCleartextRoutingCodec(): RoutingEnvelopeCodec {
  interface WireHop {
    channelId?: string;
    to: string;
    amount: string;
    tokenId: string;
    timeoutBlock?: string;
  }
  return {
    pathPrivacy: 'cleartext',
    build(hops) {
      const wire: WireHop[] = hops.map((h) => ({
        channelId: h.channelId,
        to: h.to,
        amount: h.amount.toString(),
        tokenId: h.tokenId,
        // Without this the forwarder has no bound to apply and would have to
        // reuse the incoming timeout, which can never be strictly earlier.
        ...(h.timeoutBlock !== undefined ? { timeoutBlock: h.timeoutBlock.toString() } : {}),
      }));
      return JSON.stringify(wire);
    },
    peel(envelope) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(envelope);
      } catch {
        return { kind: 'invalid', reason: 'envelope is not valid JSON' };
      }
      if (!Array.isArray(parsed)) {
        return { kind: 'invalid', reason: 'envelope is not a hop list' };
      }
      // A valid, explicitly empty hop list is the final-hop marker. It is
      // distinguishable from a decode failure, which is `invalid` (OMN-119).
      if (parsed.length === 0) return { kind: 'final' };
      const [head, ...rest] = parsed as WireHop[];
      if (
        !head ||
        typeof head !== 'object' ||
        typeof head.to !== 'string' ||
        head.to.length === 0 ||
        typeof head.amount !== 'string' ||
        typeof head.tokenId !== 'string'
      ) {
        return { kind: 'invalid', reason: 'hop is missing a destination, amount or token' };
      }
      let amount: bigint;
      let timeoutBlock: bigint | undefined;
      try {
        amount = BigInt(head.amount);
        if (amount <= 0n) return { kind: 'invalid', reason: 'hop amount must be positive' };
        if (head.timeoutBlock !== undefined) timeoutBlock = BigInt(head.timeoutBlock);
      } catch {
        return { kind: 'invalid', reason: 'hop amount or timeout is not an integer' };
      }
      const next: ForwardHop = {
        via: head.to,
        amount,
        tokenId: head.tokenId,
        ...(head.channelId ? { channelId: head.channelId } : {}),
        ...(timeoutBlock !== undefined ? { timeoutBlock } : {}),
      };
      return rest.length > 0
        ? { kind: 'forward', next, onward: JSON.stringify(rest) }
        : { kind: 'forward', next };
    },
  };
}
