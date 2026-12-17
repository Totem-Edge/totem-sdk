/**
 * R4 personal lease node assurance: reservation responses are accepted only
 * when reservation + certificate are authentic, unexpired, mutually bound, and
 * match the requested tree/branch/device/purpose/payload/indices.
 */
import { PersonalLeaseNodeProvider } from '../stubs';
import type { LeaseCertificate, CertificateSigner, SigningIndices } from '../types';

const NODE_URL = 'http://localhost:7777';
const NODE_PUBKEY = 'aabbccddeeff0011223344556677889900aabbccddeeff0011223344556677889900';
const NOW = Date.now();

function mockFetch(response: unknown): jest.SpyInstance {
  return jest.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => response,
    text: async () => JSON.stringify(response),
  } as Response);
}

function signer(verifyResult = true): CertificateSigner {
  return {
    publicKeyDigest: NODE_PUBKEY,
    sign: async () => new Uint8Array([0xaa, 0xbb, 0xcc]),
    verify: async () => verifyResult,
  };
}

function response(overrides: {
  reservationId?: string;
  indices?: SigningIndices;
  certificate?: Partial<LeaseCertificate>;
  reservationExpiry?: number;
  omitCertificate?: boolean;
} = {}) {
  const indices = overrides.indices ?? { addressIndex: 0, l1: 1, l2: 2 };
  const reservationId = overrides.reservationId ?? 'res-1';
  const certificate: LeaseCertificate = {
    reservationId,
    treeId: 'wallet',
    branchId: 'default',
    deviceId: 'device-1',
    purpose: 'channel',
    payloadHash: '0xabc',
    indices,
    issuedBy: NODE_PUBKEY,
    issuedAt: NOW,
    expiresAt: NOW + 120_000,
    signature: 'aabbcc',
    ...overrides.certificate,
  };
  return {
    reservation: {
      reservationId,
      indices,
      expiresAt: overrides.reservationExpiry ?? NOW + 120_000,
    },
    ...(overrides.omitCertificate ? {} : { certificate }),
  };
}

function provider(certificateSigner?: CertificateSigner): PersonalLeaseNodeProvider {
  return new PersonalLeaseNodeProvider({
    nodeUrl: NODE_URL,
    nodePubkey: NODE_PUBKEY,
    ...(certificateSigner ? { certificateSigner } : {}),
  });
}

const PARAMS = {
  treeId: 'wallet',
  branchId: 'default',
  deviceId: 'device-1',
  purpose: 'channel',
  payloadHash: '0xabc',
};
const REQUESTED = { addressIndex: 0, l1: 1, l2: 2 };

afterEach(() => jest.restoreAllMocks());

describe('R4 personal lease certificate binding', () => {
  test('rejects a missing, forged, or unverifiable certificate before signing', async () => {
    mockFetch(response());
    await expect(provider().reserveKeyUse(PARAMS))
      .rejects.toThrow(/certificate verification failed/);

    mockFetch(response({ omitCertificate: true }));
    await expect(provider(signer(true)).reserveKeyUse(PARAMS))
      .rejects.toThrow(/missing lease certificate/);

    mockFetch(response());
    await expect(provider(signer(false)).reserveSpecificKeyUse(PARAMS, REQUESTED))
      .rejects.toThrow(/certificate verification failed/);
  });

  test('rejects expired certificates and reservations', async () => {
    mockFetch(response({ certificate: { expiresAt: NOW - 1 } }));
    await expect(provider(signer(true)).reserveKeyUse(PARAMS))
      .rejects.toThrow(/certificate is expired/);

    mockFetch(response({ reservationExpiry: NOW - 1 }));
    await expect(provider(signer(true)).reserveKeyUse(PARAMS))
      .rejects.toThrow(/reservation is expired/);
  });

  test('rejects certificate binding mismatches despite matching indices', async () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ['reservation id', response({ certificate: { reservationId: 'other' } }), /reservationId/],
      ['tree', response({ certificate: { treeId: 'other-tree' } }), /treeId/],
      ['branch', response({ certificate: { branchId: 'other' } }), /branchId/],
      ['device', response({ certificate: { deviceId: 'other' } }), /deviceId/],
      ['purpose', response({ certificate: { purpose: 'other' } }), /purpose/],
      ['payload hash', response({ certificate: { payloadHash: '0xdef' } }), /payloadHash/],
      ['certificate indices', response({ certificate: { indices: { addressIndex: 0, l1: 9, l2: 9 } } }), /indices/],
    ];
    for (const [_label, body, pattern] of cases) {
      mockFetch(body);
      await expect(provider(signer(true)).reserveKeyUse(PARAMS)).rejects.toThrow(pattern);
    }
  });

  test('rejects an explicit-index request when the node returns different indices', async () => {
    mockFetch(response({ indices: { addressIndex: 0, l1: 3, l2: 4 } }));
    await expect(provider(signer(true)).reserveSpecificKeyUse(PARAMS, REQUESTED))
      .rejects.toThrow(/did not lease the requested WOTS indices/);
  });

  test('accepts a fully bound reservation for explicit indices', async () => {
    mockFetch(response());
    const result = await provider(signer(true)).reserveSpecificKeyUse(PARAMS, REQUESTED);
    expect(result.reservationId).toBe('res-1');
    expect(result.indices).toEqual(REQUESTED);
    expect(result.certificate?.reservationId).toBe('res-1');
  });
});
