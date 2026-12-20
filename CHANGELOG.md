# Changelog

All notable changes to the Totem SDK will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed — Omnia R4 and hardening release train (2026-12-20)

- **Omnia R4 security remediation:** `omnia-host@0.18.0` enforces
  control-plane authentication for mutating RPCs (including `getChannelState`)
  and propagates payer financial limits through `payMultiHop`;
  `omnia-router@0.9.1` keeps `RouteBinding` additive, preserves legacy
  payment-request caps, adds payer limit attachment and Go payment-request
  parity; `wots-lease@1.1.2` verifies personal-lease certificate binding and
  removes unsupported Axia explicit-index capability; `lookup-node@0.4.3`
  binds issued certificates to reservation fields; `omnia-pool@0.9.1` binds
  withdrawal payouts and approvals to the position owner and pool operator.
- **Invariant hardening:** `agent-policy@0.7.1` enforces mandate usage limits
  atomically across memory and SQLite stores; `act-core@0.7.0` enforces durable
  operation ownership and transition invariants; `edge@1.8.0` supplies trusted
  execution context bound to the reservation.
- **Multi-output funding:** `tx-builder@0.5.0` adds multi-recipient and
  multi-token `buildFundedPayment`.
- **Release metadata:** `governance@0.3.1`, `pubsub-transport@0.2.2`,
  `stream-transport@0.2.3` carry documentation and package metadata updates.
- **Dependency-range carriers:** `act-core`'s 0.x minor bump requires
  `edge-ros2@0.3.2`, `act-training@0.1.2`, `edge-ocpp@0.2.2` and
  `edge-mavlink@0.2.2`; `omnia-router`'s bump requires `connect@3.3.6` and
  `omnia-relay@0.13.2`; `tx-builder`'s bump requires `omnia@3.0.0-rc.4`,
  `omnia-factory@0.11.3`, `omnia-splice@0.5.3`, `recursive-mast@0.4.2`,
  `statechain@0.3.5`, `vtxo@0.12.3` and `proof-anchor@0.1.1`.
- **Omnia RC dependency range:** `connect@3.3.6`, `omnia-factory@0.11.3`,
  `omnia-host@0.18.0`, `omnia-pool@0.9.1`, `omnia-relay@0.13.2`,
  `omnia-router@0.9.1` and `omnia-splice@0.5.3` constrain `@totemsdk/omnia` to
  `>=3.0.0-rc.4 <3.0.0` so installs resolve the RC line instead of the older
  published `3.0.0`, which lacks the R4/R5 exports and fixes.
- **R5 capital-safety fixes:** `omnia@3.0.0-rc.4`, `omnia-host@0.18.0`,
  `omnia-relay@0.13.2` and `omnia-lsp-provider@0.2.2` include the R5 fixes:
  live-funding channel usability, explicit LSP funding authorization,
  typed LSP publish outcomes, pending-opening crash recovery, unilateral
  close for sequence-0/already-advanced channels, and live successor coin
  reporting in the watchtower.
- Also includes the pending Beta releases `entity@0.2.1` and
  `experience@0.4.1`.

### Changed — Experience and Entity promoted to Beta (2026-12-12)

- `@totemsdk/experience@0.4.1` is **Beta**. Adds
  `createExperienceSession` (session identity + clock-domain validation),
  explicit `disclosed`/`pseudonymous`/`none` actor-disclosure invariants with a
  `pseudonym` ActorRef namespace, and a durable filesystem-journal
  seal/restart/verify conformance test. The Episode environment/control-origin
  correspondence from RFC-047 Amendment D remains enforced.
- `@totemsdk/entity@0.2.1` is **Beta**. Adds duplicate-authority-grant
  contradiction handling, valid-manifest-binding coverage, disclosure-level
  coverage, and documents the local-source/verified-grant boundaries.
- Both packages remain outside the production support surface; API may change
  before RC. No custody or on-chain value.

### Changed — 2026-12-11 release train

- **Mandate enforcement (P0/P1):** `agent-policy@0.7.0` now derives mandate
  usage from verified spend effects, enforces `maxTotal`, and keeps in-memory
  and SQLite mandate rows in parity after commit/abort/expiry/reconciliation.
  `authority@1.1.0` accepts an authoritative usage delta from the policy.
  `settle-actual` fails closed when a reserved amount is unmetered.
- **Experience provenance (P0):** `experience@0.4.0` derives Episode
  `environment`/`controlOrigin` from covered records, rejects inconsistent
  seals, and fails verification with classification-mismatch reasons
  (RFC-047 Amendment D).
- **RFC-068 onion routing:** `omnia-router@0.8.0` adds the classical onion
  codec, blinded receiving paths and authenticated failure packets;
  `omnia-relay@0.13.0` forwards onion layers. Classical profile only — not
  post-quantum confidential, traffic-analysis resistant or anonymous.
- **R3 audit remediation:** `omnia@3.0.0-rc.3`, `omnia-host@0.17.1`,
  `proof-anchor@0.1.0`, `proofgraph@1.1.3`, `chain-provider@0.6.1`,
  `vtxo@0.12.2`, `liquidity-bond@0.5.2`, `omnia-pool@0.8.2`,
  `omnia-lsp@0.2.1`, `omnia-lsp-provider@0.2.1`, `claim@0.1.1`,
  `core@1.8.1`, `minima-rpc@0.5.2`, `tx-builder@0.4.2` and the remaining
  family patches carry the closed R3 findings and their regression tests.
- **Dependency-range carriers:** `act-core@0.6.2`, `connect@3.3.4`,
  `edge@1.7.2`, `edge-ros2@0.3.1` are republished so their published ranges
  accept `agent-policy@0.7.0`, `omnia@3.0.0-rc.3` and `omnia-router@0.8.0`.
- **Edge/integration line:** `edge-ble@0.4.0`, `edge-mesh@0.2.1`,
  `eefi@0.4.0`, `storage@0.4.1`, `intelligence@0.3.1`, `qvac@0.3.2`,
  `recursive-mast@0.4.1`, `p2p-hub@0.1.2`, plus the pending
  `act-training@0.1.1`, `edge-ocpp@0.2.1` and `edge-mavlink@0.2.1` tags.
- **Breaking note:** the mandate amount enforcement and Episode provenance
  verification change authorisation/verification outcomes. Pre-release; no
  compatibility or migration shims.

### Changed — family re-release for the current dependency lines (2026-12-06)

31 packages are republished as patch releases so their published dependency
ranges accept the current family: `storage@0.4.0`, `chain-provider@0.6.0`,
`txpow@2.0.0`, `agent-policy@0.6.0`, `intelligence@0.3.0` and
`omnia@3.0.0-rc.2`. The published tarballs still pointed at the previous
lines, which made a whole-family install ERESOLVE. No runtime code changes;
releases ship in five dependency levels.

### Fixed — `@totemsdk/connect` family peer range (3.3.3)

- Republished with the current `@totemsdk/agent-policy` peer range (`^0.6.0`).
  The 3.3.0 tarball declared `^0.5.1`, so installing the whole family resolved
  `agent-policy@0.6.0` for `@totemsdk/edge` and ERESOLVEd against `connect`.
  No runtime code change.

### Fixed — `@totemsdk/connect` typed channel identity (3.3.0)

- `omniaOpenChannel(origin, params)` now types the provider channel identity
  fields the extension has accepted since the LSP work: required
  `remotePublicKeyDigest`, plus optional `remoteAddressIndex`,
  `remoteSettlementAddress` and `remoteTransportPubkey`. The published 3.2.0
  was built before those fields landed in `src`, so typed consumers had to
  bypass the helper with a raw provider request. Callers of the typed helper
  must now pass `remotePublicKeyDigest`.

### Added — `@totemsdk/claim`

- New `@totemsdk/claim` package: payload-agnostic `ClaimEnvelope`, the
  `ClaimPolicy` union (`single`, `threshold`, `conditional`, `dvp`, `delegated`,
  `rotation`, `vesting`, `recovery`, `collateral`), `evaluateClaim`,
  `computeVestingSchedule` and the canonical envelope hash.
- `@totemsdk/vtxo` (formerly `@totemsdk/omnia-vtxo`) re-exports the generic
  policy types for compatibility; VTXO binding and the canonical VTXO preimage
  remain in the VTXO package.

### Changed — VTXO package rename and dependency split

- `@totemsdk/omnia-vtxo` is renamed to **`@totemsdk/vtxo`**. This is a pre-release
  breaking rename; no alias package is published.
- Transaction-draft, witness and digest primitives moved from `@totemsdk/omnia`
  into `@totemsdk/tx-builder`. `@totemsdk/vtxo` now depends on `tx-builder`
  directly and no longer depends on the eltoo channel package, `agent-policy`,
  `kissvm`, `lookup-protocol` or `stream-transport`.
- First-party consumers (`omnia-host`, `omnia-pool`) and the SDK docs site use
  the new package name. Historical RFCs and audit records are unchanged.
- Protocol domain separators were renamed from `totemsdk/omnia-vtxo/...` to
  `totemsdk/vtxo/...`, and the operator storage namespace from `omnia-vtxo:<poolId>`
  to `vtxo:<poolId>`. This is a pre-release break: VTXO ids, receipts, commitments
  and persisted operator state from 0.9.x are not compatible with 0.10.0.

### Fixed — Omnia audit remediation (unreleased)

The 30 findings of the 25 November 2026 Omnia audit are closed. Every package
below passes `verify-findings-gate.mjs` at `--min-severity high`.

**Breaking changes**

