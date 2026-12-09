/**
 * RFC-068 — classical onion forwarding and blinded receiving paths.
 *
 * This is a **classical** profile: X25519 per-hop key agreement, HKDF-SHA256
 * key derivation, and ChaCha20-Poly1305 authenticated encryption. It provides
 * per-hop payload confidentiality and route hiding from non-adjacent hops.
 *
 * It is NOT:
 *  - post-quantum confidential (WOTS protects settlement, not this envelope);
 *  - traffic-analysis resistant (timing, sizes, adjacent peers and on-chain
 *    settlement remain observable);
 *  - "anonymous" in the unlinkability sense.
 *
 * Unknown profiles fail closed. Every layer is bound to the payment identity,
 * profile, position and expiry, so an envelope cannot be replayed in another
 * payment or re-pointed at a different hop.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import type {
  EnvelopeBuildContext,
  EnvelopePeelContext,
  EnvelopePeelSelf,
  ForwardHop,
  PeelResult,
  RoutingEnvelopeCodec,
} from './forward.js';
import type { Route, RoutingHop, SwapHop } from './types.js';

export const ONION_PROFILE = 'omnia.routing.onion.classical.v1';
export const BLINDED_PROFILE = 'omnia.routing.blinded.classical.v1';
export const ONION_PREFIX = 'onion1.';
export const BLINDED_PREFIX = 'blind1.';
export const ONION_FAILURE_PREFIX = 'onionfail1.';

const PROFILE_ID = 1;
const VERSION = 1;
const MAGIC = Buffer.from('OMNION1\0', 'ascii');
const BLIND_MAGIC = Buffer.from('OMNIBLD1', 'ascii');
const PAYLOAD_MAGIC = Buffer.from('OHP1', 'ascii');
const TAG_LEN = 16;
const NONCE_LEN = 12;
const LAYER_ID_LEN = 16;
const MAX_HOPS = 16;
const MAX_ENVELOPE_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 4096;
const MAX_PAYMENT_ID_BYTES = 255;
const MAX_BLINDED_PATH_BYTES = 80 * 1024;
const PAD_BUCKET = 256;
const FAILURE_MAX_BYTES = 512;

// magic(8) version(1) profile(1) position(2) flags(1) layerId(16)
// expiresAtBlock(8) ephemeral(32) nonce(12) ciphertextLen(2)
const HEADER_LEN = 8 + 1 + 1 + 2 + 1 + LAYER_ID_LEN + 8 + 32 + NONCE_LEN + 2;
const FLAG_FINAL = 0x01;
const FLAG_BLINDED = 0x02;

const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export type OnionErrorCode =
  | 'unsupported-profile'
  | 'malformed'
  | 'decrypt-failed'
  | 'expired'
  | 'missing-key'
  | 'too-large'
  | 'bad-route'
  | 'replay-domain';

export class OnionEnvelopeError extends Error {
  constructor(
    public readonly code: OnionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OnionEnvelopeError';
  }
}

// ── Keys ──────────────────────────────────────────────────────────────────────

export interface OnionKeyPair {
  /** 32-byte X25519 private key, `0x`-prefixed hex. */
  privateKey: string;
  /** 32-byte X25519 public key, `0x`-prefixed hex. */
  publicKey: string;
}

function stripHex(value: string): string {
  return value.replace(/^0x/i, '');
}

function hexBytes(value: string, length: number, label: string): Buffer {
  const hex = stripHex(value);
  if (!new RegExp(`^[0-9a-fA-F]{${length * 2}}$`).test(hex)) {
    throw new OnionEnvelopeError('missing-key', `${label} must be a ${length}-byte hex value`);
  }
  return Buffer.from(hex, 'hex');
}

function rawKey(value: string, label: string): Buffer {
  return hexBytes(value, 32, label);
}

