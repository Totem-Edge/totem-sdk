/**
 * @totemsdk/proofgraph — Type definitions
 *
 * Pure schema — no network, no DHT, no blockchain submission, no crypto.
 */

export type ProofGraphNodeType =
  | 'proof'
  | 'identity'
  | 'identity-claim'
  | 'manifest'
  | 'address'
  | 'subject'
  | 'evidence'
  | 'anchor'
  | 'receipt'
  | 'payment'
  | 'device'
  | 'service'
  | 'policy'
  | 'custom';

export type ProofGraphEdgeType =
  | 'proves'
  | 'issued_by'
  | 'signed_by'
  | 'about'
  | 'references'
  | 'derived_from'
  | 'supports'
  | 'contradicts'
  | 'supersedes'
  | 'revokes'
  | 'anchored_to'
  | 'delegates_to'
  | 'controls'
  | 'depends_on'
  | 'manifests_as'
  | 'revision_of'
  | 'conflicts_with';

export interface ProofGraphNode {
  id: string;
  type: ProofGraphNodeType;
  refId: string;
  data?: Record<string, unknown>;
  createdAt: number;
}

export interface ProofGraphEdge {
  id: string;
  type: ProofGraphEdgeType;
  from: string;
  to: string;
  proofId?: string;
  data?: Record<string, unknown>;
}

export interface ProofGraph {
  graphId: string;
  nodes: ProofGraphNode[];
  edges: ProofGraphEdge[];
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export interface ProofGraphVerifyResult {
  valid: boolean;
  invalidProofs: string[];
  reason?: string;
  /** Anchor verification is only reported when an AnchorVerifier is supplied. */
  anchors?: ProofGraphAnchorVerifyResult;
  /**
   * R3-ANC-7: the input graph with verified anchor observations applied. The
   * caller's graph is never mutated; a failed verdict lands here as `failed`.
   */
  graph?: ProofGraph;
}

export type ProofGraphAnchorStatus =
  | 'unconfirmed'
  | 'pending'
  | 'confirmed'
  | 'failed'
  | 'reorged'
  | 'ambiguous';

export interface ProofGraphAnchorVerifyResult {
  checked: number;
  valid: boolean;
  invalidAnchors: string[];
  skipped: number;
  /** refIds of anchor nodes that were skipped because they had no txId. */
  skippedAnchors: string[];
};

export interface AnchorVerificationInput {
  hash: string;
  provider?: string;
  txId?: string;
  status?: ProofGraphAnchorStatus;
  /** Optional fact the anchor supports, e.g. an Omnia channel or VTXO pool. */
  subjectKind?: 'omnia-channel' | 'vtxo-pool' | 'omnia-transaction' | 'vtxo-epoch' | string;
  subjectId?: string;
  chainId?: string;
  block?: number;
  confirmations?: number;
  confirmedAt?: number;
  [key: string]: unknown;
}

export interface AnchorVerifier {
  verify(anchor: AnchorVerificationInput): Promise<{
    valid: boolean;
    status?: ProofGraphAnchorStatus;
    reason?: string;
  }>;
}

/**
 * Input object for addReceiptLike.
 */
export interface ReceiptLikeInput {
  id: string;
  data?: Record<string, unknown>;
  proofId?: string;
}

/**
 * Input object for addAnchor.
 */
export interface AnchorInput {
  hash: string;
  provider?: string;
  txId?: string;
  status?: ProofGraphAnchorStatus;
  /** Optional fact the anchor supports, e.g. an Omnia channel or VTXO pool. */
  subjectKind?: 'omnia-channel' | 'vtxo-pool' | 'omnia-transaction' | 'vtxo-epoch' | string;
  /**
   * Human label for the subject. R3-ANC-11: this is never the graph key; the
   * key is `computeAnchorSubjectId({ kind, chainId, txId/coinId, ... })`.
   */
  subjectId?: string;
  /** Coin/UTXO the subject names, when it is not identified by `txId`. */
  coinId?: string;
  /** State port the subject names. */
  subjectPort?: number;
  /** Owner public key digest / address the subject names. */
  subjectOwner?: string;
  /** Commitment to the state the subject names (sequence, root, digest, ...). */
  subjectState?: string;
  chainId?: string;
  block?: number;
  confirmations?: number;
  confirmedAt?: number;
  error?: { code: string; message: string };
  metadata?: Record<string, unknown>;
  proofId?: string;
}

/**
 * Storage port — interface only, no concrete implementation in this package.
 * Adapters (SQLite, LevelDB, in-memory) live in consumer packages.
 */
export interface ProofGraphStoragePort {
  save(graph: ProofGraph): Promise<void>;
  load(graphId: string): Promise<ProofGraph | null>;
  findByNodeId(id: string): Promise<ProofGraph | null>;
}
