/**
 * ChirpStack (v4) MQTT transport for `LorawanTransportPort`.
 *
 * The network server owns the radio: this adapter subscribes to the device's
 * uplink/join/ack events and publishes downlink commands. It is deliberately a
 * port over an injected MQTT client, so the SDK does not depend on mqtt.js and
 * the mapping is testable without a broker (RFC-091 D22).
 *
 * Topics (ChirpStack v4, JSON codec):
 *   application/<app>/device/<devEui>/event/up
 *   application/<app>/device/<devEui>/event/join
 *   application/<app>/device/<devEui>/event/txack
 *   application/<app>/device/<devEui>/command/down
 *
 * Activation is performed by the device and the network server. `joinOtaa`
 * therefore resolves immediately when `assumeProvisioned` is true (the
 * default); set it to false to wait for the next join event. `activateAbp` is
 * a no-op for the same reason.
 */
import type { LorawanMessage, LorawanTransportPort } from './transport.js';
import { decodeBase64, encodeBase64 } from './base64.js';

export interface LorawanMqttMessage {
  topic: string;
  payload: Uint8Array | string;
  receivedAt: number;
}

export interface LorawanMqttSubscription {
  topic: string;
  unsubscribe(): Promise<void>;
}

/** Structurally compatible with `@totemsdk/edge-mqtt`'s `MqttClientPort`. */
export interface LorawanMqttClientPort {
  subscribe(topic: string, options?: { qos?: 0 | 1 | 2 }): Promise<LorawanMqttSubscription>;
  publish(topic: string, payload: Uint8Array | string, options?: { qos?: 0 | 1 | 2; retain?: boolean }): Promise<void>;
  onMessage(handler: (message: LorawanMqttMessage) => void | Promise<void>): () => void;
}

export interface ChirpStackTransportConfig {
  mqtt: LorawanMqttClientPort;
  applicationId: string;
  /** Device EUI as registered in ChirpStack (case-insensitive). */
  deviceEui: string;
  /** The device is provisioned and already joined; default true. */
  assumeProvisioned?: boolean;
  /** Wait for a join event when `assumeProvisioned` is false. */
  joinTimeoutMs?: number;
  /** Clock injection for tests. */
  now?: () => number;
}

export interface ChirpStackTopics {
  up: string;
  join: string;
  txack: string;
  down: string;
}

export interface ChirpStackTransport extends LorawanTransportPort {
  readonly topics: ChirpStackTopics;
  /** Unsubscribe and drop listeners. */
  close(): Promise<void>;
}

interface ChirpStackUp {
  deviceInfo?: { devAddr?: string; deviceEui?: string };
  devAddr?: string;
  fCnt?: number;
  fPort?: number;
  data?: string;
  confirmed?: boolean;
  rxInfo?: Array<{ snr?: number; rssi?: number }>;
}

interface ChirpStackJoin {
  deviceInfo?: { devAddr?: string; deviceEui?: string };
  devAddr?: string;
  devEui?: string;
}

