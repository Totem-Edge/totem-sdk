# Canonical JSON re-baseline — 2026-12-23

**Baseline inspected:** `main@06d63300` (2026-12-23)
**Companion docs:** TVI-A1 Canonical Commitment ABI v0.2, TVI-A2 Legacy Compatibility and Migration, `TVI-SDK-AUDIT.md` (first-pass source audit on an older index).
**Status:** Re-baseline complete; strict v2 vectors and exact-copy consolidation landed. Legacy encoders are frozen and intentionally not rewritten here.

---

## 1. What changed since the first-pass audit

The first-pass TVI-SDK-AUDIT described strict canonical JSON as missing. It is no longer missing:

- TVI-A1 strict v2 was implemented in `2a21e22b` (2026-11-28) and hardened in `95157139` (2026-11-29).
- `@totemsdk/core` exports `canonicalJsonStrict` (`packages/core/src/canonical.ts`) and `hashCanonicalStrict` (`packages/core/src/canonical-hash.ts`).
- Strict v2 is already adopted by `recursive-mast`, `omnia-factory`, `omnia` state/transition hashes, `vtxo` commitments, `proof-anchor`, `experience`, and `agent-policy/settlement-evidence`.
- `core/src/canonical-hash.ts` itself uses the Noble SHA3-256 kernel, so the strict and legacy core canonical hashes are WASM-free.

This pass therefore did **not** add another canonical spec or re-encode legacy digests. It:

1. re-inventoried every canonical JSON encoder in the current tree (there are more than the four named in the first-pass audit);
2. consolidated the exact-behaviour copies and routed their canonical hashing through core's single `hashCanonical` helper;
3. froze every divergent legacy encoder and documented its exact quirks;
4. published a standalone strict-v2 vector fixture with independent JS and Python runners and pinned legacy behaviour in the Jest suite.

---

## 2. Current encoder inventory

Classes describe **behaviour**, not just filenames. Two files in the same class produce byte-identical encodings.

### Active strict v2 (new commitments)

| Location | Notes |
|---|---|
| `packages/core/src/canonical.ts` — `canonicalJsonStrict` | RFC 8785 JCS subset; UTF-16 key sort; rejects `undefined`, `bigint`, non-finite, unsafe integers, cycles, sparse arrays, non-plain objects, lone surrogates. Preserves `null`. |
| `packages/core/src/canonical-hash.ts` — `hashCanonicalStrict(domain, value)` | `hex(SHA3-256(UTF8(domain || canonicalJsonStrict(value))))`, lowercase unprefixed hex, Noble SHA3-256. |
| `packages/core/test-vectors/canonical-json-strict-v1.json` | Cross-language vector fixture (see §5). |

### Frozen legacy encoders

