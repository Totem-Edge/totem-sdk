/**
 * RFC-010 — industrial action definitions on the governed edge runtime.
 *
 * `@totemsdk/edge` already owns the governed execution path
 * (`AgentEdgeRuntime.executeAction`: ungrantable deny → resolve → capability →
 * prepare → deriveEffects → `GrantBoundAutonomyPolicy.authorizeAndReserve` →
 * execute → commit/abort, with `requires_human` escalation). This module lets an
 * industrial definition plug into that registry instead of re-implementing a
 * parallel lifecycle.
 *
 * The adapter's `prepare` performs, in order and before any port is touched:
 * schema validation → guardrail evaluation → device-op construction →
 * commitment (bound to the authorizing mandate proof) + deterministic operation
 * id. `execute` wraps the device actuation in the industrial execution policy
 * (declared failure mode, timeout, bounded retry, rollback) and, when a durable
 * operation store is supplied, gives the actuation an at-most-once guarantee.
 */

import type {
  EdgeActionDefinition,
  EdgeActionEffect,
  EdgeActionInput,
  EdgeCapability,
  EdgeExecutionContext,
  EdgeOperationResult,
  EdgeReceipt,
} from '@totemsdk/edge';
import type {
  ActualConsumptionV1,
  DispatchState,
  NonterminalPhase,
  StepEffects,
  TerminalOutcome,
} from '@totemsdk/agent-policy';

import type { ActionError, ActionSchema, Condition } from './types.js';
import { ActionConditionError, ActionDefinitionError, ActionValidationError, ActionInterlockError, ActionScheduleError, ActionApprovalError, ActionCommitmentError } from './errors.js';
import { assertValidParameters, assertValidContext } from './definition.js';
import { evaluateConditions } from './condition.js';
import { computeCommitmentHash, computeOperationId } from './ids.js';
import { computePreparedCommandHash } from './prepared-command.js';
import { createIndustrialReceipt } from './industrial-receipt.js';
import type { DeviceOperationRecord, DeviceOperationStore } from './operation-store.js';
import type { InterlockRegistry } from './interlocks.js';
import { resourceIdKey } from './resources.js';
import type { ResourceId, ResourceProtocol } from './resources.js';
import type { DeviceErrorTaxonomy } from './error-taxonomy.js';
import { isWithinWindows, type ActionSchedule, type RateLimiter } from './scheduling.js';
import type { ApprovalRegistry } from './approvals.js';
import { defaultUnitRegistry, type UnitRegistry } from './units.js';
import { computeSchemaHash, definitionVersion } from './versioning.js';
import type { ActionEventSink } from './events.js';

/**
 * How an action behaves when an attempt does not confirm (RFC-011 §4.11).
 * Mandatory for `write`-effect actions; `read` defaults to `fail-silent`.
 */
export type FailureMode =
  | 'fail-safe'
  | 'fail-silent'
  | 'fail-closed'
  | 'fail-operational'
  | 'abort';

/** Terminal outcome of a governed actuation (never a bare boolean). */
export type ActionOutcome =
  | 'confirmed'
  | 'failed'
  | 'unknown'
  | 'aborted'
  | 'safe-stated'
  | 'suppressed'
  | 'requires-reset'
  /** Non-terminal: controller accepted the command. RFC-022 §5.5. */
  | 'accepted'
  /** Non-terminal: controller reports progress. */
  | 'running'
  /** Non-terminal: outcome unknown until explicit reconciliation. */
  | 'reconciling';

/** Adapter-prepared device command (before commitment/identity are attached). */
export interface DeviceOpBase {
  /** Target resource (RFC-011 formalizes the full `ResourceId`). */
  resourceId?: string;
  /** Opaque, adapter-specific prepared command. */
  command?: unknown;
}

/** A fully prepared, commitment-bound device operation. */
export interface PreparedDeviceOp extends DeviceOpBase {
  kind: string;
  /** Definition version the operation was prepared against (RFC-011 §4.5). */
  definitionVersion: number;
  /** Canonical schema hash (RFC-011 §4.5). */
  schemaHash: string;
  /** RFC-022 §5.1: canonical digest of the command actually prepared. */
  preparedCommandHash: string;
  parameters: Record<string, unknown>;
  context: Record<string, unknown>;
  commitmentHash: string;
  operationId: string;
  /** Bound authorizing mandate proof, when supplied (RFC-010 §6.4). */
  mandateProofId?: string;
  /** Industrial proposal id, when supplied. */
  proposalId?: string;
  /** RFC-017: semantic DecisionReceipt.receiptId that motivated this operation. */
  semanticDecisionId?: string;
}

