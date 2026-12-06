/**
 * Peripheral (GATT server) side of the mesh link.
 *
 * `BleTransportPort` is the central role: scan, connect, subscribe. A phone or
 * a Hawk that should *accept* a connection needs the other role: advertise a
 * service, receive writes on RX, notify on TX, and drop a central on request
 * (RFC-091 D11).
 *
 * The platform adapter stays thin — Android's `BluetoothGattServer`, BlueZ's
 * `GattManager1`, CoreBluetooth's `CBPeripheralManager` — while this class
 * holds the shared policy: filter by peer and characteristic, serialise
 * notifications, bound the inbox, and make `open()` retryable after a failed
 * advertise or subscription.
 */
import type { MeshLink } from '@totemsdk/edge-mesh';

import {
  BLE_MESH_RX_UUID,
  BLE_MESH_SERVICE_UUID,
  BLE_MESH_TX_UUID,
} from './uuids.js';

export interface BlePeripheralWrite {
  /** Identifies the connected central (platform address, handle or id). */
  peripheralId: string;
  serviceUuid: string;
  characteristicUuid: string;
  value: Uint8Array;
}

export interface BlePeripheralPort {
  /** Advertise `serviceUuid` and accept one or more centrals. */
  advertise(serviceUuid: string, options?: { name?: string }): Promise<void>;
  stopAdvertising(): Promise<void>;
  /** Observe writes from a connected central; returns an unsubscribe. */
  onWrite(handler: (event: BlePeripheralWrite) => void): () => void;
  /** Notify one central on TX. */
  notify(peripheralId: string, serviceUuid: string, characteristicUuid: string, value: Uint8Array): Promise<void>;
  /** Disconnect a central. */
  disconnect(peripheralId: string): Promise<void>;
}

export interface BlePeripheralLinkConfig {
  port: BlePeripheralPort;
  /** The central this link serves. */
  peripheralId: string;
  serviceUuid?: string;
  /** Characteristic the central writes (packets arrive here). */
  rxCharacteristicUuid?: string;
  /** Characteristic this link notifies (packets leave here). */
  txCharacteristicUuid?: string;
  /** ATT MTU. Defaults to 185, the usual negotiated value. */
  mtu?: number;
  /** Inbound queue bound; older packets are dropped and counted. */
  maxInbound?: number;
  /** Called when a notification fails; the packet stays queued for a retry. */
  onWriteError?: (error: Error) => void;
}

export class BlePeripheralLink implements MeshLink {
  mtu: number;
  private readonly serviceUuid: string;
  private readonly rxCharacteristicUuid: string;
  private readonly txCharacteristicUuid: string;
  private readonly maxInbound: number;
  private readonly inbound: Uint8Array[] = [];
  private readonly outbound: Uint8Array[] = [];
  private unsubWrite: (() => void) | undefined;
  private opening: Promise<void> | undefined;
  private opened = false;
  private advertising = false;
  private pumping = false;
  private lastWriteError: string | undefined;
  private droppedInbound = 0;

  constructor(private readonly config: BlePeripheralLinkConfig) {
    this.mtu = config.mtu ?? 185;
    this.serviceUuid = config.serviceUuid ?? BLE_MESH_SERVICE_UUID;
    this.rxCharacteristicUuid = config.rxCharacteristicUuid ?? BLE_MESH_RX_UUID;
    this.txCharacteristicUuid = config.txCharacteristicUuid ?? BLE_MESH_TX_UUID;
    this.maxInbound = config.maxInbound ?? 256;
  }

  /**
   * Advertise and start accepting writes.
   *
   * The guard is set only after `advertise` and `onWrite` succeed: a failed
   * first attempt must leave a retry possible, the same failure the central
   * link had (PORT-5). Concurrent callers share one attempt.
   */
  open(): Promise<void> {
    if (this.opened) return Promise.resolve();
    if (this.opening) return this.opening;
    this.opening = this.doOpen().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async doOpen(): Promise<void> {
    await this.config.port.advertise(this.serviceUuid);
    this.advertising = true;
    try {
      this.unsubWrite = this.config.port.onWrite((event) => {
        if (event.peripheralId !== this.config.peripheralId) return;
        if (event.serviceUuid !== this.serviceUuid) return;
        if (event.characteristicUuid !== this.rxCharacteristicUuid) return;
        this.enqueue(event.value);
      });
    } catch (error) {
      this.advertising = false;
      await this.config.port.stopAdvertising().catch(() => {});
      throw error;
    }
    this.opened = true;
  }

  async close(): Promise<void> {
    const wasOpen = this.opened;
    this.opened = false;
    if (this.unsubWrite) {
      this.unsubWrite();
      this.unsubWrite = undefined;
    }
    this.inbound.length = 0;
    this.outbound.length = 0;
    if (wasOpen && this.advertising) {
      this.advertising = false;
      await this.config.port.stopAdvertising().catch(() => {});
    }
  }

  /** Re-read the negotiated MTU after a reconnect. */
  setMtu(mtu: number): void {
    if (!Number.isSafeInteger(mtu) || mtu <= 16) throw new Error(`invalid BLE MTU ${mtu}`);
    this.mtu = mtu;
  }

  send(packet: Uint8Array): boolean {
    if (packet.length > this.mtu) {
      this.lastWriteError = `packet exceeds MTU ${this.mtu}`;
      return false;
    }
    this.outbound.push(packet);
    void this.pump();
    return true;
  }

  receive(): Uint8Array | undefined {
    return this.inbound.shift();
  }

  /** Resolves when every queued packet has been notified, or rejects. */
  async flush(): Promise<void> {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (this.pumping) await settle();
    if (this.lastWriteError !== undefined && this.outbound.length > 0) {
      this.lastWriteError = undefined;
      await this.pump();
      while (this.pumping) await settle();
    }
    while (this.outbound.length > 0 && this.lastWriteError === undefined) {
      await this.pump();
      while (this.pumping) await settle();
    }
    if (this.lastWriteError && this.outbound.length > 0) throw new Error(this.lastWriteError);
  }

  get lastError(): string | undefined { return this.lastWriteError; }
  get pendingWrites(): number { return this.outbound.length; }
  get pendingReads(): number { return this.inbound.length; }
  get droppedReads(): number { return this.droppedInbound; }
  get isOpen(): boolean { return this.opened; }

  private enqueue(value: Uint8Array): void {
    if (this.inbound.length >= this.maxInbound) {
      this.droppedInbound += 1;
      return;
    }
    this.inbound.push(value);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.outbound.length > 0) {
        const packet = this.outbound[0];
        try {
          await this.config.port.notify(
            this.config.peripheralId,
            this.serviceUuid,
            this.txCharacteristicUuid,
            packet,
          );
        } catch (error) {
          this.lastWriteError = String(error);
          this.config.onWriteError?.(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        this.outbound.shift();
        this.lastWriteError = undefined;
      }
    } finally {
      this.pumping = false;
    }
  }
}
