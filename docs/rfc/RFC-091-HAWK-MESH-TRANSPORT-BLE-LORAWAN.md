# RFC-091 — Hawk Mesh Transport: BLE Direct, BLE Relay and LoRaWAN Fallback

Status: Draft — P0 software and relay fixes landed 2026-12-06; Q1–Q5 decided (owner sign-off pending); platform adapters and hardware gates open
Created: 2026-12-06
Baseline: SDK `6b11806` (`totem-sdk`), Hawk `ad7e76b` (`hawk-node`)
Scope: `@totemsdk/edge-mesh`, `@totemsdk/edge-ble`, `@totemsdk/edge-lorawan`, `@totemsdk/minima-rpc` (read-only), `hawk-node/ble/**`, the two READMEs/RFCs that describe the packet format
Non-goals: gateway-free peer-to-peer LoRa (a raw-LoRa transport is a separate RFC), a general BLE stack for every platform, or changing Minima's P2P protocol
Depends on: RFC-035 (peer coordination), RFC-073 (Hawk command mapping), RFC-078 (fail-closed posture)
References: the 2026-12-05 mesh review (source audit); `hawk-node/ble/`, `packages/edge-mesh`, `packages/edge-ble`, `packages/edge-lorawan`

> **Positioning.** Hawk-to-Hawk and phone-to-Hawk connectivity is currently a
> software-path capability, not a radio capability. The framing and relay logic
> are sound enough to build on, but the BLE executable cannot select BlueZ, the
> SDK has no peripheral role, the relay loop returns the origin's own frame, and
> the LoRaWAN gateway can miss the join it just performed. This RFC freezes the
> wire contract, specifies the fixes in dependency order, and defines hardware
> acceptance tests. It also adds the two things a functional review of this area
> tends to miss: a transport threat model and a size contract for anything that
> claims to be a "signed" LoRaWAN announcement.

---

## 1. Decision

Ship in this order:

1. **BLE direct** — Hawk chooses BlueZ at runtime and the SDK gains a peripheral
   role (Android first). This is the first release milestone: it retires radio,
   firmware, MTU and reconnect risk before any mesh tuning.
2. **BLE relay** — per-peer identity, per-peer reassembly, dedupe before local
   delivery, one hop increment, and no echo back to the source link.
3. **LoRaWAN fallback** — session handling first (listeners before join, a replay
   watermark that survives an ordinary restart), then one serial modem adapter and
   one ChirpStack MQTT adapter.
4. **Chain-tip beacon** — a versioned record and a sync trigger. A received
   beacon never advances Hawk's chain by itself; the normal block validation
   runs first.

Two decisions are deliberately pulled ahead of implementation:

- **Dedupe key.** The seen-set must key on an immutable message identity, not on
  the frame bytes. The hop counter is part of the frame, so hashing the whole
  frame makes every relayed copy a new message.
- **Beacon authentication and size.** A WOTS-signed record cannot fit a LoRaWAN
  payload. The RFC therefore separates an unauthenticated *hint* (LoRaWAN) from
  a signed *record* (fetched over BLE), and requires that split to be explicit.

## 2. Verified current state

All findings below were checked against the baseline commits. "Reporter" marks
behaviour the external review observed at runtime rather than in source; this RFC
treats those as reproducible-at-P0 until the regression test exists.

### 2.0 Verification basis

The external review reports that the three Hawk BLE executables passed, ten SDK
integration/simulator tests passed against these sources, and regenerated packet
vectors matched byte-for-byte. Those claims are **software-path** evidence. This
RFC does not reproduce them; P0 adds the CI tests in §10.1. Over-the-air
interoperability remains unverified and is the §10.2 gate.

### 2.1 Frame format and documentation

| # | Location | Finding | Required correction |
|---|---|---|---|
| D1 | `packages/edge-mesh/src/frame.ts`, `hawk-node/ble/frame_codec.hpp` | The implemented format is **v2, 11-byte header, with a `hops` byte**. `frame.ts`'s module comment says "10-byte header". | Correct the comment; keep 11 bytes. A header-size change requires a version bump (`static_assert` already encodes this in C++). |
| D2 | `packages/edge-mesh/README.md` | The wire-format block says **version 1** and omits `hops`; it still names `test-vectors/mesh-v1.json`. | Document v2: magic, version 2, hops, msgId, seq, total, crc16 (see §4.1). Rename/version the vectors. |
| D3 | `packages/edge-mesh/README.md` example | Calls `relay.add(frame, Date.now())`; the real signature is `add(frame, hops, nowMs)`. | Show the hop argument and state the relay rule. |
| D4 | `packages/edge-mesh/test-vectors/mesh-v1.json` | Schema is `totem-edge-mesh/1` while the codec is v2. Vectors do not appear to exercise hop increments or duplicate-at-different-hop. | Publish `mesh-v2.json` with `totem-edge-mesh/2`; include hop, duplicate, header-corruption, msgId-wrap and fragment-expiry cases. |
| D5 | Hawk mesh RFC | Describes the v1 packet. | Update to v2/11 bytes/hops; same source of truth as the SDK README. |

