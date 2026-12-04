#!/usr/bin/env node
/**
 * R3-ANC-7 — anchor status is write-once: the first record for a hash wins, so
 * a reorg can never be recorded and a later confirmation can never be recorded.
 *
 * Freeze: 3c2e686f. Read-only probe.
 *
 * Properties asserted:
 *   P1  Recording `reorged` for an anchor that was `confirmed` moves the status
 *       to `reorged` (a reorg is a correction, not a competing claim).
 *   P2  `findAnchorsByStatus(graph, 'reorged')` finds it, and
 *       `getUnconfirmedAnchors` reports it (i.e. the query layer is consistent
 *       with P1).
 *   P3  The opposite order is symmetric: an anchor first recorded as
 *       `unconfirmed` can be raised to `confirmed` when the observation lands.
 *   P4  A dropped update is not silent: adding a second, conflicting record
 *       either applies or reports a conflict (throws / returns a report).
 *
 * Evidence: packages/proofgraph/src/graph.ts:56-63 (mergeNodes keeps the first
 * node for an id), packages/proofgraph/src/graph.ts:352-359 (node id is
 * `anchor:<hash>`), packages/proofgraph/src/query.ts:231-235.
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
const HASH = 'sha3:r3-anc-7-root';
const HASH2 = 'sha3:r3-anc-7-root-b';

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  if (!ok) failures.push(name);
}

// ── P1/P2: confirmed -> reorged ─────────────────────────────────────────────
let g = pg.createProofGraph();
g = pg.addAnchor(g, {
  hash: HASH,
  provider: 'minima-node',
  status: 'confirmed',
  txId: '0x' + 'ab'.repeat(32),
  confirmations: 12,
});
g = pg.addAnchor(g, {
  hash: HASH,
  provider: 'minima-node',
  status: 'reorged',
  txId: '0x' + 'ab'.repeat(32),
  error: { code: 'REORG', message: 'root reorged out at depth 1' },
});

const afterReorg = pg.getAnchorStatus(g, HASH);
const reorgedNodes = pg.findAnchorsByStatus(g, 'reorged');
const unconfirmed = pg.getUnconfirmedAnchors(g);
const anchorNodes = g.nodes.filter((n) => n.type === 'anchor');

check(
  'P1 a reorg correction changes the anchor status',
  afterReorg === 'reorged',
  `getAnchorStatus=${afterReorg}; anchor nodes=${JSON.stringify(anchorNodes.map((n) => n.data))}`,
);
check(
  'P2 the reorged anchor is visible to the status queries',
  reorgedNodes.length === 1 && unconfirmed.length === 1,
  `findAnchorsByStatus('reorged')=${reorgedNodes.length}; getUnconfirmedAnchors=${unconfirmed.length}`,
);

// ── P3: unconfirmed -> confirmed ────────────────────────────────────────────
let g2 = pg.createProofGraph();
g2 = pg.addAnchor(g2, { hash: HASH2, provider: 'minima-node' });
g2 = pg.addAnchor(g2, {
  hash: HASH2,
  provider: 'minima-node',
  status: 'confirmed',
  txId: '0x' + 'cd'.repeat(32),
  confirmations: 6,
});

const afterConfirm = pg.getAnchorStatus(g2, HASH2);
check(
  'P3 a confirmation observed later is recorded',
  afterConfirm === 'confirmed',
  `getAnchorStatus=${afterConfirm}; anchor nodes=${JSON.stringify(g2.nodes.filter((n) => n.type === 'anchor').map((n) => n.data))}`,
);

// ── P4: silence ────────────────────────────────────────────────────────────
let reported = false;
try {
  const g3 = pg.addAnchor(g, { hash: HASH, status: 'reorged', txId: '0x' + 'ab'.repeat(32) });
  reported = g3.nodes.filter((n) => n.type === 'anchor').length > 1
    || pg.getAnchorStatus(g3, HASH) === 'reorged';
} catch {
  reported = true;
}
check(
  'P4 a conflicting anchor record is applied or reported, never silently dropped',
  reported,
  `the second addAnchor(${HASH}) returned a graph whose status is still ${pg.getAnchorStatus(g, HASH)}`,
);

console.log('');
if (failures.length > 0) {
  console.log(`R3-ANC-7 reproduced: ${failures.length} property violation(s).`);
  process.exit(1);
}
console.log('R3-ANC-7: no violation.');
