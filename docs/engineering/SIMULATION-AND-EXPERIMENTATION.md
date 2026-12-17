# Simulation and Experimentation — Architecture Audit and First Vertical Slice

**Status:** Implemented as non-publishable test tooling; first slice added **no SDK package, contract or dependency**. Follow-on SIM-4 slice added a backward-compatible trusted execution context in `edge`/`act-core` (see §6.5). **Simnia Phase III (2026-12-17/18, working tree):** SIM-5/SIM-7 atomic mandate ceilings, shared run-state transition engine and state-store parity (`agent-policy`; `MemoryRunStateStore` and `MemoryGrantUsageStore` now backed by `@totemsdk/storage` `MemoryStore`, `SqliteRunStateStore` by `SqliteStore`; replication remains audit-only via `ReplicatedReceiptStore`), SIM-6 immutable operation ownership/lifecycle (`act-core`), SIM-8 portable strict evidence, SIM-9 executed-artifact provenance, SIM-10 unified statistical acceptance; report and A01–A22 matrix in `docs/audits/2026-12-simnia-phase-iii/README.md`.
**Baseline inspected:** `main` @ `a1ec583629524d75517527d43d3b0bf8418923ed` (2026-12-09)
**Findings 6.1–6.3 closed at:** `7a8fa90b` (2026-12-11) · **re-inspected at:** `main` @ `0e790280` (2026-12-11 release train)
**Finding 6.5:** fixed in `a8e3759f` (2026-12-14)
**Working tree at audit:** clean except one untracked RFC (`docs/rfc/RFC-090-TEACHER-GENERATED-TRAINING-DATA.md`), which this work does not touch
**Fixture:** `tests/experiment/`
**Scope:** governed asynchronous action and settlement under unreliable operating conditions (RFC-022 Amendment A), plus a mathematical reference model

---

## 1. Executive summary

The repository already contains almost everything a simulation and
experimentation capability needs. The audit found the RSS settlements
authority, the governed runtime, the run-state ledger, the clock injection
points, the journal, the Experience Episode commitment and the canonical hash
all implemented and tested. **No new abstraction was required.** The work fell
into three parts:

1. **Measure what is missing.** Settlement is proven at the store level
   (`tests/unit/agent-policy/.../settlement.test.ts`) and the runtime's
   *decision* logic is proven with a mocked policy
   (`tests/unit/edge/.../async-settlement.test.ts`). Nothing exercised the
   composition — real policy, real ledger, real runtime — under adverse
   conditions. That gap is where defects hide, because a mock policy reproduces
   the test's assumptions.
2. **Build the smallest harness that closes it.** `tests/experiment/` runs the
   real `AgentEdgeRuntime` against the real `GrantBoundAutonomyPolicy` and the
   real run-state authority (in-memory and SQLite), with only the device
   synthetic.
3. **Prove the harness itself.** Before trusting the SDK fixture, the same
   harness reproduces closed-form Erlang C for M/M/c within predeclared
   tolerances. That is the control experiment: if it cannot hit a known answer,
   its opinion about Totem is worthless.

The experiment found three real inconsistencies (§6). They are documented by
passing characterisation tests, not silently accepted, and **not fixed**: each
changes authorisation or durability behaviour and needs owner approval.

`@totemsdk/simulation`, `@totemsdk/experiment`, `@totemsdk/simpy` and every
other proposed package remain unjustified. Package count added: **zero**.

## 2. What was inspected

- `AGENTS.md`, `tests/README.md`, `CONTRIBUTING.md`, `docs/RELEASE-PROCESS.md`,
  `docs/maturity.md`, `qualification/registry.json`, `scripts/verify-workspace.mjs`.
- RFC-010, RFC-022, RFC-022 Amendment A, RFC-047, RFC-063, RFC-074, RFC-077 and
  the RFC index conventions in `docs/rfc/README.md`.
- Source (not just READMEs) of `agent-policy`, `edge`, `act-core`, `authority`,
  `proof`, `identity`, `core`, `storage`, `experience`, `decision`,
  `intelligence`, `act-training`.
- Test layout and existing coverage: `tests/unit/*`, `tests/qualification/*`,
  `tests/jest/*`.
