/**
 * RFC-068 — classical onion forwarding and blinded receiving paths.
 *
 * These tests exercise the protocol seam directly: a sender builds one layer
 * per hop, each hop peels only its own layer, and no hop can decrypt the next.
 */

import {
  createOnionRoutingCodec,
  generateOnionKeyPair,
  onionPublicKey,
  createBlindedPath,
  parseBlindedPath,
  verifyBlindedId,
  createOnionFailurePacket,
  matchOnionFailure,
  OnionEnvelopeError,
  ONION_PREFIX,
} from '../onion.js';
import * as browserOnion from '../onion-browser.js';
import type { RoutingHop } from '../types.js';

describe('browser onion facade', () => {
  test('fails closed without attempting Node crypto', () => {
    expect(browserOnion.ONION_PROFILE).toBe('omnia.routing.onion.classical.v1');
    expect(() => browserOnion.createOnionRoutingCodec()).toThrow(/browser bundles/);
    expect(() => browserOnion.generateOnionKeyPair()).toThrow(/browser bundles/);
    expect(browserOnion.verifyBlindedId({
      blindedId: '0x' + '11'.repeat(32),
      receiverId: '0x' + '22'.repeat(32),
      paymentId: 'pay',
      expiresAtBlock: 1n,
    })).toBe(false);
  });
});

const hop = (
  channelId: string,
  from: string,
  to: string,
  amount: bigint,
  timeoutBlock?: bigint,
): RoutingHop => ({
  channelId,
  from,
  to,
  amount,
  tokenId: '0x00',
  ...(timeoutBlock !== undefined ? { timeoutBlock } : {}),
});

function decodeAfterPrefix(envelope: string): Buffer {
  return Buffer.from(envelope.slice(ONION_PREFIX.length), 'base64url');
}

function encode(envelope: Buffer): string {
  return `${ONION_PREFIX}${envelope.toString('base64url')}`;
}

