/**
 * @totemsdk/proof — test suite
 */

import {
  canonicalJson,
  computeProofId,
  hashProofPayload,
  hashEvidence,
  toHex,
  createProof,
  signProof,
  signWithLease,
  verifyProofSignature,
  verifyProofPayload,
  verifyProof,
  createAnchorCommitment,
  createAnchoredProof,
  attachAnchor,
  matchesAnchorCommitment,
  verifyAnchorRef,
  verifyAnchorWithVerifier,
  verifyProofWithAnchoring,
  createManifestProof,
  manifestContentId,
  verifyManifestProof,
  createIdentityProof,
  verifyIdentityProof,
} from '../index';
import type { UnsignedProof, SignedProof, EvidenceRef } from '../index';

import { signManifest } from '@totemsdk/manifest';
import {
  signIdentityClaim,
  createDelegationClaim,
  createIdentityDocument,
} from '@totemsdk/identity';
import { wotsKeypairFromSeed, scriptFromWotsPk, scriptToAddress, createUnifiedChildTreeKey } from '@totemsdk/core';

function testSeed(n: number): Uint8Array {
  const s = new Uint8Array(32);
  s[0] = n & 0xff;
  s[1] = (n >> 8) & 0xff;
  return s;
}

const SEED_A = testSeed(1);
const SEED_B = testSeed(2);

function deriveAddress(seed: Uint8Array, keyIndex: number): string {
  const kp = wotsKeypairFromSeed(seed, keyIndex);
  return scriptToAddress(scriptFromWotsPk(kp.pk));
}

function deriveWasmAddress(seed: Uint8Array, _keyIndex: number): string {
  const tree = createUnifiedChildTreeKey(seed, 0);
  return scriptToAddress(scriptFromWotsPk(tree.getPublicKey()));
}

// ─── 1. canonicalJson is stable across different key orderings ─────────────────

describe('canonicalJson', () => {
  it('produces identical output regardless of key insertion order', () => {
    const a = canonicalJson({ z: 1, a: 2, m: 3 });
    const b = canonicalJson({ m: 3, z: 1, a: 2 });
    const c = canonicalJson({ a: 2, m: 3, z: 1 });
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe('{"a":2,"m":3,"z":1}');
  });

  it('handles nested objects recursively', () => {
    const a = canonicalJson({ b: { y: 1, x: 2 }, a: 3 });
    const b = canonicalJson({ a: 3, b: { x: 2, y: 1 } });
    expect(a).toBe(b);
  });

  it('handles arrays (preserves order)', () => {
    const a = canonicalJson({ items: [3, 1, 2] });
    const b = canonicalJson({ items: [3, 1, 2] });
    expect(a).toBe(b);
    expect(a).toBe('{"items":[3,1,2]}');
  });
});

// ─── 2. computeProofId is deterministic ───────────────────────────────────────

describe('computeProofId', () => {
  it('returns the same ID for the same input', () => {
    const core = {
      kind: 'attestation' as const,
      subject: { id: 'subj-1', kind: 'device' },
      issuer: 'MxISSUER',
      issuedAt: 1000,
    };
    const id1 = computeProofId(core);
    const id2 = computeProofId(core);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^totem:proof:/);
  });

  it('returns different IDs for different subjects', () => {
    const core1 = {
      kind: 'attestation' as const,
      subject: { id: 'subj-1', kind: 'device' },
      issuer: 'MxISSUER',
      issuedAt: 1000,
    };
    const core2 = {
      kind: 'attestation' as const,
      subject: { id: 'subj-2', kind: 'device' },
      issuer: 'MxISSUER',
      issuedAt: 1000,
    };
    expect(computeProofId(core1)).not.toBe(computeProofId(core2));
  });
});

// ─── 3. Wrapper metadata does not affect proofId ──────────────────────────────

