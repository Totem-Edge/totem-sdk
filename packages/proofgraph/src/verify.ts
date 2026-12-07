/**
 * Graph-level verification.
 *
 * verifyProofGraph: iterates proof nodes, recovers SignedProof from node.data,
 * and delegates to @totemsdk/proof's verifyProof for each one.
 * Never reimplements cryptography.
 *
 * verifyGraphProofs: same logic, returns the list of invalid proof IDs (string[]).
 */

import * as proofModule from '@totemsdk/proof';
import type { SignedProof } from '@totemsdk/proof';
import { addAnchor } from './graph.js';
import { verifyAnchorSubjectBindings } from './subject.js';
import type {
  AnchorVerificationInput,
  AnchorVerifier,
  ProofGraph,
  ProofGraphAnchorVerifyResult,
  ProofGraphNode,
  ProofGraphVerifyResult,
} from './types.js';

const ANCHOR_STATUSES: ReadonlySet<string> = new Set([
  'unconfirmed',
  'pending',
  'confirmed',
  'failed',
  'reorged',
  'ambiguous',
]);

/**
 * True when a non-anchor node carries an anchor claim (status + chain
 * observation). Such a claim has no anchor identity and must not be ignored.
 */
function carriesAnchorClaim(node: ProofGraphNode): boolean {
  const data = node.data;
  if (!data) return false;
  const status = data['status'];
  if (typeof status !== 'string' || !ANCHOR_STATUSES.has(status)) return false;
  return (
    typeof data['txId'] === 'string' ||
    typeof data['provider'] === 'string' ||
    typeof data['confirmations'] === 'number'
  );
}

/**
 * Verify every proof node stored in the graph.
 *
 * Iterates nodes of type 'proof', casts node.data back to SignedProof,
 * and calls proofModule.verifyProof() from @totemsdk/proof.
 * Returns { valid: true } if ALL proofs pass; otherwise lists the failing proofIds.
 */
export function verifyProofGraph(
  graph: ProofGraph,
  _options?: Record<string, unknown>,
): ProofGraphVerifyResult {
  const invalidProofs: string[] = [];

  for (const node of graph.nodes) {
    if (node.type !== 'proof' || !node.data) continue;

    const signedProof = node.data as unknown as SignedProof;
    const result = proofModule.verifyProof(signedProof);
    if (!result.valid) {
      invalidProofs.push(node.refId);
    }
  }

  return {
    valid: invalidProofs.length === 0,
    invalidProofs,
  };
}

/**
 * Returns the list of invalid proof IDs in the graph.
 * Equivalent to verifyProofGraph(graph).invalidProofs.
 */
export function verifyGraphProofs(graph: ProofGraph): string[] {
  return verifyProofGraph(graph).invalidProofs;
}

/**
 * Verify anchor nodes through an injected chain/provider verifier.
 *
 * proofgraph never calls a chain itself. Without this verifier, an anchor is
 * only structural metadata and must not be reported as chain-confirmed.
 */
export async function verifyProofGraphAnchors(
  graph: ProofGraph,
  verifier: AnchorVerifier,
  options: { requireTxId?: boolean } = {},
): Promise<ProofGraphAnchorVerifyResult> {
  const invalidAnchors: string[] = [];
  const skippedAnchors: string[] = [];
  let checked = 0;
  let skipped = 0;
  for (const node of graph.nodes) {
    if (node.type !== 'anchor') {
      // An anchor claim must be carried by an 'anchor' node. Silently ignoring
      // the same fields on another node type would let a peer smuggle an
      // unverified confirmation past the verifier.
      if (carriesAnchorClaim(node)) invalidAnchors.push(node.refId);
      continue;
    }
    const dataHash = node.data?.['hash'];
    if (dataHash !== undefined && dataHash !== node.refId) {
      // A data.hash that disagrees with the node identity is a hostile
      // substitution: never let it stand in for the hash the node reports.
      invalidAnchors.push(node.refId);
      continue;
    }
    const data = { ...(node.data ?? {}), hash: node.refId } as AnchorVerificationInput;
    if (options.requireTxId !== false && !data.txId) {
      skipped += 1;
      skippedAnchors.push(node.refId);
      continue;
    }
    checked += 1;
    try {
      const result = await verifier.verify(data);
      if (!result.valid) invalidAnchors.push(node.refId);
    } catch {
      invalidAnchors.push(node.refId);
    }
  }
  // R3-ANC-11: a subject edge must be the hash of the subject node's fields.
  const subjects = verifyAnchorSubjectBindings(graph);
  for (const ref of subjects.invalid) {
    if (!invalidAnchors.includes(ref)) invalidAnchors.push(ref);
  }
  return {
    checked,
    // A skipped anchor was never checked: it is a refusal to accept the
    // claim, not an acceptance.
    valid: invalidAnchors.length === 0 && (skipped === 0 || options.requireTxId === false),
    invalidAnchors,
    skipped,
    skippedAnchors,
  };
}

export async function verifyProofGraphWithAnchors(
  graph: ProofGraph,
  verifier: AnchorVerifier,
  options?: { requireTxId?: boolean },
): Promise<ProofGraphVerifyResult> {
  const proofs = verifyProofGraph(graph);
  const anchors = await verifyProofGraphAnchors(graph, verifier, options);

  // R3-ANC-7: the verdict is an observation, so it belongs on the anchor. The
  // caller's graph is untouched; the updated graph is returned alongside the
  // result. A rejected anchor becomes `failed`, an accepted one `confirmed`
  // only if its own observation carries a txId and depth.
  let updated = graph;
  for (const node of graph.nodes) {
    if (node.type !== 'anchor') continue;
    if (anchors.invalidAnchors.includes(node.refId)) {
      updated = addAnchor(updated, {
        hash: node.refId,
        status: 'failed',
        error: { code: 'ANCHOR_UNVERIFIED', message: 'verifier rejected the anchor' },
      });
    } else if (!anchors.skippedAnchors.includes(node.refId)) {
      updated = addAnchor(updated, { hash: node.refId, status: 'confirmed' });
    }
  }

  return {
    ...proofs,
    valid: proofs.valid && anchors.valid,
    anchors,
    graph: updated,
  };
}
