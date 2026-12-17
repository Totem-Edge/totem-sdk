import './setup';

jest.mock('@noble/hashes/sha3.js', () => {
  const sha3_256: any = (_data: Uint8Array) => new Uint8Array(32).fill(0xab);
  sha3_256.arrayBuffer = (_data: Uint8Array) => new ArrayBuffer(32);
  return { sha3_256 };
});

import { buildMinimalTx1Input } from '../src/core/transaction/txParser';
import { normalizeSignTransactionRequest } from '../src/core/transaction/signTransactionRequest';

const COIN_ID = '0x' + '42'.repeat(32);
const OWNED_ADDRESS = '0x' + '11'.repeat(32);
const FOREIGN_ADDRESS = '0x' + '22'.repeat(32);

function hex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function txHex(addressByte = 0x11): string {
  return hex(buildMinimalTx1Input(
    new Uint8Array(32).fill(0x42),
    new Uint8Array(32).fill(addressByte),
  ));
}

describe('normalizeSignTransactionRequest', () => {
  test('accepts a transaction whose input belongs to the connected account', () => {
    const result = normalizeSignTransactionRequest(
      { unsignedHex: txHex(), inputAddresses: [OWNED_ADDRESS] },
      { connectedAddress: OWNED_ADDRESS },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toMatchObject({
      unsignedHex: txHex(),
      inputAddresses: [OWNED_ADDRESS],
      inputIndices: [0],
      returnFormat: 'hex',
      digestHex: '0x' + 'ab'.repeat(32),
    });
    expect(result.value?.parsedInputs[0].coinId).toBe(COIN_ID);
  });

  test('maps Mx and hex forms of the same address when checking ownership', () => {
    const result = normalizeSignTransactionRequest(
      { unsignedHex: txHex(), inputAddresses: [OWNED_ADDRESS.toUpperCase().replace('0X', '0x')] },
      { connectedAddress: OWNED_ADDRESS },
    );
    expect(result.ok).toBe(true);
  });

  test('rejects inputs outside the connected account', () => {
    const result = normalizeSignTransactionRequest(
      { unsignedHex: txHex(), inputAddresses: [FOREIGN_ADDRESS] },
      { connectedAddress: OWNED_ADDRESS },
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('ADDRESS_NOT_AUTHORIZED');
  });

  test('rejects claimed inputs that are not present in the transaction', () => {
    const result = normalizeSignTransactionRequest(
      { unsignedHex: txHex(0x22), inputAddresses: [OWNED_ADDRESS] },
      { connectedAddress: OWNED_ADDRESS },
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INPUT_NOT_IN_TRANSACTION');
  });

  test('rejects invalid hex and malformed transaction bytes', () => {
    expect(normalizeSignTransactionRequest(
      { unsignedHex: '0xzz', inputAddresses: [OWNED_ADDRESS] },
      { connectedAddress: OWNED_ADDRESS },
    ).errorCode).toBe('INVALID_HEX');
    expect(normalizeSignTransactionRequest(
      { unsignedHex: '0x00', inputAddresses: [OWNED_ADDRESS] },
      { connectedAddress: OWNED_ADDRESS },
    ).errorCode).toBe('INVALID_HEX');
  });

  test('rejects invalid or unowned inputIndices and accepts explicit owned indices', () => {
    expect(normalizeSignTransactionRequest(
      { unsignedHex: txHex(), inputAddresses: [OWNED_ADDRESS], inputIndices: [1] },
      { connectedAddress: OWNED_ADDRESS },
    ).errorCode).toBe('INVALID_REQUEST');

    const explicit = normalizeSignTransactionRequest(
      { unsignedHex: txHex(), inputAddresses: [OWNED_ADDRESS], inputIndices: [0], returnFormat: 'json' },
      { connectedAddress: OWNED_ADDRESS },
    );
    expect(explicit.ok).toBe(true);
    expect(explicit.value?.inputIndices).toEqual([0]);
    expect(explicit.value?.returnFormat).toBe('json');

    const unowned = normalizeSignTransactionRequest(
      { unsignedHex: txHex(0x22), inputAddresses: [OWNED_ADDRESS], inputIndices: [0] },
      { connectedAddress: OWNED_ADDRESS },
    );
    expect(unowned.errorCode).toBe('INPUT_NOT_IN_TRANSACTION');
  });
});