describe('proofId immutability to wrapper metadata', () => {
  it('adding anchor/signature fields to a wrapper does not change proofId', () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-1', kind: 'device' },
      issuer: 'MxISSUER',
      issuedAt: 1000,
    });
    const proofId = proof.proofId;

    // Simulate wrapping with external metadata (as done by SignedProof)
    const wrapper = {
      ...proof,
      signature: { address: 'Mx...', publicKey: 'pk', signature: 'sig' },
      anchor: { provider: 'test', hash: 'abc123' },
      rootIdentityProof: 'some-proof-string',
    };

    // The proofId in the unsigned proof is unchanged
    expect(wrapper.proofId).toBe(proofId);
  });
});

// ─── 4. createProof produces a valid UnsignedProof ────────────────────────────

describe('createProof', () => {
  it('produces a UnsignedProof with all required fields', () => {
    const proof = createProof({
      kind: 'ownership',
      subject: { id: 'subj-2', kind: 'sensor', address: 'MxADDR' },
      issuer: 'MxISSUER',
      issuedAt: 5000,
      payload: { ref: 'extra' },
    });
    expect(proof.proofId).toMatch(/^totem:proof:/);
    expect(proof.kind).toBe('ownership');
    expect(proof.subject.id).toBe('subj-2');
    expect(proof.issuer).toBe('MxISSUER');
    expect(proof.issuedAt).toBe(5000);
    expect(proof.payload).toEqual({ ref: 'extra' });
  });

  it('defaults issuedAt to approximately now', () => {
    const before = Date.now();
    const proof = createProof({
      kind: 'custom',
      subject: { id: 'x', kind: 'y' },
      issuer: 'MxZ',
    });
    const after = Date.now();
    expect(proof.issuedAt).toBeGreaterThanOrEqual(before);
    expect(proof.issuedAt).toBeLessThanOrEqual(after);
  });

  it('includes evidence when provided', () => {
    const ev: EvidenceRef = { id: 'ev-1', kind: 'hash', hash: 'deadbeef' };
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'x', kind: 'y' },
      issuer: 'MxZ',
      evidence: [ev],
    });
    expect(proof.evidence).toHaveLength(1);
    expect(proof.evidence![0].id).toBe('ev-1');
  });
});

// ─── 5. sign → verifyProof round-trip ─────────────────────────────────────────

describe('signProof / verifyProof round-trip', () => {
  it('sign then verifyProof returns { valid: true }', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-rt', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);
    const result = verifyProof(signed);
    expect(result.valid).toBe(true);
    expect(result.signerAddress).toBeDefined();
  }, 30000);
});

// ─── 6. Tampered subject fails verifyProofSignature ───────────────────────────

describe('verifyProofSignature tamper detection', () => {
  it('mutated subject.id fails signature verification', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'original-subject', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);

    const tampered: SignedProof = {
      ...signed,
      subject: { ...signed.subject, id: 'tampered-subject' },
    };

    expect(verifyProofSignature(tampered)).toBe(false);
  }, 30000);
});

// ─── 7. verifyProofPayload detects expired proof ──────────────────────────────

describe('verifyProofPayload', () => {
  it('returns false when expiresAt is in the past', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-exp', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
      expiresAt: 1001, // already expired
    });
    const signed = signProof(proof, SEED_A, 0);
    expect(verifyProofPayload(signed)).toBe(false);
  }, 30000);

  it('returns true when expiresAt is in the future', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-future', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
      expiresAt: Date.now() + 99999999,
    });
    const signed = signProof(proof, SEED_A, 0);
    expect(verifyProofPayload(signed)).toBe(true);
  }, 30000);
});

// ─── 8. verifyProof returns expired:true for expired proof ────────────────────

describe('verifyProof expiry', () => {
  it('returns { valid: false, expired: true } for expired proof', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-exp2', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
      expiresAt: 1001, // past
    });
    const signed = signProof(proof, SEED_A, 0);
    const result = verifyProof(signed);
    expect(result.valid).toBe(false);
    expect(result.expired).toBe(true);
  }, 30000);
});

// ─── 9. signature.message field is ignored during verification ────────────────

describe('signature.message is ignored', () => {
  it('adding a wrong signature.message does not affect verifyProof result', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-msg', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);

    const withFakeMessage: SignedProof = {
      ...signed,
      signature: { ...signed.signature, message: 'fake message that was never signed' },
    };

    const result = verifyProof(withFakeMessage);
    expect(result.valid).toBe(true);
  }, 30000);
});

