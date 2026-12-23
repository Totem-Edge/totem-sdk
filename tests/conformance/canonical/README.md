# Canonical JSON strict-v2 conformance harness

The normative fixture is `packages/core/test-vectors/canonical-json-strict-v1.json`:
JSON values encoded with `canonicalJsonStrict` (TVI-A1 strict v2, RFC 8785 JCS
subset) and hashed as `hex(SHA3-256(UTF8(domain || canonicalJsonStrict(value))))`.

Independent runners:

```sh
node tests/conformance/canonical/verify.mjs
python3 tests/conformance/canonical/verify.py
/usr/local/bin/node node_modules/jest/bin/jest.js --config tests/jest/core.cjs --runInBand tests/unit/core/src/__tests__/canonical-strict.test.ts
```

The JS and Python runners deliberately do not import `@totemsdk/core`; they
re-implement the encoder and hash with Node/OpenSSL and Python `hashlib`. The
Jest test checks the shipped implementation against the same fixture and pins
legacy `canonicalJson` behaviour separately.

Scope/limits:

- Vectors cover JSON values (objects, arrays, strings, booleans, null, safe
  integers, and simple decimals).
- Negative cases native to JavaScript (`undefined`, `bigint`, `NaN`/`Infinity`,
  unsafe integers, cycles, sparse arrays, non-plain objects, lone surrogates)
  are tested in the Jest suite because JSON cannot transport them.
- Legacy encoders are frozen and are not expected to match these vectors; see
  `docs/audits/2026-12-canonicalization/README.md`.
