# 2026-12 — Simnia Phase III: atomic authority, operation ownership and evidence assurance

**Baseline inspected:** `main` @ `a45048a79eef86d5020cdb0ed7007e6fc602d199` (2026-12-14)
**Date:** 2026-12-17
**Status of this change:** fixes reproduced and implemented in the working tree;
not committed or released by this task.
**Scope:** `@totemsdk/agent-policy`, `@totemsdk/act-core`, and the
non-publishable experiment tooling in `tests/experiment/`.
**Invariant:** reuse first; zero new SDK packages; zero new dependencies.

This is a source-level review plus executed reproduction/regression tests, not
a published-package or real-device qualification. Findings SIM-5..SIM-10 were
all present at the baseline and are addressed below. The RFC-022-A A01–A22
matrix in §4 separates unit, composition, released-package and real-device
evidence.

## 1. Findings and disposition

| ID | Priority | Package | Finding | Disposition |
|---|---|---|---|---|
| SIM-5 | P0 | agent-policy | Mandate ceilings were evaluated from committed receipts only; outstanding reserved/unknown usage was excluded, usage was aggregated per-run rather than per-mandate, and limit check + reservation insert were not one atomic boundary. | **Fixed** in working tree |
| SIM-6 | P0 | act-core | `transitionOperation()` replaced arbitrary records: ownership/prepared-command binding could change, terminal states could regress, stale updates were accepted; legacy ownerless records could be deduplicated as if owned. | **Fixed** in working tree |
| SIM-7 | P1 | agent-policy | `MemoryRunStateStore.commitStep()` marked an expired reservation `unknown` without updating mandate usage to `unknown`; expired renewal and receipt ordering also diverged from SQLite. | **Fixed** in working tree |
| SIM-8 | P1 | experiment tooling / storage | CLI treated missing model content as valid; paths were read without repository containment/symlink checks; bundles were not portable; missing/inconsistent/unauthenticated states were conflated. | **Fixed** in working tree |
| SIM-9 | P1 | experiment tooling | Manifest committed only 3 model files, not RNG/statistics/device/SDK wiring/built dist/wasm/dependency state, and did not record dirty-source or stale-dist observations. | **Fixed** in working tree |
| SIM-10 | P2 | experiment tooling | Tests enforced relative error + CI half-width + |z|, while CLI/manifest only enforced relative error. | **Fixed** in working tree |
| SIM-11 | P1 | owners | Full RFC-022-A released-package and real-device qualification. | **Matrix produced; gaps remain** (see §4) |

No finding was disproven. SIM-5's source inspection matched execution: two
pending 800-unit requests against a 1,000 ceiling could both be authorised at
the baseline; the regression suite now fails closed on the second request for
both in-memory and SQLite stores.

## 2. Root causes and implementation changes

### SIM-5 — atomic mandate limits (`@totemsdk/agent-policy`)

Root causes:
- `GrantBoundAutonomyPolicy.evaluateMandate()` built `snapshotFromUsage()` from
  `listStepReceipts(run.runId)` (committed receipts of one run only).
- `reserveStep()` inserted the reservation without re-checking mandate limits.
- `GrantUsageStore` limit checks (`MemoryGrantUsageStore`, SQLite
  `assertWithinLimit`) counted only `committed` + `reserved`, excluding
  outcome-`unknown` usage that RFC-022-A requires to remain held.

Changes:
- Added `RunMandateUsageEntry`, `RunMandateUsageLimit` and
  `RunStateStore.listMandateUsage(mandateId)`; extended
  `RunStateStore.reserveStep(reservation, limits?)`.
- `MemoryRunStateStore` and `SqliteRunStateStore` now aggregate committed +
  reserved + unknown usage **across all runs** for the mandate (aborted only is
  released), apply the same window logic as `snapshotFromUsage`, and enforce
  each mandate ceiling in the same synchronous/transactional section as the
  reservation insert. SQLite reuses the existing `assertWithinLimit()` path
  (also used by `authorizeAndReserve()`); no second usage ledger was added.
