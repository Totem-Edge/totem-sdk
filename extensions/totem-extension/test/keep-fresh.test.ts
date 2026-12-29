import './setup';

// @noble/hashes is ESM-only and Jest leaves it untransformed, so the hash is supplied by Node here.
// It is the real SHA3-256, so script addresses in these tests are the real ones.
jest.mock('@noble/hashes/sha3.js', () => {
  const { createHash } = require('crypto');
  const sha3_256: any = (data: Uint8Array) => new Uint8Array(createHash('sha3-256').update(data).digest());
  return { sha3_256 };
});

import { scriptAddress } from '@totemsdk/tx-builder';
import { mxToHex } from '../src/core/utils/minima-base32';
import {
  matchKeepFresh, poolParams, refusal, newGrant, readGrants, periodDaysValid, standingText,
  KF_MIN_GAP_MS, KF_SIGNATURE_RESERVE, KF_REGISTRY, KF_DUST,
} from '../src/core/dapp/keepFresh';

const KEY = '0x791DF80FF69C45035168140B9D43347C6FF9789BE5345C0DE554D3F5BE0015FA';
const WSCRIPT = 'RETURN SIGNEDBY(' + KEY + ')';
const WALLET = scriptAddress(WSCRIPT);                     // the wallet's real address for that key
const TOK = '0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90';
const KMIN = '234';
const TEMPLATE =
  'IF SIGNEDBY($OPK) THEN IF VERIFYOUT(@INPUT $OADR @AMOUNT @TOKENID FALSE) THEN RETURN TRUE ENDIF ' +
  'RETURN GETOUTADDR(@INPUT) EQ @ADDRESS AND GETOUTTOK(@INPUT) EQ @TOKENID AND GETOUTAMT(@INPUT) GTE @AMOUNT ENDIF ' +
  'IF @TOKENID EQ 0x00 THEN ASSERT @INPUT % 2 EQ 0 LET s=@INPUT+1 ' +
  'ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ $TOK ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ $TOK ' +
  'LET x=@AMOUNT LET y=GETINAMT(s) LET nx=GETOUTAMT(@INPUT) LET ny=GETOUTAMT(s) ASSERT VERIFYOUT(@INPUT @ADDRESS nx 0x00 FALSE) ' +
  'ELSE ASSERT @TOKENID EQ $TOK AND @INPUT % 2 EQ 1 LET s=@INPUT-1 ' +
  'ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ 0x00 ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ 0x00 ' +
  'LET y=@AMOUNT LET x=GETINAMT(s) LET ny=GETOUTAMT(@INPUT) LET nx=GETOUTAMT(s) ASSERT VERIFYOUT(@INPUT @ADDRESS ny $TOK FALSE) ENDIF ' +
  'LET dx=nx-x LET dy=ny-y LET fx=MAX(dx 0)*5/1000 LET fy=MAX(dy 0)*5/1000 RETURN (nx-fx)*(ny-fy) GTE MAX(x*y $KMIN)';
const poolScript = (opk = KEY, oadr = WALLET.toUpperCase().replace('0X', '0x'), tok = TOK, kmin = KMIN) =>
  TEMPLATE.split('$OPK').join(opk).split('$OADR').join(oadr).split('$TOK').join(tok).split('$KMIN').join(kmin);
const SCRIPT = poolScript();
const POOL = scriptAddress(SCRIPT);
const id = (n: number) => '0x' + n.toString(16).padStart(64, '0').toUpperCase();
const toHex = (mx: string) => mxToHex(mx);

