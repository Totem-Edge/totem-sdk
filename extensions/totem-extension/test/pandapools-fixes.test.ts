import './setup';

// @noble/hashes is ESM-only and Jest leaves it untransformed, so the hash is supplied by Node here.
// It is the real SHA3-256, so script addresses in these tests are the real ones.
jest.mock('@noble/hashes/sha3.js', () => {
  const { createHash } = require('crypto');
  const sha3_256: any = (data: Uint8Array) => new Uint8Array(createHash('sha3-256').update(data).digest());
  return { sha3_256 };
});

import { executeDAppComplexTransaction, canonicalAddress, type DAppComplexTransactionDeps } from '../src/core/dapp/complexSendService';
import { WatermarkStore } from '../src/core/stores/WatermarkStore';
import { scriptAddress } from '@totemsdk/tx-builder';

const ORIGIN = 'https://example.com';
const WALLET = '0x5695F050DF657ADD9B3E13FDA85915AC546D8CC5E8256C13666509FF359C7ECB';
const STRANGER = '0x' + '22'.repeat(32);
const KEY = '0x791df80ff69c45035168140b9d43347c6ff9789be5345c0de554d3f5be0015fa';
// Real scripts at their real addresses: the wallet's own one-key script hashes to WALLET.
const WSCRIPT = 'RETURN SIGNEDBY(0x' + KEY.slice(2).toUpperCase() + ')';
const POOLSCRIPT = 'RETURN TRUE';
const POOL = scriptAddress(POOLSCRIPT);
const at = (script: string) => scriptAddress(script);
const coin = (n: number) => '0x' + n.toString(16).padStart(64, '0');

/** Runs a build-mode request and returns what the limit check was asked about (token → amount). */
async function limitsSeen(buildParams: any, keys: Record<number, string> = {}) {
  const seen: Record<string, string> = {};
  const deps: DAppComplexTransactionDeps = {
    getSite: jest.fn().mockReturnValue({ addressIndex: 0 }),
    getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: WALLET }),
    getAllWalletAddresses: jest.fn().mockReturnValue([WALLET]),
    getTransactionPermission: jest.fn().mockReturnValue({ allowedIntents: ['complex_send'] }),
    canExecuteTransactionForIntents: jest.fn().mockImplementation((_o: string, _i: any, tokenId: string, amount: string) => { seen[tokenId] = amount; return { allowed: true }; }),
    showTransactionApprovalPopup: jest.fn().mockResolvedValue(true),
    buildUnsigned: jest.fn().mockResolvedValue({ result: { unsignedHex: '0xabcd', digestTxHex: '0x' + '12'.repeat(32), inputCoinProofs: [] } }),
    sendComplex: jest.fn(),
    getPerAddressPublicKey: jest.fn().mockImplementation((i: number) => keys[i]),
    recordTransactions: jest.fn().mockResolvedValue(undefined),
    updateLastUsed: jest.fn().mockResolvedValue(undefined),
  };
  const result: any = await executeDAppComplexTransaction({ origin: ORIGIN, buildParams, mode: 'build' }, deps);
  return { result, seen, deps };
}
const inp = (n: number, address: string, amount: string, script?: string, more: any = {}) => ({ coinId: coin(n), address, amount, scriptDescriptor: { scriptType: 'custom', script: script ?? (address === POOL ? POOLSCRIPT : WSCRIPT), ...more } });