- `SqliteRunStateStore.assertWithinLimit()` and `MemoryGrantUsageStore
  .currentUsage()` both include `unknown` usage.
- `GrantBoundAutonomyPolicy.evaluateMandate()` builds the authority snapshot
  from `listMandateUsage(mandateId)` and passes mandate ceilings through to
  the atomic reservation. It serialises read-check-reserve calls within a
  policy instance (run-limit/transition prechecks), while the store remains
  the cross-instance/cross-process authority.
- A store-level `GrantUsageLimitExceededError` during reservation is returned
  as `requires_human` (no reserved step is left behind).

Evidence: `tests/unit/agent-policy/src/__tests__/mandate-limit-atomicity.test.ts`
(sequential pending, concurrent, unknown/expiry, partial settlement, abort,
multi-run shared mandate, SQLite reopen; both stores).

### SIM-6 — immutable operation ownership and lifecycle (`@totemsdk/act-core`)

Root causes:
- `createDurableDeviceOperationStore().transitionOperation()` blindly replaced
  an existing record.
- `resolveExisting()` only rejected cross-reservation duplicates when both the
  record and caller supplied a reservation id.

Changes:
- Added `isLegalOperationTransition()` and
  `validateOperationTransition()`; `transitionOperation()` validates inside the
  CAS mutation and returns `false` without mutating on violation:
  - `operationId`, `proposalId`, `reservationId` immutable;
  - legacy ownerless records cannot acquire an owner;
  - first `preparedCommandHash` binding is locked once recorded;
  - terminal states are absorbing; `in-flight` cannot regress;
  - `updatedAt` cannot go backwards, `attempts` cannot regress,
    `cancelRequested` cannot be cleared;
  - concurrent conflicting terminal transitions serialise so only one wins.
- `toEdgeActionDefinition().execute()` checks the transition result; a rejected
  transition resolves the latest durable record (or fails closed).
- `resolveExisting()` refuses a reservation-bound caller against a legacy
  ownerless record with `OPERATION_UNOWNED` / `not-dispatched` / `aborted`,
  without actuating or acquiring ownership, so the caller's reservation is
  released pending explicit host reconciliation.

Evidence: `tests/unit/act-core/src/__tests__/operation-store-invariants.test.ts`
and existing operation-lifecycle/adversarial-durability suites.

### SIM-7 — run-state transition parity (`@totemsdk/agent-policy`)

- Extracted `packages/agent-policy/src/run-state-transitions.ts` as the single
  pure transition engine (`planReserveStep`, `planCommitStep`,
  `planAbortStep`, `planRecoverReservations`, `planReconcileReservation`,
  `planSettleReservation`, `planRenewReservation`, shared totals folding,
  receipt ordering and mandate-limit math). Both authorities call these
  planners; neither owns a private copy of the transition rules.
- `MemoryRunStateStore` now persists its canonical `RunStateDocument` through
  `@totemsdk/storage`'s `MemoryStore` using atomic `conditionalUpdate` writes
  instead of ad-hoc `Map`s. `SqliteRunStateStore` continues to use the shared
  `SqliteStore.transactionalSync` relational primitive, applying the same
  planner results to its existing tables.
- Expired commit and renewal now persist both reservation and mandate usage as
  `unknown` through the shared plan; rejected settlements validate before
  mutation; receipt ordering is shared (`committedAt`, then `reservationId`).
- Shared conformance suite covers direct commit-after-expiry, expired renewal,
  receipt ordering, recovery, and reconciliation.

### SIM-8 — strict, portable evidence verification (`tests/experiment/`)

- `verifyArtifactEntries()` / `verifyModelArtifacts()` /
  `verifyExecutedArtifacts()` re-hash bytes through `ArtifactStore` (SDK
  `sha3-256`); no private hashing was added. Rejections cover absolute paths,
  `..` traversal, symlink components/targets escaping the repository, and
  malformed refs.
