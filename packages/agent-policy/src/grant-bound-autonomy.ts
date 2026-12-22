/**
 * agent-policy/grant-bound-autonomy.ts — Run-level autonomy coordinator.
 *
 * Effective authority = signed mandate ∩ local autonomy profile ∩ verified
 * operation effects ∩ current run state.
 */

import { amountToAtoms, atomsToAmount } from '@totemsdk/core';
import {
  evaluateAuthority,
  snapshotFromUsage,
  type AuthorityIdentityResolver,
  type MandateStatusSnapshot,
  type UsageLimit,
} from '@totemsdk/authority';
import type { SignedProof } from '@totemsdk/proof';
import {
  canonicalAgentActionDigest,
  type AutonomyProfile,
  type CanonicalAgentAction,
  type GrantRequirement,
  type RunObligations,
  type StepEffects,
} from './run.js';
import { checkObligations, checkRunLimits, checkTransition, evaluateGrantRequirement, type BoundaryFailure } from './autonomy.js';
import type { SettlementInstructionV1 } from './settlement.js';
import { assertExecutionProof, type ExecutionProofGateOptions } from './execution-proof.js';
import {
  MemoryRunStateStore,
  type OutOfBandReservation,
  type ReservationSettlementOutcome,
  type RunMandateUsage,
  type RunMandateUsageLimit,
  type RunReservation,
  type RunStateSnapshot,
  type RunStateStore,
  type RunStepEvidence,
  type RunStepReceipt,
} from './run-state-store.js';
import { GrantUsageLimitExceededError } from './grant-usage.js';

export interface OpenRunParams {
  runId: string;
  agentId: string;
  principal: string;
  grantProofIds: string[];
  profileId: string;
  startedAt?: number;
  deadlineAt?: number;
}

export interface AuthorizeAndReserveParams {
  runId: string;
  stepId: string;
  /** Must be unique per run (anti-replay of a prepared step). */
  nonce: string;
  /** The PREPARED operation reduced to canonical security facts. */
  action: CanonicalAgentAction;
  /** Evidence captured during preparation; recorded on the run step receipt. */
  evidence?: RunStepEvidence;
}

export interface RunAuthorization {
  outcome: 'approved';
  reservationId: string;
  actionDigest: string;
  decisionIds: string[];
  mandateIds: string[];
  usageDeltas: Array<{ mandateId: string; delta: { count: number; amount?: string } }>;
  reservedAt: number;
  expiresAt: number;
}

export interface SuggestedGrantAmendment {
  scope: string;
  maxTotal?: string;
  maxCount?: number;
  expiresInMs: number;
  bindToRunId: string;
}

export interface RunAuthorizationRejected {
  outcome: 'requires_human' | 'rejected';
  reason: string;
  boundaryError?: BoundaryFailure;
  suggestedGrant?: SuggestedGrantAmendment;
}

export type AuthorizeAndReserveResult = RunAuthorization | RunAuthorizationRejected;

export interface CommitParams {
  reservationId: string;
  executionProof?: unknown;
  /** The executor's re-snapshotted effects (default: the authorized action's effects). */
  effects?: StepEffects;
}

export interface RunReceiptGraph {
  runId: string;
  profileId: string;
  principal: string;
  agentId: string;
  startedAt: number;
  stepReceipts: RunStepReceipt[];
  totals: RunStateSnapshot['totals'];
}

export interface GrantBoundAutonomyOptions extends ExecutionProofGateOptions {
  autonomyProfiles: Record<string, AutonomyProfile>;
  mandateResolver: (mandateId: string) => Promise<SignedProof | undefined>;
  identityResolver: AuthorityIdentityResolver;
  /** Grant-set composition, keyed by action string. */
  grantRequirements?: Record<string, GrantRequirement>;
  mandateStatusResolver?: () => Promise<MandateStatusSnapshot>;
  stateStore?: RunStateStore;
  now?: () => number;
  /**
   * Explicitly permit the in-memory default store (dev/testing only).
   * Without it, construction fails rather than silently downgrading to an
   * ephemeral store that cannot recover reservations after a restart.
   */
  ephemeral?: boolean;
}