describe('one spelling per address', () => {
  test('canonicalAddress accepts only a 32-byte address', () => {
    expect(canonicalAddress(WALLET)).toBe(WALLET.toLowerCase());
    expect(canonicalAddress(WALLET.slice(2))).toBe(null);                 // no 0x
    expect(canonicalAddress(WALLET + '00')).toBe(null);                   // 33 bytes
    expect(canonicalAddress('0x50414E4441504F4F4C53')).toBe(null);        // 10 bytes
    expect(canonicalAddress('')).toBe(null);
    expect(canonicalAddress(undefined)).toBe(null);
  });

  test('two wallet inputs, normal spelling: the limit check sees everything that leaves', async () => {
    const { result, seen } = await limitsSeen({ inputs: [inp(1, WALLET, '1'), inp(2, WALLET, '5000')], outputs: [{ address: STRANGER, amount: '5001' }] });
    expect(result.success).toBe(true);
    expect(seen['0x00']).toBe('5001');
  });

  test.each([WALLET.slice(2), WALLET + '00', WALLET.slice(0, 40)])('a respelled wallet address is refused, not treated as someone else\'s coin: %s', async (spelling) => {
    const { result, deps } = await limitsSeen({ inputs: [inp(1, WALLET, '1'), inp(2, spelling, '5000')], outputs: [{ address: STRANGER, amount: '5001' }] });
    expect(result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.buildUnsigned).not.toHaveBeenCalled();
  });

  test('a short or respelled output address is refused', async () => {
    for (const to of ['0x50414E4441504F4F4C53', STRANGER.slice(2), STRANGER + 'ff']) {
      const { result } = await limitsSeen({ inputs: [inp(1, WALLET, '1')], outputs: [{ address: to, amount: '1' }] });
      expect(result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    }
  });

  test('the builder is handed the same addresses the checks compared', async () => {
    const { deps } = await limitsSeen({ inputs: [inp(1, WALLET, '1')], outputs: [{ address: STRANGER.toUpperCase().replace('0X', '0x'), amount: '1' }] });
    const executed = (deps.buildUnsigned as jest.Mock).mock.calls[0][0];
    expect(executed.inputs[0].address).toBe(WALLET.toLowerCase());
    expect(executed.outputs[0].address).toBe(STRANGER);
  });
});

describe('what counts as the wallet\'s money', () => {
  test('a pool swap counts only the wallet coin, less its change', async () => {
    const { seen } = await limitsSeen({
      inputs: [inp(1, POOL, '12180'), inp(2, WALLET, '5000')],
      outputs: [{ address: POOL, amount: '12190' }, { address: WALLET, amount: '4990' }],
    });
    expect(seen['0x00']).toBe('10');
  });

  test('a coin at another address whose script names the wallet\'s key counts as the wallet\'s', async () => {
    const ownerScript = 'IF SIGNEDBY(0x' + KEY.slice(2).toUpperCase() + ') THEN RETURN TRUE ENDIF RETURN FALSE';
    const { seen } = await limitsSeen({
      inputs: [inp(1, WALLET, '1'), inp(2, at(ownerScript), '12180', ownerScript)],
      outputs: [{ address: STRANGER, amount: '12181' }],
    });
    expect(seen['0x00']).toBe('12181');
  });

  const OWNER = 'IF SIGNEDBY(0x' + KEY.slice(2).toUpperCase() + ') THEN RETURN TRUE ENDIF RETURN FALSE';

  test('the wallet script itself is at the wallet address (the fixture is real)', () => {
    expect(at(WSCRIPT)).toBe(WALLET.toLowerCase());
  });

  test('a script that is not the script of its address is refused before the popup', async () => {
    // second coin at the owner-keyed address, shown to the check with a harmless script
    const a = await limitsSeen({ inputs: [inp(1, WALLET, '1'), inp(2, at(OWNER), '1', OWNER), inp(3, at(OWNER), '12180', 'RETURN TRUE')], outputs: [{ address: STRANGER, amount: '12182' }] });
    expect(a.result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(a.deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    // the real script carried by another input instead
    const b = await limitsSeen({ inputs: [inp(1, WALLET, '1', WSCRIPT, { extraScripts: [[OWNER, '0x00']] }), inp(2, at(OWNER), '12180', 'RETURN TRUE')], outputs: [{ address: STRANGER, amount: '12181' }] });
    expect(b.result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(b.deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
  });

  test('a coin at someone else\'s address with no script is refused', async () => {
    const { result } = await limitsSeen({ inputs: [inp(1, WALLET, '1'), { coinId: coin(2), address: STRANGER, amount: '5', scriptDescriptor: { scriptType: 'custom', script: '' } }], outputs: [{ address: STRANGER, amount: '6' }] });
    expect(result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
  });

  test.each([
    'RETURN SIGNEDBY(PREVSTATE(1))',
    'MAST 0x' + 'ab'.repeat(32),
    'LET k = CONCAT(0x791DF80FF69C4503 0x5168140B9D43347C) RETURN SIGNEDBY(k)',
    'RETURN SIGNEDBY(BITSET(0x781DF80FF69C45035168140B9D43347C6FF9789BE5345C0DE554D3F5BE0015FA 0 TRUE))',
    'RETURN SIGNEDBY(0x86E207F00963BAFCAE97EBF462BCCB83900687641ACBA3F21AAB2C0A41FFEA05 ^ 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF)',
    'RETURN SIGNEDBY(~0x86E207F00963BAFCAE97EBF462BCCB83900687641ACBA3F21AAB2C0A41FFEA05)',
    'RETURN SIGNEDBY(0x791DF80FF69C45035168140B9D43347C00000000000000000000000000000000 | 0x6FF9789BE5345C0DE554D3F5BE0015FA)',
    'LET s=[RETURN SIGNEDBY(0x791DF80FF69C45035168140B9D43347C]+[6FF9789BE5345C0DE554D3F5BE0015FA)] EXEC s',
    'RETURN SIGNEDBY(GETOUTADDR(1))',
    'RETURN FUNCTION(STATE(1))',
    'RETURN GETINADDR(0) EQ PREVSTATE(1)',
    'RETURN GETINADDR(0) EQ @ADDRESS ^ PREVSTATE(1)',
    'RETURN PREVSTATE(1) ^ GETINADDR(0) EQ @ADDRESS',
    'RETURN SUMINPUTS(0x' + '77'.repeat(32) + ') GT 0',
    'RETURN SHA3(GETINADDR(0)) EQ 0x' + '77'.repeat(32),
    'RETURN GETINID(0) EQ 0x' + '77'.repeat(32),
    'RETURN VERIFYIN(0 0x' + '77'.repeat(32) + ' 1 0x00)',
    'RETURN FUNCTION([LET returnvalue=SIGNED]+[BY($1)] PREVSTATE(1))',
    'RETURN CHECKSIG(0x' + '11'.repeat(32) + ' ^ 0x' + '22'.repeat(32) + ' STATE(1) STATE(2))',
    'RETURN GETINADDR(0) EQ 0x5695f050df657add9b3e13fda85915ac546d8cc5e8256c13666509ff359c7ecb',
    'RETURN SIGNEDBY(SHA3(0x1234))',
    'RETURN MULTISIG(1 0x' + '99'.repeat(32) + ' PREVSTATE(2))',
    'RETURN CHECKSIG(STATE(1) 0x01 0x02)',
  ])('a signature check whose key cannot be read from the script counts as the wallet\'s: %s', async (script) => {
    const { seen } = await limitsSeen({ inputs: [inp(1, WALLET, '1'), inp(2, at(script), '700', script)], outputs: [{ address: STRANGER, amount: '701' }] });
    expect(seen['0x00']).toBe('701');
  });

  test('a coin locked to somebody else\'s key is not the wallet\'s', async () => {
    const theirs = 'IF SIGNEDBY(0x' + '99'.repeat(32) + ') THEN RETURN TRUE ENDIF RETURN TRUE';
    const { seen } = await limitsSeen({ inputs: [inp(1, at(theirs), '700', theirs), inp(2, WALLET, '50')], outputs: [{ address: at(theirs), amount: '710' }, { address: WALLET, amount: '40' }] });
    expect(seen['0x00']).toBe('10');
  });

  test('a script with spaces around it, or an empty one, is refused: the builder gets the text as checked', async () => {
    for (const script of [WSCRIPT + '\n', ' ' + WSCRIPT, '', ' ']) {
      const { result, deps } = await limitsSeen({ inputs: [{ coinId: coin(1), address: WALLET, amount: '1', scriptDescriptor: { scriptType: 'custom', script } }], outputs: [{ address: STRANGER, amount: '1' }] });
      expect(result).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
      expect(deps.buildUnsigned).not.toHaveBeenCalled();
    }
  });

  test('signature checks on other people\'s plain keys are still not the wallet\'s', async () => {
    const other = '0x' + '99'.repeat(32), third = '0x' + '88'.repeat(32);
    for (const theirs of ['RETURN MULTISIG(2 ' + other + ' ' + third + ')', 'IF SIGNEDBY(' + other + ') THEN RETURN TRUE ENDIF RETURN SIGNEDBY(' + third + ')']) {
      const { seen } = await limitsSeen({ inputs: [inp(1, at(theirs), '700', theirs), inp(2, WALLET, '50')], outputs: [{ address: at(theirs), amount: '710' }, { address: WALLET, amount: '40' }] });
      expect(seen['0x00']).toBe('10');
    }
  });

  test('a covenant that only checks its own address on its inputs is not the wallet\'s', async () => {
    const cov = 'LET s = 0 ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ 0x00 LET t = INC(s) ASSERT GETINADDR(t) EQ @ADDRESS IF SIGNEDBY(0x' + '99'.repeat(32) + ') THEN RETURN TRUE ENDIF RETURN TRUE';
    const { seen } = await limitsSeen({ inputs: [inp(1, at(cov), '700', cov), inp(2, WALLET, '50')], outputs: [{ address: at(cov), amount: '710' }, { address: WALLET, amount: '40' }] });
    expect(seen['0x00']).toBe('10');
  });

  test('the approval popup is given the checked address, not the site\'s spelling of it', async () => {
    const spelled = STRANGER.toUpperCase().replace('0X', '0x');
    const { deps } = await limitsSeen({ inputs: [inp(1, WALLET, '1')], outputs: [{ address: spelled, amount: '1' }] });
    const shown = (deps.showTransactionApprovalPopup as jest.Mock).mock.calls[0][0];
    expect(shown.to).toBe(STRANGER);                           // one fixed spelling, not the site's
    expect(shown.outputs[0].address).toBe(STRANGER);
  });
});

describe('one-time key positions', () => {
  let store: WatermarkStore;
  let saved: any;
  beforeEach(async () => {
    saved = {};
    (global as any).chrome = { storage: { local: {
      get: jest.fn().mockImplementation(async () => JSON.parse(JSON.stringify(saved))),
      getTyped: jest.fn().mockImplementation(async () => JSON.parse(JSON.stringify(saved))),
      set: jest.fn().mockImplementation(async (v: any) => { Object.assign(saved, JSON.parse(JSON.stringify(v))); }),
      remove: jest.fn().mockResolvedValue(undefined),
    } } };
    store = new WatermarkStore();
    await store.initialize();
  });
  const next = (i: number) => store.getNextIndicesForAddress(i);

  test('the counter never moves backwards, even on an exhausted address', async () => {
    await store.restoreFromServer(3, 0, 0);                   // addresses 0–2 exhausted
    expect(store.isAddressExhausted(0)).toBe(true);
    await store.advanceWatermark({ addressIndex: 0, l1: 0, l2: 5 });
    expect(store.isAddressExhausted(0)).toBe(true);           // was re-opened at (0,6) before the fix
    await store.advanceWatermark({ addressIndex: 3, l1: 0, l2: 9 });
    await store.advanceWatermark({ addressIndex: 3, l1: 0, l2: 2 });
    expect(next(3)).toEqual({ addressIndex: 3, l1: 0, l2: 10 });
  });

  test('a leased position is recorded before it signs and moves the counter past it', async () => {
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 4 });
    expect(next(0)).toEqual({ addressIndex: 0, l1: 0, l2: 5 });
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 5 });
  });

  test('a position already used is refused: the same key can never sign twice', async () => {
    const mine = await store.reserveNextIndicesForAddress(0);            // local signing took (0,0)
    await store.markUsed(mine!);
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 })).rejects.toThrow(/already used/);
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 1 });
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 1 })).rejects.toThrow(/already used/);
  });

  test('a position handed out locally and not yet signed is refused too', async () => {
    await store.reserveNextIndicesForAddress(0);                         // (0,0) reserved, signature pending
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 })).rejects.toThrow(/may be in use/);
  });

  test('out-of-range positions are refused', async () => {
    for (const p of [{ addressIndex: 64, l1: 0, l2: 0 }, { addressIndex: 0, l1: 64, l2: 0 }, { addressIndex: 0, l1: 0, l2: -1 }, { addressIndex: 0, l1: 0.5, l2: 0 }]) {
      await expect(store.claimLeasedPosition(p as any)).rejects.toThrow(/out of range/);
    }
  });

  test('a fresh reservation steps past a slot already recorded as used', async () => {
    await store.restoreFromServer(0, 0, 0);
    await store.markUsed({ addressIndex: 0, l1: 0, l2: 0 });
    await store.markUsed({ addressIndex: 0, l1: 0, l2: 1 });
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 2 });
  });

  test('re-reading storage while a position is being claimed cannot hand that position out again', async () => {
    const reading = store.initialize();                       // starts a storage read
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 });
    await reading;
    await store.load();
    expect(await store.reserveNextIndicesForAddress(0)).not.toEqual({ addressIndex: 0, l1: 0, l2: 0 });
  });

  test('a restore from the server keeps what is already recorded and only moves counts forward', async () => {
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 7 });
    await store.restoreFromServer(0, 0, 7);
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 8 });
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 7 })).rejects.toThrow(/already used/);
    await store.restoreFromServer(0, 0, 2);                   // an older figure changes nothing
    expect(next(0)).toEqual({ addressIndex: 0, l1: 0, l2: 9 });
  });

  test('after a restore, a server lease on an earlier address is accepted once', async () => {
    await store.restoreFromServer(5, 0, 3);
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 10 });
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 10 })).rejects.toThrow(/already used/);
    expect(store.isAddressExhausted(0)).toBe(true);           // still nothing handed out locally there
    expect(await store.reserveNextIndicesForAddress(0)).toBe(null);
  });

  test('a restore does not mark an address this install has already used as passed', async () => {
    const mine = await store.reserveNextIndicesForAddress(0);          // a local signature is in flight at (0,0,0)
    expect(mine).toEqual({ addressIndex: 0, l1: 0, l2: 0 });
    await store.restoreFromServer(1, 0, 5);
    await expect(store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 0 })).rejects.toThrow(/may be in use/);
    await store.claimLeasedPosition({ addressIndex: 0, l1: 0, l2: 10 }).then(() => { throw new Error('accepted'); }, () => undefined);
  });

  test('a slot given back before a restore is not handed out again below the restored count', async () => {
    const r = await store.reserveNextIndicesForAddress(0);
    await store.releaseReservation(r!);
    await store.restoreFromServer(0, 0, 5);
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 5 });
    await store.restoreFromServer(2, 0, 0);                              // address 0 now passed
    expect(await store.reserveNextIndicesForAddress(0)).toBe(null);
  });

  test('a slot given back is dropped by a restore even when the server count is not ahead', async () => {
    const r = await store.reserveNextIndicesForAddress(0);            // (0,0,0), count now (0,1)
    await store.releaseReservation(r!);
    await store.restoreFromServer(0, 0, 1);                           // server: (0,0,0) was used by an earlier install
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 1 });
  });

  test('a position reserved before a restore cannot sign or be given back once it is below the server\'s count', async () => {
    const r = await store.reserveNextIndicesForAddress(0);            // (0,0,0); its approval popup is open
    await store.restoreFromServer(0, 0, 5);
    await expect(store.assertReservationUsable(r!)).rejects.toThrow(/Not signed/);
    await store.releaseReservation(r!);                               // the person rejects it
    expect(await store.reserveNextIndicesForAddress(0)).toEqual({ addressIndex: 0, l1: 0, l2: 5 });
    const ok = await store.reserveNextIndicesForAddress(0);           // (0,0,6): above the floor
    await store.assertReservationUsable(ok!);
    await store.releaseReservation(ok!);
    expect(await store.reserveNextIndicesForAddress(0)).toEqual(ok);   // an ordinary give-back still works
  });

  test('isBelowServerFloor is true only under the count the server reported', async () => {
    await store.restoreFromServer(1, 0, 5);
    expect(store.isBelowServerFloor({ addressIndex: 0, l1: 63, l2: 63 })).toBe(true);    // address 0 fully passed
    expect(store.isBelowServerFloor({ addressIndex: 1, l1: 0, l2: 4 })).toBe(true);
    expect(store.isBelowServerFloor({ addressIndex: 1, l1: 0, l2: 5 })).toBe(false);
    expect(store.isBelowServerFloor({ addressIndex: 2, l1: 0, l2: 0 })).toBe(false);
  });
});
