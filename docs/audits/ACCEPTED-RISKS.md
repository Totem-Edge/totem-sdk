# Accepted audit risks

This register records findings that the project deliberately carries instead of
fixing before a round exits. It exists so "accepted" is visible and expires,
rather than becoming a silent `fixed` or an indefinitely `open` row.

## Rules

- Only **medium** and **low** findings may be accepted. A critical or high
  finding blocks round exit; it is fixed or the round does not exit.
- A finding stays `open` in its `findings.json`. Never mark an accepted finding
  `fixed` without a fix and a regression test.
- Every entry names an owner, a justification, a compensating control, and an
  **expiry date**. At expiry the finding returns to the active set or is fixed.
- The expiry must be reviewed at the next release train, even if the finding is
  not otherwise touched.
- Acceptance is not a severity downgrade. The original severity and probe remain
  in the audit record.

## Register

| Finding | Package | Severity | Why accepted | Compensating control | Owner | Accepted | Expires |
|---|---|---|---|---|---|---|---|
| _none_ | | | | | | | |

## Adding an entry

1. Keep the finding `open` in `docs/audits/<round>/findings.json` and keep its
   probe.
2. Add a row above with a concrete expiry (max 6 months is a good default).
3. Name the row in the round's `README.md` exit note.
4. At expiry, either fix it (with an invariant/mutation) or re-accept it with a
   new justification and expiry.
