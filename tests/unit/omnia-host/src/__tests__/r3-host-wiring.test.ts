/**
 * R3-HOST-7: the SignerPort reached the RPC surface but not the peer handlers.
 * `createOmniaIntegration` was called without it, so inbound settlement/state
 * signing fell through to the raw channel key on a hosted-custody host.
 */

import os from 'node:os';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import { createOmniaHost, replayKey } from '../lifecycle.js';
import { ReplyCache } from '../reply-cache.js';

const captured: Array<Record<string, unknown>> = [];

jest.mock('@totemsdk/omnia', () => {
  const actual = jest.requireActual('@totemsdk/omnia');
  return {
    ...actual,
    createOmniaIntegration: (swarm: unknown, store: unknown, config: Record<string, unknown>) => {
      captured.push(config);
      return actual.createOmniaIntegration(swarm, store, config);
    },
  };
});

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe('R3-HOST-7 the peer integration receives the SignerPort', () => {
  it('passes the configured port into createOmniaIntegration', async () => {
    const signing = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'ab'.repeat(32),
      OMNIA_HOST_DB: `${os.tmpdir()}/omnia-r3-host-wiring-${suffix}.sqlite`,
      OMNIA_LOCAL_ADDRESS_INDEX: '0',
    }));
    const signerPort = { sign: jest.fn() };

    const host = createOmniaHost({
      port: 0,
      host: '127.0.0.1',
      dbPath: `${os.tmpdir()}/omnia-r3-host-wiring-${suffix}.sqlite`,
      chainRpcUrl: 'http://127.0.0.1:9005',
      wsPath: '/rpc',
      readOnly: false,
      serviceType: 'omnia-router',
    }, {
      channelStore: new Map(),
      operationStore: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
        close: jest.fn(),
      } as never,
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      signerPort: signerPort as never,
      chainProvider: { getTip: async () => ({ block: 1 }) } as never,
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(),
        listenForChannels: jest.fn(() => jest.fn()),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      } as never,
      controlServer: {
        listen: jest.fn(async () => undefined),
        close: jest.fn(async () => undefined),
      } as never,
    });

    try {
      await host.start();
      expect(captured.length).toBeGreaterThan(0);
      expect(captured[captured.length - 1].signerPort).toBe(signerPort);
    } finally {
      await host.close();
    }
  }, 30_000);
});


describe('R3-HOST-9 replay keys follow the signed artifact', () => {
  it('ignores the peer-chosen nonce for an identical proposal', () => {
    const cache = new ReplyCache();
    const payload = { settlementTxHex: '0xAB' };
    const first = replayKey(cache, 'peer', 'FACTORY_CLOSE_PROPOSAL', 'channel', 1, payload);
    const second = replayKey(cache, 'peer', 'FACTORY_CLOSE_PROPOSAL', 'channel', 2, payload);
    expect(second).toBe(first);

    const different = replayKey(cache, 'peer', 'FACTORY_CLOSE_PROPOSAL', 'channel', 1, {
      settlementTxHex: '0xCD',
    });
    expect(different).not.toBe(first);
  });

  it('still separates different VC artifacts', () => {
    const cache = new ReplyCache();
    const a = replayKey(cache, 'peer', 'VC_PROPOSAL', 'f1', 1, { kind: 'vc-open', vcId: 'v1', baseSequence: 2 });
    const b = replayKey(cache, 'peer', 'VC_PROPOSAL', 'f1', 1, { kind: 'vc-open', vcId: 'v2', baseSequence: 2 });
    expect(a).not.toBe(b);
  });
});
