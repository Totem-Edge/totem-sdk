/**
 * PandaPools fork: a standing approval to keep ONE pool fresh.
 *
 * The PandaPools node app keeps its owner's pools fresh in the background (service.js `refreshSvc`,
 * native `PoolRefresher`): when the pool's reserve coins are more than 900 blocks old it re-makes them
 * in place, with the same amounts at the same pool address, and posts one registry announcement. A
 * node signs that unattended. A browser wallet asks its owner every time, which for a job that is due
 * about twice a day means the pool drops out of other people's lists whenever the owner is away.
 *
 * This module lets the owner approve that ONE transaction shape, for ONE pool, for a period. Under it
 * the wallet signs without a window only a request that is, field for field, the node app's refresh:
 *
 *   inputs   0  the pool's MINIMA coin        (pool address, the pool script)
 *            1  the pool's token coin         (pool address, the pool script)
 *            2+ the wallet's own MINIMA coins (the connected address), at most 8
 *   outputs  0  the pool's MINIMA coin again  (same address, exactly the same amount, no state)
 *            1  the pool's token coin again   (same address, exactly the same amount, no state)
 *            2  the registry announcement     (0.000000001 MINIMA, keeps state)
 *            3  the rest of the wallet's MINIMA back to the connected address (left out only if nothing is left)
 *   state    ports 0 to 5: owner key, "PP1", token, payout address, owner key, floor
 *
 * Nothing else is accepted: no other field, no other output, no proof supplied by the page. The amounts
 * the page states are checked against the chain's own coin proofs by the transaction builder before
 * anything is signed, so a page cannot understate a coin to burn the difference.
 *
 * What a page holding this approval can do, at worst: have the wallet post this same harmless
 * transaction, at most once every KF_MIN_GAP_MS, each costing the announcement dust and one one-time
 * signature. It cannot move the pool's coins anywhere else, and cannot touch any other coin.
 */
import { scriptAddress } from '@totemsdk/tx-builder';

export const KF_REGISTRY = '0x50414e4441504f4f4c53';
export const KF_DUST = '0.000000001';
export const KF_VERSION_HEX = '0x505031';                 // "PP1", as covenant.js / service.js
export const KF_MAX_WALLET_COINS = 8;
/** As the node app: reserves are refreshed once older than 900 blocks. At the fastest block times seen
 *  that is about five hours, so the wallet refuses a second unattended refresh sooner than four. */
export const KF_MIN_GAP_MS = 4 * 3600 * 1000;
/** One-time signatures always left on the address, so the owner can still close the pool and move funds. */
export const KF_SIGNATURE_RESERVE = 200;
/** Periods the owner may choose, in days. 0 = until cancelled. */
export const KF_PERIOD_DAYS = [1, 7, 30, 90, 0] as const;
export const KF_STORAGE_KEY = 'pp_keepfresh_grants';

const H32 = /^0x[0-9a-fA-F]{64}$/;
const DEC = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const low = (s: string) => s.toLowerCase();

// The PandaPools pool script, character for character as covenant.js writes it.
const TEMPLATE =
  'IF SIGNEDBY($OPK) THEN ' +
  'IF VERIFYOUT(@INPUT $OADR @AMOUNT @TOKENID FALSE) THEN RETURN TRUE ENDIF ' +
  'RETURN GETOUTADDR(@INPUT) EQ @ADDRESS AND GETOUTTOK(@INPUT) EQ @TOKENID AND GETOUTAMT(@INPUT) GTE @AMOUNT ' +
  'ENDIF ' +
  'IF @TOKENID EQ 0x00 THEN ' +
  'ASSERT @INPUT % 2 EQ 0 LET s=@INPUT+1 ' +
  'ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ $TOK ' +
  'ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ $TOK ' +
  'LET x=@AMOUNT LET y=GETINAMT(s) LET nx=GETOUTAMT(@INPUT) LET ny=GETOUTAMT(s) ' +
  'ASSERT VERIFYOUT(@INPUT @ADDRESS nx 0x00 FALSE) ' +
  'ELSE ' +
  'ASSERT @TOKENID EQ $TOK AND @INPUT % 2 EQ 1 LET s=@INPUT-1 ' +
  'ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ 0x00 ' +
  'ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ 0x00 ' +
  'LET y=@AMOUNT LET x=GETINAMT(s) LET ny=GETOUTAMT(@INPUT) LET nx=GETOUTAMT(s) ' +
  'ASSERT VERIFYOUT(@INPUT @ADDRESS ny $TOK FALSE) ' +
  'ENDIF ' +
  'LET dx=nx-x LET dy=ny-y LET fx=MAX(dx 0)*5/1000 LET fy=MAX(dy 0)*5/1000 ' +
  'RETURN (nx-fx)*(ny-fy) GTE MAX(x*y $KMIN)';
