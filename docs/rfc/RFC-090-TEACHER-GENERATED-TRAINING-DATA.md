# RFC-090 — Teacher-Generated Training Data: A Generation Descriptor and a Source Clarification

**Status:** Draft — proposed. Extends RFC-077 with one record type and one optional field; no implementation is authorised by this document.
**Created:** 2026-11-30
**Scope:** `@totemsdk/intelligence/training` (one new record, two optional collection fields), RFC-077 §4 package boundaries, RFC-047 Experience interaction, RFC-007 Storage
**Related:** RFC-077 (verifiable adaptive intelligence lifecycle — the contract this amends), RFC-007 (Storage Journal and `ArtifactStore`), RFC-047 (Experience, Phase 0 only), RFC-022 Amendment A (actual-usage settlement). Prior art: GheekAI `RFC-DIST-001`, which implements this proposal outside the SDK and is the source of the field lists below.

> **Baseline:** RFC-077 as revised 2026-11-29, `@totemsdk/intelligence@0.2.1` on the `beta` dist-tag with `./training` in the packed export map. Everything here is additive. No new Manifest discriminant, no change to `TrainingPort`, no change to the training-run or release lifecycle.

## 1. Decision

RFC-077 covers training a student on examples whose provenance is a journal range or an
`ArtifactStore` reference. It has no vocabulary for an example whose **label was produced by a
teacher model**, which is now a commercially shipped workflow and is already implemented outside
the SDK.

Totem SHALL support teacher-generated training data with exactly three changes:

1. **Add `TeacherGenerationDescriptorV1`** — one sealed record per generation run, shared by every
   example it produced. It establishes the teacher identity, exact revision, generation policy,
   prompt source, output contract, validation that was applied, budgets and rights.
2. **Do not add a per-label record.** `TrainingExampleV1` already carries
   `label.epistemicStatus`, `label.sourceRef`, `labelDisagreement` and `attestationRefs`. A second
   record would create two sources of truth about what a label *is*.
3. **Clarify `TrainingCollectionV1.sourceSnapshot`** with an optional `sourceKind` discriminator and
   `generationRefs`, so a collection whose source is a generation is not indistinguishable from
   one with an accidentally empty journal range.

Deliberately **not** decided here: the distillation *method* (offline labelled dataset versus
online distribution matching), any claim that a distilled model is better, evaluation thresholds,
and whether synthetic datasets are billable artifacts.

## 2. Why now

Three facts, each verifiable today:

1. A hyperscaler ships prompt-in → labelled-dataset → student-model as a managed workflow, and
   exposes the intermediate labelled dataset as a named artifact
   (`distillation_labelled_dataset.jsonl`). The dataset is product, not waste.
2. The same documentation requires the **validation** set to contain ground-truth completions,
   because teacher output alone cannot measure quality. That is an external concession in favour of
   RFC-077's `holdoutPrecommit` — and a warning that a teacher's claims need a labelled holdout,
   not another teacher.
3. A working implementation of this proposal exists (GheekAI `RFC-DIST-001`, D1). The field lists in
   §4 are not hypothetical; they are what a real pipeline needed, including the fields that were
   added *after* the first draft because its absences were defects.

RFC-077 §2 lists **source/label poisoning** as a threat. Teacher-generated labels are a
machine-manufactured label stream that can look authoritative while being wrong, and there is no
existing field that distinguishes "a human observed this" from "a model asserted this and a
verifier agreed". `label.epistemicStatus` is the right place for that distinction; what is missing
is the *generation* that produced the label.

## 3. Prior art and deviations

The GheekAI implementation (`RFC-DIST-001`, D1, 2026-11-30) implements this proposal in application
code. Three deviations must be reconciled when this RFC lands, and are listed here so a reviewer
sees them up front:

| Gheek behaviour | Status in this proposal |
|---|---|
| Digest domains use a `GCF_` prefix (`GCF_TEACHER_GENERATION_V1`, …) | **Must change.** Canonical digest domains are part of the contract; this RFC specifies `TOTEM_*` domains. Adopting it changes every Gheek descriptor digest, which is acceptable for unreleased records and must be stated in the migration note (§9). |
| `TeacherGenerationDescriptorV1.sourceKind: "generation"` on the descriptor | **Drop upstream.** It exists only because `sourceSnapshot` cannot express a generation. Once §5 lands, the collection carries the discriminator and the descriptor field is redundant. |
| `budget.ledgerRef` is required when measured cost is positive | **Adopt.** A measured cost with no ledger row is an accounting hole. |

