#!/usr/bin/env node
/**
 * R3-ANC-6 — an anchor is `confirmed` because the caller said so, and a failed
 * verification never takes the claim back.
 *
 * Freeze: 3c2e686f. Read-only probe (no writes to the repo).
 *
 * Properties asserted (these are what the fix must make true; each FAIL below
 * reproduces the finding on the freeze commit):
 *   P1  `addAnchor({ status: 'confirmed' })` with no txId/block/confirmations/
 *       confirmedAt is not recorded as confirmed, because `confirmed` must name
 *       a verified observation.
 *   P2  After `verifyProofGraphWithAnchors` returns valid:false for that anchor,
 *       the graph's own status accessor no longer reports it as confirmed.
 *
 * Evidence: packages/proofgraph/src/graph.ts:352-359,
 *           packages/proofgraph/src/types.ts:125-139,
 *           packages/proofgraph/src/query.ts:231-235.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../../..');
const CJS = path.join(ROOT, 'packages/proofgraph/dist/cjs/index.js');

if (!fs.existsSync(CJS)) {
  console.log('SKIP: built dist not present at packages/proofgraph/dist/cjs/index.js');
  console.log('      run `yarn --cwd packages/proofgraph build` (or `npm run build` there), then re-run.');
  process.exit(0);
}

const pg = require(CJS);
const HASH = 'sha3:r3-anc-6-root';

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  if (!ok) failures.push(name);
}

(async () => {
  // ── P1: the caller writes `confirmed` with no evidence at all ──────────────
  let g = pg.createProofGraph();
  g = pg.addAnchor(g, { hash: HASH, provider: 'minima-node', status: 'confirmed' });

  const node = pg.findNode(g, HASH);
  const recordedStatus = pg.getAnchorStatus(g, HASH);
  const evidenceFields = ['txId', 'block', 'confirmations', 'confirmedAt']
    .filter((k) => node?.data?.[k] !== undefined);

  check(
    'P1 confirmed requires a txId and a confirmation observation',
    recordedStatus !== 'confirmed' || evidenceFields.length > 0,
    `status=${recordedStatus}; node.data=${JSON.stringify(node?.data)}; evidence fields present=[${evidenceFields}]`,
  );

  // ── P2: verification says invalid, the graph keeps saying confirmed ───────
  let g2 = pg.createProofGraph();
  g2 = pg.addAnchor(g2, {
    hash: HASH,
    provider: 'minima-node',
    status: 'confirmed',
    txId: '0x' + 'de'.repeat(32),
  });

  const result = await pg.verifyProofGraphWithAnchors(g2, {
    async verify() {
      return { valid: false, reason: 'root not present on chain' };
    },
  });

  const statusAfter = pg.getAnchorStatus(g2, HASH);
  const stillUnconfirmed = pg.getUnconfirmedAnchors(g2).length;

  check(
    'P2 a failed anchor verification is reflected by getAnchorStatus',
    result.valid === true || statusAfter !== 'confirmed',
    `verify.valid=${result.valid}; invalidAnchors=${JSON.stringify(result.anchors?.invalidAnchors)}; `
      + `getAnchorStatus=${statusAfter}; getUnconfirmedAnchors().length=${stillUnconfirmed}`,
  );

  console.log('');
  if (failures.length > 0) {
    console.log(`R3-ANC-6 reproduced: ${failures.length} property violation(s).`);
    process.exit(1);
  }
  console.log('R3-ANC-6: no violation.');
})().catch((err) => {
  console.error('probe error:', err);
  process.exit(2);
});
