/**
 * Regression tests for Omnia R3 findings R3-ANC-10, R3-ANC-9, R3-ANC-7,
 * R3-ANC-8, R3-ANC-11 and R3-ANC-12 (package: proofgraph).
 *
 * Each describe block states the property that was false on freeze 3c2e686f.
 */

import {
  addAnchor,
  addNode,
  computeAnchorSubjectId,
  createProofGraph,
  exportProofGraph,
  findAnchorsByStatus,
  findAnchorsForSubject,
  getAnchorStatus,
  getUnconfirmedAnchors,
  importProofGraph,
  recomputeGraphId,
  verifyProofGraphAnchors,
  verifyProofGraphWithAnchors,
} from '../index';
import type { AnchorVerifier, ProofGraph } from '../index';

// ── helpers ──────────────────────────────────────────────────────────────────

function frozen(graph: {
  nodes: ProofGraph['nodes'];
  edges: ProofGraph['edges'];
  createdAt?: number;
  metadata?: Record<string, unknown>;
}): ProofGraph {
  const base = {
    graphId: '',
    createdAt: graph.createdAt ?? 1,
    nodes: graph.nodes,
    edges: graph.edges,
    ...(graph.metadata !== undefined ? { metadata: graph.metadata } : {}),
  };
  return { ...base, graphId: recomputeGraphId(base) };
}

const CLAIMED = 'sha3:r3-anc-10-claimed-root';
const REAL = 'sha3:r3-anc-10-real-root';

function forgedGraphWithDataHash(): ProofGraph {
  return frozen({
    nodes: [
      {
        id: `anchor:${CLAIMED}`,
        type: 'anchor',
        refId: CLAIMED,
        createdAt: 1,
        data: {
          hash: REAL,
          provider: 'minima-node',
          txId: '0x' + '11'.repeat(32),
          status: 'confirmed',
          confirmations: 20,
        },
      },
    ],
    edges: [],
  });
}

// ── R3-ANC-10 ────────────────────────────────────────────────────────────────

describe('R3-ANC-10 anchor hash is the node identity', () => {
  it('importProofGraph rejects data.hash that contradicts the node refId', () => {
    expect(() => importProofGraph(JSON.stringify(forgedGraphWithDataHash()))).toThrow(
      /data\.hash|refId/i,
    );
  });

  it('importProofGraph rejects a node id that is not computeNodeId(type, refId)', () => {
    const graph = frozen({
      nodes: [
        {
          id: `anchor:${'not-a-derived-id'}`,
          type: 'anchor',
          refId: CLAIMED,
          createdAt: 1,
          data: { status: 'unconfirmed' },
        },
      ],
      edges: [],
    });
    expect(() => importProofGraph(JSON.stringify(graph))).toThrow(/id .*refId|derived/i);
  });

  it('importProofGraph rejects duplicate node ids', () => {
    const graph = frozen({
      nodes: [
        { id: 'anchor:dup', type: 'anchor', refId: 'dup', createdAt: 1, data: { status: 'unconfirmed' } },
        { id: 'anchor:dup', type: 'anchor', refId: 'dup', createdAt: 2, data: { status: 'unconfirmed' } },
      ],
      edges: [],
    });
    expect(() => importProofGraph(JSON.stringify(graph))).toThrow(/duplicate/i);
  });

  it('verifies node.refId, not a caller-supplied data.hash', async () => {
    let graph = createProofGraph();
    graph = addNode(graph, 'anchor', CLAIMED, {
      txId: '0x' + '22'.repeat(32),
      status: 'confirmed',
      confirmations: 5,
    });
    const seen: string[] = [];
    const result = await verifyProofGraphAnchors(graph, {
      async verify(anchor) {
        seen.push(anchor.hash);
        return { valid: anchor.hash === REAL };
      },
    });
    expect(seen).toEqual([CLAIMED]);
    expect(result.valid).toBe(false);
  });

  it('a graph claiming an unmined root is invalid even if data.hash names a mined root', async () => {
    const graph = forgedGraphWithDataHash();
    const seen: string[] = [];
    const result = await verifyProofGraphWithAnchors(graph, {
      async verify(anchor) {
        seen.push(anchor.hash);
        return anchor.hash === REAL
          ? { valid: true, status: 'confirmed' }
          : { valid: false, reason: 'not found' };
      },
    });
    expect(seen).not.toContain(REAL);
    expect(result.valid).toBe(false);
  });
});

