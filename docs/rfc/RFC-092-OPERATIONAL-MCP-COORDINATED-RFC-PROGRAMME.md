# RFC-092 — Totem Operational MCP: Coordinated RFC Programme

**Status:** Draft v0.1 — programme RFC for maintainer review; proposes TOM-001–TOM-010 with identifiers unallocated; no implementation authorised.
**Priority:** P0 programme
**Created:** 2026-12-18
**Authors:** Totem SDK Contributors
**Depends on:** RFC-011, RFC-022, RFC-022 Amendment A, RFC-023, RFC-058, RFC-061, RFC-073
**References:** RFC-010, RFC-039, RFC-047, RFC-077, RFC-078, RFC-081, RFC-091; TVI-A1 (draft); MCP 2025-11-25 and 2026-07-28 security considerations; W3C Secure Payment Confirmation candidate recommendation
**Touches:** `@totemsdk/mcp-runtime` (proposed), `connect`, `edge`, `agent-policy`, `authority`, `decision`, `act-core`, `proof`, `experience`, `storage`, `manifest`, `identity`, `lookup-*`, `omnia*`; Hawk native MCP/sidecar; Axia customer runtime; TAUX; domain product adapters
**Proposed companion series:** TOM-001–TOM-010 (unallocated RFC identifiers)

---

## 1. Executive decision

Totem MCP becomes both the developer distribution surface and the operational integration surface, through two distinct interfaces that share SDK definitions:

- **Build MCP** — the existing SDK MCP for discovery, planning, source knowledge and scaffolding. It is not a live operational authority.
- **Operate MCP** — a new governed, transport-neutral runtime exposed through an MCP adapter. It reuses SDK action definitions, authority, policy, proof and effect semantics.

Hawk's existing native operational MCP is completed through integration with a local governed runtime, rather than replaced. Axia exposes a customer-facing runtime plane distinct from its infrastructure/admin MCP. Independent providers can implement the same contracts. TAUX contributes independent authorisation ceremonies and verifiable evidence. Runtime policy and the signer/device boundary remain the final enforcement points.

This is one coordinated programme, not ten disconnected feature proposals. The first successful milestone is:

> A single authorised, resumable Omnia workflow exercised through the same logical MCP tools on Hawk and Axia, with a TAUX receipt independently verified and reconciled to actual effects.

A simulated industrial act-core workflow then proves broader applicability.

No production write exposure occurs before end-to-end conformance and security review. Rollout is staged: read-only, prepare-only, restricted sandbox dispatch, then explicit production enablement.

---

## 2. Scope, non-goals and operating principles

### In scope

- Transport-neutral operational contracts owned by the SDK.
- One versioned action/capability registry reused by MCP, providers and domain profiles.
- Durable prepare, authorise, dispatch, reconcile and settle lifecycle with resumable operations.
- Independent authorisation ceremonies and verifiable intent receipts.
- Provider implementations for Hawk (local/native), Axia (customer runtime) and independent providers.
- Cross-provider conformance vectors, portable evidence and staged pilots.

### Non-goals

- Exposing every SDK export or arbitrary shell, SQL or code execution.
- Exposing raw keys, raw signing APIs or unrestricted WOTS leases.
- Mandatory blockchain anchoring of every workflow event.
- Requiring Hawk or Axia specifically.
- Making the builder service a custody platform.
- Claiming human mental intent, legal signature validity or proof of understanding from a UI event.

### Programme invariants

1. **One immutable prepared effects commitment.** Authorise effects, not prose. No effect widening at dispatch.
2. **Capability is not permission; permission is not current authority.** Scope, identity, mandate, policy, custody mode, resource and evidence are checked independently.
3. **Enforcement happens at every effect boundary.** MCP, direct API, native command, background job and UI paths must reach equivalent controls.
4. **No second ledger, signing scheme or canonicalizer.** New digests use approved TVI-A1 encoding/domain/schema/version bindings; until registered, prototype digests are explicitly non-production.
5. **Replay and concurrency are governed atomically.** Approvals are single-use; reservations and dispatch claims are atomic or use a verified recovery protocol.
6. **Uncertainty is held, not guessed.** Ambiguous dispatch remains held for reconciliation and is never blindly retried as a new action.
7. **Evidence is bounded by assurance.** Receipts, proofs and timestamps say what was verified, by whom, under which trust policy, and what remains unknown.
8. **No automatic safety downgrade.** Unsupported platforms, stale manifests, revoked authority and unknown critical fields fail closed.

---

## 3. Architecture and tool boundaries

```mermaid
flowchart TD
  A[Agent or application] --> B[Build MCP: source and knowledge]
  A --> O[Operate MCP: tenant-scoped transport]
  O --> R[SDK governed workflow runtime]
  R --> X[TAUX independent confirmation]
  X --> R
  R --> P[Provider and signer enforcement]
  P --> H[Hawk local]
  P --> AX[Axia customer runtime]
  P --> S[Independent or device runtime]
  R --> E[SDK artifacts, proofs and experience evidence]
```

- **Build MCP** indexes SDK knowledge and scaffolds projects. It cannot mint operational credentials or turn untrusted scaffold instructions into execution.
- **Operate MCP** (`@totemsdk/mcp-runtime`, proposed name) is a transport adapter that translates MCP calls into transport-neutral SDK interfaces. It owns authentication-context injection, schema validation, error mapping, audit/metrics and bounded tool discovery.
- **SDK governed workflow runtime** owns preparation, policy, authorisation, reservations, dispatch, reconciliation and evidence. It does not execute provider effects directly.
- **TAUX** owns independent presentation/ceremony evidence and verification adapters. It does not make policy decisions or sign effects.
- **Provider/signer** independently verifies applicable authority, prepared digest, current preconditions and local/device constraints at the final effect boundary.
- **Domain product** owns action semantics and trusted effect extraction.

The same logical operation must have equivalent semantics on every conforming provider. Provider identity, route, custody and transport envelope remain explicit bindings.

---

## 4. Operating conventions

These requirements are normative proposals for review.

### Wire objects

- Versioned, closed schemas with bounded lengths/counts.
- No implicit coercion, undefined values or floating-point monetary/security quantities.
- Integer quantities use canonical decimal atomic-unit strings.
- Time uses an explicit integer epoch-ms string or another registered timestamp representation.
- Separate types for correlation IDs, resource IDs, provider IDs, tenant IDs and cryptographic digests.
- All identity claims derive from validated credentials/session context, never caller-controlled parameters.
- Digests are typed references, not unlabelled hex.

Illustrative shapes (not compilable interfaces; names and schema IDs require allocation):

```ts
type DigestRef = {
  encodingId: string;
  schemaId: string;
  domainId: string;
  hashAlgorithm: string;
  digest: string;
};

type ResourceRef = { namespace: string; id: string; network?: string };
type OperationRef = { providerId: string; operationId: string };

type Result<T> =
  | { status: "ok"; data: T; traceId: string }
  | { status: "error"; code: string; retryable: boolean; traceId: string };
```

### MCP tool surface v1

Exact wire names and schemas follow the selected MCP revision and mapper. Names below are stable logical names.

| Tool | Inputs beyond authenticated context | Result |
| --- | --- | --- |
| `totem.capabilities.list` | optional profile filter | permitted capability descriptors, manifest reference, expiry |
| `totem.workflow.prepare` | action ID/version, target, arguments, idempotency key, selected provider | immutable prepared-operation reference, effects, status, approval requirements |
| `totem.workflow.get` | operation reference | permitted lifecycle snapshot, evidence refs, next transitions |
| `totem.approval.request` | operation reference, prepared digest | request reference, authenticated continuation descriptor or pending status |
| `totem.workflow.execute` | operation reference, prepared digest, execution idempotency key | durable status, not necessarily completion |
| `totem.workflow.cancel` | operation reference, reason code, idempotency key | cancellation status; not a promise of rollback |
| `totem.workflow.reconcile` | operation reference | verified dispatch/settlement status; privileged reconciliation where required |
| `totem.proof.verify` | authorised proof ref, verification policy | structured validity, provenance, assurance and limitations |

Domain read/prepare tools are generated from approved action definitions. No generic arbitrary execute tool is permitted. Tool annotations aid client UX and never determine server permissions.

Security-sensitive resolution failures use indistinguishable external responses where disclosure is unsafe. JSON-RPC transport errors remain distinct from workflow state errors. Structured error codes include:

`UNAUTHENTICATED`, `FORBIDDEN`, `INVALID_ARGUMENT`, `CAPABILITY_UNAVAILABLE`, `PREPARED_EXPIRED`, `PRECONDITION_CHANGED`, `HUMAN_REQUIRED`, `ASSURANCE_INSUFFICIENT`, `IDEMPOTENCY_CONFLICT`, `EXECUTION_UNCERTAIN`, `RATE_LIMITED`, `UNSUPPORTED_VERSION`, `MANIFEST_EXPIRED`, `PROVIDER_UNTRUSTED`, `ROUTE_MISMATCH`.

