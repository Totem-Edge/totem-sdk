import { BlePeripheralLink } from '../peripheral.js';
import type { BlePeripheralPort, BlePeripheralWrite } from '../peripheral.js';
import { BLE_MESH_RX_UUID, BLE_MESH_SERVICE_UUID, BLE_MESH_TX_UUID } from '../uuids.js';

class MockPeripheral implements BlePeripheralPort {
  readonly advertised: string[] = [];
  readonly notifications: Array<{ peripheralId: string; serviceUuid: string; characteristicUuid: string; value: Uint8Array }> = [];
  stopCount = 0;
  failAdvertise = false;
  failNotify = false;
  private handlers: Array<(event: BlePeripheralWrite) => void> = [];

  async advertise(serviceUuid: string): Promise<void> {
    if (this.failAdvertise) throw new Error('advertise failed');
    this.advertised.push(serviceUuid);
  }
  async stopAdvertising(): Promise<void> { this.stopCount += 1; }
  onWrite(handler: (event: BlePeripheralWrite) => void): () => void {
    this.handlers.push(handler);
    return () => { this.handlers = this.handlers.filter((h) => h !== handler); };
  }
  async notify(peripheralId: string, serviceUuid: string, characteristicUuid: string, value: Uint8Array): Promise<void> {
    if (this.failNotify) throw new Error('notify failed');
    this.notifications.push({ peripheralId, serviceUuid, characteristicUuid, value });
  }
  async disconnect(): Promise<void> {}
  emit(event: BlePeripheralWrite): void { for (const handler of this.handlers) handler(event); }
  get handlers_(): number { return this.handlers.length; }
}

const PEER = 'central-1';

const writeTo = (characteristicUuid: string, value: Uint8Array, peripheralId = PEER): BlePeripheralWrite => ({
  peripheralId,
  serviceUuid: BLE_MESH_SERVICE_UUID,
  characteristicUuid,
  value,
});

describe('BlePeripheralLink', () => {
  test('advertises the canonical service and accepts RX writes', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER });
    await link.open();

    expect(port.advertised).toEqual([BLE_MESH_SERVICE_UUID]);
    expect(link.isOpen).toBe(true);
    port.emit(writeTo(BLE_MESH_RX_UUID, new Uint8Array([1, 2, 3])));
    expect(Array.from(link.receive() ?? [])).toEqual([1, 2, 3]);
    await link.close();
  });

  test('ignores writes for another characteristic, service or central', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER });
    await link.open();

    port.emit(writeTo(BLE_MESH_TX_UUID, new Uint8Array([9])));
    port.emit({ ...writeTo(BLE_MESH_RX_UUID, new Uint8Array([8])), serviceUuid: 'other' });
    port.emit(writeTo(BLE_MESH_RX_UUID, new Uint8Array([7]), 'someone-else'));
    expect(link.receive()).toBeUndefined();

    port.emit(writeTo(BLE_MESH_RX_UUID, new Uint8Array([4])));
    expect(Array.from(link.receive() ?? [])).toEqual([4]);
    await link.close();
  });

  test('notifies the peer on TX and refuses an oversize packet', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER, mtu: 100 });
    await link.open();

    expect(link.send(new Uint8Array([5, 6]))).toBe(true);
    await link.flush();
    expect(port.notifications).toEqual([{
      peripheralId: PEER,
      serviceUuid: BLE_MESH_SERVICE_UUID,
      characteristicUuid: BLE_MESH_TX_UUID,
      value: new Uint8Array([5, 6]),
    }]);

    expect(link.send(new Uint8Array(101))).toBe(false);
    expect(link.lastError).toMatch(/exceeds MTU 100/);
    await link.close();
  });

  test('a failed advertise leaves the link retryable', async () => {
    const port = new MockPeripheral();
    port.failAdvertise = true;
    const link = new BlePeripheralLink({ port, peripheralId: PEER });

    await expect(link.open()).rejects.toThrow(/advertise failed/);
    expect(link.isOpen).toBe(false);
    expect(port.handlers_).toBe(0);

    port.failAdvertise = false;
    await link.open();
    expect(link.isOpen).toBe(true);
    expect(port.advertised).toEqual([BLE_MESH_SERVICE_UUID]);
    await link.close();
  });

  test('concurrent opens share one advertise', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER });
    await Promise.all([link.open(), link.open(), link.open()]);
    expect(port.advertised).toEqual([BLE_MESH_SERVICE_UUID]);
    expect(port.handlers_).toBe(1);
    await link.close();
  });

  test('close after a failed open stops advertising only if it started', async () => {
    const port = new MockPeripheral();
    port.failAdvertise = true;
    const link = new BlePeripheralLink({ port, peripheralId: PEER });
    await expect(link.open()).rejects.toThrow();
    await expect(link.close()).resolves.toBeUndefined();
    expect(port.stopCount).toBe(0);

    port.failAdvertise = false;
    await link.open();
    await link.close();
    expect(port.stopCount).toBe(1);
    expect(port.handlers_).toBe(0);
  });

  test('a failed notification stays queued and is visible to the caller', async () => {
    const port = new MockPeripheral();
    const errors: string[] = [];
    const link = new BlePeripheralLink({
      port,
      peripheralId: PEER,
      onWriteError: (error) => errors.push(error.message),
    });
    await link.open();

    port.failNotify = true;
    expect(link.send(new Uint8Array([1]))).toBe(true);
    await expect(link.flush()).rejects.toThrow(/notify failed/);
    expect(link.pendingWrites).toBe(1);
    expect(errors.length).toBeGreaterThan(0);

    port.failNotify = false;
    await link.flush();
    expect(link.pendingWrites).toBe(0);
    expect(port.notifications).toHaveLength(1);
    await link.close();
  });

  test('bounds the inbound queue and counts drops', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER, maxInbound: 2 });
    await link.open();

    for (const value of [1, 2, 3]) port.emit(writeTo(BLE_MESH_RX_UUID, new Uint8Array([value])));
    expect(link.pendingReads).toBe(2);
    expect(link.droppedReads).toBe(1);
    await link.close();
  });

  test('setMtu renegotiates the payload limit', async () => {
    const port = new MockPeripheral();
    const link = new BlePeripheralLink({ port, peripheralId: PEER });
    expect(() => link.setMtu(10)).toThrow(/invalid BLE MTU/);
    link.setMtu(20);
    expect(link.send(new Uint8Array(20))).toBe(true);
    expect(link.send(new Uint8Array(21))).toBe(false);
    await link.flush();
    await link.close();
  });
});