### 2.2 BLE direct

| # | Location | Finding | Required correction |
|---|---|---|---|
| D6 | `hawk-node/ble/bridge_main.cpp:246` | `hawk-ble-bridge` always constructs `TcpPacketLink`. `HAWK_ENABLE_BLUEZ` builds `hawk_ble_bluez` as a separate static library; the executable never selects it. | Add `--link bluez` (and keep `tcp`/`virtual`), construct `BluezGattClient` through `GattMeshLink`, and fragment against the negotiated MTU. |
| D7 | `hawk-node/ble/bluez_gatt_client.cpp` | Characteristics are selected by UUID across **all** managed objects; the chosen device and service are not part of the match. | Constrain discovery to the selected `Device1` path and the configured service; fail closed on ambiguity. Wait for service discovery before selecting. |
| D8 | `hawk-node/ble/bluez_gatt_client.cpp` | Notification handling checks `PropertiesChanged` on `org.bluez.GattCharacteristic1`. BlueZ emits it on `org.freedesktop.DBus.Properties`, with the interface name as the first argument and the changed dictionary second. | Match the standard signal; read the interface argument, then `Value`. The D-Bus match rule must target `org.freedesktop.DBus.Properties` with `interface='org.bluez.GattCharacteristic1'` as an argument constraint (or filter after receipt). |
| D9 | `hawk-node/ble/bluez_gatt_client.cpp` | A single dispatch thread hands notifications to the bridge; there is no thread-safe queue. | Push into a bounded SPSC/MPSC queue with a drop counter; the bridge drains it. |
| D10 | `hawk-node` build | A standalone GCC 14 build needed `<ctime>` for `clock_gettime`. | Include `<ctime>` (or the correct header) and add a CI job that builds the real executable with `HAWK_ENABLE_BLUEZ=ON`. |
| D11 | `packages/edge-ble/src/transport.ts` | `BleTransportPort` is central-only: scan, connect, discover, read, write, subscribe. No advertise/accept-RX/notify-TX role. | Add a separate `BlePeripheralPort` (propose/register service, RX write callback, TX notify, disconnect). Android implementation first. |
| D12 | `packages/edge-ble/src/mesh-link.ts:36` | `open()` sets `unsubNotify` **before** `await transport.subscribe(...)` and returns early when it is set. A failed first subscribe poisons every retry (reporter observed exactly this). | Subscribe first; set the guard only on success. Make `open()` idempotent and retryable. |
| D13 | `packages/edge-ble/src/mesh-link.ts` | `close()` assumes a subscription exists; a failed open still attempts `unsubscribe`. `send()` reports MTU overflow only through `lastError`; `pump()` drops the whole queue on one write failure. | Make `close()` safe after a failed open; surface write failure to the caller (result or event); requeue/backoff rather than silently dropping. |
| D14 | Both repositories | Service/RX/TX UUIDs are configuration strings with no published canonical values. | Publish one canonical pair (RFC-0018 §6.1, repeated in §5.2) and use it in both repos. **Fixed** on the Hawk side; the SDK peripheral implementation uses it when it lands. |

### 2.3 BLE relay

| # | Location | Finding | Required correction |
|---|---|---|---|
| D15 | `hawk-node/ble/bridge.cpp:35`, `ble/store_forward.cpp` | The bridge delivers an assembled frame to the node **before** the dedupe check, owns one link, and `flush_queue` drains the queue back into that link. Two loopback bridges return the origin's frame to it (reporter). | Dedupe before local delivery, exclude the incoming link, and maintain per-peer queues. |
| D16 | `store-forward.ts` / `store_forward.cpp` | The dedupe key is a hash of the whole frame, including the `hops` byte. Because a relay increments the header, the same message has a different hash at each hop. | Key on an immutable identity (msgId + payload/CRC, excluding `hops`). Document msgId origin-scoping and collisions. |
| D17 | `hawk-node/ble/bridge.cpp` | One reassembler for all peers. Fragments from different peers with colliding `(msgId, seq)` can corrupt one another. | One reassembler per peer connection; key state by peer ID + msgId. |
| D18 | `hawk-node/ble/bridge.cpp` | Greetings/request-reply traffic is not associated with its originating peer; queued work for a disconnected peer is not scoped or expired. | Keep control traffic peer-scoped; retain bounded, expiring work only for relayable announcements; count drops. |
| D19 | `hawk-node/ble/link.hpp` | `Link::send` returns `void`; `Bridge` increments `packets_sent` per attempt. | Return a delivery result (or throw), and count attempts, successes, and drops separately. |