function publicKeyObject(raw: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function privateKeyObject(raw: Buffer): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function generateOnionKeyPair(): OnionKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    privateKey: `0x${priv.toString('hex')}`,
    publicKey: `0x${pub.toString('hex')}`,
  };
}

export function onionPublicKey(privateKey: string): string {
  const priv = privateKeyObject(rawKey(privateKey, 'onion private key'));
  const pub = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return `0x${pub.toString('hex')}`;
}

// ── Byte helpers ──────────────────────────────────────────────────────────────

class Writer {
  private readonly parts: Buffer[] = [];

  raw(value: Buffer): this {
    this.parts.push(value);
    return this;
  }

  u8(value: number): this {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(value & 0xff, 0);
    return this.raw(b);
  }

  u16(value: number): this {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(value & 0xffff, 0);
    return this.raw(b);
  }

  u32(value: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(value >>> 0, 0);
    return this.raw(b);
  }

  u64(value: bigint): this {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64BE(value, 0);
    return this.raw(b);
  }

  big(value: bigint, size: number): this {
    if (value < 0n) throw new OnionEnvelopeError('malformed', 'amount must be non-negative');
    const hex = value.toString(16).padStart(size * 2, '0');
    if (hex.length > size * 2) throw new OnionEnvelopeError('too-large', 'amount does not fit');
    return this.raw(Buffer.from(hex, 'hex'));
  }

  lenBytes(value: Buffer, max = 255): this {
    if (value.length > max) {
      throw new OnionEnvelopeError('too-large', `field exceeds ${max} bytes`);
    }
    return this.u8(value.length).raw(value);
  }

  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

class Reader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  private need(n: number): void {
    if (n < 0 || this.offset + n > this.buf.length) {
      throw new OnionEnvelopeError('malformed', 'truncated payload');
    }
  }

