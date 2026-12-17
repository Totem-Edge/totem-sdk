# Omnia R4 — migration and deployment notice

## Intentional authentication boundary change

Mutating Omnia control-plane methods now require `OMNIA_CONTROL_TOKEN`
(HTTP bearer token or WebSocket handshake credential) even on loopback.
A signing-capable host with no control token now logs a startup warning and
fails closed for those mutations until credentials are configured.

Mutation clients must be upgraded to send credentials; read-only discovery
methods remain available according to `READ_ONLY_METHODS`.

## Compatibility notes

- Legacy six-argument `buildPaymentRequest` callers keep both financial caps via
  the deprecated overload; new callers should pass `PaymentRequestLimits`.
- Recipient-side cross-token invoices can be paired with payer limits through
  `attachPaymentLimits(request, limits)`; conflicting limits reject rather than
  silently replacing invoice terms.
- `maxInputAmount` and `minAmountOut` are now propagated through the host
  `payMultiHop` RPC; malformed limit values reject before routing.
- Axia lease providers no longer advertise `reserveSpecificKeyUse`; callers that
  previously detected capability with `typeof provider.reserveSpecificKeyUse`
  now correctly see the operation as unsupported.
- Personal lease nodes must return a verifiable certificate binding the
  reservation ID, indices, tree, branch, device, purpose, payload hash and
  expiry. Nodes that cannot issue verifiable certificates fail closed.
- Go `PaymentRequest` now includes `maxFee`, `maxInputAmount`, and
  `minAmountOut`; update Go consumers before relying on cross-language parity.

## Existing consumers at risk if not updated

| Consumer | Risk | Action |
|---|---|---|
| Token-free localhost wallet | Mutations stop working | Configure `OMNIA_CONTROL_TOKEN` and update client |
| Existing Omnia automation | Auth failures | Add HTTP/WS credentials |
| Legacy JS router consumer | Silent cap loss | Upgrade to new signature / limits object |
| Output-denominated invoice payer | Execution rejected without input cap | Attach `maxInputAmount` |
| Personal lease node | Certificate verification rejection | Issue binding, signed certificates |
| Axia-backed explicit-index caller | Capability no longer advertised | Use local/lookup-node lease provider |
| Go SDK client | Missing financial limits | Upgrade Go model/builders |

Legacy query-string WebSocket tokens remain supported by the current server
implementation; migration to Authorization/handshake credentials is recommended
for deployments where URLs are logged by intermediaries.
