# Omnia R3 — consolidated ledger

Audit `2026-12-omnia-r3`, frozen at `3c2e686f`. Contract:
[`SCOPE.md`](SCOPE.md). Machine-readable source: [`findings.json`](findings.json),
validated by `scripts/audit-ledger.mjs`.

## Counts

| Severity | Count | | Status | Count |
|---|---:|---|---|---:|
| critical | 2 | | fixed | 12 |
| high | 22 | | open | 23 |
| medium | 10 | | claimed | 0 |
| low | 1 | | | |
| **total** | **35** | | | |

Wave 3 is in progress. The first fix batch (`48fdf87e`) closed 12 findings:
proofgraph anchor identity/observation (ANC-7..10, ANC-12), the proof-anchor
lifecycle (ANC-1..6) and the relay rollback (AUTH-4). Each has a regression
test that was observed red before the fix.

## T1 — Anchoring

Proof anchoring and the proofgraph anchor surface. The through-line is that **status is asserted, not observed**.

| Id | Sev | Status | Package | Finding | Probe |
|---|---|---|---|---|---|
| `R3-ANC-1` | high | fixed `48fdf87e` | `proof-anchor` | recover() blind-writes 'ambiguous' over a concurrent submission and drops its txId | `probes/anc-1-recover-clobbers-submitted.cjs` |
| `R3-ANC-10` | critical | fixed `48fdf87e` | `proofgraph` | The hash that is verified comes from node.data, not refId — one root is validated by another transaction | `probes/pg-9-verified-hash-not-refid.cjs` |
| `R3-ANC-11` | high | open | `proofgraph` | The Omnia/VTXO anchor subject is unauthenticated free text and can be re-pointed at any channel or coin | `probes/pg-10-subject-not-bound.cjs` |
| `R3-ANC-12` | medium | fixed `48fdf87e` | `proofgraph` | Imported graphs may carry duplicate ids/refIds and contradicting anchor records; queries disagree | `probes/pg-11-import-identity.cjs` |
| `R3-ANC-2` | high | fixed `48fdf87e` | `proof-anchor` | A check() computed before a reorg overwrites 'reorged' back to 'confirmed' | `probes/anc-2-stale-check-resurrects-reorg.cjs` |
| `R3-ANC-3` | high | fixed `48fdf87e` | `proof-anchor` | FinalityPolicy.minConfirmations is enforced only inside the native adapter | `probes/anc-3-integritas-confirms-without-depth.cjs` |
| `R3-ANC-4` | medium | fixed `48fdf87e` | `proof-anchor` | The recorded txId can be replaced by check(), and non-batch verify() echoes an unjudged verdict | `probes/anc-4-txid-equivocation.cjs` |
| `R3-ANC-5` | high | fixed `48fdf87e` | `proof-anchor` | native-node check() confirms without reading the committed state, and reads a lookup miss as a reorg | `probes/anc-5-native-confirms-without-state.cjs` |
| `R3-ANC-6` | medium | fixed `48fdf87e` | `proof-anchor` | A failed index write after the record CAS is reported as provider ambiguity, discarding the accepted txId | `probes/anc-6-index-failure-drops-txid.cjs` |
| `R3-ANC-7` | high | fixed `48fdf87e` | `proofgraph` | Anchor 'confirmed' is caller-asserted, and a failed verification never takes it back | `probes/pg-6-caller-asserted-confirmed.cjs` |
| `R3-ANC-8` | high | fixed `48fdf87e` | `proofgraph` | Anchor status is write-once: a reorg can never be recorded, nor a later confirmation | `probes/pg-7-reorg-not-downgraded.cjs` |
| `R3-ANC-9` | high | fixed `48fdf87e` | `proofgraph` | 'skipped' is not folded into 'valid': an anchor that was never checked verifies as confirmed | `probes/pg-8-skipped-anchors-valid.cjs` |
## T2 — Authorization

Splice acceptance and relay forwarding. The AUTH-9 approval gate holds; the defects are in what an abandoned attempt leaves behind, what a restart forgets, and what the relay treats as identity.

| Id | Sev | Status | Package | Finding | Probe |
|---|---|---|---|---|---|
| `R3-AUTH-1` | high | open | `omnia-splice` | The reservation-TTL burn abandons a splice but leaves the channel quiesced with no local way out | `probes/spl-1-ttl-burn-strands-channel.cjs` |
| `R3-AUTH-2` | high | open | `omnia-splice` | CONC-9 in-flight guard is memory-only: a restart re-admits a second splice that spends the same coin at the same sequence | `probes/spl-2-restart-second-splice.cjs` |
| `R3-AUTH-3` | high | open | `omnia-relay` | A forward instruction is honoured from an unsigned STATE_UPDATE whose only identity is the relay's unauthenticated env.from header | `probes/spl-3-unsigned-forward-instruction.cjs` |
| `R3-AUTH-4` | high | fixed `48fdf87e` | `omnia-relay` | The ACK-timeout rollback writes back a stale snapshot, regressing the sequence below a signed one and sealing the channel | `probes/spl-4-payrollback-regression.cjs` |
## T3 — Host trust

The constructed host: which verifier is actually supplied, which peer is actually bound, and which lock a peer can choose.