// ─── 10. createAnchorCommitment is deterministic ──────────────────────────────

describe('createAnchorCommitment', () => {
  it('produces the same commitment for the same proof', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-anc', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);
    const c1 = createAnchorCommitment(signed);
    const c2 = createAnchorCommitment(signed);
    expect(c1).toBe(c2);
    expect(typeof c1).toBe('string');
    expect(c1.length).toBeGreaterThan(0);
  }, 30000);

  it('produces different commitments for different proofs', async () => {
    const proof1 = createProof({
      kind: 'attestation',
      subject: { id: 'subj-anc-1', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const proof2 = createProof({
      kind: 'attestation',
      subject: { id: 'subj-anc-2', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed1 = signProof(proof1, SEED_A, 0);
    const signed2 = signProof(proof2, SEED_A, 0);
    expect(createAnchorCommitment(signed1)).not.toBe(createAnchorCommitment(signed2));
  }, 30000);
});

// ─── 11. attachAnchor preserves proofId ───────────────────────────────────────

describe('attachAnchor', () => {
  it('preserves proofId after attaching anchor', async () => {
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-anch', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);
    const commitment = createAnchorCommitment(signed);
    const anchored = attachAnchor(signed, {
      provider: 'test-provider',
      hash: commitment,
      txId: 'tx-abc',
    });

    expect(anchored.proofId).toBe(signed.proofId);
    expect(anchored.anchor).toBeDefined();
    expect(anchored.anchor!.provider).toBe('test-provider');
    expect(verifyAnchorRef(anchored, anchored.anchor!)).toBe(true);
  }, 30000);
});

// ─── 11b. Anchor metadata trust boundary ─────────────────────────────────────

function makeSignedProof(seed: Uint8Array, keyIndex: number, subjectId: string): SignedProof {
  const proof = createProof({
    kind: 'attestation',
    subject: { id: subjectId, kind: 'device' },
    issuer: deriveAddress(seed, keyIndex),
    issuedAt: 1000,
  });
  return signProof(proof, seed, keyIndex);
}

describe('anchor metadata is outside the signed region', () => {
  it('verifyProof ignores forged or changed anchor metadata', () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-ignore');
    const forged = attachAnchor(signed, {
      provider: 'attacker',
      hash: 'not-a-real-commitment',
      txId: 'fake-tx',
      confirmedAt: 123456,
    });
    expect(verifyProof(forged).valid).toBe(true);
    expect(verifyProof({ ...signed, anchor: undefined }).valid).toBe(true);
  });

  it('matchesAnchorCommitment checks only the commitment hash', () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-match');
    const commitment = createAnchorCommitment(signed);
    expect(matchesAnchorCommitment(signed, { provider: 'p', hash: commitment })).toBe(true);
    expect(verifyAnchorRef(signed, { provider: 'p', hash: commitment })).toBe(true);
    expect(matchesAnchorCommitment(signed, { provider: 'p', hash: '0'.repeat(64) })).toBe(false);
  });

  it('createAnchoredProof keeps the anchor outside the proof object', () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-wrapper');
    const commitment = createAnchorCommitment(signed);
    const anchored = createAnchoredProof(signed, { provider: 'p', hash: commitment, txId: 'tx-1' });
    expect('anchor' in anchored.proof).toBe(false);
    expect(anchored.proof.proofId).toBe(signed.proofId);
    expect(anchored.anchor.txId).toBe('tx-1');
  });

  it('verifyAnchorWithVerifier requires txId by default', async () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-no-tx');
    const commitment = createAnchorCommitment(signed);
    const verify = jest.fn(async () => ({ valid: true, status: 'confirmed', confirmations: 6 }));
    const result = await verifyAnchorWithVerifier(
      signed,
      { provider: 'integritas', hash: commitment },
      { verify },
    );
    expect(result.commitmentMatches).toBe(true);
    expect(result.txIdPresent).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/txId is required/);
    expect(verify).not.toHaveBeenCalled();
  });

  it('verifyAnchorWithVerifier passes proof binding to the verifier and reports confirmations', async () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-verify');
    const commitment = createAnchorCommitment(signed);
    const verify = jest.fn(async () => ({
      valid: true,
      status: 'confirmed',
      confirmations: 6,
      confirmedAt: 987654,
    }));
    const anchor = { provider: 'integritas', hash: commitment, txId: 'tx-ok' };

    const result = await verifyAnchorWithVerifier(signed, anchor, { verify });
    expect(result).toMatchObject({
      commitmentMatches: true,
      txIdPresent: true,
      verified: true,
      status: 'confirmed',
      confirmations: 6,
      confirmedAt: 987654,
    });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      hash: commitment,
      provider: 'integritas',
      txId: 'tx-ok',
      proofId: signed.proofId,
      commitment,
    }));
  });

  it('verifyAnchorWithVerifier enforces commitment, confirmations, status and verifier failures', async () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-fail');
    const commitment = createAnchorCommitment(signed);
    const verify = jest.fn(async () => ({
      valid: true,
      status: 'pending',
      confirmations: 1,
    }));
    const anchor = { provider: 'p', hash: commitment, txId: 'tx-1' };

    const wrongHash = await verifyAnchorWithVerifier(
      signed,
      { ...anchor, hash: 'f'.repeat(64) },
      { verify },
    );
    expect(wrongHash.commitmentMatches).toBe(false);
    expect(wrongHash.verified).toBe(false);
    expect(verify).not.toHaveBeenCalled();

    const lowConfirmations = await verifyAnchorWithVerifier(
      signed,
      anchor,
      { verify },
      { minConfirmations: 3 },
    );
    expect(lowConfirmations.verified).toBe(false);
    expect(lowConfirmations.reason).toMatch(/confirmations 1 below required 3/);

    const wrongStatus = await verifyAnchorWithVerifier(
      signed,
      anchor,
      { verify },
      { requireConfirmedStatus: true },
    );
    expect(wrongStatus.verified).toBe(false);
    expect(wrongStatus.reason).toMatch(/status is pending/);

    const throwing = await verifyAnchorWithVerifier(
      signed,
      anchor,
      { verify: async () => { throw new Error('rpc down'); } },
    );
    expect(throwing.verified).toBe(false);
    expect(throwing.reason).toMatch(/verifier failed: rpc down/);
  });

  it('verifyProofWithAnchoring reports signature and anchor obligations separately', async () => {
    const signed = makeSignedProof(SEED_A, 0, 'subj-anc-composite');
    const commitment = createAnchorCommitment(signed);
    const anchor = {
      provider: 'integritas',
      hash: commitment,
      txId: 'tx-anc-1',
    };
    const verifier = {
      verify: jest.fn(async () => ({
        valid: true,
        status: 'confirmed',
        confirmations: 6,
        confirmedAt: 5555,
      })),
    };

    const good = await verifyProofWithAnchoring(signed, anchor, verifier);
    expect(good).toMatchObject({
      proofValid: true,
      signatureValid: true,
      proofIdValid: true,
      payloadValid: true,
      expired: false,
      anchorPresent: true,
      anchorCommitmentValid: true,
      anchorVerified: true,
      anchorStatus: 'confirmed',
      anchorConfirmations: 6,
      anchorConfirmedAt: 5555,
    });

    const rejected = await verifyProofWithAnchoring(
      signed,
      anchor,
      { verify: async () => ({ valid: false, status: 'failed', reason: 'not on chain' }) },
    );
    expect(rejected.proofValid).toBe(true);
    expect(rejected.signatureValid).toBe(true);
    expect(rejected.anchorVerified).toBe(false);
    expect(rejected.anchorReason).toBe('not on chain');

    const missing = await verifyProofWithAnchoring(signed, undefined, verifier);
    expect(missing.proofValid).toBe(true);
    expect(missing.anchorPresent).toBe(false);
    expect(missing.anchorVerified).toBe(false);

    const expiredProof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-anc-exp', kind: 'device' },
      issuer: deriveAddress(SEED_A, 0),
      issuedAt: 1000,
      expiresAt: 1001,
    });
    const expiredSigned = signProof(expiredProof, SEED_A, 0);
    const expired = await verifyProofWithAnchoring(expiredSigned, undefined, verifier);
    expect(expired.signatureValid).toBe(true);
    expect(expired.payloadValid).toBe(false);
    expect(expired.expired).toBe(true);
    expect(expired.proofValid).toBe(false);
  });
});

