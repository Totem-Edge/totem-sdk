import {
  TIP_HINT_BYTES,
  TIP_RECORD_BYTES,
  TIP_RECORD_SIGNED_BYTES,
  decodeTipHint,
  decodeTipRecord,
  encodeTipHint,
  encodeTipRecord,
  evaluateTipHint,
  evaluateTipRecord,
  hintFits,
  makeTipHint,
  maxUplinkPayload,
  recordFits,
  tipRecordMessage,
} from '@totemsdk/edge-lorawan';
import type { SignedTipRecord, TipBeaconVerifier } from '@totemsdk/edge-lorawan';

const bytes = (n: number, seed: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (seed + i * 31) & 0xff;
  return out;
};

const record = (): SignedTipRecord => ({
  networkId: 1,
  height: 1000,
  tipHash: bytes(32, 2),
  prevHash: bytes(32, 3),
  generatedAt: 1_000_000,
  signerKeyId: bytes(32, 4),
  signature: bytes(64, 5),
});

describe('chain-tip hint', () => {
  test('round-trips in 17 bytes', () => {
    const source = record();
    const hint = makeTipHint(source);
    const encoded = encodeTipHint(hint);
    expect(encoded).toHaveLength(TIP_HINT_BYTES);
    expect(decodeTipHint(encoded)).toEqual(hint);
    expect(Array.from(hint.tipTag)).toEqual(Array.from(source.tipHash.slice(0, 8)));
  });

  test('fits every region and data rate in the table', () => {
    const limits = [19, 51, 61, 115, 133, 242, 250];
    for (const limit of limits) expect(limit).toBeGreaterThanOrEqual(TIP_HINT_BYTES);
    expect(hintFits('EU868', 0)).toBe(true);
    expect(hintFits('US915', 0)).toBe(true);
    expect(hintFits('AS923', 2)).toBe(true);
    expect(maxUplinkPayload('eu868', 5)).toBe(242);
    expect(maxUplinkPayload('NOPE', 0)).toBeUndefined();
  });

  test('a hint can only fetch, never advance', () => {
    const hint = makeTipHint({ networkId: 1, height: 1001, tipHash: bytes(32, 9) });
    expect(evaluateTipHint(hint, { networkId: 1, lastHeight: 1000 })).toBe('fetch');
    expect(evaluateTipHint(hint, { networkId: 1, lastHeight: 1001 })).toBe('ignore');
    expect(evaluateTipHint(hint, { networkId: 2, lastHeight: 0 })).toBe('ignore');

    // A forged tag with an absurd height still only asks for a fetch.
    const forged = { networkId: 1, height: 0xffffffff, tipTag: bytes(8, 0xff) };
    expect(evaluateTipHint(forged, { networkId: 1, lastHeight: 0 })).toBe('fetch');
  });

  test('rejects the wrong size and version', () => {
    expect(() => decodeTipHint(new Uint8Array(TIP_HINT_BYTES - 1))).toThrow(/17 bytes/);
    const encoded = encodeTipHint({ networkId: 1, height: 1, tipTag: bytes(8, 1) });
    encoded[0] = 9;
    expect(() => decodeTipHint(encoded)).toThrow(/version/);
  });
});

describe('signed tip record', () => {
  test('round-trips in 177 bytes and signs 113', () => {
    const source = record();
    const encoded = encodeTipRecord(source);
    expect(encoded).toHaveLength(TIP_RECORD_BYTES);
    expect(tipRecordMessage(source)).toHaveLength(TIP_RECORD_SIGNED_BYTES);
    expect(decodeTipRecord(encoded)).toEqual(source);
  });

  test('fits EU868 DR4+ and US915 DR3+, not the small rates', () => {
    expect(recordFits('EU868', 3)).toBe(false);
    expect(recordFits('EU868', 4)).toBe(true);
    expect(recordFits('US915', 2)).toBe(false);
    expect(recordFits('US915', 3)).toBe(true);
  });

  test('a valid record fetches but never advances', async () => {
    const verify = jest.fn(async () => true);
    const verifier: TipBeaconVerifier = { verify };
    const source = record();
    const decision = await evaluateTipRecord(source, {
      verifier,
      publicKey: bytes(32, 7),
      signerKeyId: source.signerKeyId,
      networkId: 1,
      lastHeight: 999,
      maxAgeMs: 10_000,
      now: source.generatedAt + 500,
    });

    expect(decision).toEqual({ kind: 'fetch', height: 1000, tipHash: source.tipHash });
    expect(verify).toHaveBeenCalledTimes(1);
    const [, message, signature] = verify.mock.calls[0] as unknown as [Uint8Array, Uint8Array, Uint8Array];
    expect(message).toHaveLength(TIP_RECORD_SIGNED_BYTES);
    expect(signature).toEqual(source.signature);
  });

  test('ignores a wrong network, key, height, age or signature', async () => {
    const source = record();
    const base = {
      verifier: { verify: () => true },
      publicKey: bytes(32, 7),
      signerKeyId: source.signerKeyId,
      networkId: 1,
      lastHeight: 999,
      maxAgeMs: 10_000,
      now: source.generatedAt + 500,
    };

    await expect(evaluateTipRecord({ ...source, networkId: 2 }, base))
      .resolves.toEqual({ kind: 'ignore', reason: 'wrong-network' });
    await expect(evaluateTipRecord(source, { ...base, lastHeight: 1000 }))
      .resolves.toEqual({ kind: 'ignore', reason: 'not-newer' });
    await expect(evaluateTipRecord({ ...source, signerKeyId: bytes(32, 8) }, base))
      .resolves.toEqual({ kind: 'ignore', reason: 'wrong-key' });
    await expect(evaluateTipRecord(source, { ...base, now: source.generatedAt + 20_000 }))
      .resolves.toEqual({ kind: 'ignore', reason: 'stale' });
    await expect(evaluateTipRecord(source, { ...base, now: source.generatedAt - 120_000 }))
      .resolves.toEqual({ kind: 'ignore', reason: 'future' });
    await expect(evaluateTipRecord(source, { ...base, verifier: { verify: () => false } }))
      .resolves.toEqual({ kind: 'ignore', reason: 'bad-signature' });
    await expect(evaluateTipRecord(source, {
      ...base,
      verifier: { verify: () => { throw new Error('bad key'); } },
    })).resolves.toEqual({ kind: 'ignore', reason: 'bad-signature' });
  });

  test('rejects malformed encodings', () => {
    const source = record();
    expect(() => encodeTipRecord({ ...source, signature: bytes(10, 1) })).toThrow(/signature must be 64/);
    expect(() => decodeTipRecord(new Uint8Array(10))).toThrow(/177 bytes/);
    const encoded = encodeTipRecord(source);
    encoded[0] = 9;
    expect(() => decodeTipRecord(encoded)).toThrow(/version/);
  });
});
