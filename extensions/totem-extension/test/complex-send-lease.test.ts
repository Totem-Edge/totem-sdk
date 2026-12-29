/**
 * Order of events around a one-time key position in a complex send: the position is settled and written
 * down before anything is signed, in own-node mode as well as hosted mode.
 */
import './setup';

// @noble/hashes is ESM-only and Jest leaves it untransformed, so the hash is supplied by Node here.
// It is the real SHA3-256, so script addresses in these tests are the real ones.
jest.mock('@noble/hashes/sha3.js', () => {
  const { createHash } = require('crypto');
  const sha3_256: any = (data: Uint8Array) => new Uint8Array(createHash('sha3-256').update(data).digest());
  return { sha3_256 };
});

jest.mock('../src/core/providers/activeNode', () => ({ isHawkTransactionMode: jest.fn().mockResolvedValue(false) }));
jest.mock('../src/core/providers/watermarkSafety', () => ({ recordWatermarkMirror: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/core/transaction/service', () => ({ TransactionService: { fetchCoinProofs: jest.fn() } }));
jest.mock('../src/core/wallet', () => ({
  walletManager: { getAddressIndex: jest.fn().mockReturnValue(0), requestLease: jest.fn(), signTransactionPerAddress: jest.fn(), finalizeTransaction: jest.fn() },
}));

import { TransactionService } from '../src/core/transaction/service';
import { walletManager } from '../src/core/wallet';
import { sendComplex } from '../src/core/transaction/complexTransactionService';
import { watermarkStore } from '../src/core/stores/WatermarkStore';
import { leaseStore } from '../src/core/stores/LeaseStore';

const hex32 = (b: string) => '0x' + b.repeat(32);
const params = () => ({
  inputs: [{ coinId: hex32('11'), address: hex32('22'), amount: '1', scriptDescriptor: { scriptType: 'custom', script: 'RETURN TRUE' } }],
  outputs: [{ address: hex32('33'), amount: '1' }],
});
const lease = (l2: number, token: string) => ({ addressIndex: 0, l1: 0, l2, leaseToken: token });

describe('one-time key position in a complex send', () => {
  let saved: any;
  beforeEach(async () => {
    saved = {};
    const read = async () => JSON.parse(JSON.stringify(saved));
    (global as any).chrome = { storage: { local: {
      get: jest.fn().mockImplementation(read), getTyped: jest.fn().mockImplementation(read),
      set: jest.fn().mockImplementation(async (v: any) => { Object.assign(saved, JSON.parse(JSON.stringify(v))); }),
      remove: jest.fn().mockResolvedValue(undefined),
    } } };
    await watermarkStore.clear();
    await watermarkStore.initialize();
    jest.clearAllMocks();
    // Everything after the position is settled is cut off here: these tests are about what happens first.
    (TransactionService.fetchCoinProofs as jest.Mock).mockRejectedValue(new Error('STOP AFTER CLAIM'));
  });

  test('own-node mode: a position this wallet reserved itself is recorded as used, not refused', async () => {
    for (let n = 0; n < 3; n++) {
      const indices = await watermarkStore.reserveNextIndicesForAddress(0);
      expect(indices).toEqual({ addressIndex: 0, l1: 0, l2: n });
      const token = 'hawk-token-' + n;
      await leaseStore.save({ leaseId: 'hawk-lease-' + n, leaseToken: token, indices: indices!, expiresAt: Date.now() + 60000, status: 'active', createdAt: Date.now(), txId: 't' + n, leaseTTL: 60000 } as any);
      (walletManager.requestLease as jest.Mock).mockResolvedValueOnce(lease(n, token));
      await expect(sendComplex(params())).rejects.toThrow('STOP AFTER CLAIM');
      expect(watermarkStore.getCurrent()!.addresses[0].usedIndices).toContainEqual([0, n]);
    }
    expect(walletManager.requestLease).toHaveBeenCalledTimes(3);
    expect(walletManager.signTransactionPerAddress).not.toHaveBeenCalled();
  });

  test('hosted mode: a refused lease is abandoned and the next one is used', async () => {
    await watermarkStore.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 });
    await watermarkStore.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 1 });
    (walletManager.requestLease as jest.Mock)
      .mockResolvedValueOnce(lease(0, 'a')).mockResolvedValueOnce(lease(1, 'b')).mockResolvedValueOnce(lease(2, 'c'));
    await expect(sendComplex(params())).rejects.toThrow('STOP AFTER CLAIM');
    expect(walletManager.requestLease).toHaveBeenCalledTimes(3);
    expect(watermarkStore.getCurrent()!.addresses[0].usedIndices).toContainEqual([0, 2]);
  });

  test('hosted mode: it gives up after four refused leases and signs nothing', async () => {
    await watermarkStore.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 });
    (walletManager.requestLease as jest.Mock).mockResolvedValue(lease(0, 'again'));
    await expect(sendComplex(params())).rejects.toThrow(/^Not signed: /);
    expect(walletManager.requestLease).toHaveBeenCalledTimes(4);
    expect(walletManager.signTransactionPerAddress).not.toHaveBeenCalled();
    expect(TransactionService.fetchCoinProofs).not.toHaveBeenCalled();
  });

  test('own-node mode: a lease token replayed for a position already used signs nothing', async () => {
    const indices = await watermarkStore.reserveNextIndicesForAddress(0);
    await leaseStore.save({ leaseId: 'hawk-lease-r', leaseToken: 'hawk-token-r', indices: indices!, expiresAt: Date.now() + 60000, status: 'active', createdAt: Date.now(), txId: 'tr', leaseTTL: 60000 } as any);
    (walletManager.requestLease as jest.Mock).mockResolvedValue(lease(indices!.l2, 'hawk-token-r'));
    await expect(sendComplex(params())).rejects.toThrow('STOP AFTER CLAIM');
    await expect(sendComplex(params())).rejects.toThrow(/^Not signed: /);
    expect(walletManager.signTransactionPerAddress).not.toHaveBeenCalled();
  });
});
