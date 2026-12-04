#!/usr/bin/env node
/**
 * R3-ANC-11 — the imported-graph schema does not bind identity to content:
 * duplicate anchor refIds with contradicting statuses, duplicate node ids, and
 * ids that are not `type:refId` all survive importProofGraph, and the query
 * layer then answers differently depending on which accessor is used.
 *
 * Freeze: 3c2e686f. Read-only probe.
 *
 * Properties asserted:
 *   P1  getAnchorStatus(graph, hash) and findAnchorsByStatus(graph, s) agree:
 *       if one says the anchor is `failed`, the other does not return the same
 *       hash as `confirmed`.
 *   P2  A graph with two nodes carrying the same id is rejected (the local
 *       mutation path dedupes by id, so the imported schema must too).
 *   P3  findAnchorsForProof / getAnchorHistory do not return two anchors with
 *       contradicting statuses for one hash.
 *
 * Evidence: packages/proofgraph/src/io.ts:38-71 (no id/refId binding, no
 *             duplicate check), packages/proofgraph/src/query.ts:231-235
 *             (`.find()` — first match wins) vs
 *             packages/proofgraph/src/query.ts:237-246 (`.filter()` — all
 *             matches), packages/proofgraph/src/graph.ts:56-63 (local path
 *             keeps one node per id, so the two paths disagree).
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

const HASH = 'sha3:r3-anc-11-root';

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
    { id: 'anchor:dup-1', type: 'anchor', refId: HASH, createdAt: 1, data: { status: 'failed', txId: '0x01' } },
    { id: `anchor:${HASH}`, type: 'anchor', refId: HASH, createdAt: 2, data: { status: 'confirmed', txId: '0x02', confirmations: 30 } },
    // same id, different content: the local path dedupes by id, import does not
    { id: 'anchor:dup-2', type: 'anchor', refId: 'sha3:other', createdAt: 3, data: { status: 'confirmed' } },
    { id: 'anchor:dup-2', type: 'anchor', refId: 'sha3:third', createdAt: 4, data: { status: 'failed' } },
  ],
  edges: [
    { id: 'e-1', type: 'anchored_to', from: 'p1', to: HASH },
    { id: 'e-1', type: 'anchored_to', from: 'p2', to: HASH },
  ],
};
forged.graphId = pg.recomputeGraphId(forged);

let g;
let err;
try {
  g = pg.importProofGraph(JSON.stringify(forged));
} catch (e) {
  err = e.message;
}

if (err !== undefined) {
  console.log(`PASS  P0 importProofGraph rejected the graph: ${err}`);
} else {
  const byHash = pg.getAnchorStatus(g, HASH);
  const confirmed = pg.findAnchorsByStatus(g, 'confirmed').filter((n) => n.refId === HASH);
  const failed = pg.findAnchorsByStatus(g, 'failed').filter((n) => n.refId === HASH);

  check(
    'P1 getAnchorStatus and findAnchorsByStatus agree for one hash',
    !(byHash === 'failed' && confirmed.length > 0),
    `getAnchorStatus=${byHash}; findAnchorsByStatus('confirmed') for ${HASH}=${confirmed.length}; `
      + `findAnchorsByStatus('failed')=${failed.length}`,
  );

  const ids = g.nodes.map((n) => n.id);
  const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  check(
    'P2 duplicate node ids are rejected on import',
    dupIds.length === 0,
    `accepted ${g.nodes.length} nodes with duplicate ids ${JSON.stringify([...new Set(dupIds)])}`,
  );

  const history = pg.getAnchorHistory(g, 'p1');
  const contradicted = history.filter((n) => n.refId === HASH);
  check(
    'P3 one hash yields one status through the proof/history queries',
    contradicted.length <= 1,
    `getAnchorHistory('p1') for ${HASH}=${JSON.stringify(contradicted.map((n) => n.data))}`,
  );

  const duplicateEdges = g.edges.filter((e) => e.id === 'e-1');
  console.log(`        note: duplicate edge ids accepted too (${duplicateEdges.length} edges share id "e-1")`);
}

console.log('');
if (failures.length > 0) {
  console.log(`R3-ANC-11 reproduced: ${failures.length} property violation(s).`);
  process.exit(1);
}
console.log('R3-ANC-11: no violation.');
