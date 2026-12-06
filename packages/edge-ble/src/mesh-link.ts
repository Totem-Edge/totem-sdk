/**
 * Adapts a BLE GATT characteristic pair to the edge-mesh `MeshLink` seam.
 *
 * Packets are written to the peer's RX characteristic and arrive as
 * notifications on TX. Writes are serialised: BLE cannot take them in parallel,
 * and an unthrottled `write()` loop drops packets on most stacks.
 */
import type { MeshLink } from '@totemsdk/edge-mesh';

import type { BleTransportPort } from './transport.js';

export interface BleMeshLinkConfig {
  transport: BleTransportPort;
  peripheralId: string;
  serviceUuid: string;
  /** Characteristic the peer reads; packets are written here. */
  rxCharacteristicUuid: string;
  /** Characteristic we subscribe to; packets arrive here. */
  txCharacteristicUuid: string;
  /** ATT MTU. Defaults to 185, the usual negotiated value. */
  mtu?: number;
  /** Called when a write fails; the packet stays queued for a retry. */
  onWriteError?: (error: Error) => void;
}

export class BleMeshLink implements MeshLink {
  mtu: number;
  private readonly inbound: Uint8Array[] = [];
  private readonly outbound: Uint8Array[] = [];
  private unsubNotify: (() => void) | undefined;
  private pumping = false;
  private lastWriteError: string | undefined;

  constructor(private readonly config: BleMeshLinkConfig) {
    this.mtu = config.mtu ?? 185;
  }

  /**
   * Subscribe to the peer's TX characteristic.
   *
   * RFC-091 D12: the guard is set only after `subscribe` resolves. A failed first
   * attempt used to leave the guard set, so every retry returned success
   * without subscribing.
   */
  async open(): Promise<void> {
    if (this.unsubNotify) return;
    const { transport, peripheralId, serviceUuid, txCharacteristicUuid } = this.config;
    const unsubscribe = transport.onNotification((event) => {
      if (event.peripheralId !== peripheralId) return;
      if (event.serviceUuid !== serviceUuid) return;
      if (event.characteristicUuid !== txCharacteristicUuid) return;
      this.inbound.push(event.value);
    });
    try {
      await transport.subscribe(peripheralId, serviceUuid, txCharacteristicUuid);
      this.unsubNotify = unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  async close(): Promise<void> {
    const { transport, peripheralId, serviceUuid, txCharacteristicUuid } = this.config;
    const subscribed = this.unsubNotify !== undefined;
    if (this.unsubNotify) {
      this.unsubNotify();
      this.unsubNotify = undefined;
    }
    this.outbound.length = 0;
    this.inbound.length = 0;
    // A failed open leaves no subscription; close must not unsubscribe it.
    if (subscribed) await transport.unsubscribe(peripheralId, serviceUuid, txCharacteristicUuid);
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

  /** Re-read the negotiated MTU after a reconnect. */
  setMtu(mtu: number): void {
    if (!Number.isSafeInteger(mtu) || mtu <= 16) throw new Error(`invalid BLE MTU ${mtu}`);
    this.mtu = mtu;
  }

  receive(): Uint8Array | undefined {
    return this.inbound.shift();
  }

  /** Resolves when every queued packet has been written, or rejects on a write error. */
  async flush(): Promise<void> {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (this.pumping) await settle();
    // A previous failure leaves the packet at the head; retry it once before
    // reporting, so a transient error is recoverable.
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

  get lastError(): string | undefined {
    return this.lastWriteError;
  }

  get pendingWrites(): number {
    return this.outbound.length;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const { transport, peripheralId, serviceUuid, rxCharacteristicUuid } = this.config;
      while (this.outbound.length > 0) {
        const packet = this.outbound[0];
        try {
          await transport.write(peripheralId, serviceUuid, rxCharacteristicUuid, packet);
        } catch (error) {
          // Keep the packet at the head: a later send/flush retries it. The
          // error is visible through the callback, `lastError` and `flush()`.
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
