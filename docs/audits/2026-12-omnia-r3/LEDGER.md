# Omnia R3 — consolidated ledger

Audit `2026-12-omnia-r3`, frozen at `3c2e686f`. Contract:
[`SCOPE.md`](SCOPE.md). Machine-readable source: [`findings.json`](findings.json)
(validated by `scripts/audit-ledger.mjs`). This view is rendered from those rows.

## Counts

| Severity | Count |
|---|---:|
| critical | 2 |
| high | 22 |
| medium | 10 |
| low | 1 |
| **total** | **35** |

All findings are `open`; each has a probe under `probes/` that fails on the
freeze commit. Waves 1–2 are complete: T1 (anchoring), T4 (dependency
boundary), T3 (host trust), T2 (authorization).

## The two criticals

- **`R3-ANC-10`** — the verifier checks `data.hash`, not `refId`, so a
  peer-supplied graph can have one root validated and another reported
  `confirmed`. Critical on the API contract; latent in deployment until an
  anchor gates a settlement.
- **`R3-HOST-1`** — `FACTORY_CLOSE_FINALIZED` binds the split but not the
  transaction. A counterparty can answer with the exact signed hex and split
  but `txId` = the factory's funding transaction; the host records `closed`,
  stops watching a live coin, and takes no sender identity.

## T1 — Anchoring

Proof anchoring and the proofgraph anchor surface. The through-line is that **status is asserted, not observed**: `confirmed` is a string a caller writes, a reorg cannot be recorded, a skipped anchor verifies as valid, and the verifier can be made to check a different hash than the one the graph reports.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-ANC-1` | high | `proof-anchor` | recover() blind-writes 'ambiguous' over a concurrent submission and drops its txId | `probes/anc-1-recover-clobbers-submitted.cjs` |
| `R3-ANC-10` | critical | `proofgraph` | The hash that is verified comes from node.data, not refId — one root is validated by another transaction | `probes/pg-9-verified-hash-not-refid.cjs` |
| `R3-ANC-11` | high | `proofgraph` | The Omnia/VTXO anchor subject is unauthenticated free text and can be re-pointed at any channel or coin | `probes/pg-10-subject-not-bound.cjs` |
| `R3-ANC-12` | medium | `proofgraph` | Imported graphs may carry duplicate ids/refIds and contradicting anchor records; queries disagree | `probes/pg-11-import-identity.cjs` |
| `R3-ANC-2` | high | `proof-anchor` | A check() computed before a reorg overwrites 'reorged' back to 'confirmed' | `probes/anc-2-stale-check-resurrects-reorg.cjs` |
| `R3-ANC-3` | high | `proof-anchor` | FinalityPolicy.minConfirmations is enforced only inside the native adapter | `probes/anc-3-integritas-confirms-without-depth.cjs` |
| `R3-ANC-4` | medium | `proof-anchor` | The recorded txId can be replaced by check(), and non-batch verify() echoes an unjudged verdict | `probes/anc-4-txid-equivocation.cjs` |
| `R3-ANC-5` | high | `proof-anchor` | native-node check() confirms without reading the committed state, and reads a lookup miss as a reorg | `probes/anc-5-native-confirms-without-state.cjs` |
| `R3-ANC-6` | medium | `proof-anchor` | A failed index write after the record CAS is reported as provider ambiguity, discarding the accepted txId | `probes/anc-6-index-failure-drops-txid.cjs` |
| `R3-ANC-7` | high | `proofgraph` | Anchor 'confirmed' is caller-asserted, and a failed verification never takes it back | `probes/pg-6-caller-asserted-confirmed.cjs` |
| `R3-ANC-8` | high | `proofgraph` | Anchor status is write-once: a reorg can never be recorded, nor a later confirmation | `probes/pg-7-reorg-not-downgraded.cjs` |
| `R3-ANC-9` | high | `proofgraph` | 'skipped' is not folded into 'valid': an anchor that was never checked verifies as confirmed | `probes/pg-8-skipped-anchors-valid.cjs` |
## T2 — Authorization

Splice acceptance and relay forwarding. The AUTH-9 approval gate holds and the acceptor rebuilds every draft from its local channel; the defects are in what an *abandoned* attempt leaves behind, what a restart forgets, and what the relay treats as identity.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-AUTH-1` | high | `omnia-splice` | The reservation-TTL burn abandons a splice but leaves the channel quiesced with no local way out | `probes/spl-1-ttl-burn-strands-channel.cjs` |
| `R3-AUTH-2` | high | `omnia-splice` | CONC-9 in-flight guard is memory-only: a restart re-admits a second splice that spends the same coin at the same sequence | `probes/spl-2-restart-second-splice.cjs` |
| `R3-AUTH-3` | high | `omnia-relay` | A forward instruction is honoured from an unsigned STATE_UPDATE whose only identity is the relay's unauthenticated env.from header | `probes/spl-3-unsigned-forward-instruction.cjs` |
| `R3-AUTH-4` | high | `omnia-relay` | The ACK-timeout rollback writes back a stale snapshot, regressing the sequence below a signed one and sealing the channel | `probes/spl-4-payrollback-regression.cjs` |
## T3 — Host trust

