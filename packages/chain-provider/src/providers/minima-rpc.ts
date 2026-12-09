/**
 * MinimaRpcProvider — thin wrapper over @totemsdk/minima-rpc.
 *
 * Units: the node reports `amount` as decimal MINIMA text (`"0.2"`), and this
 * provider passes it through unchanged. That is the `ChainStateProvider`
 * contract — every implementation returns node-native decimal text. Callers
 * that need integer base units (atoms) convert at their own boundary with
 * `amountToAtoms()` from `@totemsdk/core`.
 */

import { hexToBytes, scriptToAddress } from '@totemsdk/core';
import { ChainUnavailableError } from '../errors.js';
import type { MinimaRpcClient } from '@totemsdk/minima-rpc';
import { mapMinimaTransaction, sameCoinId } from './transaction.js';
import {
  parseSerializedCoinProof,
  serializedCoinMatches,
  verifySerializedCoinProof,
} from '../coin-proof.js';
import type {
  ChainStateProvider,
  ChainTransaction,
  CoinsQuery,
  Coin,
  MMRProof,
  ChainTip,
  TokenInfo,
  TokenSearchQuery,
  AddressInfo,
  ExportedCoin,
  BroadcastResult,
  DepositVerifier,
  VerifyDepositParams,
  DepositVerification,
} from '../types.js';
import { depositAddressFor, evaluateDeposit, notFoundResult, verifyDepositCoinProof } from '../verify-deposit.js';

export class MinimaRpcProvider implements ChainStateProvider, DepositVerifier {
  constructor(private readonly client: MinimaRpcClient) {}

  async getCoins(query: CoinsQuery): Promise<Coin[]> {
    const result = await this.client.coins({
      address: query.address,
      tokenid: query.tokenId,
      sendable: query.sendable,
      relevant: query.relevant,
      coinid: query.coinId,
      megammr: query.megammr,
      ...(query.state ? { state: query.state } : {}),
    });
    return result as unknown as Coin[];
  }

  async getAddressInfo(address: string): Promise<AddressInfo | null> {
    const res = await this.client.addressInfo(address);
    if (!res?.publickey || !res?.script) return null;
    // R3-DEP-2: the provider answers for the address it was asked about, not
    // whatever it chooses to return. Re-derive the address from the script and
    // require the key to be the one that script names; otherwise a provider
    // could let any key speak for any address.
    let derived: string;
    try {
      derived = scriptToAddress(res.script);
    } catch {
      return null;
    }
    if (derived !== address) return null;
    const key = res.publickey.replace(/^0x/i, '').toLowerCase();
    if (!res.script.toLowerCase().includes(key)) return null;
    return { address, publickey: res.publickey, script: res.script };
  }

  async exportCoin(coinId: string): Promise<ExportedCoin | null> {
    const res = await this.client.coinExport(coinId);
    if (!res?.data) return null;
    // R3-DEP-1: label the proof with the coin the reply names, not the coin we
    // asked for. A caller can then reject a substituted proof.
    const coin = res.coinproof?.coin as { coinid?: unknown } | undefined;
    const upstreamId = typeof coin?.coinid === 'string' ? coin.coinid : '';
    return { coinid: upstreamId, data: res.data };
  }