// ─── 11c. signWithLease fail-closed path ─────────────────────────────────────

describe('signWithLease', () => {
  const LEASE_SEED = testSeed(9);

  function leaseProof(subjectId: string): UnsignedProof {
    return createProof({
      kind: 'attestation',
      subject: { id: subjectId, kind: 'device' },
      issuer: deriveAddress(LEASE_SEED, 1),
      issuedAt: 1000,
    });
  }

  it('reserves, signs at the leased index, and commits the reservation', async () => {
    const proof = leaseProof('subj-lease-ok');
    const leaseProvider = {
      reserveKeyUse: jest.fn(async () => ({
        reservationId: 'res-1',
        indices: { addressIndex: 0, l1: 0, l2: 1 },
      })),
      commitKeyUse: jest.fn(async () => {}),
      burnReservation: jest.fn(async () => {}),
    };

    const signed = await signWithLease(proof, LEASE_SEED, leaseProvider, {
      treeId: 'tree-a',
      ttlMs: 12_000,
    });

    expect(leaseProvider.reserveKeyUse).toHaveBeenCalledWith(expect.objectContaining({
      treeId: 'tree-a',
      ttlMs: 12_000,
      payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    }));
    expect(leaseProvider.commitKeyUse).toHaveBeenCalledWith('res-1', signed.proofId);
    expect(leaseProvider.burnReservation).not.toHaveBeenCalled();
    expect(signed.signature.address).toBe(deriveAddress(LEASE_SEED, 1));
    expect(verifyProof(signed).valid).toBe(true);
  });

  it('burns the reservation and rethrows when commit fails', async () => {
    const proof = leaseProof('subj-lease-commit-fail');
    const leaseProvider = {
      reserveKeyUse: jest.fn(async () => ({
        reservationId: 'res-2',
        indices: { addressIndex: 0, l1: 0, l2: 2 },
      })),
      commitKeyUse: jest.fn(async () => { throw new Error('ledger unavailable'); }),
      burnReservation: jest.fn(async () => {}),
    };

    await expect(signWithLease(proof, LEASE_SEED, leaseProvider)).rejects.toThrow('ledger unavailable');
    expect(leaseProvider.burnReservation).toHaveBeenCalledWith('res-2', 'ledger unavailable');
  });

  it('does not sign or burn when reservation fails', async () => {
    const proof = leaseProof('subj-lease-reserve-fail');
    const leaseProvider = {
      reserveKeyUse: jest.fn(async () => { throw new Error('exhausted'); }),
      commitKeyUse: jest.fn(async () => {}),
      burnReservation: jest.fn(async () => {}),
    };

    await expect(signWithLease(proof, LEASE_SEED, leaseProvider)).rejects.toThrow('exhausted');
    expect(leaseProvider.commitKeyUse).not.toHaveBeenCalled();
    expect(leaseProvider.burnReservation).not.toHaveBeenCalled();
  });
});

