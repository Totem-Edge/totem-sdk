import {
  createChirpStackTransport,
  createSerialModemTransport,
  decodeBase64,
  encodeBase64,
  referenceAtProfile,
} from '@totemsdk/edge-lorawan';
import type {
  LorawanMessage,
  LorawanMqttClientPort,
  LorawanMqttMessage,
  LorawanMqttSubscription,
  SerialLinePort,
} from '@totemsdk/edge-lorawan';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeMqtt implements LorawanMqttClientPort {
  readonly subscriptions: string[] = [];
  readonly published: Array<{ topic: string; payload: Uint8Array | string; options?: { qos?: 0 | 1 | 2; retain?: boolean } }> = [];
  private handlers: Array<(message: LorawanMqttMessage) => void | Promise<void>> = [];

  async subscribe(topic: string): Promise<LorawanMqttSubscription> {
    this.subscriptions.push(topic);
    return {
      topic,
      unsubscribe: async () => {
        const index = this.subscriptions.indexOf(topic);
        if (index >= 0) this.subscriptions.splice(index, 1);
      },
    };
  }
  async publish(topic: string, payload: Uint8Array | string, options?: { qos?: 0 | 1 | 2; retain?: boolean }): Promise<void> {
    this.published.push({ topic, payload, options });
  }
  onMessage(handler: (message: LorawanMqttMessage) => void | Promise<void>): () => void {
    this.handlers.push(handler);
    return () => { this.handlers = this.handlers.filter((h) => h !== handler); };
  }
  deliver(topic: string, body: unknown): void {
    this.deliverRaw(topic, JSON.stringify(body));
  }
  deliverRaw(topic: string, payload: string): void {
    for (const handler of this.handlers) handler({ topic, payload, receivedAt: 1 });
  }
}

const BASE = 'application/app-1/device/0011223344556677';
const TOPICS = {
  up: `${BASE}/event/up`,
  join: `${BASE}/event/join`,
  txack: `${BASE}/event/txack`,
  down: `${BASE}/command/down`,
};

describe('ChirpStack MQTT transport', () => {
  test('subscribes to the device topics and maps an uplink', async () => {
    const mqtt = new FakeMqtt();
    const transport = await createChirpStackTransport({ mqtt, applicationId: 'app-1', deviceEui: '0011223344556677' });
    expect(mqtt.subscriptions).toEqual([TOPICS.up, TOPICS.join, TOPICS.txack]);

    const seen: LorawanMessage[] = [];
    transport.onDownlink((message) => seen.push(message));
    mqtt.deliver(TOPICS.up, {
      deviceInfo: { devAddr: '26011F7D' },
      fCnt: 12,
      fPort: 2,
      data: encodeBase64(new Uint8Array([0xfa, 0x01])),
      rxInfo: [{ snr: 8.5, rssi: -95 }],
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      devAddr: '26011F7D', port: 2, frameCounter: 12, snr: 8.5, rssi: -95, confirmed: false,
    });
    expect(Array.from(seen[0].payload)).toEqual([0xfa, 0x01]);
    await transport.close();
  });

  test('publishes confirmed and unconfirmed downlink commands', async () => {
    const mqtt = new FakeMqtt();
    const transport = await createChirpStackTransport({ mqtt, applicationId: 'app-1', deviceEui: '0011223344556677' });

    await transport.sendConfirmed(2, new Uint8Array([1, 2]));
    await transport.sendUnconfirmed(3, new Uint8Array([3]));

    expect(mqtt.published).toHaveLength(2);
    expect(mqtt.published[0].topic).toBe(TOPICS.down);
    expect(JSON.parse(String(mqtt.published[0].payload))).toEqual({
      devEui: '0011223344556677', confirmed: true, fPort: 2, data: 'AQI=',
    });
    expect(JSON.parse(String(mqtt.published[1].payload))).toMatchObject({ confirmed: false, fPort: 3, data: 'Aw==' });
    expect(mqtt.published[0].options).toEqual({ qos: 1 });
    await transport.close();
  });

  test('reports a join and resolves a pending joinOtaa', async () => {
    const mqtt = new FakeMqtt();
    const transport = await createChirpStackTransport({
      mqtt, applicationId: 'app-1', deviceEui: '0011223344556677',
      assumeProvisioned: false, joinTimeoutMs: 1000,
    });
    const joins: string[] = [];
    transport.onJoin((devAddr) => joins.push(devAddr));

    const pending = transport.joinOtaa('dev', 'app', 'key');
    await flush();
    mqtt.deliver(TOPICS.join, { deviceInfo: { devAddr: '26011F7D' } });

    await expect(pending).resolves.toBeUndefined();
    expect(joins).toEqual(['26011F7D']);
    await transport.close();
  });

  test('surfaces malformed uplinks and downlink errors', async () => {
    const mqtt = new FakeMqtt();
    const transport = await createChirpStackTransport({ mqtt, applicationId: 'app-1', deviceEui: '0011223344556677' });
    const errors: string[] = [];
    transport.onError((error) => errors.push(error.message));

    mqtt.deliverRaw(TOPICS.up, 'not-json');
    mqtt.deliver(TOPICS.up, { fCnt: 1, fPort: 0, data: '' });
    mqtt.deliver(TOPICS.txack, { error: 'no gateway in range' });

    expect(errors.some((message) => /invalid JSON/.test(message))).toBe(true);
    expect(errors.some((message) => /invalid uplink/.test(message))).toBe(true);
    expect(errors.some((message) => /downlink error: no gateway/.test(message))).toBe(true);
    await transport.close();
  });

  test('close unsubscribes and stops delivering', async () => {
    const mqtt = new FakeMqtt();
    const transport = await createChirpStackTransport({ mqtt, applicationId: 'app-1', deviceEui: '0011223344556677' });
    const seen: LorawanMessage[] = [];
    transport.onDownlink((message) => seen.push(message));
    await transport.close();

    expect(mqtt.subscriptions).toEqual([]);
    mqtt.deliver(TOPICS.up, { fCnt: 1, fPort: 2, data: 'AQ==' });
    expect(seen).toHaveLength(0);
  });

  test('base64 round-trips and rejects malformed input', () => {
    const bytes = new Uint8Array([0, 1, 2, 0xfa, 0xff, 0x80]);
    expect(Array.from(decodeBase64(encodeBase64(bytes)))).toEqual(Array.from(bytes));
    expect(encodeBase64(new Uint8Array([]))).toBe('');
    expect(encodeBase64(new Uint8Array([0xfa, 0x01]))).toBe('+gE=');
    expect(() => decodeBase64('abc')).toThrow(/multiple of four/);
    expect(() => decodeBase64('!!!!')).toThrow(/invalid base64/);
  });
});