## 4. `TeacherGenerationDescriptorV1`

Schema name: `totem:training:teacher-generation/v1`. Lives in
`@totemsdk/intelligence/training`, alongside the records it references.

```ts
export interface TeacherGenerationDescriptorV1 {
  readonly schema: 'totem:training:teacher-generation/v1';
  /** Content address over the whole body. */
  readonly generationId: string;
  /**
   * Content address over the definition half only: task, teacher, config,
   * prompt source, contract, validation, ceiling, rights, policy.
   *
   * Examples reference this, not `generationId`, so a dataset's identity does
   * not move when the run costs more, happens later, or is replayed.
   */
  readonly definitionDigest: string;

  readonly task: {
    readonly taskId: string;
    readonly schemaRef: TrainingArtifactRef;
    readonly schemaVersion: string;
  };

  readonly teacher: {
    readonly provider: string;        // adapter family, e.g. a MaaS provider id
    readonly providerId: string;      // stable adapter id used for routing
    readonly modelId: string;
    /** Exact revision. A floating alias is not evidence. */
    readonly modelRevision: string;
    readonly endpointClass: 'cloud-api' | 'self-hosted' | 'local';
    readonly servedRegion?: string;
  };

  readonly generationConfig: {
    readonly temperature: number;
    readonly topP?: number;
    readonly topK?: number;
    readonly maxOutputTokens: number;
    readonly seed?: number;
    readonly thinking: boolean;
    readonly n: number;
  };

  readonly promptSource: {
    readonly promptCollectionId: string;
    readonly promptDigest: string;
    readonly promptTemplateRef?: TrainingArtifactRef;
  };

  readonly outputContract: {
    readonly kind: 'text' | 'class' | 'action' | 'trajectory';
    readonly schemaRef: TrainingArtifactRef;
  };

  /** What actually ran, not what was requested. */
  readonly validationPolicy: ResolvedValidation;

  readonly budget: {
    readonly ceiling: {
      readonly maxUsd: number;
      readonly maxRequests: number;
      readonly maxOutputTokens: number;
    };
    readonly settled: {
      readonly requests: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      /** null means unknown. A missing measurement is never zero. */
      readonly costUsd: number | null;
    };
    readonly currency: 'USD';
    /** Ledger row that carries the settled spend; required when costUsd > 0. */
    readonly ledgerRef: string | null;
  };

  readonly rights: {
    readonly policyRef: TrainingArtifactRef;
    /** The teacher's terms as read at generation time. */
    readonly teacherTermsRef: TrainingArtifactRef;
    readonly termsVersion: string;
    readonly termsRetrievedAt: number;
    readonly allowsCompetingModelTraining: boolean;
    readonly allowsDatasetRetention: boolean;
  };

  readonly counts: {
    readonly requested: number;
    readonly generated: number;
    readonly validated: number;
    readonly retained: number;
    readonly rejected: number;
  };

  /** Content address of the exported dataset bytes. */
  readonly datasetDigest: string;

  /** A declaration about the configuration, not proof that a teacher honoured it. */
  readonly reproducibility: 'declared-deterministic' | 'non-deterministic';

  /** Provider request ids, never prompt text. */
  readonly attestationRefs: readonly string[];

  readonly createdAt: number;
  readonly createdBy: string;
  readonly policyRef: TrainingArtifactRef;
}

export type ValidationPolicy =
  | { verifier: 'exec'; verifierId: string; timeoutSeconds: number }
  | { verifier: 'schema'; requiredFields?: readonly string[]; timeoutSeconds: number }
  | { verifier: 'none'; timeoutSeconds: number };

export interface ResolvedValidation {
  readonly verifier: 'exec' | 'schema' | 'none';
  readonly verifierId?: string;
  readonly requiredFields?: readonly string[];
  /** Present only for exec: the exact command that ran. */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly commandDigest?: string;
  readonly timeoutSeconds: number;
}
```

### 4.1 Why these fields and not fewer