### 2.4 LoRaWAN

| # | Location | Finding | Required correction |
|---|---|---|---|
| D20 | `packages/edge-lorawan/src/gateway.ts:87` | `start()` awaits `joinOtaa`/`activateAbp` **before** registering `onDownlink`/`onJoin`. A modem that joins synchronously emits with no listener; the gateway reports `running` with zero join events (reporter). | Register listeners first, then join; emit a synthetic join observation if the transport reports an already-joined state. |
| D21 | `packages/edge-lorawan/src/replay.ts`, `gateway.ts` | `start()` calls `beginSession()` whenever `currentDevAddr` exists, resetting `maxFrame` to −1 on every restart. A frame accepted before restart is accepted again after it. | Persist the frame-counter watermark across an ordinary restart; reset only for a verified new session (join accept / explicit ABP change). |
| D22 | `packages/edge-lorawan` | The transport is an injected interface; no device or network-server adapter ships. | One USB/serial modem adapter (device) and one ChirpStack MQTT adapter (uplink/downlink). |
| D23 | `packages/edge-lorawan/src/gateway.ts` | Ingest is written per consumer path rather than once-then-fan-out. | Claim each frame once, then distribute the same accepted observation to the beacon and sensor consumers. |

### 2.5 Chain-tip beacon

| # | Location | Finding | Required correction |
|---|---|---|---|
| D24 | `hawk-node/org/minima/system/commands/base/getchaintip.cpp`, `packages/minima-rpc/src/client.ts` | The two tip sources exist but are not connected. | Build the record from the SDK `getTip()`/Hawk `getchaintip`, bound to the local network ID. |
| D25 | Both | A tip record with a WOTS signature cannot fit a LoRaWAN payload (51–242 bytes depending on region/DR; WOTS signatures are kilobytes). | Split hint (LoRaWAN) from signed record (BLE), per §8. |

## 3. Threat model and invariants

**Adversaries.**

1. **A peer on the mesh** — can send well-formed frames, replay frames, lie about
   hops, or flood the queue. Cannot forge a signed application record.
2. **A radio adversary within BLE range** — can inject GATT writes if pairing is
   absent or weak, replay notifications, or cause disconnects.
3. **A LoRaWAN network server / gateway operator** — can deliver, delay or drop
   uplinks/downlinks, and can replay frames within the session window.
4. **A lying local chain provider** — outside this RFC except that the beacon's
   tip is not trusted until the block is fetched and validated.

**Invariants.**

- **M-1** The wire format is v2, 11-byte header, `hops` incremented exactly once
  per relay; a receiver never re-signs a frame.
- **M-2** Duplicate suppression keys on an immutable identity, not on the frame
  bytes; a message is delivered locally at most once per receiver and forwarded
  at most once per link.
- **M-3** A frame is never sent back over the link it arrived on.
- **M-4** Reassembly state is per peer and expires; `msgId` wraparound is handled
  without merging two messages.
- **M-5** A BLE link is retryable: a failed subscribe leaves no poisoned state,
  and a failed write is visible to the caller.
- **M-6** The LoRaWAN frame counter never moves backwards across a restart; a
  session reset requires a verified new session.
- **M-7** A beacon is a **sync hint**. The node advances only after normal block
  validation; an unverified or stale hint cannot move the chain.
- **M-8** No transport claim is stronger than its evidence: "signed" is used only
  for records whose signature fits and is verified; a hint is labelled
  unauthenticated.

## 4. Frame and forwarding contract

### 4.1 Wire format (frozen at v2)

```
offset 0   magic     0xB7
offset 1   version   0x02
offset 2   hops      u8        relays traversed; increments once per relay
offset 3   msgId     u16 BE    origin-scoped message identity
offset 5   seq       u16 BE    fragment index, 0 <= seq < total
offset 7   total     u16 BE    fragment count, 1..65535
offset 9   crc16     u16 BE    CRC-16/CCITT-FALSE over the payload
offset 11  payload
```

The C++ `static_assert(kHeaderBytes == 11)` and the TS `HEADER_BYTES` are the
contract. A change to field widths or order is a version bump.

### 4.2 Immutable identity

The dedupe key is:

```
identity = H(magic, version, msgId, seq, total, crc16, payload)
```