Logs never contain bearer tokens, private keys, full sensitive payloads or secrets. Prompt text, external documents and tool responses are untrusted data.

### Transport

- Pin the MCP specification/SDK revision at release and keep a compatibility matrix. Baseline for implementation testing: MCP 2025-11-25 HTTP and stdio conventions; review newer revisions separately.
- HTTP uses HTTPS, protected-resource discovery, audience validation and scoped access. Authorise every request and resource.
- Never forward an inbound user token indiscriminately; use separate downstream credentials.
- Local stdio/loopback uses OS process/user isolation and securely supplied credentials. Localhost is not a trust boundary.
- Session IDs and transport resume IDs are not identity or operation authority.

---

## 5. RFC programme

### RFC index

| RFC | Priority | Deliverable | Primary lead |
| --- | --- | --- | --- |
| TOM-001 | P0 | Architecture and tool boundary | SDK/MCP |
| TOM-002 | P0 | Capability catalog and route negotiation | SDK/Hawk/Axia |
| TOM-003 | P0 | Durable prepare/authorise/dispatch/reconcile lifecycle | edge/agent-policy/act-core |
| TOM-004 | P0 | Independent consent ceremony and verifiable intent receipts | TAUX and SDK identity/authority |
| TOM-005 | P0 | Local provider and native node enforcement | Hawk |
| TOM-006 | P0 | Customer runtime plane, separate from admin MCP | Axia |
| TOM-007 | P0 minimum / P1 expansion | Identity, tenancy, custody and delegation | authority/policy/security |
| TOM-008 | P0 minimum / P1 full suite | Conformance and portable evidence | all maintainers |
| TOM-009 | P1 | Reviewed domain profiles | SDK/domain teams |
| TOM-010 | P2 | Optional federation | SDK/provider teams |

**Release rule:** the security baseline subset of TOM-007 and the minimum conformance suite of TOM-008 are P0 release blockers even though their expanded implementations are later work.

### Dependency and ordering model

The minimum conformance and security baselines start at G0 in parallel with design; they are not deferred until after provider implementation.

```mermaid
flowchart TD
  A[TVI-A1 encoding, registry and minimum vectors] --> B[TOM-001 boundary]
  A --> C[TOM-002 catalog]
  A --> D[TOM-003 lifecycle]
  A --> E[TOM-004 TAUX]
  A --> H[TOM-007 P0 security baseline]
  A --> I0[TOM-008 P0 minimum vectors]

  B --> C
  B --> D
  C --> D
  D --> E
  D --> F[TOM-005 Hawk]
  D --> G[TOM-006 Axia]
  H --> D
  H --> E
  H --> F
  H --> G

  E --> I0
  F --> I0
  G --> I0
  I0 --> J[First Omnia pilot / G3]
  J --> K[TOM-009 profiles]
  K --> L[TOM-010 federation]
  I0 --> I[TOM-008 full suite]
```

Dependencies are normative cross-references, not a requirement that every later RFC is complete before earlier implementation begins.

### TOM-001 — Operational MCP architecture and execution boundaries

**Decision:** Adopt Build MCP and Operate MCP as distinct surfaces of one ecosystem. Preserve the existing builder package/endpoint. Introduce a proposed SDK operational transport package (working name `@totemsdk/mcp-runtime`) plus transport-neutral contracts owned by the SDK. Final naming is subject to maintainer review.

**Boundaries:**

- Operate transport translates MCP calls to SDK interfaces and authenticates/authorises transport sessions.
- Governed workflow runtime owns durable lifecycle and policy coordination.
- TAUX owns presentation/ceremony evidence, not unilateral approval or signing policy.
- Provider/signer owns final effect enforcement and node/chain execution.
- Domain owner owns action semantics and effect extraction.

**Required outputs:**

- Code-level mapping from existing action registry, Edge, agent-policy, authority, custody, Omnia and proof types to TOM contracts.
- Threat model covering transport, tenant, model/tool injection, replay, confused deputy, SSRF, local process attack and bypass ingress.
- Package boundary and version compatibility matrix.

**Acceptance:**

- Builder endpoint remains backward compatible.
- Identical semantic requests resolve to matching action schemas across providers.
- Unauthorised or replayed requests make zero private-port calls.
- Read-only profile cannot dispatch via direct JSON-RPC.
- Wrong audience/tenant is rejected.
- Tool injection cannot acquire rights.
- Unknown dispatch is represented as held/uncertain.
- Direct execution paths are tested for equivalent enforcement.
- No alternate canonicalization is introduced.

**Open decisions:** package placement; MCP version support policy; namespace versioning; operator-specific policy integration; safe public metadata boundary.

---

### TOM-002 — Universal capability manifest and provider discovery

**Decision:** Extend existing manifest and action-registry mechanisms without duplicating the SDK package index or Hawk command catalog.

Keep three layers separate:

1. **Action definition** — stable action ID/version, typed schemas, effect semantics and policy requirements, owned by SDK/domain maintainers.
2. **Provider capability assertion** — signed, expiring statement of supported definitions and execution modes, attributed to a provider.
3. **Effective session view** — filtered, current availability based on features, tenant entitlement, credentials, policy and health. Advisory only; enforcement repeats on every call.

Illustrative projections:

```ts
interface ActionDescriptorV1 {
  actionId: string;
  version: string;
  inputSchema: DigestRef;
  outputSchema: DigestRef;
  effectSchema: DigestRef;
  definition: DigestRef;
  mode: "read" | "prepare" | "governed-dispatch";
  riskClass: string;
  requiredEvidence: string[];
  reconciliation: "none" | "required";
  domainProfile: string;
}

interface ProviderCapabilityManifestV1 {
  providerId: string;
  runtimeVersion: string;
  manifestSequence: string;
  issuedAt: string;
  expiresAt: string;
  networkRefs: string[];
  supportedCustodyModes: string[];
  capabilityRefs: DigestRef[];
  providerTrustRef: string;
  assuranceClaims: string[];
  transportProfiles: string[];
}
```

A manifest attests only what the provider claims to support. It does not attest input safety, honesty or online status. Trust evidence (attestation, conformance, network identity) is independently validated, versioned and expiring. A signed discovery record cannot redirect to an unchecked endpoint.

**Registry rules:**

- Allocate namespaced action IDs and immutable schema versions.
- Enforce uniqueness, namespace ownership, review and deprecation.
- Breaking semantic changes create a new version.
- No wildcard grants unless expanded to an explicit bounded set approved under TOM-007.
- Deprecated definitions remain verifiable; unavailable ones are not callable.
- Provider claims cannot replace schema digests while retaining an action ID/version.

**Discovery and negotiation:**

1. Resolve trusted provider from local config, authenticated Axia account, explicit endpoint or TOM-010 directory.
2. Verify manifest signature, trust/revocation, time bounds, sequence/rollback and provider/network mapping.
3. Intersect action/version, modules, custody mode, minimum assurance, tenant rights, locality and feature flags.
4. Present eligible options and select explicitly or by pre-authorised routing policy.
5. Bind provider identity, action, network, custody, signer policy and capabilities into preparation/authority; record manifest reference.
6. Reconfirm current compatibility and authority at execution. Material changes invalidate preparation or require fresh approval. Never silently switch provider, network, custody or trust tier.

**Tests and acceptance:**

- Conflicting schema digest for same action ID/version is rejected.
- Wrong/revoked provider signature is rejected.
- Sequence rollback is rejected except explicit trusted recovery.
- Expired capability with fresh cached listing denies dispatch.
- Cross-tenant listing/access is indistinguishable and denied.
- Direct call to a hidden tool returns the same denial as an absent tool.
- Network/custody/assurance mismatch offers no fallback.
- Unknown critical fields or unsupported schema are rejected.
- Hawk and Axia advertise equal definition/effect schema commitments for the same profile.
- Runtime capability loss after prepare holds/expires without silent reroute.
- Untrusted discovery URL and SSRF attempts are denied.

Acceptance requires one registry source, signed vectors, per-provider mapping tests, filtered discovery and negative-path checks. Measure cache hit rate, validation latency and catalog size; do not assume throughput.

---

### TOM-003 — Governed, durable and resumable action lifecycle

**Decision:** Extend the existing Edge/agent-policy lifecycle and accounting semantics rather than forking them. The human-required branch must persist an approval-ready prepared operation that can resume on another device or after a delay.

Remove permissive fallback from a missing prepared cryptographic digest to a step ID for security-critical actions. Action ID, idempotency key and prepared digest are distinct.

Illustrative preparation envelope:

```ts
interface PreparedOperationV1 {
  operationId: string;
  tenantBinding: string;
  principalBinding: string;
  agentBinding: string;
  delegationRef?: DigestRef;
  actionDefinition: DigestRef;
  target: ResourceRef;
  providerBinding: DigestRef;
  effectsRef: DigestRef;
  preparedCommandRef: DigestRef;
  argumentRef: DigestRef;
  policyRequirementsRef: DigestRef;
  prerequisiteRefs: DigestRef[];
  validFrom: string;
  expiresAt: string;
  prepareNonce: string;
  reservationRequirementsRef?: DigestRef;
}
```

