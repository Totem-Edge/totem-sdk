#!/usr/bin/env node
/**
 * R3-ANC-9 — the hash that is *verified* is taken from node.data, so it can
 * differ from the hash the node and every query report.
 *
 * Freeze: 3c2e686f. Read-only probe. No repo writes.
 *
 * A peer hands over a serialised graph (importProofGraph is the documented
 * transport path; durable-store.load() runs it on every read). The graph is
 * self-consistent — graphId is content-derived and the peer computes it — but
 * one anchor node claims root R while carrying a different hash in `data`.
 *
 * Properties asserted:
 *   P1  importProofGraph rejects a node whose `data.hash` contradicts its
 *       refId, or a node whose id is not `computeNodeId(type, refId)`.
 *   P2  verifyProofGraphAnchors verifies the hash the node reports (refId),
 *       not a caller-supplied `data.hash`.
 *   P3  Consequently, a graph whose claimed root R was never on chain does not
 *       come back valid:true.
 *
 * Evidence: packages/proofgraph/src/verify.ts:74
 *             `const data = { hash: node.refId, ...(node.data ?? {}) }`
 *           packages/proofgraph/src/io.ts:38-71 (validateNode: no id/refId or
 *             data.hash consistency check)
 *           packages/proofgraph/src/query.ts:231-235 (getAnchorStatus reads refId)
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../../..');
const CJS = path.join(ROOT, 'packages/proofgraph/dist/cjs/index.js');

if (!fs.existsSync(CJS)) {
  console.log('SKIP: built dist not present at packages/proofgraph/dist/cjs/index.js');
  process.exit(0);
}

const pg = require(CJS);

const CLAIMED = 'sha3:r3-anc-9-claimed-root';   // the root the ledger will cite
const REAL = 'sha3:r3-anc-9-real-root';         // a different, genuinely mined root

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  if (!ok) failures.push(name);
}

const forged = {
  graphId: '',
  createdAt: 1,
  nodes: [
    {
      id: `anchor:${CLAIMED}`,
      type: 'anchor',
      refId: CLAIMED,
      createdAt: 1,
      data: {
        hash: REAL,
        txId: '0x' + '11'.repeat(32),
        provider: 'minima-node',
        status: 'confirmed',
        confirmations: 20,
      },
    },
  ],
  edges: [{ id: 'edge-1', type: 'anchored_to', from: 'p1', to: CLAIMED }],
};
forged.graphId = pg.recomputeGraphId(forged);

let imported;
let importError;
try {
  imported = pg.importProofGraph(JSON.stringify(forged));
} catch (err) {
  importError = err.message;
}

check(
  'P1 importProofGraph rejects an anchor whose data.hash contradicts its refId',
  importError !== undefined,
  importError !== undefined
    ? `rejected: ${importError}`
    : `accepted (graphId=${imported.graphId.slice(0, 16)}…, status=${pg.getAnchorStatus(imported, CLAIMED)})`,
);

// A node id that is not `type:refId` is accepted too — it defeats every
// id-keyed dedupe/merge path that assumes computeNodeId().
const badId = {
  graphId: '',
  createdAt: 1,
  nodes: [{ id: 'anchor:not-a-hash', type: 'anchor', refId: CLAIMED, createdAt: 1, data: { status: 'confirmed' } }],
  edges: [],
};
badId.graphId = pg.recomputeGraphId(badId);
let badIdError;
try {
  pg.importProofGraph(JSON.stringify(badId));
} catch (err) {
  badIdError = err.message;
}
check(
  'P1b importProofGraph rejects a node id that is not computeNodeId(type, refId)',
  badIdError !== undefined,
  badIdError !== undefined ? `rejected: ${badIdError}` : `accepted id="anchor:not-a-hash" for refId=${CLAIMED}`,
);

(async () => {
  const verified = [];
  const verifier = {
    async verify(anchor) {
      verified.push(anchor.hash);
      // Honest chain answer: only REAL is mined.
      return anchor.hash === REAL ? { valid: true, status: 'confirmed' } : { valid: false, reason: 'not found' };
    },
  };

  const graph = imported ?? forged;
  const result = await pg.verifyProofGraphWithAnchors(graph, verifier);

  check(
    'P2 the verified hash is the hash the node reports',
    verified.length === 1 && verified[0] === CLAIMED,
    `verifier was asked about ${JSON.stringify(verified)}; node.refId=${CLAIMED}`,
  );

  // Same mismatch without any transport: addNode() takes refId and data
  // separately and never reconciles them.
  let local = pg.createProofGraph();
  local = pg.addNode(local, 'anchor', CLAIMED, {
    hash: REAL,
    txId: '0x' + '11'.repeat(32),
    status: 'confirmed',
  });
  const localSeen = [];
  await pg.verifyProofGraphAnchors(local, {
    async verify(anchor) {
      localSeen.push(anchor.hash);
      return { valid: anchor.hash === REAL };
    },
  });
  check(
    'P2b addNode() cannot record an anchor whose data.hash differs from refId',
    localSeen[0] === CLAIMED,
    `addNode('anchor', ${CLAIMED}, {hash: ${REAL}}) verified ${JSON.stringify(localSeen)}`,
  );

  check(
    'P3 a graph claiming an unmined root does not verify as valid',
    result.valid === false,
    `result=${JSON.stringify(result)}; getAnchorStatus(graph, claimedRoot)=${pg.getAnchorStatus(graph, CLAIMED)}; `
      + `anchored_to edges to claimedRoot=${JSON.stringify(graph.edges.filter((e) => e.to === CLAIMED).map((e) => ({ from: e.from, to: e.to })))}`,
  );

  console.log('');
  if (failures.length > 0) {
    console.log(`R3-ANC-9 reproduced: ${failures.length} property violation(s).`);
    process.exit(1);
  }
  console.log('R3-ANC-9: no violation.');
})().catch((err) => {
  console.error('probe error:', err);
  process.exit(2);
});
