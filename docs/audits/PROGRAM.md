# Audit program

This is the standing program for security audits in this repository. It is
deliberately **risk-based and bounded**, not an unbounded "audit until zero
findings" loop.

The regression half is already automated in CI:

- `validate:wiring --strict`
- `validate:invariants --strict`
- `audit:mutations:strict`
- `validate:audit-ledger`
- `validate:ports`, `validate:types`, `validate:manifest`

Those gates keep a fixed finding fixed. This document covers the other half:
when to run a **new** audit, what it must produce, and when a surface may leave
the audit programme.

## Principles

1. **Audit the delta and the trust boundary, not the whole tree on a timer.**
   Re-auditing frozen code mostly re-confirms known properties. New code and
   changed assumptions are where findings live.
2. **Freeze first.** Every round pins a commit in `findings.json`. No rebases,
   dependency bumps or generated-artifact churn during a wave.
3. **A finding is a probe that fails.** `open`/`claimed` high or critical rows
   must carry a probe that exists. A high-severity claim without a reproduction
   is a rumour.
4. **Red before green.** A fix is only closed when the cited test fails without
   the change and passes with it. Record the failing assertion.
5. **Name the invariant.** Every fix cites an `INVARIANTS.md` row; every new
   proven row gets a mutation entry. `known-gap` is not a way to get green.
6. **Attack the fix.** The finder and fixer are different agents where possible;
   a second probe tries to defeat the fix before the row closes.
7. **Human approval for high/critical and wire/state changes.** Agents may
   discover, produce probes, and propose fixes. A human approves any change to
   signing, settlement, custody, wire format, or a critical/high fix.

## Cadence

| Trigger | Work | Gate to close |
|---|---|---|
| Every PR | Existing strict gates; mutation for touched invariant rows | CI green |
| Every release train | **Delta audit** scoped to changed trust-boundary packages | No open critical/high; mediums fixed or accepted |
| Quarterly | One adversarial round on the highest-risk surface, rotating (`omnia`, `vtxo`, `proofgraph`, `chain-provider`, `omnia-host`) | Same exit criteria |
| Major release / mainnet / custody change | Independent external audit | Published report and triaged findings |
| Incident or regression | Targeted audit of the mechanism plus a new invariant/mutation | Regression test red-before-green |

### Delta triggers

Run a delta round when any of these is true since the last audit's integration
commit:

- A new package or new trust boundary was added.
- A protocol, wire format, signing, settlement, custody or persistence format
  changed.
- A large delta in the audited packages (the R3 round used 343 files, 103 `src`
  files and a new `proof-anchor` package as its trigger).
- A fix-induced regression was found (`R2-SET-2`, `R2-WIT-1` are the canonical
  examples).
- A release candidate is being prepared for a value-bearing deployment.

Use the scope generator:

```sh
node scripts/audit-delta-scope.mjs --since <last-integration-commit>
node scripts/audit-delta-scope.mjs --since <sha> --out docs/audits/YYYY-MM-subject/SCOPE.md
```

The script lists changed trust-boundary files, groups them by team, flags new
packages and shared audit files, and emits a `SCOPE.md` skeleton. It does not
decide severity; that is the auditors' job.

## Exit criteria

A round is complete when all of these hold:

- **No open critical or high.** Both must be fixed, or the round does not exit.
- Every medium is either fixed or listed in
  [`ACCEPTED-RISKS.md`](ACCEPTED-RISKS.md) with an owner and an expiry date.
  Accepted findings stay `open` in `findings.json`; the risk register records
  the acceptance, not a fake `fixed` status.
- Every `fixed` row has a commit and a regression test that was observed red
  without the fix.
- Every new invariant is mutation-proven.
- `validate:wiring --strict`, `validate:invariants --strict`,
  `validate:types`, `audit-ledger`, the port gates and the full test suite pass
  on the integration commit.
- The ledger reports `0 open` unless an accepted-risk row is deliberately
  carried; in that case the accepted rows are named in the round's README.

### When a surface leaves the programme

A surface moves to **maintenance** after **two consecutive delta rounds on that
surface find no new high or critical** and only accepted lows/mediums. It
re-enters the programme when its delta triggers fire again.

"Zero findings" is not the stopping rule. A larger audit will always find more
lows; the meaningful signal is whether new high/critical findings are still
appearing on a surface that is changing.

## Roles

| Role | Responsibility |
|---|---|
| Finder | Read-only against the freeze; produces a failing probe per finding. |
| Fixer | Smallest change that restores the property; not the finder where capacity allows. |
| Attacker | Independent probe against the fix; reopens rather than re-grades. |
| Integrator | Owns commits, shared files (`INVARIANTS.md`, `findings.json`, allowlists, workflows), and the ledger. |
| Approver | Human sign-off for high/critical and any wire/state/custody change. |

## Metrics that matter

- Open critical/high, and their age.
- New high/critical per delta round, by surface.
- Recurrence: findings that map to an existing `proven` row (the test proved the
  wrong thing, or the fix regressed).
- Invariant coverage: proven vs gap, and mutation pass rate.
- Time from finding to probe to fix to release.

## Round record

Every round uses the existing layout:

```
docs/audits/<YYYY-MM>-<subject>/
  README.md        what was audited, frozen commit, result
  SCOPE.md         contract and team budgets
  LEDGER.md        human-readable ledger
  findings.json    source of truth
  probes/          one failing reproduction per finding where required
```

Start from `docs/audits/2026-12-omnia-r3/SCOPE.md` and
`docs/audits/2026-12-omnia-r3/README.md`; they are the reference shape.