// ─── 12. verifyManifestProof delegates to verifyManifest ──────────────────────
// Note: these tests use deriveWasmAddress because @totemsdk/manifest's
// signManifest derives addresses via WASM wotsAddressFromKeypair.

describe('verifyManifestProof', () => {
  it('returns valid when manifest and proof are both valid', async () => {
    const signerAddr = deriveWasmAddress(SEED_A, 0);
    const manifest = {
      type: 'edge-service' as const,
      serviceId: 'svc-proof-test',
      name: 'Proof Test Service',
      version: '1.0.0',
      operatorAddress: signerAddr,
      serviceType: 'verifier' as const,
      description: 'test',
      capabilities: [],
      tags: [],
    };
    const signedManifest = await signManifest(manifest, createUnifiedChildTreeKey(SEED_A, 0), 0);

    const unsignedProof = createManifestProof({
      subject: { id: signedManifest.authorAddress, kind: 'manifest' },
      issuer: signerAddr,
      manifestId: manifestContentId(signedManifest.manifest),
      issuedAt: 1000,
    });
    const signedProof = signProof(unsignedProof, SEED_A, 1);

    const result = verifyManifestProof(signedProof, signedManifest);
    expect(result.valid).toBe(true);
  }, 30000);

  it('returns invalid when manifest signature is tampered', async () => {
    const signerAddr = deriveWasmAddress(SEED_A, 0);
    const manifest = {
      type: 'edge-service' as const,
      serviceId: 'svc-proof-test-2',
      name: 'Test',
      version: '1.0.0',
      operatorAddress: signerAddr,
      serviceType: 'verifier' as const,
      description: 'test',
      capabilities: [],
      tags: [],
    };
    const signedManifest = await signManifest(manifest, createUnifiedChildTreeKey(SEED_A, 0), 0);
    const tampered = { ...signedManifest, signature: '00'.repeat(134) };

    const unsignedProof = createManifestProof({
      subject: { id: 'x', kind: 'manifest' },
      issuer: signerAddr,
      manifestId: manifestContentId(signedManifest.manifest),
    });
    const signedProof = signProof(unsignedProof, SEED_A, 1);

    const result = verifyManifestProof(signedProof, tampered);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/manifest signature invalid/);
  }, 30000);
});