| Id | Sev | Status | Package | Finding | Probe |
|---|---|---|---|---|---|
| `R3-HOST-1` | critical | open | `omnia-host` | FACTORY_CLOSE_FINALIZED binds the split but not the transaction: a peer closes the factory with any mined txid | `probes/host-1-factory-close-txid-unbound.cjs` |
| `R3-HOST-10` | medium | open | `omnia-host` | The factory-lock key is taken from the peer's channelId, so messages for one factory never share a critical section | `probes/life-10-factory-lock-key-peer-chosen.cjs` |
| `R3-HOST-11` | medium | open | `omnia-host` | OMNIA_FACTORY_AUTO_APPROVE=true alone is an unbounded, any-peer authorisation for factory signing | `probes/life-11-auto-approve-without-bound.cjs` |
| `R3-HOST-12` | low | open | `omnia-host` | allowShortContestDelay is reachable from a bare environment variable on the network-facing host | `probes/life-12-short-contest-delay-env.cjs` |
| `R3-HOST-2` | high | open | `omnia-host` | settlementInclusion confirms any provider body at the settlement txid and never checks the settlement outputs | `probes/host-2-inclusion-body-not-settlement.cjs` |
| `R3-HOST-3` | high | open | `omnia-host` | Allocation recovery accepts a body it never bound to evidenceRef, and one payout can release every later allocation | `probes/host-3-allocation-evidence-unbound.cjs` |
| `R3-HOST-4` | high | open | `omnia-host` | The default chain adapter drops verifyDeposit, so the host's deposit gate never reads a coin proof | `probes/host-4-default-adapter-drops-verifydeposit.cjs` |
| `R3-HOST-5` | medium | open | `omnia-host` | The canonical VTXO claim preimage names no payee, so one signed claim authorises any destination | `probes/host-5-claim-preimage-no-payee.cjs` |
| `R3-HOST-6` | high | open | `omnia-host` | completeVtxoExit takes the required confirmation depth from the request, so a zero-confirmation exit becomes final | `probes/host-6-vtxo-exit-caller-depth.cjs` |
| `R3-HOST-7` | high | open | `omnia-host` | The host builds a SignerPort for the RPC surface but never gives it to the peer handlers, so peer-driven signatures bypass custody/policy | `probes/life-7-signer-port-not-wired.cjs` |
| `R3-HOST-8` | medium | open | `omnia-host` | SETTLEMENT_PROPOSAL is co-signed without binding the sending peer to a party of the channel it names | `probes/life-8-settlement-no-peer-binding.cjs` |
| `R3-HOST-9` | high | open | `omnia-host` | Factory/VC proposal idempotency is keyed by the peer-chosen nonce, so re-delivery signs again and burns another WOTS leaf | `probes/life-9-nonce-keyed-factory-replay.cjs` |
## T4 — Dependency boundary

What an implementation of `chain-provider` / `minima-rpc` may lie about, and which call sites trust the answer.

| Id | Sev | Status | Package | Finding | Probe |
|---|---|---|---|---|---|
| `R3-DEP-1` | medium | open | `chain-provider` | Provider adapters synthesise identity fields callers compare, making response binding unprovable | `probes/dep-1-request-echo-identity.cjs` |
| `R3-DEP-2` | high | open | `chain-provider` | getAddressInfo never binds the returned WOTS key to the address, so any key can speak for any address | `probes/dep-2-addressinfo-key-unbound.cjs` |
| `R3-DEP-3` | high | open | `chain-provider` | Transport failures are erased to null, so a 500/timeout is reported as a reorged anchor | `probes/dep-3-rpc-error-is-reorged.cjs` |
| `R3-DEP-4` | medium | open | `minima-rpc` | A 200 with a non-JSON body is returned as data: string-as-coin-list and a false broadcast success | `probes/dep-4-nonjson-is-data.cjs` |
| `R3-DEP-5` | high | open | `chain-provider` | Confirmation depth is a bare provider integer: a future or zero block becomes a confirmation | `probes/dep-5-future-block-confirmed.cjs` |
| `R3-DEP-6` | medium | open | `chain-provider` | The deposit gate uses a prefix-tolerant amount parser: '1e6' passes and a negative claim disables the gate | `probes/dep-6-amount-parser-split.cjs` |
| `R3-DEP-7` | high | open | `chain-provider` | Deposit verification reads coinproof.coin and discards coinproof.proof, so a fabricated coin is reported chain-confirmed | `probes/dep-7-deposit-ignores-coinproof.cjs` |

## Invariant candidates

Ids are assigned when the test and mutation entry exist.

- An anchor is verified under the identifier the graph reports; `data.hash`
  cannot substitute for `refId`.
- An anchor is `confirmed` only with a txId and confirmation depth; a reorg is
  recordable and a later confirmation can follow it.
- A skipped anchor does not report `valid`.
- A stale observation cannot overwrite a record another observation advanced.
- `recover()` escalates only the lease it observed.
- Finality is enforced at the service boundary, not only by an adapter.
- A native check requires the committed state output before `confirmed`.
- The submitted anchor txId is immutable; `verify()` judges the provider's
  answer instead of echoing it.
- A failed update rolls back from the live entry and never behind a sequence
  this process signed.

Pending: Wave 3 still has HOST-1 (critical), HOST-2..9, AUTH-1..3, DEP-1..7 and
ANC-11 open.

Validate with:

```sh
node scripts/audit-ledger.mjs --report
node scripts/audit-ledger.mjs
```
