/**
 * R3-DEP-3: a transport or parse failure must reach the caller as unreadable,
 * not as "this transaction does not exist". Proof-anchor used to turn a 500
 * into a reorged anchor; settlement used to turn it into a missing close.
 */

import { ChainUnavailableError } from '../errors';
import { MinimaRpcProvider } from '../providers/minima-rpc';

function providerWith(client: Record<string, unknown>): MinimaRpcProvider {
  return new MinimaRpcProvider(client as never);
}

describe('R3-DEP-3 chain reads distinguish failure from absence', () => {
  it('throws ChainUnavailableError when the transaction lookup fails', async () => {
    const provider = providerWith({
      runCommand: async () => {
        throw new Error('HTTP 500');
      },
    });
    await expect(provider.getTransaction('0xabc')).rejects.toBeInstanceOf(ChainUnavailableError);
  });

  it('returns null when a successful response carries no body', async () => {
    const provider = providerWith({ runCommand: async () => null });
    await expect(provider.getTransaction('0xabc')).resolves.toBeNull();
  });

  it('throws when the coin export fails, instead of falling back to a wallet query', async () => {
    const provider = providerWith({
      coinExport: async () => {
        throw new Error('timed out');
      },
      coins: async () => {
        throw new Error('also unavailable');
      },
    });
    await expect(provider.getCoin('0xabc')).rejects.toBeInstanceOf(ChainUnavailableError);
  });

  it('R3-DEP-4 reports a broadcast without a txpowid as a failure', async () => {
    const provider = providerWith({ sendTransaction: async () => ({}) });
    await expect(provider.broadcastTxPoW('0x00')).resolves.toEqual({
      success: false,
      message: 'node did not return a txpowid',
    });
  });

  it('treats the node\'s not-found answer as absence, not unavailability', async () => {
    // A funding output is not in the chain index until its transaction is
    // mined. The opening flow polls for it, so "Coin not found" must be null,
    // while a genuine transport failure above still throws.
    const notFound = Object.assign(
      new Error('Minima command failed: Coin not found coinid : 0xabc'),
      { minimaError: 'Coin not found coinid : 0xabc' },
    );
    const provider = providerWith({
      coinExport: async () => {
        throw notFound;
      },
      coins: async () => [],
    });
    await expect(provider.getCoin('0xabc')).resolves.toBeNull();
  });

  it('returns null when a successful coin export carries no coin', async () => {
    const provider = providerWith({
      coinExport: async () => ({ coinproof: {} }),
      coins: async () => [],
    });
    await expect(provider.getCoin('0xabc')).resolves.toBeNull();
  });
});