const HEAD = /^IF SIGNEDBY\((0x[0-9A-Fa-f]{64})\) THEN IF VERIFYOUT\(@INPUT (0x[0-9A-Fa-f]{64}) @AMOUNT @TOKENID FALSE\) THEN RETURN TRUE ENDIF /;
const TAIL = /GETINTOK\(s\) EQ (0x[0-9A-Fa-f]{64}) .* GTE MAX\(x\*y ([0-9]+(?:\.[0-9]+)?)\)$/;

export interface PoolParams { opk: string; oadr: string; tok: string; kmin: string }

/** The four parameters of a script that is exactly a PandaPools pool, as written in it; or null. */
export function poolParams(script: unknown): PoolParams | null {
  if (typeof script !== 'string' || script.length > 2000) return null;
  const h = HEAD.exec(script), t = TAIL.exec(script);
  if (!h || !t) return null;
  const rebuilt = TEMPLATE.split('$OPK').join(h[1]).split('$OADR').join(h[2]).split('$TOK').join(t[1]).split('$KMIN').join(t[2]);
  return rebuilt === script ? { opk: h[1], oadr: h[2], tok: t[1], kmin: t[2] } : null;
}

/** Exact decimal as (units, scale); null unless a plain non-negative decimal of sane length. */
function dec(v: unknown): { u: bigint; s: number } | null {
  if (typeof v !== 'string' || v.length > 120 || !DEC.test(v)) return null;
  const [w, f = ''] = v.split('.');
  return { u: BigInt(w + f), s: f.length };
}
function same(a: { u: bigint; s: number }, b: { u: bigint; s: number }): boolean {
  const s = Math.max(a.s, b.s);
  return a.u * 10n ** BigInt(s - a.s) === b.u * 10n ** BigInt(s - b.s);
}
function onlyKeys(o: any, keys: string[]): boolean {
  return !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k) || o[k] === undefined);
}
function address32(a: unknown, toHex: (mx: string) => string): string | null {
  if (typeof a !== 'string') return null;
  let hex = a;
  if (/^mx/i.test(a)) { try { hex = toHex(a); } catch { return null; } }
  return H32.test(hex) ? low(hex) : null;
}

export interface KeepFreshMatch extends PoolParams { pool: string; wallet: string }

/**
 * Is this request exactly the node app's refresh of a pool this wallet address owns?
 * `walletAddress` is the connected account's address. Returns the pool, or the reason it is not.
 */