- `@totemsdk/omnia` 4.0.0 — `buildHtlcFulfillmentReceipt` and
  `verifyHtlcFulfillmentReceipt` take the authenticated `{ previous, next }`
  state pair, derive the amount from the balance delta, and bind both state
  commitments. Fulfilment is refused from `timeoutBlock` onwards (the refund
  owns the boundary), matching the deployed program.
- `@totemsdk/vtxo` 0.10.0 — `createExitDraft(vtxo, store, now?)` is async
  and store-backed, reserving the receipt atomically and returning the original
  draft on a repeat. `markExited` requires chain evidence or an explicit
  `trusted: true`; `markExitBroadcast` / `markExitConfirmed` / `markExitSettled`
  add the staged exit lifecycle.
- `@totemsdk/omnia-splice` 0.4.0 — successor observation proves the coin is an
  output of the splice and that the splice spent the predecessor. A chain
  adapter without `getTransaction` cannot activate a splice. `finalizeSplice`
  gains `persistSuccessor` and clears the journal only after persistence.
- `@totemsdk/omnia-factory` 0.9.0 — a factory without checkpoint enforcement
  requires `allowUnenforceableAllocations: true`; `allocationEnforcement`
  records the capability level.
- `@totemsdk/omnia-router` 0.6.0 — `RouterFeeProof` carries `authenticated` plus
  the transition commitments; the descriptive builder is explicitly not
  settlement evidence. Route validation is bound to the payment request.
- `@totemsdk/omnia-lsp` / `@totemsdk/omnia-lsp-provider` 0.2.0 — quotes carry a
  signed `feeBasis` priced on total channel value; `verifyOpenQuote` verifies
  the recomputed terms hash and signature; `openQuote` requires a verifier and
  the authenticated consumer and reserves provider capacity through a ledger.
- `@totemsdk/chain-provider` 0.5.0 — optional `getTransaction(txpowid)` on
  `ChainStateProvider`, implemented by the node and Axia providers.

**Compatible changes**

- `@totemsdk/omnia-host` 0.16.0 — operation replay invokes the verifier on the
  store; observability failures can no longer strand or misreport an operation;
  an ambiguous side effect records `unknown` and `reconcileOperation` resolves
  it; the pay path binds the route to payer and recipient.
- `@totemsdk/omnia-relay` 0.11.0 — forwarding admission is one atomic
  reservation; cross-token forwarding requires an authenticated swap quote; an
  undelivered outgoing proposal is journaled with a deterministic message id and
  retransmitted without re-signing.
- `@totemsdk/omnia-pool` 0.7.0 — payouts resolve the authoritative position and
  intent, bind the transition to the consumed registry revision, reconcile
  residual allocations instead of resetting them, and require receipt
  consumption with successor receipts on partial withdrawals.

### Fixed — `@totemsdk/minima-rpc` single command schema (unreleased)

Removed every hand-written switch arm from `buildCommandString`. Commands that
had diverged from the generated node schema — `balance`, `history`, `coins`,
`tokens`, `burn`, `newaddress`, `webhooks`, `txnpost`, `txnsign`, `txnimport`,
`txnexport`, `txninput`, `txnscript`, `txnclear`, `coincheck`, `sendsign` and
the send family — now use the same schema path as everything else. Unknown
commands retain the validated passthrough. Divergence is no longer possible by
construction.

The generator now:
- skips parenthetical help prose (`newaddress` no longer invents a
  `"not a default change address"` parameter), while retaining single-identifier
  params whose colon the reference omits (`(address)`, `(action)`);
- carries overrides matching C++ `getValidParams()` for parameters the manifest
  summary omits — `balance`, `coins`, `history`, `webhooks`, `txnexport`,
  `txnsign`, `txnaddamount`, `send`, `sendnosign`, `sendfrom` and `sendsign`.

This also removes invalid passthroughs (`history address:`, `burn last:`,
`coincheck coinid:`, `txnpost data:`, `txnsign txndata:`). `burn()` now takes no
arguments, `coinCheck()` takes the CoinProof `data` payload the node expects,
`HistoryQuery.address` is gone (the node has no address filter), and the Pear
starter's history lookup fails explicitly instead of returning unscoped
history. `BalanceQuery` and `CoinsQuery` expose the full node parameter set;
`TxnInputParams` gains `coindata`/`scriptmmr`, and `TxnScriptParams` gains
`auto` with an object-valued `scripts` map.

### Added — Omnia LSP packages (unreleased)

`@totemsdk/omnia-lsp` 0.1.0 and `@totemsdk/omnia-lsp-provider` 0.1.0 add signed
provider manifests, open quotes, deterministic provider ranking, provider
admission policy and an `omnia-host` adapter. The wallet-side funding-witness
builder, Axia funding-proof provider, opt-in Axia lease adapter and provider
funding auto-selection are included. See RFC-081.

### Added — PWA stateful sends (unreleased)

`totem-pwa-wallet` can now store state variables on a send's recipient output
and transaction state on the transaction itself. The send UI exposes an
advanced JSON state editor; `TOTEM_SEND_TRANSACTION` approval URLs carry
`state`, `storeState` and `transactionState`; and token creation accepts an
initial `state` array for the token-create output. `buildTxnRow.ts` serializes
state via the new pinned `stateSerialization.ts` (Java
`StateVariable.writeDataStream` layout), and the input CoinProof parser now
handles all four state types (hex, number, string, bool).

### Fixed — `@totemsdk/minima-rpc` stateful `send` (unreleased)

`send()` and `runCommand('send', …)` now share one generated-schema path. The
typed wrapper previously had its own switch arm that serialized only
`address`, `amount`, `tokenid`, `burn` and `split`, silently dropping `state`
and never accepting `storestate`. The arm is removed, `SendParams` exposes both
fields, and the generator now carries `storestate` and treats `Mx..|0x..`
placeholder unions as strings rather than enums. The same treatment removes the
divergent `sendfrom` and `sendnosign` arms: `sendfrom` now carries `state` and
`privatekey`, and both serialize object/array values as JSON instead of
`String(value)`. The Pear starter payment port now calls `send()` with the
node's `{"port":"value"}` state shape instead of an array the node discarded.

### Fixed — `@totemsdk/connect` peer range (unreleased)

`@totemsdk/chain-provider` 0.4.0 reverses the 0.3.3 unit contract, so the
published `@totemsdk/connect` 3.1.3 peer (`^0.3.2`) no longer matches it and a
flat family install fails ERESOLVE. `connect` 3.1.4 republishes with the
current workspace peer ranges (`chain-provider ^0.4.0`, Omnia 3.x).

### Fixed — splice recovery, watchtower actions, factory scope (unreleased)

- **`@totemsdk/omnia-splice` (OMN-014):** recovery binds each pending splice to
  its own expected successor (address, token, amount), refuses to let two
  splices claim the same coin, rejects a successor that is not the coin recorded
  for the splice, and persists the observed coin while unconfirmed.
- **`@totemsdk/omnia-host` watchtower (OMN-015):** a unilateral close is
  contested by broadcasting the latest signed close package (funding-coin and
  script proofs) with `startUnilateralClose`, recording the contest window; an
  expiring HTLC is timed out with `timeoutHTLC`, persisted and propagated to the
  counterparty. A failed action leaves the finding unprocessed instead of
  pretending it was handled.
- **`@totemsdk/omnia-host` factory scope (OMN-027):** factory openings now
  refuse anything but two distinct participants with an explicit error. The host
  coordinates with exactly one remote peer; it no longer advertises N-party
  coordination it cannot perform. Library builders remain N-capable.

### Fixed — peer finalization (OMN-001, unreleased)

The host no longer stores peer-supplied objects after identity checks. Every
finalization message is rebuilt from local state and the values this host
signed:

- **`FACTORY_FINALIZED`** may only fill funding references. On an active factory
  the sequence, state log, allocations and virtual-channel set must match the
  local copy exactly; on an opening, every supplied signature is verified,
  unknown parties are rejected, and an existing signature cannot be removed or
  altered. The stored object is rebuilt from the local factory, never taken from
  the message.
- **`VC_FINALIZED`** rebuilds the successor factory from the local factory plus
  the allocation set this host co-signed (`vcAcceptances.expected`), rather than
  writing `payload.factory`. The opened channel is validated against the signed
  balances, total, token and parties.
- **`SPLICE_FINALIZED`** rebuilds the channel from the local channel plus the
  locally signed totals and split. A peer cannot smuggle in a different
  `latestState` or state history.
- **`FACTORY_CLOSE_FINALIZED`** must carry the settlement transaction this host
  signed (compared by hash), and when a chain adapter is present the factory
  coin must be observed **spent** before the factory is marked closed.

Tests: `tests/unit/omnia-factory/src/__tests__/finalization-guard.test.ts` and
`tests/unit/omnia-host/src/__tests__/peer-guards.test.ts`.

### Changed — factory settlement (unreleased)

- **`@totemsdk/omnia-factory` 0.8.0 / `@totemsdk/omnia-host` 0.15.0:** new
  factories fund the **output-enforced full-distribution** branch of the
  factory covenant by default. One participant can settle the whole factory in
  a single transaction; every payout amount is read from the spent coin
  (`PREVSTATE`), and the covenant pins the output count, each destination, each
  amount and the token. N-of-N signatures are no longer what authorizes the
  payout set.
- `settlement: "per-party"` (factory RPC and `buildFactoryOpening`/
  `createFactory`) opts out to the smaller covenant. `enforceCheckpoints: true`
  pins allocation changes to a checkpoint transaction.
