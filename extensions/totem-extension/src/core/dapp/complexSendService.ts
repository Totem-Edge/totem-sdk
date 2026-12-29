/**
 * Orchestration for `TOTEM_SEND_COMPLEX` (scripted / multi-output dApp send).
 *
 * The background handler supplies unlock/custody gates and Chrome/wallet
 * ports. This module owns validation, permission checks for every output
 * token, approval, build/submit execution, and per-token recording — all from
 * the same normalized plan.
 */

import { sha3_256 } from '@noble/hashes/sha3.js';
import { TOTEM_CHAIN_ID } from '../../constants';
import { normalizeAddrToHex } from '../signing/signDataValidator';
import { hexToMx, mxToHex } from '../utils/minima-base32';
import { buildDAppComplexTransactionPlan } from './complexTransactionPlan';
import { computeWalletOutflow } from './tokenTotals';
import { scriptAddress } from '@totemsdk/tx-builder';
import { matchKeepFresh, readGrants, refusal, newGrant, periodDaysValid, standingText, type KeepFreshMatch, type KeepFreshGrant } from './keepFresh';

// PandaPools fork: one unattended keep-fresh decision at a time, so two requests cannot both pass the
// "not within four hours of the last one" check before either is written down.
let keepFreshQueue: Promise<unknown> = Promise.resolve();
/** Everything that reads-then-writes the stored approvals runs through here, one at a time (signing decisions, cancel, disconnect). */
export function withKeepFreshQueue<T>(fn: () => Promise<T>): Promise<T> {
  const turn = keepFreshQueue.then(fn, fn);
  keepFreshQueue = turn.catch(() => undefined);
  return turn;
}

export interface DAppComplexApprovalParams {
  origin: string;
  to: string;
  amount: string;
  tokenId: string;
  intent: string;
  mode: 'build' | 'submit';
  outputs: Array<{ address: string; amount: string; tokenId?: string }>;
  /** PandaPools fork: the wallet's own words for a standing keep-fresh approval asked with this transaction. */
  standing?: string;
}

export interface DAppComplexTransactionDeps {
  getSite(origin: string): { addressIndex: number } | undefined;
  getAccountByIndex(index: number): { index: number; address: string } | undefined;
  getAllWalletAddresses(): string[];
  getTransactionPermission(origin: string): { allowedIntents: unknown[] } | undefined;
  canExecuteTransactionForIntents(
    origin: string,
    intents: unknown[],
    tokenId: string,
    amount: string,
  ): { allowed: boolean; reason?: string };
  showTransactionApprovalPopup(params: DAppComplexApprovalParams): Promise<boolean>;
  buildUnsigned(
    buildParams: Record<string, unknown>,
    intent: string,
    accountAddress: string,
  ): Promise<{ error?: string; result?: unknown }>;
  sendComplex(
    buildParams: Record<string, unknown>,
    intent: string,
    accountAddress: string,
    perAddressPublicKey?: string,
  ): Promise<{ error?: string; result?: unknown }>;
  getPerAddressPublicKey(index: number): string | undefined;
  recordTransactions(
    origin: string,
    transfers: Array<{ tokenId: string; amount: string }>,
  ): Promise<void>;
  updateLastUsed(origin: string): Promise<void>;
  /** PandaPools fork: standing keep-fresh approvals (see keepFresh.ts). Absent = the feature is off. */
  keepFresh?: {
    now(): number;
    /** The stored list exactly as read; it is validated here. */
    list(): Promise<unknown>;
    save(list: KeepFreshGrant[]): Promise<void>;
    /** One-time signatures the address still has. */
    signaturesLeft(addressIndex: number): Promise<number>;
  };
}

function ensureMxAddr(addr: string): string {
  if (!addr) return '';
  if (/^0x50414e4441504f4f4c53$/i.test(addr)) return addr.toLowerCase();      // PandaPools fork: the registry address has no Mx form
  if (addr.startsWith('Mx') || addr.startsWith('mx')) return addr;
  if (addr.startsWith('0x') || addr.startsWith('0X')) return hexToMx(addr);
  return addr;
}