/**
 * Industrial execution policy (RFC-010 §6.5).
 *
 * Retries are opt-in and must only be enabled for idempotent device operations;
 * a timeout is never treated as success.
 */
export interface ExecutionPolicy {
  /** Failure semantics (RFC-011 §4.11). Mandatory for `write` actions. */
  failureMode?: FailureMode;
  /** Actuation timeout in milliseconds. Default 30_000. */
  timeoutMs?: number;
  /** Total attempts (1 = no retry). Default 1. */
  maxAttempts?: number;
  /** Linear backoff base in milliseconds between attempts. Default 0. */
  backoffMs?: number;
  /** Whether a failed attempt is retryable. Default: timeout/transport only. */
  retryable?: (error: ActionError) => boolean;
  /** Behaviour when a durable record already exists for the operation. Default `fail`. */
  onInFlight?: 'fail' | 'return-existing';
  /** Compensating action run after a terminal failure (saga hook). */
  rollback?: (op: PreparedDeviceOp, error: ActionError) => Promise<void>;
}

/**
 * Adapter-reported progress for an asynchronous operation (RFC-022 §5.5).
 * `confirmed` or `failed` are terminal; accepted/running/unknown are not.
 */
export interface OperationProgress<TResult = unknown> {
  status: 'accepted' | 'running' | 'confirmed' | 'failed' | 'unknown';
  handle?: unknown;
  progress?: { fraction?: number; detail?: string; at: number };
  result?: TResult;
  error?: string;
}

export interface AsyncOperationSupport<TResult = unknown> {
  /**
   * What a successful actuate response establishes. `accepted` keeps the
   * operation non-terminal until `reconcile` observes completion.
   */
  readonly confirmation: 'accepted' | 'completed';
  /** Poll the controller/device for the current outcome. */
  reconcile?(op: PreparedDeviceOp, record: DeviceOperationRecord): Promise<OperationProgress<TResult>>;
  /** Request cancellation; best-effort. The outcome remains unresolved until reconcile. */
  cancel?(op: PreparedDeviceOp, record: DeviceOperationRecord): Promise<void>;
}

/** Industrial execution result — `EdgeOperationResult` plus the outcome model. */
export interface IndustrialExecutionResult<TResult = unknown> extends EdgeOperationResult<TResult> {
  outcome: ActionOutcome;
  failureMode: FailureMode;
  attempts: number;
  safeStateApplied?: boolean;
  /** True when the result was served from an existing durable record (dedup). */
  deduplicated?: boolean;
  /** Authority-bound evidence (RFC-010 §6.7). */
  receipt?: EdgeReceipt;
  /** RFC-022 Amendment A: did the operation reach the device? */
  dispatchState?: DispatchState;
  /** Non-terminal phase when the controller accepted but has not finished. */
  phase?: NonterminalPhase;
  terminalOutcome?: TerminalOutcome;
  actualConsumption?: ActualConsumptionV1;
  operationId?: string;
}

/**
 * An industrial action definition that compiles to an edge
 * `EdgeActionDefinition` via {@link toEdgeActionDefinition}.
 */
export interface IndustrialActionDefinition<TResult = unknown> {
  kind: string;
  description: string;
  /** Monotonic definition version (default 1; RFC-011 §4.5). */
  version?: number;
  /** Parameter + context schema, validated before authorization. */
  schema: ActionSchema;
  /** Runtime capability the action requires (support check, not authorization). */
  capability: EdgeCapability;
  /** Effect class — device writes are `'write'`. */
  effect: EdgeActionEffect;
  /** Pre-execution guardrails evaluated before authorization. */
  guardrails?: Condition[];
  /** Field protocol (error classification / wire units; RFC-011 §4.7). */
  protocol?: ResourceProtocol;
  /** Device error taxonomy for retry/safety classification (RFC-011 §4.7). */
  errorTaxonomy?: DeviceErrorTaxonomy;
  /** Timeout / retry / rollback / failure-mode policy. */
  policy?: ExecutionPolicy;
  /** Command the resource's safe state (required for `fail-safe`). */
  safeState?: (op: PreparedDeviceOp) => Promise<EdgeOperationResult>;
  /** Fallback/redundant path used by `fail-operational`. */
  fallback?: (op: PreparedDeviceOp) => Promise<EdgeOperationResult<TResult>>;
  /** Build the real device operation from validated inputs. Must be deterministic for identical inputs. */
  prepare(params: Record<string, unknown>, context: Record<string, unknown>): Promise<DeviceOpBase>;
  /**
   * Deterministic canonical form of the prepared command (RFC-022 §5.1).
   * Defaults to the command object. Adapters with maps, floats or ordering must
   * override this so the same logical command hashes identically.
   */
  canonicalizeCommand?(command: unknown): unknown;
  /** Canonical safety facts derived from the PREPARED operation. */
  deriveEffects(op: PreparedDeviceOp): StepEffects;
  /** Actuate the device through the edge port. */
  actuate(op: PreparedDeviceOp): Promise<EdgeOperationResult<TResult>>;
  /** Asynchronous controller/device semantics (RFC-022 §5.5). */
  async?: AsyncOperationSupport<TResult>;
}

