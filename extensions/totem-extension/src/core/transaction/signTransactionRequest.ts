/**
 * Validation/normalization for `totem_signTransaction`.
 *
 * Ensures the unsigned transaction parses, every claimed input belongs to the
 * connected site account, and every requested index refers to one of those
 * owned inputs. The returned digest is SHA3-256 of the transaction bytes,
 * matching `WOTS_SIGN_DATA` and `validateSignData`.
 */

import { sha3_256 } from '@noble/hashes/sha3.js';
import { parseTxInputs, type ParsedTxInput } from './txParser';
import { normalizeAddrToHex } from '../signing/signDataValidator';

export interface SignTransactionRequestInput {
  unsignedHex?: unknown;
  inputAddresses?: unknown;
  inputIndices?: unknown;
  returnFormat?: unknown;
}

export interface NormalizedSignTransactionRequest {
  unsignedHex: string;
  inputAddresses: string[];
  inputIndices: number[];
  returnFormat: 'hex' | 'json';
  digestHex: string;
  parsedInputs: ParsedTxInput[];
}

export interface SignTransactionRequestResult {
  ok: boolean;
  value?: NormalizedSignTransactionRequest;
  error?: string;
  errorCode?: string;
}

function fail(error: string, errorCode: string): SignTransactionRequestResult {
  return { ok: false, error, errorCode };
}

export function normalizeSignTransactionRequest(
  params: SignTransactionRequestInput,
  options: { connectedAddress: string }
): SignTransactionRequestResult {
  const unsignedHex = params?.unsignedHex;
  if (typeof unsignedHex !== 'string' || !/^(0x)?[0-9a-fA-F]+$/.test(unsignedHex)) {
    return fail('unsignedHex must be a valid hex string', 'INVALID_HEX');
  }
  const hexStr = unsignedHex.startsWith('0x') ? unsignedHex.slice(2) : unsignedHex;
  if (hexStr.length === 0 || hexStr.length % 2 !== 0) {
    return fail('unsignedHex must be non-empty even-length hex', 'INVALID_HEX');
  }
  const txBytes = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < hexStr.length; i += 2) {
    txBytes[i / 2] = parseInt(hexStr.slice(i, i + 2), 16);
  }
  const parsedInputs = parseTxInputs(txBytes);
  if (!parsedInputs || parsedInputs.length === 0) {
    return fail('unsignedHex could not be parsed as a Minima transaction', 'INVALID_HEX');
  }

  const rawInputAddresses = params?.inputAddresses;
  if (
    !Array.isArray(rawInputAddresses) ||
    rawInputAddresses.length === 0 ||
    rawInputAddresses.some((address) => typeof address !== 'string' || address.length === 0)
  ) {
    return fail('inputAddresses must be a non-empty array of strings', 'INVALID_REQUEST');
  }
  const inputAddresses = rawInputAddresses as string[];
  const connectedNormalized = normalizeAddrToHex(options.connectedAddress);
  if (!connectedNormalized) {
    return fail('Connected address is unavailable', 'ACCOUNT_NOT_FOUND');
  }
  for (const address of inputAddresses) {
    if (normalizeAddrToHex(address) !== connectedNormalized) {
      return fail(`Input address ${address} is not a connected account`, 'ADDRESS_NOT_AUTHORIZED');
    }
  }

  const parsedInputAddresses = parsedInputs.map((input) => normalizeAddrToHex(input.address));
  for (const address of inputAddresses) {
    if (!parsedInputAddresses.includes(normalizeAddrToHex(address))) {
      return fail(`Input address ${address} is not present in the transaction`, 'INPUT_NOT_IN_TRANSACTION');
    }
  }

  const ownedIndices = parsedInputs
    .map((_, index) => index)
    .filter((index) => parsedInputAddresses[index] === connectedNormalized);

  let inputIndices: number[];
  if (params.inputIndices !== undefined) {
    if (!Array.isArray(params.inputIndices) || params.inputIndices.length === 0) {
      return fail('inputIndices must be a non-empty array of numbers', 'INVALID_REQUEST');
    }
    const invalid = params.inputIndices.find(
      (index) => typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= parsedInputs.length
    );
    if (invalid !== undefined) {
      return fail(`inputIndices contains out-of-range index: ${String(invalid)}`, 'INVALID_REQUEST');
    }
    inputIndices = params.inputIndices as number[];
    const unowned = inputIndices.find((index) => parsedInputAddresses[index] !== connectedNormalized);
    if (unowned !== undefined) {
      return fail(`inputIndices[${inputIndices.indexOf(unowned)}] is not an owned input`, 'ADDRESS_NOT_AUTHORIZED');
    }
  } else {
    inputIndices = ownedIndices;
  }

  const digestHex = '0x' + Array.from(sha3_256(txBytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    ok: true,
    value: {
      unsignedHex,
      inputAddresses,
      inputIndices,
      returnFormat: params.returnFormat === 'json' ? 'json' : 'hex',
      digestHex,
      parsedInputs,
    },
  };
}
