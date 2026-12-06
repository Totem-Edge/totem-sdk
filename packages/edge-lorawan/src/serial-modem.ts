/**
 * Serial/AT modem transport for `LorawanTransportPort`.
 *
 * The adapter owns the parts that are easy to get wrong and easy to test: one
 * command at a time, a reply timeout, unsolicited events dispatched while a
 * command is in flight, and a bounded mapping to the transport contract. The
 * module-specific command names live in an injected profile, because AT dialects
 * differ (RAK, Murata, IMST) and guessing one would produce a driver that only
 * works on a desk.
 *
 * `referenceAtProfile` is a working starting point for `AT+NJM`/`AT+JOIN`/
 * `AT+CFM`/`AT+SEND` modules. Validate it against the module's manual before a
 * field deployment (RFC-091 D22).
 */
import type { LorawanMessage, LorawanTransportPort } from './transport.js';

/** A serial line channel: the platform opens the USB/UART device. */
export interface SerialLinePort {
  write(line: string): Promise<void>;
  onLine(handler: (line: string) => void): () => void;
  close?(): Promise<void>;
}

export type ModemEvent =
  | { type: 'joined'; devAddr?: string }
  | { type: 'downlink'; port: number; payload: Uint8Array; confirmed?: boolean; frameCounter?: number; snr?: number; rssi?: number }
  | { type: 'error'; message: string };

export interface LorawanModemProfile {
  readonly name: string;
  joinOtaa(config: { devEui: string; appEui: string; appKey: string }): string[];
  activateAbp(config: { devAddr: string; nwkSKey: string; appSKey: string }): string[];
  send(port: number, data: Uint8Array, confirmed: boolean): string[];
  /** Parse an unsolicited line; return undefined for a plain reply. */
  parse(line: string): ModemEvent | undefined;
}

export interface SerialModemTransportConfig {
  line: SerialLinePort;
  profile: LorawanModemProfile;
  commandTimeoutMs?: number;
  now?: () => number;
}

export interface SerialModemTransport extends LorawanTransportPort {
  close(): Promise<void>;
}

export function createSerialModemTransport(config: SerialModemTransportConfig): SerialModemTransport {
  const timeoutMs = config.commandTimeoutMs ?? 10_000;
  const now = config.now ?? (() => Date.now());
  const downlinkListeners = new Set<(message: LorawanMessage) => void>();
  const joinListeners = new Set<(devAddr: string) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  let waiter: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  const emitError = (message: string): void => {
    for (const listener of errorListeners) {
      try { listener(new Error(message)); } catch { /* isolated */ }
    }
  };

  const handleLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;

    const reply = waiter;
    if (reply) {
      if (line === 'OK') {
        waiter = undefined;
        clearTimeout(reply.timer);
        reply.resolve();
      } else if (line.startsWith('ERROR') || line.startsWith('+ERR')) {
        waiter = undefined;
        clearTimeout(reply.timer);
        reply.reject(new Error(line));
      }
    }

    const event = config.profile.parse(line);
    if (!event) return;
    if (event.type === 'joined') {
      for (const listener of joinListeners) {
        try { listener(event.devAddr ?? ''); } catch { /* isolated */ }
      }
      return;
    }
    if (event.type === 'downlink') {
      const message: LorawanMessage = {
        port: event.port,
        payload: event.payload,
        confirmed: event.confirmed === true,
        frameCounter: event.frameCounter ?? -1,
        snr: event.snr ?? 0,
        rssi: event.rssi ?? 0,
        receivedAt: now(),
      };
      for (const listener of downlinkListeners) {
        try { listener(message); } catch { /* isolated */ }
      }
      return;
    }
    emitError(event.message);
  };

  const offLine = config.line.onLine(handleLine);

  const sendCommand = (line: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(new Error('serial modem is closed'));
        return;
      }
      const timer = setTimeout(() => {
        waiter = undefined;
        reject(new Error(`modem timeout waiting for a reply to ${line.split('=')[0]}`));
      }, timeoutMs);
      waiter = { resolve, reject, timer };
      config.line.write(line).catch((error) => {
        if (waiter && waiter.timer === timer) waiter = undefined;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });

  /** Commands are serialised: an AT module takes one at a time. */
  const command = (line: string): Promise<void> => {
    const run = queue.then(() => sendCommand(line));
    queue = run.catch(() => {});
    return run;
  };

  const sequence = async (commands: string[]): Promise<void> => {
    for (const line of commands) await command(line);
  };

  return {
    async joinOtaa(devEui, appEui, appKey) {
      await sequence(config.profile.joinOtaa({ devEui, appEui, appKey }));
    },
    async activateAbp(devAddr, nwkSKey, appSKey) {
      await sequence(config.profile.activateAbp({ devAddr, nwkSKey, appSKey }));
    },
    async sendConfirmed(port, data) {
      await sequence(config.profile.send(port, data, true));
    },
    async sendUnconfirmed(port, data) {
      await sequence(config.profile.send(port, data, false));
    },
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
    async close() {
      closed = true;
      offLine();
      if (waiter) {
        const pending = waiter;
        waiter = undefined;
        clearTimeout(pending.timer);
        pending.reject(new Error('serial modem closed'));
      }
      await config.line.close?.();
    },
  };
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function unhex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || /[^0-9a-fA-F]/.test(text)) throw new Error('invalid hex payload');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Reference AT profile. Commands are the common RAK-style subset; a module with
 * a different dialect supplies its own profile with the same shape.
 */
