# Omnia R3 — round record

**Status:** Wave 3 complete — 35/35 fixed: `48fdf87e` 12, `df70d466` HOST-1/HOST-2, `8274d618` HOST-4, `5670f31b` AUTH-1, `b66db11b` HOST-6, `c7cc2cda` DEP-7, `ec1dca0c` AUTH-3, `192ced7d` HOST-8, `d3d8a6bb` HOST-12, `4ebbee99` ANC-11, `eeee77df` HOST-5, `c44f71f9` DEP-1.
**Contract:** [`SCOPE.md`](SCOPE.md).
**Frozen commit:** `3c2e686f` (`test(audit): all 47 invariant rows now go red under mutation`).

## Baseline

All gates green at the freeze:

| Gate | State |
|---|---|
| `validate:wiring --strict` | 331 wired, 160 allowlisted |
| `validate:invariants --strict` | 47 rows, 47 proven |
| `validate:mutations --strict` | 47/47 red |
| `validate:types`, `audit-ledger`, ports | pass |

The invariant catalog is mutation-verified, so a finding cannot be dismissed by
a row that merely *claims* to cover the property.

## Wave 1 — complete

Read-only. T1 audits the new chain-anchored evidence boundary; T4 audits what an
implementation of the dependency interfaces is allowed to lie about. Findings
land in [`findings.json`](findings.json) with a probe under `probes/`.

**Result: 19 findings — 1 critical, 12 high, 6 medium.** Every one has a probe
that fails on the freeze commit. Details: [`LEDGER.md`](LEDGER.md).

## Wave 2 — complete

T2 (omnia-splice, omnia-relay) and T3 (omnia-host) against the same freeze.

**Result: 16 findings — 1 critical, 10 high, 4 medium, 1 low.** Combined with
Wave 1: **35 findings — 2 critical, 22 high, 10 medium, 1 low**, 35 probes.

The two criticals are `R3-ANC-10` (the verifier checks `data.hash`, not
`refId`) and `R3-HOST-1` (`FACTORY_CLOSE_FINALIZED` binds the split but not the
transaction, and takes no sender identity).

| Team | Packages |
|---|---|
| T1 | `proof-anchor`, `proofgraph` (anchor subjects, verification) |
| T4 | `core`, `minima-rpc`, `tx-builder`, `chain-provider` |

Waves 2–5 (T2/T3 find, fixes) follow. See `SCOPE.md` §9.

## Result

| Wave | Findings |
|---|---|
| 1 — T1 anchoring, T4 dependency boundary | 19 (1 critical, 12 high, 6 medium) |
| 2 — T2 authorization, T3 host trust | 16 (1 critical, 10 high, 4 medium, 1 low) |
| **total** | **35 (2 critical, 22 high, 10 medium, 1 low)** |

Filled at round exit: invariant rows added and the integration commit.