/** The request exactly as the page's buildRefresh writes it. */
function request(over: (bp: any) => void = () => {}) {
  const cov = { scriptType: 'custom', script: SCRIPT };
  const mine = { scriptType: 'signedby', script: WSCRIPT, wotsRootPublicKey: KEY.toLowerCase() };
  const bp: any = {
    inputs: [
      { coinId: id(1), address: POOL, amount: '386.98377514127', tokenId: '0x00', scriptDescriptor: cov },
      { coinId: id(2), address: POOL, amount: '0.0000000000000000000000000000107515625', tokenId: TOK, scriptDescriptor: cov },
      { coinId: id(3), address: WALLET, amount: '1193.59729409363', tokenId: '0x00', scriptDescriptor: mine },
    ],
    outputs: [
      { address: POOL, amount: '386.98377514127', tokenId: '0x00' },
      { address: POOL, amount: '0.0000000000000000000000000000107515625', tokenId: TOK },
      { address: KF_REGISTRY.toUpperCase().replace('0X', '0x'), amount: KF_DUST, tokenId: '0x00', storeState: true },
      { address: WALLET, amount: '1193.59729409263', tokenId: '0x00' },
    ],
    transactionState: [
      { port: 0, value: KEY, type: 'hex' }, { port: 1, value: '0x505031', type: 'hex' }, { port: 2, value: TOK, type: 'hex' },
      { port: 3, value: WALLET, type: 'hex' }, { port: 4, value: KEY, type: 'hex' }, { port: 5, value: KMIN, type: 'number' },
    ],
  };
  over(bp);
  return bp;
}
const match = (bp: any, wallet = WALLET) => matchKeepFresh(bp, wallet, toHex);
const good = (bp: any) => { const r = match(bp) as any; expect(r.error).toBeUndefined(); return r.ok; };
const bad = (bp: any, re?: RegExp) => { const r = match(bp) as any; expect(r.ok).toBeUndefined(); if (re) expect(r.error).toMatch(re); };

describe('poolParams', () => {
  test('reads the four parameters of a real pool script', () => {
    expect(poolParams(SCRIPT)).toEqual({ opk: KEY, oadr: WALLET.toUpperCase().replace('0X', '0x'), tok: TOK, kmin: KMIN });
  });
  test('one changed character is not a pool', () => {
    expect(poolParams(SCRIPT.replace('*5/1000', '*4/1000'))).toBeNull();
    expect(poolParams(SCRIPT + ' ')).toBeNull();
    expect(poolParams('RETURN TRUE')).toBeNull();
    expect(poolParams(undefined)).toBeNull();
  });
});

describe('matchKeepFresh: the node app\'s refresh is recognised', () => {
  test('the page\'s own request', () => {
    const m = good(request());
    expect(m.pool).toBe(POOL.toLowerCase());
    expect(m.wallet).toBe(WALLET.toLowerCase());
    expect(m.kmin).toBe(KMIN);
  });
  test('several wallet coins joined, change exact', () => {
    good(request((bp) => {
      bp.inputs.push({ coinId: id(4), address: WALLET, amount: '2.5', tokenId: '0x00', scriptDescriptor: bp.inputs[2].scriptDescriptor });
      bp.outputs[3].amount = '1196.09729409263';
    }));
  });
  test('no change output when the wallet coin is exactly the dust', () => {
    good(request((bp) => { bp.inputs[2].amount = KF_DUST; bp.outputs.pop(); }));
  });
  test('trailing zeros in an amount do not matter', () => {
    good(request((bp) => { bp.outputs[0].amount = '386.983775141270'; }));
  });
  test('the pandapools field is allowed', () => {
    good(request((bp) => { bp.pandapools = { auto: true }; }));
  });
});