- A zero committed share is **rejected** for distribution: the covenant requires
  a non-zero output per participant and Minima rejects zero-value outputs.
  Rebalance with a checkpoint or use the per-party escape instead. Per-party
  escape already skips zero shares.
- Open virtual-channel reserves still block full distribution (they must be
  settled to separately enforceable outputs first), and only the latest
  **confirmed** allocation is enforceable; never-committed off-chain states need
  the contest protocol.
- **Checkpoint enforcement is the default (OMN-058).** The cooperative branch
  only accepts a checkpoint transaction (same script, same value, sequence + 1),
  so the on-chain shares cannot drift from the committed allocation. Virtual
  channel opens/closes and `reallocate()` are therefore refused on a
  checkpointed factory until the change is committed as a checkpoint. Both
  escape branches already read `PREVSTATE`, so they now always pay the latest
  committed split. `enforceCheckpoints: false` is an explicit opt-out for
  factories that will not rely on unilateral exits.
- Pre-release: there is no migration path. Factories created before this change
  are test artifacts; recreate them to pick up the funded distribution branch.

### Fixed — `@totemsdk/mcp-server` (unreleased)

Filtering and package references now resolve instead of dead-ending:

- `list-packages`/`search-packages` domain filters match case-insensitively and partially (`edge` → `edge-computing`) and accept multiple comma-separated domains. The previous exact, case-sensitive comparison made the documented `domain: "edge"` example return nothing.
- Package-scoped tools (`dependency-graph`, `list-exports`, `package-stats`, `validate-import`, `read-source`, `inspect-contract`) accept bare names (`core`), any casing and the `name@version` form that `list-packages` prints. `read-source` previously accepted bare names by accident while the others rejected them.
- Unknown domains, package references and export filters now return actionable messages with known domains, nearest package names and the criteria that were applied.
- `list-exports` no longer claims a package has no exports when only its `filter` matched nothing; unknown `kind` values are rejected explicitly.
- `search-packages` no longer reports a false empty result for `limit: 0`.
- A malformed argument can no longer surface as a protocol-level internal error. `list-packages {filter: 123}`, `scaffold-app {plan: {}}` and `read-source {path: "."}` previously threw (`toLowerCase is not a function`, `directDependencies is not iterable`, `EISDIR`); every tool call is now wrapped and returns an actionable `isError` result.
- `read-source` accepts `./` and `src/`-prefixed paths (previously `src/treekey.ts` became `src/src/treekey.ts`) and distinguishes a missing file from a package that ships no source.
- `scaffold-package` normalizes the `@totemsdk/` scope, rejects invalid package names and refuses to scaffold over an existing package. `scaffold-adapter` rejects protocols that would produce invalid TypeScript identifiers, and now emits a `package.json` using its `name` argument (which was previously ignored).
- `scaffold-package` and `scaffold-adapter` are documented as SDK contributor tools and refuse to run from the published bundle, where they would produce `@totemsdk/*` packages a consumer cannot publish.
- `SdkIndex.source` now describes how an index is served (`monorepo` | `bundled`); the provenance of a shipped bundle moves to `generatedFrom`. `totemsdk://index` and contract `origin` report both.
- Prompts now resolve bare package names, name the missing argument, and `new-edge-adapter` lists the 17 real adapter packages (it filtered on an `edge/protocols` domain that no longer exists, so it always reported zero references).
- `inspect-contract` populates `suggestions` for a near-miss symbol (it was always empty), and resources resolve `by-domain/edge`, bare package names and symbols case-insensitively.

### Released 2026-11-18 — amount-unit train

Nine packages carry the corrected Minima amount contract (CAN-024/CAN-025).
This is a wire- and state-format break: Omnia 3.0.0 supersedes 2.x.

| Package | Version | Change |
|---|---|---|
| `@totemsdk/core` | 1.6.0 | `amountToAtoms` / `atomsToAmount` / `unscaledToAmount` / `coinAmountAtoms` |
| `@totemsdk/chain-provider` | 0.4.0 | every provider returns node-native decimal amounts; `Coin.amount` contract documented |
| `@totemsdk/kissvm` | 1.4.1 | `TxContext` amounts accept decimal text or a number (no `Number()` truncation) |
| `@totemsdk/omnia` | 3.0.0 | atoms + `MiniNumber(scale 44)` coin amounts; scale-44 value state ports bound in the state commitment; Rust/WASM mirror uses arbitrary-precision integers |
| `@totemsdk/omnia-host` | 0.14.0 | JSON-RPC takes and returns decimal amounts for channels, splice, factory, pool, VTXO and routes |
| `@totemsdk/liquidity-bond` | 0.4.0 | pool funding verification passes decimal `claimedAmount`; verifier-backed settled-payout ledger for fee claims |
| `@totemsdk/statechain` | 0.3.3 | provider coin amount converted to atoms at the boundary |
| `@totemsdk/omnia-splice` | 0.3.4 | successor amount match in atoms |
| `@totemsdk/omnia-vtxo` | 0.9.0 | append-only pool membership root, transfer-bound exit entitlements, vesting enforcement, cryptographic claim proof, anchored verification |
| `@totemsdk/omnia-pool` | 0.6.0 | payout finality requires a verifier; fee records are verified and claims consume settled payouts |
| `@totemsdk/omnia-relay` | 0.8.0 | durable backward-preimage duty across restart recovery |
| `@totemsdk/tx-builder` | 0.3.4 | fractional MINIMA amounts parse correctly in conservation checks |
| `@totemsdk/edge-adapters` | 0.4.2 | liquidity and L2 payment amounts parse MINIMA at 44 decimals; declares the core dependency |
| `@totemsdk/server` | 1.0.6 | sendTransaction parses amounts at MiniNumber precision (44dp), not 8 |
| `@totemsdk/realtime` | 0.2.4 | lookup portfolio balances parse MINIMA at 44 decimals |
| `@totemsdk/agent-policy` | 0.5.1 | mandate spend accounting uses 44-decimal amounts |
| `@totemsdk/tx-builder` | 0.3.5 | MINIMA precision is imported from core, not redeclared |
| `@totemsdk/omnia-vtxo` | 0.8.2 | pool funding amount compared exactly |

Compatibility impact: `@totemsdk/omnia` 3.0.0 changes the signed state and
transaction encoding. Coin amounts are written as
`MiniNumber(unscaled = atoms, scale = 44)`, value-bearing program state ports use
the same scale, and the scale is included in the state commitment. Signed
states, close packages and transactions produced by 2.x are not compatible;
there is no migration because the SDK has no production users yet.
`@totemsdk/omnia-host` 0.14.0 changes every JSON-RPC amount from integer atoms to
decimal MINIMA/token text, in both requests and responses.
`@totemsdk/chain-provider` 0.4.0 reverses the 0.3.3 RPC-only normalisation so all
providers share the node's unit. `@totemsdk/omnia-pool` 0.6.0 requires a
settlement verifier to settle a payout and a fee verifier to earn fees;
`@totemsdk/omnia-vtxo` 0.9.0 requires an anchored membership proof and a claim
signature verifier; `@totemsdk/omnia-host` now fails closed when those verifiers
are not configured.

#### Fixed

- **One amount contract, end to end.** Minima has exactly one amount type,
  `MiniNumber`. JSON reports it as decimal MINIMA text (`"0.2"`); the binary
  transaction form is `(unscaled, scale)` with value = `unscaled x 10^-scale`.
  `chain-provider` now returns the node's decimal text unchanged from every
  provider (no per-provider unit switch); `amountToAtoms()` in `@totemsdk/core`
  converts once where integer maths is required (1 MINIMA = 10^44 atoms).
  `@totemsdk/omnia` keeps channel/HTLC/funding maths in atoms and serializes
  every coin amount as `MiniNumber(unscaled = atoms, scale = 44)`. Value-bearing
  program state ports (HTLC locked amount, vault value, treasury cap/spent,
  membership pool, asset balances, meter unit price/payment) are also written
  with scale 44, so scripts can compare `STATE(port)` to `AMOUNT`; the scale is
  bound into the signed state commitment. `@totemsdk/omnia-host`'s JSON-RPC now
  takes and returns decimal MINIMA/token text for every amount, converting once
  at the boundary. The previous code of writing atom values with scale 0
  encoded an amount 10^44 times too large, which the node rejects as an invalid
  Minima amount, and normalising only the RPC provider split the unit contract
  across providers and packages. `liquidity-bond` now hands the chain verifier
  a decimal `claimedAmount` instead of an atom integer, which made every
  non-zero pool deposit fail the amount gate.

  (CAN-024: scale-0 atom encoding; CAN-025: pool `claimedAmount` double
  conversion.) The same train closes the release-blocking audit findings
  CAN-004/006/007/010/011/013/014/018/019/020 and OMN-002/003/004/005/006/007/008/010.

### Released 2026-11-17 — SDK train

Twenty packages are released together so the factory/approval hardening and the
audit fixes (CAN-008..CAN-017) reach npm. All are `rc` or below except `core` and
`core-wasm` (`v1`), so they publish to `next`/`alpha`, not `latest`.

