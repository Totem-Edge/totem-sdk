# Omnia R3 — delta audit scope and team contract

**Status:** draft for kickoff
**Parent:** [`2026-12-omnia-r2`](../2026-12-omnia-r2/README.md), [`docs/audit/INVARIANTS.md`](../../audit/INVARIANTS.md)
**Baseline:** the commit recorded as `commit` in `findings.json` at kickoff. At
the time of writing that is `f3f35cdd`; re-pin at freeze, never move it mid-round.

---

## 1. Why this round exists

R2 audited `da23185` and closed 115 findings. Since then:

| Signal | Value |
|---|---|
| Files changed since the audited commit | 343 (+33,193 / −2,943) |
| Changed `src` files in the four teams' packages | 103 |
| New package with no threat model | `proof-anchor` (P0–P6, 10 src files) |
| New trust boundary | chain-anchored evidence (`proof-anchor`, proofgraph anchor subjects) |
| Invariants | 47 rows, 7 themes, all `proven` |

R3 is **not** a re-run. It audits the delta and the assumptions the R2 fixers
shared with the R2 finders. Findings already in the R2 ledger are out of scope
unless the fix itself is shown not to hold — that is a new finding with a new id.

## 2. Freeze and baseline

1. The tree is clean and all gates are green at the freeze commit.
2. `docs/audits/2026-12-omnia-r3/findings.json` records that commit in `commit`.
3. Teams are read-only against the freeze until their wave is released; fixes
   land as reviewable diffs against it.
4. No rebases, no dependency bumps, no generated-artifact regeneration during a
   wave. If the freeze has to move, the round restarts from the new commit and
   every open finding is re-checked.

**Wave 0 (before any auditor starts):** mutation-verify the 47 `proven` rows.
The catalog defines `proven` as "the cited test fails when the invariant is
broken". For the ~38 rows inherited from R2 that was inferred, not observed.
Two or three paper rows would calibrate every later judgement against fiction.
Do not start Wave 1 until the mutation report exists, or the kickoff explicitly
records why it was waived.

Wave 0 creates `scripts/invariants.mutations.json`. Each entry is a reviewed,
uniquely-matching source edit plus the test that must go red under it. A row
without an entry is not `proven`.

**Status: complete 2026-12-04 — 47/47 rows red.** Report and findings:
[`docs/audit/MUTATIONS.md`](../../audit/MUTATIONS.md). Four rows needed work
before they could be proven: two cited the wrong test (`EVIDENCE-5`, `WIRING-2`),
one proved the store rather than the write path (`WIRING-1`), and one is enforced
twice with the same message (`CONC-3`, now a two-edit mutation).

## 3. Threat model

The adversary is a **peer, a provider, or a compromised operator** — not a
network eavesdropper.

| They control | They want |
|---|---|
| Messages on a bound peer connection (including replayed and reordered ones) | a co-signature over a state that moves value they do not own |
| Responses from an injected chain provider (tip, tx body, address info) | `valid: true` for evidence that does not exist or is not final |
| An anchor provider's submit/check/verify results | an anchor recorded as confirmed when the root is absent, reorged, or belongs to another batch |
| Their own storage/adapter implementation | a "durable" claim with no CAS, or a downgrade of a confirmed record |
| Timing (concurrent deliveries, delayed ACKs, expired leases) | two writes at one sequence, or a retry that pays twice |

They do **not** get to break SHA3, forge a WOTS signature, or run code in the
audited process.

## 4. Teams and questions

Four teams, scoped by trust boundary. Each has a **file budget**; touching a
file outside it is a scope violation, not a finding.

### T1 — Anchoring

**Packages:** `proof-anchor`, `proofgraph` (anchor subjects, verify).
**Budget:** those two packages plus their tests. `chain-provider` and
`tx-builder` belong to T4; if the anchor path depends on their behaviour, T1
reports the boundary question to T4 instead of editing them.

Questions that must be answered, not assumed:

- Can a provider equivocate a root, replay an intent, outlive a lease, or
  substitute a batch leaf and still produce `valid: true`?
