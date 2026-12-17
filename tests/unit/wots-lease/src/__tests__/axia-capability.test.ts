/**
 * R4 capability contract: providers that cannot reserve explicit indices must
 * omit `reserveSpecificKeyUse` so `typeof provider.reserveSpecificKeyUse`
 * capability detection is truthful.
 */
import { MemoryStore } from '@totemsdk/storage';
import { AxiaLeaseProvider } from '../axia.js';
import { OmniaAxiaLeaseProvider } from '../omnia-axia.js';

describe('R4 lease capability truthfulness', () => {
  test('Axia providers do not advertise unsupported explicit-index reservation', () => {
    const axia = new AxiaLeaseProvider({
      apiUrl: 'http://localhost:1',
      apiKey: 'k',
      rootPublicKey: '0x' + 'ab'.repeat(32),
      storage: new MemoryStore(),
    });
    const omnia = new OmniaAxiaLeaseProvider({
      apiUrl: 'http://localhost:1',
      apiKey: 'k',
      rootPublicKey: '0x' + 'ab'.repeat(32),
      addressIndex: 0,
      storage: new MemoryStore(),
    });

    expect(typeof (axia as any).reserveSpecificKeyUse).toBe('undefined');
    expect(typeof (omnia as any).reserveSpecificKeyUse).toBe('undefined');
    expect('reserveSpecificKeyUse' in axia).toBe(false);
    expect('reserveSpecificKeyUse' in omnia).toBe(false);
  });
});
