/**
 * edge/action-registry.ts — Universal Edge action registry.
 *
 * Every agent-accessible operation is a canonical action with a definition:
 *
 *   resolve action
 *   → check runtime capability
 *   → prepare/simulate
 *   → derive actual effects
 *   → evaluate mandate and local bounds
 *   → reserve usage
 *   → execute through private port
 *   → commit or abort
 *
 * `prepare` builds the real operation (the wallet builds/simulates the tx
 * first). `deriveEffects` extracts the SECURITY FACTS from that prepared
 * operation — never from agent-supplied hints. `execute` runs the prepared
 * operation through the private port.
 *
 * Some activities are ungrantable: the agent can never receive direct access
 * to seed export, private keys, raw signing, key-lease reserve/commit/burn,
 * policy replacement, raw port handles, or identity-root rotation.
 */

import type { EdgeCapability } from './capabilities.js';
import type { EdgeOperationResult } from './types.js';
import type {
  ActualConsumptionV1,
  DispatchState,
  NonterminalPhase,
  StepEffects,
  TerminalOutcome,
} from '@totemsdk/agent-policy';
import type { DecisionRefRecord } from '@totemsdk/decision';

export type EdgeActionEffect = 'read' | 'write' | 'sign' | 'spend' | 'publish' | 'admin';

export interface EdgeActionInput {
  action: string;
  subject: string;
  payload?: Record<string, unknown>;
  context?: Record<string, unknown>;
  /**
   * Authority mandate proof that authorizes this action (RFC-010 §6.4). Carried
   * through to `prepare` so an industrial definition can bind it into its
   * commitment; not itself an authorization decision.
   */
  mandateProofId?: string;
  /** Authorization decision id, when known (typically attached post-authorization). */
  decisionId?: string;
  /** Industrial proposal id, for durable operation records (RFC-010 §6.6). */
  proposalId?: string;
  /** Human approval id authorizing a guarded industrial action (RFC-011 §4.9). */
  approvalId?: string;
  /**
   * Absolute deadline (epoch ms) after which the action must not be prepared
   * (RFC-010 §6.8 temporal deadline). Evaluated against the adapter's clock.
   */
  deadlineAt?: number;
  /**
   * RFC-019 P1-3: a stable idempotency key. Retries that reuse it map to the
   * same step id + nonce, so the governed runtime cannot double-reserve or
   * double-pay the same logical operation (the duplicate nonce is rejected).
   */
  idempotencyKey?: string;
  /**
   * RFC-017: the semantic decision that motivated this action. Inert input
   * context — never a capability, never fed to effect derivation, and never a
   * substitute for preparation, policy or authority.
   */
  decisionRef?: DecisionRefRecord;
}

/**
 * The governed execution result. `ok` says whether the request was handled;
 * `dispatchState`, `phase` and `terminalOutcome` say what happened to the
 * operation and therefore how the authorization reservation must be settled.
 */
export interface EdgeExecutionResult<T = unknown> extends EdgeOperationResult<T> {
  dispatchState?: DispatchState;
  phase?: NonterminalPhase;
  terminalOutcome?: TerminalOutcome;
  operationId?: string;
  settlementId?: string;
  actualConsumption?: ActualConsumptionV1;
}

/**
 * RFC-022 Amendment A §3.2 — runtime-provided, trusted execution context.
 *
 * Supplied by `AgentEdgeRuntime` after authorization and reservation; never
 * taken from agent-supplied input. Definitions use `reservationId` to bind
 * durable operation identity (RFC-010 §6.6) to the reservation that owns it.
 */
export interface EdgeExecutionContext {
  readonly action: string;
  readonly runId: string;
  readonly reservationId: string;
  readonly stepId: string;
  readonly preparedCommandDigest: string;
}

export interface EdgeActionDefinition {
  /** Runtime capability the action requires (support check, not authorization). */
  capability: EdgeCapability;
  /** Effect class — used for capability gating and audit. */
  effect: EdgeActionEffect;
  /**
   * Declares whether the action may return a non-terminal result. Legacy
   * definitions default to synchronous; async definitions MUST opt in so a
   * missing lifecycle field fails closed rather than aborting an accepted job.
   */
  executionMode?: 'synchronous' | 'asynchronous';
  /** Build the real operation from the request (wallet builds/simulates first). */
  prepare(input: EdgeActionInput): unknown | Promise<unknown>;
  /** Extract canonical security facts from the PREPARED operation. */
  deriveEffects(prepared: unknown): StepEffects;
  /**
   * Execute the prepared operation through the private port. The runtime
   * always supplies `context` after reservation; direct callers may omit it.
   */
  execute(prepared: unknown, context?: EdgeExecutionContext): Promise<EdgeExecutionResult>;
  /**
   * RFC-019 P1: classify an execution failure. Return `'definitely-not-executed'`
   * only when the operation provably did not take effect (the reservation may be
   * released — this is the default for non-dispatching port actions); return
   * `'unknown'` for ambiguous post-dispatch outcomes, where the reservation is
   * held for reconciliation rather than released.
   */
  classifyFailure?(error: unknown, prepared: unknown): 'definitely-not-executed' | 'unknown';
  /**
   * RFC-022 Amendment A: classify a returned failure. This runs for `ok:false`
   * results as well as throws; it cannot override explicit dispatch evidence.
   */
  classifyResult?(result: EdgeExecutionResult, prepared: unknown): 'definitely-not-executed' | 'unknown' | undefined;
}

export interface EdgeActionRegistry {
  register(def: EdgeActionDefinition, action: string | string[]): void;
  resolve(action: string): EdgeActionDefinition | undefined;
  isUngrantable(action: string): boolean;
  listActions(): string[];
}

/**
 * Activities the agent must never invoke directly. Key-lease operations remain
 * internal consequences of an authorized signing action, not agent-callable
 * actions. Identity-root rotation is routed through a dedicated governance flow.
 */
export const UNGRANTABLE_ACTIONS: readonly string[] = [
  'wallet:seed-export',
  'wallet:private-key',
  'wallet:session-seed',
  'signing:raw',
  'keylease:reserve',
  'keylease:commit',
  'keylease:burn',
  'policy:replace',
  'port:raw',
  'identity:root-rotate',
];

export function isUngrantableAction(action: string): boolean {
  return UNGRANTABLE_ACTIONS.some((a) => action === a || action.startsWith(`${a}:`));
}

export function createEdgeActionRegistry(): EdgeActionRegistry {
  const exact = new Map<string, EdgeActionDefinition>();
  const prefixes = new Map<string, EdgeActionDefinition>();

  function register(def: EdgeActionDefinition, action: string | string[]): void {
    const actions = Array.isArray(action) ? action : [action];
    for (const a of actions) {
      if (isUngrantableAction(a)) {
        throw new Error(`action '${a}' is ungrantable and cannot be registered`);
      }
      if (a.endsWith(':*')) {
        prefixes.set(a.slice(0, -1), def);
      } else {
        exact.set(a, def);
      }
    }
  }

  function resolve(action: string): EdgeActionDefinition | undefined {
    const exactDef = exact.get(action);
    if (exactDef) return exactDef;
    for (const [prefix, def] of prefixes) {
      if (action.startsWith(prefix)) return def;
    }
    return undefined;
  }

  return {
    register,
    resolve,
    isUngrantable: isUngrantableAction,
    listActions: () => [...exact.keys(), ...[...prefixes.keys()].map((p) => `${p}*`)],
  };
}
