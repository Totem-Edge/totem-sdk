/**
 * Hash-bound anchor subjects.
 *
 * R3-ANC-11: a subject was free text, so any confirmed anchor could be
 * re-pointed at another channel or coin by adding a second `supports` edge.
 * The subject is now a hash of the exact fact it names:
 *
 *   sha3_256("totem-proofgraph-subject" + canonicalJson({
 *     version, kind, chainId, txId?, coinId?, port?, owner?, state?
 *   }))
 *
 * A caller may still pass a human `subjectId` label, but the graph key is the
 * derived hash. `addAnchor` binds the first subject immutably; later calls for
 * the same anchor hash cannot re-point it. Verification recomputes every
 * binding and rejects an edge that does not hash from its fields.
 */

import { sha3_256 } from '@totemsdk/core';
import { canonicalJson, toHex } from './canonical.js';
import type { ProofGraph } from './types.js';

/** The SDK is Minima-native; a caller may still name a test chain explicitly. */
export const DEFAULT_ANCHOR_CHAIN_ID = 'minima';

export interface AnchorSubjectInput {
  /** `omnia-channel`, `vtxo-pool`, `omnia-transaction`, `vtxo-epoch`, ... */
  kind: string;
  /** Chain/network identity. Defaults to `minima` in `addAnchor`. */
  chainId?: string;
  /** The transaction that carries the anchored fact. */
  txId?: string;
  /** The coin/UTXO the fact is about. */
  coinId?: string;
  /** State port, when the fact is a specific state slot. */
  port?: number;
  /** Owner public key digest / address. */
  owner?: string;
  /** Commitment to the state the subject names (sequence, root, digest, ...). */
  state?: string;
}

export interface AnchorSubjectBinding {
  id: string;
  data: Record<string, unknown>;
}

function required(value: string | undefined, field: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`proofgraph: anchor subject ${field} is required`);
  return trimmed;
}

/** Derive the content-addressed subject id for one anchor fact. */
export function computeAnchorSubjectId(input: AnchorSubjectInput): string {
  const kind = required(input.kind, 'kind');
  const chainId = required(input.chainId ?? DEFAULT_ANCHOR_CHAIN_ID, 'chainId');
  const txId = input.txId?.trim();
  const coinId = input.coinId?.trim();
  if (!txId && !coinId) {
    throw new Error('proofgraph: anchor subject requires a txId or coinId');
  }
  if (input.port !== undefined && (!Number.isInteger(input.port) || input.port < 0 || input.port > 255)) {
    throw new Error(`proofgraph: anchor subject port ${String(input.port)} is outside 0-255`);
  }
  const tuple = {
    version: 1,
    kind,
    chainId,
    ...(txId ? { txId } : {}),
    ...(coinId ? { coinId } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.owner ? { owner: input.owner.trim() } : {}),
    ...(input.state ? { state: input.state.trim() } : {}),
  };
  return toHex(sha3_256(new TextEncoder().encode('totem-proofgraph-subject' + canonicalJson(tuple))));
}

/**
 * Build the subject node data from the binding fields. The `subjectId` label is
 * retained only for human queries; it is never the edge target.
 */
export function buildAnchorSubject(
  input: AnchorSubjectInput & { label?: string },
): AnchorSubjectBinding {
  const id = computeAnchorSubjectId(input);
  return {
    id,
    data: {
      subjectKind: input.kind,
      chainId: input.chainId ?? DEFAULT_ANCHOR_CHAIN_ID,
      ...(input.txId ? { txId: input.txId } : {}),
      ...(input.coinId ? { coinId: input.coinId } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(input.label ? { label: input.label } : {}),
    },
  };
}

/**
 * Recompute every `supports` binding and report anchors whose edge target is
 * not the hash of the subject node's fields. This is the recompute-on-verify
 * half of R3-ANC-11: a graph that was imported or assembled elsewhere cannot
 * smuggle a free-text subject past the verifier.
 */
export function verifyAnchorSubjectBindings(
  graph: Pick<ProofGraph, 'nodes' | 'edges'>,
): { valid: boolean; invalid: string[] } {
  const invalid = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.type !== 'supports') continue;
    const anchor = graph.nodes.find((node) => node.type === 'anchor' && node.refId === edge.from);
    const subject = graph.nodes.find((node) => node.type === 'subject' && node.refId === edge.to);
    if (!anchor || !subject || subjectIdFromNodeData(subject.data) !== edge.to) {
      invalid.add(edge.from);
    }
  }
  return { valid: invalid.size === 0, invalid: [...invalid] };
}

/** Recompute the subject id from a subject node's own binding fields. */
export function subjectIdFromNodeData(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  if (typeof data['subjectKind'] !== 'string' || typeof data['chainId'] !== 'string') return null;
  try {
    return computeAnchorSubjectId({
      kind: data['subjectKind'],
      chainId: data['chainId'],
      ...(typeof data['txId'] === 'string' ? { txId: data['txId'] } : {}),
      ...(typeof data['coinId'] === 'string' ? { coinId: data['coinId'] } : {}),
      ...(typeof data['port'] === 'number' ? { port: data['port'] } : {}),
      ...(typeof data['owner'] === 'string' ? { owner: data['owner'] } : {}),
      ...(typeof data['state'] === 'string' ? { state: data['state'] } : {}),
    });
  } catch {
    return null;
  }
}