export interface ToEdgeActionOptions {
  /** Injectable clock (defaults to `Date.now`). */
  now?: () => number;
  /** Durable operation store enabling at-most-once actuation (RFC-010 §6.6). */
  operationStore?: DeviceOperationStore;
  /** Unit registry for quantity validation (RFC-011 §4.1). Defaults to the built-in units. */
  units?: UnitRegistry;
  /** Interlocks evaluated before authorization (RFC-011 §4.3). */
  interlocks?: InterlockRegistry;
  /** Resolve the target resource so resource-scoped interlocks apply. */
  resolveResourceId?: (params: Record<string, unknown>, context: Record<string, unknown>) => ResourceId | undefined;
  /** Expected definition version/schema hash; a mismatch fails closed (RFC-011 §4.5). */
  expectedVersion?: number;
  expectedSchemaHash?: string;
  /** Lifecycle event stream (RFC-011 §4.6). */
  events?: ActionEventSink;
  /** Maintenance windows + rate limit (RFC-011 §4.8). */
  schedule?: ActionSchedule;
  /** Durable rate limiter (required when `schedule.rateLimit` is set). */
  rateLimiter?: RateLimiter;
  /** Approval registry (RFC-011 §4.9). */
  approvals?: ApprovalRegistry;
  /** Require an approved request bound to this action's commitment. */
  requireApproval?: boolean;
}

/** Effective failure mode: explicit, else `fail-silent` for reads. */
function effectiveFailureMode(def: IndustrialActionDefinition): FailureMode | undefined {
  return def.policy?.failureMode ?? (def.effect === 'read' ? 'fail-silent' : undefined);
}

/**
 * Recompute the prepared-command digest immediately before actuation. This
 * catches mutation of the prepared object or a definition/config change between
 * authorization and dispatch, so the executed command still matches the
 * commitment that was approved.
 */
function assertPreparedBinding(def: IndustrialActionDefinition, op: PreparedDeviceOp): void {
  const command = def.canonicalizeCommand ? def.canonicalizeCommand(op.command) : op.command;
  const expected = computePreparedCommandHash({
    ...(op.resourceId !== undefined ? { resourceId: op.resourceId } : {}),
    ...(def.protocol !== undefined ? { protocol: def.protocol } : {}),
    definitionVersion: op.definitionVersion,
    schemaHash: op.schemaHash,
    command,
  });
  if (expected !== op.preparedCommandHash) {
    throw new ActionCommitmentError('prepared command no longer matches its commitment');
  }
}