| Class | Locations | Exact behaviour / quirks | Action |
|---|---|---|---|
| **L0 → core** (legacy sorted JSON) | `packages/core/src/canonical.ts` — `canonicalJson` | Sorted keys; primitives via `JSON.stringify`. `undefined` in an object renders as literal `undefined`; a top-level `undefined` returns `undefined`; array `undefined` elements collapse (`[undefined]` → `[]`); `bigint` throws `TypeError`; `NaN` → `null`; non-plain objects are walked by own keys. | **Frozen historical baseline.** Do not change. |
| **Now aliases to L0** | `packages/proof/src/canonical.ts`, `packages/identity/src/canonical.ts`, `packages/manifest/src/sign.ts`, `packages/decision/src/canonical.ts`, `packages/act-core/src/index.ts`, `packages/governance/src/index.ts`, `packages/location-proof/src/canonical.ts`, `packages/raster-proof/src/canonical.ts`, `packages/spatial-proof/src/canonical.ts`, `packages/proofgraph/src/canonical.ts` | No independent encoder remains. `proof`/`identity`/`manifest` now import/re-export core; the rest already imported core or proof's re-export. | Consolidated in this pass. |
| **C — compat nulls/bigint** | `packages/agent-policy/src/run.ts`, `packages/agent-policy/src/settlement.ts`, `packages/intelligence/src/training/canonical.ts` | `null`/`undefined` → `"null"`; `bigint` → `{"__bigint":"…"}`; non-finite via `JSON.stringify` (`NaN` → `null`); object keys sorted. | Frozen. Three identical copies; candidate for a future shared internal legacy helper, **not** a silent switch to core JSON. |
| **D — bond serialisation** | `packages/liquidity-bond/src/serialization.ts`, `packages/provider-bond/src/serialization.ts` | `null`/`undefined` → `"null"`; `bigint` → `{"__bigint":"…"}`; throws on non-finite/functions/symbols; object keys with `undefined` values are **omitted**; arrays encode `undefined` as `null`. | Frozen. Two identical copies. |
| **E — edge** | `packages/edge/src/canonical.ts` | `bigint` → JSON **string** (not wrapper); object keys with `undefined` values are omitted; arrays map with holes collapsing; non-finite → `null`. Despite the old comment, it is **not** identical to identity/core. | Frozen. |
| **F — lookup protocol / Go mirror** | `packages/lookup-protocol/src/auth.ts`; `packages/core/go/totemcrypto.go` — `CanonicalJSON` | TS variant sends `Uint8Array` to a number array, leaves `undefined` as `undefined` in objects (`"k":undefined`), `bigint` throws. Go copy claims byte-for-byte lookup compatibility but uses Go string ordering and `strconv.FormatFloat`; differs from JS for non-BMP keys and some float/exponent formats until proven by vectors. | Frozen; Go/TS parity still needs vectors. |
| **G — omnia router** | `packages/omnia-router/src/execute.ts` | `bigint` wrapper; sorted keys; filters the pair `${JSON.stringify('')}:null` (drops empty-string key only when value is null); `undefined` renders through template interpolation. | Frozen. |
| **H — omnia transition** | `packages/omnia/src/transition.ts` — `canonicalJsonValue` | `bigint` wrapper; sorted keys; `null` falls through `JSON.stringify`; `undefined` through template interpolation. | Frozen. |
| **I — edge-mqtt native** | `packages/edge-mqtt/rust/src/canonical.rs`, `packages/edge-mqtt/src/wasm-sync.ts` | Native Rust `serde_json` value sorting; `null` preserved; `undefined` → `null` at the serde FFI boundary; key order is Rust string order (code point/UTF-8, not UTF-16). JS Jest mock mirrors null-preserving behaviour. | Frozen; key-order/escaping parity needs vectors. |
| **J — Rust legacy modules** | `packages/proof/rust/src/canonical.rs`, `packages/governance/rust/src/canonical.rs`, `packages/identity/rust/src/canonical.rs`, `packages/manifest/rust/src/canonical.rs`, `packages/proofgraph/rust/src/canonical.rs` | Five duplicate `canonical_json` implementations; `null` preserved; Rust string key order; custom float formatting (`fract()==0` → `format!("{:.1?}")`); serde_json string escaping. | Frozen; consolidate into one Rust helper only in a versioned change. |
| **K — recursive-mast Rust v1** | `packages/recursive-mast/rust/src/canonical.rs` | `version(2B BE) || domain(4B ASCII) || sorted_json`; **drops `null` object fields** during `deep_sort_keys`; Rust key order; `serde_json` number/string formatting. TS `canonical-encoding.ts` uses `canonicalJsonStrict` and **preserves null** under the same `CANONICAL_ENCODING_VERSION = 1`. | Live cross-language divergence for null-bearing payloads/non-BMP keys. **Do not silently change v1** — freeze or introduce an explicit versioned scheme. |
| **Generator template** | `packages/mcp-server/src/tools.ts` (scaffold template emits a local `canonicalJson`) | Generated apps get an L0-style copy with local `hashCanonical`. | Update template before new scaffolds rely on canonical commitments. |

Adjacent items that are not full `canonicalJson` copies but should be reviewed before adding new commitments:

