# Canonicalization re-baseline — ledger

Audit `2026-12-canonicalization`, audited commit `06d63300`.
Prose report: [`README.md`](README.md). Machine source: [`findings.json`](findings.json).

## Counts

| Severity | Count | | Status | Count |
|---|---:|---|---|---:|
| critical | 0 | | open | 4 |
| high | 1 | | fixed `6b48d26b` | 1 |
| medium | 3 | | | |
| low | 1 | | | |
| **total** | **5** | | | |

This pass is a re-baseline plus exact-copy consolidation and strict-v2 vectors;
the open rows are follow-up decisions, not newly introduced regressions.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `CANON-1` | high | `@totemsdk/recursive-mast` | Rust v1 drops null object fields while TS preserves null under the same version — **fixed `6b48d26b`** | `probes/canon-1-recursive-mast-null.md` |
| `CANON-2` | medium | `@totemsdk/lookup-protocol` | Go CanonicalJSON vs TS parity unproven for non-BMP keys and number formatting | — |
| `CANON-3` | medium | `@totemsdk/agent-policy` | Legacy compat/bond/edge canonical encoders remain duplicated and frozen | — |
| `CANON-4` | medium | `@totemsdk/proof` | Canonical hashing still straddles Noble and WASM SHA3 kernels on byte-output paths | — |
| `CANON-5` | low | `@totemsdk/mcp-server` | Scaffold generator emits legacy local canonicalJson template | — |