- Bundles carry `artifacts[]` with embedded content-addressed bytes for every
  model and executed-artifact entry, so verification works without the
  original repository files. Sync `verifyBundle()` validates embedded shape and
  digests; async content checks validate every referenced entry.
- `classifyVerification()` produces four outcomes:
  `valid-and-complete`, `valid-but-incomplete`, `unauthenticated`, `invalid`.
  CLI `verify` reports `valid`, `status`, `complete`, `authenticated`,
  mismatches/unavailable/rejected details, and exits `0` only for
  `valid-and-complete`.

Evidence: `tests/experiment/evidence/evidence.test.mjs` (portable verify away
from repo, missing content classification, tamper, traversal/symlink).

### SIM-9 — executed-artifact provenance (`tests/experiment/`)

- `MODEL_FILES` expanded from 3 to 8 sources (adds RNG, statistics, device,
  SDK wiring, queue reference); `executedArtifacts` covers experiment/evidence
  sources plus the transitive relative-import closure of built package dist
  entry modules, the WASM runtime files, root `package.json` and
  `pnpm-lock.yaml` (executed-artifact entries in this checkout).
- `manifest.provenance` records source revision, worktree dirty flag, dirty
  executed inputs, dirty source packages, stale dist packages, missing dist
  packages and runtime environment. `packageBuildState()` detects stale dist
  via source/dist mtime comparison without leaking timestamps into the
  deterministic manifest.
- `buildProvenance`/verification reuse SDK `ArtifactStore` refs and canonical
  hashes; the limitation that bit-identical cross-platform reproducibility is
  not demonstrated is recorded in the manifest.

Evidence: SIM-9 tests in `tests/experiment/evidence/evidence.test.mjs`.

### SIM-10 — unified statistical validation (`tests/experiment/`)

- `evaluateAcceptance(summary, ACCEPTANCE)` in
  `tests/experiment/queue/reference.mjs` is now the single authority for
  relative error, CI half-width ratio and |z|; returns per-criterion values,
  thresholds and pass flags.
- Reference tests, CLI `queue` (including exit code) and manifest validation
  all call it. Tests include negative cases where each criterion fails on its
  own.

Warm-up/measurement: arrivals before `warmup=2000` are excluded from wait
statistics; horizon=20,000 with 30 independent replication streams keyed by
`rep:N:{arrivals,service}`; quantiles are type-7 on the first replication's
measured trace and are reported descriptively, not as acceptance criteria.
No statistical implementation was replaced.

## 3. Verification executed in this checkout

| Check | Result |
|---|---|
| `jest --config tests/jest/agent-policy.cjs --runInBand` | 13 suites, **199/199** pass |
| `jest --config tests/jest/act-core.cjs --runInBand` | 16 suites, **159/159** pass |
| `jest --config tests/jest/edge.cjs --runInBand` | 17 suites, **193/193** pass |
| `jest --config tests/jest/edge-mavlink.cjs --runInBand` | 3 suites, **22/22** pass |
| `jest --config tests/jest/edge-ocpp.cjs --runInBand` | 3 suites, **23/23** pass |
| `node --test tests/experiment/*/*.test.mjs` | **51/51** pass |
| `node scripts/audit-ledger.mjs` | 3 audits valid |
| `node scripts/check-node-syntax.mjs` | pass |
| `node tests/experiment/cli.mjs queue` | `acceptanceVerdict.passed=true` (relErr 0.00493, CI ratio 0.01976, \|z\| 0.51) |
| CLI `evidence --out` then `verify` | `valid-and-complete`, models 8/8, all executed artifacts verified, embedded source |
| CLI `verify` on bundle with one embedded artifact removed | `valid-but-incomplete`, exit 1 |
| CLI `verify` on bundle with tampered embedded bytes | `invalid`, exit 1 |

## 4. RFC-022-A A01–A22 qualification matrix (SIM-11)

Legend: **Covered** = executable assertion exists and passes;
**Partial** = some behaviour asserted but a stated clause lacks a test;
**Missing** = no assertion found; **Not run** = released-package or physical
device qualification not performed in this local checkout.