| Package | Version | Change |
|---|---|---|
| `@totemsdk/core` | 1.5.0 | new `buildHTLCScript`; time-bounded HTLC claim branch; canonical contract addresses |
| `@totemsdk/core-wasm` | 1.0.6 | reproducible, digest-pinned WASM artifacts |
| `@totemsdk/kissvm` | 1.4.0 | HTLC/channel VM templates; `act-core` rename (export surface unchanged) |
| `@totemsdk/chain-provider` | 0.3.3 | decimal-MINIMA → atom normalisation at the adapter boundary; lookup identity/ticket fixes |
| `@totemsdk/manifest` | 2.2.0 | `computeManifestContentId`; proofs bind to manifest content, not just version |
| `@totemsdk/tx-builder` | 0.3.3 | audit fixes (CAN-008..CAN-017) |
| `@totemsdk/wots-lease` | 1.0.3 | signature/key-state binding fix |
| `@totemsdk/omnia` | 2.4.4 | funding-change owner guard; remaining audit fixes |
| `@totemsdk/omnia-factory` | 0.7.2 | one plan/one id, proposal-first opening, finalized-transition verification |
| `@totemsdk/omnia-host` | 0.13.6 | factory protocol unification; default-deny peer signing authorization |
| `@totemsdk/omnia-pool` | 0.5.5 | signing/settlement fixes |
| `@totemsdk/omnia-relay` | 0.7.2 | durable forwarding audit fixes |
| `@totemsdk/omnia-router` | 0.4.2 | signature/proposal binding audit fixes |
| `@totemsdk/omnia-splice` | 0.3.3 | splice confirmation and ambiguous-successor fixes |
| `@totemsdk/realtime` | 0.2.3 | portfolio normalisation/stream fixes |
| `@totemsdk/server` | 1.0.5 | `getBalance` uses the canonical `/v1/portfolio` endpoint |
| `@totemsdk/qvac` | 0.2.1 | vendored SDK type surface is a real module |
| `@totemsdk/edge-ble` | 0.3.0 | `BleMeshLink` over `BleTransportPort` |
| `@totemsdk/edge-mesh` | 0.2.0 | typed errors, framing fuzz, integration evidence |
| `@totemsdk/edge-can` | 0.3.1 | sidecar `read(2)`/`sockaddr_can` fixes |

Compatibility impact: `@totemsdk/core` 1.5.0 changes the HTLC locking script and
the contract-address derivation for a given parameter set (security fix). HTLC
coins funded with 1.4.x scripts must be spent with 1.4.x; new HTLCs should use
1.5.0. `@totemsdk/omnia-host` 0.13.6 rejects peer-initiated factory signing by
default; configure `OMNIA_FACTORY_AUTO_APPROVE*` or the authorizer port to opt in.

### Added

- **`@totemsdk/tx-builder` 0.3.0:** local `buildTransaction`, full witness assembly
  (`serializeWitness` / `serializeForTxnImport`), `buildScriptProof` /
  `scriptAddress`, HTLC funding/claim/refund builders, coin-provider adapters,
  `buildFundedPayment` fee/change selection, signer/WOTS-lease helpers,
  TxPoW mining (`mineTransaction` / `mineAndSubmitTxPoW`), dry-run/submit
  helpers, and a raw node command transport that preserves KISSVM script spaces.
  The extension now delegates build/witness/import to tx-builder.
- **RFC-054 Gate 0 proof scripts:** `npm run test:swap:vm` runs the on-chain HTLC
  claim/refund cases and `npm run test:channel:vm` runs the Eltoo channel
  update/settlement cases, each through the Rust/WASM KISSVM and the TypeScript
  evaluator with real TreeKey signatures, requiring both to agree. The HTLC gate
  includes a negative control proving the legacy template accepted a claim after
  the timeout.

### Changed

- **`@totemsdk/omnia` API:** `fulfillHTLC` now requires a `ChainStateProvider` (it
  refuses to fulfil an expired HTLC); `replaceUnilateralCloseState` is async and
  takes a chain provider plus broadcast proofs; `buildHtlcFulfillmentReceipt` takes
  the signed state and `verifyHtlcFulfillmentReceipt` was added. The omnia relay and
  pool ports pass the provider through, and the host injects it.

### Fixed

- **`@totemsdk/core` contract addresses:** `HTLCHelper` and the other contract
  helpers no longer use the legacy `SHA3(uppercase(script))` address hash. They
  now use the canonical single-leaf MMR `computeScriptAddress`, matching the
  node's `Address(script)` so funded HTLC coins can be claimed.
- **`@totemsdk/omnia` HTLC semantics:** `addHTLC` binds the HTLC to the channel
  counterparty and validates direction, hashlock, timeout and token-scale
  divisibility. `fulfillHTLC` rejects a fulfil after the timeout (chain tip) and
  accepts either preimage form. HTLC claim descriptors store the preimage as a
  `hex` state value. Fulfilment receipts are bound to a signed state and verified
  against the recipient's signature instead of being an unauthenticated self-hash.
- **`@totemsdk/omnia` encoding/accounting:** commitments sort by UTF-16 code units
  (not ICU-dependent `localeCompare`); `getStateBool` parses representations
  explicitly; settlement requires the exact participant balance set and rejects
  negative balances; capacity counts two WOTS leaves per state and the receipt no
  longer clamps; close-package/settlement witnesses follow `MULTISIG` key order;
  a counterparty close package is kept when the local partial state has none.
- **`@totemsdk/omnia` Rust mirror parity:** canonical Minima transaction
  serialisation, the signed digest, state-commitment v2, close-package
  verification and WOTS tree-signature verification are ported to Rust and
  cross-checked against TypeScript. `verify_state_wasm` and
  `validate_complete_channel_state_wasm` are re-enabled over the serialized JSON
  form, and `verifyStateWithRustMirror()` exposes the mirror with a fail-closed
  fallback. Malformed amounts fail closed, `pending_htlc_delta` may be negative,
  the preimage check hex-decodes, and the recovery allowlist covers all eight
  programs.

- **`@totemsdk/omnia` chain truth:** confirmation depth uses the coin's `created`
  block instead of `mmrentry` (an MMR index), and a missing/invalid height counts
  as unconfirmed rather than height 0. `confirmUpdateBroadcast` records
  `onChainSequence`/`latestCoinId` only from a coin that carries the latest signed
  state's sequence and port-102 commitment.
- **`@totemsdk/omnia` unilateral close lifecycle:** finalisation requires the close
  package to belong to the latest signed state, re-verifies it, and broadcasts the
  verified settlement bytes; the contest window uses the channel's own
  `contestDelayBlocks`, and `recordUnilateralUpdateCoin` restarts it from the update
  output's real inclusion height. Finalisation refuses to run until that coin is
  recorded. `replaceUnilateralCloseState` is now async, verifies the newer package,
  rebroadcasts its update and restarts the contest window.
- **`@totemsdk/omnia` state authentication:** the signed payload now covers the
  carried `stateVariables` and `transactionHex` — `verifyStateSignature` rebuilds
  the update transaction and rejects any state whose copies do not match.
  `attachCounterpartySignature` validates the entire merged state (sequence,
  conservation, port-102 commitment, program hooks, partial close package, every
  present signature) instead of only the counterparty signature.
- **`@totemsdk/omnia` signing guards:** `signState` enforces the sequence/double-sign
  watermark itself, so the peer co-sign path is guarded like `updateState`. The
  watermark is sealed on the first produced signature and can no longer be released
  into a different payload at the same sequence. Guards moved to `guards.ts` to
  avoid an import cycle.
- **`@totemsdk/omnia` settlement signing boundary:** `signSettlementRequest` no
  longer signs counterparty-supplied bytes. The settlement draft is rebuilt from
  channel state, and the supplied transaction, digest, sequence and addresses must
  match it before anything is signed. `proposeSettlement` verifies supplied local
  and counterparty signatures before they can enter the broadcast witness.
- **`@totemsdk/omnia` settlement addresses:** settlement outputs use the channel's
  agreed `settlementAddress`, or the address derived from the party key
  (`wotsAddressData`), never the raw public-key digest — which is a `SIGNEDBY`
  identity and burned funds on unilateral close. Peer-supplied address overrides are
  rejected.
- **`@totemsdk/omnia` channel open:** `acceptChannel` rejects a counterparty contest
  delay below the 256-block floor (explicit opt-in for test/dev) and binds the
  funding coin and `fundingAddress` to the eltoo script address.
- **`@totemsdk/omnia` eltoo script builder:** rejects duplicate party keys
  (`MULTISIG(2 A A)` is satisfiable by one signature), malformed `parties`
  arguments and unsafe delays; accepts `number | bigint` for the delay.
- **`@totemsdk/omnia` Rust mirror:** the script builder validates 64-hex digests,
  rejects duplicate keys, honours the contest delay and emits node-canonical text
  byte-identical to TS. `validate_complete_channel_state_wasm` and
  `verify_state_wasm` fail closed instead of returning `valid: true` without
  signature, commitment-v2 or close-package verification.
- **`@totemsdk/core` HTLC template (RFC-069 §6 invariant 5):** the claim branch is
  now time-bounded. After `timeoutBlock` only the owner refund path is valid; at or
  before it only the recipient preimage path is valid. Previously a recipient could
  claim after the refund path became valid, so claim and refund raced. The script
  builder is now shared (`buildHTLCScript`) by `createHTLCDescriptor` and
  `HTLCHelper.createHTLC`, in `@totemsdk/core` and the extension copy.
- **`@totemsdk/kissvm` Rust lexer parity:** node-canonicality no longer rejects
  function names containing digits (`SHA3`, `SHA2`) as non-canonical user
  variables. Any script using `SHA3` was rejected by the Rust/WASM VM while the
  TypeScript evaluator and the node accepted it.

- **Extension version display:** Settings and the splash screen now read the
  live extension manifest version instead of hard-coding `v1.0.0`. The
  installed build and the version shown in the UI now agree.