- Is an Omnia/VTXO anchor subject bound to the exact transaction and state it
  claims, or can it be re-pointed at another coin of the same owner?
- Does `reconcile()` distinguish "not found" from "not yet visible", and does
  `ambiguous` ever silently become a retry?
- Is the batch root on chain treated as proof that the *leaves* are included?

### T2 — Authorization

**Packages:** `omnia-splice`, `omnia-relay`.
**Budget:** those packages plus their tests.

- AUTH-9 and CONC-9 changed semantics this round: approval must be exactly
  `true`, and a second in-flight proposal is refused. Attack the new paths.
- Can the idempotent-replay branch be used to replay an acceptance that the
  approval would now refuse?
- Does the per-channel in-flight guard release on every path, including throws?
- Can a relay watermark rollback after a timeout be used to double-sign?

### T3 — Host trust

**Packages:** `omnia-host` (verifiers, lifecycle wiring, peer guards).
**Budget:** that package plus its tests.

- The two chain-backed verifiers are new and security-critical. Can a lagging,
  lying or body-less provider satisfy them?
- Confirmation depth, token id, address derivation and tx-body reading: which
  of these is an assumption rather than a check?
- Is every optional dependency in `OmniaHostDependencies` either supplied by
  the default construction or explicitly fail-closed?

### T4 — Dependency boundary

**Packages:** `core`, `minima-rpc`, `tx-builder`, `chain-provider` — **only the
interfaces Omnia calls.**
**Budget:** those four packages plus their tests. T4 **reads** the Omnia call
sites but edits none of them: a call-site change is proposed to the integrator,
who routes it to T1–T3. This keeps one owner per file.

- What is an implementation of each interface allowed to lie about?
- Does Omnia re-derive, or does it trust the provider's answer?
- Are error and empty-result cases distinguishable at the boundary?

## 5. Method

Each finding goes through five steps. A finding that skips one is not closed.

1. **Reproduce.** A probe under `probes/` that fails on the freeze commit.
   Read-only; no writes to the repository.
2. **Name the invariant.** Either an existing row is violated (cite it) or a
   new row is proposed with the property, the adversary, and the test name.
3. **Fix.** Smallest change that restores the property. The fixer is **not** the
   finder where the round has the capacity to pair them.
4. **Red before green.** Revert the fix, watch the cited test fail, restore the
   source byte-identically (`shasum` before/after). Record the failure text.
5. **Attack the fix.** A different agent tries to defeat the fix with a second
   probe. If it succeeds, the finding is reopened, not re-graded.

### Rules

- **No masking at the call site.** If a caller has to patch state after signing
  to make a flow work, the builder is wrong.
- **No allowlisting to get green.** A new control with no call site is wired,
  deleted, or entered as `public-api` with a reason naming the documented entry
  point. `known-gap` is not available in this round.
- **Persistence is `@totemsdk/storage`.** No ad-hoc files, no `node:fs` writes,
  no in-memory stand-in for durability, no new dependencies.
- **State ports stay in band.** New ports go through
  `scripts/port-allocations.json`; 230–255 stay released network-wide.
- **A fix names its finding id and its invariant id** in the commit subject or
  body. The ledger gate enforces the ids; review enforces the invariant.

## 6. Findings format

`findings.json` is the source of truth and is validated by
`scripts/audit-ledger.mjs`.

```json
{
  "schemaVersion": 1,
  "audit": "2026-12-omnia-r3",
  "commit": "<freeze commit>",
  "findings": [
    {
      "id": "R3-ANC-1",
      "severity": "critical",
      "package": "proof-anchor",
      "title": "…",
      "status": "open",
      "probe": "probes/anc-1-equivocated-root.cjs",
      "invariant": "EVIDENCE-10"
    }
  ]
}
```

Ids are `R3-<TEAM>-<n>`: `ANC`, `AUTH`, `HOST`, `DEP`. Never reused, never
renumbered.

Severity is about **what the adversary gains**, not how hard the fix is:

| Severity | Criteria |
|---|---|
| `critical` | Value can be moved, double-spent, or permanently locked by a peer/provider without a local key; or a chain fact is fabricated into an accepted state |
| `high` | A security control can be bypassed to accept invalid evidence, or a crash/DoS is reachable from the wire and blocks settlement |
| `medium` | The control holds but fails open in a narrow case, or an error path leaks/misreports state |
| `low` | Hardening, diagnostics, or a documented assumption that should be explicit |

Status: `open` → `claimed` → `fixed` | `already-fixed` | `wontfix`.
`fixed` requires a commit. `open`/`claimed` at high or critical requires a probe
that exists — the ledger gate rejects it otherwise.

## 7. Invariant contract

- Every `proven` row added by this round must have a **mutation entry** under
  `scripts/invariants.mutations.json` and must be red under it.
- A row whose mutation cannot be written is `gap`, with the reason. Honest gaps
  are acceptable; paper `proven` rows are not.
- Rows are never deleted. A property that no longer applies is re-scoped with a
  note, not removed.

## 8. Agent operating rules

Every auditor and fixer works under these, verbatim:

1. **Package scope.** Edit only the packages named in your team's budget. A
   cross-package change is proposed to the integrator, not made.
2. **No git.** No commit, branch, rebase, stash, checkout, or push. The
   integrator owns history.
3. **No shared-file edits.** `docs/audit/INVARIANTS.md`,
   `scripts/wiring-allowlist.json`, `docs/audits/**/findings.json`,
   `package.json` and the workflows are integrator-only.
4. **No allowlisting.** See §5.
5. **No dependency changes.** If a fix seems to need one, report it instead.
6. **Report format.** For each finding: id, severity, one-paragraph mechanism,
   probe path, the failing assertion before the fix, the passing assertion
   after, the exact `describe > it` string, and the files changed.
7. **Stop on doubt.** If the property cannot be proven without weakening
   another, report the conflict. A truthful gap is worth more than a green
   gate.

## 9. Waves and exit criteria

| Wave | Work | Gate to leave the wave |
|---|---|---|
| 0 | Mutation-verify the 47 rows; write `scripts/invariants.mutations.json` | Every `proven` row has a red mutation, or is demoted to `gap` with a reason |
| 1 | T1 + T4 find (read-only) | Findings triaged into `findings.json`; probes committed |
| 2 | T2 + T3 find (read-only) | Same |
| 3 | Fixes for critical/high, paired and attacked | Each fix red-before-green; ledger gate green |
| 4 | Fixes for medium/low | Same |
| 5 | Integration | Full suite green; all strict gates green; ledger `--report` has 0 open |

Wave 0 complete 2026-12-04 (47/47 red). Wave 1 complete 2026-12-04:
19 findings — 1 critical, 12 high, 6 medium. Wave 2 complete: 16 more —
1 critical, 10 high, 4 medium, 1 low. All 35 have a probe that fails on the
freeze commit.

**Round exit:** no open `critical` or `high`; every `fixed` has a commit; every
new invariant is mutation-proven; `validate:wiring --strict`,
`validate:invariants --strict`, `validate:types`, `audit-ledger` and the port
gates pass on the integration commit. A row demoted to `gap` in Wave 0 must be
closed in this round, or the kickoff records it as an accepted gap and names the
finding that tracks it — otherwise `--strict` blocks the exit by design.

## 10. Non-goals

- Re-auditing the 115 R2 findings.
- The edge/experience/entity/extension packages — no delta, no Omnia dependency
  change this round.
- Performance, gas, and UX. Those need their own rounds.
- Rewriting a package because it would be cleaner. R3 restores properties; it
  does not refactor.

## 11. Layout

```
docs/audits/2026-12-omnia-r3/
  SCOPE.md          this contract
  README.md         what was audited, the frozen commit, the result
  LEDGER.md         human-readable ledger, grouped by team
  findings.json     source of truth, validated by scripts/audit-ledger.mjs
  probes/           reproduction scripts, one per finding
```

Validate with:

```sh
node scripts/audit-ledger.mjs --report
node scripts/audit-ledger.mjs
```
