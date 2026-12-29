import './setup';

jest.mock('@noble/hashes/sha3.js', () => {
  const { createHash } = require('crypto');
  const sha3_256: any = (data: Uint8Array) => new Uint8Array(createHash('sha3-256').update(data).digest());
  return { sha3_256 };
});

import { buildTransaction, scriptAddress } from '@totemsdk/tx-builder';

// PandaPools fork: what "create a pool" needs from the builder: an output at the 10-byte registry address,
// and a decimal number in the transaction state.
const KEY = '0x791DF80FF69C45035168140B9D43347C6FF9789BE5345C0DE554D3F5BE0015FA';
const WSCRIPT = 'RETURN SIGNEDBY(' + KEY + ')';
const WALLET = scriptAddress(WSCRIPT);
const POOL = '0x' + '3C'.repeat(32);
const REG = '0x50414E4441504F4F4C53';
const coin = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const hex = (u: Uint8Array) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join('');
const request = (kmin: string, more: any = {}) => ({
  inputs: [{ coinId: coin(1), address: WALLET, amount: '5000', tokenId: '0x00', scriptDescriptor: { scriptType: 'signedby', script: WSCRIPT, wotsRootPublicKey: KEY } }],
  outputs: [{ address: POOL, amount: '1000', tokenId: '0x00' }, { address: REG, amount: '0.000000001', tokenId: '0x00', storeState: true }, { address: WALLET, amount: '3999.999999999', tokenId: '0x00' }],
  transactionState: [{ port: 0, value: KEY, type: 'hex' }, { port: 5, value: kmin, type: 'number' }],
  ...more,
} as any);
const bytesOf = (r: any): string => {
  for (const k of Object.keys(r)) { const v = r[k]; if (v instanceof Uint8Array && v.length > 100) return hex(v); if (typeof v === 'string' && /^(0x)?[0-9a-f]{200,}$/i.test(v)) return v.replace(/^0x/, '').toLowerCase(); }
  throw new Error('no transaction bytes in ' + Object.keys(r).join(','));
};

describe('the builder, for creating a pool', () => {
  test('the registry address is written as its own 10 bytes, with its length', () => {
    const tx = bytesOf(buildTransaction(request('2550')));
    expect(tx).toContain('0000000a' + '50414e4441504f4f4c53');
  });

  test('a decimal product floor is written as digits and a scale; a whole one as before', () => {
    const dec = bytesOf(buildTransaction(request('255000.125')));
    // port 5, type 2 (number), scale 3, then the digits 255000125 = 0x0f32fe3d in 4 bytes
    expect(dec).toContain('0502' + '03' + '04' + '0f32fe3d');
    const whole = bytesOf(buildTransaction(request('255000')));
    expect(whole).toContain('0502' + '00' + '03' + '03e418');
  });

  test('trailing zeros are dropped, as the node drops them', () => {
    expect(bytesOf(buildTransaction(request('255000.1250')))).toBe(bytesOf(buildTransaction(request('255000.125'))));
    expect(bytesOf(buildTransaction(request('255000.000')))).toBe(bytesOf(buildTransaction(request('255000'))));
  });

  test('the registry address is refused as an input, and other short addresses everywhere', () => {
    const asInput = request('1'); asInput.inputs[0].address = REG;
    expect(() => buildTransaction(asInput)).toThrow(/32 bytes/);
    const other = request('1'); other.outputs[1].address = '0x50414E4441504F4F4C54';
    expect(() => buildTransaction(other)).toThrow(/32 bytes/);
  });

  test('the registry address takes only the announce amount, once', () => {
    const big = request('1'); big.outputs[1].amount = '5'; big.outputs[2].amount = '3995';
    expect(() => buildTransaction(big)).toThrow(/registry/);
    const twice = request('1'); twice.outputs.push({ address: REG, amount: '0.000000001', tokenId: '0x00' }); twice.outputs[2].amount = '3999.999999998';
    expect(() => buildTransaction(twice)).toThrow(/registry/);
  });
});
