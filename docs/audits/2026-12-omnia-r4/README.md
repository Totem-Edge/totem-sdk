# Omnia R4 — post-hardening auth, payment-intent, and lease safety

**Status:** remediation integrated in `c670b7a5`; all 8 findings recorded `fixed` with their invariants. Probes pass on the remediated tree.
**Audited commit:** `8756b13b` (`fix(omnia): require auth for all mutating RPCs, expand lease support, bound cross-token input`).
**Contract:** [`SCOPE.md`](SCOPE.md).

## Baseline

The audit reviewed the authentication, payment-intent, and WOTS-lease hardening in
`8756b13b` and confirmed **3 high / 5 medium** findings (no critical). The
findings are reproducible on the audited commit via the probes in `probes/`.

## Result

| Id | Sev | Package | Finding | Invariant | Probe |
|---|---|---|---|---|---|
| `AL-01` | high | `@totemsdk/omnia-host` | payMultiHop drops maxInputAmount/minAmountOut/maxFee | `AUTH-16` | `probes/al-01-peer-limits.cjs` |
| `AL-02` | high | `@totemsdk/omnia-router` | complete RouteBinding bypasses original request checks | `AUTH-17` | `probes/al-02-binding-overrides-request.cjs` |
| `AL-03` | high | `@totemsdk/omnia-router` | legacy six-argument request builder loses maxInputAmount | `AUTH-18` | `probes/al-03-six-arg-cap.cjs` |
| `AL-04` | medium | `@totemsdk/omnia-router` | cross-token request builder / payer limit attachment missing | `AUTH-19` | `probes/al-04-cross-token-limits.cjs` |
| `AL-05` | medium | `@totemsdk/omnia-host` | read-only getChannelState aliases can mutate channel state | `AUTH-21` | `probes/al-05-get-channel-state-auth.cjs` |
| `AL-06` | medium | `@totemsdk/wots-lease` | personal lease certificate binding not verified in reservation path | `CONC-18`, `CONC-19` | `probes/al-06-personal-lease-cert.cjs` |
| `AL-07` | medium | `@totemsdk/wots-lease` | Axia providers advertise unsupported explicit-index capability | `WIRING-5` | `probes/al-07-axia-capability.cjs` |
| `AL-08` | medium | `@totemsdk/omnia-router` | Go PaymentRequest lacks financial limits | `AUTH-20` | `probes/al-08-go-payment-parity.cjs` |

Ten new invariant rows (AUTH-16..AUTH-21, CONC-18..CONC-20, WIRING-5) are
registered in `docs/audit/INVARIANTS.md` with matching mutation entries in
`scripts/invariants.mutations.json`. Every row is `proven` by mutation.
Deployment and compatibility notes are in [`MIGRATION.md`](MIGRATION.md).

Regression coverage maps to the audit checklist:

- `AUTH-01..05`: real HTTP/WS missing/empty/invalid/valid token tests, full
  registered-method/alias classification, unauthenticated getter no side effects.
- `RTR-01..06`: host propagation of all limits and malformed rejection, additive
  binding amount/asset tests, legacy six-arg and cross-token invoice/payer flow,
  negative/boundary checks, Go/TS contract coverage.
- `WOTS-01..06`: concurrent explicit reservations, conflict/restart burn,
  certificate-signer failure, personal-node certificate mismatch/expiry/forgery,
  host and provider capability truthfulness.
- `PARITY-01`: Go PaymentRequest fields/builders and JSON contract tests.

`findings.json` records each finding as `fixed` with its integration commit
(`c670b7a5`) and invariant reference. The probes pass on the remediated tree.
