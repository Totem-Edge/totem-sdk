/**
 * Strict canonical JSON + hash (TVI-A1) — golden vectors and negative cases.
 *
 * Golden digests are SHA3-256 computed independently (Python hashlib) so they
 * pin cross-language agreement, not just this implementation's self-consistency.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson, canonicalJsonStrict } from '../canonical.js';
import { hashCanonical, hashCanonicalStrict } from '../canonical-hash.js';

interface CanonicalVector {
  name: string;
  domain: string;
  value: unknown;
  canonicalJson: string;
  sha3_256: string;
}

interface CanonicalVectorFixture {
  schema: string;
  version: number;
  vectors: CanonicalVector[];
}

const fixture = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../..', 'packages/core/test-vectors/canonical-json-strict-v1.json'),
    'utf8',
  ),
) as CanonicalVectorFixture;

describe('canonicalJsonStrict — encoding (RFC 8785 JCS subset)', () => {
  it('sorts object keys and serializes nested values canonically', () => {
    expect(canonicalJsonStrict({ b: 2, a: [1, 'x'] })).toBe('{"a":[1,"x"],"b":2}');
    expect(canonicalJsonStrict({ beneficiary: 'ben1', amount: '5000000', nested: { k: 'v' } }))
      .toBe('{"amount":"5000000","beneficiary":"ben1","nested":{"k":"v"}}');
  });

  it('agrees with the legacy encoder on well-formed JSON values', () => {
    const values = [
      { b: 2, a: [1, 'x'] },
      [3, 1, 2],
      'plain string',
      42,
      true,
      null,
    ];
    for (const v of values) {
      expect(canonicalJsonStrict(v)).toBe(canonicalJson(v));
    }
  });

  it('rejects undefined', () => {
    expect(() => canonicalJsonStrict({ a: undefined })).toThrow(/undefined/);
  });

  it('rejects bigint', () => {
    expect(() => canonicalJsonStrict({ a: 100n })).toThrow(/bigint/);
  });

  it('rejects non-finite numbers', () => {
    expect(() => canonicalJsonStrict({ a: NaN })).toThrow(/non-finite/);
    expect(() => canonicalJsonStrict({ a: Infinity })).toThrow(/non-finite/);
  });

  it('rejects cyclic objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJsonStrict(cyclic)).toThrow(/cyclic/);
  });

  it('rejects sparse arrays instead of silently emitting holes', () => {
    const sparse = [1];
    sparse[2] = 3;
    expect(() => canonicalJsonStrict(sparse)).toThrow(/sparse array hole/);
    expect(() => hashCanonicalStrict('D', sparse)).toThrow(/sparse array hole/);
  });

  it('rejects non-plain objects (Date, Map, class instances)', () => {
    expect(() => canonicalJsonStrict(new Date(0))).toThrow(/non-plain object \(Date\)/);
    expect(() => canonicalJsonStrict(new Map([['a', 1]]))).toThrow(/non-plain object \(Map\)/);
    class Box {
      constructor(readonly value = 1) {}
    }
    expect(() => canonicalJsonStrict(new Box())).toThrow(/non-plain object \(Box\)/);
  });

  it('accepts null-prototype objects but rejects lone surrogates', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.a = 1;
    expect(canonicalJsonStrict(bare)).toBe('{"a":1}');

    expect(() => canonicalJsonStrict('\ud800')).toThrow(/lone high surrogate/);
    expect(() => canonicalJsonStrict({ ['\udc00']: 1 })).toThrow(/lone low surrogate/);
    // A valid surrogate pair is well-formed and must still encode.
    expect(canonicalJsonStrict('😀')).toBe('"😀"');
  });

  it('rejects integers beyond the safe range', () => {
    expect(() => canonicalJsonStrict({ n: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow(/unsafe integer/);
  });
});

describe('hashCanonicalStrict — golden digests', () => {
  it('matches independently computed SHA3-256 golden vectors', () => {
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', { b: 2, a: [1, 'x'] }))
      .toBe('0b01ea80b70943a653128f85fb40d9be902525c6f0828ea156db57c65cd17e1a');
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', { beneficiary: 'ben1', amount: '5000000', nested: { k: 'v' } }))
      .toBe('ce5686c1327886144c41b4bd0db3e1aa933f1e682eb4c0ea7b027e9063cadba6');
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', null))
      .toBe('3655d73a1bdb7395b10ccf52a15cf5038695825f5cab29531c596998b88c7132');
  });

  it('agrees with the legacy hash on well-formed values', () => {
    const value = { b: 2, a: [1, 'x'] };
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', value))
      .toBe(hashCanonical('TOTEM_TEST_CANONICAL_V1', value));
  });

  it('rejects undefined through the strict path', () => {
    expect(() => hashCanonicalStrict('D', { a: undefined })).toThrow(/undefined/);
  });
});


describe('canonical JSON strict-v2 conformance fixture', () => {
  it('loads the published fixture', () => {
    expect(fixture.schema).toBe('totem.conformance.canonical-json-strict');
    expect(fixture.version).toBe(1);
    expect(fixture.vectors.length).toBeGreaterThan(0);
  });

  it.each(fixture.vectors)('$name: canonicalJsonStrict + hashCanonicalStrict', (vector) => {
    expect(canonicalJsonStrict(vector.value)).toBe(vector.canonicalJson);
    expect(hashCanonicalStrict(vector.domain, vector.value)).toBe(vector.sha3_256);
  });
});

describe('legacy canonicalJson — frozen behaviour (TVI-A2)', () => {
  it('preserves historical preimages for well-formed values', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(hashCanonical('TOTEM_LEGACY_TEST_V1', { b: 2, a: 1 }))
      .toBe('140f1c52eb4401e5dad2e444e5c79331a9998193e840a8e4b7f29896eedd2fca');
  });

  it('keeps the legacy undefined/bigint quirks that strict v2 rejects', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1,"b":undefined}');
    expect(canonicalJson([undefined])).toBe('[]');
    expect((canonicalJson as (value: unknown) => unknown)(undefined)).toBeUndefined();
    expect(() => canonicalJson({ a: 1n })).toThrow(TypeError);
  });
});
