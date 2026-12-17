# Experiment harness

Qualification fixtures for the simulation / experimentation capability. This
directory is **not** a package and is not published. It lives under `tests/`
because the repository rule is that testing does not live inside publishable
packages (`tests/README.md`).

## What it does

| Suite | File | Purpose |
|---|---|---|
| Reference | `queue/mmc.test.mjs` | Discrete-event M/M/c validated against closed-form Erlang C |
| Settlement | `settlement/adverse.test.mjs` | Real `AgentEdgeRuntime` + `GrantBoundAutonomyPolicy` + run-state authority under adverse provider conditions |
| Duplicate identity | `settlement/duplicate-identity.test.mjs` | Un-keyed retry after a lost ACK; double-charge proof plus the `claimOperation` guard |
| Decision | `decision/decision-evidence.test.mjs` | Simulated candidate comparison carried into `@totemsdk/decision`; verified `DecisionRef` bound into the governed run receipt, and proof that it grants nothing |
| Evidence | `evidence/evidence.test.mjs` | SDK `ArtifactStore` refs for the manifest and model sources, Storage Journal + Experience Episode, canonical manifest digest, tamper checks |

Only the environment is synthetic. The settlement suite executes real SDK code
through its real seams; it does not re-implement the settlement state machine.

## Run

```bash
pnpm experiment                # all suites
pnpm experiment:reference      # M/M/c vs Erlang C, prints the JSON summary
pnpm experiment:settlement     # one governed dispatch -> hold -> settle cycle
pnpm experiment:evidence       # build an evidence bundle (JSON on stdout)
pnpm experiment:verify <path>  # re-verify an exported bundle
```

Or directly:

```bash
node --test tests/experiment/*/*.test.mjs
node tests/experiment/cli.mjs queue
node tests/experiment/cli.mjs settlement --charge 0.4
node tests/experiment/cli.mjs evidence --out /tmp/bundle.json
node tests/experiment/cli.mjs verify /tmp/bundle.json
```

The suites import built `packages/*/dist` output, so build the workspace first
(`pnpm build`) on a clean checkout.

## Reproducibility

- **Virtual time only.** No wall clock, no timers, no sleeps. The provider
  clock advances through `advance(ms)` and the run-state authority takes an
  injected `now`.
- **Seeded streams.** `lib/rng.mjs` derives one 32-bit seed per named stream
  (`rep:N:arrivals`, `rep:N:service`, `rep:N:channel:latency`) from a master
  seed with `sha3-256`. The derived algorithm id is recorded in the evidence.
- **Exact within a runtime.** Same seed + same Node major + same repository
  revision ⇒ identical traces and identical ledger values. This is *not* a
  claim of bit-identical floats across platforms; see
  `docs/engineering/SIMULATION-AND-EXPERIMENTATION.md` §7.
- **Executed-artifact provenance (SIM-9).** Bundles embed content-addressed
  bytes for all model and executed inputs (sources, transitive built dist
  closure, WASM, lockfile) and record source revision, dirty worktree/packages,
  stale dist and runtime environment.
- **Verification statuses (SIM-8).** `cli.mjs verify <bundle>` reports
  `valid-and-complete`, `valid-but-incomplete`, `unauthenticated` or `invalid`,
  and exits non-zero unless complete; embedded bundles verify without the
  original repository files.

## What this deliberately is not

- Not a general-purpose simulation framework.
- Not a new SDK package, contract or service.
- Not an authority: nothing here can authorise an action, release a model or
  satisfy a release gate.
- Not a substitute for RFC-022-A's own regression matrix; it is additional
  evidence at the composition boundary.

## Findings

Recorded in `docs/audits/2026-12-simulation-composition/` with probes.

**Closed in `7a8fa90b`** (tests inverted to assert the fixed behaviour):

1. `AgentEdgeRuntime` reserved mandate **count** only, so `usageLimit.maxTotal`
   was not consumed by governed edge actions.
2. `MemoryRunStateStore.abortStep` left the mandate usage row `reserved` while
   `SqliteRunStateStore` recorded `aborted`.
3. An Experience Episode did not cross-check the `environment` of the
   activities it covered, so simulated records could be re-sealed under a
   `real` episode and pass `verifyEpisodeEntries`.

**Fixed in `a8e3759f` (2026-12-14):**

4. Duplicate operation identity across reservations
   (`settlement/duplicate-identity.test.mjs`). The runtime now supplies a
   trusted execution context with `reservationId` to the action definition;
   the durable operation record binds to that reservation, and a different
   reservation re-claiming the same operation is refused as a proven
   non-dispatch so its reservation is released. One actuation settles once.

**Fixed in Working Tree (Simnia Phase III, 2026-12-17 — uncommitted):**

5. **SIM-5** — mandate ceilings excluded outstanding/unknown usage and were
   not checked atomically with reservation; fixed across all runs in both
   run-state authorities (`mandate-limit-atomicity.test.ts`).
6. **SIM-6** — durable operation ownership, prepared-command binding and
   lifecycle transitions are now enforced at the operation-store boundary;
   legacy ownerless records cannot acquire ownership (`operation-store-invariants.test.ts`).
7. **SIM-7** — one shared transition engine (`run-state-transitions.ts`) now
   drives both authorities; `MemoryRunStateStore` persists via `@totemsdk/storage`
   `MemoryStore` atomic `conditionalUpdate`, and `SqliteRunStateStore` applies
   the same plans inside `SqliteStore.transactionalSync`
   (`state-store-conformance.test.ts`).
8. **SIM-8** — portable bundles embed content-addressed artifact bytes; paths
   are containment-checked; CLI verification distinguishes
   `valid-and-complete`, `valid-but-incomplete`, `unauthenticated`, `invalid`.
9. **SIM-9** — manifest commits to the complete transitive executed inputs
   (RNG, statistics, device, SDK wiring, built dist, WASM, lockfile) plus
   dirty-source/stale-dist provenance.
10. **SIM-10** — one authoritative statistical acceptance function is shared
    by tests, CLI and manifest.

See `docs/audits/2026-12-simnia-phase-iii/README.md` for the Phase III report
and the RFC-022-A A01–A22 coverage matrix.