- Working-tree state and commit history of the settlement implementation.

Documentation and implementation disagree in two places, recorded here rather
than repeated as fact:

| Document | Says | Implementation |
|---|---|---|
| RFC-022 Amendment A, status line | "Draft … not implemented" | Implemented in `agent-policy` (`8ac7470d`, 2026-11-05) and `edge` (`ad072335`) |
| `docs/engineering/ACT-ASYNC-SETTLEMENT-IMPLEMENTATION-CHECKLIST.md` | "Draft implementation plan, not applied" | The P0 API decisions are in `packages/agent-policy/src/settlement.ts` and `packages/edge/src/agent-runtime.ts` |

This is a documentation defect, not a runtime one: the code is real and the
unit tests pass. It matters because "RFC status" is being used elsewhere as
programme truth (see RFC-077, which still treats the amendment as unqualified).

## 3. Capability and reuse matrix

Evidence is a path, not a claim. "Gap" is what the experiment needed that the
implementation did not already provide.

| Requirement | Existing implementation | Owner | Evidence | Gap | Disposition |
|---|---|---|---|---|---|
| Virtual/wall clock injection | `now?: () => number` on policy, stores, runtime | agent-policy, edge | `grant-bound-autonomy.ts:107,143`; `run-state-store.ts:197`; `agent-runtime.ts:49` | none | Reused; harness advances an injected clock |
| Deterministic execution | Injected clock + injected stores; no hidden timers in the settlement path | agent-policy | `sqlite-run-state-store.ts` transactions; `MemoryRunStateStore` | RNG absent by design | Reused; harness supplies seeded streams |
| Settlement contract | `SettlementInstructionV1`, `ActualConsumptionV1`, `assertSettlementInstruction` | agent-policy | `packages/agent-policy/src/settlement.ts:62-263` | none | Reused unchanged |
| Reservation ledger (memory) | `MemoryRunStateStore.settleReservation` | agent-policy | `run-state-store.ts:370-478` | composition untested | Reused; composition tested |
| Reservation ledger (durable) | `SqliteRunStateStore.settleReservation` | agent-policy | `sqlite-run-state-store.ts:421,522` | composition untested | Reused; restart tested |
| Idempotency / replay | `settlementId` replay, nonce uniqueness, `reservationId` reuse | agent-policy, edge | `run-state-store.ts:374-380`; `run-state-store.ts:184`; `agent-runtime.ts:126-138` | none | Reused; asserted |
| Authorisation and mandate binding | `GrantBoundAutonomyPolicy.authorizeAndReserve` | agent-policy | `grant-bound-autonomy.ts:175-297` | none | Reused unchanged |
| Governed execution boundary | `createAgentEdgeRuntime` | edge | `agent-runtime.ts:76-234` | none | Reused unchanged |
| Async lifecycle classification | dispatch/phase/terminal handling | edge | `agent-runtime.ts:176-352` | none | Reused; adverse paths tested |
| Durable operation records | `createDurableDeviceOperationStore` | act-core | `packages/act-core/src/operation-store.ts` | not needed for this slice | Not used; recorded as a follow-on |
| Ordered journal | `createJournal`, `JournalEntry`, recovery | storage | `packages/storage/src/journal.ts:31-127` | none | Reused for evidence |
| Content-addressed artifacts | `ArtifactStore` + `LocalFileBackend`, sha3-256, ref validation, corruption detection | storage (`/artifacts`) | `packages/storage/src/artifacts/{artifact-store,types}.ts` | none | Reused for the manifest and model sources |
| Experience Episode commitment | `sealEpisode`, `verifyEpisode`, `verifyEpisodeEntries` | experience | `packages/experience/src/episode.ts` | no provenance cross-check (§6.3) | Reused + verifier-side assertion |
| Synthetic provenance fields | `EnvironmentMode='simulated'`, `ControlOrigin='simulation'` | experience | `packages/experience/src/types.ts:10-19,70-80` | none | Reused |
| Canonical hashing | `hashCanonicalStrict` | core | `packages/core/src/canonical-hash.ts:25` | none | Reused for the manifest |
| Decision candidate spaces | typed decision runtime | decision | `packages/decision/src/*` | not needed for this slice | Not used (§8) |
| Training / evaluation lifecycle | `@totemsdk/act-training`, `intelligence/training` | act-training, intelligence | `tests/qualification/act-training/integration.test.mjs` | not needed for this slice | Not used (§8) |
| Event streams / transports | `pubsub-transport`, `stream-transport` | edge | package exports | unnecessary for a single-process fixture | Not used |
| State machine helpers | lifecycle in `act-core`, status enums in `agent-policy` | act-core, agent-policy | `operation-lifecycle.ts`, `settlement.ts` | none | Reused indirectly |

