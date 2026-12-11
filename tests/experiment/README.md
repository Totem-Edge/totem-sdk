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

## What this deliberately is not

- Not a general-purpose simulation framework.
- Not a new SDK package, contract or service.
- Not an authority: nothing here can authorise an action, release a model or
  satisfy a release gate.
- Not a substitute for RFC-022-A's own regression matrix; it is additional
  evidence at the composition boundary.

## Known findings

Three behaviours are documented by tests rather than silently accepted. They
are described in `docs/engineering/SIMULATION-AND-EXPERIMENTATION.md` §6:

1. `AgentEdgeRuntime` reserves mandate **count** only, so `usageLimit.maxTotal`
   is not consumed by governed edge actions.
2. `MemoryRunStateStore.abortStep` leaves the mandate usage row `reserved`
   while `SqliteRunStateStore` records `aborted`.
3. An Experience Episode does not cross-check the `environment` of the
   activities it covers, so simulated records can be re-sealed under a `real`
   episode and still pass `verifyEpisodeEntries`.