/**
 * One spelling per address: 0x + 64 lower-case hex characters, or null.
 * Limits, the approval popup and the transaction builder must all see the same value. An address written
 * without 0x, with extra bytes, or shorter than 32 bytes is refused, because the builder would otherwise
 * turn it into a different address from the one the checks compared.
 */
export function canonicalAddress(addr: unknown): string | null {
  if (typeof addr !== 'string' || addr.length === 0) return null;
  let hex = addr;
  if (addr.startsWith('Mx') || addr.startsWith('mx')) {
    try { hex = mxToHex(addr); } catch { return null; }
  }
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? '0x' + hex.slice(2).toLowerCase() : null;
}

/**
 * PandaPools fork: the PandaPools registry address. It is 10 bytes, not 32, and no script hashes to it, so a
 * coin sent there can never be spent: it only announces a pool. It is accepted as an OUTPUT address only, in
 * this one spelling, and only for the registry's fixed announce amount of MINIMA.
 */
export const PP_REGISTRY_ADDRESS = '0x50414e4441504f4f4c53';
export const PP_REGISTRY_AMOUNT = '0.000000001';
function registryAddress(addr: unknown): string | null {
  return typeof addr === 'string' && /^0x50414e4441504f4f4c53$/i.test(addr) ? PP_REGISTRY_ADDRESS : null;
}

/** The address as the wallet itself writes it (Mx…), from the checked value — never the site's own spelling. */
function shownAddress(a: string, asWritten?: string): string {
  if (a === PP_REGISTRY_ADDRESS) return 'PandaPools registry ' + PP_REGISTRY_ADDRESS;
  const c = canonicalAddress(a);
  if (!c) return a;
  if (typeof asWritten === 'string' && /^0x/i.test(asWritten)) return c;      // hex stays hex, in one fixed spelling
  try { return hexToMx(c); } catch { return c; }
}

// PandaPools fork: the PandaPools pool script, exactly as every PandaPools client writes it.
const PP_POOL_TEMPLATE =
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
const PP_POOL_HEAD = /^IF SIGNEDBY\((0x[0-9A-Fa-f]{64})\) THEN IF VERIFYOUT\(@INPUT (0x[0-9A-Fa-f]{64}) @AMOUNT @TOKENID FALSE\) THEN RETURN TRUE ENDIF /;
const PP_POOL_TAIL = /GETINTOK\(s\) EQ (0x[0-9A-Fa-f]{64}) .* GTE MAX\(x\*y ([0-9]+(?:\.[0-9]+)?)\)$/;
/** The owner key and payout address of a script that is, character for character, a PandaPools pool; or null. */
export function pandaPoolOwner(script: string): { opk: string; oadr: string } | null {
  if (typeof script !== 'string' || script.length > 2000) return null;      // a real pool script is under 1100 characters
  const h = PP_POOL_HEAD.exec(script), t = PP_POOL_TAIL.exec(script);
  if (!h || !t) return null;
  const rebuilt = PP_POOL_TEMPLATE.split('$OPK').join(h[1]).split('$OADR').join(h[2]).split('$TOK').join(t[1]).split('$KMIN').join(t[2]);
  return rebuilt === script ? { opk: h[1], oadr: h[2] } : null;
}

function canonicalJson(obj: unknown): string {
  if (obj === null || obj === undefined) return JSON.stringify(obj);
  if (typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const record = obj as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs = sortedKeys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key]));
  return '{' + pairs.join(',') + '}';
}