- **Totem extension portfolio stream:** the popup now reads balances through
  a wallet-backed `PortfolioBackend` (the selected chain provider with Axia
  `/v1/wallet/coins` fallback) instead of Axia's
  `/v1/:projectId/portfolio` endpoint. This prevents the popup from sitting in
  "polling" with an empty cache when Axia's balance RPC is degraded, and the
  same all-token query powers `TOTEM_GET_COINS`.
- **`@totemsdk/realtime` Axia fallback reliability:** `snapshot_failed`
  frames that carry `0x…` identifiers now poll the subscribed `Mx…` addresses
  instead of forwarding an unroutable address, snapshot/delta entry addresses
  are canonicalized for single-address subscriptions (with a `resolveAddress`
  hook for multi-address callers), and a `snapshotTimeoutMs` watchdog starts
  the HTTP fallback when a socket authenticates but never sends
  `portfolio_snapshot`.
- **`@totemsdk/connect` coin metadata:** `TOTEM_GET_COINS` responses now retain
  the wallet's token metadata (`token` plus flattened `name`, `ticker`,
  `decimals`, `artimage`, `webvalidate`) instead of stripping it, and the
  response types document those fields.
- **`@totemsdk/core` transaction coin-ID precompute:** the public
  `precomputeTransactionCoinID` no longer passes serialized transaction bytes
  to the WASM coin-ID helper. Object/JSON inputs use the TypeScript
  implementation (`SHA3(MiniData(input[0].coinId) || MiniNumber(outputIndex))`),
  and legacy byte callers are deserialized or treated as a coin-ID rollover.
  The WASM binding remains available as `precomputeTransactionCoinIDWasm`.
- **`@totemsdk/core` transaction serialization:** the public
  `serializeTransaction` routes through the TypeScript serializer and accepts
  either a `MinimaTransaction` or the legacy JSON shape. This fixes the WASM
  `memory access out of bounds` crash on token-metadata + state outputs. The
  WASM serializer remains available as `serializeTransactionWasm`.
- **`@totemsdk/wots-lease` on-chain watermark publish:** output coin IDs are
  computed from the input coin ID and written into the transaction body before
  signing, instead of calling the precompute helper after serialization and
  discarding its return value.

### Added

- **RFC-057 Phase 5 (partial) — deployment hardening:** added versioned
  AES-256-GCM dataset envelopes (`createAesGcmDatasetCipher`) and fail-closed
  byte/record replication quotas. Key rotation, selective replication, relay
  fallback, verified checkpoints, process-kill recovery and ARM measurements
  remain.

- **RFC-057 Phase 4 — first production consumers:** added
  `createReplicatedEvidenceNetwork`, indexing digest-verified proofgraph
  evidence and re-verifying artifacts on read; device event history, agent
  receipt log, digest-verified manifest store, and `readReplicated()` /
  `LookupClientReadReplica` freshness-aware lookup reads that never silently
  fall back to stale data. `LookupClientConfig.replica` wires freshness-aware
  `getCoinsReplicated()` / `getTipReplicated()` and provider counterparts.

- **RFC-057 Phase 3 — Autobase collaborative state:** added
  `AutobaseCollaborativeStore` with real Autobase/Corestore, deterministic
  reducers, owner-only writer admission/removal, writer-recorded dataset
  versions with migration, explicit acknowledgements, signed-prefix
  completeness, offline reconnect and Hyperbee materialisation.

- **RFC-057 Phase 2 — Hyperdrive artifacts and QVAC bridge:** added
  `HyperdriveArtifactBackend` implementing `ArtifactStoreBackend` with immutable
  content-addressed paths, SHA3-256 verification on every read, `corrupt` vs
  `not-found`, restart/reopen and conformance tests. Storage conformance now
  supports digest-aware backends and fixed-retention immutability.
  `downloadModelAsset()` verifies QVAC download bytes against the expected
  artifact ref before publishing, rejecting interrupted/tampered payloads.

- **RFC-057 Phase 1 — replicated logs and indexes:** new
  `@totemsdk/replication` (runtime-neutral contracts, dataset descriptors,
  versioned codec, checkpoints) and `@totemsdk/replication-holepunch`
  (Hypercore `ReplicatedLog`, Hyperbee `DistributedIndex`). Real Hypercore/Hyperbee
  tests cover append/read cursors, restart recovery, sparse replication, version
  rejection and two-peer convergence.

- **`@totemsdk/omnia-vtxo` 0.8.1 — V0 spend-state and funding hardening:**
  added `EpochAuthority`, a durable operator-signed epoch journal enforcing
  monotonic epochs, one root per epoch, spent-input rejection, conflict rejection
  and crash recovery. `checkPoolFunding` now supports `requireVerified` to fail
  closed when the MMR proof is not verified. Added expiry-semantics and
  owner-state adversarial tests. V1 remains gated on live-node evidence.

- **`@totemsdk/omnia-vtxo` 0.7.0 — V1 owner-state covenant:** a single-owner
  claim coin commits the current owner key/address in state. The previous owner
  transfers by signing an owner-rotation state update (same address/amount,
  higher epoch); after the exit block the committed owner exits unilaterally to
  their committed address. Added `buildOwnerPoolScript`,
  `buildOwnerTransferTransaction` and `buildOwnerExitTransaction` with real
  WOTS/KISSVM tests. This is the arbitrary-recipient V1 path; pooled bearer
  VTXOs remain out of scope.

### Security

- **`@totemsdk/omnia-vtxo` 0.6.2 — receipt and exit binding:** the operator
  co-signature now commits every semantically relevant receipt field
  (`receiptId`, op, input/output ids, epoch, timestamp, pool and root), and
  conservation is mandatory and exact for non-mint operations. Added
  `VtxoExitEntitlement` and `transferVtxoWithExit` so a transferred claim can
  carry a self-contained, independently verifiable on-chain exit package.
  `verifyVtxoReceiptForPool` verifies against the pool's anchored root/epoch
  instead of a caller-supplied root.

- **B3 verification hardening:** added deterministic parser/evaluator fuzz for
  KISSVM, mutation fuzzing for proof verification, ticket seq/budget property
  tests, storage CAS/reopen properties, Omnia channel-transition boundaries and
  industrial policy-boundary properties. `@totemsdk/proof` 1.0.2 now rejects
  malformed proof objects, and `@totemsdk/act-core` 0.2.2 fails closed
  when a custom condition evaluator throws.

- **Framing and manifest hardening (Phase 1 B3):** `@totemsdk/lookup-protocol`
  0.2.1 and `@totemsdk/omnia` 2.3.2 now reject non-message JSON payloads at the
  framing boundary, and `@totemsdk/manifest` 2.0.3 rejects null/primitive JSON
  and invalid signature hex during decode/encode. Added deterministic fuzz
  targets for lookup framing, Omnia framing and manifest encoding.

### Added

- **`@totemsdk/minima-rpc` 0.5.0 — full 132-command metadata:** known commands
  now validate required/unknown parameters and enums, coerce
  booleans/numbers/JSON values, and emit the node's parameter order. Added the
  generated command metadata and regeneration script. The old 1024-char value cap
  is replaced by the 10 MB node-body limit while keeping whitespace/control
  rejection, so full TxPoW payloads are accepted. `newaddress modifier:` remains
  an explicit SDK extension.

- **`@totemsdk/lookup-node` 0.3.0 — durable session tickets:** ticket state now
  persists in SQLite (`totem_lookup_ticket:v1:*`) and is restored on startup.
  The per-ticket `seq` watermark, request budget and revocation survive a node
  restart; tickets minted by another node or corrupt entries are discarded.
  Added a node-restart E2E that reuses a ticket and rejects its replay.

- **`@totemsdk/connect` 3.1.1 — `TOTEM_GET_CHAIN_TIP`:** added the extension's
  existing chain-tip request to the shared connect inventory with a typed
  request/response, `chain.getTip` handler, and runtime provider method.

- **`@totemsdk/edge` 1.4.0:** refreshed the optional `@totemsdk/connect` peer
  range to `^3.1.1` after the connect 3.x breaking release.

- **`@totemsdk/wallet-adapter` 2.0.1:** added the required
  `getChainTip()` runtime provider method and `TOTEM_GET_CHAIN_TIP` origin
  check, restoring TypeScript compatibility with `@totemsdk/connect` 3.1.x.

- **`@totemsdk/proof` 1.0.1:** republished against the current
  `@totemsdk/manifest` 2.x and `@totemsdk/identity` APIs, closing the last
  CAN-009 flat-install manifest split.

### Fixed

- **`@totemsdk/storage` FileStore CAS lost updates:** concurrent
  `conditionalUpdate` calls across separate `FileStore` instances could both
  report success while one write was lost. Added in-process per-lock
  serialization, safer orphan-lock recovery, and retry handling when a stale-lock
  steal races `mkdir`. The AUD-033 conformance test now passes repeatedly.

### Changed

- **`@totemsdk/storage` 0.2.0 promoted to rc (Tier 1):** the synchronous SQLite
  adapter and `omnia-host` 0.12.0 durable state adoption have landed. Remaining
  evidence is crash/power-loss recovery and broader backend parity; no
  production claim yet.

- **Terminology:** replaced every `WOTS+` reference with `WOTS` across the SDK,
  documentation and generated API text. Minima uses regular WOTS, not the WOTS+
  variant.

### Security