export function matchKeepFresh(bp: any, walletAddress: string, toHex: (mx: string) => string): { ok: KeepFreshMatch } | { error: string } {
  const no = (error: string) => ({ error });
  if (!onlyKeys(bp, ['inputs', 'outputs', 'transactionState', 'pandapools'])) return no('the request has a field a refresh never has');
  const me = address32(walletAddress, toHex);
  if (!me) return no('wallet address not readable');
  const ins: any[] = bp.inputs, outs: any[] = bp.outputs, st: any[] = bp.transactionState;
  if (!Array.isArray(ins) || ins.length < 3 || ins.length > 2 + KF_MAX_WALLET_COINS) return no('a refresh spends the pool\'s two coins and one to ' + KF_MAX_WALLET_COINS + ' wallet coins');
  if (!Array.isArray(outs) || (outs.length !== 3 && outs.length !== 4)) return no('a refresh has three or four outputs');
  if (!Array.isArray(st) || st.length !== 6) return no('a refresh sets state ports 0 to 5');

  const seen = new Set<string>();
  for (let i = 0; i < ins.length; i++) {
    const c = ins[i];
    if (!onlyKeys(c, ['coinId', 'address', 'amount', 'tokenId', 'scriptDescriptor'])) return no('input ' + i + ' has a field a refresh never has');
    if (!onlyKeys(c.scriptDescriptor, i < 2 ? ['scriptType', 'script'] : ['scriptType', 'script', 'wotsRootPublicKey'])) return no('input ' + i + ' has a script field a refresh never has');
    if (typeof c.coinId !== 'string' || !H32.test(c.coinId) || seen.has(low(c.coinId))) return no('input ' + i + ' coin id is not valid or is repeated');
    seen.add(low(c.coinId));
    if (!dec(c.amount)) return no('input ' + i + ' amount is not a plain number');
    if (typeof c.scriptDescriptor.script !== 'string') return no('input ' + i + ' has no script');
  }

  // Inputs 0 and 1: the pool's two coins, under the pool script.
  const script: string = ins[0].scriptDescriptor.script;
  const p = poolParams(script);
  if (!p) return no('input 0 is not a PandaPools pool coin');
  if (ins[1].scriptDescriptor.script !== script) return no('inputs 0 and 1 are not coins of the same pool');
  if (ins[0].scriptDescriptor.scriptType !== 'custom' || ins[1].scriptDescriptor.scriptType !== 'custom') return no('the pool coins must be given as custom scripts');
  let pool: string | null = null;
  try { pool = address32(scriptAddress(script), toHex); } catch { pool = null; }
  if (!pool) return no('pool address not derivable');
  if (pool === me) return no('the pool address is the wallet address');
  if (address32(ins[0].address, toHex) !== pool || address32(ins[1].address, toHex) !== pool) return no('the pool coins are not at the pool\'s address');
  const tok = low(p.tok);
  if (low(String(ins[0].tokenId ?? '0x00')) !== '0x00') return no('input 0 must be the pool\'s MINIMA coin');
  if (low(String(ins[1].tokenId ?? '')) !== tok) return no('input 1 must be the pool\'s token coin');

  // The pool must be this wallet address's own: its key is the owner key and its payout comes back here.
  let keyAddr: string | null = null;
  const mine = 'RETURN SIGNEDBY(0x' + p.opk.slice(2).toUpperCase() + ')';
  try { keyAddr = address32(scriptAddress(mine), toHex); } catch { keyAddr = null; }
  if (keyAddr !== me) return no('the pool is not owned by the connected address');
  if (low(p.oadr) !== me) return no('the pool does not pay out to the connected address');

  // Inputs 2+: the wallet's own MINIMA coins at the connected address.
  let walletSum = { u: 0n, s: 0 };
  for (let i = 2; i < ins.length; i++) {
    if (address32(ins[i].address, toHex) !== me) return no('input ' + i + ' is not at the connected address');
    const sd = ins[i].scriptDescriptor;
    // The wallet's own one-key script, and no other key named beside it.
    if (sd.scriptType !== 'signedby' || sd.script !== mine) return no('input ' + i + ' is not under the connected address\'s own key');
    if (sd.wotsRootPublicKey !== undefined && (typeof sd.wotsRootPublicKey !== 'string' || low(sd.wotsRootPublicKey) !== low(p.opk))) return no('input ' + i + ' names another key');
    if (low(String(ins[i].tokenId ?? '0x00')) !== '0x00') return no('input ' + i + ' is not MINIMA');
    const d = dec(ins[i].amount)!, s = Math.max(walletSum.s, d.s);
    walletSum = { u: walletSum.u * 10n ** BigInt(s - walletSum.s) + d.u * 10n ** BigInt(s - d.s), s };
  }

  // Outputs.
  for (let i = 0; i < outs.length; i++) {
    if (!onlyKeys(outs[i], ['address', 'amount', 'tokenId', 'storeState'])) return no('output ' + i + ' has a field a refresh never has');
    if (!dec(outs[i].amount)) return no('output ' + i + ' amount is not a plain number');
  }
  const tokenOf = (o: any) => low(String(o.tokenId ?? '0x00'));
  if (address32(outs[0].address, toHex) !== pool || tokenOf(outs[0]) !== '0x00' || outs[0].storeState === true || !same(dec(outs[0].amount)!, dec(ins[0].amount)!)) {
    return no('output 0 must put the pool\'s MINIMA coin back unchanged');
  }
  if (address32(outs[1].address, toHex) !== pool || tokenOf(outs[1]) !== tok || outs[1].storeState === true || !same(dec(outs[1].amount)!, dec(ins[1].amount)!)) {
    return no('output 1 must put the pool\'s token coin back unchanged');
  }
  if (typeof outs[2].address !== 'string' || low(outs[2].address) !== KF_REGISTRY || tokenOf(outs[2]) !== '0x00' || outs[2].amount !== KF_DUST || outs[2].storeState !== true) {
    return no('output 2 must be the registry announcement');
  }
  const dust = dec(KF_DUST)!, s = Math.max(walletSum.s, dust.s);
  const rest = walletSum.u * 10n ** BigInt(s - walletSum.s) - dust.u * 10n ** BigInt(s - dust.s);
  if (rest < 0n) return no('the wallet coins do not cover the announcement');
  if (outs.length === 4) {
    if (address32(outs[3].address, toHex) !== me || tokenOf(outs[3]) !== '0x00' || outs[3].storeState === true) return no('output 3 must return the rest to the connected address');
    if (rest === 0n || !same(dec(outs[3].amount)!, { u: rest, s })) return no('output 3 must return exactly the rest of the wallet coins');
  } else if (rest !== 0n) return no('the rest of the wallet coins is not returned');

  // State, exactly as the node app announces a pool.
  const want: Array<[string, string]> = [[p.opk, 'hex'], [KF_VERSION_HEX, 'hex'], [p.tok, 'hex'], [p.oadr, 'hex'], [p.opk, 'hex'], [p.kmin, 'number']];
  for (let port = 0; port < 6; port++) {
    const v = st[port];
    if (!onlyKeys(v, ['port', 'value', 'type']) || v.port !== port || v.type !== want[port][1] || typeof v.value !== 'string') return no('state port ' + port + ' is not as a refresh sets it');
    if (want[port][1] === 'hex' ? low(v.value) !== low(want[port][0]) : v.value !== want[port][0]) return no('state port ' + port + ' does not describe this pool');
  }
  return { ok: { pool, wallet: me, opk: low(p.opk), oadr: low(p.oadr), tok, kmin: p.kmin } };
}