**Conclusion.** Every requirement had an owner. The only genuine gaps were
*test evidence at the composition boundary*, i.e. no new code was needed in the
SDK to make this possible — which is the outcome the reuse-first directive
asks for.

## 4. RFC alignment

| RFC | Relationship | Action taken |
|---|---|---|
| **RFC-022-A** (governed async settlement, actual usage) | The slice's subject. Its regression matrix A01–A22 is store- and mock-level only. | Added composition-level cases A04, A05, A06, A07, A09, A14, A16, A17, A18, A21 + the 1000/400/600 vector at token level. **No RFC text changed.** |
| **RFC-010** (industrial action RC) | Defines the governed action lifecycle and at-most-once actuation. | Reused semantics; no change. |
| **RFC-047** (Experience Spine, reuse-first) | The integration point for synthetic experience. | Used its commitment and provenance fields as designed. Found a verifier gap (§6.3). |
| **RFC-063** (production readiness / maturity) | Maturity labels and gates. | **No maturity label touched.** This is not production qualification. |
| **RFC-074** (edge transport qualification) | Fail-closed edge gates. | Not engaged; no connector qualified by this work. |
| **RFC-077** (adaptive intelligence lifecycle) | Requires RFC-022-A qualification before agent-reachable training; states simulated learning is not a delivery milestone. | This work supplies evidence *towards* the amendment's qualification, not a gate pass. No training code touched. |

No new RFC was created. The work does not make an independent architectural
decision: it composes existing contracts and adds tests. The experiment
manifest schema is intentionally local to `tests/experiment/` and is not
proposed as an SDK contract; promoting it would need a reviewed schema and an
owner, and nothing in the current slice requires one.

## 5. Implemented slice

```
tests/experiment/
├── README.md
├── cli.mjs                       queue | settlement | evidence | verify
├── lib/
│   ├── rng.mjs                   versioned seed derivation + mulberry32
│   ├── stats.mjs                 mean, variance, 95% t CI, quantiles
│   ├── erlang.mjs                Erlang C, M/M/c and M/M/1 closed forms
│   ├── mmc.mjs                   discrete-event M/M/c over virtual time
│   ├── device.mjs                synthetic actuation channel (queue, capacity, outcomes)
│   ├── sdk-native.mjs            real identity, mandate, policy, runtime
│   ├── harness.mjs               host dispatch + reconciliation wiring
│   ├── artifacts.mjs             ArtifactStore plumbing (manifest + model sources)
│   ├── evidence.mjs              manifest, journal/episode sealing, verification
│   └── reference-experiment.mjs  shared by the test and the CLI
├── queue/
│   └── reference.mjs, mmc.test.mjs
├── settlement/
│   ├── adverse.test.mjs
│   └── duplicate-identity.test.mjs
├── decision/
│   └── decision-evidence.test.mjs
└── evidence/
    └── evidence.test.mjs
```

Plus five root scripts (`experiment`, `experiment:reference`,
`experiment:settlement`, `experiment:evidence`, `experiment:verify`).

Nothing was added to `pnpm-workspace.yaml`; no package was created; no
dependency was added.

### Why `tests/` and not `tools/`

`tests/README.md` states the rule: "Testing does not live inside publishable
packages." `tools/minima-sim` is a different artefact — a long-running Minima
node emulator with a server dependency set. This is a qualification fixture:
short-lived, import-only, no services, run by the existing test runner. Placing
it in `tests/` keeps it outside the publish graph and out of the release train.

### Isolation

