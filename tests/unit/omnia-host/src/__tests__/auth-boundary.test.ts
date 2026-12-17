/**
 * R4 authentication boundary: read-only classification must not expose a
 * state-mutating getter, and real HTTP/WS calls must be rejected before the
 * handler runs.
 */
import http from 'node:http';
import WebSocket from 'ws';
import { createControlServer, type JsonRpcHandler } from '../api/jsonrpc.js';
import {
  READ_ONLY_METHODS,
  createHostMethods,
  requiresHostAuth,
  type HostApiContext,
} from '../api/methods.js';

function post(
  port: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function rpcOverWs(port: number, request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('websocket timeout'));
    }, 5000);
    ws.on('open', () => ws.send(JSON.stringify(request)));
    ws.on('message', (data) => {
      clearTimeout(timer);
      ws.close();
      resolve(JSON.parse(data.toString()));
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function pendingChannel() {
  return {
    channelId: 'channel-1',
    status: 'opening',
    channelType: 'direct',
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 10n,
    currentSequence: 0,
    fundingCoinId: 'coin',
    fundingTxId: 'tx',
    fundingScript: 'RETURN TRUE',
    fundingAddress: 'addr',
    parties: [
      { partyId: 'alice', publicKeyDigest: 'a', addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: 'b', addressIndex: 1 },
    ],
    balances: { alice: 6n, bob: 4n },
    pendingHTLCs: [],
    latestState: null,
    stateLog: [],
    createdAt: 1,
    updatedAt: 2,
  };
}

function hostAuthHarness() {
  const channel = pendingChannel();
  const getCoin = jest.fn(async () => ({
    coinid: 'coin',
    amount: '10',
    address: 'addr',
    tokenid: '0x00',
    spent: false,
    created: 10,
  }));
  const getTip = jest.fn(async () => ({ block: 11 }));
  const context = {
    channels: new Map([['channel-1', channel]]),
    chainProvider: { getCoin, getTip },
    signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn() },
    leaseProvider: { reserveKeyUse: jest.fn(), commitKeyUse: jest.fn(), burnReservation: jest.fn() },
    localParticipant: { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
  } as unknown as HostApiContext;
  return {
    channel,
    getCoin,
    methods: createHostMethods(context),
  };
}

describe('R4 authentication boundary', () => {
  test('getChannelState aliases require authentication and are not read-only classified', () => {
    expect(requiresHostAuth('omnia/getChannelState')).toBe(true);
    expect(requiresHostAuth('totem_omniaGetChannelState')).toBe(true);
    expect(READ_ONLY_METHODS.has('omnia/getChannelState')).toBe(false);
    expect(READ_ONLY_METHODS.has('totem_omniaGetChannelState')).toBe(false);
  });

  test('missing, empty, invalid, and valid tokens behave consistently over HTTP and WebSocket', async () => {
    const server = createControlServer({
      host: '127.0.0.1', port: 0, methods: new Map([['omnia/pay', () => ({ ok: true })]]),
      authToken: 'sekret', requiresAuth: requiresHostAuth,
    });
    await server.listen();
    try {
      const port = server.address!.port;
      for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: 'Bearer nope' }]) {
        const res = await post(port, { jsonrpc: '2.0', id: 1, method: 'omnia/pay', params: {} }, headers);
        expect(res.status).toBe(403);
      }
      const valid = await post(port, { jsonrpc: '2.0', id: 2, method: 'omnia/pay', params: {} }, {
        authorization: 'Bearer sekret',
      });
      expect(valid.status).toBe(200);
      expect(valid.body.result).toEqual({ ok: true });

      await expect(rpcOverWs(port, { jsonrpc: '2.0', id: 3, method: 'omnia/pay', params: {} }))
        .rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  test('enumerates every registered RPC alias and applies auth classification consistently', () => {
    const { methods } = hostAuthHarness();
    const names = Array.from(methods.keys());
    expect(names.length).toBeGreaterThan(20);
    for (const method of names) {
      if (!method.startsWith('omnia/') && !method.startsWith('totem_omnia')) continue;
      expect(requiresHostAuth(method)).toBe(!READ_ONLY_METHODS.has(method));
    }
    const readOnly = Array.from(READ_ONLY_METHODS);
    for (const method of readOnly) {
      expect(methods.has(method)).toBe(true);
      expect(requiresHostAuth(method)).toBe(false);
    }
    for (const mutating of [
      'omnia/openChannel', 'totem_omniaOpenChannel',
      'omnia/pay', 'totem_omniaPay',
      'omnia/payMultiHop', 'totem_omniaPayMultiHop',
      'omnia/submitSettle', 'totem_omniaSubmitSettle',
      'omnia/closeChannel', 'totem_omniaCloseChannel',
      'omnia/getChannelState', 'totem_omniaGetChannelState',
    ]) {
      expect(requiresHostAuth(mutating)).toBe(true);
    }
  });

  test('mutating the exported read-only view cannot change authorization', () => {
    const view = READ_ONLY_METHODS as Set<string>;
    view.add('omnia/pay');
    try {
      expect(requiresHostAuth('omnia/pay')).toBe(true);
    } finally {
      view.delete('omnia/pay');
    }
  });

  test('unauthenticated HTTP and WebSocket getChannelState are denied before activation', async () => {
    const { channel, getCoin, methods } = hostAuthHarness();
    const server = createControlServer({
      host: '127.0.0.1',
      port: 0,
      methods,
      requiresAuth: requiresHostAuth,
    });
    await server.listen();
    const port = server.address!.port;
    try {
      const httpRes = await post(port, {
        jsonrpc: '2.0',
        id: 1,
        method: 'omnia/getChannelState',
        params: { channelId: 'channel-1' },
      });
      expect(httpRes.body.error?.code).toBe(-32001);
      expect(channel.status).toBe('opening');
      expect(getCoin).not.toHaveBeenCalled();

      const wsRes = await rpcOverWs(port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'totem_omniaGetChannelState',
        params: { channelId: 'channel-1' },
      });
      expect(wsRes.error?.code).toBe(-32001);
      expect(channel.status).toBe('opening');
      expect(getCoin).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  test('real HTTP/WS unauth mutation never invokes the handler or side effects', async () => {
    const handler = jest.fn(async () => ({ success: true }));
    const methods = new Map<string, JsonRpcHandler>([
      ['omnia/pay', handler],
      ['totem_omniaPay', handler],
      ['ping', () => ({ pong: true })],
    ]);
    const server = createControlServer({
      host: '127.0.0.1',
      port: 0,
      methods,
      requiresAuth: requiresHostAuth,
    });
    await server.listen();
    try {
      const port = server.address!.port;
      const httpRes = await post(port, {
        jsonrpc: '2.0', id: 1, method: 'omnia/pay', params: {},
      });
      expect(httpRes.body.error?.code).toBe(-32001);
      const wsRes = await rpcOverWs(port, {
        jsonrpc: '2.0', id: 2, method: 'totem_omniaPay', params: {},
      });
      expect(wsRes.error?.code).toBe(-32001);
      expect(handler).not.toHaveBeenCalled();

      const ping = await post(port, { jsonrpc: '2.0', id: 3, method: 'ping' });
      expect(ping.body.result).toEqual({ pong: true });
    } finally {
      await server.close();
    }
  });
});