Schema-specific effects include exact destination, amount/units, maximum costs, resource scope, custody/network, material side effects, safety interlocks and prerequisites. No executable command can be replaced with a new payload on resume. Large/sensitive bodies live in authenticated content-addressed storage; refs are verified on load and access controlled.

Preparation may simulate/read but must not perform the authorised external effect. Unavoidable locks/quotes are declared, bounded and accounted for.

**Lifecycle projection:**

| From | Guard/event | To |
| --- | --- | --- |
| NEW | schema valid, supported, pure prepare succeeds | PREPARED |
| PREPARED | policy denies | REJECTED (no dispatch) |
| PREPARED | human confirmation required | AWAITING_AUTHORITY |
| PREPARED | valid mandate, final policy check and reservation | AUTHORISED |
| AWAITING_AUTHORITY | verified receipt + final policy + reservation | AUTHORISED |
| AWAITING_AUTHORITY | reject, revoke, expire | REJECTED / CANCELLED / EXPIRED |
| AUTHORISED | atomic claim, authority/conditions/provider rechecked | DISPATCHING |
| DISPATCHING | proven accepted/running | RUNNING |
| DISPATCHING / RUNNING | uncertain dispatch, result or postcondition | RECONCILING |
| DISPATCHING / RUNNING / RECONCILING | verified terminal facts | SETTLING |
| SETTLING | idempotent verified settlement | SETTLED or FAILED_TERMINAL |
| PREPARED / AUTHORISED | expire/cancel before definitive claim | EXPIRED / CANCELLED; release appropriately |
| DISPATCHING / RUNNING | cancellation requested | CANCELLING / RECONCILING; hold until verified |

Also store orthogonal phase, dispatch state, authority/reservation disposition and terminal outcome separately; do not collapse them into one Boolean.

An uncertain operation is not safe to retry as a new action. Reconciliation may continue after approval expiry but must not create a fresh unauthorised effect. Terminal results distinguish rejected, not-dispatched, succeeded, partial, failed and unknown/held. Partial consumption settles according to verified actual effects. Cancellation after dispatch is a request, not rollback. Any compensation is a separately governed action linked to the original.

**Durability and atomicity:**

- Extend agent-policy reservation/settlement storage or adapt it with an explicit consistency boundary.
- Support serialisable/equivalent per-operation and per-mandate atomic transitions, uniqueness, compare-and-swap version, durable journal and recovery.
- Persist immutable preparation, transition sequence, verified authority ref, idempotency mapping, reservation, dispatch token, downstream ID, observation and settlement ref.
- Use transactional outbox/inbox for external events; never acknowledge accepted state before durable commit.
- State updates and budget/nonce claims are atomic in one ledger or a verified reservation protocol with recovery — no ungoverned dual-write gap.
- Idempotency domain includes tenant/principal, action/version, route and logical key; same key + same payload returns original permitted result, changed payload returns `IDEMPOTENCY_CONFLICT`.
- Concurrent workers claim dispatch with CAS and fencing tokens. Lease timeout is not proof of non-dispatch.
- Provider must support durable downstream idempotency/lookup where possible; otherwise hold and reconcile. Do not claim exactly-once over unreliable networks.
- One-use authority is consumed and claimed atomically at the execution boundary.

**Authorisation and staleness:**

- Preliminary policy may decline before UI work; do not consume mandate budget merely to display a screen unless bounded reservation policy explicitly requires it.
- After confirmation, validate receipt, identity, assurance, challenge, scope and decision; re-evaluate current mandate/policy, price/preconditions and remaining budget; reserve atomically.
- At dispatch, reject revoked/expired approvals or materially changed policy. Revocation cannot undo dispatched effects; record boundary and reconcile.
- Private ports remain private. Existing `executeAction` may delegate to prepare + mandate path + authorised dispatch while preserving legacy result compatibility.

**Required fault-injection tests:**

- Crash before/after prepare, before/after reserve, between outbox and dispatch, after remote acceptance before local receipt, during settlement — no double spend/dispatch.
- Duplicate execute/approval, 100 concurrent callers, changed payload with same key, competing reservations exhausting budget — only valid claim wins.
- Signer rejects wrong digest/operation/policy; no fallback step ID, raw signature or alternate route.
- Expired quote, revoked mandate, changed interlock, provider loss — fresh preparation/approval or deny, never mutate old effects.
- Accepted is not settled; unknown holds reservation; partial settles actual consumption; external timeout does not release.
- Cancel racing dispatch; fenced retry; ambiguous reconciliation; caller-injected receipt/context rejected.
- Export/replay reconstructs state and accounting; cross-tenant queries are non-enumerable.

Exit gate: deterministic transition suite, durable-store crash suite, provider adapter conformance, accounting invariants (no negative/double spend or reservation), independent review of final effect boundary and complete TOM-004 integration.

---

### TOM-004 — TAUX authorisation ceremonies and verifiable intent receipts

**Purpose:** Provide a portable protocol for an authorised application to request an independent, verifiable user authorisation ceremony for a canonically prepared operation.

**Honest claim:** The result can substantiate that account bound to identity I exercised decision D for operation commitment Y in a ceremony/time context with stated presentation and credential assurance. It cannot prove understanding, private intent, absence of coercion, seeing every pixel or a legal signature classification. “Proof of intent” means scoped ceremony evidence, not mind-reading.

**Trust split:**

- Proposing agent controls neither the identity resolver nor the independently trusted approval issuer.
- Runtime prepares the actual command/effects and supplies a typed semantic projection of material terms.
- TAUX validates material terms against canonical effects and renders via a versioned profile.
- Confirmation surface independently resolves the verified request; a link/QR is a short-lived locator, not a bearer grant.
- User can reject or leave without penalty; no auto-confirmation, prechecked consent or hidden changes.
- TAUX does not execute effects or silently create mandates. SDK verification resolves credential/account bindings, revocation, signer trust, policy and final reservation.
- Execution verifies exact prepared digest and decision. An ordinary application-session “yes” is application-attested, not hardware-confirmed.

Illustrative projections:

```ts
interface AuthorisationRequestV1 {
  requestId: string;
  operation: OperationRef;
  prepared: DigestRef;
  effects: DigestRef;
  authorityRequirements: DigestRef;
  intendedAccount: ResourceRef;
  requiredAssurance: DigestRef;
  relyingParty: string;
  audience: string;
  providerBinding: DigestRef;
  challenge: string;
  issuedAt: string;
  expiresAt: string;
  presentationProfile: DigestRef;
  materialTerms: DigestRef;
  permittedDecisions: ("approve" | "reject")[];
}

interface PresentationCommitmentV1 {
  requestRef: DigestRef;
  profile: DigestRef;
  materialTerms: DigestRef;
  semanticDocument: DigestRef;
  assetManifest?: DigestRef;
  locale: string;
  rendererVersion: string;
  assuranceClaims: string[];
}

interface IntentStatementV1 {
  requestRef: DigestRef;
  presentedRef: DigestRef;
  operation: OperationRef;
  prepared: DigestRef;
  effects: DigestRef;
  accountRef: ResourceRef;
  identityBindingRef: DigestRef;
  decision: "approve" | "reject";
  audience: string;
  challenge: string;
}

interface CredentialEvidenceV1 {
  method: string;
  methodVersion: string;
  payloadRef: DigestRef;
  credentialBindingRef: DigestRef;
}

interface IntentReceiptV1 {
  statementRef: DigestRef;
  evidence: CredentialEvidenceV1[];
  presentationEvidenceRefs: DigestRef[];
  observedAt: string;
  timestampEvidenceRefs: DigestRef[];
  issuerRef: string;
  issuerProofRef: DigestRef;
}
```

Statement, presentation and request commitments are acyclic. Native credential evidence signs platform-specific bytes binding the request/statement. Receipt envelope signs registered evidence refs, not its own digest. SDK `SignedProof` signature representation is unchanged; `CredentialEvidence` is method-specific and a verifier reports verified claims rather than caller-asserted labels. Proof material may be selectively shared; no secrets or raw biometrics enter receipts.

**Ceremony protocol:**

1. Runtime creates immutable preparation and preliminary policy requirements. Authorisation service issues a single-use unpredictable challenge bound to principal/account, operation, exact commitment, provider, RP/audience, allowed decisions, expiry and presentation profile.
2. TAUX resolves over an authenticated channel, verifies issuer provenance, schema/profile, expiry and exact effects, and displays material terms: identity/account role, recipient/resource, effect, amount/units/fees/limits, custody, deadline, warnings and revocation consequences. Missing/redacted/truncated material terms prevent approval where required.
3. User selects approve/reject in the trusted surface. Challenge state binds nonce and exact decision statement; credential proof verifies against platform bytes. Rejection is recorded separately and never treated as permission.
4. Verify evidence against exact platform bytes, challenge, RP/origin, credential/account binding, assurance profile and trust context; record signed intent receipt. Atomic challenge handling is idempotent for same decision and rejects conflicts.
5. Runtime independently verifies receipt and current authority/revocation, expiry, policy, reservation, route and prerequisites. Decision binds receipt and prepared command; approval is consumed atomically with dispatch claim.
6. Record execution and settlement as separate events referencing the receipt, never rewriting it.