- No production port is constructed. `AgentEdgeRuntime` has no payment,
  lookup, proof or device port injection at all; execution goes through a
  per-test registry containing exactly one action.
- Unknown actions return `UNKNOWN_ACTION`; hard-denied actions (for example
  `keylease:burn`) return `UNGRANTABLE_ACTION` before any port is touched.
- The harness never reads credentials, opens sockets, or writes outside the OS
  temp directory (SQLite restart tests).
- Synthetic provenance is explicit on every journal record and on the Episode.

## 5.1 Evidence composition

The bundle adds no commitment system. It composes three existing layers:

- **`ArtifactStore`** (`@totemsdk/storage/artifacts` over `LocalFileBackend`)
  content-addresses the manifest and each model source. Digests are produced
  and re-checked by the SDK artifact layer; the experiment has no local hash
  helper (`createHash` is not used for evidence).
- **`hashCanonicalStrict`** (`@totemsdk/core`) commits to the manifest's
  semantic structure, independent of JSON formatting.
- **Storage Journal + Experience Episode** (`@totemsdk/experience`) order the
  activity and commit to the interval. Every activity carries the manifest
  artifact ref as an `ExperienceRef`, so the Episode binds the manifest bytes
  transitively.

Two commitments are intentional: an artifact ref pins exact bytes, a canonical
digest pins meaning. The SDK itself draws the same distinction.

Verification is in two parts: `verifyBundle` (structure, both digests, episode,
provenance correspondence, manifest binding) and `verifyModelArtifacts`
(re-hashes the recorded sources through the artifact layer; missing sources at
a different revision are reported, never assumed).

## 6. Findings

Each was originally pinned by a passing characterisation test. The 2026-12-11
implementation pass fixed all three at the owning layer and inverted the tests.

### 6.1 `AgentEdgeRuntime` reserves mandate count, not amount — `maxTotal` is inert — FIXED

`evaluateAuthority` derives `usageDelta.amount` from `action.constraints.amount`
(`packages/authority/src/usage.ts:53-60`), but `AgentEdgeRuntime` never
populates `constraints` when it builds `CanonicalAgentAction`
(`packages/edge/src/agent-runtime.ts:129-138`). Consequently:

- every governed edge action reserves `{count: 1}` with no amount;
- `checkUsageLimit` adds `proposedAmount = 0` for `maxTotal`
  (`packages/authority/src/usage.ts:32-45`), so a mandate's total spend cap is
  never consumed;
- `assertActualWithinReserved` can still enforce the *token* ceiling from
  `reservation.effects`, so run-level spend is bounded — the gap is
  per-mandate.

Test: `AgentEdgeRuntime reserves the verified spend amount, so maxTotal is
enforced`. The first 1000 action reserves `{count: 1, amount: '1000'}` and the
second is refused.

**Fix (2026-12-11).** `GrantBoundAutonomyPolicy` derives
`{count, amount}` from the canonical `effects.spends` (`mandateUsageDelta`),
passes it to `evaluateAuthority` as an authoritative override, and builds the
usage snapshot from the persisted per-mandate usage rows. Those rows are keyed
by the run's grant-proof reference, not the signed proof's `proofId` (this also
closes the identifier-namespace observation in §6.4). `settle-actual` now fails
closed when a reservation reserved an amount and the actual mandate usage omits
it, instead of silently releasing the budget (RFC-022-A: an unmetered amount is
never zero). The experiment harness reports the measured amount.

Impact: a mandate scoped by amount now constrains agent-initiated edge actions.
This changes authorisation outcomes for existing users, as the finding warned.

### 6.2 In-memory and SQLite authorities diverge after an abort — FIXED

`MemoryRunStateStore.abortStep` sets the reservation to `aborted` but leaves
the mandate usage row at `reserved` (`run-state-store.ts:262-274`).
`SqliteRunStateStore` updates both (`sqlite-run-state-store.ts:194`).
The RFC's ledger requirement ("In memory, enforce the same state transitions
and balance invariants") and RFC-022-A case A21 (in-memory/SQLite conformance
parity) are therefore not satisfied for the release path.

Test: `A21b in-memory and SQLite authorities agree on mandate status after
abort` asserts both are `aborted`.

