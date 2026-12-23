# CANON-1 probe — recursive-mast v1 TS vs Rust null handling

Input payload (version 1, domain `MANF`):

```json
{ "a": null, "b": 1 }
```

TypeScript `packages/recursive-mast/src/canonical-encoding.ts` calls
`canonicalJsonStrict(payload)`, which keeps null:

- canonical JSON: `{"a":null,"b":1}`
- preimage bytes: `0001` + `4d414e46` (`MANF`) + canonical JSON
- SHA3-256: `9f09f107023b130d2ddbb32d535e7c0592a8846e657a93d43bea042b6d4b0848`

Rust `packages/recursive-mast/rust/src/canonical.rs` `deep_sort_keys` skips
object entries where `val.is_null()` (lines 21–29):

- canonical JSON payload: `{"b":1}`
- preimage bytes: `0001` + `4d414e46` + `{"b":1}`
- SHA3-256: `dff6bcbe9486faadbaf9e89c9235f0fefd303bc7cc89060eb2de186ffa81505a`

Both paths declare `CANONICAL_ENCODING_VERSION = 1`, so a consuming verifier in
the other language computes a different digest for the same payload. Rust also
sorts keys by Rust `String` order (UTF-8/code-point order), while TS sorts by
UTF-16 code units, which differs for keys containing supplementary characters.