class FakeLine implements SerialLinePort {
  readonly written: string[] = [];
  autoOk = true;
  closed = false;
  private handlers: Array<(line: string) => void> = [];

  async write(line: string): Promise<void> {
    this.written.push(line);
    if (this.autoOk) setTimeout(() => this.emit('OK'), 0);
  }
  onLine(handler: (line: string) => void): () => void {
    this.handlers.push(handler);
    return () => { this.handlers = this.handlers.filter((h) => h !== handler); };
  }
  async close(): Promise<void> { this.closed = true; }
  emit(line: string): void { for (const handler of this.handlers) handler(line); }
}

describe('serial AT modem transport', () => {
  test('joinOtaa writes the profile commands in order', async () => {
    const line = new FakeLine();
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    await transport.joinOtaa('0011223344556677', '0000000000000000', 'key');
    expect(line.written).toEqual([
      'AT+NJM=1',
      'AT+DEVEUI=0011223344556677',
      'AT+APPEUI=0000000000000000',
      'AT+APPKEY=key',
      'AT+JOIN=1',
    ]);
    await transport.close();
  });

  test('confirmed and unconfirmed sends set the confirm flag', async () => {
    const line = new FakeLine();
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    await transport.sendConfirmed(2, new Uint8Array([0xfa, 0x01]));
    await transport.sendUnconfirmed(3, new Uint8Array([0x03]));
    expect(line.written).toEqual([
      'AT+CFM=1', 'AT+SEND=2:fa01',
      'AT+CFM=0', 'AT+SEND=3:03',
    ]);
    await transport.close();
  });

  test('maps join and downlink events', async () => {
    const line = new FakeLine();
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    const joins: string[] = [];
    const downlinks: LorawanMessage[] = [];
    transport.onJoin((devAddr) => joins.push(devAddr));
    transport.onDownlink((message) => downlinks.push(message));

    line.emit('+EVT:JOINED:26011F7D');
    line.emit('+EVT:RX_1:2:fa01:-95:8.5');

    expect(joins).toEqual(['26011F7D']);
    expect(downlinks).toHaveLength(1);
    expect(downlinks[0]).toMatchObject({ port: 2, rssi: -95, snr: 8.5 });
    expect(Array.from(downlinks[0].payload)).toEqual([0xfa, 0x01]);
    await transport.close();
  });

  test('an ERROR reply rejects the pending command', async () => {
    const line = new FakeLine();
    line.autoOk = false;
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    const pending = transport.joinOtaa('dev', 'app', 'key');
    await flush();
    expect(line.written).toEqual(['AT+NJM=1']);
    line.emit('ERROR:1');
    await expect(pending).rejects.toThrow(/ERROR/);
    await transport.close();
  });

  test('a command times out without a reply', async () => {
    const line = new FakeLine();
    line.autoOk = false;
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile, commandTimeoutMs: 10 });
    await expect(transport.joinOtaa('dev', 'app', 'key')).rejects.toThrow(/timeout/);
    await transport.close();
  });

  test('an unsolicited event while a command is pending is not swallowed', async () => {
    const line = new FakeLine();
    line.autoOk = false;
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    const joins: string[] = [];
    transport.onJoin((devAddr) => joins.push(devAddr));

    const pending = transport.joinOtaa('dev', 'app', 'key');
    await flush();
    line.emit('+EVT:JOINED:26011F7D');
    expect(joins).toEqual(['26011F7D']);
    line.autoOk = true;  // the remaining join commands answer normally
    line.emit('OK');
    await expect(pending).resolves.toBeUndefined();
    await transport.close();
  });

  test('close releases the line and rejects a pending command', async () => {
    const line = new FakeLine();
    line.autoOk = false;
    const transport = createSerialModemTransport({ line, profile: referenceAtProfile });
    const pending = transport.joinOtaa('dev', 'app', 'key');
    await flush();
    await transport.close();
    await expect(pending).rejects.toThrow(/closed/);
    expect(line.closed).toBe(true);
  });
});
