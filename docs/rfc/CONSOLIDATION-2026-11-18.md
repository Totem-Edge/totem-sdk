# RFC consolidation register — 2026-11-18

**Purpose:** close the status drift identified in `docs/audits/rfc-coherence-audit-2026-10.md` by giving every open RFC one of five statuses, a named owner/consumer, and a next action. No design decisions are changed by this register.

**Basis:** RFC status headers as of `main@51aed956` (2026-11-18), the coherence audit (2026-10-26), and package facts from `totemsdk://packages`.

**Numbering note:** the enterprise inference-evidence RFC is an external product RFC. This repository already has an `RFC-001` (SDK Upgrade), so the enterprise document is referred to here as **`EAGI-RFC-001`** and must never be cited as `RFC-001` inside this repo.

---

## 1. Status taxonomy

| Status | Meaning | Must carry |
|---|---|---|
| **Active** | Being implemented now | Named consumer, owner, next action |
| **Blocked-on-X** | Design agreed; cannot proceed | The blocking RFC/package, named |
| **Parked** | Deliberate backlog | Written trigger for revisiting |
| **Landed** | Implemented | Version/commit reference |
| **Superseded-by-N** | Replaced in whole or in part | The successor, named |

"Draft" is no longer a terminal state. An RFC that has no consumer is **Parked**, not "Draft".

**Admission rule:** an RFC may be Active only with a named consumer — a shipped package, a product milestone, or another Active RFC.

**Ownership rule:** exactly one owner per contract surface; overlap is resolved by supersession, never parallel authorship.

**WIP cap:** ≤3 Active RFCs.

---

## 2. Tier 1 — platform truth (Active)

| RFC | Status | Next action |
|---|---|---|
| **RFC-063** Production Readiness & Maturity Promotion | Active — Phase 0 closeout; E1–E4 remain; B2/B7/B9 open | Finish E3 (maturity-aligned dist-tags, no alpha on `latest`) and E4 (one package-consistency contract across all public packages). Until these pass, no package may claim beta/rc/v1 externally. |
| **RFC-022 Amendment A** Governed async settlement & actual-usage accounting | Active — release-blocking correctness correction; **not implemented** | P0: actual-consumption carry-through so a settled operation records what was really used, not what was reserved. Blocks RFC-077 and any usage-denominated evidence. |
| **RFC-058** Custody Modes & Disclosure Gate | Active — partial (SignerPort, custody mode, VTXO/pool host methods, extension gate landed) | Close KMS + live E2E. This is the custody contract every hosted deployment conforms to. |
| **RFC-061** Custody Enforcement Boundaries (hosted signing, MCP, direct node) | **Blocked-on RFC-058** — no implementation found | Resume after 058 lands; hosted signing must be enforced, not documented. |

**Why these three:** RFC-063 makes maturity labels mean something; RFC-022A is the only RFC self-declared release-blocking; 058/061 define the deployment model for every product that signs on behalf of a user.

---

## 3. Tier 2 — foundational surfaces

| RFC | Status | Next action |
|---|---|---|
| **RFC-017** Decision Receipt Graph | Landed P0–P2; **P3 Parked** | P3 (ProofGraph persistence of decision receipts) resumes when a consumer needs decision lineage inside a portable bundle. Until then bundles carry receipts as raw artifacts. |
| **RFC-007** Storage Consolidation | **Landed except Phase 6 (recorded deferral)** | No action. Phase 6 stays deferred by the RFC's own text; stop describing the RFC as "in progress". |
| **RFC-031** Core-Wasm Sole Implementation | Active — P1–P4 landed | P5: retire `/legacy` JS crypto kernels. Breaking, so schedule with a deprecation window. |
| RFC-070 Namespace and Name Resolution | **Parked** — design only; no consumer; downstream of RFC-056 | Not actioned for implementation. Owns identity naming; RFC-071 owns availability announcements. Trigger: a consumer needs human-readable identity resolution, or RFC-056 reaches beta. |
| RFC-071 Announcement Envelope and Discovery Consolidation | **Active** — Phase 1 landed; Phase 2 remains | Phase 2: transport adapters (`pubsub-transport`, `omnia-relay`), host/registry indexing (`lookup-*`), MOKA integration. Phase 1 verified on disk: `AnnouncementEnvelope` + `announcementDigest` in `manifest`, `createPoolAnnouncement` in `liquidity-bond`. |

---

## 4. Consolidation outcomes from the RFC-001 review

| RFC | New status | Note |
|---|---|---|
| **RFC-028** Decision Output Correctness | **Landed — closed 2026-11-18** | V1–V3 in `@totemsdk/decision`, covered by the RFC-012 post-landing pass. |
| **RFC-029** Per-Question Acceptance | **Parked** | Trigger: a consumer requires per-question provider acceptance or `byType` assembly. |
| **RFC-030** Model-Aware Preflight / Shortlisting | **Parked** | Trigger: routing across ≥2 deployments for one alias, or per-request model selection with a receipt. Would amend `EAGI-RFC-001` §7 and AD-07. |
| **RFC-047** Experience Spine | **Parked** | Mechanics already shipped in `storage/journal`, `storage` ArtifactStore and `proofgraph`; residue is a payload-schema convention, not a package. No `@totemsdk/experience` package authorised. |
| **RFC-051** AI-Proposed Committed Facts | **Superseded (inference seam)** by `EAGI-RFC-001` | Retained as rationale for the decision, memory and mandate seams. |
| **RFC-056** Entity Projection | Active (one consumer) | Tests (none today), raw signed-claim disclosure, policy-backed purpose registry, manifest revisions. Header version drift corrected. |
| **RFC-077** Verifiable Adaptive Intelligence Lifecycle | **Parked — blocked on RFC-022A** | Experience Episode (§1) superseded by the RFC-047 activity model; §7 training-plan slice already shipped as `@totemsdk/act-training@0.1.0`; §10/§10.5 carved out for the model-release/provenance consumer; remainder parked. |

---

## 5. Deliberately not done in this pass

- No design content changed in any RFC.
- RFC-070 marked Parked and RFC-071 marked Active (Phase 2); neither was implemented.
- No code changes. RFC-063 E1–E4, RFC-022A, RFC-058/061 are tracked as Active/Blocked but unimplemented.
- `docs/maturity.md` not touched — it is dirty in the working tree and belongs to RFC-063 work.

---

## 6. Verification

```bash
grep -h -m1 'Status' docs/rfc/RFC-*.md | sort | uniq -c | sort -rn
```

Every RFC touched by this pass now resolves to one of the five statuses above. **This pass does not cover all open RFCs:** twelve still carry a `Draft` status and were outside Tier 1, Tier 2 and the consolidation set (industrial profiles 021–027, Omnia 035/038/048/055/057, Eefi 049/050/052/054/059/060, plus 062, 072, 074, 076, 078). They should be triaged in a follow-up pass using the same taxonomy; until then their ambiguity is known and recorded, not resolved.