- `packages/recursive-mast/src/branch-capsule.ts` and `policy-manifest.ts` use `JSON.stringify(unsigned, Object.keys(unsigned).sort())`; replacer arrays only allow keys present in the top-level list and need explicit schema tests.
- `packages/core/src/scripts/canonical.ts` is KISSVM script syntax canonicalisation, not JSON.
- Test fixture symlinks under `tests/unit/*/src/canonical.ts` point at package sources; they are not extra copies.

---

## 3. Divergence matrix (legacy vs strict)

| Input case | Core L0 | Compat C | Bond D | Edge E | Lookup TS | Strict v2 |
|---|---|---|---|---|---|---|
| Well-formed object/array | sorted | sorted | sorted | sorted | sorted | sorted (UTF-16) |
| Object `undefined` field | `"k":undefined` | `"k":null` | omitted | omitted | `"k":undefined` | throws |
| Array `undefined` element | `[undefined]`→`[]` | `[null]` | `[null]` | collapses | collapses | throws |
| `bigint` | throws | `{"__bigint":"…"}` | `{"__bigint":"…"}` | JSON string | throws | throws |
| `NaN` / `Infinity` | `null` | `null` | throws | `null` | `null` | throws |
| Sparse array | joins holes | joins holes | joins holes | joins holes | joins holes | throws |
| `Date` / class instance | walks own keys (`{}`) | walks own keys (`{}`) | walks own keys (`{}`) | walks own keys | walks own keys | throws non-plain |
| Non-BMP key vs BMP key | UTF-16 code unit | UTF-16 | UTF-16 | UTF-16 | UTF-16 | UTF-16 |
| Rust/Go/edge-mqtt | — | — | — | Rust/Go use code-point/UTF-8 order | Go code-point | — |

Exact strict-v2 negatives (rejected with errors) are pinned in `tests/unit/core/src/__tests__/canonical-strict.test.ts`.

---

## 4. SHA3 kernels and domain idioms — current state

Two SHA3-256 implementations still exist in the repository:

1. **Noble** (`@noble/hashes/sha3.js`): `core/src/canonical-hash.ts` (`hashCanonical`, `hashCanonicalStrict`), `agent-policy` legacy `digest.ts` now uses core `hashCanonical`; `agent-policy` `run.ts` / `settlement.ts` still call Noble directly to keep their legacy preimages; Rust/Go have their own SHA3 crates/std implementations.
2. **WASM** (`@totemsdk/core` `sha3_256` from `core-wasm`): still used where code hashes non-canonical bytes, composite strings, or wallet/script data. Examples: `proof/src/proof.ts` signing digest (same canonical JSON preimage but returns bytes), `proof/src/anchor.ts`, `proofgraph` graph/edge composite concatenations, `identity` claims/signing/document, `recursive-mast`, `omnia`, `vtxo`, `edge`.

What this pass converged:

- `proof` (`computeProofId`, `hashProofPayload`, `hashEvidence`), `authority` (`computeActionIntentId`, `computeMandateId`, `computeAuthorityDecisionId`, `computeUsageSnapshotHash`, `computeUsageRoot`), `agent-policy/digest` (`proposalPolicyDigest`), `location-proof`, `raster-proof`, `spatial-proof`, and `proofgraph` canonical/subject helpers now route through core `hashCanonical` (Noble) instead of local `sha3_256` + string concatenation.
- This preserves every preimage byte-for-byte (verified by package suites and vectors); it does not change signatures/proof IDs.
- Remaining WASM/Noble split is now limited to the listed non-canonical or byte-output paths. Before claiming one kernel, add cross-kernel agreement vectors (including empty/unicode inputs) and migrate the byte-output canonical signing path to a shared byte helper.

Domain constructions remain intentionally distinct because they are historical preimages (TVI-A2 freeze):