/** Compile an industrial definition into an edge action definition. */
export function toEdgeActionDefinition<TResult = unknown>(
  def: IndustrialActionDefinition<TResult>,
  options: ToEdgeActionOptions = {},
): EdgeActionDefinition {
  const now = options.now ?? (() => Date.now());
  const store = options.operationStore;
  const units = options.units ?? defaultUnitRegistry();
  const events = options.events;

  // Version binding (RFC-011 §4.5): fail closed when the resolved definition no
  // longer matches the version/hash a proposal was bound to.
  const version = definitionVersion(def);
  const schemaHash = computeSchemaHash(def.schema);
  if (options.expectedVersion !== undefined && options.expectedVersion !== version) {
    throw new ActionDefinitionError(
      `definition '${def.kind}' version ${version} does not match expected ${options.expectedVersion}`,
    );
  }
  if (options.expectedSchemaHash !== undefined && options.expectedSchemaHash !== schemaHash) {
    throw new ActionDefinitionError(
      `definition '${def.kind}' schema hash does not match the expected schema`,
    );
  }

  // Registration-time validation (RFC-011 §4.11): writes must declare how they
  // fail; `fail-safe` must be able to command a safe state.
  const mode = effectiveFailureMode(def);
  if (def.effect === 'write' && mode === undefined) {
    throw new ActionDefinitionError(
      `write action '${def.kind}' must declare policy.failureMode`,
    );
  }
  if (mode === 'fail-safe' && !def.safeState) {
    throw new ActionDefinitionError(
      `action '${def.kind}' uses fail-safe but declares no safeState`,
    );
  }

  return {
    capability: def.capability,
    effect: def.effect,
    executionMode: def.async ? 'asynchronous' : 'synchronous',

    async prepare(input: EdgeActionInput): Promise<PreparedDeviceOp> {
      const params = (input.payload ?? {}) as Record<string, unknown>;
      const context = (input.context ?? {}) as Record<string, unknown>;

      // Temporal deadline (RFC-010 §6.8): evaluated against the adapter clock.
      if (input.deadlineAt !== undefined && now() > input.deadlineAt) {
        throw new ActionValidationError('action deadline has passed');
      }

      assertValidParameters(def.schema, params, units);
      assertValidContext(def.schema, context, now());
      await events?.emit({ type: 'validated', at: now(), detail: { kind: def.kind }, ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}) });

      const guard = evaluateConditions(def.guardrails ?? [], params, context);
      if (!guard.passed) {
        const reason = guard.failed.map((f) => f.reason).join('; ');
        throw new ActionConditionError(`guardrails failed: ${reason}`);
      }
      await events?.emit({ type: 'guardrails_passed', at: now(), detail: { kind: def.kind }, ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}) });

      const resourceId = options.resolveResourceId?.(params, context);

      // Interlocks (RFC-011 §4.3): fail closed before authorization/actuation.
      if (options.interlocks) {
        const failures = await options.interlocks.evaluate({
          parameters: params,
          context,
          now: now(),
          ...(resourceId !== undefined ? { resourceId } : {}),
        });
        if (failures.length > 0) {
          throw new ActionInterlockError(
            `interlocks failed: ${failures.map((f) => `${f.interlockId}: ${f.reason}`).join('; ')}`,
            failures.map((f) => ({ interlockId: f.interlockId, reason: f.reason })),
          );
        }
      }
      await events?.emit({ type: 'interlocks_passed', at: now(), detail: { kind: def.kind }, ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}) });

      // Scheduling (RFC-011 §4.8): maintenance windows + rate limit.
      if (options.schedule?.windows && !isWithinWindows(options.schedule.windows, now()).allowed) {
        throw new ActionScheduleError('outside a permitted maintenance window');
      }
      if (options.schedule?.rateLimit) {
        if (!options.rateLimiter) {
          throw new ActionScheduleError('schedule.rateLimit requires a rateLimiter');
        }
        const key = resourceId !== undefined ? resourceIdKey(resourceId) : def.kind;
        const rate = await options.rateLimiter.consume(key, options.schedule.rateLimit);
        if (!rate.allowed) {
          throw new ActionScheduleError(`rate limit exceeded; resets at ${rate.resetAt}`);
        }
      }

      // Prepare before commitment/approval so the authorized digest covers the
      // actual resolved command, not only the caller's inputs (RFC-022 §5.2).
      const base = await def.prepare(params, context);
      const canonicalCommand = def.canonicalizeCommand
        ? def.canonicalizeCommand(base.command)
        : base.command;
      const preparedCommandHash = computePreparedCommandHash({
        ...(base.resourceId !== undefined ? { resourceId: base.resourceId } : {}),
        ...(def.protocol !== undefined ? { protocol: def.protocol } : {}),
        definitionVersion: version,
        schemaHash,
        command: canonicalCommand,
      });

      const commitmentHash = computeCommitmentHash({
        kind: def.kind,
        parameters: params,
        context,
        ...(input.mandateProofId !== undefined ? { mandateProofId: input.mandateProofId } : {}),
        preparedCommandHash,
      });

      // Approvals (RFC-011 §4.9, RFC-022 §5.2): the approval must name the
      // commitment that includes the prepared command.
      if (options.requireApproval) {
        if (input.approvalId === undefined) {
          throw new ActionApprovalError('an approval is required for this action');
        }
        const validation = await options.approvals?.validate(input.approvalId, commitmentHash);
        if (!validation?.valid) {
          throw new ActionApprovalError(validation?.reason ?? 'approval is not valid');
        }
      }

      const operationId = computeOperationId(commitmentHash, base.resourceId);

      return {
        ...base,
        kind: def.kind,
        definitionVersion: version,
        schemaHash,
        preparedCommandHash,
        parameters: params,
        context,
        commitmentHash,
        operationId,
        ...(input.mandateProofId !== undefined ? { mandateProofId: input.mandateProofId } : {}),
        ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}),
        ...(input.decisionRef !== undefined ? { semanticDecisionId: input.decisionRef.receiptId } : {}),
      };
    },

    deriveEffects(prepared: unknown): StepEffects {
      return def.deriveEffects(prepared as PreparedDeviceOp);
    },

    async execute(prepared: unknown, context?: EdgeExecutionContext): Promise<IndustrialExecutionResult> {
      const op = prepared as PreparedDeviceOp;
      assertPreparedBinding(def, op);
      const startedAt = now();
      const reservationId = context?.reservationId;

      const run = async (): Promise<IndustrialExecutionResult> => {
        const base = { operationId: op.operationId, ...(op.proposalId !== undefined ? { proposalId: op.proposalId } : {}) };
        await events?.emit({ type: 'actuation_started', at: now(), ...base });
        const result = await runWithPolicy(def, op);
        await events?.emit({
          type: result.outcome === 'confirmed' ? 'actuation_succeeded' : 'actuation_failed',
          at: now(),
          outcome: result.outcome,
          attempts: result.attempts,
          ...base,
        });
        await events?.emit({ type: 'settled', at: now(), outcome: result.outcome, ...base });
        return result;
      };

      if (!store) {
        const result = await run();
        return { ...result, receipt: createIndustrialReceipt(op, result, { startedAt, completedAt: now(), ...(op.semanticDecisionId !== undefined ? { semanticDecisionId: op.semanticDecisionId } : {}) }) };
      }

      const claim = await store.claimOperation(op.operationId, op.proposalId, now(), reservationId);
      if (!claim.claimed) {
        const existing = resolveExisting(def, claim.record, reservationId);
        return { ...existing, receipt: createIndustrialReceipt(op, existing, { startedAt, completedAt: now(), ...(op.semanticDecisionId !== undefined ? { semanticDecisionId: op.semanticDecisionId } : {}) }) };
      }

      const result = await run();
      const next: DeviceOperationRecord = {
        operationId: op.operationId,
        ...(op.proposalId !== undefined ? { proposalId: op.proposalId } : {}),
        ...(reservationId !== undefined ? { reservationId } : {}),
        status: result.outcome,
        attempts: result.attempts,
        outcome: result.outcome,
        updatedAt: now(),
        preparedCommandHash: op.preparedCommandHash,
        ...(result.data !== undefined ? { result: result.data } : {}),
      };
      const transitioned = await store.transitionOperation(next);
      if (!transitioned) {
        const latest = await store.getOperation(op.operationId);
        if (latest) {
          const existing = resolveExisting(def, latest, reservationId);
          return {
            ...existing,
            receipt: createIndustrialReceipt(op, existing, {
              startedAt,
              completedAt: now(),
              ...(op.semanticDecisionId !== undefined ? { semanticDecisionId: op.semanticDecisionId } : {}),
            }),
          };
        }
        throw new ActionCommitmentError(
          `durable operation ${op.operationId} transition was rejected`,
        );
      }
      return { ...result, receipt: createIndustrialReceipt(op, result, { startedAt, completedAt: now(), ...(op.semanticDecisionId !== undefined ? { semanticDecisionId: op.semanticDecisionId } : {}) }) };
    },
  };
}