export const referenceAtProfile: LorawanModemProfile = {
  name: 'reference-at',
  joinOtaa: ({ devEui, appEui, appKey }) => [
    'AT+NJM=1',
    `AT+DEVEUI=${devEui}`,
    `AT+APPEUI=${appEui}`,
    `AT+APPKEY=${appKey}`,
    'AT+JOIN=1',
  ],
  activateAbp: ({ devAddr, nwkSKey, appSKey }) => [
    'AT+NJM=0',
    `AT+DEVADDR=${devAddr}`,
    `AT+NWKSKEY=${nwkSKey}`,
    `AT+APPSKEY=${appSKey}`,
    'AT+JOIN=1',
  ],
  send: (port, data, confirmed) => [
    `AT+CFM=${confirmed ? 1 : 0}`,
    `AT+SEND=${port}:${hex(data)}`,
  ],
  parse: (line) => {
    if (line === '+EVT:JOINED') return { type: 'joined' };
    if (line.startsWith('+EVT:JOINED:')) return { type: 'joined', devAddr: line.slice('+EVT:JOINED:'.length) };
    if (line === '+EVT:JOIN_FAILED') return { type: 'error', message: 'join failed' };
    if (line.startsWith('+EVT:ERROR')) return { type: 'error', message: line };
    // +EVT:RX_1:<port>:<hex>[:<rssi>:<snr>] (RX_2 for the second window)
    if (line.startsWith('+EVT:RX_1:') || line.startsWith('+EVT:RX_2:')) {
      const parts = line.split(':');
      const port = Number(parts[2]);
      if (!Number.isInteger(port) || port < 1 || port > 223) return { type: 'error', message: `bad downlink port in ${line}` };
      let payload: Uint8Array;
      try {
        payload = unhex(parts[3] ?? '');
      } catch {
        return { type: 'error', message: `bad downlink payload in ${line}` };
      }
      const rssi = parts[4] !== undefined ? Number(parts[4]) : undefined;
      const snr = parts[5] !== undefined ? Number(parts[5]) : undefined;
      return { type: 'downlink', port, payload, ...(Number.isFinite(rssi) ? { rssi } : {}), ...(Number.isFinite(snr) ? { snr } : {}) };
    }
    return undefined;
  },
};