| Field | Failure it prevents |
|---|---|
| `teacher.modelRevision` (exact) | Substitution: a different model answers while the descriptor names a familiar one. A floating alias (`latest`, `main`) is refused. |
| `generationConfig` | Reproducibility theatre: "trained with the same settings" when temperature, seed or thinking mode differed. |
| `promptSource.promptDigest` | Post-hoc prompt editing: the dataset can be regenerated only if the inputs are fixed and addressed. |
| `outputContract` | Silent shape drift: a class label and a free-text rationale are not the same label. |
| `validationPolicy` (resolved) | The single most important field. It records *what counted as correct*, including the exact command and its digest. `schema` shape-checking is not task success. |
| `budget.ceiling` + `settled` | Unbounded spend and dishonest accounting. |
| `rights.teacherTermsRef` + booleans | Using output the terms forbid, after the terms document has changed or moved. Capturing the *permissions*, not just the document id, is deliberate. |
| `counts` | Silent partial success: "completed" with 90% rejected. |
| `datasetDigest` | A record that describes a dataset it does not commit to. Without it the "product" is unverifiable. |
| `reproducibility` | A determinism claim nobody can check. |
| `attestationRefs` | Unverifiable provider interaction, without storing prompts or outputs in the record. |

### 4.2 Normative invariants

An implementation SHALL refuse a descriptor that violates any of these, rather than repair it:

1. `schema` is exactly `totem:training:teacher-generation/v1`.
2. `generationId` and `definitionDigest` are 64 lowercase hex characters.
3. `definitionDigest` recomputes over the definition half and matches.
4. `teacher.modelRevision` is present and is not `latest`, `main`, `master` or `head` (case-insensitive).
5. `promptSource.promptDigest` is a `sha3-256` digest.
6. `generationConfig.n ≥ 1`, `maxOutputTokens ≥ 1`, `temperature ≥ 0`.
7. `validationPolicy.timeoutSeconds > 0`.
8. For `verifier: 'exec'`: `verifierId` and `commandDigest` are present, and `commandDigest`
   recomputes over `{command, args}` and matches. For `schema`/`none`: no `command` or
   `commandDigest` is present.
9. `budget.currency === 'USD'`.
10. `settled.requests ≤ ceiling.maxRequests`, `settled.outputTokens ≤ ceiling.maxOutputTokens`,
    and `settled.costUsd ≤ ceiling.maxUsd` when known.
11. `settled.costUsd === null` is refused when `ceiling.maxUsd > 0`: record a hold, not a zero.
12. `ledgerRef` is present when `settled.costUsd` is a positive number.
13. `rights.policyRef` and `rights.teacherTermsRef` are `sha3-256`; `termsVersion` is non-empty.
14. `counts.retained + counts.rejected === counts.generated`; `validated ≤ generated`;
    `retained ≤ validated`; none negative.
15. `datasetDigest` is 64 lowercase hex characters.
16. `reproducibility` agrees with `generationConfig`: `declared-deterministic` iff
    `temperature === 0` and `seed !== undefined`.

### 4.3 Digest domains

```
TOTEM_TEACHER_GENERATION_V1      // generationId over the body
TOTEM_TEACHER_GENERATION_DEF_V1  // definitionDigest over the definition
TOTEM_VALIDATION_EVIDENCE_V1     // validation evidence artifact
TOTEM_CRITIQUE_V1                // critique artifact (when a critique pass runs)
```

Domain strings are contract. Implementations that already used different domains (GheekAI used
`GCF_*`) MUST migrate or declare the incompatibility (§9).

### 4.4 Sealing and construction order

`definitionDigest` is computed first, then examples are sealed against it, then the dataset bytes
and `datasetDigest`, then the descriptor. The ordering is normative because the reverse order
(the descriptor first, examples referencing `generationId`) makes dataset identity depend on
settlement and wall-clock time, and makes an idempotent replay produce a different dataset.

## 5. `TrainingCollectionV1.sourceSnapshot` clarification

The current field is:

```ts
readonly sourceSnapshot: {
  readonly journalRanges: readonly string[];
  readonly commitments: readonly string[];
  readonly from: number;
  readonly to: number;
};
```

`journalRanges`, `from` and `to` are journal semantics. A teacher-generated collection has no
journal range. Today that is expressed by an **empty** `journalRanges` with the generation in
`commitments` — which validates, but is invisible: a generic consumer cannot tell "generated" from
"the producer forgot the ranges", and a future validator that requires a non-empty range would
invalidate every such collection.

Proposed amendment, additive and backward compatible:

