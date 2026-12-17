# Omnia R4 — delta audit scope and threat model

**Audited commit:** `8756b13b` — `fix(omnia): require auth for all mutating RPCs, expand lease support, bound cross-token input`.
**Related:** [`docs/audits/PROGRAM.md`](../PROGRAM.md), [`docs/audit/INVARIANTS.md`](../../audit/INVARIANTS.md).

## Why this round exists

Commit `8756b13b` tightened three security boundaries:

1. Omnia host authentication for mutating RPCs.
2. WOTS lease reservation paths across lease providers.
3. Cross-token payment spending limits and slippage protection.

A focused post-hardening review found the fixes incomplete at entry points,
compatibility edges, capability declarations, and one unauthenticated getter.
This round closes those end-to-end gaps and adds mutation-proven invariants.

## Adversaries

- A **payer or caller** who supplies limits expecting them to bind execution; a
  stale client or route binding must not silently discard or replace them.
- An **unauthenticated network caller** attempting a state transition through a
  read-only-classified RPC alias.
- A **hostile or buggy lease coordinator** returning an index tuple with a
  forged, expired, or mismatched certificate.
- A **capability consumer** deciding support from `typeof provider.method`
  against a provider that advertises a throwing method.
- **Concurrent callers / restarts** attempting to reuse an explicitly reserved
  WOTS leaf after conflict, signing failure, or storage reopen.

The adversary does not break SHA3, forge WOTS signatures, or execute code in the
audited process.

## Packages

`@totemsdk/omnia-host`, `@totemsdk/omnia-router` (including Go router), and
`@totemsdk/wots-lease` (including lease coordinator HTTP contract).

## Evidence rules

- Every finding has a probe that fails on the audited commit and passes after
  remediation.
- Every fix names an invariant row in `docs/audit/INVARIANTS.md`.
- Every new `proven` row has a mutation entry and is observed red under mutation.
- Negative payment tests assert the specific rejection reason, not only
  `success === false`.
- Authentication tests spy on handler invocation and persistence side effects.
- Human approval is required before merge for these high/medium security fixes.
