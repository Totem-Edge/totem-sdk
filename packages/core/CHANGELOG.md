# Changelog

## [Unreleased]

### Added

- Shared exact token amount helpers (`decodeTokenAmount`, `encodeTokenAmount`, `tokenAtomsToDisplay`, `displayToTokenAtoms`, `resolveTokenDecimals`, `describeTokenAmount`, `formatTokenAmount`, `formatRawTokenAmount`) with explicit missing-metadata errors instead of a 44-decimal fallback.
- `canonicalJsonStrict` (RFC 8785 JCS subset — rejects undefined/bigint/non-finite/cycles) and `hashCanonicalStrict` with cross-language golden vectors.
- `hashCanonical` now uses the pure-JS Noble SHA3-256 kernel (WASM-free canonicalization; output unchanged).