// ── R3-ANC-9 ────────────────────────────────────────────────────────────────

describe('R3-ANC-9 skipped anchors do not verify as valid', () => {
  const HASH = 'sha3:r3-anc-9-root';

  it('folds skipped anchors into valid and reports their ids', async () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, { hash: HASH, provider: 'minima-node', status: 'confirmed' });
    const verifier: AnchorVerifier = {
      async verify() {
        return { valid: true, status: 'confirmed' };
      },
    };
    const result = await verifyProofGraphAnchors(graph, verifier);
    expect(result.checked).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.valid).toBe(false);
    expect((result as { skippedAnchors?: string[] }).skippedAnchors).toEqual([HASH]);
  });

  it('the composite result is invalid when anchors were skipped', async () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, { hash: HASH, provider: 'minima-node', status: 'confirmed' });
    const combined = await verifyProofGraphWithAnchors(graph, {
      async verify() {
        return { valid: true, status: 'confirmed' };
      },
    });
    expect(combined.valid).toBe(false);
  });

  it('requireTxId:false checks the anchor instead of skipping it', async () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, { hash: HASH, provider: 'minima-node' });
    const result = await verifyProofGraphAnchors(
      graph,
      {
        async verify() {
          return { valid: true };
        },
      },
      { requireTxId: false },
    );
    expect(result.checked).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.valid).toBe(true);
  });

  it('rejects an anchor claim carried on a non-anchor node type', async () => {
    let graph = createProofGraph();
    graph = addNode(graph, 'custom', HASH, {
      status: 'confirmed',
      txId: '0x' + '99'.repeat(32),
      provider: 'minima-node',
    });
    const result = await verifyProofGraphAnchors(graph, {
      async verify() {
        return { valid: true };
      },
    });
    expect(result.invalidAnchors).toEqual([HASH]);
    expect(result.valid).toBe(false);
  });
});

// ── R3-ANC-7 ────────────────────────────────────────────────────────────────

describe('R3-ANC-7 confirmed anchors are derived from observations', () => {
  const HASH = 'sha3:r3-anc-7-root';
  const TX = '0x' + 'ab'.repeat(32);

  it('does not record confirmed from a bare status string', () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, { hash: HASH, provider: 'minima-node', status: 'confirmed' });
    expect(getAnchorStatus(graph, HASH)).toBe('pending');
    const data = graph.nodes.find((n) => n.refId === HASH)?.data;
    expect(data?.['txId']).toBeUndefined();
    expect(data?.['confirmations']).toBeUndefined();
  });

  it('requires depth as well as a txId', () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      status: 'confirmed',
      txId: TX,
    });
    expect(getAnchorStatus(graph, HASH)).toBe('pending');
  });

  it('records confirmed when a txId and depth are observed', () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      status: 'confirmed',
      txId: TX,
      confirmations: 6,
    });
    expect(getAnchorStatus(graph, HASH)).toBe('confirmed');
  });

  it('persists a failed verifier verdict on the returned graph', async () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      status: 'confirmed',
      txId: TX,
      confirmations: 6,
    });
    const result = await verifyProofGraphWithAnchors(graph, {
      async verify() {
        return { valid: false, reason: 'root not present on chain' };
      },
    });
    expect(result.valid).toBe(false);
    const updated = (result as { graph?: ProofGraph }).graph;
    expect(updated).toBeDefined();
    expect(getAnchorStatus(updated!, HASH)).toBe('failed');
    expect(getUnconfirmedAnchors(updated!).map((n) => n.refId)).toContain(HASH);
    // The input graph is untouched: verdicts live in the returned graph.
    expect(getAnchorStatus(graph, HASH)).toBe('confirmed');
  });

  it('persists a successful verifier verdict on the returned graph', async () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      status: 'pending',
      txId: TX,
      confirmations: 9,
    });
    const result = await verifyProofGraphWithAnchors(graph, {
      async verify() {
        return { valid: true, status: 'confirmed' };
      },
    });
    expect(result.valid).toBe(true);
    expect(getAnchorStatus(result.graph!, HASH)).toBe('confirmed');
  });

  it('importProofGraph rejects confirmed without an observation', () => {
    const forged = frozen({
      nodes: [
        {
          id: `anchor:${HASH}`,
          type: 'anchor',
          refId: HASH,
          createdAt: 1,
          data: { status: 'confirmed', provider: 'minima-node' },
        },
      ],
      edges: [],
    });
    expect(() => importProofGraph(JSON.stringify(forged))).toThrow(/confirmed|txId|observation/i);
  });
});

