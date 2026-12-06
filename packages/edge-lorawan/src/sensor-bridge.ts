/**
 * LoRaWAN Sensor Bridge — maps LoRaWAN uplink/downlink messages to Edge proof inputs.
 *
 * Two modes:
 *
 *  - **Gateway mode (preferred).** Subscribe to a `LorawanGateway`, which has
 *    already claimed each frame against the replay watermark. The sensor bridge
 *    is one of several consumers and never claims a frame itself (RFC-091 D23).
 *  - **Direct mode.** The caller gives only a transport. The bridge claims
 *    frames against its own replay store, resumes the watermark on start, and
 *    resets it only on a verified join. Do not also run a gateway against the
 *    same transport without giving the gateway to the bridge: both would claim
 *    and one consumer would silently lose every frame.
 */
import type { EdgeRuntime } from '@totemsdk/edge';
import type { LorawanTransportPort, LorawanMessage } from './transport.js';
import type { LorawanGateway } from './gateway.js';
import { createMemoryLorawanReplayStore } from './replay.js';
import type { LorawanReplayStore } from './replay.js';

export interface LorawanSensorBinding {
  sensorId: string;
  port: number;
  intervalMs: number;
  dataType?: string;
  unit?: string;
}

export interface LorawanSensorBridgeConfig {
  runtime: EdgeRuntime;
  /** Direct mode: the transport to subscribe to. Required unless `gateway`. */
  transport?: LorawanTransportPort;
  /** Preferred: observe frames already claimed by this gateway. */
  gateway?: LorawanGateway;
  bindings: LorawanSensorBinding[];
  /** Device address fallback before a join event (direct mode). */
  devAddr?: string;
  /** Shared durable replay guard (direct mode). */
  replayStore?: LorawanReplayStore;
}

export interface LorawanSensorBridge {
  start(): Promise<void>;
  stop(): Promise<void>;
  poll(): Promise<void>;
}

export function createLorawanSensorBridge(config: LorawanSensorBridgeConfig): LorawanSensorBridge {
  if (!config.gateway && !config.transport) {
    throw new Error('LoRaWAN sensor bridge requires a gateway or a transport');
  }
  let unsubDownlink: (() => void) | undefined;
  let unsubJoin: (() => void) | undefined;
  const replayStore = config.replayStore ?? createMemoryLorawanReplayStore();
  let currentDevAddr = config.devAddr;

  const observe = (msg: LorawanMessage, devAddr: string | undefined): void => {
    if (!devAddr) return;
    const binding = config.bindings.find(b => b.port === msg.port);
    if (binding && config.runtime.ports.proof) {
      config.runtime.ports.proof.createProof({
        subject: `sensor:${binding.sensorId}`,
        claims: [{ sensorId: binding.sensorId, devAddr, port: msg.port, payload: Array.from(msg.payload), confirmed: msg.confirmed, frameCounter: msg.frameCounter, snr: msg.snr, rssi: msg.rssi, dataType: binding.dataType ?? 'lorawan-uplink', unit: binding.unit, timestamp: msg.receivedAt }],
      }).catch(() => {});
    }
  };

  const handleDirectDownlink = async (msg: LorawanMessage): Promise<void> => {
    const devAddr = msg.devAddr ?? currentDevAddr;
    if (!devAddr) return;
    try {
      if (!await replayStore.claimFrame(devAddr, msg.frameCounter, Date.now())) return;
    } catch {
      return;
    }
    observe(msg, devAddr);
  };

  const handleDirectJoin = async (devAddr: string): Promise<void> => {
    currentDevAddr = devAddr;
    try { await replayStore.beginSession(devAddr, Date.now()); } catch { /* fail closed */ }
  };

  return {
    async start(): Promise<void> {
      if (config.gateway) {
        // Claimed upstream: subscribe and map, never claim again.
        unsubDownlink = config.gateway.onDownlink((msg) => {
          observe(msg, msg.devAddr ?? currentDevAddr);
        });
        unsubJoin = config.gateway.onJoin((devAddr) => { currentDevAddr = devAddr; });
        return;
      }
      const transport = config.transport as LorawanTransportPort;
      // Resume, never reset: only a verified join opens a new watermark.
      if (currentDevAddr) await replayStore.resumeSession(currentDevAddr, Date.now());
      unsubDownlink = transport.onDownlink((msg) => { void handleDirectDownlink(msg); });
      unsubJoin = transport.onJoin((devAddr) => { void handleDirectJoin(devAddr); });
    },

    async stop(): Promise<void> {
      unsubDownlink?.();
      unsubJoin?.();
      unsubDownlink = undefined;
      unsubJoin = undefined;
    },

    async poll(): Promise<void> {
      for (const b of config.bindings) {
        if (config.gateway) await config.gateway.sendConfirmed(b.port, new Uint8Array([0x00]));
        else await (config.transport as LorawanTransportPort).sendConfirmed(b.port, new Uint8Array([0x00]));
      }
    },
  };
}
