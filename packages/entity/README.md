# @totemsdk/entity

Disclosure-bounded entity resolution and projection for the Totem SDK (RFC-056).

An **entity** is a resolved cryptographic actor: a root identity, optionally a
semantic identity document, manifests, claims, ownership proofs and authority
grants. A **projection** is a privacy-bounded output for one interaction.

## Status — Beta (0.2.1)

`@totemsdk/entity` is **Beta**: the resolution/projection model and section
levels are usable and covered by the conformance suite, but the API may still
change before RC. It remains outside the production support surface and holds no
on-chain value.

Known limits:

- No network/DHT resolution; sources are local and already verifiable.
- Authority grants must be verified by `@totemsdk/authority` before they are
  passed as `EntityAuthorityGrant`; this package never evaluates mandates.
- Duplicate authority grant ids are reported as a contradiction and only the
  first is disclosed.
- Root proofs require an injected `IdentityProofVerifier`; without one the
  children section stays `invalid`, never `known`.

```ts
import { resolveEntity, projectEntity } from '@totemsdk/entity';
import { createRootIdentityProofVerifier } from '@totemsdk/root-identity';

const resolution = await resolveEntity(
  {
    identity: identityGraph,
    manifest: signedManifest,
    rootIdentityProof,
    authority: grantsVerifiedByAuthority,
  },
  {
    asOf: Date.now(),
    proofVerifier: createRootIdentityProofVerifier(),
  },
);

const view = projectEntity(resolution, {
  mode: 'purpose-bound',
  purposes: ['capabilities'],
});

// root + manifest only; identity, claims, children and authority are withheld.
```

## Guarantees

- **Disclosure-bounded:** absence of disclosure is `unknown`, never `invalid`
  and never `false`.
- **No disclosure is the privacy floor:** a minimal view contains no root, no
  `entityRef` and no semantic identity. Root is disclosed only when requested.
- **No invented data:** a section is disclosed only when it was supplied and
  verified.
- **Explicit time:** every resolution and view carries `asOf`; projections must
  match the resolution time.
- **No hidden authority:** root ancestry is evidence only. `@totemsdk/entity`
  never grants `manifest:sign`, mandates or governance rights.

## Sections and levels

| Level | Section | Meaning |
|---|---|---|
| 0 | `root` | same cryptographic actor |
| 1 | `children` | these addresses share a root |
| 2 | `identity` | semantic Totem identity |
| 3 | `manifest` | I provide these capabilities |
| 4 | `claims` | I possess X / own Y / satisfy Z |
| 5 | `authority` | I may perform Q |

## Modes

- `minimal` (default): no sections; no root or `entityRef`.
- `available`: every verified section up to `maxDisclosureLevel`.
- `purpose-bound`: only the sections required by the requested purposes.

## What it does not do

No network/DHT resolution, signing, key custody, authority verification, policy
evaluation, persistence or chain anchoring. Authority grants must already be
verified by `@totemsdk/authority`; root proofs are verified through an injected
verifier so this package does not depend on the wallet.

See `docs/rfc/RFC-056-ENTITY-PROJECTION.md` for the normative design.

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).


## Testing

Tests live outside the published package in `tests/unit/entity/`. Package `test:*` scripts are repository delegates.