// ── R3-ANC-11 ────────────────────────────────────────────────────────────────

describe('R3-ANC-11 anchor subjects are hash-bound and immutable', () => {
  const HASH = 'sha3:r3-anc-11-root';
  const binding = {
    kind: 'omnia-channel',
    chainId: 'minima',
    txId: '0x' + '11'.repeat(32),
  };

  it('derives the subject from the fact and refuses to re-point an anchor', () => {
    let graph = addAnchor(createProofGraph(), {
      hash: HASH,
      provider: 'minima-node',
      txId: binding.txId,
      status: 'confirmed',
      confirmations: 10,
      subjectKind: binding.kind,
      subjectId: 'channel-alice-bob',
    });
    const subjectId = computeAnchorSubjectId(binding);
    expect(findAnchorsForSubject(graph, subjectId).map((n) => n.refId)).toEqual([HASH]);
    expect(graph.nodes.find((n) => n.refId === subjectId)?.data).toMatchObject({
      subjectKind: 'omnia-channel',
      chainId: 'minima',
      txId: binding.txId,
    });

    // A second addAnchor names a different channel but cannot move the edge.
    graph = addAnchor(graph, {
      hash: HASH,
      provider: 'minima-node',
      subjectKind: 'omnia-channel',
      subjectId: 'channel-alice-carol',
    });
    expect(findAnchorsForSubject(graph, subjectId).map((n) => n.refId)).toEqual([HASH]);
    expect(graph.edges.filter((e) => e.type === 'supports')).toHaveLength(1);
  });

  it('findAnchorsForSubject ignores an edge whose subject does not hash from its fields', () => {
    const forged = frozen({
      nodes: [
        {
          id: `anchor:${HASH}`,
          type: 'anchor',
          refId: HASH,
          createdAt: 1,
          data: { txId: binding.txId, confirmations: 10, status: 'confirmed' },
        },
        {
          id: 'subject:channel-free-text',
          type: 'subject',
          refId: 'channel-free-text',
          createdAt: 1,
          data: { subjectKind: 'omnia-channel', chainId: 'minima', txId: binding.txId },
        },
      ],
      edges: [{
        id: 'edge-forged-subject',
        type: 'supports',
        from: HASH,
        to: 'channel-free-text',
      }],
    });
    expect(findAnchorsForSubject(forged, 'channel-free-text')).toEqual([]);
  });

  it('verifyProofGraphAnchors rejects a forged subject binding', async () => {
    const forged = frozen({
      nodes: [
        {
          id: `anchor:${HASH}`,
          type: 'anchor',
          refId: HASH,
          createdAt: 1,
          data: { txId: binding.txId, confirmations: 10, status: 'confirmed' },
        },
        {
          id: 'subject:channel-free-text',
          type: 'subject',
          refId: 'channel-free-text',
          createdAt: 1,
          data: { subjectKind: 'omnia-channel', chainId: 'minima', txId: binding.txId },
        },
      ],
      edges: [{
        id: 'edge-forged-subject',
        type: 'supports',
        from: HASH,
        to: 'channel-free-text',
      }],
    });
    const result = await verifyProofGraphAnchors(forged, {
      async verify() { return { valid: true, status: 'confirmed' }; },
    });
    expect(result.valid).toBe(false);
    expect(result.invalidAnchors).toContain(HASH);
  });

  it('importProofGraph rejects a subject node whose id is not its field hash', () => {
    const forged = frozen({
      nodes: [{
        id: 'subject:channel-free-text',
        type: 'subject',
        refId: 'channel-free-text',
        createdAt: 1,
        data: { subjectKind: 'omnia-channel', chainId: 'minima', txId: binding.txId },
      }],
      edges: [],
    });
    expect(() => importProofGraph(JSON.stringify(forged))).toThrow(/subject id|binding fields/i);
  });
});

// silence unused import until the later blocks land
void exportProofGraph;
void findAnchorsByStatus;
void findAnchorsForSubject;
void getUnconfirmedAnchors;
void computeAnchorSubjectId;
void addAnchor;
void verifyProofGraphAnchors;
