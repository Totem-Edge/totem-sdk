# @totemsdk/proof

Portable proof layer for Totem Edge — create, sign, verify, and anchor WOTS-signed proof envelopes on Minima.

No network. No DHT. No blockchain submission. Pure cryptographic proof primitives.

## Installation

```bash
npm install @totemsdk/proof
```

## Overview

`@totemsdk/proof` gives you a self-contained proof envelope type (`SignedProof`) with full lifecycle support:

- **Create** — build a typed proof over any subject with evidence, links, and expiry
- **Sign** — WOTS-sign the canonical JSON of the proof (production callers must use `signWithLease` or another durable one-time-index scheme)
- **Verify** — recompute the digest from scratch and verify the WOTS signature
- **Anchor commitment** — compute a deterministic `createAnchorCommitment` hash suitable for on-chain stamping via [`@totemsdk/proof-integritas`](https://www.npmjs.com/package/@totemsdk/proof-integritas)
- **Anchor verification** — check `txId`/confirmations/status through a caller-supplied verifier; this package itself performs no chain or network I/O
- **Extend** — implement `ProofProvider` to plug in any anchoring backend

### What each layer proves

| Check | Proves | Does NOT prove |
|---|---|---|
| `verifyProof(signed)` | `proofId` matches, WOTS signature is valid over canonical unsigned fields, not expired, returns `signerAddress` | anchoring, chain finality, or that `signerAddress` matches policy/`issuer` intent |
| `matchesAnchorCommitment(signed, anchor)` | `anchor.hash` equals `createAnchorCommitment(proofId + subject)` | `provider`, `txId`, `confirmedAt`, chain inclusion, signer consent to the anchor |
| `verifyAnchorWithVerifier(signed, anchor, verifier, opts)` | commitment matches plus verifier-approved `txId`/confirmations/status | that the injected verifier itself is trustworthy |
| `verifyProofWithAnchoring(signed, anchor, verifier)` | separate `proofValid`/`signatureValid`/`anchorVerified` fields | does not collapse signature and anchoring into one `valid` flag |

`SignedProof.anchor` is mutable, unverified post-hoc metadata outside the signed region. For new code prefer `createAnchoredProof(signed, anchor)` and verify the anchor explicitly.

## All exports

### Lifecycle

| Export | Description |
|--------|-------------|
| `createProof(params)` | Build an `UnsignedProof` with a computed `proofId` |
| `signProof(unsigned, seed, keyIndex)` | **Low-level:** WOTS-sign using a caller-managed one-time index. Use `signWithLease` for production signing |
| `signWithLease(unsigned, seed, leaseProvider, options?)` | Reserve a one-time WOTS index, sign, commit; burns reservation on failure |
| `verifyProof(signed, options?)` | Proof check — proofId integrity + WOTS signature + expiry only; returns `ProofVerifyResult` |
| `verifyProofWithAnchoring(signed, anchor, verifier, options?)` | Composite report with distinct `proofValid`, `signatureValid`, `anchorVerified`, etc. |
| `verifyProofSignature(signed)` | Signature-only check — returns `boolean` |
| `verifyProofPayload(signed)` | Expiry-only check — returns `boolean` |

### Anchoring (commitment and separate verification)

| Export | Description |
|--------|-------------|
| `createAnchorCommitment(signed)` | Deterministic SHA3-256 commitment over `proofId + subject` — submit to an anchoring provider |
| `createAnchoredProof(signed, anchor)` | Pair a proof with an anchor record outside the signed envelope |
| `attachAnchor(signed, anchorRef)` | **Deprecated:** attaches mutable metadata outside the signed region; ignored by `verifyProof` |
| `matchesAnchorCommitment(signed, anchorRef)` | Commitment-equality check only; not chain verification |
| `verifyAnchorRef(signed, anchorRef)` | **Deprecated alias** for commitment equality only |
| `verifyAnchorWithVerifier(signed, anchorRef, verifier, options?)` | Fail-closed txId + verifier/confirmation/status check; performs no I/O itself |

### Specialised proof helpers

| Export | Description |
|--------|-------------|
| `createManifestProof(params)` | Build an unsigned proof bound to a `SignedManifest` |
| `verifyManifestProof(signed)` | Verify a manifest proof — signature + manifest binding |
| `createIdentityProof(params)` | Build an unsigned proof bound to an identity document |
| `verifyIdentityProof(signed)` | Verify an identity proof |

### Canonical helpers

| Export | Description |
|--------|-------------|
| `computeProofId(unsigned)` | SHA3-256 of the canonical JSON of an unsigned proof |
| `hashProofPayload(proof)` | Hash the `payload` field for comparison |
| `hashEvidence(evidence)` | Hash an array of `EvidenceRef` entries for deduplication |
| `toHex(bytes)` | Uint8Array → lowercase hex string (no 0x prefix) |
| `canonicalJson(value)` | Deterministic JSON — sorted keys, no `undefined` values |

## Type reference

### `ProofKind`

```typescript
type ProofKind =
  | 'attestation' | 'ownership' | 'capability'
  | 'revocation'  | 'delegation' | 'manifest'
  | 'identity'    | 'custom';
```

### `UnsignedProof`

```typescript
interface UnsignedProof {
  proofId: string;          // totem:proof:<sha3-256-hex>
  kind: ProofKind;
  subject: ProofSubject;
  issuer: string;           // Minima address or DID
  issuedAt: number;         // Unix ms
  expiresAt?: number;
  evidence?: EvidenceRef[];
  links?: ProofLink[];
  payload?: Record<string, unknown>;
}
```

### `SignedProof`

```typescript
interface SignedProof extends UnsignedProof {
  signature: {
    address: string;        // Minima address derived from the signing key
    publicKey: string;      // WOTS PKdigest hex (32 bytes)
    signature: string;      // WOTS signature hex (1088 bytes)
    message?: string;       // Optional debug context — never used in verification
  };
  anchor?: AnchorRef;
  rootIdentityProof?: string;
}
```

### `AnchorRef`

```typescript
interface AnchorRef {
  provider: string;         // e.g. 'integritas'
  hash: string;             // Hex commitment submitted to the provider
  txId?: string;            // On-chain transaction ID (after confirmation)
  confirmedAt?: number;     // Unix ms of on-chain confirmation
  metadata?: Record<string, unknown>;
}
```

### `ProofVerifyResult`

```typescript
interface ProofVerifyResult {
  valid: boolean;
  expired?: boolean;
  reason?: string;
  signerAddress?: string;
}
```

### `ProofOperationResult`

```typescript
interface ProofOperationResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  providerRef?: string;
}
```

### `ProofProvider`

```typescript
interface ProofProvider {
  readonly capabilities: ProofProviderCapability[];
  stampHash?(params: { hash: string }): Promise<ProofOperationResult>;
  checkHash?(params: { hash: string }): Promise<ProofOperationResult>;
  verifyHash?(params: { hash: string; reportRequired?: boolean }): Promise<ProofVerifyResult>;
  anchorProof?(proof: SignedProof): Promise<ProofOperationResult>;
  checkProof?(proof: SignedProof): Promise<ProofOperationResult>;
  verifyProof?(proof: SignedProof, options?: { skipLocalVerification?: boolean }): Promise<ProofVerifyResult>;
}

type ProofProviderCapability =
  | 'hash:stamp' | 'hash:check' | 'hash:verify'
  | 'proof:anchor' | 'proof:check' | 'proof:verify';
```

## Usage

```typescript
import {
  createProof,
  signWithLease,
  verifyProofWithAnchoring,
  createAnchorCommitment,
  createAnchoredProof,
} from '@totemsdk/proof';

// 1. Create
const unsigned = createProof({
  kind: 'attestation',
  subject: { id: 'totem:subject:device:abc123', kind: 'device' },
  issuer: 'MxROOT...',
  evidence: [{ id: 'ev-1', kind: 'hash', hash: 'deadbeef...' }],
});

// 2. Sign through a durable lease provider (never reuse a WOTS index)
const signed = await signWithLease(unsigned, seed, leaseProvider);

// 3. Proof verification (signature + expiry only; not anchoring)
const proofResult = verifyProof(signed);
console.assert(proofResult.valid, proofResult.reason);

// 4. Anchor — submit createAnchorCommitment(signed) via Integritas/proof-anchor
const commitment = createAnchorCommitment(signed);
const anchor = { provider: 'integritas', hash: commitment, txId: 'tx-abc' };
const anchored = createAnchoredProof(signed, anchor);

// 5. Verify both obligations separately with your provider/chain verifier
const report = await verifyProofWithAnchoring(anchored.proof, anchored.anchor, anchorVerifier);
console.assert(report.signatureValid && report.anchorVerified, report.reasons);
```

## Security notes

### Signature scope

`signProof` / `signWithLease` digest the full `UnsignedProof` including `proofId`. `verifyProof` strips `signature`, `anchor`, and `rootIdentityProof` before recomputing — ensuring the digest is computed over exactly the same fields that were signed. `signature.message` is never used during verification. `verifyProof(...).valid === true` means **valid WOTS signature over the unsigned proof + not expired**, not "anchored" and not "issuer address policy passed".

### One-time WOTS keys

Each WOTS signature consumes one one-time key index. `signProof` trusts the caller to manage that index and is unsafe for production use unless the caller has a durable one-time-key reservation scheme. Production signing must use `signWithLease` with a durable [`@totemsdk/wots-lease`](https://www.npmjs.com/package/@totemsdk/wots-lease) provider (or another scheme); reusing an index leaks the private key. `signWithLease` burns the reservation if commit fails.

### Anchor vs signature

`createAnchorCommitment` produces a commitment over `proofId + subject` that is submitted to an anchoring provider. It is **separate** from the WOTS signature — anchoring a proof does not re-sign it, and it does not bind the signature bytes. `AnchorRef` metadata (`provider`, `txId`, `confirmedAt`) is post-hoc, mutable and outside the signed region; `verifyProof` ignores it. Only `verifyAnchorWithVerifier` (with a chain/provider verifier) can assert anchoring; `@totemsdk/proof-anchor` owns the durable anchor lifecycle and `@totemsdk/proofgraph` owns graph-level anchor observations.

## Related packages

- [`@totemsdk/proofgraph`](https://www.npmjs.com/package/@totemsdk/proofgraph) — queryable DAG of proof relationships
- [`@totemsdk/proof-integritas`](https://www.npmjs.com/package/@totemsdk/proof-integritas) — Integritas v2 anchoring provider
- [`@totemsdk/identity`](https://www.npmjs.com/package/@totemsdk/identity) — identity claims and resolution
- [`@totemsdk/core`](https://www.npmjs.com/package/@totemsdk/core) — WOTS signing primitives
- [`@totemsdk/wots-lease`](https://www.npmjs.com/package/@totemsdk/wots-lease) — WOTS key index reservation

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).


## Testing

Tests live outside the published package in `tests/unit/proof/`. Qualification profiles are recorded in `qualification/registry.json`. Package `test:*` scripts are repository delegates; tests are not shipped.
