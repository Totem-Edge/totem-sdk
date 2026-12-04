# Invariant mutation report — Wave 0

`docs/audit/INVARIANTS.md` calls a row `proven` when the cited test fails if the
property is broken. This is the first time that claim has been **observed**
rather than inferred.

Machinery: [`scripts/mutate-invariants.mjs`](../../scripts/mutate-invariants.mjs),
registry [`scripts/invariants.mutations.json`](../../scripts/invariants.mutations.json),
merge helper [`scripts/merge-mutations.mjs`](../../scripts/merge-mutations.mjs).

```sh
npm run audit:mutations          # run every registered mutation
npm run audit:mutations:report   # coverage
npm run audit:mutations:strict   # fail on a paper row or a row without a mutation
```

Each entry is a uniquely-matching source edit plus the test that must go red.
The harness copies the file to `<file>.mutation.bak`, applies the edit, runs the
test with `--testNamePattern`, requires at least one test to have run, then
restores the file and verifies its SHA-256. A leftover backup on startup is
restored and the run aborts, so a killed run cannot leave a mutated tree.

A row may carry `edits: []` instead of a single `file`/`find`/`replace` when the
property is enforced in more than one place; every edit is applied before the
test runs and all are restored afterwards.

## Result

| | Count |
|---|---:|
| `proven` rows | 47 |
| Registered mutations | 47 |
| Red under mutation | **47 / 47** |
| Wall time | ~1m45s |

## What the exercise changed

Four rows needed a change before they could be proven, and the distinction
between "bad mutation" and "paper row" mattered every time.

### Tests that were paper, and the fix

| Row | Problem | Resolution |
|---|---|---|
| `WIRING-1` | The test proved the *store* guard, not the write-path guard: it used `createDurableFactoryStore`, whose `saveFactory` applies the same rule. Removing `persistFactoryTransition`'s guard changed nothing | Added a case with a store that implements only `getFactory`/`saveFactory` and applies no rule of its own |
| `EVIDENCE-5` | The row cited the **positive** path ("activates only a successor that the splice transaction created"). Every mutation that *weakens* lineage still ends in activation, so the test stayed green | Repointed the row at the existing negative case, `rejects a successor that is not an output of the splice transaction` |
| `WIRING-2` | The cited test only inspects the end state, so swapping `persistSuccessor` and `store.clear` left both the journal empty and the channel updated | Repointed at the sibling failure-path test, `keeps the journal when the successor cannot be recorded locally` |
| `CONC-3` | The property is enforced twice (host `submitPay` and `finalizeStateUpdateWithIndices` in `@totemsdk/omnia`), with the same message. Disabling one guard still throws the expected text | Registered a two-edit mutation; the harness applies both before running the test |

### Rows whose guard is redundant (proven at the property level)

These go red, but only when the mutation hits the point shared by every
enforcement layer — not one specific line. Worth knowing when reviewing a
future change to any one of them.

| Row | Enforcement | Registered mutation |
|---|---|---|
| `AUTH-9` | Approval check, then the `authorize` callback the coordination supplies | `reducesLocalBalance = false` (a reduction no longer forces approval) |
| `CONC-6` | Replay-map conflict check and the sequence CAS, both keyed on the canonical digest | collapse `canonicalSettlementDigest` to a constant |
| `EXIT-4` | Three I1 detectors (regex `SIGNEDBY`+state binding, AST `SIGNEDBY`, AST `MULTISIG`) | force the shared `permissionless` opt-out |
| `CONC-3` | Host guard and `finalizeStateUpdateWithIndices` | disable both |

### Notes for review

- `EXIT-5` asserts the emitted script **contains** `VERIFYOUT(... PREVSTATE(128) ...)` rather than evaluating the covenant. Any edit to that line reddens it, not only a weakening one; it over-triggers but is not paper.
- `EVIDENCE-2` inverts the on-chain sequence check and the test still fails on the next guard (the coin also lacks `STATE(102)`), so the sequence half is not independently pinned by this test.
- `EXIT-4` also surfaced a guard limitation: the detector does not verify the mutable-`STATE` binding when a `PREVSTATE` appears elsewhere in the script. That is an R3 T4 question, not a test defect.

## Rule for new rows

A row added by R3 lands with its mutation entry in the same change. A row
without one is `gap`, with the reason — not `proven`.

### Registry shape

```json
{
  "AUTH-9": {
    "file": "packages/omnia-splice/src/coordination.ts",
    "find": "    const reducesLocalBalance = localAfter < localBefore;",
    "replace": "    const reducesLocalBalance = false;",
    "test": "tests/unit/omnia-splice/src/__tests__/coordination.test.ts",
    "config": "tests/jest/omnia-splice.cjs",
    "pattern": "accepts a local balance reduction only when the approval authorises that movement"
  }
}
```

`pattern` is optional; it defaults to the last `describe > it` segment of the
catalog row. `edits: []` replaces `file`/`find`/`replace` for multi-site rows.
