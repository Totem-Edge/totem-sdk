/**
 * R3 anchor identity and skip semantics.
 *
 * R3-ANC-10: an anchor is verified under the identifier the graph reports. A
 * `data.hash` that disagrees with `refId` is a hostile substitution, and an
 * imported graph must carry derived node ids.
 *
 * R3-ANC-9: an anchor that was skipped because it has no txId was never
 * checked, so it cannot make the result valid.
 */

import {
  addAnchor,
  addProof,
  createProofGraph,
  exportProofGraph,
  findAnchorsByStatus,
  getAnchorStatus,
  importProofGraph,
  verifyProofGraphAnchors,
} from '../index';
import type { AnchorVerifier, ProofGraph } from '../index';
import type { SignedProof } from '@totemsdk/proof';

const proof = {
  proofId: 'totem:proof:r3-anchor-identity',
  kind: 'attestation',
  subject: { id: 'totem:subject:r3-anchor', kind: 'device' },
  issuer: 'MxIssuer',
  issuedAt: 1,
  signature: { address: 'MxIssuer', publicKey: '00', signature: '00' },
} as unknown as SignedProof;

const verifier = (calls: Array<{ hash: string }>): AnchorVerifier => ({
  verify: async (input) => {
    calls.push({ hash: input.hash });
    return { valid: true };
  },
});

describe('R3-ANC-10 an anchor is verified under the identifier the graph reports', () => {
  it('ignores a data.hash that disagrees with refId and refuses the anchor', async () => {
    const calls: Array<{ hash: string }> = [];
    const graph = {
      nodes: [{
        id: 'anchor:claimed',
        type: 'anchor',
        refId: 'claimed',
        createdAt: 1,
        data: { hash: 'real', txId: '0x' + 'aa'.repeat(32) },
      }],
      edges: [],
    } as unknown as ProofGraph;

    const result = await verifyProofGraphAnchors(graph, verifier(calls));

    expect(result.valid).toBe(false);
    expect(result.invalidAnchors).toContain('claimed');
    expect(calls).toHaveLength(0);
  });

  it('asks the verifier about refId when data carries no hash', async () => {
    const calls: Array<{ hash: string }> = [];
    let graph = addAnchor(createProofGraph(), {
      hash: 'root-a',
      provider: 'minima-node',
      txId: '0x' + 'bb'.repeat(32),
      status: 'pending',
    });

    const result = await verifyProofGraphAnchors(graph, verifier(calls));

    expect(result.valid).toBe(true);
    expect(calls).toEqual([{ hash: 'root-a' }]);
  });

  it('rejects an imported anchor whose data.hash contradicts refId', () => {
    let graph = addProof(createProofGraph(), proof);
    const json = JSON.parse(exportProofGraph(graph)) as {
      nodes: Array<Record<string, unknown>>;
    };
    json.nodes.push({
      id: 'anchor:claimed',
      type: 'anchor',
      refId: 'claimed',
      createdAt: 1,
      data: { hash: 'real' },
    });

    expect(() => importProofGraph(JSON.stringify(json))).toThrow(/data\.hash/);
  });

  it('rejects an imported node whose id is not derived from type/refId', () => {
    const graph = addProof(createProofGraph(), proof);
    const json = JSON.parse(exportProofGraph(graph)) as {
      nodes: Array<Record<string, unknown>>;
    };
    json.nodes[0]!.id = 'custom:forged';

    expect(() => importProofGraph(JSON.stringify(json))).toThrow(/derived id/);
  });

  it('rejects duplicate node ids on import', () => {
    const graph = addProof(createProofGraph(), proof);
    const json = JSON.parse(exportProofGraph(graph)) as {
      nodes: Array<Record<string, unknown>>;
    };
    json.nodes.push({ ...json.nodes[0] });

    expect(() => importProofGraph(JSON.stringify(json))).toThrow(/duplicate node id/);
  });
});

describe('R3-ANC-9 a skipped anchor does not report valid', () => {
  it('returns invalid with the skipped anchor listed', async () => {
    const graph = addAnchor(createProofGraph(), {
      hash: 'root-unchecked',
      provider: 'minima-node',
      status: 'confirmed',
    });

    const result = await verifyProofGraphAnchors(graph, verifier([]));

    expect(result).toMatchObject({
      valid: false,
      checked: 0,
      skipped: 1,
      skippedAnchors: ['root-unchecked'],
    });
  });

  it('checks the anchor when the caller opts out of the txId requirement', async () => {
    const calls: Array<{ hash: string }> = [];
    const graph = addAnchor(createProofGraph(), {
      hash: 'root-unchecked',
      provider: 'minima-node',
      status: 'pending',
    });

    const result = await verifyProofGraphAnchors(graph, verifier(calls), { requireTxId: false });

    expect(result.valid).toBe(true);
    expect(result.skipped).toBe(0);
    expect(calls).toEqual([{ hash: 'root-unchecked' }]);
  });

  it('refuses an anchor claim carried by a non-anchor node', async () => {
    const graph = {
      nodes: [{
        id: 'custom:x',
        type: 'custom',
        refId: 'x',
        createdAt: 1,
        data: { status: 'confirmed', txId: '0x' + 'cc'.repeat(32) },
      }],
      edges: [],
    } as unknown as ProofGraph;

    const result = await verifyProofGraphAnchors(graph, verifier([]));

    expect(result.valid).toBe(false);
    expect(result.invalidAnchors).toContain('x');
  });
});

describe('R3-ANC-8 an anchor observation is replaceable', () => {
  const HASH = 'sha3:r3-anc-8-root';
  const TX = '0x' + 'dd'.repeat(32);

  it('records a reorg correction over a confirmed anchor', () => {
    let graph = addAnchor(createProofGraph(), {
      hash: HASH,
      provider: 'minima-node',
      status: 'confirmed',
      txId: TX,
      confirmations: 6,
    });
    graph = addAnchor(graph, { hash: HASH, provider: 'minima-node', status: 'reorged', txId: TX });

    expect(getAnchorStatus(graph, HASH)).toBe('reorged');
    expect(findAnchorsByStatus(graph, 'reorged').map((n) => n.refId)).toContain(HASH);
  });

  it('records a later confirmation after a reorg', () => {
    let graph = addAnchor(createProofGraph(), {
      hash: HASH,
      provider: 'minima-node',
      status: 'reorged',
      txId: TX,
    });
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      status: 'confirmed',
      txId: TX,
      confirmations: 3,
    });

    expect(getAnchorStatus(graph, HASH)).toBe('confirmed');
  });
});
