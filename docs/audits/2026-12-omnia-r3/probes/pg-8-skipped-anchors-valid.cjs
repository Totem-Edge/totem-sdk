#!/usr/bin/env node
/**
 * R3-ANC-8 — `skipped` is not folded into `valid`: a graph whose anchor was
 * never checked verifies as valid:true.
 *
 * Freeze: 3c2e686f. Read-only probe.
 *
 * Properties asserted:
 *   P1  If any anchor was skipped, `verifyProofGraphAnchors(...).valid` is not
 *       true, unless the caller explicitly opted out with requireTxId:false.
 *   P2  `verifyProofGraphWithAnchors(...).valid` (the composite a caller reads)
 *       does not report true when the anchor set was skipped.
 *   P3  A skipped anchor is not left as `confirmed` in the graph: skipping is a
 *       refusal to accept the claim, not an acceptance.
 *   P4  An anchor-like node of an unknown/other type is not silently invisible.
 *
 * Evidence: packages/proofgraph/src/verify.ts:75-78 (skip without txId),
 *           packages/proofgraph/src/verify.ts:87 (`valid: invalidAnchors.length === 0`),
 *           packages/proofgraph/src/verify.ts:99 (`proofs.valid && anchors.valid`).
 * README claim: packages/proofgraph/README.md:279 — "never reports a skipped
 * anchor as confirmed".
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
const HASH = 'sha3:r3-anc-8-root';

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  if (!ok) failures.push(name);
}

(async () => {
  const calls = [];
  const verifier = {
    async verify(anchor) {
      calls.push(anchor);
      return { valid: false, reason: 'unknown hash' };
    },
  };

  // ── P1/P3: status confirmed, no txId -> skipped, never checked ────────────
  let g = pg.createProofGraph();
  g = pg.addAnchor(g, { hash: HASH, provider: 'minima-node', status: 'confirmed' });

  const anchors = await pg.verifyProofGraphAnchors(g, verifier);
  check(
    'P1 valid is false (or the anchor is checked) when an anchor was skipped',
    anchors.valid === false || anchors.checked === 1,
    `result=${JSON.stringify(anchors)}; verifier calls=${calls.length}`,
  );

  const statusAfter = pg.getAnchorStatus(g, HASH);
  check(
    'P3 a skipped anchor is not reported as confirmed',
    statusAfter !== 'confirmed',
    `getAnchorStatus=${statusAfter} after a run that skipped ${anchors.skipped} anchor(s)`,
  );

  // ── P2: the composite folds only invalidAnchors ───────────────────────────
  const combined = await pg.verifyProofGraphWithAnchors(g, verifier);
  check(
    'P2 verifyProofGraphWithAnchors().valid is false when anchors were skipped',
    combined.valid === false,
    `result=${JSON.stringify(combined)}`,
  );

  // ── P4: the same anchor claim carried by a non-'anchor' node ──────────────
  let g2 = pg.createProofGraph();
  g2 = pg.addNode(g2, 'custom', HASH, {
    status: 'confirmed',
    txId: '0x' + '99'.repeat(32),
    provider: 'minima-node',
  });
  const r2 = await pg.verifyProofGraphAnchors(g2, verifier);
  check(
    'P4 an anchor claim on a non-anchor node type is verified or rejected, not ignored',
    r2.checked > 0 || r2.invalidAnchors.length > 0,
    `result=${JSON.stringify(r2)} for node type 'custom' carrying {status:'confirmed', txId}`,
  );

  console.log('');
  if (failures.length > 0) {
    console.log(`R3-ANC-8 reproduced: ${failures.length} property violation(s).`);
    process.exit(1);
  }
  console.log('R3-ANC-8: no violation.');
})().catch((err) => {
  console.error('probe error:', err);
  process.exit(2);
});
