/**
 * R3-DEP-2: `getAddressInfo` must bind the key it returns to the address it was
 * asked about. A provider that answers with a foreign key makes any key speak
 * for any address, which the host's VTXO claim verifier trusts.
 */

import { scriptToAddress } from '@totemsdk/core';
import { MinimaRpcProvider } from '../providers/minima-rpc';

const KEY = '0x' + '11'.repeat(32);
const OTHER_KEY = '0x' + '22'.repeat(32);
const SCRIPT = `RETURN SIGNEDBY(${KEY})`;
const ADDRESS = scriptToAddress(SCRIPT);

function providerWithAddressInfo(info: unknown): MinimaRpcProvider {
  return new MinimaRpcProvider({
    addressInfo: async () => info,
    coins: async () => [],
  } as never);
}

describe('R3-DEP-2 getAddressInfo binds the key to the address', () => {
  it('returns the key the script names for the address it derives', async () => {
    const provider = providerWithAddressInfo({ publickey: KEY, script: SCRIPT });
    await expect(provider.getAddressInfo(ADDRESS)).resolves.toEqual({
      address: ADDRESS,
      publickey: KEY,
      script: SCRIPT,
    });
  });

  it('refuses a foreign key paired with the address script', async () => {
    const provider = providerWithAddressInfo({ publickey: OTHER_KEY, script: SCRIPT });
    await expect(provider.getAddressInfo(ADDRESS)).resolves.toBeNull();
  });

  it('refuses a script that derives a different address', async () => {
    const otherScript = `RETURN SIGNEDBY(${OTHER_KEY})`;
    const provider = providerWithAddressInfo({ publickey: OTHER_KEY, script: otherScript });
    await expect(provider.getAddressInfo(ADDRESS)).resolves.toBeNull();
  });

  it('refuses a script that does not name the returned key at all', async () => {
    const provider = providerWithAddressInfo({ publickey: OTHER_KEY, script: 'RETURN TRUE' });
    await expect(provider.getAddressInfo(ADDRESS)).resolves.toBeNull();
  });
});