/** Serve a result from an existing durable record (idempotent dedup). */
function resolveExisting<TResult>(
  def: IndustrialActionDefinition<TResult>,
  record: DeviceOperationRecord,
  callerReservationId?: string,
): IndustrialExecutionResult<TResult> {
  const mode = effectiveFailureMode(def) ?? 'abort';
  // RFC-022-A §3.2 / RFC-010 §6.6: a durable operation is owned by the
  // reservation that claimed it. A different reservation retrying the same
  // operation is not a new attempt; report it as a proven non-dispatch so the
  // runtime releases the duplicate reservation instead of holding it.
  if (
    callerReservationId !== undefined
    && record.reservationId !== undefined
    && record.reservationId !== callerReservationId
  ) {
    return {
      ok: false,
      error: `operation ${record.operationId} is already owned by reservation ${record.reservationId}`,
      errorCode: 'OPERATION_DUPLICATE',
      outcome: 'aborted',
      failureMode: mode,
      attempts: record.attempts,
      deduplicated: true,
      dispatchState: 'not-dispatched',
      terminalOutcome: 'aborted',
      operationId: record.operationId,
    };
  }
  // SIM-6: a legacy record without recorded ownership must not silently become
  // owned by whichever reservation happens to re-submit the operation. Refuse
  // as a proven non-dispatch so the caller's reservation is released and the
  // record requires explicit host reconciliation.
  if (callerReservationId !== undefined && record.reservationId === undefined) {
    return {
      ok: false,
      error: `operation ${record.operationId} has no recorded owner; explicit reconciliation is required`,
      errorCode: 'OPERATION_UNOWNED',
      outcome: 'aborted',
      failureMode: mode,
      attempts: record.attempts,
      deduplicated: true,
      dispatchState: 'not-dispatched',
      terminalOutcome: 'aborted',
      operationId: record.operationId,
    };
  }
  if (
    record.status === 'accepted'
    || record.status === 'running'
    || record.status === 'reconciling'
    || record.status === 'unknown'
  ) {
    const phase = record.status === 'unknown'
      ? 'reconciling'
      : record.status;
    return {
      ok: false,
      error: 'operation is not terminal; reconcile it before treating it as complete',
      errorCode: 'OPERATION_PENDING',
      outcome: record.status,
      failureMode: mode,
      attempts: record.attempts,
      deduplicated: true,
      dispatchState: record.status === 'unknown' ? 'unknown' : 'dispatched',
      phase,
      ...(record.status === 'unknown' ? { terminalOutcome: 'unknown' as const } : {}),
      operationId: record.operationId,
    };
  }
  if (record.status === 'in-flight') {
    const onInFlight = def.policy?.onInFlight ?? 'fail';
    return {
      ok: false,
      error: 'operation already in flight',
      errorCode: 'OPERATION_IN_FLIGHT',
      outcome: onInFlight === 'return-existing' ? 'unknown' : 'aborted',
      failureMode: mode,
      attempts: record.attempts,
      deduplicated: true,
      dispatchState: 'unknown',
      operationId: record.operationId,
    };
  }
  return {
    ok: record.status === 'confirmed',
    ...(record.result !== undefined ? { data: record.result as TResult } : {}),
    outcome: record.outcome ?? (record.status as ActionOutcome),
    failureMode: mode,
    attempts: record.attempts,
    deduplicated: true,
    dispatchState: 'dispatched',
    terminalOutcome: record.status === 'confirmed'
      ? 'confirmed'
      : record.status === 'aborted' ? 'aborted' : 'failed',
    operationId: record.operationId,
  };
}