The operation never waits inside a long MCP request. `approval.request` returns pending/continuation; workflow exposes progress. A2UI/AG-UI/MCP host components are presentation transports, not assurance grants.

**Assurance dimensions** (report independently, not one universal ordinal):

- **Identity/account binding:** issuer, subject, account relation, validity, revocation evidence. FeatherID predicates may substantiate identity attributes; they are not authorisation ceremonies.
- **Credential assurance:** authenticated session, credential possession, platform user presence/verification, attestation/trust details where available. WebAuthn proves assertion/challenge relation, not arbitrary displayed content.
- **Presentation assurance:** application-attested semantic document; independently controlled trusted renderer; narrow OS/browser protected presentation with documented field coverage.
- **Time assurance:** server observation, device clock, trusted timestamp/anchor evidence (existence by time, not exact click instant).
- **Authority assurance:** account control, organisation role/multi-approval policy, delegated authority, scoped grant.

Adapters: ordinary web UI may be application-attested. WebAuthn checks challenge, RP ID hash, origin, flags, signature, credential state and policy; challenge is not proof of trusted display. W3C Secure Payment Confirmation may cover only its defined payment-specific fields; verify signed `CollectedClientData` against expected origin/payment facts and never generalise to arbitrary industrial terms. Android Protected Confirmation or equivalent requires verification against authentic signed data and field/byte binding; reject unrelated digests or unverifiable CBOR mappings. Native/WOTS/BioPIN/FeatherID integrations require source audit and method-specific validation. Unsupported platforms fail closed for a required profile; optional downgrade requires revised policy and fresh ceremony.

**Generated UI integrity:**

- Typed allowlisted components; semantic terms derive from effects, not model prose.
- Generated UI cannot override amount, target, warnings, recipient or enabled actions.
- Review critical terms in an independently controlled surface outside agent-supplied executable markup.
- Sandbox renderers, prohibit privileged script injection, validate resource URLs/assets, preserve accessibility.
- Localisation preserves semantic values, numeric precision, units and labels; handle bidi/confusables under explicit policy. No hidden/truncated terms.
- Rich graphics/GPU rendering does not become a trusted signing path without independently verified platform design.

**Privacy and verification:**

- Minimise personal data; store appropriately salted/blinded or policy-safe commitments when anchoring. A bare hash of low-entropy PII may leak.
- Encrypt retained artifacts, tenant-scope access, set retention/deletion policy, distinguish lost private evidence from proof validity.
- Verifier returns separate validity results for statement, credential, identity binding, authority, freshness, time and presentation coverage, plus limitations and missing facts. It must never report “proved human saw screen” from a web callback.

**Required tests:** changed amount/recipient/fee/network/profile; replayed challenge; copied receipt to another tenant/account/provider; wrong origin/RP/credential; unsigned/expired issuer; compromised model-generated yes; forged assurance label; cross-device approval; localisation/overflow/hidden terms; quote changes after approval; platform byte-level vectors; SPC uncovered fields; partial presentation; rejection/cancel race; unknown critical fields; revoked trust. Positive vector includes exact artifact bytes, platform assertion, verified receipt, final authority and outcome evidence without raw keys/biometrics. Production release requires independent verifier, hardened approval-issuer access control and crash/replay suite with TOM-003.

---

### TOM-005 — Hawk Node operational MCP and governed runtime integration

**Decision:** Complete, do not replace, Hawk's native capability surface. Hawk is a sovereignty-oriented provider with direct node access and optional local key custody. The SDK runtime remains action/policy coordinator; the C++ node remains private execution provider.

Recommended first deployment: **SDK runtime sidecar with authenticated local IPC to Hawk**, rather than porting the TypeScript SDK wholesale into C++. Native replacements may later reproduce the same normative vectors and enforcement. Existing Hawk MCP clients retain compatible supported functions.

```mermaid
flowchart TD
  C[Local agent / authenticated MCP client] --> M[Operational MCP adapter]
  M --> R[SDK workflow runtime sidecar]
  R --> A[TAUX or wallet approval]
  A --> R
  R --> I[Authenticated local provider port]
  I --> N[Hawk native command registry]
  N --> S[Node signer and policy boundary]
  N --> B[Chain/network and Omnia]
  R --> J[Durable journal and proofs]
```

Existing native MCP is a node-level interface and must not automatically bypass the sidecar. Either map selected commands to governed workflows or retain restricted read/prepare tools with explicit profile. Never enable unrestricted raw commands merely because the connection is local.

**Phases:**

- **H0 — Inventory:** map command actions, read/write/signing/side-effect classification, current profile filters and runtime flags. Enumerate all effect entry points (native command, HTTP/websocket, MCP, UI, background hooks, operator tooling). Determine authority controls, custody modes, signer keys and reconciliation support. Reuse chain-provider/wallet ports; do not create parallel encoders.
- **H1 — Discovery/read-only:** export capability assertions through TOM-002 mapping. Include node/network identity, version, modules, trust and custody. Expose health, balances, chain observation and Omnia status only to authorised accounts. Redact metadata and bound query workload.
- **H2 — Prepare:** map an actually supported Omnia/channel operation to SDK prepared-action schema. Use native canonical transaction/script bytes through existing encoders; return target, fee/amount bounds, authoritative digest and prerequisites. No signing in prepare. Reject commitment mismatches against native provider bytes.
- **H3 — Governed dispatch:** signer accepts only an authorised prepared operation through a SignerPort-equivalent boundary with verified evidence/policy. Validate operation, route, custody, identity, nonce, reservation, authority binding and current preconditions; reject unsupported/unsafe modes. Verify external signatures against exact command and chain rules. Direct customer-funds paths enforce equivalent policy or are disabled. Operator self-custody remains separate and never exposed to customer MCP.
- **H4 — Reconciliation:** native returns durable dispatch IDs where supported and authoritative node facts. Distinguish accepted, submitted, confirmed, final, failed and unknown; account for reorgs/finality. Persist observations with chain context, proof refs and confirmation policy; hold uncertainty rather than resubmit. Preserve Omnia/VTXO commitments.
- **H5 — Additional profiles:** device/sensor runtimes use act-core/resource adapters and explicit device proof, not arbitrary shell control. Add profiles only as TOM-009 conformance permits.

**Local security and availability:**

- Authenticated Unix socket or equivalent OS-protected endpoint with session auth, access control and peer identity where available; separate administration from customer runtime; restrict filesystem permissions and service identity.
- If using HTTP loopback, authenticate and protect against cross-origin/DNS-rebinding/local hostile processes. Remote access only with explicit hardened config/transport auth.
- Keep secrets out of command lines/environment logs; store keys separately from the MCP process; default read-only.
- Local ownership does not prove absence of compromise. Hardware/device assurance must be independently established where claimed.
- Offline modes advertise freshness limits and cannot claim revocation/chain freshness that is unverifiable. Offline dispatch only under narrowly scoped, explicitly approved policy; otherwise prepare/review allowed and dispatch held. No automatic failover to Axia without fresh preparation/identity/route checks.
- Sidecar durable operation state follows SDK semantics; node state is authoritative for ledger outcomes. Restart fences workers and reconciles by downstream ID or safe proof. Fail closed on unsupported sidecar/node compatibility.

**Compatibility:** preserve current read-only profiles/tool names; mark legacy write tools deprecated and deny them in customer-governed mode until equivalent enforcement is proven; isolate operator-only tools. Never reinterpret committed transaction IDs or existing addresses. Provide install/config, upgrade/downgrade, durable pending-operation backup and recovery drill. Pin manifest extensions and vectors to native commit SHA and SDK version.

**Tests:** read-only profile denies direct call/alias/alternate ingress; invalid identity/mandate/receipt/digest/unsigned data triggers zero signing/command dispatch; native bytes agree with SDK vectors including legacy transactions; wrong network/channel/asset/custody rejected and fees changed after confirmation require fresh approval; crash/restart, lost response, reorg, duplicate retry and stale state never duplicate payment; malicious local process, missing socket permission, expired token, wrong tenant, plugin command injection and raw-signing attempt denied; unsupported version, stale manifest and unavailable/offline revocation return correct status; same supported Omnia operation as Axia matches the canonical effect commitment under a controlled route-independent fixture while route-specific envelopes differ.

Exit: first testnet/isolated workflow with actual signed receipts and settlement evidence, security review of every effect ingress/signer gate, TOM-008 suite passing. Hardware attestation and additional domains are later gated additions.

---

### TOM-006 — Axia customer-facing Totem runtime plane