describe('matchKeepFresh: anything else is refused', () => {
  test('pool MINIMA reduced', () => bad(request((bp) => { bp.outputs[0].amount = '386'; }), /output 0/));
  test('pool token reduced', () => bad(request((bp) => { bp.outputs[1].amount = '0.00000000000000000000000000001'; }), /output 1/));
  test('pool coin sent to the wallet instead', () => bad(request((bp) => { bp.outputs[0].address = WALLET; }), /output 0/));
  test('pool coin sent to a stranger', () => bad(request((bp) => { bp.outputs[1].address = '0x' + '22'.repeat(32); }), /output 1/));
  test('change short: MINIMA would be burnt', () => bad(request((bp) => { bp.outputs[3].amount = '1000'; }), /exactly the rest/));
  test('change too large', () => bad(request((bp) => { bp.outputs[3].amount = '1193.6'; }), /exactly the rest/));
  test('change to a stranger', () => bad(request((bp) => { bp.outputs[3].address = '0x' + '22'.repeat(32); }), /output 3/));
  test('change left out', () => bad(request((bp) => { bp.outputs.pop(); }), /not returned/));
  test('an extra output', () => bad(request((bp) => { bp.outputs.push({ address: '0x' + '22'.repeat(32), amount: '1', tokenId: '0x00' }); }), /three or four/));
  test('a second announcement in place of change', () => bad(request((bp) => { bp.outputs[3] = { ...bp.outputs[2] }; }), /output 3/));
  test('announcement of another amount', () => bad(request((bp) => { bp.outputs[2].amount = '1'; }), /output 2/));
  test('announcement without state', () => bad(request((bp) => { delete bp.outputs[2].storeState; }), /output 2/));
  test('a reserve that keeps state', () => bad(request((bp) => { bp.outputs[0].storeState = true; }), /output 0/));
  test('an output with its own state', () => bad(request((bp) => { bp.outputs[0].state = []; }), /field a refresh never has/));
  test('a wallet token coin as input', () => bad(request((bp) => { bp.inputs[2].tokenId = TOK; }), /not MINIMA/));
  test('a wallet coin at another address', () => bad(request((bp) => { bp.inputs[2].address = '0x' + '22'.repeat(32); }), /connected address/));
  test('too many wallet coins', () => bad(request((bp) => { for (let i = 0; i < 8; i++) bp.inputs.push({ ...bp.inputs[2], coinId: id(10 + i) }); }), /wallet coins/));
  test('only the pool coins', () => bad(request((bp) => { bp.inputs.pop(); }), /wallet coins/));
  test('the same coin twice', () => bad(request((bp) => { bp.inputs.push({ ...bp.inputs[2] }); }), /repeated/));
  test('a wallet input naming another key', () => bad(request((bp) => { bp.inputs[2].scriptDescriptor = { ...bp.inputs[2].scriptDescriptor, wotsRootPublicKey: '0x' + '47'.repeat(32) }; }), /another key/));
  test('a wallet input under another script', () => bad(request((bp) => { bp.inputs[2].scriptDescriptor = { scriptType: 'signedby', script: 'RETURN TRUE' }; }), /own key/));
  test('a pool coin given as another script type', () => bad(request((bp) => { bp.inputs[0].scriptDescriptor = { scriptType: 'mast', script: SCRIPT }; }), /custom/));
  test('extra script fields on a pool coin', () => bad(request((bp) => { bp.inputs[0].scriptDescriptor = { scriptType: 'custom', script: SCRIPT, extraScripts: {} }; }), /script field/));
  test('a proof supplied by the page', () => bad(request((bp) => { bp.inputs[0].coinProof = '0x00'; }), /field a refresh never has/));
  test('pool coins in the wrong order', () => bad(request((bp) => { [bp.inputs[0], bp.inputs[1]] = [bp.inputs[1], bp.inputs[0]]; })));
  test('two different pools', () => bad(request((bp) => { bp.inputs[1].scriptDescriptor = { scriptType: 'custom', script: poolScript(KEY, undefined, TOK, '235') }; }), /same pool/));
  test('a script that is not a pool', () => bad(request((bp) => { bp.inputs[0].scriptDescriptor = { scriptType: 'custom', script: 'RETURN TRUE' }; bp.inputs[1].scriptDescriptor = bp.inputs[0].scriptDescriptor; }), /not a PandaPools pool/));
  test('pool coin stated at another address than its script', () => bad(request((bp) => { bp.inputs[0].address = '0x' + '22'.repeat(32); }), /pool's address/));
  test('someone else\'s pool (owner key is not this wallet\'s)', () => {
    const other = '0x' + '47'.repeat(32).toUpperCase(), s = poolScript(other);
    bad(request((bp) => { for (const i of [0, 1]) { bp.inputs[i].scriptDescriptor = { scriptType: 'custom', script: s }; bp.inputs[i].address = scriptAddress(s); } for (const i of [0, 1]) bp.outputs[i].address = scriptAddress(s); bp.transactionState[0].value = other; bp.transactionState[4].value = other; }), /not owned/);
  });
  test('own key but payout to a stranger', () => {
    const s = poolScript(KEY, '0x' + '22'.repeat(32).toUpperCase());
    bad(request((bp) => { for (const i of [0, 1]) { bp.inputs[i].scriptDescriptor = { scriptType: 'custom', script: s }; bp.inputs[i].address = scriptAddress(s); bp.outputs[i].address = scriptAddress(s); } bp.transactionState[3].value = '0x' + '22'.repeat(32); }), /pay out/);
  });
  test('the connected address is another of the wallet\'s', () => {
    const r = match(request(), '0x' + '33'.repeat(32)) as any;
    expect(r.ok).toBeUndefined();
  });
  test('state describing another pool', () => bad(request((bp) => { bp.transactionState[5].value = '999'; }), /state port 5/));
  test('state with a port missing', () => bad(request((bp) => { bp.transactionState.pop(); }), /ports 0 to 5/));
  test('state ports out of order', () => bad(request((bp) => { bp.transactionState.reverse(); }), /state port/));
  test('an extra top-level field', () => bad(request((bp) => { bp.burn = '5'; }), /field a refresh never has/));
  test('an amount that is not a plain number', () => bad(request((bp) => { bp.inputs[2].amount = '1e3'; }), /plain number/));
  test('a negative amount', () => bad(request((bp) => { bp.outputs[3].amount = '-1'; }), /plain number/));
});

describe('refusal: when an unattended refresh may be signed', () => {
  const m = (matchKeepFresh(request(), WALLET, toHex) as any).ok;
  const ORIGIN = 'http://127.0.0.1:5173', NOW = 1_800_000_000_000;
  const grant = (days = 7) => newGrant(ORIGIN, m, days, NOW);

  test('a fresh grant allows it', () => expect(refusal(grant(), ORIGIN, m, NOW + 1000, 4000)).toBeNull());
  test('no grant', () => expect(refusal(undefined, ORIGIN, m, NOW, 4000)).toMatch(/no standing approval/));
  test('another site', () => expect(refusal(grant(), 'https://evil.example', m, NOW, 4000)).toMatch(/another site/));
  test('another pool', () => expect(refusal(grant(), ORIGIN, { ...m, pool: '0x' + '44'.repeat(32) }, NOW, 4000)).toMatch(/another pool/));
  test('another floor', () => expect(refusal(grant(), ORIGIN, { ...m, kmin: '235' }, NOW, 4000)).toMatch(/another pool/));
  test('ended', () => expect(refusal(grant(1), ORIGIN, m, NOW + 86400000, 4000)).toMatch(/ended/));
  test('one millisecond before the end', () => expect(refusal(grant(1), ORIGIN, m, NOW + 86400000 - 1, 4000)).toBeNull());
  test('until cancelled never ends', () => expect(refusal(grant(0), ORIGIN, m, NOW + 5000 * 86400000, 4000)).toBeNull());
  test('too soon after the last one', () => {
    const g = { ...grant(), lastAt: NOW };
    expect(refusal(g, ORIGIN, m, NOW + KF_MIN_GAP_MS - 1, 4000)).toMatch(/four hours/);
    expect(refusal(g, ORIGIN, m, NOW + KF_MIN_GAP_MS, 4000)).toBeNull();
  });
  test('clock moved backwards', () => expect(refusal({ ...grant(), lastAt: NOW + 10 }, ORIGIN, m, NOW, 4000)).toMatch(/clock/));
  test('signature reserve', () => {
    expect(refusal(grant(), ORIGIN, m, NOW, KF_SIGNATURE_RESERVE)).toMatch(/one-time signatures/);
    expect(refusal(grant(), ORIGIN, m, NOW, KF_SIGNATURE_RESERVE + 1)).toBeNull();
    expect(refusal(grant(), ORIGIN, m, NOW, NaN)).toMatch(/one-time signatures/);
  });
  test('a malformed stored grant is no grant', () => expect(refusal({ ...grant(), until: -1 } as any, ORIGIN, m, NOW, 4000)).toMatch(/no standing approval/));
});

describe('stored grants and periods', () => {
  const m = (matchKeepFresh(request(), WALLET, toHex) as any).ok;
  test('ended and malformed entries are dropped', () => {
    const a = newGrant('o', m, 1, 1000), b = newGrant('o', m, 0, 1000);
    expect(readGrants([a, b, { junk: 1 }, null], 1000 + 86400000)).toEqual([b]);
    expect(readGrants('nope', 0)).toEqual([]);
  });
  test('only the offered periods', () => {
    expect([1, 7, 30, 90, 0].every(periodDaysValid)).toBe(true);
    expect([2, -1, 365, '7', null, undefined, 0.5].some(periodDaysValid)).toBe(false);
  });
  test('the window text names the pool in full and the period', () => {
    const t = standingText(m, 7);
    expect(t).toContain(m.pool);
    expect(t).toContain('for 1 week');
    expect(standingText(m, 0)).toContain('until you cancel it');
  });
});

// ---------------------------------------------------------------------------------------------------
// Through the wallet's real send service.
import { executeDAppComplexTransaction, type DAppComplexTransactionDeps } from '../src/core/dapp/complexSendService';

describe('the send service under a standing keep-fresh approval', () => {
  const ORIGIN = 'http://127.0.0.1:5173';
  function rig(over: Partial<DAppComplexTransactionDeps> = {}) {
    const s = { now: 1_800_000_000_000, stored: undefined as any, left: 4000, approve: true };
    const deps: DAppComplexTransactionDeps = {
      getSite: jest.fn().mockReturnValue({ addressIndex: 0 }),
      getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: WALLET }),
      getAllWalletAddresses: jest.fn().mockReturnValue([WALLET]),
      getTransactionPermission: jest.fn().mockReturnValue({ allowedIntents: ['complex_send'] }),
      canExecuteTransactionForIntents: jest.fn().mockReturnValue({ allowed: true }),
      showTransactionApprovalPopup: jest.fn().mockImplementation(async () => s.approve),
      buildUnsigned: jest.fn(),
      sendComplex: jest.fn().mockResolvedValue({ result: { txpowid: '0x' + 'ab'.repeat(32) } }),
      getPerAddressPublicKey: jest.fn().mockReturnValue(KEY),
      recordTransactions: jest.fn().mockResolvedValue(undefined),
      updateLastUsed: jest.fn().mockResolvedValue(undefined),
      keepFresh: {
        now: () => s.now,
        list: async () => s.stored,
        save: async (list) => { s.stored = JSON.parse(JSON.stringify(list)); },
        signaturesLeft: async () => s.left,
      },
      ...over,
    };
    const run = (pandapools: any, change: (bp: any) => void = () => {}, mode: 'submit' | 'build' = 'submit') =>
      executeDAppComplexTransaction({ origin: ORIGIN, mode, buildParams: request((bp) => { if (pandapools !== undefined) bp.pandapools = pandapools; change(bp); }) }, deps) as Promise<any>;
    return { s, deps, run };
  }

  test('unattended with no approval stored: refused quietly, nothing signed, no window', async () => {
    const { deps, run } = rig();
    const r = await run({ auto: true });
    expect(r).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('asking for a period shows the wallet\'s own words, and approval stores it', async () => {
    const { s, deps, run } = rig();
    const r = await run({ keepFreshDays: 7 });
    expect(r).toMatchObject({ success: true, keepFreshGranted: { pool: POOL.toLowerCase(), until: s.now + 7 * 86400000 } });
    const shown = (deps.showTransactionApprovalPopup as jest.Mock).mock.calls[0][0];
    expect(shown.standing).toContain('STANDING APPROVAL');
    expect(shown.standing).toContain(POOL.toLowerCase());
    expect(shown.standing).toContain('for 1 week');
    expect(s.stored).toHaveLength(1);
    expect(s.stored[0]).toMatchObject({ origin: ORIGIN, pool: POOL.toLowerCase(), lastAt: 0, count: 0 });
    expect(r.keepFresh).toBeUndefined();
  });

  test('rejecting the window stores nothing', async () => {
    const { s, deps, run } = rig();
    s.approve = false;
    const r = await run({ keepFreshDays: 0 });
    expect(r).toMatchObject({ success: false, errorCode: 'USER_REJECTED' });
    expect(s.stored).toBeUndefined();
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('an ordinary keep-fresh shows no standing text and stores nothing', async () => {
    const { s, deps, run } = rig();
    const r = await run(undefined);
    expect(r.success).toBe(true);
    expect((deps.showTransactionApprovalPopup as jest.Mock).mock.calls[0][0].standing).toBeUndefined();
    expect(s.stored).toBeUndefined();
  });

  test('with the approval stored: signed with no window, limits not consulted, attempt written down first', async () => {
    const { s, deps, run } = rig();
    await run({ keepFreshDays: 7 });
    (deps.showTransactionApprovalPopup as jest.Mock).mockClear();
    (deps.sendComplex as jest.Mock).mockClear();
    (deps.canExecuteTransactionForIntents as jest.Mock).mockClear();
    (deps.recordTransactions as jest.Mock).mockClear();
    s.now += 6 * 3600 * 1000;
    let storedAtSend: any;
    (deps.sendComplex as jest.Mock).mockImplementation(async () => { storedAtSend = JSON.parse(JSON.stringify(s.stored)); return { result: { txpowid: '0x' + 'cd'.repeat(32) } }; });
    const r = await run({ auto: true });
    expect(r).toMatchObject({ success: true, keepFresh: 'standing', txpowid: '0x' + 'cd'.repeat(32) });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.canExecuteTransactionForIntents).not.toHaveBeenCalled();
    expect(deps.recordTransactions).not.toHaveBeenCalled();
    expect(deps.sendComplex).toHaveBeenCalledTimes(1);
    expect(storedAtSend[0]).toMatchObject({ lastAt: s.now, count: 1 });
    // The field that asked for it is never handed to the transaction builder.
    expect((deps.sendComplex as jest.Mock).mock.calls[0][0].pandapools).toBeUndefined();
  });

  test('a second unattended refresh within four hours is refused, even if the first one failed', async () => {
    const { s, deps, run } = rig();
    await run({ keepFreshDays: 7 });
    (deps.sendComplex as jest.Mock).mockReset().mockResolvedValue({ error: 'node said no' });
    const first = await run({ auto: true });
    expect(first).toMatchObject({ success: false, errorCode: 'BUILD_FAILED' });
    s.now += 3600 * 1000;
    const second = await run({ auto: true });
    expect(second).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(second.error).toMatch(/four hours/);
    expect(deps.sendComplex).toHaveBeenCalledTimes(1);
  });

  test('two unattended requests at once: one is signed', async () => {
    const { deps, run } = rig();
    await run({ keepFreshDays: 7 });
    (deps.sendComplex as jest.Mock).mockClear();
    const [a, b] = await Promise.all([run({ auto: true }), run({ auto: true })]);
    expect([a.success, b.success].filter(Boolean)).toHaveLength(1);
    expect(deps.sendComplex).toHaveBeenCalledTimes(1);
  });

  test('unattended, but the transaction is not exactly a refresh: refused with no window', async () => {
    const { deps, run } = rig();
    await run({ keepFreshDays: 7 });
    (deps.showTransactionApprovalPopup as jest.Mock).mockClear();
    (deps.sendComplex as jest.Mock).mockClear();
    for (const change of [
      (bp: any) => { bp.outputs[3].amount = '1'; },                                      // would burn the wallet coin
      (bp: any) => { bp.outputs[3].address = '0x' + '22'.repeat(32); },                   // change to a stranger
      (bp: any) => { bp.outputs[0].address = '0x' + '22'.repeat(32); },                   // pool coin to a stranger
      (bp: any) => { bp.inputs.push({ ...bp.inputs[2], coinId: id(9), tokenId: TOK }); }, // a wallet token coin pulled in
    ]) {
      const r = await run({ auto: true }, change);
      expect(r.success).toBe(false);
      expect(['APPROVAL_NEEDED', 'INVALID_REQUEST']).toContain(r.errorCode);
    }
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('the approval ends', async () => {
    const { s, deps, run } = rig();
    await run({ keepFreshDays: 1 });
    (deps.sendComplex as jest.Mock).mockClear();
    s.now += 86400000;
    expect(await run({ auto: true })).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('another site cannot use it', async () => {
    const { deps, run } = rig();
    await run({ keepFreshDays: 7 });
    (deps.sendComplex as jest.Mock).mockClear();
    const r: any = await executeDAppComplexTransaction({ origin: 'https://other.example', mode: 'submit', buildParams: request((bp) => { bp.pandapools = { auto: true }; }) }, deps);
    expect(r).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('stops at the signature reserve', async () => {
    const { s, deps, run } = rig();
    await run({ keepFreshDays: 0 });
    (deps.sendComplex as jest.Mock).mockClear();
    s.left = 200;
    const r = await run({ auto: true });
    expect(r).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(r.error).toMatch(/one-time signatures/);
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('a tampered stored list is not an approval', async () => {
    const { s, deps, run } = rig();
    s.stored = [{ origin: ORIGIN, pool: POOL.toLowerCase() }, 'x', null];
    expect(await run({ auto: true })).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test.each([
    [{ auto: true, keepFreshDays: 7 }], [{ auto: false }], [{ keepFreshDays: 3 }], [{ keepFreshDays: '7' }], [{}], [{ auto: true, extra: 1 }], [[]], [null], ['auto'],
  ])('a malformed request is refused: %j', async (pp) => {
    const { deps, run } = rig();
    expect(await run(pp)).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('build mode is refused', async () => {
    const { run } = rig();
    expect(await run({ auto: true }, () => {}, 'build')).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
  });

  test('a wallet without the feature refuses the field rather than ignoring it', async () => {
    const { deps, run } = rig({ keepFresh: undefined });
    expect(await run({ auto: true })).toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------
// The request the PandaPools page really builds (written out by the page's own test, from its buildRefresh).
describe('the page\'s own keep-fresh request', () => {
  const dump = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'pp-refresh-request.json'), 'utf8'));
  test('is accepted as it stands', () => {
    const r: any = matchKeepFresh(dump.params, dump.wallet, toHex);
    expect(r.error).toBeUndefined();
    expect(r.ok.pool).toBe(String(dump.params.inputs[0].address).toLowerCase());
  });
  test('and with either request field added', () => {
    for (const pp of [{ auto: true }, { keepFreshDays: 7 }]) {
      const r: any = matchKeepFresh({ ...dump.params, pandapools: pp }, dump.wallet, toHex);
      expect(r.error).toBeUndefined();
    }
  });
});

describe('after the security review', () => {
  const ORIGIN = 'http://127.0.0.1:5173';
  function rig2() {
    const s = { now: 1_800_000_000_000, stored: undefined as any, left: 4000, onLeft: () => {} };
    const deps: any = {
      getSite: jest.fn().mockReturnValue({ addressIndex: 0 }),
      getAccountByIndex: jest.fn().mockReturnValue({ index: 0, address: WALLET }),
      getAllWalletAddresses: jest.fn().mockReturnValue([WALLET]),
      getTransactionPermission: jest.fn().mockReturnValue(undefined),      // no site permission at all
      canExecuteTransactionForIntents: jest.fn().mockReturnValue({ allowed: true }),
      showTransactionApprovalPopup: jest.fn().mockResolvedValue(true),
      buildUnsigned: jest.fn(),
      sendComplex: jest.fn().mockResolvedValue({ result: { txpowid: '0x' + 'ab'.repeat(32) } }),
      getPerAddressPublicKey: jest.fn().mockReturnValue(KEY),
      recordTransactions: jest.fn().mockResolvedValue(undefined),
      updateLastUsed: jest.fn().mockResolvedValue(undefined),
      keepFresh: {
        now: () => s.now,
        list: async () => s.stored,
        save: async (list: any) => { s.stored = JSON.parse(JSON.stringify(list)); },
        signaturesLeft: async () => { s.onLeft(); return s.left; },
      },
    };
    const run = (pandapools: any) => executeDAppComplexTransaction({ origin: ORIGIN, mode: 'submit', buildParams: request((bp) => { bp.pandapools = pandapools; }) }, deps) as Promise<any>;
    return { s, deps, run };
  }
  const grantNow = (s: any) => { s.stored = [newGrant(ORIGIN, (matchKeepFresh(request(), WALLET, toHex) as any).ok, 0, s.now - 86400000)]; };

  test('a cancel that lands while the signature count is being read is not written over, and nothing is signed', async () => {
    const { s, deps, run } = rig2();
    grantNow(s);
    s.onLeft = () => { s.stored = []; };                       // the owner cancels at the worst moment
    const r = await run({ auto: true });
    expect(r).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(s.stored).toEqual([]);
    expect(deps.sendComplex).not.toHaveBeenCalled();
  });

  test('a cancel through the shared queue after the decision still stops the signing', async () => {
    const { s, deps, run } = rig2();
    grantNow(s);
    const { withKeepFreshQueue } = require('../src/core/dapp/complexSendService');
    const realSave = deps.keepFresh.save;
    deps.keepFresh.save = async (list: any) => { await realSave(list); void withKeepFreshQueue(async () => { s.stored = []; }); };
    const r = await run({ auto: true });
    expect(r).toMatchObject({ success: false, errorCode: 'APPROVAL_NEEDED' });
    expect(r.error).toMatch(/cancelled/);
    expect(deps.sendComplex).not.toHaveBeenCalled();
    expect(s.stored).toEqual([]);
  });

  test('a send that failed before leaving the wallet says so', async () => {
    const { s, deps, run } = rig2();
    grantNow(s);
    deps.sendComplex.mockResolvedValue({ error: 'Not sent: CoinProof amount does not match input' });
    expect(await run({ auto: true })).toMatchObject({ success: false, errorCode: 'NOT_SENT' });
    s.now += KF_MIN_GAP_MS + 1;
    deps.sendComplex.mockResolvedValue({ error: 'Finalize returned no txpowid' });
    expect(await run({ auto: true })).toMatchObject({ success: false, errorCode: 'BUILD_FAILED' });
  });

  test('the window\'s words name the worst case, the coin reads and the one-seed rule', () => {
    const t = standingText((matchKeepFresh(request(), WALLET, toHex) as any).ok, 30);
    expect(t).toMatch(/never more than six/);
    expect(t).toMatch(/read this wallet's coins/);
    expect(t).toMatch(/Do not use this seed in another wallet/);
  });
});
