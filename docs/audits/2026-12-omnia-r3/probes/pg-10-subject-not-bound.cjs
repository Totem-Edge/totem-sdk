#!/usr/bin/env node
/**
 * R3-ANC-10 — the cross-service subject is unauthenticated free text: any anchor
 * can be linked to any subject, and the link is never recomputed from local
 * Omnia/VTXO state.
 *
 * Freeze: 3c2e686f. Read-only probe.
 *
 * Properties asserted:
 *   P1  A confirmed anchor recorded for subject A is not reported as supporting
 *       subject B just because a second addAnchor() names B.
 *   P2  A subject id must carry the chain/tx/coin it is about, so the same
 *       channel id on two chains, or two coins of one owner, are distinct.
 *       (Free-form text with no chainId cannot be re-derived at verification.)
 *   P3  No subject derivation exists in the Omnia/VTXO/host source tree: an
 *       anchor subject there would have to be recomputed from local state.
 *
 * Evidence: packages/proofgraph/src/graph.ts:365-368 (supports edge from
 *             `hash` to a caller string; edge survives even when the anchor
 *             node's data keeps the first subjectId),
 *           packages/proofgraph/src/query.ts:272-277 (findAnchorsForSubject
 *             matches the edge target string only),
 *           packages/proofgraph/src/types.ts:96-97 (subjectKind|subjectId are
 *             `string`, no chainId/txId/coin/port),
 *           packages/omnia/src/**, packages/vtxo/src/**, packages/omnia-host/src/**
 *             (zero references to `proofgraph` — see P3).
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

const HASH = 'sha3:r3-anc-10-root';
const CHANNEL_A = 'chan-alice-bob-0001';
const CHANNEL_B = 'chan-alice-carol-0002';

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  if (!ok) failures.push(name);
}

// ── P1: one confirmed anchor, two subjects ─────────────────────────────────
let g = pg.createProofGraph();
g = pg.addAnchor(g, {
  hash: HASH,
  provider: 'minima-node',
  txId: '0x' + '77'.repeat(32),
  status: 'confirmed',
  confirmations: 10,
  subjectKind: 'omnia-channel',
  subjectId: CHANNEL_A,
});
g = pg.addAnchor(g, {
  hash: HASH,
  provider: 'minima-node',
  subjectKind: 'omnia-channel',
  subjectId: CHANNEL_B,
});

const forB = pg.findAnchorsForSubject(g, CHANNEL_B);
const forA = pg.findAnchorsForSubject(g, CHANNEL_A);

check(
  'P1 an anchor confirmed for channel A is not reported for channel B',
  forB.length === 0,
  `findAnchorsForSubject(B)=${JSON.stringify(forB.map((n) => ({ refId: n.refId, data: n.data })))}; `
    + `findAnchorsForSubject(A)=${JSON.stringify(forA.map((n) => n.refId))}`,
);

// ── P2: the subject string carries no chain or coin ────────────────────────
const subjects = g.nodes.filter((n) => n.type === 'subject');
const bound = subjects.length > 0 && subjects.every(
  (n) => typeof n.data?.chainId === 'string'
    && (typeof n.data?.txId === 'string' || typeof n.data?.coinId === 'string'),
);

check(
  'P2 a subject id is bound to a chain and the exact state it names',
  bound,
  `subjects=${JSON.stringify(subjects.map((n) => ({ refId: n.refId, data: n.data })))}; `
    + 'the node carries only subjectKind, so the same channel id on two chains (or two '
    + 'coins of one owner) collapses onto one subject id',
);

// ── P3: no Omnia/VTXO subject derivation in-tree ───────────────────────────
const trees = ['packages/omnia/src', 'packages/vtxo/src', 'packages/omnia-host/src'];
const hits = [];
for (const rel of trees) {
  const dir = path.join(ROOT, rel);
  if (!fs.existsSync(dir)) continue;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile() && p.endsWith('.ts') && fs.readFileSync(p, 'utf8').includes('proofgraph')) hits.push(p);
    }
  }
}

check(
  'P3 Omnia/VTXO subject construction exists and is derived from local state',
  hits.length > 0,
  `files mentioning proofgraph under ${trees.join(', ')}: ${hits.length} — `
    + 'no adapter constructs or re-derives an anchor subject, so any integrator wiring will pass a caller string',
);

console.log('');
if (failures.length > 0) {
  console.log(`R3-ANC-10 reproduced: ${failures.length} property violation(s).`);
  process.exit(1);
}
console.log('R3-ANC-10: no violation.');