**Decision:** Introduce a customer runtime plane separate from Axia's infrastructure/observability MCP and admin governance. Users need not run a personal Hawk node; Axia may use supported node providers internally. Managed execution does not require giving up self-custodied identity/keys. Axia need not support every SDK capability.

```mermaid
flowchart TD
  C[Customer agent] --> G[Customer MCP gateway]
  G --> R[Tenant-scoped SDK runtime]
  R --> T[Independent TAUX / wallet]
  T --> R
  R --> P[Private provider adapters]
  P --> N[Managed node resources]
  P --> K[Custody-specific signer boundary]
  ADMIN[Axia operations MCP] --> INFRA[Infrastructure control plane]
  INFRA --> N
```

Separate audience, credentials, permissions, network policy and execution identity. An infrastructure operator can manage resource health but cannot impersonate customer principals or sign their actions by virtue of AIOps access. Customer MCP cannot restart hosts, reallocate pools or grant infrastructure administration. Emergency/maintenance controls may block operations but never mint customer consent.

**Provisioning and contract:**

- Provision tenant, account binding, permitted networks, resource entitlements, custody mode, trust roots, policy, region/data restrictions, limits and provider config.
- Derive tenant/principal from verified auth and resource authorisation, never caller-supplied tenant alone.
- Resource-level ACL applies to list/get/prepare/status/proof/subscription. Routing follows explicit tenant policy, not model-supplied URLs.
- Implement the same TOM-001 tools/schemas via `@totemsdk/mcp-runtime` (proposed) in customer API/independent service.
- Persist durable workflows and outbox/reservation state; tenant-aware rate-limited scheduler; workers carry minimal per-operation authority through private ports.
- Axia billing is separate from customer operation economic effects; material fees are committed before authorisation.

**Supported deployment choices:**

1. **Managed infrastructure + external signer:** request reaches customer wallet/independent device; exact prepared transaction bound to credential/authority; no hosted seed fallback.
2. **Managed runtime + authorised hosted signer:** explicit custody arrangement, disclosure/acknowledgement and RFC-061 signer policy; key isolation, limited service identity, audit. Staff access never equals authority.
3. **Watch/read-only:** no dispatch/signing; useful initial release.
4. **Hybrid:** local signer/device + Axia execution; authenticated routing, timeout and reconciliation. Material custody/region changes require fresh preparation.

Not every option needs enabling at first release. Selected option is negotiated and recorded in preparation, manifest and receipts.

**Security architecture:**

- Selected MCP HTTP auth profile (TOM-001), tenant-scoped service identity, least-privilege downstream tokens, separate customer/admin planes.
- Check issuer, audience, expiry, scope and subject; defend against confused deputy, IDOR, cross-tenant cache collisions, SSRF, prompt/tool injection, queue poisoning and untrusted artifacts.
- Derive tenant partitions from authoritative context for DBs, object storage, queues, caches and logs; separate sensitive encryption keys where appropriate.
- Prevent untrusted task scripts from reaching dispatcher/signer via network, process or credential access.
- Signing request/response access requires authenticated operation context.
- Durable idempotency and replay protection live in workflow/authority state, not only short-lived API idempotency. Recheck on retry; consume one-use approvals and reservation claims atomically or recoverably. Admin access, support tooling and backup restores must not reset spent nonces or policy counters.
- Minimise personal data and retain typed audit evidence per policy.

**Reliability and portability:**

- Publish bounded runtime/provider status with freshness; queue accepts only valid prepared operations and never implicitly extends consent.
- Expect at-least-once delivery; fence workers, deduplicate by operation/dispatch attempt, hold ambiguous outcomes.
- No silent cross-region/network/provider/key change after approval. Infrastructure replacement preserves the logical provider only if identity, compatibility, custody and committed material requirements remain valid; otherwise re-prepare.
- Account export contains permitted evidence, schema refs, receipts and reconciliation status, encrypted/authorised. It does not automatically move private keys or duplicate pending authority elsewhere.
- Quotas, concurrency bounds, circuit breakers, fair scheduling and metrics/SLOs for prepare, approval callback, dispatch and reconciliation. Measure baselines before targets.
- Incident response can disable profiles and isolate tenants; customer/infrastructure audits correlate through non-sensitive trace IDs.

**Staged delivery:** A0 inventory actual AOPD/AIOps governance/provider APIs, customer account model, entitlement/custody boundaries and separation feasibility; A1 customer discovery/read-only gateway with scoped tokens and isolation tests; A2 immutable prepare + TAUX request, no signing; A3 testnet Omnia operation with external signer and independent boundary; A4 hosted signer only after custody conformance/independent review; A5 production rollout by profile after portable conformance. A fully managed signer is not required for A3.

**Acceptance:** customer token rejected by admin MCP and vice versa; wrong audience/expiry/tenant path injection/cross-tenant operation ID fail indistinguishably; discovery/cache/trace/log/storage/queues/webhooks/backup restore remain tenant-scoped; operator can stop service but not fabricate approval/sign request; wrong custody/region/provider/network cannot silently reroute and external signer cannot sign altered prepared command or fall back to hosted seed; lost/disordered/duplicate callback, crash after acceptance, failover and queue reprocessing never double-dispatch or overspend; read-only plan cannot dispatch via alternate API; same testnet semantic operation as Hawk uses common schemas/vectors while evidence retains actual provider/assurance differences; regression tests for existing infrastructure MCP tools/scopes/approvals.

Exit requires security/tenancy audit, custody disclosure, runtime policy conformance, failover drill, portability export verification and TOM-008 cross-provider suite.

---

### TOM-007 — Multi-tenant identity, custody and delegated authority

**Priority:** P0 security subset gates live operations; organisational/delegation expansion is P1.

Distinguish human/organisational identity, account/resource authority, agent identity, acting session, provider service identity, signer, credential and delegation chain. An authenticated actor is not automatically entitled to use an account. A trusted provider cannot automatically sign. An MCP bearer token is transport access, not a transaction signature. A FeatherID predicate is not an approval. Every identity/authority proof has issuer trust policy, validity interval and revocation semantics.

```text
allowed = authenticated context
       AND tenant and resource entitlement
       AND capability support, selected provider/custody
       AND valid mandate OR required independently verified human decision
       AND applicable organisation and local policy
       AND current effect/precondition/assurance checks
       AND atomic nonce and budget reservation
       AND signer/device-side enforcement
```

Policy decides whether mandate/decision is an OR or requires both/multiple distinct approvers. A human cannot authorise an ungrantable operation via MCP.

**Mandates and constraints:** extend agent-policy canonical actions and authority grants, not a parallel approval ledger. A mandate binds grantor, grantee agent, account/tenant, allowed action versions and target scopes, network/custody/provider restrictions, effect limits (atomic amounts, quantity/unit bounds), rate/count and aggregate budgets, time validity, audience, delegation depth, subdelegation permission, minimum credential/presentation assurance, required evidence and revocation ref. Grants attenuate along delegation; no child scope/budget exceeds parent/account policy. Shared aggregate reservations prevent parallel overuse. Default deny unknown fields/actions/profiles/units. No negative/overflow/float bypass.

Account binding verifies trusted issuer and subject/account relation, not agent-supplied account IDs. Organisations may require independently verified role predicates, multiple approvers, separation of duties and thresholds. Multiple approvals bind the same immutable preparation; count unique qualified identities/roles and refuse duplicate-credential threshold manipulation. Re-evaluate policy/mandate after preparation and before dispatch. Mandate expiry cannot be extended by workflow state or MCP session.

**Custody/key boundary:** implement RFC-061. Explicit signer/custody selection, disclosure/acknowledgement, prepared-commitment binding, signature and authority verification, no raw key/signing APIs. Wallet/node signer signs bytes; hosted service never silently falls back to seed or another custody mode. Separate operator privileges from customer signing authority. Key/identity lease operations, root rotation, raw signing, unrestricted execution and policy replacement are ungrantable through the generic runtime; dedicated admin protocols are out of scope. Approval evidence verifies current credential trust, account relation and intended audience. CredentialEvidence methods vary; never assume generic signed-proof replacement. Avoid biometric disclosure/private keys to the model. Rotation preserves historical verification using prior validity/trust history; revocation/expiry for future execution is explicit.

**Session and tenancy:** validate audience/issuer/scopes/lifetime; short-lived scoped tokens and independent downstream credentials. Local services authenticate OS/process context and application principal; not all local clients are trusted. Bind every canonical operation to tenant/account/agent from verified context. Logout revokes transport access; pending operations need independent policy, not stale session credentials. Distinguish agent service identities and humans; API key is not human confirmation. Tenant-aware ACL/partitioning applies to object refs, artifact stores, caches, scheduling, accounting, traces, notifications. Denied lookups are non-enumerable. Migrations require approved export/import with nonce/revocation history; never clone active mandate budget or in-flight execution into two runtimes.

