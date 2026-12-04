#!/usr/bin/env node
'use strict';
/**
 * R3-DEP-2 — `getAddressInfo` never binds the returned key to the address.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 * `MinimaRpcProvider.getAddressInfo()` returns
 *
 *     { address, publickey: res.publickey, script: res.script }   providers/minima-rpc.ts:47-51
 *
 * where `address` is the *argument* it was called with. Neither the returned
 * `script` nor `publickey` is checked against the address: the address is the
 * hash of the script (core `makeMxAddress(sha3_256(script))`), and that relation
 * is never recomputed. `HostedProvider` has no getAddressInfo at all.
 *
 * `createChainVtxoClaimVerifier` (omnia-host/src/verifiers.ts:186-213) resolves
 * an *address-shaped* signer through exactly this call and then verifies the
 * claim signature against `info.publickey`. Its own comment says "the key that
 * verifies is the one the chain reports for that address" — but nothing ties
 * the reported key to the address, so any key speaks for any address.
 *
 * Concrete adversary: the provider answers `getaddressinfo` for a victim's
 * address with the attacker's WOTS tree-root key and the attacker's script.
 * The host then accepts a claim signature made by the attacker's key as a
 * signature by the victim's address.
 *
 * EXPECTED ON FREEZE: fails (the verifier accepts the attacker's key).
 * EXPECTED AFTER FIX: passes (getAddressInfo returns null unless
 * `makeMxAddress(sha3_256(script))` equals the requested address, or the
 * verifier rejects a key that does not derive the address).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/dep-2-addressinfo-key-unbound.cjs
 */

const path = require('node:path');

if (!process.env.JEST_WORKER_ID) {
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const config = {
    rootDir: root,
    testEnvironment: 'node',
    testMatch: [path.resolve(__filename)],
    moduleFileExtensions: ['ts', 'js', 'cjs', 'mjs'],
    modulePathIgnorePatterns: ['<rootDir>/packages/.*/dist/'],
    transform: {
      '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
      '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
    },
    moduleNameMapper: {
      '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
      '^@totemsdk/minima-rpc$': '<rootDir>/packages/minima-rpc/src/index.ts',
      '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
      '^@totemsdk/core/scripts$': '<rootDir>/packages/core/src/scripts/index.ts',
      // verifiers.ts imports only verifyChannelSignature from @totemsdk/omnia;
      // map to that module so the probe does not drag in the whole channel graph.
      '^@totemsdk/omnia$': '<rootDir>/packages/omnia/src/wots.ts',
      '^(\\.{1,2}/.*)\\.js$': '$1',
    },
  };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand'], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

const {
  bytesToHex,
  createUnifiedChildTreeKey,
  decodeMx,
  makeMxAddress,
  serializeTreeSignature,
  sha3_256,
} = require('@totemsdk/core');
const { createChainVtxoClaimVerifier } = require('../../../../packages/omnia-host/src/verifiers.ts');

const utf8 = (s) => new TextEncoder().encode(s);
const seed = (b) => new Uint8Array(32).fill(b);

describe('R3-DEP-2 addressinfo key is bound to the address it is returned for', () => {
  it('rejects a claim signature whose key the provider attached to someone else\'s address', async () => {
    // The victim's real script/address and the attacker's key/script are
    // unrelated; only the provider's answer claims otherwise.
    const victimScript = 'RETURN SIGNEDBY(0xVICTIM)';
    const victimRoot = sha3_256(utf8(victimScript));
    const victimAddress = makeMxAddress(victimRoot);

    const attackerKey = createUnifiedChildTreeKey(seed(0x41), 0);
    const attackerPub = attackerKey.getPublicKey();
    const attackerScript = 'RETURN SIGNEDBY(0xATTACKER)';

    // Sanity: the SDK has everything it needs to detect the substitution.
    expect(bytesToHex(decodeMx(victimAddress))).toBe(bytesToHex(victimRoot));
    expect(bytesToHex(sha3_256(utf8(attackerScript)))).not.toBe(bytesToHex(victimRoot));

    const provider = {
      // A lying (or merely broken) provider: echoes the requested address and
      // attaches the attacker's key/script.
      getAddressInfo: async (address) => ({
        address,
        publickey: bytesToHex(attackerPub),
        script: attackerScript,
      }),
      getCoins: async () => [],
      getCoin: async () => null,
      getProof: async () => ({ coinid: '', data: null }),
      getTip: async () => ({ block: 1, hash: '' }),
      getToken: async () => { throw new Error('unused'); },
      searchTokens: async () => [],
      getTokensByCreator: async () => [],
      broadcastTxPoW: async () => ({ success: false }),
    };

    const verifier = createChainVtxoClaimVerifier({ chainProvider: provider });
    const preimage = utf8('totem.vtxo.claim|channel=victim|amount=1000');
    const digest = sha3_256(preimage);
    const signature = serializeTreeSignature(attackerKey.sign(digest));

    const accepted = await verifier({
      signer: victimAddress, // address-shaped -> resolved through getAddressInfo
      preimage,
      signature,
      publicKey: attackerPub,
    });
    console.log('verifier accepted attacker key for victim address:', accepted);

    // The claim signer is the victim's address; only the victim's key may sign.
    expect(accepted).toBe(false);
  });
});