- **`@totemsdk/manifest` 2.0.2 — author-address binding:** `verifyManifest` now
  derives the signer address from `signerPublicKey` and requires both the wrapper
  `authorAddress` and the manifest's declared author/agent/operator address to
  match it. This closes a High-severity impersonation path where a signer could
  declare a victim address and copy it into the wrapper. Rust/WASM verification
  has the same parity fix.

### Changed

- **Omnia `payMultiHop` contract (breaking):** `connect`, `omnia-relay` and
  `omnia-host` now share one intent-based request:
  `{ toPartyId, amount, tokenId, hashlock, preimage?, expiryBlock, maxHops?, route?, targetTokenId? }`.
  The old route-only connect shape and relay `timeoutBlock`/first-hop response
  contract are removed. Relay responses add `preimage`/route metadata; host
  executes full routes and cross-token routes from the same request.

- **`@totemsdk/connect` / `@totemsdk/wallet-adapter`:** added the missing
  `TOTEM_SIGN_MESSAGE` descriptor and handler to the shared wallet runtime. The
  canonical connect surface is now 48 methods; wallets without a message-signing
  port report an explicit `UNSUPPORTED` reason.

- **`@totemsdk/entity` — breaking projection change:** the `minimal` mode now
  discloses **no sections**, including no root address and no `entityRef`.
  `EntityView.root` is optional and appears only when root is explicitly
  requested. This closes the implicit root leak in the least-disclosing mode.
  The package version must be bumped before release.

- **Ownership and support:** added a default `CODEOWNERS` owner and aligned
  `SUPPORT.md` / `SECURITY.md` with the RFC-063 Tier 0/1/2 support model. Tier 1
  packages are explicitly best-effort, not production support.

- **Package metadata gate:** publishable packages must now match the root
  `license` and include both `LICENSE` and `NOTICE` in their published `files`.

- **License:** new releases are licensed under Apache-2.0. Added a root `NOTICE`
  covering Minima, Bouncy Castle, QVAC, Google Protocol Buffers, BIP39 and
  Contributor Covenant attribution. Package `LICENSE`, `NOTICE`, `package.json`,
  Cargo metadata and SBOM metadata are aligned. Releases previously published
  under MIT remain available under their original license.

### Added

- **`@totemsdk/agent-policy` — run-level autonomy over existing mandates**
  - `GrantBoundAutonomyPolicy` — `openRun`, `authorizeAndReserve`, `commit`/`abort`, `getRunReceiptGraph`. Effective authority = signed mandate ∩ local autonomy profile ∩ verified operation effects ∩ current run state.
  - `createAutonomyPolicy` + `AutonomyProfile` — configurable profiles (`dynamic` / `declared_plan` / `locked_plan` / `single_step`) with run limits (steps, parallelism, failures, duration, gross spend, fees, channel exposure), transition DAGs, obligations (simulation/quote/receipt/postconditions), and explicit `allOf`/`anyOf` grant-set composition.
  - `reduceToCanonicalAction` — reduce a prepared operation to canonical security facts; agent-supplied hints are never security facts.
  - Boundary escalation returns a structured `requires_human` with a narrow, expiring, run-bound `suggestedGrant` — never a silent bypass.
  - `SqliteRunStateStore` — durable SQLite (WAL) store implementing both `RunStateStore` and `GrantUsageStore`; one atomic transaction reserves mandate usage, run budgets, concurrency slot, and nonce. Durable across restarts.

- **`@totemsdk/omnia-pool` — autonomous rebalance execution wiring**
  - `executeAutonomousRebalanceStep` — the vertical slice: prepare (buildUpdateTx/buildFundingTx) → reduce → authorize → execute (channel update + `rebalancePoolCapital`) → commit with tx-digest proof / abort on failure. Channel-internal outputs are state changes, not external spends.

- **`@totemsdk/edge` — universal action registry + governed agent facade**
  - `createEdgeActionRegistry` — `EdgeActionDefinition { capability, effect, prepare, deriveEffects, execute }` with exact + prefix (`omnia:*`) resolution; explicit `UNGRANTABLE_ACTIONS` deny-list (seed export, raw signing, key-lease ops, policy replacement, raw port handles, identity-root rotation).
  - `createBuiltinActionDefinitions` — canonical namespaces for every domain: `payment:send`, `omnia:*` (12 ops), `proof:create/verify`, `lookup:query/announce`, `location:claim:create/trail:create/proof:create`, `identity:resolve/verify`, `manifest:sign/verify`, `liquidity:balance:read/utxo:read`, `transport:publish/subscribe/send`.
  - `createAgentEdgeRuntime` — governed facade exposing **only** `executeAction` (never the raw ports); pipeline = ungrantable check → resolve → capability → prepare → deriveEffects → `GrantBoundAutonomyPolicy` authorizeAndReserve → execute → commit/abort.
  - `prepared-effects` — effects derived from the **real built transaction** (change and channel-internal outputs excluded from spends); the committed receipt reflects the real spend, not the agent's claimed amount.
  - Key-lease lifecycle (`reserve → sign → commit/burn`) is an internal consequence of authorized signing actions, never an agent-callable action.

- **`@totemsdk/omnia` 2.3.0 — PQ-bound native transport identity and resilient peer messaging**
  - `transportPubkey` on channel/factory participants, derived from the host seed and bound by the identity-signed manifest; `OmniaSwarm.connectToPeer` matches the expected transport key and re-keys the peer under the Omnia identity.
  - Native DHT bootstrap options (`OMNIA_DHT_BOOTSTRAP`, `OMNIA_DHT_HOST`/`OMNIA_DHT_PORT`); Hyperswarm now receives an explicitly constructed `hyperdht` instance and the same derived keypair.
  - `onFactoryMessage`/`onVcMessage` integration hooks and forwarding of every inbound message to integration listeners (relay and Hyperswarm).
  - `NodeStreamTransport` exposes stream-open readiness.

- **`@totemsdk/omnia-factory` 0.7.0 — real factory funding, settlement, and virtual-channel lifecycle**
  - On-chain funding witness assembled from per-participant `CoinProof` + `ScriptProof` + a signature over the canonical TX digest; funding coin id is derived from the funding material and settlement uses canonical digests.
  - N-of-N settlement witness (factory coin proof + script proof) submitted via `txnmine`/`sendtransaction`.
  - Two-phase `build`/`sign`/`assembleVirtualChannelClose` for virtual-channel closure.

- **`@totemsdk/omnia-host` 0.10.0 — two-node factory, virtual-channel, splice, and cooperative settlement**
  - Local factory lease bundles; `FACTORY_PROPOSAL`/`FACTORY_ACCEPT` and `VC_PROPOSAL`/`VC_ACCEPT`/`VC_FINALIZED` coordination.
  - Two-phase `createFactory`, `openVirtualChannel`, and `closeVirtualChannel`; `closeFactory` accepts the factory coin proof.
  - `createFactory` accepts per-participant funding material (coin/script proofs plus local and remote co-signers); `closeFactory` performs cooperative two-host settlement via `FACTORY_CLOSE_PROPOSAL`/`FACTORY_CLOSE_ACCEPT`/`FACTORY_CLOSE_FINALIZED`.
  - S7 splice coordination is wired into the host lifecycle and control API.

- **`@totemsdk/omnia-router` 0.4.0 — bounded routing engine**
  - Layered `(hops, node)` search plus zero-fee BFS, fixing the hop-constrained label bug.
  - Global cross-token hop budget with one inbound tree and cached outbound legs.
  - Candidate routes are revalidated against live channels before any HTLC lock.

- **`@totemsdk/eefi` 0.1.0 — generic Eefi contracts (RFC-053)**
  - New data-only package (core-only dependency) for `EefiCapitalAgreement`, `EefiMarketAgreement`, `EefiRiskPolicyRef`, and `EefiExerciseCovenant` with domain-separated canonical digests and fail-closed validation.
  - Covenant builders remain in `@totemsdk/kissvm`; this package performs no money movement, script construction, or policy evaluation.

- **`@totemsdk/entity` 0.1.0 — disclosure-bounded entity resolution (RFC-056)**
  - `resolveEntity()` composes identity, an optional signed manifest, an optional root-ownership proof, and pre-verified authority grants into one resolution at an explicit `asOf`.
  - `projectEntity()` produces `minimal`, `available`, or `purpose-bound` views across disclosure levels 0–5 (root, children, identity, manifest, claims, authority).
  - Absence of disclosure is reported as `unknown`, never `invalid` or `false`; invalid manifests/proofs/grants are reported without falling back to raw data.
  - Includes canonical view digests, a metadata allow-list, and an opaque `entityRef` that avoids disclosing semantic identity in minimal views.

- **`@totemsdk/root-identity` 1.0.10 — structural root-binding verifier**
  - New `createRootIdentityProofVerifier()` plus `encodeRootIdentityProof()` / `decodeRootIdentityProof()` for verifying an `OwnershipProof` without importing the wallet implementation.
  - `expectedRootAddress` binding is enforced; proven children are returned as evidence only and never grant `manifest:sign` or authority.

- **`@totemsdk/manifest` 2.0.1 — content-addressed revisions and transport key**
  - `computeManifestEnvelopeId()` gives a stable identity to manifest revisions (RFC-056 P0-E).
  - `EdgeServiceManifest.transportPubkey` carries the classical routing key bound by the manifest's PQ signature.

- **`@totemsdk/omnia-relay` 0.5.0 — self-hosted relay server**
  - New `@totemsdk/omnia-relay/server` entry point for running a relay instead of depending on a hosted endpoint.

