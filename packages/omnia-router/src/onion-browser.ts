/**
 * Browser-safe facade for the Node-only RFC-068 onion codec.
 *
 * `@totemsdk/omnia-router/onion` resolves here under the package's `browser`
 * export condition. The classical onion profile depends on Node
 * X25519/ChaCha20-Poly1305/HKDF primitives from `node:crypto`, which browser
 * bundles cannot execute. Browser consumers (for example the wallet extension
 * relay) use the cleartext codec; the onion surface is present so shared code
 * links, but any attempt to use it fails closed.
 */

import type {
  BlindedPath,
  CreateBlindedPathParams,
  MatchedOnionFailure,
  OnionBuiltEnvelope,
  OnionErrorCode,
  OnionFailure,
  OnionKeyPair,
  OnionRoutingCodec,
  OnionRoute,
} from './onion.js';

export type {
  BlindedPath,
  CreateBlindedPathParams,
  MatchedOnionFailure,
  OnionBuiltEnvelope,
  OnionErrorCode,
  OnionFailure,
  OnionKeyPair,
  OnionRoutingCodec,
  OnionRoute,
} from './onion.js';

export const ONION_PROFILE = 'omnia.routing.onion.classical.v1';
export const BLINDED_PROFILE = 'omnia.routing.blinded.classical.v1';
export const ONION_PREFIX = 'onion1.';
export const BLINDED_PREFIX = 'blind1.';
export const ONION_FAILURE_PREFIX = 'onionfail1.';

export class OnionEnvelopeError extends Error {
  constructor(
    public readonly code: OnionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OnionEnvelopeError';
  }
}

function unavailable(name: string): never {
  throw new OnionEnvelopeError(
    'unsupported-profile',
    `${name} requires Node.js crypto and is unavailable in browser bundles`,
  );
}

export function createOnionRoutingCodec(): OnionRoutingCodec {
  return unavailable('createOnionRoutingCodec');
}

export function generateOnionKeyPair(): OnionKeyPair {
  return unavailable('generateOnionKeyPair');
}

export function onionPublicKey(_privateKey: string): string {
  return unavailable('onionPublicKey');
}

export function createBlindedPath(_params: CreateBlindedPathParams): string {
  return unavailable('createBlindedPath');
}

export function parseBlindedPath(_value: string): BlindedPath {
  return unavailable('parseBlindedPath');
}

/**
 * Fail-closed: browser bundles cannot recompute the blinded-id HMAC, so a
 * blinded receiver id is never accepted here.
 */
export function verifyBlindedId(_params: {
  blindedId: string;
  receiverId: string;
  paymentId: string;
  expiresAtBlock: bigint;
}): boolean {
  return false;
}

export function createOnionFailurePacket(_params: {
  code: string;
  failureKey: string;
  paymentId: string;
}): string {
  return unavailable('createOnionFailurePacket');
}

export function matchOnionFailure(_params: {
  packet: string;
  paymentId: string;
  failureKeys: string[];
}): MatchedOnionFailure | null {
  return unavailable('matchOnionFailure');
}
