/**
 * BACnet Sensor Bridge — maps BACnet COV notifications to Edge proof inputs.
 */

import type { EdgeRuntime } from '@totemsdk/edge';
import type { BacnetTransportPort } from './transport.js';
import type { BacnetGateway } from './gateway.js';

export interface BacnetSensorBinding {
  sensorId: string;
  deviceId: number;
  objectType: string;
  objectInstance: number;
  propertyId: number;
  intervalMs: number;
  dataType?: string;
  unit?: string;
}

export interface BacnetSensorBridgeConfig {
  runtime: EdgeRuntime;
  transport: BacnetTransportPort;
  gateway?: BacnetGateway;
  bindings: BacnetSensorBinding[];
}

export interface BacnetSensorBridge {
  start(): Promise<void>;
  stop(): Promise<void>;
  poll(): Promise<void>;
}

export function createBacnetSensorBridge(config: BacnetSensorBridgeConfig): BacnetSensorBridge {
  const timers = new Set<ReturnType<typeof setInterval>>();
  let running = false;
  let lifecycle = 0;
  let startPromise: Promise<void> | null = null;

  async function pollBinding(binding: BacnetSensorBinding, generation = lifecycle): Promise<void> {
    if (generation !== lifecycle) return;
    try {
      const value = await config.transport.readProperty(binding.deviceId, binding.objectType, binding.objectInstance, binding.propertyId);
      // A stop (or restart) while the read was in flight invalidates this poll.
      if (generation !== lifecycle) return;
      if (config.runtime.ports.proof) {
        await config.runtime.ports.proof.createProof({
          subject: `sensor:${binding.sensorId}`,
          claims: [{
            sensorId: binding.sensorId,
            deviceId: binding.deviceId,
            objectType: binding.objectType,
            objectInstance: binding.objectInstance,
            propertyId: binding.propertyId,
            value: value.value,
            dataType: binding.dataType ?? value.dataType,
            unit: binding.unit,
            timestamp: Date.now(),
          }],
        }).catch(() => {});
      }
    } catch { /* non-fatal */ }
  }

  function start(): Promise<void> {
    if (running) return Promise.resolve();
    if (startPromise) return startPromise;
    const generation = lifecycle;
    const pending = Promise.resolve().then(async () => {
      try {
        for (const b of config.bindings) {
          if (generation !== lifecycle) return;
          await pollBinding(b, generation);
          if (generation !== lifecycle) return;
          const timer = setInterval(() => {
            if (generation === lifecycle) void pollBinding(b, generation);
          }, b.intervalMs);
          timers.add(timer);
        }
        if (generation === lifecycle) running = true;
      } finally {
        if (startPromise === pending) startPromise = null;
      }
    });
    startPromise = pending;
    return pending;
  }

  async function stop(): Promise<void> {
    lifecycle += 1;
    startPromise = null;
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    running = false;
  }

  async function poll(): Promise<void> {
    const generation = lifecycle;
    for (const b of config.bindings) {
      if (generation !== lifecycle) return;
      await pollBinding(b, generation);
    }
  }

  return { start, stop, poll };
}