**Fix (2026-12-11).** `MemoryRunStateStore` now moves the mandate usage row in
lock-step with the reservation on commit, abort, expiry (`unknown`) and
reconciliation, matching `SqliteRunStateStore`. A shared conformance suite
(`tests/unit/agent-policy/src/__tests__/state-store-conformance.test.ts`) runs
the same commit/abort/expire/reconcile matrix against both stores.

Impact before the fix: an in-memory deployment that read mandate usage rows for
reporting saw released capacity as still reserved. Totals were unaffected, so
it was a reporting/consistency defect, not a double-charge.

### 6.3 Synthetic provenance can be re-sealed as real — FIXED

`verifyEpisodeEntries` recomputes the interval digest from the entries and the
episode id from the episode's *own* metadata. It never asserts that the
activities declare the same `environment`/`controlOrigin` as the episode that
covers them. Re-sealing the same journal interval under
`environment: 'real', controlOrigin: 'autonomous'` therefore passes.

Test: `synthetic records cannot be re-sealed as real`. `sealEpisode` refuses
the inconsistent summary; a forged summary with a recomputed episode id fails
`verifyEpisodeEntries` with `ENVIRONMENT_CLASSIFICATION_MISMATCH` and
`CONTROL_ORIGIN_CLASSIFICATION_MISMATCH`; the experiment bundle still rejects
it (`EPISODE_NOT_SYNTHETIC`, `ACTIVITY_ENVIRONMENT_MISMATCH@<seq>`).

**Fix (2026-12-11).** Experience now derives the Episode's environment and
control origin from the covered activities (`deriveEnvironment`,
`deriveControlOrigin`), rejects an inconsistent summary at seal time, and
re-checks the correspondence in `verifyEpisodeEntries`. See RFC-047 Amendment D
(§33). This changes commitment verification semantics; consumers must treat
the new reasons as invalid.

Impact before the fix: an evidence consumer that trusted only
`verifyEpisodeEntries` could be shown synthetic activity labelled as physical.

### 6.4 Smaller observations (no test, recorded for triage)

- **`reservationId` is absent on the released result.**
  **Fixed 2026-12-11:** the abort branch now returns `reservationId` alongside
  `dispatchState` and `terminalOutcome`, so a host can correlate a released
  operation without instrumenting the policy call.
- **Two mandate identifier namespaces.** The reservation's `usageDeltas` key on
  the run's grant-proof reference (`'totem:mandate:owner'`-style), while a
  signed proof's `proofId` is `totem:proof:<digest>`. A caller that passes the
  latter to `settleActual` fails closed with "mandate … was not reserved". The
  correct id is discoverable from `getReservation().mandateIds`, but not
  documented at the settlement API.
  **Fixed 2026-12-11:** the autonomy policy now filters receipts and mandate
  usage by the run grant-proof reference, which is the id the reservation
  actually uses. The settlement API should still document the distinction.
- **RFC/implementation drift** (§2). The amendment and its implementation
  checklist both still described unlanded work.
  **Corrected 2026-12-12:** both now name the implemented commits and state
  that qualification, not implementation, is what remains.

### 6.5 Duplicate operation identity across reservations — FIXED (`a8e3759f`)

An ACK-lost dispatch leaves a reservation held (`unknown`). An agent that
retries with a **new** idempotency key gets a second reservation; the provider
recognises the prepared command and does not actuate again. Without operation
identity binding, a host reconciling per reservation could settle both against
the same provider report (one actuation, 2000 charged against 1000).

**Root fix implemented (RFC-022-A §3.2 + RFC-010 §6.6):**

- `AgentEdgeRuntime` now passes a frozen, runtime-constructed
  `EdgeExecutionContext` (`action`, `runId`, `reservationId`, `stepId`,
  `preparedCommandDigest`) as the second argument to
  `EdgeActionDefinition.execute`. It is built after authorization and cannot be
  overridden by agent-supplied `input.context`.
- `toEdgeActionDefinition` forwards `context.reservationId` into
  `DeviceOperationStore.claimOperation`, so the durable record names the
  reservation that owns the operation, and keeps it on terminal transition.