**Revocation/failure:** recheck revocation, expiry and policy freshness at dispatch; fail closed for high-risk/unknown trust state. Define maximum staleness and offline restrictions per profile; absence of revocation info is not proof of non-revocation. Keep historical as-of-event verification distinct from current permission. Revoke before dispatch claim denies new dispatch; after execution/uncertainty reconcile actual effects and release unused reservation only on proven outcomes. Define concurrent revoke/dispatch ordering through authoritative store and signer enforcement; document external propagation latency. Emergency disable blocks execution but cannot undo physical/financial effects.

**Privacy/audit:** minimum verified attributes; selective role predicates where supported; raw identity evidence only to entitled verifiers. Never publish PII or low-entropy hashes on public chains by default. Bind records via existing proofgraph/artifact storage with encryption/access control. Attribution is not legal liability. Retention and revocation evidence require industry/legal review before production claims.

**Gates:** P0 subset — authenticated resource context, per-tenant authorisation, default-deny profiles, no privilege passthrough, signer enforcement, one-use approvals and atomic budgets, revocation/expiry, exact identity/account/prepared binding. P1 — organisational thresholds/delegation, privacy-preserving proofs, cross-provider grant contracts. Tests include forged roles, wrong account-linked credential, wrong agent/audience, child scope expansion, integer overflow, unit mismatch, duplicate signer threshold manipulation, stale revocation, concurrent parent/child budget consumption, high-risk denial with only OAuth scope, compromised model minting authority, provider admin attempting customer signing, cross-tenant idempotency collisions, restore/replay of revoked/consumed authority, and zero port calls on pre-dispatch deny. Historical valid evidence remains parseable after rotation while revoked credentials fail future execution. Release requires authority/custody sign-off, testable revocation policy and per-profile threat review.

---

### TOM-008 — Cross-provider conformance and portable workflow evidence

**Decision:** One normative protocol, multiple implementations. A workflow prepared through conforming Hawk, Axia or independent provider has the same semantic definitions and enforced lifecycle, not necessarily identical route-specific commitments, transaction IDs, credential signatures or timestamps. Interoperability does not substitute custody or trust tiers.

Introduce a versioned conformance pack in the SDK repository (proposed `conformance/operational-mcp/v1`). Portable verification uses the Canonical Commitment ABI, historical encoding registry and existing proofgraph/artifact/experience models. Use registered canonical bytes/digest vectors, not pretty JSON or screenshots; retain independent hash kernels and verify agreement. No new commitment primitive; fixtures are generated/reviewed under accepted TVI-A1 rules.

**Fixture layout:**

```text
vector.json      scenario ID, schema refs, trust/clock policy, requirements
input/           canonical semantic inputs and source artifacts
expected/        canonical bytes, digest refs, state transitions,
                 allowed verification attributes, expected errors/port calls
faults.json      crash/retry/reorder/provider fault schedule
proofs/          test-only credentials, trust keys, receipts and evidence
README.md        provenance, versions, fixture generation and verification
```

Expected vectors are immutable per revision; changes allocate a version. Use deterministic test clock/time, seeded test-only identity/challenge randomness and fixed trust roots; no real keys. Run production key/nonce entropy separately; never accept test roots/RNG in production. Commit exact legacy vectors and reject unsupported schemes rather than “best effort” reinterpretation.

**Portable evidence package:** manifest plus refs/artifacts using existing ArtifactStore/proofs: operation/route, action/profile/schema registry snapshot; prepared command/effect bytes or authorised disclosure refs; preliminary policy, presentation, credential/mandate, final decision/reservation; dispatch receipt/provider attribution; observations/postconditions; settlement/outcome; trust anchors, revocation/time evidence, missing and deliberately undisclosed refs. Verifier validates digest/signature per registered encoding, acyclic graph/expected edges, prepared/effect and identity/account bindings, credential/platform proof, authority policy/decision, provider binding, freshness/time assurance, dispatch evidence and settlement rules. Recomputing a digest does not prove factual correctness of source events; provenance and observer trust remain explicit. Redacted exports distinguish proved facts, unavailable artifacts and unverifiable claims. Privacy-preserving proofs reveal only necessary predicates without claiming equivalence to full evidence unless policy says so.

**Proposed conformance levels:**

| Claim | Required evidence |
| --- | --- |
| Catalog | descriptor/schema vectors; manifest signature and filter tests |
| Prepare | effect/command commitments, route binding, no effect dispatch |
| Governed execution | full authority/receipt, atomic claim, signer/device checks, lifecycle |
| Reconcile/settle | crash/uncertainty, verified postconditions, actual consumption |
| Portable verify | evidence import/export and independent verification |
| Domain profile | all required profile tests and assurance coverage |

Provider advertises explicitly tested profile, version, custody/assurance features and exclusions with exact release/target/date. Self-reported tests are not independent certification; attestation is signed by test issuer with suite revision, implementation version, scope/status and expiry/revocation policy. It does not guarantee absence of all bugs. Production claims require reviewer approval and evidence links.

**Matrix:** A1 encoding (legacy/new, Unicode/map/decimal edges, SHA3 kernel agreement, domain collisions, unsupported schema); MCP transport (discovery/versions, malformed schema, tool injection, direct calls, wrong audience, tenant boundary, token non-passthrough); capability (expiry, revocation, rollback, unknown action, route/custody/assurance change); preparation (identical semantic effects/units, command digest binding, missing digest fail-closed); TAUX (origin/RP, challenge replay, platform-byte signatures, forged UI/identity claim, stale quote); authority (grants, budget/concurrency, roles, revocation, restricted action, wrong signer); lifecycle (transitions, cancellation race, duplicate keys, reordering, crash boundaries, uncertain dispatch held); reconciliation (accepted not completed, partial effects, reorg, wrong postcondition, conflicting observation, idempotent settlement); portability (graph tamper, missing artifact, stale/revoked trust, historical encodings, privacy/redaction); provider (Hawk ingress, Axia admin/customer isolation, independent provider). Unit vectors run in pure SDK; property/fuzz tests for schemas/state machine; mock-clock/fault integration suite; testnet/sandbox suites for real effects. Platform-native WebAuthn/SPC/OS confirmation tests cover actual field coverage. Add cross-language verification only when claimed; same normative vectors, no improvised encodings.

**Cross-provider pilot:** select one operation genuinely supported by deployed Omnia/testnet implementations. Define canonical profile action, amount/units/recipient and explicit fees; isolated funded test accounts and mock credentials where necessary. Run discovery → prepare → human approval → dispatch → reconcile → settle on Hawk and Axia customer runtime using the same client contract. Compare action definition/effect commitment using equal pure fixture inputs; provider/route-bound envelopes/signatures differ intentionally. Do not share an approval or spend the same funds twice. Export both evidence packages, verify independently of live providers using preserved trust/time facts, then query current revocation/status separately. Include failed, revoked and crash cases. Second pilot: simulated industrial act-core operation with physical effect schema and interlock evidence; real equipment only after additional site safety review.

**Release/reproducibility/performance:** CI fails on unversioned normative digest change, unauthorised private-port call, duplicate execution/settlement or unverifiable evidence. Record repo revisions, runtime/compiler/platform, outputs and failures. Provide offline verification CLI reusing SDK, machine-readable JSON report and human summary. Signed release manifests bind vectors and reports. Benchmark prepare/verify p50/p95/p99, memory, concurrency, replay recovery and storage; compare hardware acceleration only on matching byte vectors and assurance policy. No fabricated pass reports.

**Minimum P0 gate:** core encoding, authority, tenant, replay, crash, signer/actuator, portable verification and first profile tests pass on both providers before public dispatch. P1 expands matrices, languages/providers and independent review.

---

### TOM-009 — Extensible industry capability profiles

**Decision:** Operate should serve multiple industries through independently maintained, versioned profiles: declarative protocol definitions plus trusted, operator-installed runtime adapters. Profiles never grant models arbitrary code execution or trusted authority. Reuse existing SDK domain packages before inventing concepts.

A capability definition includes: action ID/version, schema refs, allowed resource types, prepare/effect projection semantics, units/precision, required credentials/roles, risk, mandate constraints, costs/reservation requirements, presentation profile with material terms, safety preconditions, dispatch/settlement evidence, idempotency/reconciliation requirements, privacy/retention and dependency/compatibility versions. Registry rejects collisions and breaking changes without a new version. A domain cannot override ungrantable actions or lower enforcement.

Illustrative adapter contract (map to native EdgeActionRegistry definitions; not an agent-exposed port):

```ts
interface GovernedActionAdapter<I, P, E, O> {
  validate(input: I, context: TrustedContext): void;
  prepare(input: I, context: TrustedContext): Promise<P>;
  deriveEffects(prepared: P): E;
  verifyPreconditions(prepared: P, context: TrustedContext): Promise<void>;
  dispatch(prepared: P, context: AuthorisedExecutionContext): Promise<O>;
  reconcile(operation: OperationRef, context: TrustedContext): Promise<O>;
}
```