const DEFAULT_RESERVATION_TTL_MS = 60_000;

export class GrantBoundAutonomyPolicy {
  private readonly profiles: Record<string, AutonomyProfile>;
  private readonly mandateResolver: (id: string) => Promise<SignedProof | undefined>;
  private readonly identityResolver: AuthorityIdentityResolver;
  private readonly grantRequirements: Record<string, GrantRequirement>;
  private readonly mandateStatusResolver?: () => Promise<MandateStatusSnapshot>;
  private readonly stateStore: RunStateStore;
  private readonly now: () => number;
  /** Serialises authorization snapshots within this policy instance. */
  private authorizationTail: Promise<void> = Promise.resolve();
  private readonly executionProofGate: ExecutionProofGateOptions;

  constructor(options: GrantBoundAutonomyOptions) {
    this.profiles = options.autonomyProfiles;
    this.mandateResolver = options.mandateResolver;
    this.identityResolver = options.identityResolver;
    this.grantRequirements = options.grantRequirements ?? {};
    this.mandateStatusResolver = options.mandateStatusResolver;
    if (options.stateStore) {
      this.stateStore = options.stateStore;
    } else if (options.ephemeral) {
      this.stateStore = new MemoryRunStateStore();
    } else {
      throw new Error(
        'GrantBoundAutonomyPolicy requires a durable stateStore (e.g. SqliteRunStateStore) so reservations survive restart; ' +
        'pass an explicit MemoryRunStateStore or ephemeral: true only for development/testing — no silent downgrade',
      );
    }
    this.now = options.now ?? (() => Date.now());
    this.executionProofGate = {
      requireExecutionProof: options.requireExecutionProof,
      verifyExecutionProof: options.verifyExecutionProof,
    };
  }

  async openRun(params: OpenRunParams): Promise<RunStateSnapshot> {
    const profile = this.profiles[params.profileId];
    if (!profile) throw new Error(`unknown autonomy profile '${params.profileId}'`);
    const snapshot: RunStateSnapshot = {
      runId: params.runId,
      profileId: params.profileId,
      principal: params.principal,
      agentId: params.agentId,
      grantProofIds: params.grantProofIds,
      startedAt: params.startedAt ?? this.now(),
      deadlineAt: params.deadlineAt,
      totals: {
        committedSteps: 0,
        reservedSteps: 0,
        abortedSteps: 0,
        spentByToken: {},
        feesByToken: {},
        outstandingByToken: {},
        usedNonces: [],
      },
    };
    await this.stateStore.createRun(snapshot);
    return snapshot;
  }

  async getRun(runId: string): Promise<RunStateSnapshot | undefined> {
    return this.stateStore.getRun(runId);
  }

