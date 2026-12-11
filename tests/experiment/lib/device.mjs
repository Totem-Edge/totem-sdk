/**
 * Controlled synthetic environment for the governed-action experiment.
 *
 * This is the only fabricated component. It models an actuation channel —
 * a device, a controller, a worker pool — as observed by a caller that cannot
 * see inside it. Every observation it offers is one a real provider could
 * offer, and nothing it returns depends on Totem's settlement rules.
 *
 * Delays are *virtual*: `advance(ms)` moves a clock, nothing sleeps. A test
 * therefore costs nothing in wall time and is bit-for-bit reproducible.
 */

import { openStream } from './rng.mjs';

/** Uniform sample in [min, max). */
function uniform(stream, min, max) {
  return min + stream.next() * (max - min);
}

export const OUTCOME = {
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
  REFUSED: 'refused',
};

/**
 * @param {object} opts
 * @param {number|string} opts.masterSeed
 * @param {number} [opts.replication]
 * @param {number} [opts.capacity]          concurrent operations (default 1)
 * @param {{min:number,max:number}} [opts.serviceMs]
 */
export function createActuationChannel({
  masterSeed,
  replication = 0,
  capacity = 1,
  serviceMs = { min: 100, max: 900 },
}) {
  const latency = openStream(masterSeed, `rep:${replication}:channel:latency`);

  let clock = 0;
  let workerFreeAt = 0;
  const operations = new Map();
  const byCommand = new Map(); // preparedCommandHash -> operationId (idempotent provider)
  const order = [];

  const stats = {
    submitted: 0,
    accepted: 0,
    duplicates: 0,
    refused: 0,
    peakConcurrent: 0,
  };

  function runningCount(t) {
    let n = 0;
    for (const op of operations.values()) {
      if (op.acceptedAt <= t && (op.completesAt === undefined || op.completesAt > t) && op.terminal === undefined) n += 1;
    }
    return n;
  }

  /**
   * Submit a command. The provider deduplicates on the prepared-command hash,
   * exactly as a correct device would after an uncertain ACK.
   */
  function submit({ operationId, preparedCommandHash, plan }) {
    stats.submitted += 1;

    const existing = byCommand.get(preparedCommandHash);
    if (existing !== undefined) {
      stats.duplicates += 1;
      const op = operations.get(existing);
      return { accepted: true, duplicate: true, operationId: existing, status: op.terminal ?? 'running' };
    }

    if (plan.outcome === OUTCOME.REFUSED) {
      stats.refused += 1;
      return { accepted: false, duplicate: false, operationId };
    }

    const startAt = Math.max(clock, workerFreeAt);
    const service = uniform(latency, serviceMs.min, serviceMs.max);
    const completesAt = startAt + service;
    workerFreeAt = completesAt;

    const op = {
      operationId,
      preparedCommandHash,
      acceptedAt: clock,
      startAt,
      completesAt,
      serviceMs: service,
      plan,
      terminal: undefined,
    };
    operations.set(operationId, op);
    byCommand.set(preparedCommandHash, operationId);
    order.push(operationId);

    stats.accepted += 1;
    stats.peakConcurrent = Math.max(stats.peakConcurrent, runningCount(clock));
    return { accepted: true, duplicate: false, operationId };
  }

  /** Move virtual time forward, completing work that is due. */
  function advance(ms) {
    clock += ms;
    for (const op of operations.values()) {
      if (op.terminal !== undefined) continue;
      if (op.completesAt !== undefined && op.completesAt <= clock) {
        op.terminal = op.plan.outcome === OUTCOME.UNKNOWN ? 'unknown' : op.plan.outcome;
        op.terminalAt = op.completesAt;
      }
    }
    return clock;
  }

  /**
   * What the provider reports for an operation, including metered consumption.
   * `chargeFraction` is the share of the reservation actually consumed.
   */
  function poll(operationId) {
    const op = operations.get(operationId);
    if (!op) return { status: 'unknown', known: false };

    const status = op.terminal ?? (clock >= (op.startAt ?? Infinity) ? 'running' : 'queued');
    if (status === 'running' || status === 'queued') {
      return { status, known: true, operationId, progress: { fraction: 0 } };
    }
    if (status === 'unknown') {
      return { status: 'unknown', known: true, operationId, reason: 'provider lost the terminal event' };
    }

    const reserves = op.plan.reserved ?? { tokenId: '0x00', amount: '1000' };
    const fraction = op.plan.chargeFraction ?? (status === 'confirmed' ? 1 : 0);
    const amount = BigInt(reserves.amount) * BigInt(Math.round(fraction * 100)) / 100n;
    return {
      status,
      known: true,
      operationId,
      serviceMs: op.serviceMs,
      terminalAt: op.terminalAt,
      actual: {
        spends: amount > 0n ? [{ tokenId: reserves.tokenId, amount: amount.toString() }] : [],
        fees: [],
        consumedFraction: fraction,
      },
    };
  }

  return {
    submit,
    advance,
    poll,
    findByCommand: (preparedCommandHash) => byCommand.get(preparedCommandHash),
    now: () => clock,
    stats,
    operations,
    order,
  };
}