- A different reservation re-claiming the same operation receives
  `OPERATION_DUPLICATE` with `dispatchState: 'not-dispatched'` and
  `terminalOutcome: 'aborted'`. The runtime therefore aborts/releases the
  duplicate reservation instead of holding it; only the owning reservation can
  settle. Same-reservation replay and direct callers without context retain the
  previous dedup/pending behaviour.
- Regression coverage: `tests/unit/edge/.../async-settlement.test.ts` (trusted
  context, non-spoofable), `tests/unit/act-core/.../edge-adapter.test.ts`
  (ownership persisted, cross-reservation duplicate refused) and
  `tests/experiment/settlement/duplicate-identity.test.mjs` (end-to-end ledger:
  one actuation, 1000 charged, duplicate reservation aborted).

**Residual host obligation (interim):** an action definition that bypasses the
durable operation store receives the context but does not claim operation
identity. Such hosts MUST settle a reservation only when the provider's
operation record names that reservation (or disable settlements for
non-owning reservations). Production-shaped definitions should use
`toEdgeActionDefinition` with an `operationStore`.

## 7. Statistical methodology and validation

### Model

M/M/c, `c = 3`, `λ = 2.4`, `μ = 1.0` → offered load 2.4 erlang, ρ = 0.8.
Terminating horizon 20 000 service-time units, warm-up 2 000, 30 independent
replications, master seed `simnia/mmc/v1`.

### Estimator

Per-replication mean customer wait (customers arriving after warm-up). The
independent sample is the **replication mean**, not individual waits; within a
replication, waits are correlated by the queue. The 95 % interval uses Student
t with `df = n − 1`. Quantiles are reported from a single replication and are
labelled as such.

### Predeclared acceptance (in `queue/reference.mjs`, before any run)

| Criterion | Threshold |
|---|---|
| Relative error of pooled mean wait vs Erlang C | ≤ 5 % |
| 95 % CI half-width as a fraction of the analytic value | ≤ 10 % |
| Standardised deviation `(mean − analytic) / se` | ≤ 4 |

### Result

| Quantity | Value |
|---|---|
| Analytic `P(wait)` (Erlang C) | 0.64719 |
| Analytic `Wq` | 1.07865 |
| Analytic `Lq` | 2.58876 |
| Simulated mean `Wq` (30 reps) | 1.07333 |
| 95 % CI half-width | 0.0213 (2.0 %) |
| Relative error | **0.49 %** |
| Measured customers (all reps) | 1 297 852 |
| Trace digest, rep 0 | `11bf4c67ca866fb2b889…` |

Cross-checks that make the benchmark independent rather than circular:

- Erlang C at `c = 1` reproduces the closed-form M/M/1 expressions exactly
  (< 1e-12).
- Erlang C at `a = 2.4, c = 3` reproduces the published table value 0.6472.
- Unstable configurations (`ρ ≥ 1`) return `null`/throw rather than reporting a
  stationary metric.

### Reproducibility guarantee, stated accurately

- **Exact** for trace digests and ledger values on the same Node major and the
  same repository revision.
- **Statistical** across seeds and platforms: a different master seed still
  lands within 10 % of the analytic mean (asserted), but the trace differs.
- Not claimed: bit-identical floating-point results across architectures, or
  reproducibility across provider versions. The manifest records the runtime,
  platform, architecture, source revision and executed package versions so a
  mismatch is visible rather than silent.

## 8. Future work (proposed, not implemented)

- **act-core durable device operations.** A second slice should drive
  `createDurableDeviceOperationStore` so the device's at-most-once record and
  the settlement ledger are tested together. Not done: the current fixture
  exercises the runtime/settlement boundary, and adding the operation store
  without its own adverse cases would imply coverage that does not exist.
- **Duplicate-reservation retry.** A retry with a *new* idempotency key but the
  same prepared command is deduplicated by the provider while a second
  reservation is held. That path deserves an explicit policy decision and a
  test; it is currently outside the asserted matrix.