| Idiom | Users | Status |
|---|---|---|
| `hashCanonical(domain, value)` = `H(upstream_domain || canonicalJson(value))` | `decision`, `act-core`, `authority`, `proof`, `location-proof`, `raster-proof`, `spatial-proof` | Shared Noble helper; legacy inputs unchanged. |
| `domain + canonicalJsonStrict(value)` via `hashCanonicalStrict` | `experience`, `proof-anchor`, `vtxo`, `omnia` state/program manifests, `omnia-factory` | Active strict path. |
| Empty-domain `H(canonicalJson(value))` | `proof.hashEvidence`, identity claim digest, proofgraph data hash | Preserved; domain pruning is a cross-protocol substitution surface to register, not rename silently. |
| Bare string concat with domain prefix | `proof` `'totem-proof'`, proofgraph edge/graph/subject, identity NUL-delimited ID, location/raster/spatial prefixes | Freeze; do not normalise historical bytes. |
| Binary frame `version(2B BE) || domain(4B) || JSON` | `recursive-mast` TS/Rust | Versioned family; TS/Rust divergence documented above. |
| Rust/Go local domain hashes | Rust proof/identity/manifest/governance/proofgraph; Go core FFI | Freeze; cross-language vectors needed before parity claim. |

---

## 5. Cross-language conformance harness

Fixture: `packages/core/test-vectors/canonical-json-strict-v1.json` (8 vectors).

Each vector pins `value`, `domain`, `canonicalJson`, and lowercase unprefixed SHA3-256 digest. Covers:

- nested key sorting / array order preservation
- money-as-decimal-string policy payload
- `null` root
- string escapes and Unicode (UTF-8 literal output)
- UTF-16 key ordering edge (`U+10000` before `U+E000`)
- safe integers and simple decimal fractions
- `empty-domain` construction

Independent runners (do not import `@totemsdk/core`):

```sh
node tests/conformance/canonical/verify.mjs
python3 tests/conformance/canonical/verify.py
```

Shipped implementation test:

```sh
node node_modules/jest/bin/jest.js --config tests/jest/core.cjs --runInBand \
  tests/unit/core/src/__tests__/canonical-strict.test.ts
```

The fixture cannot represent JS-native values (`undefined`, `bigint`, `NaN`, sparse arrays, cycles, non-plain objects, lone surrogates); those are covered by the Jest negative tests. Legacy L0 behaviour is pinned by explicit tests in the same file so a later refactor cannot silently re-encode historical preimages.

---

## 6. Verification run

- `node tests/conformance/canonical/verify.mjs` — 8 vectors OK (JS/Node).
- `python3 tests/conformance/canonical/verify.py` — 8 vectors OK (Python).
- Jest suites passed after consolidation: core 325, proof 43, identity 44, manifest 90, authority 98, location-proof 42, raster-proof 65, spatial-proof 35, proofgraph 81, agent-policy 212, decision 94; downstream checks act-core 159, governance 65, proof-anchor 51, experience 15, recursive-mast 88.
- `tsc --noEmit` clean for every modified package; `node scripts/audit-ledger.mjs` valid (5 audits); package-contract validator 0 errors (pre-existing warnings only).

---

## 7. Frozen next decisions (not changed in this pass)

1. **Do not migrate** any legacy encoder in place; a changed strict encoding is a new registered scheme/version (TVI-A2).
2. **Decide `recursive-mast` Rust v1**: either restrict v1 payloads to null-free/ASCII-key inputs or introduce a new canonical encoding version; TS and Rust currently disagree on null object fields.
3. **Consolidate shared legacy profiles** only after schema owners confirm exact compatibility: Compat C (3 copies), Bond D (2 copies), Rust legacy J (5 copies), Go lookup mirror.
4. **Byte-output canonical hashing** (proof signing, identity signing, recursive-mast/omnia/vtxo direct `sha3_256`) should move to one core helper that returns bytes, so canonical hashing does not straddle WASM/Noble kernels.
5. **Go/Rust/edge-mqtt cross-language vectors** for their actual legacy byte outputs should be added before any claim of byte parity.