  async authorizeAndReserve(params: AuthorizeAndReserveParams): Promise<AuthorizeAndReserveResult> {
    // Serialize the read-check-reserve section within this policy instance.
    // The authoritative store still enforces mandate ceilings atomically across
    // processes/instances; this prevents local interleaving of run-level
    // checks (maxParallel, transitions) with a pending reservation.
    const previous = this.authorizationTail;
    let release!: () => void;
    this.authorizationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.authorizeAndReserveQueueSafe(params);
    } finally {
      release();
    }
  }

  private async authorizeAndReserveQueueSafe(params: AuthorizeAndReserveParams): Promise<AuthorizeAndReserveResult> {
    const run = await this.stateStore.getRun(params.runId);
    if (!run) return { outcome: 'rejected', reason: `run ${params.runId} not found` };
    const profile = this.profiles[run.profileId];
    if (!profile) return { outcome: 'rejected', reason: `profile ${run.profileId} not found` };

    const now = this.now();

    // 0. Nonce uniqueness (atomic).
    if (!(await this.stateStore.checkNonce(params.runId, params.nonce))) {
      return { outcome: 'rejected', reason: `nonce ${params.nonce} already used in run ${params.runId}` };
    }

    // 1. Transition within the profile DAG (using the last committed step's action).
    const receipts = await this.stateStore.listStepReceipts(params.runId);
    const lastCommitted = receipts[receipts.length - 1];
    const fromAction = lastCommitted ? (await this.lastActionOf(lastCommitted.reservationId)) : undefined;
    if (!checkTransition(profile, fromAction, params.action.action)) {
      return {
        outcome: 'rejected',
        reason: `action '${params.action.action}' is not a valid transition from '${fromAction ?? 'start'}' for profile '${run.profileId}'`,
      };
    }

    // 2. Obligations (simulation / quote freshness / execution receipt / postconditions).
    const obligations: RunObligations | undefined = profile.obligations;
    const obligationCheck = checkObligations(obligations, params.action, params.evidence ?? {}, now);
    if (!obligationCheck.ok) {
      return { outcome: 'rejected', reason: obligationCheck.reason ?? 'obligation failed' };
    }

    // 3. Run limits → escalate to a narrow-grant request when a ceiling is hit.
    const limitCheck = checkRunLimits(profile, params.action, {
      committedSteps: run.totals.committedSteps,
      reservedSteps: run.totals.reservedSteps,
      abortedSteps: run.totals.abortedSteps,
      spentByToken: run.totals.spentByToken,
      feesByToken: run.totals.feesByToken,
      stepSpendByToken: spentByTokenOf(params.action.effects.spends ?? []),
      outstandingByToken: run.totals.outstandingByToken,
      now,
      startedAt: run.startedAt,
    });
    if (limitCheck) {
      // The escalation must bind to the ACTUAL run — never to a caller-supplied
      // action.runId that could point elsewhere.
      if (limitCheck.escalation && profile.boundaryFailure === 'request_narrow_grant') {
        return {
          outcome: 'requires_human',
          reason: limitCheck.reason,
          boundaryError: limitCheck,
          suggestedGrant: {
            ...limitCheck.escalation.suggestedGrant,
            bindToRunId: run.runId,
          },
        };
      }
      return { outcome: 'rejected', reason: limitCheck.reason };
    }

    // 4. Grant-set composition (allOf/anyOf) with explicit semantics.
    const requirement = this.grantRequirements[params.action.action] ?? profile.grantRequirements?.[params.action.action];
    const authorizedGrantIds: string[] = [];
    const decisionIds: string[] = [];
    const usageDeltas: Array<{ mandateId: string; delta: { count: number; amount?: string } }> = [];
    const mandateLimits: RunMandateUsageLimit[] = [];

    for (const mandateId of run.grantProofIds) {
      const mandate = await this.mandateResolver(mandateId);
      if (!mandate) continue;
      const evalResult = await this.evaluateMandate(mandateId, mandate, params.action, run, now);
      if (!evalResult) continue;
      authorizedGrantIds.push(mandateId);
      decisionIds.push(evalResult.decisionId);
      usageDeltas.push({ mandateId, delta: evalResult.usageDelta });
      if (evalResult.usageLimit) {
        mandateLimits.push({ mandateId, usageLimit: evalResult.usageLimit });
      }
    }

    if (!evaluateGrantRequirement(requirement, authorizedGrantIds)) {
      const missing = (requirement?.allOf ?? []).filter((g) => !authorizedGrantIds.includes(g));
      return {
        outcome: 'requires_human',
        reason: `grant requirement not satisfied for '${params.action.action}' (missing: ${missing.join(', ') || 'no anyOf matched'})`,
      };
    }

    if (authorizedGrantIds.length === 0) {
      return { outcome: 'requires_human', reason: `no mandate authorized '${params.action.action}'` };
    }

    // 5. Reserve atomically: mandate usage + concurrency slot + nonce (already consumed).
    // The reservation commits to the canonical action/effects digest, not the
    // nonce. The nonce is anti-replay identity; it is not a prepared-command
    // commitment (RFC-022 Amendment A §6).
    const actionDigest = canonicalAgentActionDigest(params.action);
    const reservedAt = now;
    const expiresAt = reservedAt + DEFAULT_RESERVATION_TTL_MS;
    const reservation: RunReservation = {
      reservationId: `res:${run.runId}:${params.stepId}:${reservedAt}`,
      runId: run.runId,
      stepId: params.stepId,
      stepAction: params.action.action,
      actionDigest,
      effects: params.action.effects,
      reservedAt,
      expiresAt,
      status: 'reserved',
      mandateIds: authorizedGrantIds,
      decisionIds,
      usageDeltas,
      evidence: params.evidence,
    };
    try {
      await this.stateStore.reserveStep(reservation, mandateLimits);
    } catch (error) {
      if (error instanceof GrantUsageLimitExceededError) {
        return { outcome: 'requires_human', reason: error.message };
      }
      throw error;
    }

    return {
      outcome: 'approved',
      reservationId: reservation.reservationId,
      actionDigest,
      decisionIds,
      mandateIds: authorizedGrantIds,
      usageDeltas,
      reservedAt,
      expiresAt,
    };
  }

  async commit(params: CommitParams): Promise<RunStepReceipt> {
    // A22: verify before any state mutation; a rejected proof leaves the
    // reservation reserved (budget held) rather than settling it.
    await assertExecutionProof(this.executionProofGate, params.executionProof);
    const reservation = await this.stateStore.getReservation(params.reservationId);
    if (!reservation) throw new Error(`reservation ${params.reservationId} not found`);
    const receipt: RunStepReceipt = {
      reservationId: reservation.reservationId,
      runId: reservation.runId,
      stepId: reservation.stepId,
      actionDigest: reservation.actionDigest,
      committedAt: this.now(),
      executionProof: params.executionProof,
      mandateIds: reservation.mandateIds ?? [],
      decisionIds: reservation.decisionIds ?? [],
      effects: params.effects ?? reservation.effects,
      evidence: reservation.evidence,
    };
    await this.stateStore.commitStep(reservation.reservationId, receipt);
    return receipt;
  }

  async abort(reservationId: string, error: unknown): Promise<void> {
    await this.stateStore.abortStep(reservationId, error instanceof Error ? error.message : String(error));
  }

  /**
   * Conservative reservation recovery (RFC-007 §3.5): reservations never
   * settled before their deadline are surfaced as `unknown` — budget held —
   * until the host settles them via `reconcileReservation`. No expiry ever
   * restores spending capacity.
   */
  async recoverReservations(runId?: string): Promise<OutOfBandReservation[]> {
    return this.stateStore.recoverReservations(runId);
  }

  async reconcileReservation(
    reservationId: string,
    outcome: ReservationSettlementOutcome,
    opts?: { receipt?: RunStepReceipt; reason?: string },
  ): Promise<void> {
    return this.stateStore.reconcileReservation(reservationId, outcome, opts);
  }

  /** RFC-022 Amendment A: settle by verified dispatch, outcome and actual use. */
  async settleActual(instruction: SettlementInstructionV1): Promise<RunStepReceipt> {
    return this.stateStore.settleReservation(instruction);
  }

  /** Extend a still-reserved lease before expiry. */
  async renewReservation(reservationId: string, extendsTo: number, now?: number): Promise<void> {
    return this.stateStore.renewReservation(reservationId, extendsTo, now);
  }

  /** Per-mandate reserved/actual rows for ledger assertions and reconciliation. */
  async getMandateUsage(reservationId: string): Promise<RunMandateUsage[]> {
    return this.stateStore.getMandateUsage(reservationId);
  }

  async getRunReceiptGraph(runId: string): Promise<RunReceiptGraph | undefined> {
    const run = await this.stateStore.getRun(runId);
    if (!run) return undefined;
    return {
      runId: run.runId,
      profileId: run.profileId,
      principal: run.principal,
      agentId: run.agentId,
      startedAt: run.startedAt,
      stepReceipts: await this.stateStore.listStepReceipts(runId),
      totals: run.totals,
    };
  }

  private async lastActionOf(reservationId: string): Promise<string | undefined> {
    const reservation = await this.stateStore.getReservation(reservationId);
    return reservation?.stepAction;
  }

  private async evaluateMandate(
    /**
     * The run's grant-proof reference, not the signed proof's `proofId`: the
     * reservation, receipts and mandate-usage rows all key on this id (6.4).
     */
    mandateRefId: string,
    mandate: SignedProof,
    action: CanonicalAgentAction,
    run: RunStateSnapshot,
    now: number,
  ): Promise<{ decisionId: string; usageDelta: { count: number; amount?: string }; usageLimit?: UsageLimit } | undefined> {
    const mandateBody = mandate.payload?.mandate as { scope?: string; constraints?: unknown[]; usageLimit?: unknown } | undefined;
    if (!mandateBody) return undefined;

    const mandateId = mandateRefId;
    // Mandate usage is scoped to the mandate, not the run: aggregate every
    // committed, reserved and outcome-unknown row across all runs. Only
    // aborted reservations release capacity. This is the same ledger that the
    // store enforces atomically on reservation.
    const usageRows = await this.stateStore.listMandateUsage(mandateId);
    const usageSnapshot = snapshotFromUsage(
      usageRows
        .filter((row) => row.status === 'committed' || row.status === 'reserved' || row.status === 'unknown')
        .map((row) => ({
          usageId: row.reservationId,
          mandateProofId: mandateId,
          intentId: 'mandate-usage',
          usedAt: row.reservedAt,
          countsToward: {
            count: row.count,
            ...(row.amount !== undefined ? { amount: row.amount } : {}),
          },
        })),
      now,
      mandateBody.usageLimit as never,
    );

    const identityAction = {
      action: action.action,
      principal: run.principal,
      agent: action.agent,
      target: action.target,
      constraints: action.constraints,
      nonce: action.nonce,
    };
    const mandateStatus = this.mandateStatusResolver ? await this.mandateStatusResolver() : undefined;
    // The runtime's canonical action carries verified spend effects — the
    // authoritative usage amount. Never fall back to an agent-supplied
    // `constraints.amount` on this path.
    const effectUsage = mandateUsageDelta(action.effects) ?? { count: 1 };
    const { decision, usageDelta } = evaluateAuthority({
      action: identityAction,
      mandate,
      identityResolver: this.identityResolver,
      usageSnapshot,
      mandateStatus,
      now,
      usageDelta: effectUsage,
    });
    if (!decision.allowed) return undefined;
    return {
      decisionId: decision.decisionId,
      usageDelta,
      ...(mandateBody.usageLimit !== undefined ? { usageLimit: mandateBody.usageLimit as UsageLimit } : {}),
    };
  }
}

/** Token→amount accumulation (MiniNumber precision, 44dp). */
function toScaled(v: string): bigint {
  try {
    return amountToAtoms(v);
  } catch {
    return 0n;
  }
}

function fromScaled(n: bigint): string {
  return n < 0n ? `-${atomsToAmount(-n)}` : atomsToAmount(n);
}

export function accumulateAmount(a: string | undefined, b: string): string {
  return fromScaled(toScaled(a ?? '0') + toScaled(b));
}

/**
 * Derive the mandate usage delta from the canonical, verified effects. Returns
 * undefined when the action has no spends, in which case the caller falls back
 * to `calculateUsageDelta(action)` (`constraints.amount`).
 */
export function mandateUsageDelta(effects: StepEffects): { count: number; amount?: string } | undefined {
  const spends = effects.spends ?? [];
  if (spends.length === 0) return undefined;
  let amount = '0';
  for (const spend of spends) amount = accumulateAmount(amount, spend.amount);
  return { count: 1, amount };
}

function spentByTokenOf(spends: Array<{ tokenId: string; amount: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of spends) out[s.tokenId] = accumulateAmount(out[s.tokenId], s.amount);
  return out;
}