- **`@totemsdk/lookup-client` (Go) — RFC-032-A session tickets**
  - The Go client performs one `SESSION_OPEN` (one WOTS use) and reuses a node ticket for non-high-value messages with a monotonic `seq`; `BROADCAST_TXPOW`, lease and announce types still require a full envelope.
  - Ticket expiry, budget exhaustion, and `SESSION_EXPIRED`/`AUTH_REPLAY` trigger a single background reopen; a failed open falls back to per-message WOTS. Covered by `go test`.

- **`@totemsdk/lookup-node` (Go) — RFC-032-A ticket minting**
  - `SESSION_OPEN` verifies the WOTS envelope, claims the replay nonce, and mints a node-signed ticket; the in-memory ticket store enforces expiry, budget, per-ticket `seq` monotonicity and revocation.
  - Ticket refs authenticate non-high-value messages; lease/broadcast/announce types still require a full envelope. `SESSION_CLOSE` revokes. Covered by `go test`.

### Changed

- **`@totemsdk/decision` 0.2.0** — bounded-decisions hardening: runtime-owned hard cancellation (caller abort / `decision:cancel` / timeout all race the provider); operation vs target confidence split (`operationConfidence`/`targetConfidence`, `confidence` retained as the operation alias); action operation/target distribution completeness with provider-declared `distributionTolerance` (Laya/Jev 0.02) and `choiceSelection: 'argmax'` enforcement; target-head goal/operation context; intelligence-fallback semantic preservation; Edge failure provenance + capability narrowing; normalized provenance (result == receipt, receipt carries `upstreamRequestId`); closed-set `isDecisionCapability`; non-empty request-id validation; explicit `minOperationProbability`/`minTargetProbability`.
  - **Breaking within 0.x:** for actions, `minSelectedProbability` and `requireProbabilities` now cover the selected target as well as the operation; Laya/Jev complete distributions are validated strictly (coverage, sum, argmax).

- **`@totemsdk/wallet-adapter` 2.0.0 — bound to the connect/wallet runtime**
  - The base class now composes `createWalletRuntime`: fail-closed approvals, trusted-origin resolution, input authorization, verify domain/replay checks and sessions, WOTS lease port, all 47 connect methods via optional ports, the full `TotemProvider` shape, and a per-method support manifest.
  - Custody defaults are safe (`false`/`hosted`); unknown methods return `UNSUPPORTED`. A wallet-adapter parity gate is wired into CI.
  - **Breaking:** approval-gated methods require an `approve` callback.

- **`@totemsdk/omnia-router` 0.4.0 — routing behaviour** — pathfinding now uses the bounded layered engine and live route revalidation, so path selection and cost accounting differ from 0.3.x. The internal `RoutingEngine` is not exported yet.

- **`@totemsdk/core-wasm` 1.0.3 — Bare runtime support**
  - The generated Node glue falls back from `node:fs` to optional `bare-fs` and installs `bare-encoding/global` when the encoding globals are absent. `prepare-publish-assets.mjs` reapplies the patch after every wasm build.
  - `@noble/hashes` is patched so `node:crypto` is optional and `globalThis.crypto` is the fallback. `pkg-web` is now built as the portable async target.

- **`@totemsdk/identity` 1.0.2 — explicit resolution time**
  - `resolveIdentityGraph(graph, { asOf })` evaluates claims only when `issuedAt <= asOf` and not expired at `asOf`.
  - `verifyManifestIdentity(..., { asOf })` rejects manifests signed after `asOf` or expired at `asOf`. Backward-compatible: omitting `asOf` uses `Date.now()`.

### Fixed

- **`@totemsdk/core-wasm` 1.0.4** — rebuilt the published `pkg`/`pkg-node`/`pkg-web` wasm with the pinned CI toolchain on Linux/amd64. No functional changes; main and npm now carry byte-identical artifacts.

- **`scripts/workspace-gates.config.json`** — removed stale `pureminima-rpc` entry (package removed in `9440d2b`); workspace gates now pass 58/58.

- **`@totemsdk/omnia` 2.3.0** — keep one live transport per peer (duplicate inbound sockets are destroyed instead of rebinding the active stream); single-dial rendezvous removes dual-socket churn; `requestPeerReply` resends the same proposal/nonce after a reconnect; `ReplyCache` makes factory/VC proposal handling idempotent and returns the identical reply to duplicates without consuming an extra WOTS leaf; DHT bootstrap entries are normalised and the announce address is pinned when host/port are explicit; `VC_ACCEPT` replies are no longer misread as proposals.

- **`@totemsdk/omnia-vtxo` 0.6.1** — pin the exit clock (`SAMESTATE(102)`) before the exit branch (P0), so the exit path cannot use a moved clock.

- **`@totemsdk/omnia-pool` 0.5.2** — `@totemsdk/omnia-factory`, `omnia-router`, `omnia-splice`, and `omnia-vtxo` are declared runtime dependencies (they are statically imported by `live-ports.ts`); optional peers made the published package unimportable in a clean install.

- **`@totemsdk/connect` 2.4.1** — refreshed workspace peer ranges so a flat install no longer hits `ERESOLVE` against the current Omnia family.

- **`@totemsdk/connect` 2.4.2** — refreshed the `omnia-factory` and `omnia-router` dependency ranges for the 0.7.0 / 0.4.0 releases (`^0.6.0`/`^0.3.0` excluded them).

- **`@totemsdk/omnia-pool` 0.5.3** — refreshed the `omnia-factory` and `omnia-router` ranges for the 0.7.0 / 0.4.0 releases.

- **`@totemsdk/stream-transport` 0.2.1** — `NodeStreamTransport` now waits for a raw stream's `opened`/`connecting`/`open`/`connect`/`ready` signal before sending, so writes to a `dht.connect()` stream are not lost during the Noise handshake.

- **`@totemsdk/tx-builder`** — `wasm-bridge.ts` uses a non-literal dynamic import so a fresh checkout typechecks and builds without generated `rust/pkg` output. `build:wasm` still produces the published artifacts; the runtime fallback is unchanged.

## [1.0.0] - 2026-08-20

### Added

- **`@totemsdk/core-wasm` 1.0.0** — Rust/WASM cryptographic core reaches v1 (WOTS, SHA3-256, TreeKey, TxPoW mining, BIP39).
- **`@totemsdk/kissvm` 1.0.0** — KISSVM evaluator reaches v1 (Rust/WASM-backed, Java byte-exact parity).
- **`@totemsdk/wots-lease` 1.0.0** — WOTS key-use coordination reaches v1 with all five provider layers implemented:
  - Layer 4 `P2PQuorumLeaseProvider` — multi-device quorum attestation over the same signing slot; slots are burned on quorum failure or conflict so they are never reused.
  - Layer 5 `OnchainWatermarkProvider` — on-chain watermark anchoring via a dedicated watermark coin whose STATE(0) holds the flat cursor.
  - `LocalLeaseProvider.reserveSpecificKeyUse` / `advanceToRemoteWatermark` / `listTrees` / `getJournal`.
  - New errors: `QuorumUnavailableError`, `QuorumConflictError`, `OnchainWatermarkError`, `IndicesUnavailableError`.
- **`@totemsdk/omnia` 1.0.0** — eltoo payment channels reach v1 (186 TS tests, 27 Rust tests, 11 WASM-parity suites, 8 built-in programs).
- **`@totemsdk/core` 1.2.9** — republished against `@totemsdk/core-wasm@^1.0.0`.

### Fixed

- **Stale compiled artifacts removed from `packages/core/src`** — 56 committed `.js`/`.d.ts` files that shadowed the TypeScript sources under jest's default module resolution, breaking `@totemsdk/tx-builder`'s ts-jest tests.
- **`@totemsdk/tx-builder` promoted to publishable** (0.1.9) — tests now run against the TS sources.
- **`@totemsdk/se-server` promoted to publishable** (0.1.3) — 24 new tests covering WOTS sign/verify, reclaim-TX encryption, config validation, and the full HTTP router flow.
- **`@totemsdk/lookup-protocol` 0.1.6** — `LEASE_RESERVE` accepts explicit indices for quorum attestation.
- **`@totemsdk/lookup-node` 0.1.9** — `LeaseCoordinator` honours explicit indices.
- **`@totemsdk/lookup-client` 0.1.7** — `leaseReserve` / `leaseCommit` / `leaseBurn` wire methods.

## [2.2.0] - 2026-03-08

### Added

- **`HierarchicalWitnessBundle` now a first-class export**
  - Exported from `@totemsdk/core/tx` and the root `@totemsdk/core` barrel
  - Replaces the deprecated flat `WitnessBundle` type; `WitnessBundle` alias retained for backward compatibility

- **Private project support in `AxiaRpcClient`**
  - New `projectSecret?: string` field in `AxiaClientConfig`
  - `x-axia-project-secret` header now sent on all `call()` requests and `getWatermark()` when a secret is configured
  - Enables use of private Axia projects from Node.js SDK consumers

### Fixed

- **`leaseTTL` double-multiplication bug** — `TransactionLifecycle` was computing `expiresAt = Date.now() + (leaseTTL * 1000)` but the backend sends `leaseTTL` already in milliseconds. Fixed to `Date.now() + leaseTTL`. A 5-minute lease was incorrectly stored as expiring in ~83 hours, preventing lease expiry checks from ever firing.

- **`TransactionService` endpoint URLs corrected** — all three endpoints updated to the live path prefix:
  - `/prepare` → `/v1/wots-hardened/prepare`
  - `/finalize` → `/v1/wots-hardened/finalize`
  - Watermark → `/v1/wots-hardened/watermark`