describe('RFC-068 classical onion codec', () => {
  const a = generateOnionKeyPair();
  const b = generateOnionKeyPair();
  const c = generateOnionKeyPair();
  const d = generateOnionKeyPair();
  const onionKeys = {
    A: a.publicKey,
    B: b.publicKey,
    C: c.publicKey,
    D: d.publicKey,
  };
  const codec = createOnionRoutingCodec();
  const route = [
    hop('c1', 'B', 'C', 900n, 90n),
    hop('c2', 'C', 'D', 800n, 80n),
  ];

  const build = (context: Record<string, unknown> = {}) => codec.build(route, {
    paymentId: 'payment-1',
    onionKeys,
    ...context,
  });

  it('declares the onion profile and is not the cleartext profile', () => {
    expect(codec.pathPrivacy).toBe('onion');
    expect(codec.profile).toBe('omnia.routing.onion.classical.v1');
  });

  it('peels one hop at a time and never exposes the downstream route', () => {
    const envelope = build();
    const first = codec.peel(
      envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(first.kind).toBe('forward');
    if (first.kind !== 'forward') return;
    expect(first.next.via).toBe('C');
    expect(first.next.amount).toBe(900n);
    expect(first.next.timeoutBlock).toBe(90n);
    expect(first.onward).toBeTruthy();

    // B holds the next layer's bytes but not the key to open it.
    const bAttemptsNext = codec.peel(
      first.onward!,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(bAttemptsNext.kind).toBe('invalid');

    const second = codec.peel(
      first.onward!,
      { publicKeyDigest: 'C', onionPrivateKey: c.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(second.kind).toBe('forward');
    if (second.kind !== 'forward') return;
    expect(second.next.via).toBe('D');
    expect(second.next.amount).toBe(800n);
    expect(second.next.timeoutBlock).toBe(80n);

    const final = codec.peel(
      second.onward!,
      { publicKeyDigest: 'D', onionPrivateKey: d.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(final).toMatchObject({ kind: 'final', receiverId: 'D' });
  });

  it('rejects a layer opened with the wrong onion key', () => {
    const envelope = build();
    const result = codec.peel(
      envelope,
      { publicKeyDigest: 'C', onionPrivateKey: c.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') expect(result.code).toBe('decrypt-failed');
  });

  it('binds every layer to its payment id (cross-payment replay)', () => {
    const envelope = build();
    const result = codec.peel(
      envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-2', currentBlock: 10n },
    );
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') expect(result.code).toBe('decrypt-failed');
  });

  it('rejects a tampered ciphertext', () => {
    const envelope = build();
    const bytes = decodeAfterPrefix(envelope);
    bytes[bytes.length - 20] ^= 0xff;
    const result = codec.peel(
      encode(bytes),
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(result.kind).toBe('invalid');
  });

  it('fails closed on an unknown crypto profile', () => {
    const envelope = build();
    const bytes = decodeAfterPrefix(envelope);
    bytes[9] = 99; // profile byte
    const result = codec.peel(
      encode(bytes),
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-1', currentBlock: 10n },
    );
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') {
      expect(result.code).toBe('unsupported-profile');
      expect(result.reason).toMatch(/unsupported onion profile/);
    }
  });

  it('rejects an expired path', () => {
    const envelope = build({ expiresAtBlock: 100n });
    const result = codec.peel(
      envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'payment-1', currentBlock: 101n },
    );
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') expect(result.code).toBe('expired');
  });

  it('rejects oversized and truncated envelopes', () => {
    const oversized = `${ONION_PREFIX}${'A'.repeat(100_000)}`;
    expect(codec.peel(oversized, { publicKeyDigest: 'B', onionPrivateKey: b.privateKey }, {
      paymentId: 'payment-1',
    }).kind).toBe('invalid');

    const envelope = build();
    const truncated = envelope.slice(0, envelope.length - 20);
    expect(codec.peel(truncated, { publicKeyDigest: 'B', onionPrivateKey: b.privateKey }, {
      paymentId: 'payment-1',
    }).kind).toBe('invalid');
  });

  it('requires an onion key and a payment id to build', () => {
    expect(() => codec.build(route, { paymentId: 'payment-1', onionKeys: {} }))
      .toThrow(/onion keys/);
    expect(() => codec.build(route, { onionKeys })).toThrow(/payment id/);
    expect(() => codec.build(route, {
      paymentId: 'payment-1',
      onionKeys: { ...onionKeys, B: undefined as unknown as string },
    })).toThrow(/no onion key for hop B/);
  });

  it('derives the public key from a private key', () => {
    expect(onionPublicKey(b.privateKey)).toBe(b.publicKey);
  });
});

describe('RFC-068 blinded receiving paths', () => {
  const b = generateOnionKeyPair();
  const c = generateOnionKeyPair();
  const d = generateOnionKeyPair();
  const receiverId = 'receiver-party-xyz';
  const onionKeys = { B: b.publicKey, C: c.publicKey, D: d.publicKey };
  const codec = createOnionRoutingCodec();
  const hops = [
    hop('c1', 'B', 'C', 900n),
    hop('c2', 'C', 'D', 800n),
  ];
  const params = {
    introductionPoint: 'B',
    hops,
    onionKeys,
    receiverId,
    receiverOnionKey: d.publicKey,
    paymentId: 'blinded-payment-1',
    expiresAtBlock: 200n,
  } as const;

  it('hides the receiver behind an introduction point and a blinded id', () => {
    const encoded = createBlindedPath(params);
    expect(encoded).not.toContain(receiverId);
    const path = parseBlindedPath(encoded);
    expect(path.introductionPoint).toBe('B');
    expect(path.expiresAtBlock).toBe(200n);
    expect(path.blindedId).not.toBe(receiverId);
    expect(path.envelope.startsWith(ONION_PREFIX)).toBe(true);
  });

  it('delivers to the receiver, which can verify the blinded id', () => {
    const path = parseBlindedPath(createBlindedPath(params));
    const intro = codec.peel(
      path.envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: params.paymentId, currentBlock: 10n },
    );
    expect(intro.kind).toBe('forward');
    if (intro.kind !== 'forward') return;
    expect(intro.next.via).toBe('C');

    const middle = codec.peel(
      intro.onward!,
      { publicKeyDigest: 'C', onionPrivateKey: c.privateKey },
      { paymentId: params.paymentId, currentBlock: 10n },
    );
    expect(middle.kind).toBe('forward');
    if (middle.kind !== 'forward') return;

    const final = codec.peel(
      middle.onward!,
      { publicKeyDigest: 'D', onionPrivateKey: d.privateKey },
      { paymentId: params.paymentId, currentBlock: 10n },
    );
    expect(final.kind).toBe('final');
    if (final.kind !== 'final') return;
    expect(final.receiverId).toBe(path.blindedId);
    expect(final.blinded).toBe(true);
    expect(final.expiresAtBlock).toBe(200n);
    expect(verifyBlindedId({
      blindedId: final.receiverId!,
      receiverId,
      paymentId: params.paymentId,
      expiresAtBlock: params.expiresAtBlock,
    })).toBe(true);
  });

  it('rejects an expired introduction point', () => {
    const path = parseBlindedPath(createBlindedPath(params));
    const result = codec.peel(
      path.envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: params.paymentId, currentBlock: 201n },
    );
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') expect(result.code).toBe('expired');
  });

  it('rejects a blinded id that does not match the receiver', () => {
    const path = parseBlindedPath(createBlindedPath(params));
    expect(verifyBlindedId({
      blindedId: path.blindedId,
      receiverId: 'someone-else',
      paymentId: params.paymentId,
      expiresAtBlock: params.expiresAtBlock,
    })).toBe(false);
  });
});

describe('RFC-068 failure packets', () => {
  const b = generateOnionKeyPair();
  const c = generateOnionKeyPair();
  const d = generateOnionKeyPair();
  const codec = createOnionRoutingCodec();
  const onionKeys = { B: b.publicKey, C: c.publicKey, D: d.publicKey };
  const route = [hop('c1', 'B', 'C', 900n), hop('c2', 'C', 'D', 800n)];
  const built = codec.buildWithKeys(route, { paymentId: 'failure-payment', onionKeys });
  const envelope = built.envelope;

  it('matches a failure at the hop that produced it, without route data', () => {
    const first = codec.peel(
      envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'failure-payment', currentBlock: 1n },
    );
    expect(first.kind).toBe('forward');
    if (first.kind !== 'forward' || !first.failureKey) return;

    const packet = createOnionFailurePacket({
      code: 'TEMPORARY_CHANNEL_FAILURE',
      failureKey: first.failureKey,
      paymentId: 'failure-payment',
    });
    const decoded = JSON.parse(
      Buffer.from(packet.slice('onionfail1.'.length), 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(decoded).sort()).toEqual(['code', 'tag']);

    // The sender retained the per-layer keys at build time; only B's verifies.
    const match = matchOnionFailure({
      packet,
      paymentId: 'failure-payment',
      failureKeys: built.failureKeys,
    });
    expect(match).toMatchObject({ position: 0, code: 'TEMPORARY_CHANNEL_FAILURE' });
  });

  it('does not match a failure from another payment', () => {
    const first = codec.peel(
      envelope,
      { publicKeyDigest: 'B', onionPrivateKey: b.privateKey },
      { paymentId: 'failure-payment', currentBlock: 1n },
    );
    if (first.kind !== 'forward' || !first.failureKey) throw new Error('expected a forward');
    const packet = createOnionFailurePacket({
      code: 'TEMPORARY_CHANNEL_FAILURE',
      failureKey: first.failureKey,
      paymentId: 'failure-payment',
    });
    expect(matchOnionFailure({
      packet,
      paymentId: 'another-payment',
      failureKeys: built.failureKeys,
    })).toBeNull();
  });

  it('rejects a malformed failure packet', () => {
    expect(() => matchOnionFailure({
      packet: 'onionfail1.bm90LWpzb24',
      paymentId: 'failure-payment',
      failureKeys: [],
    })).toThrow(OnionEnvelopeError);
  });
});

describe('RFC-068 size and processing budgets', () => {
  it('stays within the envelope limit and processes 2, 5 and 10 hops', () => {
    const codec = createOnionRoutingCodec();
    for (const hopCount of [2, 5, 10]) {
      const keys: Record<string, string> = {};
      const parties: Array<{ id: string; pair: ReturnType<typeof generateOnionKeyPair> }> = [];
      for (let i = 0; i <= hopCount; i += 1) {
        const pair = generateOnionKeyPair();
        const id = `P${i}`;
        parties.push({ id, pair });
        keys[id] = pair.publicKey;
      }
      const hops = [];
      for (let i = 0; i < hopCount; i += 1) {
        hops.push(hop(`c${i}`, parties[i].id, parties[i + 1].id, BigInt(1000 - i)));
      }
      const started = Date.now();
      let envelope = codec.build(hops, { paymentId: `size-${hopCount}`, onionKeys: keys });
      expect(envelope.length).toBeLessThan(64 * 1024);
      for (let i = 0; i < hopCount; i += 1) {
        const peeled = codec.peel(
          envelope,
          { publicKeyDigest: parties[i].id, onionPrivateKey: parties[i].pair.privateKey },
          { paymentId: `size-${hopCount}`, currentBlock: 1n },
        );
        expect(peeled.kind).toBe('forward');
        if (peeled.kind !== 'forward') throw new Error('expected a forward');
        envelope = peeled.onward!;
      }
      const final = codec.peel(
        envelope,
        {
          publicKeyDigest: parties[hopCount].id,
          onionPrivateKey: parties[hopCount].pair.privateKey,
        },
        { paymentId: `size-${hopCount}`, currentBlock: 1n },
      );
      expect(final.kind).toBe('final');
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });
});