```ts
readonly sourceSnapshot: {
  /**
   * Absent means unspecified: the legacy behaviour, with no new requirement.
   * This preserves every existing collection, including ones with empty ranges.
   */
  readonly sourceKind?: 'journal' | 'generation' | 'mixed';
  readonly journalRanges: readonly string[];
  readonly commitments: readonly string[];
  readonly from: number;
  readonly to: number;
  /** Generation definition digests this collection was built from. */
  readonly generationRefs?: readonly string[];
};
```

Validation rules:

| `sourceKind` | Requirement |
|---|---|
| absent | unchanged from today |
| `'journal'` | `journalRanges` non-empty |
| `'generation'` | `generationRefs` non-empty; `journalRanges` may be empty; `from` and `to` MUST be `0` |
| `'mixed'` | both `journalRanges` and `generationRefs` non-empty |

`from`/`to` are deliberately not repurposed. A generation has no tick range, and giving the fields
a second meaning would be worse than requiring zero.

## 6. Per-example binding — no second record

A teacher-generated example is an ordinary `TrainingExampleV1` with these values:

| Field | Value | Meaning |
|---|---|---|
| `label.epistemicStatus` | `'inferred'`, or `'verified'` only with an independent verifier | who established the label |
| `label.sourceRef` | `teacher-generation:<definitionDigest>` | the descriptor that produced it |
| `labelDisagreement.conflictingLabelRefs` | competing candidates or a failed critique | disagreement is recorded, not smoothed |
| `labelDisagreement.resolutionRef` | the artifact that resolved it | required for a `train` split |
| `attestationRefs` | the provider request id for this example | per-example attribution |
| `supportingEvidenceRefs` | `validation:<evidenceDigest>`, `critique:<digest>` | what was checked |
| `counterEvidenceRefs` | critique output, when one ran | negative evidence is kept |
| `rightsRef` | the **intersection** of prompt rights and teacher-output rights | §7 |
| `outcome` | `'success'` / `'failure'` only when an `exec` verifier ran; otherwise `'unknown'` | eligibility |
| `qualityFlags` | `teacher-generated`, `teacher:<provider>/<model>`, `verifier:<kind>` | machine provenance without a new schema |

A separate `SyntheticLabelRecordV1` was considered and rejected. It would duplicate the `label`
block, give one example two places to disagree with itself, and create a second definition of what
a label is — the failure mode RFC-077 §1 exists to prevent.

**Verification is deliberately not a new record.** The verdict is an artifact reference. A label
record that certifies its own correctness repeats, one level down, the error RFC-077 §1 forbids at
the model level: *a party that produced a claim must not be the party that certifies it*. Whether a
standard `LabelEvaluationReportV1` is ever justified is deferred (Open Question 3).

## 7. Rights

Normative, because this is where synthetic data laundering actually happens:

1. A synthetic label inherits the **weakest** rights in its chain of custody.
2. Prompt rights and teacher-output terms are combined by **intersection, never union**. An
   unclear prompt does not become clean because the teacher was licensed.
3. A missing right is `null`/`unknown` and refuses the generation. It is never a green check.
4. Terms are captured with `termsVersion`, `termsRetrievedAt` and the permissions that matter
   (`allowsDatasetRetention`, `allowsCompetingModelTraining`), because terms documents change and a
   later re-read is not evidence of the terms then in force.
5. Permission to use output is not permission to train a competing model. That restriction binds
   the *student*, wherever it is trained.

## 8. Threat model additions

Additions to RFC-077 §2. Every row names the control field, not a procedure.

| Threat | Vector | Control |
|---|---|---|
| Label poisoning | Manipulated teacher output becomes training truth | resolved `validationPolicy`; `label.epistemicStatus`; rejected candidates retained |
| Teacher substitution | A different model answers than the descriptor names | exact `modelRevision`; `attestationRefs` |
| Descriptor forgery | A record asserts a generation that did not run | sealing (§4.2); no self-certification (§6) |
| Prompt exfiltration | Tenant prompts leak into provider logs or the record | `promptDigest` only in the descriptor; prompts in the dataset artifact under tenant scope |
| Cost runaway | Retries or provider loops exhaust budget | triple ceiling; stop before the breaching call |
| Terms drift | Output used under terms that no longer apply | captured permissions + version + retrieval time |
| Rights laundering | Teacher licence used to override prompt restrictions | intersection (§7.2) |
| Benchmark leakage | Prompt set contains holdout items | `holdoutPrecommit` committed before generation |
| Silent partial success | "Completed" with most examples rejected | reconciled `counts` |
| Self-certified verification | Teacher grades its own output and it is recorded as verified | `verified` only with `exec`; separate verification artifact |