/**
 * Run an industrial definition's actuation under its execution policy.
 * Exported for direct use in tests and by adapters that own their own runtime.
 */
export async function runWithPolicy<TResult = unknown>(
  def: IndustrialActionDefinition<TResult>,
  op: PreparedDeviceOp,
): Promise<IndustrialExecutionResult<TResult>> {
  assertPreparedBinding(def, op);
  const policy = def.policy ?? {};
  const mode = effectiveFailureMode(def) ?? 'abort';
  const maxAttempts = Math.max(1, policy.maxAttempts ?? 1);
  const timeoutMs = policy.timeoutMs ?? 30_000;
  const retryable = policy.retryable ?? buildRetryable(def);

  let attempts = 0;
  let last: EdgeOperationResult<TResult> = {
    ok: false,
    error: 'actuation was not attempted',
    errorCode: 'NOT_ATTEMPTED',
  };

  while (attempts < maxAttempts) {
    attempts += 1;
    last = await withTimeout(() => def.actuate(op), timeoutMs);
    if (last.ok) {
      // RFC-022 §5.5: an accepted command is not a completed physical effect.
      const accepted = def.async?.confirmation === 'accepted';
      return {
        ...last,
        outcome: accepted ? 'accepted' : 'confirmed',
        failureMode: mode,
        attempts,
        dispatchState: 'dispatched',
        ...(accepted
          ? { phase: 'accepted' as const }
          : { terminalOutcome: 'confirmed' as const }),
        operationId: op.operationId,
      };
    }
    if (attempts >= maxAttempts || !retryable(toActionError(last))) break;
    if (policy.backoffMs) await sleep(policy.backoffMs * attempts);
  }

  const error = toActionError(last);

  if (policy.rollback) {
    try {
      await policy.rollback(op, error);
    } catch {
      // Rollback failures are surfaced by the caller's event/receipt layer.
    }
  }

  // Safety-class errors never retry and require a safe state (RFC-011 §4.7/§4.11).
  const classification = def.errorTaxonomy?.classify(def.protocol, error.code);
  if (classification?.class === 'safety') {
    return applySafetyStop(def, op, error, mode, attempts);
  }

  return applyFailureMode(def, op, mode, error, attempts);
}

