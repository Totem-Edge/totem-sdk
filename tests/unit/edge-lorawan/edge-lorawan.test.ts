import { createLorawanGateway } from '@totemsdk/edge-lorawan';
import { createLorawanSensorBridge } from '@totemsdk/edge-lorawan';
import { createMemoryLorawanReplayStore } from '@totemsdk/edge-lorawan';
import type { LorawanTransportPort, LorawanMessage } from '@totemsdk/edge-lorawan';
import type { EdgeRuntime } from '@totemsdk/edge';

class MockLorawanTransport implements LorawanTransportPort {
  otaaJoin: Array<{ devEui: string; appEui: string; appKey: string }> = [];
  abpActivate: Array<{ devAddr: string; nwkSKey: string; appSKey: string }> = [];
  readonly confirmed: Array<{ port: number; data: Uint8Array }> = [];
  readonly unconfirmed: Array<{ port: number; data: Uint8Array }> = [];
  failJoin = false;
  /** When set, `joinOtaa` succeeds and emits a join synchronously. */
  joinDuringOtaa: string | undefined;
  joined = false;
  failSendConfirmed = false;
  failSendUnconfirmed = false;
  downlinkHandlers: Array<(m: LorawanMessage) => void> = [];
  joinHandlers: Array<(devAddr: string) => void> = [];
  errorHandlers: Array<(err: Error) => void> = [];

  joinOtaa(devEui: string, appEui: string, appKey: string) {
    this.otaaJoin.push({ devEui, appEui, appKey });
    if (this.failJoin) return Promise.reject(new Error('join failed'));
    this.joined = true;
    if (this.joinDuringOtaa) this.emitJoin(this.joinDuringOtaa);
    return Promise.resolve();
  }
  activateAbp(devAddr: string, nwkSKey: string, appSKey: string) {
    this.abpActivate.push({ devAddr, nwkSKey, appSKey });
    if (this.failJoin) return Promise.reject(new Error('activate failed'));
    return Promise.resolve();
  }
  sendConfirmed(port: number, data: Uint8Array) {
    this.confirmed.push({ port, data });
    if (this.failSendConfirmed) return Promise.reject(new Error('send confirmed failed'));
    return Promise.resolve();
  }
  sendUnconfirmed(port: number, data: Uint8Array) {
    this.unconfirmed.push({ port, data });
    if (this.failSendUnconfirmed) return Promise.reject(new Error('send unconfirmed failed'));
    return Promise.resolve();
  }
  onDownlink(handler: (m: LorawanMessage) => void) { this.downlinkHandlers.push(handler); return () => { this.downlinkHandlers = this.downlinkHandlers.filter((h) => h !== handler); }; }
  onJoin(handler: (devAddr: string) => void) { this.joinHandlers.push(handler); return () => { this.joinHandlers = this.joinHandlers.filter((h) => h !== handler); }; }
  onError(handler: (err: Error) => void) { this.errorHandlers.push(handler); return () => { this.errorHandlers = this.errorHandlers.filter((h) => h !== handler); }; }
  emitDownlink(m: LorawanMessage) { this.downlinkHandlers.forEach((h) => h(m)); }
  emitJoin(devAddr: string) { this.joinHandlers.forEach((h) => h(devAddr)); }
  emitError(err: Error) { this.errorHandlers.forEach((h) => h(err)); }
  isJoined() { return this.joined; }
}

function makeRuntime(proof?: { createProof: jest.Mock }) {
  return { deviceId: 'd1', capabilities: {}, ports: { proof } } as unknown as EdgeRuntime;
}