## 9. Compatibility and migration

- **Additive.** New record type; optional collection fields; no Manifest change; `TrainingPort`
  untouched. RFC-077 §4's "no fifth Manifest type" holds.
- **Absent `sourceKind`** stays valid and unspecified, so no existing collection needs rewriting.
- **Digest domains** are the one genuinely breaking element. Adopting `TOTEM_*` domains changes
  `generationId` and `definitionDigest` for any existing producer. Since no generation records are
  published yet, this is a pre-release change; a producer that has already stored records must
  declare the version boundary rather than silently re-digest.
- **Export.** A consumer that has never seen the producer's code SHALL be able to validate the
  descriptor and recompute `datasetDigest` from the exported NDJSON. That is the portability claim
  this RFC exists to make true.

## 10. What this RFC does not do

- It does not choose an offline or online distillation method, and makes no accuracy claim.
- It does not define how a teacher is called, or which providers are acceptable.
- It does not authorise storing prompts or outputs inside a descriptor.
- It does not make a synthetic dataset a billable artifact.
- It does not replace the independent evaluation of the trained model (RFC-077 `EvaluationReportV1`).
- It does not assert that any legal obligation is satisfied; that remains with the provider and
  deployer.

## 11. Implementation evidence (non-normative)

GheekAI `RFC-DIST-001` D1 implements §4–§8 in application code and reports:

- 26 unit tests on the descriptor invariants, refusals, ledger posting and filter determinism;
- 9 API tests covering generation → NDJSON → rejections → spend → collection → **training plan bound
  to the generated collection**, plus tenant isolation, teacher substitution and idempotent replay;
- a live smoke against a real API process, real database and a real HTTP teacher, repeated twice
  with identical `generationId`, `definitionDigest`, `collectionId` and plan digest;
- exactly one committed `usage_events` row across three runs, deduped by the definition digest.

That implementation is evidence that the field list is sufficient, not evidence that the model
produced by such a dataset is any good. No distillation result has been claimed.

## 12. Open questions

1. **Package placement.** `@totemsdk/intelligence/training` keeps one vocabulary but grows the
   training surface. A separate `intelligence/datasets` subpath would be cleaner for consumers that
   only generate data. Recommendation: keep it in `/training`; revisit if a third data-production
   method appears.
2. **Multi-teacher generation.** One descriptor names one teacher. A run with routed domain experts
   needs either N descriptors plus a collection-level reference, or a `teachers[]` array. Not
   specified here; Gheek's implementation is single-teacher.
3. **Label evaluation.** Is a `LabelEvaluationReportV1` justified, or is an artifact reference
   enough? Recommendation: defer; the evidence reference is sufficient until a second producer
   needs to compare verdicts.
4. **Currency.** `currency: 'USD'` is a simplification. Multi-currency settlement needs a currency
   code plus a rate reference captured at settlement time.
5. **Prompt collections.** `promptSource` names a collection by id and digest, but there is no
   `PromptCollectionV1` record. Whether prompts deserve a first-class record (with rights) or stay
   an artifact is unresolved.
6. **Retention.** Rejected candidates are evidence. Whether they share the collection's retention
   class or need their own is a policy question, not a schema one.

## 13. Sources

Retrieved 2026-11-30 unless stated otherwise.

1. **Google Cloud** — *Supervised and distillation fine-tuning for open models*, Gemini Enterprise
   Agent Platform, last updated 2026-11-20 UTC.
   <https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/tuning/open-model-tuning>
2. **Hugging Face TRL** — *Distillation Trainer*.
   <https://huggingface.co/docs/trl/main/en/distillation_trainer>
3. **RFC-077** — Verifiable Adaptive Intelligence Lifecycle, revised 2026-11-29
   (`docs/rfc/RFC-077-VERIFIABLE-ADAPTIVE-INTELLIGENCE-LIFECYCLE.md`).
4. **GheekAI RFC-DIST-001** — *Governed Distillation and Model Adaptation*, 2026-11-30, and its
   live smoke evidence `docs/evidence/d1-live-smoke-2026-11-30.md`, in the GheekAI
   `compute-fabric` repository.