export interface KeepFreshGrant extends KeepFreshMatch {
  origin: string;
  /** When it ends, in ms since 1970; 0 = until cancelled. */
  until: number;
  createdAt: number;
  /** Last unattended refresh attempt (0 = none yet). */
  lastAt: number;
  count: number;
}

export function periodDaysValid(days: unknown): days is number {
  return typeof days === 'number' && (KF_PERIOD_DAYS as readonly number[]).includes(days);
}
export function periodText(days: number): string {
  return days === 0 ? 'until you cancel it' : days === 1 ? 'for 1 day' : days === 7 ? 'for 1 week' : days === 30 ? 'for 1 month' : 'for 3 months';
}

export function newGrant(origin: string, m: KeepFreshMatch, days: number, now: number): KeepFreshGrant {
  return { ...m, origin, until: days === 0 ? 0 : now + days * 86400000, createdAt: now, lastAt: 0, count: 0 };
}

const grantShape = (g: any): g is KeepFreshGrant => !!g && typeof g === 'object' && typeof g.origin === 'string' && H32.test(g.pool) && H32.test(g.wallet)
  && H32.test(g.opk) && H32.test(g.oadr) && H32.test(g.tok) && typeof g.kmin === 'string' && DEC.test(g.kmin)
  && Number.isFinite(g.until) && g.until >= 0 && Number.isFinite(g.createdAt) && Number.isFinite(g.lastAt) && Number.isFinite(g.count);

/** The stored list, with anything malformed or ended dropped. */
export function readGrants(raw: unknown, now: number): KeepFreshGrant[] {
  return (Array.isArray(raw) ? raw : []).filter(grantShape).filter((g) => g.until === 0 || g.until > now);
}

/**
 * Why an unattended refresh may NOT be signed now; null when it may.
 * `signaturesLeft` is what the connected address still has.
 */
export function refusal(g: KeepFreshGrant | undefined, origin: string, m: KeepFreshMatch, now: number, signaturesLeft: number): string | null {
  if (!g || !grantShape(g)) return 'no standing approval for this pool';
  if (g.origin !== origin) return 'the standing approval was given to another site';
  if (g.pool !== m.pool || g.wallet !== m.wallet || g.opk !== m.opk || g.oadr !== m.oadr || g.tok !== m.tok || g.kmin !== m.kmin) return 'the standing approval is for another pool';
  if (g.until !== 0 && now >= g.until) return 'the standing approval has ended';
  if (g.lastAt > now) return 'the clock moved backwards since the last refresh';
  if (g.lastAt !== 0 && now - g.lastAt < KF_MIN_GAP_MS) return 'the last unattended refresh was less than four hours ago';
  if (!Number.isFinite(signaturesLeft) || signaturesLeft <= KF_SIGNATURE_RESERVE) return 'by this wallet\'s count this address has ' + KF_SIGNATURE_RESERVE + ' or fewer one-time signatures left, and they are kept for closing the pool (after a wallet restore the count for older addresses is not known and reads as none)';
  return null;
}

/** The words the approval window shows, written by the wallet (never by the page). */
export function standingText(m: KeepFreshMatch, days: number): string {
  return 'STANDING APPROVAL. If you approve, this site may keep this pool fresh WITHOUT asking again, ' + periodText(days) + '. '
    + 'Each time, the wallet re-makes the pool\'s two coins with the same amounts at the same pool address and posts one announcement of '
    + KF_DUST + ' MINIMA. Each one uses a one-time signature (normally about two a day, never more than six); the wallet stops at the last ' + KF_SIGNATURE_RESERVE + '. '
    + 'For that period the site may also read this wallet\'s coins. It only happens while the wallet is unlocked. Do not use this seed in another wallet while this is on. '
    + 'Cancel any time in the wallet: Settings, Security. Pool address: ' + m.pool;
}