function makeProof() {
  const createProof = jest.fn(async (params: { subject: string; claims: unknown[] }) =>
    ({ ok: true, data: { proofId: 'p1', proof: {} } }),
  );
  return { createProof };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const MESSAGE: LorawanMessage = {
  port: 2, payload: new Uint8Array([0xfa, 0x01]), confirmed: true, frameCounter: 12, snr: 8.5, rssi: -95, receivedAt: Date.now(),
};

describe('edge-lorawan gateway', () => {
  it('start joins via OTAA when otaa credentials are given', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      otaa: { devEui: '0004A30B001B7A73', appEui: '0000000000000000', appKey: '00000000000000000000000000000000' },
    });
    expect(gw.status).toBe('stopped');
    await gw.start();
    expect(transport.otaaJoin).toEqual([{ devEui: '0004A30B001B7A73', appEui: '0000000000000000', appKey: '00000000000000000000000000000000' }]);
    expect(transport.abpActivate).toHaveLength(0);
    expect(gw.status).toBe('running');
  });

  it('start activates via ABP when abp credentials are given', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      abp: { devAddr: '26011F7D', nwkSKey: '00000000000000000000000000000000', appSKey: '00000000000000000000000000000000' },
    });
    await gw.start();
    expect(transport.abpActivate).toEqual([{ devAddr: '26011F7D', nwkSKey: '00000000000000000000000000000000', appSKey: '00000000000000000000000000000000' }]);
    expect(transport.otaaJoin).toHaveLength(0);
  });

  it('start throws when no credentials are given', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({ runtime: makeRuntime(), transport });
    await expect(gw.start()).rejects.toThrow('LoRaWAN gateway requires OTAA or ABP credentials');
  });

  it('start propagates join failures', async () => {
    const transport = new MockLorawanTransport();
    transport.failJoin = true;
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await expect(gw.start()).rejects.toThrow('join failed');
  });

  it('observes a join that the transport emits synchronously from joinOtaa', async () => {
    const transport = new MockLorawanTransport();
    transport.joinDuringOtaa = '26011F7D';
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await gw.start();
    await flush();
    expect(proof.createProof).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'lorawan:join',
      claims: [{ devAddr: '26011F7D', timestamp: expect.any(Number) }],
    }));
    expect(gw.status).toBe('running');
    await gw.stop();
  });

  it('keeps the frame-counter watermark across an ordinary restart', async () => {
    const store = createMemoryLorawanReplayStore();
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const make = () => createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      devAddr: '26011F7D',
      replayStore: store,
    });

    const downlinks = () => proof.createProof.mock.calls
      .filter(([params]) => (params as { subject: string }).subject === 'lorawan:downlink').length;

    const first = make();
    await first.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(downlinks()).toBe(1);
    await first.stop();

    const second = make();
    await second.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(downlinks()).toBe(1);

    transport.emitDownlink({ ...MESSAGE, frameCounter: MESSAGE.frameCounter + 1 });
    await flush();
    expect(downlinks()).toBe(2);
    await second.stop();
  });

  it('reports an already-joined modem without opening a new session', async () => {
    const store = createMemoryLorawanReplayStore();
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const make = () => createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      devAddr: '26011F7D',
      replayStore: store,
    });

    const first = make();
    await first.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    await first.stop();

    transport.joined = true;
    const second = make();
    await second.start();
    await flush();
    expect(proof.createProof).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'lorawan:join' }));
    transport.emitDownlink({ ...MESSAGE, frameCounter: 1 });
    await flush();
    // The observation does not open a session; the old watermark still applies.
    expect(proof.createProof.mock.calls
      .filter(([params]) => (params as { subject: string }).subject === 'lorawan:downlink')).toHaveLength(1);
    await second.stop();
  });

  it('start is a no-op when already running', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await gw.start();
    await gw.start();
    expect(transport.otaaJoin).toHaveLength(1);
  });

  it('stop reports stopped status and unsubscribes handlers', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await gw.start();
    await gw.stop();
    expect(gw.status).toBe('stopped');
    transport.emitDownlink(MESSAGE);
    expect(proof.createProof).not.toHaveBeenCalled();
  });

  it('emits a proof on downlink messages', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      devAddr: '26011F7D',
    });
    await gw.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(proof.createProof).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'lorawan:downlink',
      claims: [expect.objectContaining({ port: 2, payload: [0xfa, 0x01], confirmed: true, frameCounter: 12 })],
    }));
    await gw.stop();
  });

  it('deduplicates downlinks by frame counter and resets on rejoin', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' }, devAddr: '26011F7D',
    });
    await gw.start();
    transport.emitDownlink(MESSAGE);
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(proof.createProof).toHaveBeenCalledTimes(1);

    transport.emitJoin('26011F7D');
    await flush();
    transport.emitDownlink({ ...MESSAGE, frameCounter: 1 });
    await flush();
    expect(proof.createProof).toHaveBeenCalledTimes(3); // join + reset frame
    await gw.stop();
  });

  it('fans an accepted downlink out to every consumer once', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' }, devAddr: '26011F7D',
    });
    const seen: number[] = [];
    const offA = gw.onDownlink((msg) => { seen.push(msg.frameCounter); });
    const offB = gw.onDownlink((msg) => { seen.push(msg.frameCounter); });
    await gw.start();

    transport.emitDownlink(MESSAGE);
    await flush();
    transport.emitDownlink(MESSAGE);  // duplicate
    await flush();

    expect(seen).toEqual([12, 12]);
    expect(proof.createProof).toHaveBeenCalledTimes(1);
    offA();
    offB();
    await gw.stop();
  });

  it('claims once and fans out to a gateway and a sensor consumer', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const store = createMemoryLorawanReplayStore();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      devAddr: '26011F7D', replayStore: store,
    });
    const bridge = createLorawanSensorBridge({
      runtime: makeRuntime(proof),
      transport,
      gateway: gw,
      replayStore: store,
      bindings: [{ sensorId: 'level', port: 2, intervalMs: 60_000 }],
    });
    await gw.start();
    await bridge.start();

    transport.emitDownlink(MESSAGE);
    await flush();

    const subjects = proof.createProof.mock.calls.map(([params]) => (params as { subject: string }).subject);
    expect(subjects.filter((subject) => subject === 'lorawan:downlink')).toHaveLength(1);
    expect(subjects.filter((subject) => subject === 'sensor:level')).toHaveLength(1);
    await bridge.stop();
    await gw.stop();
  });

  it('emits a proof on join events', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const gw = createLorawanGateway({
      runtime: makeRuntime(proof),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await gw.start();
    transport.emitJoin('26011F7D');
    await flush();
    expect(proof.createProof).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'lorawan:join',
      claims: [{ devAddr: '26011F7D', timestamp: expect.any(Number) }],
    }));
    await gw.stop();
  });

  it('transport errors flip status to error', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    await gw.start();
    transport.emitError(new Error('radio lost'));
    expect(gw.status).toBe('error');
    await gw.stop();
  });

  it('returns explicit unknown on a lost confirmed-uplink ACK and never retries', async () => {
    const transport = new MockLorawanTransport();
    transport.failSendConfirmed = true;
    const gw = createLorawanGateway({
      runtime: makeRuntime(), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    const result = await gw.sendConfirmed(2, new Uint8Array([1]));
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('LORAWAN_UPLINK_OUTCOME_UNKNOWN');
    expect(transport.confirmed).toHaveLength(1);
  });

  it('classifies definitely-not-sent without retrying', async () => {
    const transport = new MockLorawanTransport();
    transport.failSendConfirmed = true;
    const gw = createLorawanGateway({
      runtime: makeRuntime(), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      classifyUplinkError: () => 'definitely-not-sent',
    });
    expect(await gw.sendConfirmed(2, new Uint8Array([1]))).toMatchObject({
      ok: false, errorCode: 'LORAWAN_UPLINK_FAILED',
    });
    expect(transport.confirmed).toHaveLength(1);
  });

  it('bounds a hanging confirmed uplink as unknown', async () => {
    const transport = new MockLorawanTransport();
    transport.sendConfirmed = () => new Promise(() => {});
    const gw = createLorawanGateway({
      runtime: makeRuntime(), transport, otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
      confirmedTimeoutMs: 10,
    });
    expect(await gw.sendConfirmed(2, new Uint8Array([1]))).toMatchObject({
      ok: false, errorCode: 'LORAWAN_UPLINK_OUTCOME_UNKNOWN',
    });
  });

  it('sendConfirmed and sendUnconfirmed delegate to transport', async () => {
    const transport = new MockLorawanTransport();
    const gw = createLorawanGateway({
      runtime: makeRuntime(),
      transport,
      otaa: { devEui: 'x', appEui: 'y', appKey: 'z' },
    });
    const data = new Uint8Array([1, 2]);
    await gw.sendConfirmed(2, data);
    await gw.sendUnconfirmed(3, data);
    expect(transport.confirmed).toEqual([{ port: 2, data }]);
    expect(transport.unconfirmed).toEqual([{ port: 3, data }]);
  });
});