export async function executeDAppComplexTransaction(
  input: { origin?: unknown; buildParams?: unknown; mode?: 'build' | 'submit' },
  deps: DAppComplexTransactionDeps,
): Promise<Record<string, unknown>> {
  const origin = typeof input.origin === 'string' ? input.origin : '';
  const mode = input.mode === 'build' ? 'build' : 'submit';
  if (!origin) {
    return { success: false, error: 'Origin is required', errorCode: 'INVALID_REQUEST' };
  }

  console.log(`[TOTEM_SEND_COMPLEX] Complex transaction request (mode=${mode}) from:`, origin);

  const site = deps.getSite(origin);
  if (!site) {
    return { success: false, error: 'Site not connected. Call TOTEM_CONNECT first.', errorCode: 'SITE_NOT_CONNECTED' };
  }

  const planResult = buildDAppComplexTransactionPlan(input.buildParams);
  if (!planResult.ok || !planResult.plan) {
    return {
      success: false,
      error: planResult.error || 'Invalid complex transaction request',
      errorCode: planResult.errorCode || 'INVALID_REQUEST',
    };
  }
  const plan = planResult.plan;
  const bp = input.buildParams as Record<string, any>;
  // Approval popup and execution use the same normalized outputs.
  const canonInputs: string[] = [];
  for (let i = 0; i < bp.inputs.length; i++) {
    const a = canonicalAddress(bp.inputs[i] && bp.inputs[i].address);
    if (!a) return { success: false, error: `inputs[${i}].address must be a 32-byte address (Mx… or 0x + 64 hex characters)`, errorCode: 'INVALID_REQUEST' };
    canonInputs.push(a);
  }
  const canonOutputs: string[] = [];
  for (let i = 0; i < plan.outputs.length; i++) {
    const reg = registryAddress(plan.outputs[i].address);
    if (reg) {
      const o: any = plan.outputs[i];
      const native = o.tokenId === undefined || o.tokenId === null || o.tokenId === '0x00';
      // Never the first output: the popup's headline names the first output's address beside the total.
      if (i === 0 || !native || String(o.amount) !== PP_REGISTRY_AMOUNT || canonOutputs.includes(PP_REGISTRY_ADDRESS)) {
        return { success: false, error: `outputs[${i}]: the PandaPools registry address takes one output of exactly ${PP_REGISTRY_AMOUNT} MINIMA, and not the first output`, errorCode: 'INVALID_REQUEST' };
      }
      canonOutputs.push(reg);
      continue;
    }
    const a = canonicalAddress(plan.outputs[i].address);
    if (!a) return { success: false, error: `outputs[${i}].address must be a 32-byte address (Mx… or 0x + 64 hex characters)`, errorCode: 'INVALID_REQUEST' };
    canonOutputs.push(a);
  }
  // Execution uses exactly the addresses the checks below compared.
  const executionBuildParams: Record<string, any> = {
    ...bp,
    inputs: bp.inputs.map((inp: any, i: number) => ({ ...inp, address: canonInputs[i] })),
    outputs: plan.outputs.map((o, i) => ({ ...o, address: canonOutputs[i] })),
  };

  delete executionBuildParams.pandapools;      // a request to this wallet, never part of the transaction

  const account = deps.getAccountByIndex(site.addressIndex);
  if (!account) {
    return { success: false, error: 'Connected account not found', errorCode: 'ACCOUNT_NOT_FOUND' };
  }

  // PandaPools fork: `pandapools: { auto: true }` asks for this to be signed under a standing keep-fresh
  // approval, with no window, or refused; `pandapools: { keepFreshDays: n }` asks, with a window, for such
  // an approval. Either way the transaction must be exactly the node app's refresh of the wallet's own pool.
  let kf: KeepFreshMatch | null = null, kfAuto = false, kfDays: number | undefined;
  if (bp.pandapools !== undefined) {
    const pp = bp.pandapools;
    const shape = !!deps.keepFresh && mode === 'submit' && !!pp && typeof pp === 'object' && !Array.isArray(pp)
      && Object.keys(pp).every((k) => k === 'auto' || k === 'keepFreshDays')
      && (pp.auto === undefined || pp.auto === true) && (pp.keepFreshDays === undefined || periodDaysValid(pp.keepFreshDays))
      && (pp.auto === true) !== (pp.keepFreshDays !== undefined);
    if (!shape) return { success: false, error: 'pandapools: not a keep-fresh request this wallet understands', errorCode: 'INVALID_REQUEST' };
    kfAuto = pp.auto === true;
    kfDays = pp.keepFreshDays;
    const m = matchKeepFresh(bp, account.address, mxToHex);
    if ('error' in m) return { success: false, error: 'Not a keep-fresh transaction: ' + m.error, errorCode: kfAuto ? 'APPROVAL_NEEDED' : 'INVALID_REQUEST' };
    kf = m.ok;
  }

  const walletAddressesHex = deps.getAllWalletAddresses().map((a) => canonicalAddress(a) || normalizeAddrToHex(a));
  const inputAddresses = canonInputs;
  const ownedInputCount = inputAddresses.filter((a: string) => walletAddressesHex.includes(a)).length;

  if (ownedInputCount === 0) {
    return {
      success: false,
      error: 'None of the input addresses belong to the connected wallet. At least one input must be owned by the signer.',
      errorCode: 'INPUT_OWNERSHIP_VIOLATION',
    };
  }

  // PandaPools fork: limits apply to what leaves the wallet, not to every output
  // (a pool swap re-outputs the pool's whole reserve, which is not the user's money).
  // An input at someone else's address still counts as the wallet's if its script names one of the
  // wallet's keys: the wallet's signature is what unlocks it (a pool the user owns, a multisig, an HTLC).
  //
  // First, every script must be the script OF its input's address (an address is the hash of its script).
  // Otherwise a site could show the check a harmless script for a coin while the real one, carried by
  // another input, is what the chain runs.
  const scripts: string[] = [];
  for (let i = 0; i < bp.inputs.length; i++) {
    const d = bp.inputs[i] && bp.inputs[i].scriptDescriptor;
    const script = d && typeof d.script === 'string' ? d.script : '';
    if (d && typeof d.script === 'string' && (script === '' || script !== script.trim())) {
      // The builder is handed this text as it is, so it must be exactly the text that was checked.
      return { success: false, error: `inputs[${i}]: script is empty or has spaces around it`, errorCode: 'INVALID_REQUEST' };
    }
    scripts.push(script);
    if (!script) {
      if (walletAddressesHex.includes(inputAddresses[i])) continue;
      return { success: false, error: `inputs[${i}] is not at a wallet address and has no script`, errorCode: 'INVALID_REQUEST' };
    }
    let at: string | null = null;
    try { at = canonicalAddress(scriptAddress(script)); } catch { at = null; }
    if (at !== inputAddresses[i]) {
      return { success: false, error: `inputs[${i}]: the script given is not the script of that address`, errorCode: 'INVALID_REQUEST' };
    }
  }
  // A wallet key is recognised by its address: the wallet's addresses are "RETURN SIGNEDBY(key)", so a
  // 32-byte value written in a script is a wallet key exactly when that one-line script hashes to a
  // wallet address. (No key derivation is needed, so this cannot stall the wallet.)
  const isWalletKey = (hex64: string): boolean => {
    try { const a = canonicalAddress(scriptAddress('RETURN SIGNEDBY(0x' + hex64.toUpperCase() + ')')); return !!a && walletAddressesHex.includes(a); } catch { return true; }
  };
  // A script whose key cannot be read from its text (taken from the coin's state, put together from
  // pieces, or hidden in a MAST branch) is counted as the wallet's whenever it checks a signature at all:
  // counting too much can only make the limit stricter.
  const unlockedByWallet = (script: string): boolean => {
    const up = script.toUpperCase();
    if ((up.match(/0X[0-9A-F]{64}(?![0-9A-F])/g) || []).some((k) => isWalletKey(k.slice(2)))) return true;
    // Code that is not in the text (a MAST branch, or text run with EXEC or FUNCTION) may check
    // any key at all.
    if (/\b(MAST|EXEC|FUNCTION)\b/.test(up)) return true;
    // A script that names a wallet ADDRESS (for example "input 0 must come from this address") is gated
    // on the wallet too.
    if ((up.match(/0X[0-9A-F]{64}(?![0-9A-F])/g) || []).some((v) => walletAddressesHex.includes('0x' + v.slice(2).toLowerCase()))) return true;
    // A script gated on WHICH coins are spent with it (rather than on a signature) can be gated on the
    // wallet's coin. The one harmless form is a coin checking its own address.
    if (/\b(GETINID|VERIFYIN|SUMINPUTS)\b/.test(up)) return true;
    // Bit operators bind tighter than EQ, so they can turn any comparison into a hidden one
    // ("GETINADDR(0) EQ @ADDRESS ^ PREVSTATE(1)"). A script that uses them is not read further.
    if (/[\^&|~]/.test(up)) return true;
    if ((up.match(/\bGETINADDR\b/g) || []).length !== (up.match(/\bGETINADDR\s*\(\s*[A-Z0-9]+\s*\)\s*EQ\s+@ADDRESS\b/g) || []).length) return true;
    // Every signature check must name its key as a plain 32-byte value. Anything else — a variable, a value
    // from state or from the transaction, an expression — could be the wallet's key.
    const count = (re: RegExp) => (up.match(re) || []).length;
    const K = '0X[0-9A-F]{64}';
    if (count(/\bSIGNEDBY\b/g) !== count(new RegExp('\\bSIGNEDBY\\s*\\(\\s*' + K + '\\s*\\)', 'g'))) return true;
    if (count(/\bMULTISIG\b/g) !== count(new RegExp('\\bMULTISIG\\s*\\(\\s*\\d+(\\s+' + K + ')+\\s*\\)', 'g'))) return true;
    if (count(/\bCHECKSIG\b/g) > 0) return true;      // its key argument can be any expression
    return false;
  };
  const countsAsWallet = (_inp: any, i: number) => walletAddressesHex.includes(inputAddresses[i]) || unlockedByWallet(scripts[i]);
  // PandaPools fork: adding to a pool the wallet owns. The pool's coins count as the wallet's (above), so
  // without this the whole reserve would count as spent. A pool coin that goes back to the same pool, at
  // the same position and in the same token, is credited — but never more than that coin held, so what is
  // ADDED to the pool still counts in full. Only for a script that is exactly a PandaPools pool, whose owner
  // key is this wallet's and whose payout address is this wallet's: that script never reads coin state, so
  // a coin put back at its address is under the same control as before.
  const sameToken = (a: any, b: any) => String(a || '0x00').toLowerCase() === String(b || '0x00').toLowerCase();
  const backToOwnPool: Array<{ amount: string; tokenId?: string }> = [];
  for (let i = 0; i < bp.inputs.length; i++) {
    if (walletAddressesHex.includes(inputAddresses[i])) continue;
    const owner = pandaPoolOwner(scripts[i]);
    if (!owner || !isWalletKey(owner.opk.slice(2)) || !walletAddressesHex.includes('0x' + owner.oadr.slice(2).toLowerCase())) continue;
    const out = plan.outputs[i];
    if (!out || canonOutputs[i] !== inputAddresses[i] || !sameToken(out.tokenId, bp.inputs[i].tokenId)) continue;
    // A reserve that carries state is not read as a reserve by PandaPools clients: no credit for it.
    if ((out as any).storeState === true || (out as any).state !== undefined) continue;
    const short = computeWalletOutflow([{ amount: String(bp.inputs[i].amount), tokenId: '0x00' }], [{ amount: String(out.amount), tokenId: '0x00' }]);
    if (!short.ok || !short.totals || short.totals.length !== 1) continue;
    const covered = /^0(\.0+)?$/.test(short.totals[0].amount);          // the output is at least the coin
    backToOwnPool.push({ amount: covered ? String(bp.inputs[i].amount) : String(out.amount), tokenId: bp.inputs[i].tokenId });
  }
  const outflowResult = computeWalletOutflow(
    bp.inputs
      .filter((inp: any, i: number) => countsAsWallet(inp, i))
      .map((inp: any) => ({ amount: String(inp.amount), tokenId: inp.tokenId })),
    [...plan.outputs.filter((_o, i) => walletAddressesHex.includes(canonOutputs[i])), ...backToOwnPool],
  );
  if (!outflowResult.ok || !outflowResult.totals) {
    return { success: false, error: outflowResult.error || 'Invalid input amounts', errorCode: 'INVALID_REQUEST' };
  }
  const walletOutflow = outflowResult.totals;

  const scriptTypes = bp.inputs.map((inp: any) => inp.scriptDescriptor?.scriptType || 'unknown');
  const hasMultisig = scriptTypes.some((t: string) => t === 'multisig' || t === 'multisig_mofn');
  const hasMAST = scriptTypes.some((t: string) => t === 'mast');
  const hasHTLC = scriptTypes.some((t: string) => t === 'htlc');
  const hasExchange = scriptTypes.some((t: string) => t === 'exchange');

  const detectedIntent = hasMultisig ? 'multisig'
    : hasHTLC ? 'htlc'
    : hasExchange ? 'swap'
    : hasMAST ? 'contract_call'
    : 'complex_send';

  // PandaPools fork: an unattended keep-fresh is decided here, after every general check above has passed.
  // The standing approval is the permission for it, so the site's spending limits and the window are skipped.
  let viaStanding = false;
  if (kfAuto && kf && deps.keepFresh) {
    const store = deps.keepFresh, match = kf;
    const decide = async (): Promise<string | null> => {
      // Nothing is awaited between reading the list and writing it back.
      const left = await store.signaturesLeft(account.index);
      const now = store.now();
      const grants = readGrants(await store.list(), now);
      const g = grants.find((x) => x.origin === origin && x.pool === match.pool);
      const why = refusal(g, origin, match, now, left);
      if (why) return why;
      // Written down BEFORE anything is signed: a failed attempt still counts against the four hours.
      await store.save(grants.map((x) => (x === g ? { ...x, lastAt: now, count: x.count + 1 } : x)));
      return null;
    };
    let why: string | null;
    try { why = await withKeepFreshQueue(decide); } catch (e: any) { why = 'the standing approval could not be read (' + String(e?.message || e) + ')'; }
    if (why) return { success: false, error: 'Needs your approval: ' + why, errorCode: 'APPROVAL_NEEDED' };
    viaStanding = true;
  }

  const txPerm = deps.getTransactionPermission(origin);
  if (!viaStanding && (!txPerm || (!txPerm.allowedIntents.includes('complex_send') && !txPerm.allowedIntents.includes(detectedIntent)))) {
    return {
      success: false,
      error: `Permission required for "${detectedIntent}" transactions. Grant "complex_send" or "${detectedIntent}" intent.`,
      errorCode: 'PERMISSION_DENIED',
      detectedIntent,
      scriptTypes,
      requiredIntent: 'complex_send',
    };
  }

  // Per-token allowlist and spending limits apply to complex sends too.
  const complexIntents = Array.from(new Set(['complex_send', detectedIntent]));
  for (const total of viaStanding ? [] : walletOutflow) {
    const permissionCheck = deps.canExecuteTransactionForIntents(
      origin,
      complexIntents,
      total.tokenId,
      total.amount,
    );
    if (!permissionCheck.allowed) {
      return {
        success: false,
        error: permissionCheck.reason || `Permission denied for token ${total.tokenId}`,
        errorCode: 'PERMISSION_DENIED',
        detectedIntent,
        scriptTypes,
        requestedToken: total.tokenId,
        requestedAmount: total.amount,
      };
    }
  }

  const primaryOutput = plan.primaryOutput;
  const approvalDetails: DAppComplexApprovalParams = {
    origin,
    to: shownAddress(plan.outputs.indexOf(primaryOutput) >= 0 ? canonOutputs[plan.outputs.indexOf(primaryOutput)] : primaryOutput.address, primaryOutput.address),
    amount: plan.primaryTokenTotal,
    tokenId: primaryOutput.tokenId,
    intent: detectedIntent,
    mode,
    outputs: plan.outputs.map((o, i) => ({
      address: shownAddress(canonOutputs[i], o.address),
      amount: o.amount,
      tokenId: o.tokenId,
    })),
    ...(kf && kfDays !== undefined ? { standing: standingText(kf, kfDays) } : {}),
  };

  console.log(`[TOTEM_SEND_COMPLEX] Showing approval popup (mode=${mode}):`, {
    scriptTypes,
    detectedIntent,
    inputCount: bp.inputs.length,
    outputCount: plan.outputs.length,
    ownedInputs: ownedInputCount,
    externalInputs: bp.inputs.length - ownedInputCount,
    totalAmount: plan.primaryTokenTotal,
    tokenTotals: plan.tokenTotals,
    walletOutflow,
  });

  const approved = viaStanding ? true : await deps.showTransactionApprovalPopup(approvalDetails);
  if (!approved) {
    console.log('[TOTEM_SEND_COMPLEX] User rejected complex transaction');
    return { success: false, error: 'Transaction rejected by user', errorCode: 'USER_REJECTED' };
  }

  // PandaPools fork: the owner approved the window that named the standing approval: store it now.
  let granted: KeepFreshGrant | null = null;
  if (kf && kfDays !== undefined && deps.keepFresh) {
    const store = deps.keepFresh, match = kf, days = kfDays;
    const write = async () => {
      if (!deps.getSite(origin)) throw new Error('the site was disconnected while the window was open');
      const now = store.now();
      const g = newGrant(origin, match, days, now);
      await store.save([...readGrants(await store.list(), now).filter((x) => !(x.origin === origin && x.pool === match.pool)), g]);
      return g;
    };
    try { granted = await withKeepFreshQueue(write); } catch { granted = null; }      // not stored: the page is told so below
  }

  if (mode === 'build') {
    console.log('[TOTEM_SEND_COMPLEX] Build mode - constructing unsigned transaction blob...');
    const buildResult = await deps.buildUnsigned(
      executionBuildParams,
      detectedIntent,
      account.address,
    );
    if (buildResult.error || !buildResult.result) {
      return {
        success: false,
        error: buildResult.error || 'Build failed',
        errorCode: 'BUILD_FAILED',
      };
    }

    const built = buildResult.result as any;
    const inputCoinProofs =
      Array.isArray(built.inputCoinProofs) && built.inputCoinProofs.length > 0
        ? built.inputCoinProofs.map((proof: any) => ({
            coinId: proof.coinId,
            amount: proof.amount,
            tokenId: proof.tokenId || '0x00',
            address: ensureMxAddr(proof.address),
            proof: proof.proof || null,
          }))
        : bp.inputs.map((inp: any) => ({
            coinId: inp.coinId,
            amount: inp.amount,
            tokenId: inp.tokenId || '0x00',
            address: ensureMxAddr(inp.address),
            proof: inp.coinProof || null,
          }));

    const scriptDescriptors = bp.inputs.map((inp: any) => {
      const sd = inp.scriptDescriptor || {};
      return {
        scriptType: sd.scriptType || 'unknown',
        script: sd.script || '',
        ...(sd.scriptType === 'mast' ? {
          root: sd.root || null,
          branchScript: sd.branchScript || sd.script || '',
          proofPath: sd.proofPath || [],
          extraScripts: sd.extraScripts || [],
        } : {}),
        ...(sd.scriptType === 'multisig' || sd.scriptType === 'multisig_mofn' ? {
          requiredSignatures: sd.requiredSignatures || sd.m || null,
          totalSigners: sd.totalSigners || sd.n || null,
          signerKeys: sd.signerKeys || [],
        } : {}),
      };
    });

    const chainId = TOTEM_CHAIN_ID;
    const unsignedHex = built.unsignedHex || '';
    const digestTx = built.digestTxHex || built.digestTx || '';
    const canonicalBlob = canonicalJson({
      unsignedHex,
      digestTx,
      inputCoinProofs,
      scriptDescriptors,
      chainId,
    });

    let blobHash = '';
    try {
      const hashBytes = sha3_256(new TextEncoder().encode(canonicalBlob));
      blobHash = '0x' + Array.from(hashBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (hashError) {
      console.warn('[TOTEM_SEND_COMPLEX] blobHash computation failed:', hashError);
    }

    const buildPlan = {
      inputs: bp.inputs.map((inp: any) => ({
        coinId: inp.coinId,
        amount: inp.amount,
        tokenId: inp.tokenId || '0x00',
        address: ensureMxAddr(inp.address),
      })),
      outputs: plan.outputs.map((out) => ({
        address: ensureMxAddr(out.address),
        amount: out.amount,
        tokenId: out.tokenId,
      })),
      change: built.changeOutput || null,
      fee: built.fee || null,
    };

    console.log('[TOTEM_SEND_COMPLEX] Build mode complete:', {
      unsignedHexLength: unsignedHex.length,
      digestTx: digestTx.slice(0, 20) + '...',
      blobHash: blobHash.slice(0, 20) + '...',
      inputCount: inputCoinProofs.length,
      scriptDescriptorCount: scriptDescriptors.length,
    });

    return {
      success: true,
      mode: 'build',
      unsignedHex,
      digestTx,
      plan: buildPlan,
      inputCoinProofs,
      scriptDescriptors,
      chainId,
      blobHash,
      detectedIntent,
      scriptTypes,
    };
  }

  // A last look, just before signing: an approval cancelled since the decision above is not used.
  if (viaStanding && kf && deps.keepFresh) {
    const store = deps.keepFresh, match = kf;
    let still = false;
    try { still = await withKeepFreshQueue(async () => readGrants(await store.list(), store.now()).some((x) => x.origin === origin && x.pool === match.pool)); } catch { still = false; }
    if (!still) return { success: false, error: 'Needs your approval: the standing approval was cancelled', errorCode: 'APPROVAL_NEEDED' };
  }

  console.log('[TOTEM_SEND_COMPLEX] User approved, building enhanced transaction...');
  const complexPerAddressPubkey = deps.getPerAddressPublicKey(account.index);
  const wotsSendResult = await deps.sendComplex(
    executionBuildParams,
    detectedIntent,
    account.address,
    complexPerAddressPubkey,
  );
  if (wotsSendResult.error) {
    return {
      success: false,
      error: wotsSendResult.error,
      // NOT_SENT: it failed before anything was handed to the network, so it cannot go through later.
      errorCode: String(wotsSendResult.error).startsWith('Not sent: ') ? 'NOT_SENT' : 'BUILD_FAILED',
      ...(granted ? { keepFreshGranted: { pool: granted.pool, until: granted.until } } : {}),
    };
  }

  if (!viaStanding) await deps.recordTransactions(
    origin,
    walletOutflow.map((total) => ({ tokenId: total.tokenId, amount: total.amount })),
  );
  await deps.updateLastUsed(origin);

  console.log(
    '[TOTEM_SEND_COMPLEX] Complex transaction successful:',
    (wotsSendResult.result as any)?.txpowid,
  );

  return {
    success: true,
    mode: 'submit',
    txpowid: (wotsSendResult.result as any)?.txpowid,
    status: 'submitted',
    detectedIntent,
    scriptTypes,
    inputCount: bp.inputs.length,
    outputCount: bp.outputs.length,
    // PandaPools fork: lets the dApp show/audit which one-time key position was consumed.
    ...((wotsSendResult.result as any)?.wotsPosition ? { wotsPosition: (wotsSendResult.result as any).wotsPosition } : {}),
    // PandaPools fork: how this was approved, so the page never has to guess what the wallet understood.
    ...(viaStanding ? { keepFresh: 'standing' } : {}),
    ...(granted ? { keepFreshGranted: { pool: granted.pool, until: granted.until } } : {}),
  } as any;
}