- **`addressIndex` now required in `/prepare` request body** — the backend validates this field (0–63) and uses it to allocate the signing indices for the correct address. `TransactionService.prepare()` now throws early if `params.addressIndex` is missing or out of range.

- **`paramSet` default corrected** — changed from `'minima'` to `'v2-spec'` to match the backend's accepted value.

- **Structured 429 handling in `TransactionService.prepare()`** — a 429 response now throws with `.code = 429`, `.limit`, `.used`, `.retryAfter` instead of an opaque HTTP error.

- **`TransactionService.sign()` rewritten to use per-address TreeKey architecture** — replaced the old flat signing model (which required injected `deps.wotsSign`) with direct use of `createPerAddressTreeKey(seed, addressIndex)` → `setUses(l1*64+l2)` → `sign(digestBytes)`. Produces 3 Java-compatible proofs (Root→L1→L2→DATA) exactly matching the Totem extension and Minima `Wallet.java`.

### Changed

- **`WotsSigningDependencies` deprecated** — the `deps` argument to `TransactionService.sign()` is now ignored (`_deps`). The function derives all signing material internally from `seed` and indices. The interface type is kept for backward compatibility and will be removed in v3.0.

- **`hardened-flow.ts` deleted** — the stale placeholder file containing `"0x<fill-with-real-signature>"` stub output has been removed. It was not exported from the package.

---

## [2.1.0] - 2026-02-09

### Added

- **ESM-First Module System**
  - Migrated `@totemsdk/core` to ESM (`"type": "module"`, `"module": "nodenext"` in tsconfig)
  - All relative imports now use `.js` extensions for ESM compatibility
  - Removed invalid CJS `require` entries from package.json exports map
  - Vite and other modern bundlers now resolve the SDK without workarounds

- **High-Level Verification API (`verify.ts`)**
  - `verifySignature(address, message, signatureHex, publicKeyHex): boolean` — one-liner signature verification for integrators
  - `verifySignatureDetailed(address, message, signatureHex, publicKeyHex): { valid, error? }` — same with descriptive error messages for debugging
  - `deriveAddressFromPublicKey(publicKeyHex): string` — server-side address/pubkey validation to prevent address-spoofing
  - `verifyTreeSignatureDetailed(data, signature, expectedRootPk): { valid, error? }` — low-level TreeSignature verification with error reporting
  - `normalizeHex(hex): string` — strips `0x` prefix and lowercases for defensive hex handling
  - `createChallenge(domain, nonce?): string` — generates time-limited JSON challenge string for replay protection
  - `validateChallenge(challenge, options?): VerificationResult` — validates challenge freshness, domain, and format

- **@totem/connect Client-Side Package**
  - New package at `packages/connect/`
  - Typed TypeScript wrappers: `connect()`, `requestSignature()`, `getAccounts()`, `sendTransaction()`
  - Event listener helpers: `onAccountsChanged()`, `onConnect()`, `onDisconnect()`
  - `isTotemInstalled()` detection and `getProvider()` access
  - Custom error classes: `TotemNotInstalledError`, `TotemConnectionError`
  - Full TypeScript declarations for the Totem provider API

- **WOTS Test Vectors**
  - Generated test vectors in `packages/core/test-vectors.json`
  - 2 passing + 1 intentionally-failing case for integrator validation
  - Exportable via `@totemsdk/core/test-vectors.json` package export

- **Integration Guide Documentation**
  - Comprehensive guide at `packages/core/docs/INTEGRATION_GUIDE.md`
  - Server-side verification walkthrough with full auth round-trip example
  - Hex encoding conventions (no `0x` prefix in Minima)
  - TreeSignature format specification (structure, WOTS count, serialization)
  - Session/nonce replay-protection guidance with `createChallenge`/`validateChallenge` pattern

- **npm Publish Readiness**
  - All packages (`sdk-core`, `sdk-node`, `connect`) have `publishConfig`, `prepublishOnly` scripts, and proper exports maps
  - `engines` field specifying Node.js >=16

### Changed

- **Unified Crypto Dependency**
  - Replaced `js-sha3` with `@noble/hashes/sha3` across all source files (`mmr.js`, `minima32.ts`, and pre-compiled `.js` counterparts)
  - `@noble/hashes` is now a `peerDependency` (>=1.3.0) in both `sdk-core` and `sdk-node`, giving consumers control over their version
  - Single crypto dependency tree reduces bundle size and eliminates version conflicts

### Fixed

- `normalizeHex()` now lowercases output to match documented behavior
- Removed redundant `new Uint8Array()` wrapping in `minima32.js` checksum computation

---

## [2.0.1] - 2026-02-05

### Added

- **Per-Address TreeKey Architecture**
  - Each address now has its own independent TreeKey (size=64, depth=3), matching Minima `Wallet.java` exactly
  - `derivePerAddressSeed(baseSeed, addressIndex)` using `hashObjects(baseSeed, MiniData(BigInteger(index)))`
  - Address public key derived from TreeKey MMR root (not a child node)
  - Signature capacity: 64 addresses x 4,096 signatures each = 262,144 total one-time signatures

- **Java Parity Tests**
  - 29 parity tests verifying byte-exact compatibility with Minima Java implementation
  - Test vectors for key generation, signature creation, and address derivation
  - Reference Java test files for cross-implementation validation

- **Complete CoinProof Extraction**
  - `extractCoinDataFromCoinProof()` extracts ALL coin fields from CoinProof with pre-serialized bytes
  - Includes `rawMmrEntryBytes`, `rawBlockCreatedBytes`, `RawStateVariable[]` for byte-exact serialization
  - Fixes transaction ID mismatch caused by hardcoded defaults (mmrEntryNumber=0, blockCreated=0)

- **Seed Fingerprint Verification**
  - Wallet creation now verifies seed fingerprint for security

### Changed

- **Per-Address Signing Flow**
  - Signing now uses `setUses(l1*64+l2)` + `sign(data)` producing 3 proofs (Root→L1→L2→DATA)
  - Matches Java's `TreeKey.sign()` exactly
  - Index mapping: Legacy (l1, l2, l3) → Per-address (addressIndex=l1, l1=l2, l2=l3)

- **WatermarkStore v2**
  - Per-address tracking with `(addressIndex, l1, l2)` tuples
  - Legacy format detection triggers automatic migration

- **LeaseStore**
  - Updated for `SigningIndices` with `(addressIndex, l1, l2)` tuples

### Fixed

- **Critical Double-Hashing Bug** — WOTS verification was double-hashing messages; removed redundant hash to match Java/BouncyCastle behavior
- **WOTS Internal Hashing** — Corrected hash chain computation for parity with Java `WinternitzOTSignature`
- **Public Key Digest** — Fixed WOTS public key digest computation
- **Signature Proof Serialization** — Corrected field ordering to match Minima's expected format

### Removed

- **Legacy Flat Architecture** — All legacy flat architecture code paths removed from transaction signing (`treeIndex = l1*64*64 + l2*64 + l3`, `fullPublicKey`, `treePkdigest`)
- Deprecated placeholder files (`encode.deprecated.ts`, `serialize.deprecated.ts`) quarantined

---

## [2.0.0] - 2026-01-18

### Added

- **Canonical Serialization Architecture**
  - `Streamable.ts` as the single source of truth for byte-exact Java-compatible serialization
  - Uses `bigint` for precision in all numeric serialization
  - `javaStreamables.ts` wrappers for backward compatibility
  - `writeMiniData`, `writeMiniNumber`, `writeMiniString`, `writeMiniInteger` primitives

- **MEG Balance Streaming Background Integration**
  - Wired `MegBalanceStreamManager` to background service worker via dedicated `balance-stream` port handler
  - Implemented port message protocol: `START_STREAM`, `STOP_STREAM`, `UPDATE_ADDRESSES`, `GET_CACHED`
  - Event forwarding: `BALANCE_UPDATE`, `TX_CONFIRMATION`, `CONNECTION_STATE`
  - Proper cleanup on port disconnect to prevent memory leaks
  - Balance streaming works independently of SDK migration flag (`initMode`)

### Documentation

- Updated RFC-001-SDK-UPGRADE.md with Section 3.3: MV3 Background Integration
- Added Balance Streaming Integration section to SDK_ROLLBACK_RUNBOOK.md
- Updated docs/developers/extension/websocket-lifecycle.md

---

## [1.0.0] - 2025-11-26

### Added

- SDK Upgrade Initiative (RFC-001) implementation complete
- Feature flag infrastructure with `walletInitMode` and `SdkMigrationManager`
- Auto-rollback mechanism (3 errors/hour, 24h cooldown)
- Canary rollout support (10% bucket assignment via extension ID hash)
- Extracted `LeaseStore`, `WatermarkStore`, `LeaseMonitor` with adapter-driven architecture
- Platform-agnostic adapter interfaces: `StorageAdapter`, `AuthTokenProvider`, `WebSocketFactory`, `TimerAdapter`, `LoggerAdapter`, `MetricsAdapter`
- 69 parity tests validating SDK vs legacy output equivalence
- 37 chaos tests for graceful degradation scenarios
- Playwright E2E tests for staged rollout
- Node.js wallet example in `examples/node-wallet/`

### Documentation

- RFC-001-SDK-UPGRADE.md: Complete SDK upgrade specification
- SDK_AUDIT.md: Existing package reconciliation plan
- SDK_ROLLBACK_RUNBOOK.md: Three-tier rollback procedures
- Staged rollout guide with canary progression
- Recovery CLI reference