| ID | Unit coverage | Composition coverage (`tests/experiment`) | Released-package qualification | Real-device qualification |
|---|---|---|---|---|
| A01 synchronous ok:true | Covered: `edge/async-settlement` confirms sync result; `act-core/operation-lifecycle` single-shot | Missing explicit composition assertion | Not run | N/A (no device needed) |
| A02 sync ok:false definitely not dispatched | Covered: `edge/async-settlement` releases proven not-dispatched/sync throw | Missing explicit composition assertion | Not run | N/A |
| A03 dispatched confirmed | Covered: `edge/async-settlement`, `act-core/operation-lifecycle` | Partial: confirmed flows exercised in `decision-to-settlement`/harness | Not run | Not run |
| A04 accepted holds | Covered: `act-core/operation-lifecycle`, `edge/async-settlement` | Covered: `adverse.test.mjs` A04 | Not run | Not run |
| A05 not-dispatched release | Covered: `edge/async-settlement` | Covered: `adverse.test.mjs` A05, A21b | Not run | Not run |
| A06 executed failure 40% actual | Covered: `agent-policy/settlement.test.ts` both stores | Covered: `adverse.test.mjs` A06 | Not run | Not run |
| A07 unknown dispatch holds | Covered: `edge/async-settlement` | Covered: `adverse.test.mjs` A07/A13 | Not run | Not run |
| A08 throw, classifier unknown | Covered: `edge/async-settlement` async throw holds | Partial: crash-before-settlement in `decision-to-settlement` | Not run | Not run |
| A09 duplicate `OPERATION_PENDING` | Covered: `edge/async-settlement` holds duplicate pending | Covered: `adverse.test.mjs` A09 + duplicate-identity retry; SIM-6 legacy `OPERATION_UNOWNED` | Not run | Not run |
| A10 cancellation before dispatch proven | Partial: store release-nonexecution; `edge` result classifier | Missing end-to-end cancellation-before-dispatch fixture | Not run | Not run |
| A11 cancellation after dispatch 40% / cancellation receipt | Partial: store settle-actual + cancelled outcome tests separately | Missing combined post-dispatch cancellation fixture | Not run | Not run |
| A12 crash after reserve/before dispatch | Partial: `decision-to-settlement` crash recovery | Partial: durable restart settlement in adverse A21; no explicit crash-point injection | Not run | Not run |
| A13 crash after dispatch/before ACK | Covered: duplicate-identity lost ACK + adverse A07/A13 | Covered: `adverse.test.mjs` A07/A13 | Not run | Not run |
| A14 TTL expiry holds/recovery | Covered: SIM-7 conformance; `agent-policy/settlement` | Covered: `adverse.test.mjs` A14/A14b | Not run | Not run |
| A15 heartbeat renewal within absolute ceiling/fencing | Partial: live renew + expired renew rejects (unit/conformance) | Missing absolute ceiling, generation/fencing, max renewals | Not run | Not run |
| A16 conflicting settlement | Covered: `agent-policy/settlement.test.ts` | Covered: `adverse.test.mjs` A16 replay/conflict | Not run | Not run |
| A17 unknown measurement | Covered: unmetered-amount fail closed in settlement contract | Covered: `adverse.test.mjs` A17 | Not run | Not run |
| A18 actual exceeds reserved | Covered: both stores reject over-reserved | Covered: `adverse.test.mjs` A18 | Not run | Not run |
| A19 MAVLink governed mission accepted/reconcile/no redispatch | Covered: `edge-mavlink/governed-mission.test.ts` against simulator | Missing cross-package composition with real policy store | Not run | Not run (no MAVLink device/SITL in this checkout) |
| A20 OCPP governed charging accepted/reconcile/settle | Covered: `edge-ocpp/governed-charging.test.ts` against simulated transport | Missing cross-package composition with real policy store | Not run | Not run (no charger) |
| A21 SQLite restart + memory/SQLite parity | Covered: shared conformance suites + SIM-7 ordering/expiry | Covered: `adverse.test.mjs` A21/A21b | Not run | N/A |
| A22 lease/signing capacity exhausted | Partial: `edge/key-lease.test.ts` signing failure burns reservation; unpermitted key-lease actions denied | Missing explicit exhaustion/fail-closed fixture | Not run | Not run |

