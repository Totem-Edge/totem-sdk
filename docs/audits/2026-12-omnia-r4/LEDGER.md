# Omnia R4 — consolidated ledger

Audit `2026-12-omnia-r4`, audited commit `8756b13b`.
Contract: [`SCOPE.md`](SCOPE.md). Machine source: [`findings.json`](findings.json).

## Counts

| Severity | Count | | Status | Count |
|---|---:|---|---|---:|
| critical | 0 | | open | 0 |
| high | 3 | | fixed `c670b7a5` | 8 |
| medium | 5 | | | |
| low | 0 | | | |
| **total** | **8** | | | |

Remediation is integrated in `c670b7a5` with regression tests and
mutation-proven invariant rows. Probes pass on the remediated tree.

## Financial correctness

| Id | Sev | Package | Finding | Invariant | Probe |
|---|---|---|---|---|---|
| `AL-01` | high | `@totemsdk/omnia-host` | payMultiHop drops maxInputAmount/minAmountOut/maxFee | `AUTH-16` | `probes/al-01-peer-limits.cjs` |
| `AL-02` | high | `@totemsdk/omnia-router` | complete RouteBinding bypasses original request checks | `AUTH-17` | `probes/al-02-binding-overrides-request.cjs` |
| `AL-03` | high | `@totemsdk/omnia-router` | legacy six-argument request builder loses maxInputAmount | `AUTH-18` | `probes/al-03-six-arg-cap.cjs` |
| `AL-04` | medium | `@totemsdk/omnia-router` | cross-token request builder / payer limit attachment missing | `AUTH-19` | `probes/al-04-cross-token-limits.cjs` |
| `AL-08` | medium | `@totemsdk/omnia-router` | Go PaymentRequest lacks financial limits | `AUTH-20` | `probes/al-08-go-payment-parity.cjs` |

## Signing safety

| Id | Sev | Package | Finding | Invariant | Probe |
|---|---|---|---|---|---|
| `AL-06` | medium | `@totemsdk/wots-lease` | personal lease certificate binding not verified in reservation path | `CONC-18`, `CONC-19` | `probes/al-06-personal-lease-cert.cjs` |
| `AL-07` | medium | `@totemsdk/wots-lease` | Axia providers advertise unsupported explicit-index capability | `WIRING-5` | `probes/al-07-axia-capability.cjs` |

## Authentication assurance

| Id | Sev | Package | Finding | Invariant | Probe |
|---|---|---|---|---|---|
| `AL-05` | medium | `@totemsdk/omnia-host` | read-only getChannelState aliases can mutate channel state | `AUTH-21` | `probes/al-05-get-channel-state-auth.cjs` |
