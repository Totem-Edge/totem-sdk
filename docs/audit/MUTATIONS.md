# Invariant mutation report — Wave 0

`docs/audit/INVARIANTS.md` calls a row `proven` when the cited test fails if the
property is broken. This report is the first time that claim has been
**observed** rather than inferred.

Machinery: [`scripts/mutate-invariants.mjs`](../../scripts/mutate-invariants.mjs),
registry [`scripts/invariants.mutations.json`](../../scripts/invariants.mutations.json).

```sh
node scripts/mutate-invariants.mjs --report    # coverage
node scripts/mutate-invariants.mjs             # run every registered mutation
node scripts/mutate-invariants.mjs --strict    # also fail on any unregistered row
```

Each entry is a uniquely-matching source edit plus the test that must go red.
The harness copies the file to `<file>.mutation.bak`, applies the edit, runs the
test with `--testNamePattern`, requires at least one test to have run, then
restores the file and verifies its SHA-256. A leftover backup on startup is
restored and the run aborts, so a killed run cannot leave a mutated tree.

## Result

| | Count |
|---|---:|
| `proven` rows | 47 |
| Registered mutations | 15 |
| Red under mutation | **15 / 15** |
| Rows without a mutation | 32 |
| Rows that stayed green under their first mutation | 4 |

## What the first pass actually found

Three of the four greens were mistakes in the registry, not in the catalog, and
the distinction matters — a bad mutation looks exactly like a paper row until
you read it.

| Row | First mutation | Why it stayed green |
|---|---|---|
| `CONC-8` | `if (false && plan.newSequence !== …` | Operator precedence: the `\|\|` terms still evaluated. The guard was never disabled |
| `STATE-6` | `buildFactoryCheckpoint` early return | The test drives `assertFactoryCheckpointTransition`, a different function |
| `EXIT-3` | address dropped from the output-comparison key | The test changes the output *count* too, so the length check fired first |

The fourth was real:

### `WIRING-1` — the test used a guarded store, so the write path was unproven

The row claims the guard is wired into the factory write path
(`persistFactoryTransition`), not only into the durable store. The existing test
drove `acceptFactory` with a `createDurableFactoryStore`, whose `saveFactory`
applies the same guard. Removing the write-path guard therefore changed nothing:
the store caught the conflict, and the test passed.

That is exactly the R2 failure mode at one level up — a control that is present
but not the thing being exercised. Fixed by adding a case with a store that
implements only `getFactory`/`saveFactory` and applies no rule of its own:

```
createDurableFactoryStore › R2-FAC-4: the guard is wired into the factory write
path › refuses the conflict before delegating to an unguarded store
```

Under the mutation (guard removed from `persistFactoryTransition`) that test now
writes the conflicting record and fails.

### `AUTH-9` — the line is not what enforces the property

Reverting `approved !== true` to `!approved` leaves the test green: a truthy
non-decision (`{ approved: true }`) slips past the approval check but is still
refused later, with the same error text, because the `authorize` callback the
coordination supplies does not consent. The *property* holds; the specific line
is not load-bearing on its own.

The registered mutation therefore targets the property rather than the line:
`reducesLocalBalance = false`, which lets `autoAccept` cover a reduction. That is
red on both AUTH-9 tests. This is a note for review, not a finding: no value can
move.

## Registered (15)

`AUTH-1`, `AUTH-7`, `AUTH-9`, `STATE-2`, `STATE-6`, `EXIT-3`, `EVIDENCE-8`,
`EVIDENCE-9`, `PORT-1`, `PORT-3`, `CONC-7`, `CONC-8`, `CONC-9`, `CONC-10`,
`WIRING-1`.

## Unregistered (32)

The remainder are mostly the R2 rows whose guard is a few lines deep in a
signing or coordination path. They are not assumed broken; they are simply not
yet observed.

| Theme | Rows |
|---|---|
| EXIT | `EXIT-1`, `EXIT-2`, `EXIT-4`, `EXIT-5` |
| AUTH | `AUTH-2` … `AUTH-6`, `AUTH-8` |
| STATE | `STATE-1`, `STATE-3`, `STATE-4`, `STATE-5`, `STATE-7`, `STATE-8` |
| EVIDENCE | `EVIDENCE-1` … `EVIDENCE-7` |
| PORT | `PORT-2`, `PORT-4` |
| CONC | `CONC-1` … `CONC-6` |
| WIRING | `WIRING-2` |

`node scripts/mutate-invariants.mjs --strict` exits 1 until this list is empty,
by design. CI runs neither until Wave 0 closes; the scope contract
([`docs/audits/2026-12-omnia-r3/SCOPE.md`](../audits/2026-12-omnia-r3/SCOPE.md) §2)
says so.

## Rule for new rows

A row added by R3 lands with its mutation entry in the same change. A row
without one is `gap`, with the reason — not `proven`.