`hops` is excluded. `H` is the existing 64-bit frame hash, upgraded if a
collision analysis requires it. `msgId` is origin-scoped; two origins reusing one
id with identical payload bytes is a hash collision and is treated as a duplicate
(fail closed: drop, count). The RFC records this as an accepted limitation of v2;
a v3 origin field may remove it.

### 4.3 Header integrity

The CRC currently covers the payload only. `seq`, `total` and `msgId` are not
protected, so a relay can steer the reassembler with a modified header. For v2:

- reject `total == 0`, `seq >= total`, `msgId` changes within one assembly;
- on any header mismatch, discard the partial assembly and count a reject;
- BLE link-layer CRC is not a substitute for an end-to-end check.

A v3 may extend the CRC over the header (with a version bump); that is out of
scope here.

### 4.4 Reassembly and queues

- One reassembler per peer; partial assemblies expire (60 s default) and are
  bounded per peer.
- `msgId` is a `u16`: compare with wraparound-safe arithmetic; never treat a
  wrapped id as an older message.
- Queues are bounded by bytes and time. Eviction is counted, not silent.
- Control traffic (greeting, request/reply) is peer-scoped and never broadcast
  to another peer's queue.

## 5. BLE direct

### 5.1 Hawk: select BlueZ at runtime

`hawk-ble-bridge` gains `--link tcp|virtual|bluez` (default `tcp`):

- `--link bluez` constructs `BluezGattClient` with `{ address, service_uuid,
  rx_uuid, tx_uuid }`, wraps it in `GattMeshLink`, and fragments against the
  negotiated MTU (`mtu - ATT_OVERHEAD`).
- BlueZ discovery is scoped: wait for `ServicesResolved`, select the
  characteristic under the configured service, and fail closed if no unique
  match.
- Notifications use `org.freedesktop.DBus.Properties.PropertiesChanged`; the
  handler reads the interface argument, then `Value`; values are queued
  thread-safely for the bridge.
- The executable builds with `HAWK_ENABLE_BLUEZ=ON` in CI; the job runs the
  binary's `--help` and a virtual/loopback smoke path.

### 5.2 SDK: peripheral role and canonical UUIDs

Add a `BlePeripheralPort` alongside `BleTransportPort`:

```ts
interface BlePeripheralPort {
  advertise(serviceUuid: string, options?: { name?: string }): Promise<void>;
  stopAdvertising(): Promise<void>;
  onWrite(handler: (event: { peripheralId: string; characteristicUuid: string; value: Uint8Array }) => void): () => void;
  notify(peripheralId: string, serviceUuid: string, characteristicUuid: string, value: Uint8Array): Promise<void>;
  disconnect(peripheralId: string): Promise<void>;
}
```

Android first (a phone is the second bench device). The service exposes RX
(central→peripheral writes) and TX (peripheral→central notifications). The
canonical triple already exists in RFC-0018 §6.1; the RX/TX values extend that
service's base UUID rather than starting a second namespace, and the Hawk
bridge defaults to them:

| Role | Canonical UUID |
|---|---|
| Service | `6d696e69-6d61-0001-8000-00805f9b34fb` |
| RX (write) | `6d696e69-6d61-0002-8000-00805f9b34fb` |
| TX (notify) | `6d696e69-6d61-0003-8000-00805f9b34fb` |

Both sides enforce `min(mtu - 3, configured payload)`; the fragmenter is
constructed with the negotiated value, not a hard-coded 185.

### 5.3 Link lifecycle

`BleMeshLink.open()`:

1. if already subscribed, return;
2. call `transport.subscribe(...)` and only then set the guard;
3. on failure, leave no guard, propagate the error, and allow retry.

`close()` unsubscribes only when a subscription exists. `send()` returns a
result; a failed write is visible (`lastError` plus an event/result), and the
pump backs off/requeues rather than dropping the whole queue. MTU is re-read on
reconnect.

### 5.4 Pairing and authentication

BLE pairing/bonding is required for the direct link (Just Works is not
authentication). The RFC requires the platform to expose the pairing state and
fails closed if the link is unpaired. Frame-level authentication is a separate
decision (§9): the application payload may be signed, but the transport itself
is not.

## 6. BLE relay

The bridge becomes peer-aware:

- each `Link` has a peer ID; each connection gets its own reassembler and queue;
- on receive: reassemble → **dedupe on the immutable identity** → deliver locally
  once → enqueue for every other peer, incrementing `hops` exactly once;
- never enqueue back to the incoming link;
- control traffic is associated with the peer that sent it;
- queued announcements for a disconnected peer expire; work is bounded per peer;
- stats: `packets_received`, `frames_to_node`, `frames_from_node`,
  `duplicates`, `hop_limited`, `writes_attempted`, `writes_succeeded`,
  `writes_dropped`, per peer.