// ─── 12b. verifyManifestProof binds the pair (CAN-002) ───────────────────────

describe('verifyManifestProof binding', () => {
  const manifestFor = (version: string) => ({
    type: 'edge-service' as const,
    serviceId: 'svc-binding',
    name: 'Binding Test',
    version,
    operatorAddress: deriveWasmAddress(SEED_A, 0),
    serviceType: 'verifier' as const,
    description: 'test',
    capabilities: [],
    tags: [],
  });

  it('rejects a proof issued for a different manifest', async () => {
    const signedA = await signManifest(manifestFor('1.0.0'), createUnifiedChildTreeKey(SEED_A, 0), 0);
    const signedB = await signManifest(manifestFor('2.0.0'), createUnifiedChildTreeKey(SEED_A, 0), 1);
    expect(manifestContentId(signedA.manifest)).not.toEqual(manifestContentId(signedB.manifest));

    const proofForA = signProof(
      createManifestProof({
        subject: { id: signedA.manifest.serviceId, kind: 'manifest' },
        issuer: signedA.manifest.operatorAddress,
        manifestId: manifestContentId(signedA.manifest),
      }),
      SEED_A,
      1,
    );

    expect(verifyManifestProof(proofForA, signedA).valid).toBe(true);
    const substituted = verifyManifestProof(proofForA, signedB);
    expect(substituted.valid).toBe(false);
    expect(substituted.reason).toMatch(/manifest id mismatch/);
  }, 30000);

  it('rejects a proof whose kind is not manifest', async () => {
    const signedManifest = await signManifest(manifestFor('1.0.0'), createUnifiedChildTreeKey(SEED_A, 0), 0);
    const attestation = signProof(
      createProof({
        kind: 'attestation',
        subject: { id: 'x', kind: 'device' },
        issuer: signedManifest.manifest.operatorAddress,
      }),
      SEED_A,
      1,
    );
    const result = verifyManifestProof(attestation, signedManifest);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/kind/);
  }, 30000);

  it('rejects a proof whose issuer is not the manifest author', async () => {
    const signedManifest = await signManifest(manifestFor('1.0.0'), createUnifiedChildTreeKey(SEED_A, 0), 0);
    const foreign = signProof(
      createManifestProof({
        subject: { id: signedManifest.manifest.serviceId, kind: 'manifest' },
        issuer: 'MxFOREIGN',
        manifestId: manifestContentId(signedManifest.manifest),
      }),
      SEED_A,
      1,
    );
    const result = verifyManifestProof(foreign, signedManifest);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/issuer/);
  }, 30000);
});

// ─── 13. verifyIdentityProof delegates to verifyIdentityClaim ─────────────────