describe('edge-lorawan sensor bridge', () => {
  it('start maps downlinks to proofs for the matching port', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const bridge = createLorawanSensorBridge({
      runtime: makeRuntime(proof),
      transport,
      devAddr: '26011F7D',
      bindings: [
        { sensorId: 'level', port: 2, intervalMs: 60_000, unit: 'percent' },
        { sensorId: 'other', port: 9, intervalMs: 60_000 },
      ],
    });
    await bridge.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(proof.createProof).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'sensor:level',
      claims: [expect.objectContaining({ sensorId: 'level', port: 2, payload: [0xfa, 0x01], unit: 'percent' })],
    }));
    expect(proof.createProof).toHaveBeenCalledTimes(1);
    await bridge.stop();
  });

  it('resumes the frame watermark when the sensor bridge restarts', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const store = createMemoryLorawanReplayStore();
    const make = () => createLorawanSensorBridge({
      runtime: makeRuntime(proof),
      transport,
      devAddr: '26011F7D',
      replayStore: store,
      bindings: [{ sensorId: 'level', port: 2, intervalMs: 60_000 }],
    });
    const sensorProofs = () => proof.createProof.mock.calls
      .filter(([params]) => (params as { subject: string }).subject === 'sensor:level').length;

    const first = make();
    await first.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(sensorProofs()).toBe(1);
    await first.stop();

    const second = make();
    await second.start();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(sensorProofs()).toBe(1);

    transport.emitDownlink({ ...MESSAGE, frameCounter: MESSAGE.frameCounter + 1 });
    await flush();
    expect(sensorProofs()).toBe(2);
    await second.stop();
  });

  it('ignores downlinks for unmapped ports', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const bridge = createLorawanSensorBridge({
      runtime: makeRuntime(proof),
      transport,
      devAddr: '26011F7D',
      bindings: [{ sensorId: 'level', port: 2, intervalMs: 60_000 }],
    });
    await bridge.start();
    transport.emitDownlink({ ...MESSAGE, port: 44 });
    await flush();
    expect(proof.createProof).not.toHaveBeenCalled();
    await bridge.stop();
  });

  it('stop unsubscribes the handler', async () => {
    const transport = new MockLorawanTransport();
    const proof = makeProof();
    const bridge = createLorawanSensorBridge({
      runtime: makeRuntime(proof),
      transport,
      devAddr: '26011F7D',
      bindings: [{ sensorId: 'level', port: 2, intervalMs: 60_000 }],
    });
    await bridge.start();
    expect(transport.downlinkHandlers).toHaveLength(1);
    await bridge.stop();
    transport.emitDownlink(MESSAGE);
    await flush();
    expect(proof.createProof).not.toHaveBeenCalled();
  });

  it('poll sends a confirmed uplink per binding with a zero byte', async () => {
    const transport = new MockLorawanTransport();
    const bridge = createLorawanSensorBridge({
      runtime: makeRuntime(),
      transport,
      devAddr: '26011F7D',
      bindings: [
        { sensorId: 'level', port: 2, intervalMs: 60_000 },
        { sensorId: 'temp', port: 3, intervalMs: 60_000 },
      ],
    });
    await bridge.poll();
    expect(transport.confirmed.map((c) => ({ port: c.port, data: Array.from(c.data) }))).toEqual([
      { port: 2, data: [0] },
      { port: 3, data: [0] },
    ]);
  });
});