  async getCoin(coinId: string): Promise<Coin | null> {
    // `coins` only returns wallet-relevant coins, so it never sees coins locked
    // to an app/channel script. `coinexport` is the chain-level primitive and is
    // the only reliable way to resolve an arbitrary coinid (see verifyDeposit).
    let exported: { coinproof?: { coin?: unknown } } | null | undefined;
    try {
      exported = await this.client.coinExport(coinId);
    } catch (error) {
      // A node-level "not found" is a definitive answer: the coin is not in the
      // chain index (yet). That includes a funding output that was broadcast but
      // not mined, which the opening flow polls for. Only a transport or parse
      // failure is "unreadable" (R3-DEP-3), so keep that distinction here.
      const minimaError = (error as { minimaError?: unknown }).minimaError;
      if (typeof minimaError === 'string' && /not found/i.test(minimaError)) {
        return null;
      }
      // R3-DEP-3: a transport/parse failure is not "the coin is absent".
      throw new ChainUnavailableError('coin export', { cause: error });
    }
    const coin = exported?.coinproof?.coin as unknown as Coin | undefined;
    if (coin) {
      // R3-DEP-1: the reply must name the coin that was asked for.
      if (typeof coin.coinid !== 'string' || !sameCoinId(coin.coinid, coinId)) return null;
      return { ...coin, spent: (coin as { spent?: boolean }).spent === true };
    }
    try {
      const coins = await this.getCoins({ coinId });
      return coins[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Full transaction body by TxPoW id (OMN-074), via the node's `txpow` command.
   *
   * `txpow txpowid:<id>` returns the whole TxPoW including the transaction body,
   * which is what proves a coin was created by an expected transaction. Returns
   * null when the node does not know the id or the response has no body, so the
   * caller fails closed rather than trusting an unattributed coin.
   */
  async getTransaction(txpowid: string): Promise<ChainTransaction | null> {
    let raw: unknown;
    try {
      raw = await this.client.runCommand('txpow', { txpowid });
    } catch (error) {
      // Only a successful response with no body means "not found". A failure
      // to ask must reach the caller as unreadable (R3-DEP-3).
      throw new ChainUnavailableError('transaction lookup', { cause: error });
    }
    return mapMinimaTransaction(txpowid, raw);
  }

  /**
   * Authoritative live check via `coinexport` (the coinproof endpoint): returns
   * found/unspent/owned/token/amount + the full coin proof. `coincheck` on
   * totem-node wants a full proof payload rather than a coinid, so coinexport
   * is the canonical primitive (#3).
   */
  async verifyDeposit(params: VerifyDepositParams): Promise<DepositVerification> {
    try {
      const exported = await this.client.coinExport(params.coinId);
      const coin = exported?.coinproof?.coin as unknown as Coin | undefined;
      // R3-DEP-7: read the proof even when we later fail closed. The coin
      // object is provider-asserted; only the MMR proof can attest it.
      const proof = exported?.coinproof?.proof;
      const spent = coin?.spent === true;
      if (!coin) {
        return notFoundResult(`coin ${params.coinId} not found on chain`);
      }
      const evaluated = evaluateDeposit(coin, spent, params);

      const requested = params.coinId.replace(/^0x/i, '').toLowerCase();
      const exportedId = typeof exported?.coinid === 'string'
        ? exported.coinid.replace(/^0x/i, '').toLowerCase()
        : '';
      const coinId = typeof coin.coinid === 'string'
        ? coin.coinid.replace(/^0x/i, '').toLowerCase()
        : '';
      if ((exportedId && exportedId !== requested) || (coinId && coinId !== requested)) {
        return { ...evaluated, valid: false, reason: 'coin export does not match the requested coin id' };
      }

      if (!params.expectedMmrRoot) {
        return {
          ...evaluated,
          valid: false,
          reason: 'deposit proof requires an independently supplied MMR root',
        };
      }

      // Prefer the serialized CoinProof: it preserves the MiniNumber scales the
      // JSON view strips, so it both verifies fractional amounts and binds the
      // proof to the coin the gate evaluated. Fall back to the JSON chunk proof
      // for providers that only return `coinproof.proof`.
      let proofVerified = false;
      const serializedHex = typeof exported?.data === 'string'
        ? exported.data.trim().replace(/^0x/i, '')
        : '';
      if (serializedHex.length > 0 && serializedHex.length % 2 === 0 && /^[0-9a-f]+$/i.test(serializedHex)) {
        try {
          const parsed = parseSerializedCoinProof(hexToBytes(serializedHex));
          proofVerified = serializedCoinMatches(parsed, coin)
            && verifySerializedCoinProof(parsed, params.expectedMmrRoot);
        } catch {
          proofVerified = false;
        }
      }
      if (!proofVerified && !verifyDepositCoinProof(coin, proof, params.expectedMmrRoot)) {
        return {
          ...evaluated,
          valid: false,
          reason: 'deposit coin proof is missing or does not verify against the supplied MMR root',
        };
      }
      return evaluated;
    } catch (error) {
      return {
        valid: false,
        exists: false,
        unspent: false,
        confirmed: false,
        ownedByOwner: false,
        tokenMatches: false,
        amountSufficient: false,
        reason: 'unable to reach chain provider',
        error,
      };
    }
  }

  depositAddressFor(lp: string, opts?: { poolId?: string; tokenId?: string }): string {
    return depositAddressFor(lp, opts);
  }

  /** MMR root at tip — the anchor peers verify offline proofs against. */
  async getMmrRoot(): Promise<string | null> {
    const info = await this.client.megammr();
    return info?.hash ?? null;
  }

  async getProof(coinId: string): Promise<MMRProof> {
    const proof = await this.client.mmrProof(coinId) as unknown as MMRProof;
    // R3-DEP-1: keep the reply's identity; never relabel it with the request.
    const upstreamId = typeof (proof as { coinid?: unknown })?.coinid === 'string'
      ? (proof as { coinid: string }).coinid
      : '';
    return { ...proof, coinid: upstreamId };
  }

  /**
   * Current minimum TxPoW work from the tip block's Magic numbers (`magic`
   * command). This is the live target locally mined transactions must meet;
   * using it avoids hardcoding a difficulty that may be harder than the
   * network currently requires (or easier than it has drifted to).
   */
  async getMinTxPowWork(): Promise<string | null> {
    try {
      const info = await this.client.magic();
      return info?.lastblock?.currentmintxpowwork ?? null;
    } catch {
      return null;
    }
  }

  async getTip(): Promise<ChainTip> {
    return this.client.getTip() as unknown as ChainTip;
  }

  async getToken(tokenId: string): Promise<TokenInfo> {
    const tokens = await this.client.tokens(tokenId);
    if (!tokens || tokens.length === 0) {
      throw new Error(`Token not found: ${tokenId}`);
    }
    return tokens[0] as unknown as TokenInfo;
  }

  async searchTokens(query: TokenSearchQuery): Promise<TokenInfo[]> {
    const all = await this.client.tokens();
    let results = all as unknown as TokenInfo[];
    if (query.name) {
      const needle = query.name.toLowerCase();
      results = results.filter((t) => {
        const nameStr = JSON.stringify(t.name ?? '').toLowerCase();
        return nameStr.includes(needle);
      });
    }
    if (query.creatorAddress) {
      const addr = query.creatorAddress;
      results = results.filter((t) => {
        const desc = JSON.stringify(t.description ?? '');
        return desc.includes(addr);
      });
    }
    if (query.offset) results = results.slice(query.offset);
    if (query.limit) results = results.slice(0, query.limit);
    return results;
  }

  async getTokensByCreator(address: string): Promise<TokenInfo[]> {
    return this.searchTokens({ creatorAddress: address });
  }

  /**
   * Submit a raw transaction + witness via the node's explicit-mine path.
   *
   * `sendtransaction` only adds a pre-built TxPoW to the mempool; a TxPoW built
   * outside the node has a placeholder header (block number 0, block difficulty
   * MAX_HASH), which the node's block builder does not reliably promote. The
   * node's own `txnmine` builds the header with the real tip fields and mines
   * it. We then post that mined TxPoW with `sendtransaction`.
   *
   * TxnRow wire format (Java/C++): MiniString(id) || Transaction || Witness.
   */
  async submitTransaction(
    txBytes: Uint8Array,
    witnessBytes: Uint8Array,
    id: string = `omnia-${Date.now()}`,
  ): Promise<BroadcastResult> {
    try {
      const idBytes = new TextEncoder().encode(id);
      const len = idBytes.length;
      const prefix = new Uint8Array([
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      ]);
      const row = Buffer.concat([
        Buffer.from(prefix),
        Buffer.from(idBytes),
        Buffer.from(txBytes),
        Buffer.from(witnessBytes),
      ]);
      const mined = await this.client.txnMine({ data: Buffer.from(row).toString('hex') });
      if (!mined?.data) {
        return { success: false, message: 'txnmine returned no data' };
      }
      const posted = await this.client.sendTransaction(mined.data);
      return {
        success: true,
        txpowid: mined.txpowid ?? posted?.txpowid,
        message: 'submitted via txnmine + sendtransaction',
      };
    } catch (e) {
      return { success: false, message: String(e) };
    }
  }

  async broadcastTxPoW(txpowHex: string): Promise<BroadcastResult> {
    try {
      // `sendtransaction` submits a pre-mined TxPoW to the mempool where the
      // node mines it into a block. `txnminepost` only posts the TxPoW (via the
      // peer NIO path) and does not get it mined.
      const result = await this.client.sendTransaction(txpowHex);
      if (!result?.txpowid) {
        // R3-DEP-4: no txpowid means the node did not accept a transaction.
        return { success: false, message: 'node did not return a txpowid' };
      }
      return {
        success: true,
        txpowid: result.txpowid,
        message: 'broadcast via MinimaRpc sendtransaction',
      };
    } catch (e) {
      return { success: false, message: String(e) };
    }
  }
}