export async function createChirpStackTransport(
  config: ChirpStackTransportConfig,
): Promise<ChirpStackTransport> {
  const applicationId = config.applicationId.trim();
  const deviceEui = config.deviceEui.trim().toLowerCase();
  if (!applicationId) throw new Error('ChirpStack applicationId must be nonempty');
  if (!deviceEui) throw new Error('ChirpStack deviceEui must be nonempty');

  const base = `application/${applicationId}/device/${deviceEui}`;
  const topics: ChirpStackTopics = {
    up: `${base}/event/up`,
    join: `${base}/event/join`,
    txack: `${base}/event/txack`,
    down: `${base}/command/down`,
  };
  const now = config.now ?? (() => Date.now());
  const downlinkListeners = new Set<(message: LorawanMessage) => void>();
  const joinListeners = new Set<(devAddr: string) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  const subscriptions: LorawanMqttSubscription[] = [];
  let pendingJoin: { resolve: () => void; timer: ReturnType<typeof setTimeout> } | undefined;
  let closed = false;

  const emitError = (message: string): void => {
    for (const listener of errorListeners) {
      try { listener(new Error(message)); } catch { /* one consumer must not break the loop */ }
    }
  };

  const text = (payload: Uint8Array | string): string =>
    typeof payload === 'string' ? payload : new TextDecoder().decode(payload);

  const parse = <T>(message: LorawanMqttMessage): T | undefined => {
    try {
      return JSON.parse(text(message.payload)) as T;
    } catch {
      emitError(`invalid JSON on ${message.topic}`);
      return undefined;
    }
  };

  const handleUp = (message: LorawanMqttMessage): void => {
    const up = parse<ChirpStackUp>(message);
    if (!up) return;
    const port = Number(up.fPort);
    const frameCounter = Number(up.fCnt);
    if (!Number.isInteger(port) || port < 1 || port > 223 ||
        !Number.isInteger(frameCounter) || frameCounter < 0) {
      emitError(`invalid uplink on ${message.topic}`);
      return;
    }
    let payload: Uint8Array;
    try {
      payload = decodeBase64(up.data ?? '');
    } catch (error) {
      emitError(`invalid uplink payload: ${String(error)}`);
      return;
    }
    const rx = Array.isArray(up.rxInfo) && up.rxInfo.length > 0 ? up.rxInfo[0] : undefined;
    const devAddr = up.deviceInfo?.devAddr ?? up.devAddr;
    const observation: LorawanMessage = {
      ...(devAddr ? { devAddr } : {}),
      port,
      payload,
      confirmed: up.confirmed === true,
      frameCounter,
      snr: Number(rx?.snr ?? 0),
      rssi: Number(rx?.rssi ?? 0),
      receivedAt: now(),
    };
    for (const listener of downlinkListeners) {
      try { listener(observation); } catch { /* isolated */ }
    }
  };

  const handleJoin = (message: LorawanMqttMessage): void => {
    const join = parse<ChirpStackJoin>(message);
    if (pendingJoin) {
      const pending = pendingJoin;
      pendingJoin = undefined;
      clearTimeout(pending.timer);
      pending.resolve();
    }
    const devAddr = join?.deviceInfo?.devAddr ?? join?.devAddr ??
      join?.deviceInfo?.deviceEui ?? join?.devEui;
    if (!devAddr) {
      emitError(`join event without a device address on ${message.topic}`);
      return;
    }
    for (const listener of joinListeners) {
      try { listener(devAddr); } catch { /* isolated */ }
    }
  };

  const handleTxAck = (message: LorawanMqttMessage): void => {
    const ack = parse<{ error?: string; nack?: boolean }>(message);
    if (ack?.error) emitError(`ChirpStack downlink error: ${ack.error}`);
    else if (ack?.nack === true) emitError('ChirpStack downlink was not acknowledged');
  };

  const offMessage = config.mqtt.onMessage((message) => {
    if (closed) return;
    if (message.topic === topics.up) handleUp(message);
    else if (message.topic === topics.join) handleJoin(message);
    else if (message.topic === topics.txack) handleTxAck(message);
  });

  try {
    for (const topic of [topics.up, topics.join, topics.txack]) {
      subscriptions.push(await config.mqtt.subscribe(topic, { qos: 1 }));
    }
  } catch (error) {
    offMessage();
    for (const subscription of subscriptions) {
      await subscription.unsubscribe().catch(() => {});
    }
    throw error;
  }

  const send = async (port: number, data: Uint8Array, confirmed: boolean): Promise<void> => {
    if (!Number.isInteger(port) || port < 1 || port > 223) throw new Error(`invalid LoRaWAN port ${port}`);
    if (data.length === 0) throw new Error('LoRaWAN payload must be nonempty');
    const body = JSON.stringify({
      devEui: deviceEui,
      confirmed,
      fPort: port,
      data: encodeBase64(data),
    });
    await config.mqtt.publish(topics.down, body, { qos: 1 });
  };

  return {
    topics,

    async joinOtaa(): Promise<void> {
      if (config.assumeProvisioned !== false) return;
      const timeoutMs = config.joinTimeoutMs ?? 30_000;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingJoin = undefined;
          reject(new Error('timed out waiting for a ChirpStack join event'));
        }, timeoutMs);
        pendingJoin = { resolve, timer };
      });
    },

    async activateAbp(): Promise<void> {
      // The network server and the device own ABP activation.
    },

    async sendConfirmed(port, data) { await send(port, data, true); },
    async sendUnconfirmed(port, data) { await send(port, data, false); },

    onDownlink(handler) {
      downlinkListeners.add(handler);
      return () => { downlinkListeners.delete(handler); };
    },
    onJoin(handler) {
      joinListeners.add(handler);
      return () => { joinListeners.delete(handler); };
    },
    onError(handler) {
      errorListeners.add(handler);
      return () => { errorListeners.delete(handler); };
    },

    async close(): Promise<void> {
      closed = true;
      offMessage();
      if (pendingJoin) {
        const pending = pendingJoin;
        pendingJoin = undefined;
        clearTimeout(pending.timer);
      }
      for (const subscription of subscriptions) {
        await subscription.unsubscribe().catch(() => {});
      }
      subscriptions.length = 0;
    },
  };
}
