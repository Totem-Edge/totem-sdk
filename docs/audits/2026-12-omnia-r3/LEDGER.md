# Omnia R3 — consolidated ledger

Audit `2026-12-omnia-r3`, frozen at `3c2e686f`. Contract:
[`SCOPE.md`](SCOPE.md). Machine-readable source: [`findings.json`](findings.json)
(validated by `scripts/audit-ledger.mjs`). This view is rendered from those rows.

## Counts

| Severity | Count |
|---|---:|
| critical | 1 |
| high | 12 |
| medium | 6 |
| low | 0 |
| **total** | **19** |

All findings are `open`; each has a probe under `probes/` that fails on the
freeze commit. Wave 1 covered T1 (anchoring) and T4 (dependency boundary).

## T1 — Anchoring

Proof anchoring and the proofgraph anchor surface. The through-line is that
*status is asserted, not observed*: `confirmed` is a string a caller writes, a
reorg cannot be recorded, a skipped anchor verifies as valid, and the verifier
can be made to check a different hash than the one the graph reports.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-ANC-1` | high | `proof-anchor` | recover() blind-writes 'ambiguous' over a concurrent submission and drops its txId | `probes/anc-1-recover-clobbers-submitted.cjs` |
| `R3-ANC-10` | critical | `proofgraph` | The hash that is verified comes from node.data, not refId — one root is validated by another transaction | `probes/pg-9-verified-hash-not-refid.cjs` |
| `R3-ANC-11` | high | `proofgraph` | The Omnia/VTXO anchor subject is unauthenticated free text and can be re-pointed at any channel or coin | `probes/pg-10-subject-not-bound.cjs` |
| `R3-ANC-12` | medium | `proofgraph` | Imported graphs may carry duplicate ids/refIds and contradicting anchor records; queries disagree | `probes/pg-11-import-identity.cjs` |
| `R3-ANC-2` | high | `proof-anchor` | A check() computed before a reorg overwrites 'reorged' back to 'confirmed' | `probes/anc-2-stale-check-resurrects-reorg.cjs` |
| `R3-ANC-3` | high | `proof-anchor` | FinalityPolicy.minConfirmations is enforced only inside the native adapter | `probes/anc-3-integritas-confirms-without-depth.cjs` |
| `R3-ANC-4` | medium | `proof-anchor` | The recorded txId can be replaced by check(), and non-batch verify() echoes an unjudged verdict | `probes/anc-4-txid-equivocation.cjs` |
| `R3-ANC-5` | high | `proof-anchor` | native-node check() confirms without reading the committed state, and reads a lookup miss as a reorg | `probes/anc-5-native-confirms-without-state.cjs` |
| `R3-ANC-6` | medium | `proof-anchor` | A failed index write after the record CAS is reported as provider ambiguity, discarding the accepted txId | `probes/anc-6-index-failure-drops-txid.cjs` |
| `R3-ANC-7` | high | `proofgraph` | Anchor 'confirmed' is caller-asserted, and a failed verification never takes it back | `probes/pg-6-caller-asserted-confirmed.cjs` |
| `R3-ANC-8` | high | `proofgraph` | Anchor status is write-once: a reorg can never be recorded, nor a later confirmation | `probes/pg-7-reorg-not-downgraded.cjs` |
| `R3-ANC-9` | high | `proofgraph` | 'skipped' is not folded into 'valid': an anchor that was never checked verifies as confirmed | `probes/pg-8-skipped-anchors-valid.cjs` |

## T4 — Dependency boundary

What an implementation of `chain-provider` / `minima-rpc` is allowed to lie
about, and which call sites trust the answer. The through-line is *identity and
failure are erased at the boundary*: request ids are synthesised into responses,
transport errors become absence, and depth is a bare integer recomputed by hand
at three sites.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-DEP-1` | medium | `chain-provider` | Provider adapters synthesise identity fields callers compare, making response binding unprovable | `probes/dep-1-request-echo-identity.cjs` |
| `R3-DEP-2` | high | `chain-provider` | getAddressInfo never binds the returned WOTS key to the address, so any key can speak for any address | `probes/dep-2-addressinfo-key-unbound.cjs` |
| `R3-DEP-3` | high | `chain-provider` | Transport failures are erased to null, so a 500/timeout is reported as a reorged anchor | `probes/dep-3-rpc-error-is-reorged.cjs` |
| `R3-DEP-4` | medium | `minima-rpc` | A 200 with a non-JSON body is returned as data: string-as-coin-list and a false broadcast success | `probes/dep-4-nonjson-is-data.cjs` |
| `R3-DEP-5` | high | `chain-provider` | Confirmation depth is a bare provider integer: a future or zero block becomes a confirmation | `probes/dep-5-future-block-confirmed.cjs` |
| `R3-DEP-6` | medium | `chain-provider` | The deposit gate uses a prefix-tolerant amount parser: '1e6' passes and a negative claim disables the gate | `probes/dep-6-amount-parser-split.cjs` |
| `R3-DEP-7` | high | `chain-provider` | Deposit verification reads coinproof.coin and discards coinproof.proof, so a fabricated coin is reported chain-confirmed | `probes/dep-7-deposit-ignores-coinproof.cjs` |

## Invariant candidates

The fixes will need catalog rows; ids are assigned when the test exists, not
before (the catalog requires a mutation entry for `proven`).

- An address-shaped signer resolves to the key that owns the address,
  re-derived, not to whatever the provider returned (`R3-DEP-2`).
- An unreadable chain response never changes an anchor or close verdict
  (`R3-DEP-3`).
- A deposit is chain-verified only against a proof bound to a root the caller
  did not take from the same provider (`R3-DEP-7`).
- An anchor verification that skipped an anchor does not report `valid`
  (`R3-ANC-9`).
- An anchor is verified under the identifier the graph reports (`R3-ANC-10`).
- A single chain anchor commits to the subject it names, and that subject is
  re-derived from local state at verification (`R3-ANC-11`).

## Notes carried into the fix waves

- **`R3-ANC-10` is critical on the API contract and latent in deployment.** No
  Omnia/VTXO code consumes proofgraph anchors yet, so nothing settles on it
  today. It becomes value-moving the moment an anchor gates a settlement, which
  is the purpose of the cross-service subject work.
- **`R3-ANC-11`** also records that the “cross-service anchor subjects for
  Omnia and VTXO” change added only type literals; there is no adapter that
  constructs or re-derives a subject.
- **`R3-DEP-5`** is the R2-SET-3 failure at a call site the original fix did not
  cover (`settlement.ts:884`), not a new depth model.
- Checked sound, no finding: proof-anchor replay/idempotency (anchor and
  idempotency keys bind proof, commitment, provider, chain and port), batch
  root re-derivation (duplicate `proofId` rejected; odd-layer padding cannot be
  reached), `ambiguous` is never blindly retried, proofgraph cycle handling,
  per-graph query scoping, tx-builder draft re-verification, and strict
  canonical hashing in every path Omnia relies on. The legacy
  `channelProposalDigest` maps `NaN`/`Infinity` to `null`; no privilege change
  was found, recorded as hardening only.

Validate with:

```sh
node scripts/audit-ledger.mjs --report
node scripts/audit-ledger.mjs
```