`Link::send` returns a result so a failed write is counted, not assumed. A
two-bridge loopback test asserts **no echo** at the origin and exactly one
delivery at the destination.

## 7. LoRaWAN

Activation, confirmed/unconfirmed sends and frame-counter tracking already exist
behind the injected transport and are preserved. What is missing is a real
device/network-server adapter and a correct session lifecycle; **session handling
ships first**, before either adapter.

### 7.1 Gateway lifecycle

`start()` order:

1. register `onDownlink`, `onJoin`, `onError`;
2. load the persisted session for the devAddr (if any);
3. join/activate;
4. if the transport reports already-joined, emit the join observation locally;
5. `status = 'running'`.

`stop()` unsubscribes and persists the session state.

### 7.2 Replay

Persist `{ devAddr, epoch, maxFrame, updatedAt }` through
`@totemsdk/storage` (the existing CAS store is the model). On restart, load and
keep `maxFrame`; reset only on a verified new session (join accept, or an
explicit ABP session change supplied by the operator). `claimFrame` is a CAS on
`maxFrame`; a replayed counter is refused, not merely logged. The same accepted
frame is fanned out once to every consumer.

### 7.3 Adapters

- **Device:** one USB/serial modem adapter (AT or the module's binary protocol),
  covering join, confirmed/unconfirmed uplink, downlink callback and frame-counter
  reporting.
- **Network server:** one ChirpStack MQTT adapter — subscribe to
  `application/<app>/device/<devEui>/rx`, publish and **schedule downlinks** on
  `.../tx`, map `fCnt`, `confirmed`, `data`, `rxInfo` (SNR/RSSI) and the join
  event.
- Both are adapters over the existing `LorawanTransport` seam; no protocol logic
  moves into the adapters.

### 7.4 Airtime

Beacon cadence is governed by the region's duty cycle (1% in EU868) and the
uplink payload limit. The scheduler coalesces tip changes and refuses a cadence
that exceeds the configured budget. The budget is configuration, not a constant.

## 8. Chain-tip beacon

### 8.1 Hint (LoRaWAN)

A short, **unauthenticated** frame:

```
version u8 | networkId u32 | height u32 | tag u64
```

`tag` is a truncated hash of the tip (or of the signed record) so a receiver can
tell whether it already has it. The encoded hint is checked against the active
region/data-rate payload limit before send. The hint is rate-limited and bounded;
a forged hint can at most trigger a fetch. It is never used to advance the
chain.

### 8.2 Signed record (BLE)

```
version u8 | networkId u32 | height u32 | tipHash 32 | prevHash 32 |
freshness u64 (generatedAt) | signerKeyId 32 | signature
```

The signature scheme is decided in §13 Q1: a 64-byte Ed25519-style signature
over the canonical record, under a beacon key separate from the wallet's WOTS
identity, with its key id published. The record is 177 bytes, so it fits
EU868 DR4+ and US915 DR3+ if a region ever wants to carry it; below that the
hint triggers a BLE fetch. A WOTS proof cannot travel over LoRaWAN at all.

A received record is verified against the pinned beacon key, checked for
freshness (bounded age, monotonic height), then used only as a **reconnect and
sync trigger**: Hawk fetches the block, validates it normally, and advances its
tip. A failed validation discards the record and counts it.

## 9. Transport security

This section is normative for the release milestone.

1. **BLE pairing.** Direct links require pairing/bonding; the link reports the
   pairing state and fails closed when unpaired. Just Works is not authentication.
2. **Frame authentication.** The mesh transport has CRC-16 only. §13 Q2 decides
   application-level signing: every relayable application payload is signed and
   the receiver verifies before acting, matching the signed-beacon model. No
   per-frame MAC is added: it would need a mesh-wide key with no provisioning
   story. CRC-16 is never described as authentication.
3. **Replay.** The dedupe TTL is not a replay window. Signed payloads carry a
   sequence/time and are refused outside it; LoRaWAN uses the frame-counter
   watermark across restart.
4. **Flood control.** Per-peer queue bounds, per-peer rate limits, and a global
   admission cap. Eviction and drops are counted; an attacker cannot silently
   evict a real announcement without a counter moving.
5. **Key management.** The beacon key, the mesh session key (if used) and the
   wallet WOTS identity are distinct; rotation and revocation are documented.
6. **No prompt-driven behaviour.** Frames and records are data. Nothing in a
   received frame may cause a file write, install, or network fetch outside the
   declared sync path.

## 10. Acceptance tests

### 10.1 Software (must run in CI)

- v2 vectors: fragmentation/reassembly, hop increment, duplicate at different
  hops, header corruption, `msgId` wraparound, fragment expiry.
- Two-bridge loopback: A→B delivery once; A receives no echo; B off stops
  delivery; B returns and an unexpired announcement arrives once.
- `BleMeshLink`: failed subscribe then successful retry; failed write visible;
  MTU renegotiation.
- BlueZ: build the real executable with `HAWK_ENABLE_BLUEZ=ON`; run `--help`; run
  the scoped-discovery unit test (device + service + UUID).
- LoRaWAN: join-before-listeners regression; restart does not re-accept an old
  frame counter; verified session reset does.
- Beacon: record size budget per region/DR; stale/unverified hint cannot move
  the tip.

### 10.2 Hardware

| Capability | Acceptance |
|---|---|
| **Direct BLE** | Linux Hawk host and Android peer exchange a fragmented frame in both directions, disconnect, reconnect, exchange another. Two Hawk nodes then sync a known block over that path and report the same tip hash. |
| **BLE mesh** | A and C have no direct link. With B forwarding, C receives exactly one copy and A gets no echo. With B off, delivery stops. When B returns, an unexpired queued announcement arrives once. |
| **LoRaWAN fallback** | A regional modem sends a tip hint through a real gateway to a local ChirpStack with internet disconnected. The receiver fetches the signed record over BLE, verifies it, ignores a duplicate after restart, and catches up over BLE. |

**Milestone gate:** the direct-BLE hardware test is the first release. It gives
a usable phone-to-Hawk link and retires the radio, firmware, MTU and reconnect
questions before mesh routing is tuned. The mesh and LoRaWAN gates follow;
neither ships before its regression tests and its security decision (§9.2) are
in place.

## 11. Documentation corrections

1. `packages/edge-mesh/README.md`: v2, 11-byte header, `hops`, correct example,
   `mesh-v2` vectors.
2. `packages/edge-mesh/src/frame.ts`: "10-byte" → "11-byte".
3. Hawk mesh RFC: v2 format and hop rule.
4. Publish the canonical service/RX/TX UUIDs in one place and reference them from
   both repos.
5. State the hint/record distinction wherever a LoRaWAN "signed announcement" is
   mentioned.

## 12. Compatibility and migration

- v1 frames are not accepted by the v2 decoder; the version byte already
  rejects them. No dual-version path is required.
- The packet vectors are regenerated from the C++ reference and must match the
  TS implementation byte-for-byte; a mismatch fails CI.
- The header layout and the hop rule are frozen for v2. Any change requires a
  version bump, new vectors, and a migration note.
- Existing `--link tcp` and `--link virtual` behaviour is preserved.

## 13. Decisions

These were open questions in the first draft. They are now decided; each is
reviewable independently, and none blocks the P0 SDK fixes already landed.

| # | Decision | Rationale and consequence |
|---|---|---|
| Q1 | A **compact Ed25519-style signed record** (64-byte signature) over BLE, under a beacon key distinct from the wallet's WOTS identity. LoRaWAN carries the unauthenticated hint. | A WOTS signature is kilobytes and cannot fit any LoRaWAN payload. Reusing the wallet identity for a broadcast would link the wallet to a physical location and a public beacon; the beacon key has its own id (§8.2). WOTS remains available over BLE if the record can be made to fit; the hint stays a hint. |
| Q2 | **Application-level signing**; no per-frame MAC. CRC-16 is never described as authentication. | A per-frame MAC needs a mesh-wide session key and a provisioning/rotation story that does not exist. A shared key distributed to every peer is a weak boundary and would still not stop a compromised peer. Signing the payload is verifiable end to end and matches the beacon model. |
| Q3 | **Bonded-only** direct links. An unpaired link fails closed; Just Works is not authentication. | The direct link carries node traffic to a phone. Just Works gives encryption without identity, so an in-range adversary can impersonate the peripheral. Bonding is one operator action and is the minimum that makes "paired" meaningful. |
| Q4 | The **hint fits every region and data rate** (17 bytes ≤ US915 DR0's 19). A **signed record** needs a ≥177-byte payload, i.e. EU868 DR4+ or US915 DR3+; below that the record is fetched over BLE. | The constraint belongs to the record, not the hint. Refusing a whole region would remove the fallback where it is most useful; the encoder checks the active limit and the sender falls back to a hint plus a BLE fetch. |
| Q5 | **No v3 origin field yet.** Two origins that reuse one `msgId` with identical payload bytes are treated as one message: the duplicate is dropped and counted. | The transport does not authenticate the origin, so an origin field would only separate honest collisions. Version 2 is frozen; a v3 can add the field with the origin signature that would make it meaningful. |

## 14. P0 implementation status (SDK)

Both sides of the contract are now implemented. Each SDK defect has a test that
was observed red against the previous source and green after the fix; the three
new properties are catalogued as `STATE-9`, `STATE-10` and `PORT-5` and are
covered by the mutation gate (75 rows, 75 red). The Hawk relay's two behavioural
fixes (dedupe-before-delivery and per-peer reassembly) were also checked by
reverting them and observing the cited checks fail.

| Item | State | Evidence |
|---|---|---|
| D1 `frame.ts` "10-byte" comment | fixed | `packages/edge-mesh/src/frame.ts` |
| D2 README v1 / missing `hops` | fixed | `packages/edge-mesh/README.md` wire-format table |
| D3 README `add(frame, Date.now())` | fixed | README quick start passes the hop count |
| D4 vector naming and coverage | fixed | `test-vectors/mesh-v2.json`, schema `totem-edge-mesh/2`, `cases.reject` / `cases.identity` / `cases.msgIdWrap` |
| D12 `BleMeshLink.open()` poisoning retries | fixed | `BleMeshLink > a failed subscribe leaves the link retryable` (`PORT-5`) |
| D13 silent write loss, unsafe close, fixed MTU | fixed | `a failed write stays queued and is visible to the caller`; `setMtu renegotiates the payload limit` |
| D16 hop-dependent dedupe key | fixed | `identityHash`; `edge-mesh behaviour > the relay dedupe key ignores the hop counter` (`STATE-9`) |
| D20 join before listeners | fixed | `observes a join that the transport emits synchronously from joinOtaa` |
| D21 restart resets the watermark | fixed | `resumeSession`; `edge-lorawan gateway > keeps the frame-counter watermark across an ordinary restart` (`STATE-10`) |
| D5 Hawk RFC describes v1 | fixed | RFC-0018 §6 now documents v2/11 bytes/`hops`; the `networks/totem` submodule mirror still needs the same edit |
| D6 no BlueZ link selection | fixed | `hawk-ble-bridge --link tcp\|virtual\|fake\|bluez`, with `--device/--service-uuid/--rx-uuid/--tx-uuid`; a non-BlueZ build refuses `--link bluez` before dialing the node |
| D7 unscoped discovery | fixed | `bluez_gatt_resolve` scopes service and characteristics to the device, fails closed on ambiguity; `ServicesResolved` is awaited; `test_ble_bluez_resolve` |
| D8 wrong `PropertiesChanged` interface | fixed | match rule targets `org.freedesktop.DBus.Properties` with `arg0`; the handler reads the interface argument before `Value` |
| D9 unsynchronised notification queue | fixed | `GattMeshLink` inbox is mutex-protected, bounded at 256 packets, and counts `inbox_dropped` |
| D10 missing `<ctime>` / no BlueZ CI | fixed | `<ctime>` included; the `ble-bluez` job builds with `HAWK_ENABLE_BLUEZ=ON` and runs the BLE suites |
| D14 canonical UUIDs | fixed | RFC-0018 §6.1 triple is the bridge default |
| D15 deliver-before-dedupe / echo | fixed | `Bridge::drain_link` deduplicates before delivery; `test_ble_bridge` loop case (reverting it fails the check) |
| D17 one reassembler for all peers | fixed | per-peer `Reassembler`; interleaved same-`msg_id` test (a shared reassembler loses one frame) |
| D18 unowned queued work | fixed | entry origin + per-peer sequence cursor; excludes the source link, replays to a returning peer once, expires by TTL |
| D19 `send` returns void | fixed | `Link::send` returns `bool`; `writes_attempted/succeeded/dropped` are counted per peer and in aggregate |
| D11 peripheral role | interface + link landed | `BlePeripheralPort`, `BlePeripheralLink`, canonical UUIDs; `BlePeripheralLink > a failed advertise leaves the link retryable` (`PORT-6`); the Android/CoreBluetooth adapter is the platform milestone |
| D22 device and network-server adapters | landed over injected ports | `createChirpStackTransport` (uplink/join/txack, base64, downlink publish) and `createSerialModemTransport` + `referenceAtProfile` (one command in flight, timeouts, URC dispatch); a real modem and broker run remains |
| D23 claim once, then fan out | fixed | `LorawanGateway.onDownlink/onJoin`; the sensor bridge consumes the gateway instead of claiming again; `claims once and fans out to a gateway and a sensor consumer` (`STATE-11`) |
| D24/D25 beacon hint and record | format and decision landed | `beacon.ts`: 17-byte unauthenticated hint, 177-byte signed record, pinned key id, freshness, and a `fetch`-only decision; binding `getTip()` and carrying the record over BLE remain |

Deliberately still open:

- **D11 platform adapter.** The port and the shared link policy are in the SDK;
  the Android `BluetoothGattServer` and CoreBluetooth `CBPeripheralManager`
  adapters are the hardware milestone.
- **D18 greeting classification is implemented** (`frame_class`: NLA/type-byte
  classification, peer-scoped control traffic, session target, fail-closed for
  unknown types). A multi-peer bridge still cannot route a node-originated
  greeting once the session peer has changed for other reasons; the bridge
  documents `control_unroutable` instead of guessing.
- **D22 hardware validation.** The serial profile is a reference AT dialect and
  the ChirpStack mapping assumes the v4 JSON codec; both need a real modem and
  broker before a release claim.
- **D24 tip source.** The record/hint encoding and the fetch-only decision
  exist; reading the tip from `getTip()`/`getchaintip` and shipping the record
  over BLE is the remaining integration.
- **D25 key provisioning.** Q1 fixes the scheme (compact signature, separate
  beacon key); key issuance, pinning and rotation are operational work.

## Appendix A — coverage of the source review

Every item in the 2026-12-05 review maps here; nothing is silently dropped.

| Source item | RFC section |
|---|---|
| Reviewer's software-path runs (3 Hawk executables, 10 SDK tests, byte-identical vectors); OTA unverified | §2.0, §10 |
| v2 / 11 bytes / hop counter is the real format; keep it | §4.1, D1 |
| Hawk RFC and SDK README describe v1 | §11, D2, D5 |
| SDK example omits `hops` | §11, D3 |
| Hawk `--link bluez`, negotiated MTU | §5.1, D6 |
| BlueZ service discovery / characteristic scoping | §5.1, D7 |
| BlueZ `PropertiesChanged` interface and argument | §5.1, D8 |
| Thread-safe notification queue | §5.1, D9 |
| `<ctime>` / Linux CI build | §5.1, D10 |
| SDK peripheral interface (Android first) | §5.2, D11 |
| Publish service/RX/TX UUIDs; enforce payload limit | §5.2, D14 |
| `BleMeshLink.open()` retry bug; failed writes visible | §5.3, §10.1, D12, D13 |
| Per-peer ID and reassembler | §6, D17 |
| Duplicate suppression before local delivery | §6, D15, D16 |
| Exclude the incoming link; increment hops once | §6, D15 |
| Bounded, expiring work for disconnected peers | §6, D18 |
| Greetings/request-reply peer association | §6, D18 |
| Count writes separately from attempts/drops | §6, D19 |
| LoRaWAN listeners before join | §7.1, D20 |
| Frame-counter watermark across restart; reset only for a new session | §7.2, D21 |
| USB/serial modem adapter + ChirpStack MQTT adapter | §7.3, D22 |
| Accept each frame once, then fan out | §7.2, D23 |
| Chain-tip record from `getTip()`/`getchaintip`; versioned/authenticated | §8, D24 |
| Coalesce tip changes; size vs region/DR | §7.4, §8, D25 |
| Hint when the signed record cannot fit; fetch over BLE | §8 |
| Beacon triggers sync; normal validation before advancing | §8, M-7 |
| Raw-LoRa peer-to-peer is a separate RFC | Non-goals |
| Direct-BLE hardware test as first milestone | §10.2 |
| BLE mesh / LoRaWAN acceptance tables | §10.2 |
| Three-device relaying (A, B, C) | §1, §10.2 |
| Session handling before the LoRaWAN adapters | §1, §7 |
| Existing activation / confirmed / unconfirmed / frame-counter handling preserved | §7 |
| Reconnect-and-sync decision from a beacon | §8.2 |
| Freshness and signer identity in the record | §8.2 |

## Appendix B — additions from this review

The source review is functionally accurate. This RFC adds five items it did not
cover:

1. **The dedupe key itself is hop-dependent** (D16), which is the root cause of
   the echo, not only the delivery order.
2. **The header is not integrity-protected** (§4.3): CRC-16 covers the payload,
   so `seq`/`total` can be steered by a relay.
3. **Transport security is a milestone gate** (§9): pairing, frame
   authentication, replay and flood control.
4. **The LoRaWAN signature-size contradiction** (D25, §8): a WOTS record cannot
   fit; the hint/record split is mandatory.
5. **Smaller drift**: the `frame.ts` "10-byte" comment, the `mesh-v1.json`
   schema naming, `msgId` wraparound, MTU renegotiation on reconnect, and
   LoRaWAN duty-cycle budgeting.
