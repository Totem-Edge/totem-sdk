# 2026-12 — Simulation composition review

**Scope:** the composition boundary between `@totemsdk/edge` (governed runtime),
`@totemsdk/agent-policy` (settlement authority), `@totemsdk/act-core` (durable
operation identity) and `@totemsdk/experience` (provenance commitment), as
exercised by `tests/experiment/`.

**Audited at:** `a1ec583629524d75517527d43d3b0bf8418923ed`.

**Method:** the executable fixtures in `tests/experiment/` drive the real SDK
through its real seams with a synthetic device.

**Closure:** SIM-1, SIM-2 and SIM-3 were fixed in `7a8fa90b`
(“fix(agent-policy,experience): enforce mandate caps and episode provenance”).
SIM-4 was found in the follow-on slice (duplicate operation identity) and is
fixed in the working tree on 2026-12-14 — `findings.json` stays `open` until
the fix commit exists, then flips to `fixed` with that sha.

**Not a security audit.** No exploit was attempted; no credentials, networks or
production ports are touched. Severities reflect containment and evidence
impact, not remote exploitability.

**Not a qualification pass.** RFC-022 Amendment A's full A01–A22 matrix and the
MAVLink/OCPP `/governed` connectors remain with their owners.

## Probes

Run from the repository root (packages must be built):

```bash
node docs/audits/2026-12-simulation-composition/probes/sim-1-mandate-max-total-inert.mjs
node docs/audits/2026-12-simulation-composition/probes/sim-2-authority-parity-after-abort.mjs
node docs/audits/2026-12-simulation-composition/probes/sim-3-provenance-relabel.mjs
node docs/audits/2026-12-simulation-composition/probes/sim-4-duplicate-operation-double-charge.mjs
```

Each exits `0` when the defect is **reproduced** and `1` when it is not. For a
fixed finding the expected state is exit `1`: the probe is retained as
regression evidence that the fix holds, not because the finding is still live.

## Disposition

- **SIM-1 (fixed, `7a8fa90b`)** — the policy now derives mandate usage from the
  verified spend effects and treats it as authoritative, so `usageLimit.maxTotal`
  is consumed. `AgentEdgeRuntime` still does not populate `constraints`; the
  amount comes from the prepared effects instead, which is the stronger source.
- **SIM-2 (fixed, `7a8fa90b`)** — the in-memory authority now moves mandate
  usage rows with the reservation on commit, abort, expiry and reconciliation,
  and a shared conformance suite runs the same matrix against both stores.
- **SIM-3 (fixed, `7a8fa90b`)** — Experience derives Environment/ControlOrigin
  from the covered records, rejects an inconsistent summary at seal time, and
  fails verification with explicit classification-mismatch reasons
  (RFC-047 Amendment D).
- **SIM-4 (fixed in working tree, pending commit)** — `AgentEdgeRuntime` now
  passes a runtime-trusted `EdgeExecutionContext` (`reservationId`, `runId`,
  `stepId`, `preparedCommandDigest`) to `EdgeActionDefinition.execute`;
  `toEdgeActionDefinition` binds the durable operation record (RFC-010 §6.6)
  to that owning reservation. A different reservation re-claiming the
  operation receives `OPERATION_DUPLICATE` / `not-dispatched` / `aborted`, so
  the runtime releases the duplicate reservation and only the owner settles.
  The probe now exits `1` (not reproduced). Residual host obligation: custom
  definitions that bypass the durable operation store must settle only when
  the provider's operation record names that reservation.