  raw(n: number): Buffer {
    this.need(n);
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  u8(): number {
    this.need(1);
    return this.buf.readUInt8(this.offset++);
  }

  u16(): number {
    this.need(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  big(size: number): bigint {
    return BigInt(`0x${this.raw(size).toString('hex')}`);
  }

  lenBytes(max = 255): Buffer {
    const n = this.u8();
    if (n > max) throw new OnionEnvelopeError('malformed', `field exceeds ${max} bytes`);
    return this.raw(n);
  }
}

function sha256(...parts: Buffer[]): Buffer {
  const h = createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
}

function deriveLayerKeys(
  shared: Buffer,
  ephemeralPub: Buffer,
  onionPub: Buffer,
  paymentId: string,
  position: number,
  expiresAtBlock: bigint,
): { key: Buffer; failureKey: Buffer } {
  const salt = sha256(ephemeralPub, onionPub);
  const info = Buffer.from(
    `${ONION_PROFILE}|${paymentId}|${position}|${expiresAtBlock.toString()}`,
    'utf8',
  );
  const key = Buffer.from(hkdfSync('sha256', shared, salt, info, 32));
  const failureKey = Buffer.from(
    hkdfSync('sha256', shared, salt, Buffer.from('omnia/onion/failure/v1', 'utf8'), 32),
  );
  return { key, failureKey };
}

// ── Layer payload ─────────────────────────────────────────────────────────────

interface LayerPayload {
  position: number;
  final: boolean;
  blinded: boolean;
  via: string;
  amount: bigint;
  tokenId: string;
  channelId?: string;
  timeoutBlock?: bigint;
  receiverId?: string;
  onward: Buffer;
}

function encodePayload(p: LayerPayload): Buffer {
  const w = new Writer()
    .raw(PAYLOAD_MAGIC)
    .u8((p.final ? FLAG_FINAL : 0) | (p.blinded ? FLAG_BLINDED : 0))
    .u16(p.position)
    .lenBytes(Buffer.from(p.via, 'utf8'))
    .big(p.amount, 32)
    .lenBytes(Buffer.from(p.tokenId, 'utf8'))
    .lenBytes(Buffer.from(p.channelId ?? '', 'utf8'))
    .u64(p.timeoutBlock ?? 0n)
    .lenBytes(Buffer.from(p.receiverId ?? '', 'utf8'))
    .u32(p.onward.length)
    .raw(p.onward);
  const body = w.build();
  if (body.length > MAX_PAYLOAD_BYTES) {
    throw new OnionEnvelopeError('too-large', `onion payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  const pad = (PAD_BUCKET - (body.length % PAD_BUCKET)) % PAD_BUCKET;
  return pad === 0 ? body : Buffer.concat([body, randomBytes(pad)]);
}

function decodePayload(plaintext: Buffer): LayerPayload {
  const r = new Reader(plaintext);
  if (!r.raw(4).equals(PAYLOAD_MAGIC)) {
    throw new OnionEnvelopeError('malformed', 'onion payload magic mismatch');
  }
  const flags = r.u8();
  const position = r.u16();
  const via = r.lenBytes().toString('utf8');
  const amount = r.big(32);
  const tokenId = r.lenBytes().toString('utf8');
  const channelId = r.lenBytes().toString('utf8');
  const timeout = r.u64();
  const receiverId = r.lenBytes().toString('utf8');
  const onwardLen = r.u32();
  if (onwardLen > MAX_ENVELOPE_BYTES) {
    throw new OnionEnvelopeError('too-large', 'onward envelope exceeds the size limit');
  }
  const onward = onwardLen === 0 ? Buffer.alloc(0) : r.raw(onwardLen);
  if (via.length === 0) throw new OnionEnvelopeError('malformed', 'hop destination is empty');
  if (!(flags & FLAG_FINAL) && amount <= 0n) {
    throw new OnionEnvelopeError('malformed', 'hop amount must be positive');
  }
  if (position >= MAX_HOPS) throw new OnionEnvelopeError('too-large', 'hop position exceeds the limit');
  if (!(flags & FLAG_FINAL) && onward.length === 0) {
    throw new OnionEnvelopeError('malformed', 'a forwarding layer must carry the next envelope');
  }
  return {
    position,
    final: (flags & FLAG_FINAL) !== 0,
    blinded: (flags & FLAG_BLINDED) !== 0,
    via,
    amount,
    tokenId,
    ...(channelId ? { channelId } : {}),
    ...(timeout > 0n ? { timeoutBlock: timeout } : {}),
    ...(receiverId ? { receiverId } : {}),
    onward,
  };
}

// ── Layer sealing / opening ───────────────────────────────────────────────────

interface SealParams extends LayerPayload {
  onionPub: string;
  paymentId: string;
  expiresAtBlock: bigint;
}

function sealLayer(p: SealParams): { bytes: Buffer; failureKey: string } {
  const onionPub = rawKey(p.onionPub, 'onion public key');
  const { publicKey: ephemeralPubKey, privateKey: ephemeralPrivKey } = generateKeyPairSync('x25519');
  const ephemeralPub = ephemeralPubKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const shared = diffieHellman({
    privateKey: ephemeralPrivKey,
    publicKey: publicKeyObject(onionPub),
  });
  const { key, failureKey } = deriveLayerKeys(
    shared,
    ephemeralPub,
    onionPub,
    p.paymentId,
    p.position,
    p.expiresAtBlock,
  );
  const plaintext = encodePayload(p);
  const nonce = randomBytes(NONCE_LEN);
  const layerId = randomBytes(LAYER_ID_LEN);

  const header = new Writer()
    .raw(MAGIC)
    .u8(VERSION)
    .u8(PROFILE_ID)
    .u16(p.position)
    .u8(p.final ? FLAG_FINAL : 0)
    .raw(layerId)
    .u64(p.expiresAtBlock)
    .raw(ephemeralPub)
    .raw(nonce)
    .u16(plaintext.length)
    .build();

  const aad = new Writer()
    .raw(header)
    .lenBytes(Buffer.from(p.paymentId, 'utf8'), MAX_PAYMENT_ID_BYTES)
    .build();

  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([header, ciphertext, tag]);
  if (out.length > MAX_ENVELOPE_BYTES) {
    throw new OnionEnvelopeError('too-large', `onion envelope exceeds ${MAX_ENVELOPE_BYTES} bytes`);
  }
  return { bytes: out, failureKey: `0x${failureKey.toString('hex')}` };
}

interface ParsedLayer {
  position: number;
  final: boolean;
  layerId: string;
  expiresAtBlock: bigint;
  ephemeralPub: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
  header: Buffer;
}

function parseLayer(envelope: Buffer): ParsedLayer {
  if (envelope.length < HEADER_LEN + TAG_LEN) {
    throw new OnionEnvelopeError('malformed', 'onion envelope is truncated');
  }
  if (envelope.length > MAX_ENVELOPE_BYTES) {
    throw new OnionEnvelopeError('too-large', `onion envelope exceeds ${MAX_ENVELOPE_BYTES} bytes`);
  }
  const r = new Reader(envelope.subarray(0, HEADER_LEN));
  if (!r.raw(8).equals(MAGIC)) {
    throw new OnionEnvelopeError('malformed', 'not an onion envelope');
  }
  const version = r.u8();
  const profile = r.u8();
  const position = r.u16();
  const flags = r.u8();
  const layerId = r.raw(LAYER_ID_LEN).toString('hex');
  const expiresAtBlock = r.u64();
  const ephemeralPub = r.raw(32);
  const nonce = r.raw(NONCE_LEN);
  const ciphertextLen = r.u16();
  if (version !== VERSION) {
    throw new OnionEnvelopeError('unsupported-profile', `unsupported onion version ${version}`);
  }
  if (profile !== PROFILE_ID) {
    throw new OnionEnvelopeError('unsupported-profile', `unsupported onion profile ${profile}`);
  }
  if (position >= MAX_HOPS) {
    throw new OnionEnvelopeError('too-large', 'hop position exceeds the limit');
  }
  if (envelope.length !== HEADER_LEN + ciphertextLen + TAG_LEN) {
    throw new OnionEnvelopeError('malformed', 'onion envelope length does not match its header');
  }
  return {
    position,
    final: (flags & FLAG_FINAL) !== 0,
    layerId,
    expiresAtBlock,
    ephemeralPub,
    nonce,
    ciphertext: envelope.subarray(HEADER_LEN, HEADER_LEN + ciphertextLen),
    tag: envelope.subarray(HEADER_LEN + ciphertextLen),
    header: envelope.subarray(0, HEADER_LEN),
  };
}

interface OpenedLayer extends LayerPayload {
  layerId: string;
  expiresAtBlock: bigint;
  failureKey: string;
}

function openLayer(layer: ParsedLayer, self: EnvelopePeelSelf, ctx: EnvelopePeelContext): OpenedLayer {
  if (!self.onionPrivateKey) {
    throw new OnionEnvelopeError('missing-key', 'this hop has no onion private key');
  }
  if (!ctx.paymentId) {
    throw new OnionEnvelopeError('replay-domain', 'peeling an onion layer requires a payment id');
  }
  const onionPriv = rawKey(self.onionPrivateKey, 'onion private key');
  const onionPub = createPublicKey(privateKeyObject(onionPriv))
    .export({ format: 'der', type: 'spki' })
    .subarray(-32);
  const shared = diffieHellman({
    privateKey: privateKeyObject(onionPriv),
    publicKey: publicKeyObject(layer.ephemeralPub),
  });
  if (layer.expiresAtBlock > 0n && ctx.currentBlock !== undefined
    && ctx.currentBlock > layer.expiresAtBlock) {
    throw new OnionEnvelopeError('expired', 'onion path has expired');
  }
  const { key, failureKey } = deriveLayerKeys(
    shared,
    layer.ephemeralPub,
    onionPub,
    ctx.paymentId,
    layer.position,
    layer.expiresAtBlock,
  );
  const aad = new Writer()
    .raw(layer.header)
    .lenBytes(Buffer.from(ctx.paymentId, 'utf8'), MAX_PAYMENT_ID_BYTES)
    .build();

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('chacha20-poly1305', key, layer.nonce, {
      authTagLength: TAG_LEN,
    });
    decipher.setAAD(aad, { plaintextLength: layer.ciphertext.length });
    decipher.setAuthTag(layer.tag);
    plaintext = Buffer.concat([decipher.update(layer.ciphertext), decipher.final()]);
  } catch {
    // Do not reveal whether the key, tag, payment id or expiry was wrong.
    throw new OnionEnvelopeError('decrypt-failed', 'onion layer could not be decrypted');
  }
  const payload = decodePayload(plaintext);
  if (payload.position !== layer.position || payload.final !== layer.final) {
    throw new OnionEnvelopeError('malformed', 'layer payload does not match its header');
  }
  return {
    ...payload,
    layerId: layer.layerId,
    expiresAtBlock: layer.expiresAtBlock,
    failureKey: `0x${failureKey.toString('hex')}`,
  };
}

// ── Envelope encode/decode ────────────────────────────────────────────────────

function encodeEnvelope(value: Buffer, prefix: string): string {
  return `${prefix}${value.toString('base64url')}`;
}

function decodeEnvelope(value: string, prefix: string): Buffer {
  if (!value.startsWith(prefix)) {
    throw new OnionEnvelopeError('malformed', `expected an ${prefix} envelope`);
  }
  const body = value.slice(prefix.length);
  if (body.length === 0) throw new OnionEnvelopeError('malformed', 'empty envelope');
  let buf: Buffer;
  try {
    buf = Buffer.from(body, 'base64url');
  } catch {
    throw new OnionEnvelopeError('malformed', 'envelope is not base64url');
  }
  if (buf.length > MAX_ENVELOPE_BYTES) {
    throw new OnionEnvelopeError('too-large', `envelope exceeds ${MAX_ENVELOPE_BYTES} bytes`);
  }
  return buf;
}

// ── Blinded paths ─────────────────────────────────────────────────────────────

export interface BlindedPath {
  profile: string;
  introductionPoint: string;
  expiresAtBlock: bigint;
  blindedId: string;
  /** The onion envelope to send to the introduction point. */
  envelope: string;
}

export interface CreateBlindedPathParams {
  introductionPoint: string;
  /** Hops after the sender; `hops[0].from` must be the introduction point. */
  hops: (RoutingHop | SwapHop)[];
  onionKeys: Record<string, string>;
  /** The real receiver id, used only to derive the blinded id. */
  receiverId: string;
  /** The real receiver's onion public key. */
  receiverOnionKey: string;
  paymentId: string;
  expiresAtBlock: bigint;
}

function deriveBlindedId(receiverId: string, paymentId: string, expiresAtBlock: bigint): string {
  const hash = sha256(
    Buffer.from('omnia/blinded/id/v1|', 'utf8'),
    Buffer.from(receiverId, 'utf8'),
    Buffer.from('|', 'utf8'),
    Buffer.from(paymentId, 'utf8'),
    Buffer.from(`|${expiresAtBlock.toString()}`, 'utf8'),
  );
  return `0x${hash.toString('hex')}`;
}

export function verifyBlindedId(params: {
  blindedId: string;
  receiverId: string;
  paymentId: string;
  expiresAtBlock: bigint;
}): boolean {
  const expected = deriveBlindedId(params.receiverId, params.paymentId, params.expiresAtBlock);
  try {
    return timingSafeEqual(rawKey(expected, 'blinded id'), rawKey(params.blindedId, 'blinded id'));
  } catch {
    return false;
  }
}

export function createBlindedPath(params: CreateBlindedPathParams): string {
  if (params.hops.length === 0) {
    throw new OnionEnvelopeError('bad-route', 'a blinded path needs at least one hop');
  }
  if (params.hops[0].from !== params.introductionPoint) {
    throw new OnionEnvelopeError(
      'bad-route',
      'the first blinded-path hop must start at the introduction point',
    );
  }
  const blindedId = deriveBlindedId(
    params.receiverId,
    params.paymentId,
    params.expiresAtBlock,
  );
  const envelope = createOnionRoutingCodec().build(params.hops, {
    paymentId: params.paymentId,
    expiresAtBlock: params.expiresAtBlock,
    receiverId: blindedId,
    blinded: true,
    receiverOnionKey: params.receiverOnionKey,
    onionKeys: {
      ...params.onionKeys,
      [blindedId]: params.receiverOnionKey,
    },
  });
  const w = new Writer()
    .raw(BLIND_MAGIC)
    .u8(VERSION)
    .u8(PROFILE_ID)
    .u64(params.expiresAtBlock)
    .lenBytes(Buffer.from(params.introductionPoint, 'utf8'))
    .lenBytes(Buffer.from(blindedId, 'utf8'))
    .u32(Buffer.byteLength(envelope, 'utf8'))
    .raw(Buffer.from(envelope, 'utf8'));
  const out = w.build();
  if (out.length > MAX_BLINDED_PATH_BYTES) {
    throw new OnionEnvelopeError('too-large', 'blinded path exceeds the size limit');
  }
  return encodeEnvelope(out, BLINDED_PREFIX);
}

export function parseBlindedPath(value: string): BlindedPath {
  const buf = decodeEnvelope(value, BLINDED_PREFIX);
  const r = new Reader(buf);
  if (!r.raw(BLIND_MAGIC.length).equals(BLIND_MAGIC)) {
    throw new OnionEnvelopeError('malformed', 'not a blinded path');
  }
  const version = r.u8();
  const profile = r.u8();
  if (version !== VERSION) {
    throw new OnionEnvelopeError('unsupported-profile', `unsupported blinded-path version ${version}`);
  }
  if (profile !== PROFILE_ID) {
    throw new OnionEnvelopeError('unsupported-profile', `unsupported blinded-path profile ${profile}`);
  }
  const expiresAtBlock = r.u64();
  const introductionPoint = r.lenBytes().toString('utf8');
  const blindedId = r.lenBytes().toString('utf8');
  const envelopeLen = r.u32();
  if (envelopeLen > MAX_BLINDED_PATH_BYTES) {
    throw new OnionEnvelopeError('too-large', 'blinded path envelope exceeds the size limit');
  }
  const envelope = r.raw(envelopeLen).toString('utf8');
  if (r.remaining !== 0) throw new OnionEnvelopeError('malformed', 'trailing blinded-path bytes');
  if (!introductionPoint) throw new OnionEnvelopeError('malformed', 'blinded path has no introduction point');
  return { profile: BLINDED_PROFILE, introductionPoint, expiresAtBlock, blindedId, envelope };
}

// ── Failure packets ───────────────────────────────────────────────────────────

export interface OnionFailure {
  code: string;
  /** 16-byte HMAC tag bound to the failing layer's key. */
  tag: string;
}

function failureTag(failureKey: string, paymentId: string, code: string): Buffer {
  return createHmac('sha256', rawKey(failureKey, 'failure key'))
    .update(`omnia/onion/failure/v1|${paymentId}|${code}`, 'utf8')
    .digest()
    .subarray(0, 16);
}

/**
 * Build a bounded failure packet. It carries only a code and a tag derived from
 * the failing layer's key, so a peer cannot learn the downstream route from it.
 */
export function createOnionFailurePacket(params: {
  code: string;
  failureKey: string;
  paymentId: string;
}): string {
  if (params.code.length === 0 || params.code.length > 64) {
    throw new OnionEnvelopeError('malformed', 'failure code must be 1–64 characters');
  }
  const packet = JSON.stringify({
    code: params.code,
    tag: `0x${failureTag(params.failureKey, params.paymentId, params.code).toString('hex')}`,
  });
  if (Buffer.byteLength(packet, 'utf8') > FAILURE_MAX_BYTES) {
    throw new OnionEnvelopeError('too-large', 'failure packet exceeds the size limit');
  }
  return encodeEnvelope(Buffer.from(packet, 'utf8'), ONION_FAILURE_PREFIX);
}

export interface MatchedOnionFailure {
  /** Index in the caller's failure-key list (i.e. the hop position). */
  position: number;
  code: string;
  failureKey: string;
}

/**
 * Identify which layer produced a failure packet. The sender supplies the
 * per-hop failure keys it retained while building the route; only the matching
 * hop's tag verifies.
 */
export function matchOnionFailure(params: {
  packet: string;
  paymentId: string;
  failureKeys: string[];
}): MatchedOnionFailure | null {
  const raw = decodeEnvelope(params.packet, ONION_FAILURE_PREFIX);
  if (raw.length > FAILURE_MAX_BYTES) {
    throw new OnionEnvelopeError('too-large', 'failure packet exceeds the size limit');
  }
  let parsed: OnionFailure;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as OnionFailure;
  } catch {
    throw new OnionEnvelopeError('malformed', 'failure packet is not valid JSON');
  }
  if (typeof parsed?.code !== 'string' || typeof parsed?.tag !== 'string') {
    throw new OnionEnvelopeError('malformed', 'failure packet is missing a code or tag');
  }
  const expected = hexBytes(parsed.tag, 16, 'failure tag');
  for (let i = 0; i < params.failureKeys.length; i += 1) {
    const tag = failureTag(params.failureKeys[i], params.paymentId, parsed.code);
    if (tag.length === expected.length && timingSafeEqual(tag, expected)) {
      return { position: i, code: parsed.code, failureKey: params.failureKeys[i] };
    }
  }
  return null;
}

// ── Codec ─────────────────────────────────────────────────────────────────────

export interface OnionBuiltEnvelope {
  envelope: string;
  /**
   * Per-layer failure keys, in route order (the last entry is the recipient).
   * Retain these to match an authenticated failure packet with
   * `matchOnionFailure`.
   */
  failureKeys: string[];
}

export interface OnionRoutingCodec extends RoutingEnvelopeCodec {
  readonly pathPrivacy: 'onion';
  readonly profile: typeof ONION_PROFILE;
  /** Build the envelope and return the failure keys the sender must retain. */
  buildWithKeys(hops: (RoutingHop | SwapHop)[], context?: EnvelopeBuildContext): OnionBuiltEnvelope;
}

function requireContext(build: EnvelopeBuildContext): {
  paymentId: string;
  expiresAtBlock: bigint;
  onionKeys: Record<string, string>;
} {
  if (!build.paymentId) {
    throw new OnionEnvelopeError('replay-domain', 'onion construction requires a payment id');
  }
  if (!build.onionKeys || Object.keys(build.onionKeys).length === 0) {
    throw new OnionEnvelopeError('missing-key', 'onion construction requires the hops’ onion keys');
  }
  return {
    paymentId: build.paymentId,
    expiresAtBlock: build.expiresAtBlock ?? 0n,
    onionKeys: build.onionKeys,
  };
}

export function createOnionRoutingCodec(): OnionRoutingCodec {
  const buildWithKeys = (
    hops: (RoutingHop | SwapHop)[],
    build?: EnvelopeBuildContext,
  ): OnionBuiltEnvelope => {
    const ctx = requireContext(build ?? {});
    if (hops.length === 0) {
      throw new OnionEnvelopeError('bad-route', 'an onion envelope needs at least one hop');
    }
    if (hops.length > MAX_HOPS) {
      throw new OnionEnvelopeError('too-large', `onion routing supports at most ${MAX_HOPS} hops`);
    }
    const last = hops[hops.length - 1];
    const receiverId = build?.receiverId ?? last.to;
    const receiverOnionKey = build?.receiverOnionKey ?? ctx.onionKeys[receiverId] ?? ctx.onionKeys[last.to];
    if (!receiverOnionKey) {
      throw new OnionEnvelopeError('missing-key', `no onion key for recipient ${receiverId}`);
    }

    const failureKeys = new Array<string>(hops.length + 1);
    const finalLayer = sealLayer({
      position: hops.length,
      final: true,
      blinded: build?.blinded === true,
      via: receiverId,
      amount: 0n,
      tokenId: last.tokenId,
      receiverId,
      onward: Buffer.alloc(0),
      onionPub: receiverOnionKey,
      paymentId: ctx.paymentId,
      expiresAtBlock: ctx.expiresAtBlock,
    });
    failureKeys[hops.length] = finalLayer.failureKey;
    let onward = finalLayer.bytes;

    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = hops[i];
      const onionPub = ctx.onionKeys[hop.from];
      if (!onionPub) {
        throw new OnionEnvelopeError('missing-key', `no onion key for hop ${hop.from}`);
      }
      const layer = sealLayer({
        position: i,
        final: false,
        blinded: false,
        via: hop.to,
        amount: hop.amount,
        tokenId: hop.tokenId,
        ...(hop.channelId ? { channelId: hop.channelId } : {}),
        ...(hop.timeoutBlock !== undefined ? { timeoutBlock: hop.timeoutBlock } : {}),
        onward,
        onionPub,
        paymentId: ctx.paymentId,
        expiresAtBlock: ctx.expiresAtBlock,
      });
      failureKeys[i] = layer.failureKey;
      onward = layer.bytes;
    }
    return { envelope: encodeEnvelope(onward, ONION_PREFIX), failureKeys };
  };

  return {
    pathPrivacy: 'onion',
    profile: ONION_PROFILE,
    buildWithKeys,
    build(hops, build?: EnvelopeBuildContext) {
      return buildWithKeys(hops, build).envelope;
    },

    peel(envelope, self, peel?: EnvelopePeelContext): PeelResult {
      try {
        const buf = decodeEnvelope(envelope, ONION_PREFIX);
        const layer = parseLayer(buf);
        const opened = openLayer(layer, self, peel ?? {});
        if (opened.final) {
          return {
            kind: 'final',
            ...(opened.receiverId ? { receiverId: opened.receiverId } : {}),
            ...(opened.blinded ? { blinded: true } : {}),
            ...(opened.expiresAtBlock > 0n ? { expiresAtBlock: opened.expiresAtBlock } : {}),
            layerId: opened.layerId,
            failureKey: opened.failureKey,
          };
        }
        const next: ForwardHop = {
          via: opened.via,
          amount: opened.amount,
          tokenId: opened.tokenId,
          ...(opened.channelId ? { channelId: opened.channelId } : {}),
          ...(opened.timeoutBlock !== undefined ? { timeoutBlock: opened.timeoutBlock } : {}),
        };
        return {
          kind: 'forward',
          next,
          ...(opened.onward.length > 0
            ? { onward: encodeEnvelope(opened.onward, ONION_PREFIX) }
            : {}),
          layerId: opened.layerId,
          failureKey: opened.failureKey,
        };
      } catch (error) {
        if (error instanceof OnionEnvelopeError) {
          return { kind: 'invalid', reason: error.message, code: error.code };
        }
        return { kind: 'invalid', reason: 'onion envelope could not be processed', code: 'malformed' };
      }
    },
  };
}

// Re-export the route type for callers that build onion routes.
export type OnionRoute = Route;
