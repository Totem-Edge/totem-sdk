/**
 * Discrete-event M/M/c queue over virtual time.
 *
 * This is the "world simulation" half of the experiment. It is intentionally
 * tiny: an event heap, c identical servers and a FIFO queue. It is NOT an SDK
 * capability and it does not model Totem semantics — Totem semantics are
 * exercised for real in `settlement/`.
 *
 * Design constraints that matter for reproducibility:
 *   - virtual time only; no wall clock, no timers, no I/O;
 *   - stable event order: heap key is (time, sequence);
 *   - separate random streams for arrivals and service;
 *   - all arithmetic is IEEE double with fixed operation order.
 */

import { exponential, openStream } from './rng.mjs';

/** Binary min-heap keyed by (t, seq). */
function heapPush(heap, item) {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (before(heap[i], heap[parent])) {
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    } else break;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && before(heap[left], heap[smallest])) smallest = left;
      if (right < heap.length && before(heap[right], heap[smallest])) smallest = right;
      if (smallest === i) break;
      [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
      i = smallest;
    }
  }
  return top;
}

function before(a, b) {
  return a.t < b.t || (a.t === b.t && a.seq < b.seq);
}

/**
 * Run one replication.
 *
 * @param {object} opts
 * @param {number} opts.c          servers
 * @param {number} opts.lambda     arrival rate (per unit time)
 * @param {number} opts.mu         service rate per server (per unit time)
 * @param {number} opts.horizon    stop accepting new arrivals after this time
 * @param {number} [opts.warmup]   discard arrivals before this time (steady state)
 * @param {number|string} opts.masterSeed
 * @param {number} [opts.replication] replication index (part of the stream labels)
 * @returns {{kept:number, waits:number[], meanWait:number, completed:number, endTime:number}}
 */
export function simulateMmc({
  c,
  lambda,
  mu,
  horizon,
  warmup = 0,
  masterSeed,
  replication = 0,
}) {
  if (!Number.isInteger(c) || c < 1) throw new Error('simulateMmc: c must be a positive integer');
  if (!(lambda > 0) || !(mu > 0)) throw new Error('simulateMmc: lambda and mu must be positive');
  if (!(horizon > 0)) throw new Error('simulateMmc: horizon must be positive');

  const arrivalStream = openStream(masterSeed, `rep:${replication}:arrivals`);
  const serviceStream = openStream(masterSeed, `rep:${replication}:service`);

  const heap = [];
  let seq = 0;
  const schedule = (t, type, payload) => heapPush(heap, { t, seq: seq++, type, payload });

  // First arrival, then subsequent arrivals are scheduled on arrival so the
  // arrival process consumes exactly one draw per customer in time order.
  schedule(exponential(arrivalStream, lambda), 'arrival', { id: 0 });

  const free = { count: c };
  const queue = []; // { id, arrivalTime }
  const waits = [];
  let completed = 0;
  let nextArrivalId = 1;
  let lastTime = 0;

  while (heap.length > 0) {
    const event = heapPop(heap);
    const t = event.t;
    lastTime = t;

    if (event.type === 'arrival') {
      const id = event.payload.id;
      if (t <= horizon) {
        schedule(t + exponential(arrivalStream, lambda), 'arrival', { id: nextArrivalId++ });
      }
      if (t > horizon) continue; // stop growing the workload after the horizon

      if (free.count > 0) {
        free.count -= 1;
        if (t >= warmup) waits.push(0);
        schedule(t + exponential(serviceStream, mu), 'completion', { id });
      } else {
        queue.push({ id, arrivalTime: t });
      }
      continue;
    }

    // completion
    completed += 1;
    free.count += 1;
    if (queue.length > 0) {
      const next = queue.shift();
      free.count -= 1;
      const wait = t - next.arrivalTime;
      if (next.arrivalTime >= warmup) waits.push(wait);
      // Admission and its service draw happen in completion order, which is
      // deterministic under (t, seq).
      schedule(t + exponential(serviceStream, mu), 'completion', { id: next.id });
    }
  }

  const total = waits.reduce((acc, w) => acc + w, 0);
  return {
    kept: waits.length,
    waits,
    meanWait: waits.length > 0 ? total / waits.length : 0,
    completed,
    endTime: lastTime,
  };
}
