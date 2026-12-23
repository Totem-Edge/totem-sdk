import { hashCanonical } from '@totemsdk/core';
import type { AgentProposal } from './types.js';

const DOMAIN_PROPOSAL = 'TOTEM_AGENT_POLICY_PROPOSAL_V1';

/**
 * Canonical digest of every policy-relevant field of a proposal.
 *
 * Operation IDs are idempotency keys. To stop a caller from reusing one
 * operation ID with different contents (amount, recipient, intent type,
 * token, risk, …), every stateful policy must bind the operation ID to this
 * digest. A retry that changes any policy-relevant field is a different
 * operation and must be rejected, never treated as an idempotent replay.
 *
 * The digest deliberately includes the authenticated principal (when the
 * trusted execution boundary supplied one) so an operation cannot be moved
 * between principals by relabelling the proposal.
 */
export function proposalPolicyDigest(proposal: AgentProposal): string {
  const canonical = {
    id: proposal.id,
    principal: proposal.principal ?? null,
    agentId: proposal.agentId,
    intent: {
      type: proposal.intent.type,
      amount: proposal.intent.amount ?? null,
      tokenId: proposal.intent.tokenId ?? null,
      recipient: proposal.intent.recipient ?? null,
      reason: proposal.intent.reason ?? null,
      risk: proposal.intent.risk ?? null,
      metadata: proposal.intent.metadata ?? null,
    },
    explanation: proposal.explanation,
    confidence: proposal.confidence,
    // createdAt is intentionally excluded: it is execution metadata and would
    // make a retry with the same stable operation ID look like new contents.
  };
  return hashCanonical(DOMAIN_PROPOSAL, canonical);
}