`AuthorisedExecutionContext` is constructible only by the governed runtime after validated authority/reservation; private ports revalidate binding rather than trusting TypeScript types. Preparation is deterministic over explicit snapshots/observations and makes no target effect. Actual effects are extracted by the trusted adapter, not agent prose. All material preconditions/safety constraints are bound and rechecked; outputs are schema-verified. No remote adapter import from MCP prompts; reviewed, version-pinned implementations with dependency integrity, isolation and least-privilege ports.

For multi-step plans, the plan is not authority over arbitrary later steps. Commit a DAG of allowed effects, exact/bounded branches, budgets, dependencies and policy. Each step independently prepares and passes authority, reservation and current conditions; adaptive branches outside mandate require fresh decision. Simnia may provide simulation evidence refs (model/version/inputs, assumptions, validity) but simulation success is not actual effect or permission. Model inference is evidence, not trusted constraint evaluation.

**Candidate profiles** (not claims of existing MCP integration; inventory source-level first):

| Profile | Existing SDK foundation | Initial actions / evidence |
| --- | --- | --- |
| Identity | identity, proof, authority | verify credential/predicate; never export root key |
| Payments and channels | wallet/chain-provider, Omnia, VTXO, agent-policy | inspect, prepare transfer/channel update, verify settlement |
| Industrial | act-core, decision, resource/unit registry, physical effect specs | simulate, prepare actuator operation, verify interlock/observation |
| Governance | governance, decision, authority, proofgraph | inspect proposal, prepare scoped vote/approval, record outcome |
| Data/knowledge | storage, proof, lookup, experience | commit artifact, scoped share, verify provenance/consumption |
| Simulation | existing simulation work / Simnia integration (audit first) | bounded simulation, provenance/result artifacts |
| Commerce | edge governed commerce, policy/settlement | quote, prepare purchase, verify fulfillment/consumption |
| Compute/intelligence | edge intelligence accounting, compute resource RFC/provider | prepare budgeted task, usage evidence, results |
| Agreements | Pact candidate, identity/decision/proof | inspect terms, proposed agreement, signed approval evidence |
| Sensor/spatial | location/spatial/raster proof, edge-mqtt | inspect observation, source/freshness/provenance |

**Example — payments (test profile):** effect includes asset/network ID, account, recipient, exact atomic amount, max fee in correct asset, channel/resource ID, quote expiry and custody. Prepared canonical bytes must match effect derivation; signer verifies transaction authorisation; settlement distinguishes submitted/confirmed/finality and partial/uncertain. TAUX displays recipient, amount, fee/limit, custody and irreversibility as relevant.

**Example — industrial (simulation/isolated fixture first):** effect includes authenticated device/resource, operation/setpoint as registered quantity/unit, allowed range, duration, safety/control mode, expiry and resource scope. act-core owns prepared command, authority binding, unit registry, addressing and interlocks. Runtime verifies device identity/state/interlocks at the effect boundary; hardware/manual safety controls take precedence; offline/retry/compensation cannot override safe-state policy. Use independent observed postcondition/calibrated evidence; command acknowledgement is not physical success. TAUX shows target, quantity/unit, safety consequence and interlock conditions. No live safety-critical equipment before site hazard analysis, operator qualification and safety approval.

**Presentation/GPU research:** TAUX profiles encode typed critical terms and independently controlled views. Generated UI may visualise schedules, plots or simulations. Renderer-neutral semantic commitment; WebGPU/native GPU is exploratory for visualisation, spatial data, local inference or batch verification. Do not assume current renderers are accelerated or commit nondeterministic pixels as semantics. Canonicalization, signature verification, challenge generation and policy remain independently conformant; CPU baseline mandatory, GPU cannot weaken correctness/trusted display. Benchmark scenes/evidence latency/power/memory/accessibility/cross-device coverage; no fixed GPU dependency.

**Change control/acceptance:** domain maintainer proposes manifest, risk model, effect/precondition definitions, custody/identity, error/reconciliation model, privacy policy, TAUX materials and vectors. SDK registry review plus domain safety/security review; publish versions/compatibility metadata. Observe/prepare-only default until dispatch conformance; disable/deprecate by version without destroying historical evidence. Tests: malformed units, precision/overflow, unsupported resource, stale observation, branch outside mandate, wrong effects, malicious plugin raw-port/key attempt, output schema mismatch, hidden TAUX terms, cancel/partial/unknown, interlock override denied, same fixture against two implementations. Acceptance: registered definitions, supported adapter/proof verification, independent review of effect derivation/boundary, TOM-008 profile reports, explicit limitations. First release focuses on Omnia, then simulated industry.

---

### TOM-010 — Federated runtime discovery and workflow coordination

**Status:** Research/design draft; deploy only after TOM-001–009 and cross-provider conformance.

**Boundaries:** Hawk, Axia and independent implementations should be discoverable without a central Totem execution service. A federated runtime may collaborate with another provider (data, simulation, compute, custody, actuator, settlement). Discovery is not authorisation; portability does not replay active workflows. Do not create global transaction consensus, mandatory blockchain directory or transferable bearer approval. Federation is optional; start with explicit trusted endpoints.

**Discovery/trust plane:** directory record contains provider identity/key ref, endpoint descriptor, manifest digest/version, expiry/sequence and optional conformance/trust attestations. Sign with registered SDK envelope; pin trust roots in local/tenant policy. Multiple directories may contribute records (local config, authenticated managed listings). Directory may omit/censor/stale; validate records and endpoint identity independently, verify freshness/rollback and conformance scope. Directory cannot grant rights, force route change or set trust policy. Privacy-conscious lookup avoids publishing tenant capabilities, identity relationships or workloads; do not send sensitive arguments just to discover providers. Prevent SSRF/unsafe endpoints; enforce network allowlists and explicit consent for new trust domains.

Resolution inputs: action/version, network/resource, permitted providers/regions, custody mode, minimum assurance, availability/cost constraints. Return eligible candidates with evidence/freshness. Material cost terms require authenticated quotes, expiry/commitment. No automatic lowest-price selection for sensitive operations unless explicit policy; deterministic tie-break only within pre-authorised candidates. Selection produces TOM-002 binding. Verify capability/quote before disclosure beyond minimum metadata.

**Federated authority:**

```ts
interface FederatedPlanV1 {
  workflowId: string;
  coordinatorRef: string;
  principalBinding: string;
  policyRef: DigestRef;
  graphRef: DigestRef;
  budgetRef: DigestRef;
  expiresAt: string;
}

interface StepBindingV1 {
  workflowRef: DigestRef;
  stepId: string;
  dependencies: DigestRef[];
  actionDefinition: DigestRef;
  providerBinding: DigestRef;
  preparedRef: DigestRef;
  delegationRef: DigestRef;
  allocationRef: DigestRef;
}
```

Coordinator owns durable plan progress; each provider owns durable step state and effect enforcement. Each step requires verified dependency outcomes/evidence, exact prepared operation, valid audience-scoped attenuated authority and reserved budget. Providers do not accept coordinator assertions of “approved” without verifying underlying authority/trust facts. No token passthrough: exchange or obtain scoped credentials per recipient; avoid disclosing original credential when a predicate suffices. No cycles: commit allowed graph/constraints; later results link to earlier steps; reject unbounded loops and dynamic routing beyond the approved plan. Material term/route/branch changes require fresh preparation/decision.

Use scoped allocations from one authoritative budget ledger or explicit partitioned sub-budgets whose aggregate cannot exceed the parent. Two providers must not independently consume the same mandate budget from copied grants. Allocation tokens are audience-bound, non-transferable, idempotent and verified online or by carefully scoped offline protocol; if unavailable, hold rather than guess. Revocation propagates with documented freshness; providers enforce current authority and final signer checks.

**Asynchronous coordination/failure:** deliver authenticated signed messages referencing immutable artifacts/operations; sequence/correlation, bounded payloads, duplicate suppression and per-step idempotency via durable inbox/outbox. Transport may be at-least-once. Persist plan step state; monitor timeout/unknown dispatch via provider lookup/verified observations. Coordinator crash/restart replays journal without duplicating authority/dispatch.

No claim of atomic cross-domain settlement or exactly-once effects. Prefer sequential guarded execution, explicit escrow/reservations or existing Omnia/VTXO where supported. Saga-like compensation is a new policy-authorised step, never presumed undo of irreversible effects. Partial success preserves actual effect/consumption evidence; final result distinguishes complete, partial, failed, cancelled and unresolved/held. Conflicting provider evidence is verified by source/trust/freshness and reported, not overwritten by coordinator.

Failover rules: before prepare choose authorised candidate; after prepare, material provider/custody/network/assurance change invalidates preparation and requires fresh binding/authority; after possible dispatch do not resubmit elsewhere — reconcile or wait for verified non-dispatch and explicit policy for a new attempt; moving provider resources within the same authenticated logical binding only if compatibility/material terms hold and execution cannot duplicate; after terminal settlement, follow-up/compensation is a new governed operation.