The constructed host: which verifier is actually supplied, which peer is actually bound, and which lock a peer can choose. The through-line is **a control that exists but is not on the path a real host takes**.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-HOST-1` | critical | `omnia-host` | FACTORY_CLOSE_FINALIZED binds the split but not the transaction: a peer closes the factory with any mined txid | `probes/host-1-factory-close-txid-unbound.cjs` |
| `R3-HOST-10` | medium | `omnia-host` | The factory-lock key is taken from the peer's channelId, so messages for one factory never share a critical section | `probes/life-10-factory-lock-key-peer-chosen.cjs` |
| `R3-HOST-11` | medium | `omnia-host` | OMNIA_FACTORY_AUTO_APPROVE=true alone is an unbounded, any-peer authorisation for factory signing | `probes/life-11-auto-approve-without-bound.cjs` |
| `R3-HOST-12` | low | `omnia-host` | allowShortContestDelay is reachable from a bare environment variable on the network-facing host | `probes/life-12-short-contest-delay-env.cjs` |
| `R3-HOST-2` | high | `omnia-host` | settlementInclusion confirms any provider body at the settlement txid and never checks the settlement outputs | `probes/host-2-inclusion-body-not-settlement.cjs` |
| `R3-HOST-3` | high | `omnia-host` | Allocation recovery accepts a body it never bound to evidenceRef, and one payout can release every later allocation | `probes/host-3-allocation-evidence-unbound.cjs` |
| `R3-HOST-4` | high | `omnia-host` | The default chain adapter drops verifyDeposit, so the host's deposit gate never reads a coin proof | `probes/host-4-default-adapter-drops-verifydeposit.cjs` |
| `R3-HOST-5` | medium | `omnia-host` | The canonical VTXO claim preimage names no payee, so one signed claim authorises any destination | `probes/host-5-claim-preimage-no-payee.cjs` |
| `R3-HOST-6` | high | `omnia-host` | completeVtxoExit takes the required confirmation depth from the request, so a zero-confirmation exit becomes final | `probes/host-6-vtxo-exit-caller-depth.cjs` |
| `R3-HOST-7` | high | `omnia-host` | The host builds a SignerPort for the RPC surface but never gives it to the peer handlers, so peer-driven signatures bypass custody/policy | `probes/life-7-signer-port-not-wired.cjs` |
| `R3-HOST-8` | medium | `omnia-host` | SETTLEMENT_PROPOSAL is co-signed without binding the sending peer to a party of the channel it names | `probes/life-8-settlement-no-peer-binding.cjs` |
| `R3-HOST-9` | high | `omnia-host` | Factory/VC proposal idempotency is keyed by the peer-chosen nonce, so re-delivery signs again and burns another WOTS leaf | `probes/life-9-nonce-keyed-factory-replay.cjs` |
## T4 — Dependency boundary

What an implementation of `chain-provider` / `minima-rpc` may lie about, and which call sites trust the answer. The through-line is **identity and failure are erased at the boundary**.

| Id | Sev | Package | Finding | Probe |
|---|---|---|---|---|
| `R3-DEP-1` | medium | `chain-provider` | Provider adapters synthesise identity fields callers compare, making response binding unprovable | `probes/dep-1-request-echo-identity.cjs` |
| `R3-DEP-2` | high | `chain-provider` | getAddressInfo never binds the returned WOTS key to the address, so any key can speak for any address | `probes/dep-2-addressinfo-key-unbound.cjs` |
| `R3-DEP-3` | high | `chain-provider` | Transport failures are erased to null, so a 500/timeout is reported as a reorged anchor | `probes/dep-3-rpc-error-is-reorged.cjs` |
| `R3-DEP-4` | medium | `minima-rpc` | A 200 with a non-JSON body is returned as data: string-as-coin-list and a false broadcast success | `probes/dep-4-nonjson-is-data.cjs` |
| `R3-DEP-5` | high | `chain-provider` | Confirmation depth is a bare provider integer: a future or zero block becomes a confirmation | `probes/dep-5-future-block-confirmed.cjs` |
| `R3-DEP-6` | medium | `chain-provider` | The deposit gate uses a prefix-tolerant amount parser: '1e6' passes and a negative claim disables the gate | `probes/dep-6-amount-parser-split.cjs` |
| `R3-DEP-7` | high | `chain-provider` | Deposit verification reads coinproof.coin and discards coinproof.proof, so a fabricated coin is reported chain-confirmed | `probes/dep-7-deposit-ignores-coinproof.cjs` |

## Invariant candidates

Fixes will need catalog rows; ids are assigned when the test exists, not before
(the catalog requires a mutation entry for `proven`).

- An address-shaped signer resolves to the key that owns the address,
  re-derived, not to whatever the provider returned (`R3-DEP-2`).
- An unreadable chain response never changes an anchor, close or release
  verdict (`R3-DEP-3`).
- A deposit is chain-verified only against a proof bound to a root the caller
  did not take from the same provider (`R3-DEP-7`, `R3-HOST-4`).
- An anchor verification that skipped an anchor does not report `valid`
  (`R3-ANC-9`).
- An anchor is verified under the identifier the graph reports (`R3-ANC-10`).
- A single chain anchor commits to the subject it names, and that subject is
  re-derived from local state at verification (`R3-ANC-11`).
- A release is evidenced by the transaction it names, and the evidence is
  consumed once (`R3-HOST-3`).
- An inbound channel mutation is applied only when the authenticated sender is
  a party of the channel it names (`R3-HOST-8`).
- An abandoned splice attempt releases every resource it took — leaf, in-flight
  entry and channel — and a late `FINALIZED` for a publishable transaction is
  reconciled, not refused (`R3-AUTH-1`).
- A forwarding instruction is honoured only when the message carrying it is
  attributable to the counterparty by signature (`R3-AUTH-3`).
- A signing authorisation names who it authorises and up to what value
  (`R3-HOST-11`).
- A test/dev escape hatch is reachable only from an explicit, logged dependency
  or config field, never from an ambient environment variable (`R3-HOST-12`).

## Notes carried into the fix waves

- **`R3-ANC-10`** is critical on the API contract and latent in deployment: no
  Omnia/VTXO code consumes proofgraph anchors yet. **`R3-ANC-11`** records that
  the "cross-service anchor subjects for Omnia and VTXO" change added only type
  literals; there is no adapter that constructs or re-derives a subject.
- **`R3-DEP-5`** is the R2-SET-3 failure at a call site the original fix did not
  cover (`settlement.ts:884`), not a new depth model.
- **`R3-HOST-4` is the host-side half of `R3-DEP-7`**: the default adapter drops
  `verifyDeposit`, so the deposit gate falls back to a coin object on every real
  host. Fix them together.
- **`R3-HOST-7`** is AUTH-8 unwired: the port is built for the RPC surface but
  never passed to the integration, so peer-driven signing bypasses custody on a
  hosted-custody host. The wiring gate only proves the port is constructed.
- **`R3-HOST-1`** also carries the sibling `FACTORY_CLOSE_FINALIZED` probe from
  T3b; the two auditors converged on the same finding and it was merged, not
  duplicated.
- Sound, no finding: AUTH-9 approval and draft rebuilding (`R3-AUTH` notes),
  proof-anchor replay/idempotency and batch re-derivation, proofgraph cycle
  handling and per-graph scoping, allocation-recovery depth and token filters,
  the VTXO claim's `publicKey`-as-hint rule, `assertSpliceFinalized` /
  `assertVcFinalized` local rebuilding, `confirmUnilateralSettlement` output
  re-derivation, tx-builder draft re-verification, strict canonical hashing, and
  restart resumption of pending settlements, splices, leaves and leases.
- Known, not filed: `settlementVerifier` is absent from `OmniaHostDependencies`
  (a default host can never settle a pool payout); `signingJournal` defaults to
  memory; a `funding_pending` open is not resumed after restart. Availability
  gaps, not wire-reachable acceptance.

Validate with:

```sh
node scripts/audit-ledger.mjs --report
node scripts/audit-ledger.mjs
```
