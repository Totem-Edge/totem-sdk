/**
 * R3-DEP-1 — provider adapters must not synthesise the identity fields callers
 * compare. A reply that carried no id keeps none; a reply that names a
 * different id is surfaced as such so the caller can reject it.
 */

import { HostedProvider } from '../providers/hosted';
import { MinimaRpcProvider } from '../providers/minima-rpc';
import { mapMinimaTransaction } from '../providers/transaction';

describe('R3-DEP-1 provider response identity is not request identity', () => {
  it('does not stamp the queried address onto a coin the upstream did not attribute', async () => {
    const requested = 'MxREQUESTED-ADDRESS-DOES-NOT-OWN-THIS-COIN';
    const provider = new HostedProvider({ baseUrl: 'https://hosted.invalid', apiKey: 'k' });
    (provider as unknown as { fetchJson: () => Promise<unknown> }).fetchJson = async () => ({
      utxos: [{ coinid: 'foreign-coin', amount: '100', tokenid: '0x00' }],
    });

    const coins = await provider.getCoins({ address: requested });
    expect(coins).toHaveLength(1);
    expect(coins[0].address).not.toBe(requested);
  });

  it('labels an exported proof with the upstream coin id', async () => {
    const stub = {
      coinExport: async () => ({ data: 'deadbeef', coinproof: { coin: { coinid: 'x' } } }),
    };
    const provider = new MinimaRpcProvider(stub as never);

    const exported = await provider.exportCoin('wanted-coin');
    expect(exported?.coinid).toBe('x');
  });

  it('does not label a transaction body with an id the node never reported', () => {
    const mapped = mapMinimaTransaction('wanted-but-never-seen', {
      txpow: {
        block: 42,
        body: { txn: { inputs: [], outputs: [] } },
      },
    });
    expect(mapped?.txpowid).not.toBe('wanted-but-never-seen');
    expect(mapped?.txpowid).toBe('');
  });
});