describe('verifyIdentityProof', () => {
  it('returns valid when identity claim and proof are both valid', async () => {
    const rootAddr = deriveAddress(SEED_B, 0);
    const doc = createIdentityDocument({
      kind: 'device',
      rootAddress: rootAddr,
      controllerAddress: rootAddr,
    });
    const delClaim = createDelegationClaim({
      issuer: rootAddr,
      subject: doc.id,
      delegatedAddress: 'MxDELEGATE',
      scopes: ['manifest:sign'],
      issuedAt: 1000,
    });
    const signedClaim = await signIdentityClaim(delClaim, SEED_B, 0);

    const unsignedProof = createIdentityProof({
      subject: { id: doc.id, kind: 'identity' },
      issuer: rootAddr,
      identityId: doc.id,
      issuedAt: 1000,
    });
    const signedProof = signProof(unsignedProof, SEED_B, 1);

    const result = verifyIdentityProof(signedProof, signedClaim);
    expect(result.valid).toBe(true);
  }, 30000);

  it('returns invalid when identity claim is tampered', async () => {
    const rootAddr = deriveAddress(SEED_B, 0);
    const doc = createIdentityDocument({
      kind: 'device',
      rootAddress: rootAddr,
      controllerAddress: rootAddr,
    });
    const delClaim = createDelegationClaim({
      issuer: rootAddr,
      subject: doc.id,
      delegatedAddress: 'MxDELEGATE',
      scopes: ['manifest:sign'],
      issuedAt: 1000,
    });
    const signedClaim = await signIdentityClaim(delClaim, SEED_B, 0);
    const tamperedClaim = {
      ...signedClaim,
      claim: { ...signedClaim.claim, issuer: 'MxATTACKER' },
    };

    const unsignedProof = createIdentityProof({
      subject: { id: doc.id, kind: 'identity' },
      issuer: rootAddr,
      identityId: doc.id,
    });
    const signedProof = signProof(unsignedProof, SEED_B, 1);

    const result = verifyIdentityProof(signedProof, tamperedClaim);
    expect(result.valid).toBe(false);
  }, 30000);
});

// ─── 14. Address binding — reject proof with spoofed signer address ──────────

describe('address binding security', () => {
  it('rejects proof with spoofed signer address', () => {
    const realAddr = deriveAddress(SEED_A, 0);
    const attackerAddr = deriveAddress(SEED_B, 0);

    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-spoof', kind: 'device' },
      issuer: attackerAddr,
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_B, 0);

    // Spoof: set signature.address to a different address (SEED_A's address)
    const spoofed: SignedProof = {
      ...signed,
      signature: { ...signed.signature, address: realAddr },
    };

    const result = verifyProof(spoofed);
    expect(result.valid).toBe(false);
  });

  it('accepts proof with correct address binding', () => {
    const addr = deriveAddress(SEED_A, 0);
    const proof = createProof({
      kind: 'attestation',
      subject: { id: 'subj-bind', kind: 'device' },
      issuer: addr,
      issuedAt: 1000,
    });
    const signed = signProof(proof, SEED_A, 0);
    const result = verifyProof(signed);
    expect(result.valid).toBe(true);
  });
});

// ─── 15. All named exports are present in the root index ──────────────────────

describe('root index exports', () => {
  it('exports all expected names', () => {
    const mod = require('../index');

    const expectedFunctions = [
      'toHex',
      'canonicalJson',
      'computeProofId',
      'hashProofPayload',
      'hashEvidence',
      'createProof',
      'signProof',
      'verifyProofSignature',
      'verifyProofPayload',
      'verifyProof',
      'createAnchorCommitment',
      'createAnchoredProof',
      'attachAnchor',
      'matchesAnchorCommitment',
      'verifyAnchorRef',
      'verifyAnchorWithVerifier',
      'verifyProofWithAnchoring',
      'signWithLease',
      'createManifestProof',
      'verifyManifestProof',
      'createIdentityProof',
      'verifyIdentityProof',
    ];

    for (const name of expectedFunctions) {
      expect(typeof mod[name]).toBe('function');
    }
  });
});