- **Decision evidence (RFC-017 / `@totemsdk/decision`).** A first step is
  implemented: `decision/decision-evidence.test.mjs` simulates three capacity
  candidates, ranks them by simulated mean wait under a server budget, runs the
  decision runtime over the results, and carries the verified `DecisionRef` into
  the governed run receipt. It asserts that the experiment digest is inside the
  decision state commitment (different evidence ⇒ different state digest) and
  that a verified decision creates no capacity. Still missing: using the result
  to *rank interventions* the runtime did not propose, and any policy that
  treats experiment evidence as a pre-condition.
- **RFC-077 collections.** Simulated Episodes could feed a Training Collection
  with `synthetic` composition labels once RFC-022-A is qualified. RFC-077 is
  explicit that simulated learning is not a milestone, so nothing here should
  be read as progress toward model release.
- **Erlang C is one model.** A second reference law (M/G/1 or a renewal
  process) would test the harness against non-exponential service, which is
  where most real queueing models live.
- **Python/SimPy.** Still unjustified (§9).

## 9. SimPy assessment

Evaluated and not adopted for this slice.

- The first fixture needed (a) a small queueing model and (b) a scenario driver
  over real TypeScript SDK code. Both are pure logic with no numerical
  requirement beyond `Math.log`. Node's event loop plus a seeded PRNG covers
  them; adding Python would add a second scheduler and a cross-runtime clock
  problem in exchange for nothing this slice uses.
- SimPy would not have helped with any of the three findings: they are SDK
  ledger and provenance defects, not simulation-engine defects.
- Where SimPy would earn its place: continuous-time or large-scale models, or
  statistical libraries the team does not want to own. If that happens, the
  right shape is an **isolated research provider** with a pinned environment
  and a versioned file-based input/output protocol — never a runtime dependency
  of the TypeScript SDK, and never a second authoritative clock.

## 10. Limitations and remaining qualification requirements

- The world model is one queueing law. It is a **benchmark**, not a domain
  model of any Totem customer.
- The device is synthetic. The SDK path is real, but no real device,
  connector, transport or network condition is exercised.
- Single process, single node. No distributed ordering, partition or clock-skew
  behaviour is tested.
- No performance claim is made. The harness is not benchmarked.
- SQLite restart is tested on a local file; WAL/power-loss behaviour is not.
- Model verification re-hashes sources from the working tree. At a different revision the sources are reported `unavailable` rather than silently accepted.
- The experiment is **not** an RFC-022-A qualification pass: the full A01–A22
  matrix, the MAVLink/OCPP connectors and the published-package interactions
  remain the owners' responsibility.
- Nothing here promotes a maturity tier, changes a release gate, or qualifies
  a model release.

## 11. Architectural accounting

| Item | Count / detail |
|---|---|
| Existing packages reused | `agent-policy`, `edge`, `authority`, `proof`, `identity`, `core`, `storage`, `experience` |
| Existing packages modified | **2** (`edge`, `act-core`) for the SIM-4 trusted-context fix |
| Existing public contracts extended | **3 backward-compatible**: `EdgeActionDefinition.execute(prepared, context?)` + exported `EdgeExecutionContext`; `DeviceOperationStore.claimOperation(..., reservationId?)`; `DeviceOperationRecord.reservationId` populated |
| New dependencies | **0** (Node built-ins only: `node:crypto`, `node:test`, `node:fs`, `node:os`, `node:path`, `node:child_process`) |
| New SDK packages | **0** |
| Duplicate abstractions avoided | settlement state machine, ledger, journal, episode commitment, canonical hashing, RNG-of-record (SDK has none; harness owns one) |
| Files changed | `package.json` (5 scripts, additive); new `tests/experiment/**`; new this document; `packages/edge/src/{action-registry,agent-runtime,index}.ts`; `packages/act-core/src/{edge-adapter,operation-store}.ts` |
| Storage subpaths reused | `@totemsdk/storage`, `@totemsdk/storage/artifacts`, `@totemsdk/storage/artifacts/local-fs-backend` |
| Outstanding decisions needing approval | none for SIM-4 (`a8e3759f`) |
| Closed since first report | 6.1, 6.2, 6.3 (`7a8fa90b`); 6.4 `reservationId` (`7a8fa90b`); mandate-id documentation; RFC-022-A status; 6.5 duplicate operation identity (`a8e3759f`) |