/** A taxonomy-aware retry predicate, or the transport-default one. */
function buildRetryable<TResult>(def: IndustrialActionDefinition<TResult>): (error: ActionError) => boolean {
  const taxonomy = def.errorTaxonomy;
  if (!taxonomy) return defaultRetryable;
  return (error) => taxonomy.classify(def.protocol, error.code).retryable;
}

async function applySafetyStop<TResult>(
  def: IndustrialActionDefinition<TResult>,
  op: PreparedDeviceOp,
  error: ActionError,
  mode: FailureMode,
  attempts: number,
): Promise<IndustrialExecutionResult<TResult>> {
  let applied = false;
  if (def.safeState) {
    try {
      await def.safeState(op);
      applied = true;
    } catch {
      // Safe-state command failed — require operator reset.
    }
  }
  return {
    ok: false,
    error: error.message,
    errorCode: error.code,
    outcome: applied ? 'safe-stated' : 'requires-reset',
    failureMode: mode,
    attempts,
    safeStateApplied: applied,
    dispatchState: def.async ? 'unknown' : 'not-dispatched',
    terminalOutcome: 'failed',
    operationId: op.operationId,
  };
}

async function applyFailureMode<TResult>(
  def: IndustrialActionDefinition<TResult>,
  op: PreparedDeviceOp,
  mode: FailureMode,
  error: ActionError,
  attempts: number,
): Promise<IndustrialExecutionResult<TResult>> {
  const failure = (outcome: ActionOutcome): IndustrialExecutionResult<TResult> => ({
    ok: false,
    error: error.message,
    errorCode: error.code,
    outcome,
    failureMode: mode,
    attempts,
    dispatchState: def.async ? 'unknown' : 'not-dispatched',
    terminalOutcome: outcome === 'aborted' ? 'aborted' : 'failed',
    operationId: op.operationId,
  });

  switch (mode) {
    case 'abort':
      return failure('aborted');
    case 'fail-silent':
      return failure('suppressed');
    case 'fail-closed':
      return failure('requires-reset');
    case 'fail-safe': {
      let applied = false;
      if (def.safeState) {
        try {
          await def.safeState(op);
          applied = true;
        } catch {
          // Safe-state command failed — surface as failed, not safe-stated.
        }
      }
      return { ...failure(applied ? 'safe-stated' : 'failed'), safeStateApplied: applied };
    }
    case 'fail-operational': {
      if (def.fallback) {
        const result = await def.fallback(op);
        return {
          ...result,
          outcome: result.ok ? 'confirmed' : 'failed',
          failureMode: mode,
          attempts,
          dispatchState: 'dispatched',
          terminalOutcome: result.ok ? 'confirmed' : 'failed',
          operationId: op.operationId,
        };
      }
      return failure('failed');
    }
  }
}

function defaultRetryable(error: ActionError): boolean {
  return (
    error.code === 'EXECUTION_TIMEOUT' ||
    error.code === 'TRANSPORT_ERROR' ||
    error.code === 'ECONNRESET'
  );
}

function toActionError(result: EdgeOperationResult<unknown>): ActionError {
  return {
    code: result.errorCode ?? 'EXECUTION_FAILED',
    message: result.error ?? 'execution returned failure',
  };
}

async function withTimeout<TResult>(
  fn: () => Promise<EdgeOperationResult<TResult>>,
  timeoutMs: number,
): Promise<EdgeOperationResult<TResult>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<EdgeOperationResult<TResult>>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              ok: false,
              error: `actuation timed out after ${timeoutMs}ms`,
              errorCode: 'EXECUTION_TIMEOUT',
            }),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