**Portability/data minimisation:** use TOM-008 portable evidence. Export verifiable facts with permissions, required schema/trust versions and immutable refs; confidential artifacts only to entitled recipients. Never publish raw personal/financial data or stable identifiers to public directories/chains. Anchoring, if used, follows privacy review and existing proof-anchor mechanisms; optional under profile policy. Historical evidence remains verifiable with retained artifacts/trust facts; missing/revoked data is explicit. Imported records are audit/read-only unless a new governed execution/ownership protocol is approved. Never clone authority/nonce state into two mutable providers.

**Pilot/tests:** Pilot 1 — Hawk initiates governed operation, Axia supplies bounded simulation/observation (or reverse), coordinator verifies evidence and independently requests TAUX approval for exact final operation, one dispatch only. Pilot 2 — multi-step workflow with separately allocated budgets and independent settlement evidence. Testnet/isolated only; no real high-risk effect before domain review. Adversarial suite covers malicious directory/endpoint redirect, stale/revoked manifest, fake conformance attestation, privacy leak, confused-deputy token, replayed allocation/same budget at two providers, changed route, forged/reordered dependency evidence, duplicate message, coordinator/provider crash, orphaned reservations, partial irreversible action, ambiguous outcome then failover request, conflicting result proof, revocation lag/partition and invalid compensation. Verify no overconsumption/duplicate dispatch, no authority from directory data, and export/import cannot create permission.

Exit gate: profiles pass TOM-008, trust policy and directory governance reviewed, explicit budget-authority model and fault tests, provider identity binding and interoperability proven, migration/incident runbooks and operational metrics. Do not ship autonomous federated spending as default.

---

## 6. Decision gates and exit evidence

Sequencing is relative, not a dated delivery promise. Milestones/issues are defined only after maintainers review existing implementations and accept the G0 inventory.

| Gate | Work | Required exit evidence |
| --- | --- | --- |
| **G0 — Inventory / design freeze** | Agree package ownership; freeze legacy hashes, code-level type mapping, action inventory and threat model | Approved A1 registry entries/vectors for new commitments (or prototype-only restriction); migration map; accepted TOM boundaries and minimum security tests |
| **G1 — Discover / prepare** | SDK contract, capability registry, builder regression, read-only Hawk/Axia adapters | Matching descriptors; no unauthorised port access; immutable preparation; manifest filtering/provider identity; initial negative vectors |
| **G2 — Durable authority** | Lifecycle persistence/reservations, independent TAUX ceremony/receipt, custody/tenant controls | Crash/replay suite, signer/effect boundary review, credential/presentation vectors, re-authorisation on stale terms |
| **G3 — Two-provider testnet** | Same supported Omnia operation with local Hawk and Axia/external signer; verify receipts independently | No double dispatch; exact semantic fixtures; terminal/unknown outcomes; portable audit bundles; reports pinned to versions |
| **G4 — Industry** | Simulated act-core profile plus read-only/prepare domain profiles; later real operations under safety review | Effect/quantity/interlock and presentation tests; domain owner reviews; product integration docs |
| **G5 — Federation** | Scoped multi-provider collaboration and evidence exports | Directory trust, budget allocation, fault tests, no silent rerouting or copied authority |

---

## 7. Repository ownership and PR slices (proposed)

| Repository | Ownership / slices | Explicit constraints |
| --- | --- | --- |
| `Totem-Edge/totem-sdk` | Transport-neutral operational schemas; action/manifest registry integration; Edge prepare/resume extension; authority/agent-policy reservation lifecycle; proof/experience mapping; conformance vectors; proposed runtime MCP adapter | Separate builder regression tests. Do not move custody into transport. |
| `TAUX` | Authorisation request/semantic presentation; credential-evidence adapters; independent verifier; hardened issuer; durable anti-replay; A2UI/AG-UI/MCP host integrations as presentation transport only | Pilot against SDK registry and exact effects. Do not invent parallel hashing. |
| `Totem-Edge/hawk-node` | Source inventory of all effect entry points; native capability mapping; sidecar interface; signer/native dispatch enforcement; reconciliation; regression of existing MCP | Keep operator-only paths isolated; preserve read-only compatibility. |
| `AxiaInfra/axia-platform` | Customer runtime plane; distinct audiences/tenancy/credential flow; provider ports and external signer pilot; operational reliability | Preserve infrastructure MCP controls; no admin/customer capability bleed. |
| Domain product teams | Reviewed capability registration, action adapters, material terms, profile vectors; Ujuzi/product agent demos consume portable MCP, not privileged direct services | No profile overrides of ungrantable actions or lower enforcement. |

Suggested PR order:

1. G0 type/action inventory + threat model + A1 subset proposal (SDK, with provider inputs).
2. Transport-neutral schemas/registry stubs + negative tests (SDK).
3. Durable lifecycle/store extension and crash suite (SDK/agent-policy).
4. TAUX request/presentation/verifier interfaces and vectors (TAUX + SDK identity/authority).
5. Hawk read-only/prepare adapter and native byte-vector agreement (Hawk).
6. Axia customer gateway read-only/prepare and tenant/admin isolation tests (Axia).
7. Minimum TOM-008 conformance pack and offline verifier (all).
8. G3 Omnia pilot + evidence export; then G4 simulated act-core profile.

---

## 8. First demonstration and acceptance checklist

- [ ] Pin accepted MCP revision and TVI-A1 schema/encoding registry revision (or explicitly mark prototype-only digests).
- [ ] Choose the actually implemented Omnia testnet operation and existing action definition after inventory.
- [ ] Register profile and enable scoped read/prepare on Hawk and Axia.
- [ ] Prepare operations with independent isolated test accounts; compare equal route-independent effect fixtures.
- [ ] Request TAUX confirmation for the exact prepared operation; verify identity/account/provider/custody/terms/expiry.
- [ ] Deny agent self-approval and altered terms, revoked mandate and cross-tenant request.
- [ ] Dispatch via correct signer/port; prove duplicate retries and crash recovery do not repeat effects.
- [ ] Reconcile real testnet observation and document uncertain outcomes as held.
- [ ] Verify proof/evidence bundle independently; distinguish authority, assurance, execution and settlement.
- [ ] Repeat with simulated industrial workflow using act-core units, safety conditions and postconditions.

---

## 9. Cross-cutting delivery requirements

- **Security review:** every exposed transport must have regression tests for the same controls, not only MCP. No production write exposure before end-to-end conformance and security review.
- **Observability:** release dashboards track holds, reconciliation backlog, revocation behaviour, unauthorised port-call attempts and conformance status. Trace IDs are non-sensitive and correlate customer/operator audits without leaking payloads.
- **Recovery:** durable pending-operation backup/restore, crash-recovery drills, fencing of stale workers and explicit unknown-outcome runbooks.
- **Change control:** schema/version registry, immutable vectors, deprecation windows, migration map and pinned package/runtime release matrix.
- **Data handling:** tenant-scoped artifacts, encryption at rest where retained, retention/deletion policy, minimal personal data and privacy review for any anchor.
- **Assurance claims:** distinguish self-test, independent verification and certification; no production claim without reviewer-approved evidence links.

---

## 10. Source basis and limitations

This draft builds on a prior source-level review at pinned revisions, not a fresh full audit, implementation or measured conformance report:

- Totem SDK commit `a45048a`: builder MCP README, agent runtime, RFC-061 custody draft; prior TVI-A1 draft and findings from act-core, agent-policy and commitment families.
- Hawk commit `2e1d78b`: native MCP implementation and prior review of RFC-0011/RFC-0013.
- Axia commit `8e744f1`: MCP bridge README and agent-control governance.
- TAUX prior review (revision `3150c364` per prior conversation) and proposed assurance corrections; validate current APIs and repository ownership before implementation.
- MCP 2025-11-25 authorization and 2026-07-28 security considerations: transport authority, audience binding, no token passthrough. Pin selected protocol compatibility during implementation.
- W3C Secure Payment Confirmation candidate recommendation draft: payment-specific field confirmation; not a generic web-page proof mechanism.

Proposed names, schemas and tools are for review and have not been allocated official SDK RFC numbers. Types are illustrative semantic projections, not compilable SDK interfaces. Existing RFC identifiers and package behaviour must be verified against current implementation before merging code. Actual production commitments, golden vectors, security audits and integrations remain engineering deliverables.

### Open decisions for G0

1. Final package and repository placement for the runtime adapter and shared conformance pack.
2. Minimum frozen TVI-A1 subset needed for the first pilot, and who signs off registry entries.
3. Exact first Omnia operation and the two provider deployment shapes.
4. Who owns runtime-side durable state versus provider state, and which existing store is authoritative.
5. Trust topology for TAUX: local wallet vs hosted issuer, supported platform adapters and fallback rules.
6. Which security subsets gate read-only, prepare-only and dispatch separately.
7. Governance for action namespaces, profiles, deprecation and independent conformance attestations.
8. Whether Axia customer runtime is built on existing isolated agent runtime or a new service, after A0 inventory.