Released packages were not checked: the workspace source and locally rebuilt
`dist` are not evidence that published versions contain these fixes. Rebuild
in dependency order `agent-policy -> edge -> act-core` before publishing or
using this experiment against released packages.

## 5. Portable evidence and reproducibility results

- Reference bundle embeds executed-artifact entries for all models, sources,
  built dist closure, WASM and dependency state; verification succeeds with a
  non-existent repository path (`SIM-8` test).
- Missing embedded artifact content yields `valid-but-incomplete`; tampered
  bytes yield `invalid`; a structurally consistent bundle lacking executed
  provenance yields `unauthenticated`.
- Provenance records dirty worktree and dirty source packages truthfully in
  this task (the checkout also has unrelated extension working-tree changes);
  `staleDist` is empty after rebuilding `agent-policy` and `act-core`.
- Exact cross-platform/cross-Node bit reproducibility is **not claimed**:
  provenance commits to bytes and records the runtime, not a hermetic build
  environment.

## 6. Release, migration and compatibility implications

- New SDK packages: **0**. New dependencies: **0**.
- Modified publishable packages: `@totemsdk/agent-policy` (0.7.0 source),
  `@totemsdk/act-core` (0.6.2 source). Versions were not bumped or published.
- `MemoryRunStateStore` and `MemoryGrantUsageStore` both persist their
  canonical documents through `@totemsdk/storage`'s `MemoryStore` using atomic
  `conditionalUpdate` mutations; mandate-limit arithmetic is shared through
  `usage-limits.ts` and run-state transitions through `run-state-transitions.ts`.
- `@totemsdk/replication` is intentionally **not** used for these authoritative
  ledgers: RFC-057 separates local transactional persistence from eventually
  replicated logs. Replication remains appropriate for already-decided receipts
  and audit trails (`ReplicatedReceiptStore`), never for atomic limit
  enforcement.
- `RunStateStore` gained `listMandateUsage()` and an optional second parameter
  on `reserveStep()`. Built-in memory/SQLite stores implement both. Custom
  `RunStateStore` implementations must implement `listMandateUsage()` and
  enforce supplied mandate limits atomically before claiming SIM-5 compliance.
- `DeviceOperationStore.transitionOperation()` keeps its signature and boolean
  result, but invalid/unsafe transitions now return `false` and leave the
  record unchanged; callers must not assume every `true`-looking replacement
  succeeds (the edge adapter and lifecycle check the result).
- New edge-adapter error code `OPERATION_UNOWNED` for a reservation-bound
  caller encountering a legacy ownerless record; release the caller's
  reservation and reconcile out of band.
- Bundle schema remains `totem:experiment:bundle/v1`; `artifacts[]`,
  `manifest.executedArtifacts` and `manifest.provenance` are additive. Older
  self-consistent bundles verify structurally but classify as
  `unauthenticated` until they carry executed provenance.

## 7. Remaining defects, blockers and next work

- Released-package qualification and real MAVLink/OCPP device runs remain
  outstanding (A19/A20); the current evidence uses simulators/synthetic device.
- A10, A11, A15 (fencing/absolute ceiling), A22 and explicit crash-point
  injection (A12/A08) need dedicated qualification fixtures.
- `GrantBoundPolicy` (per-grant path) still builds its precheck usage snapshot
  from committed receipts; its atomic store check now includes outstanding and
  unknown usage, so limits are enforced, but the decision snapshot/hash shown
  to callers does not enumerate held rows. Aligning that snapshot is a
  follow-up.
- Evidence provenance is self-declared and content-addressed, not signed; the
  `unauthenticated` classification is intentional. A future signed envelope
  would be required for publisher authenticity.
- The simulator remains M/M/c-only and single-node; distributed fault and
  Omnia economic simulation are intentionally not started in this phase.
